import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { knowledgeService } from '../server/modules/knowledge';
import { backupService } from '../server/modules/backup';
import { accountService } from '../server/modules/account';
import { accountConnection } from '../server/modules/account/connection';
import { cloudPlanService } from '../server/modules/account/cloud-plan';
import { cloudProfileService } from '../server/modules/account/cloud-profile';
import { accountPlanDocumentSchema, accountPlanWriteSchema, MAX_PLAN_DOCUMENT_BYTES, type AccountPlanDocument, type PlanTask } from '../../../packages/contracts/src/learning-plan';
import type { CloudDocumentPreview } from '../shared/cloud-document';

const origin = 'http://127.0.0.1:4317';
const password = 'synthetic-plan-password';
const user = { id: randomUUID(), email: 'plan-test@example.test', displayName: '合成用户' };
const otherUser = { id: randomUUID(), email: 'other-plan@example.test', displayName: '另一用户' };
const csrf = 'a'.repeat(64);
const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const legacy = JSON.parse(readFileSync(new URL('./fixtures/profile-033-request.json', import.meta.url), 'utf8'));
const codeIs = (code: string) => (error: unknown) => error instanceof Error && 'code' in error && error.code === code;
const confirmation = (preview: CloudDocumentPreview<AccountPlanDocument>) => ({ id: preview.id, operationId: preview.operationId, fingerprint: preview.fingerprint });

function task(overrides: Partial<PlanTask> = {}): PlanTask {
  return { id: randomUUID(), title: '合成计划', subject: 'accounting', minutes: 25, dueDate: '2027-01-02', done: false, ...overrides };
}
function document(tasks: PlanTask[]): AccountPlanDocument {
  return { formatVersion: 1, systemId: 'CN_CPA', tasks };
}

type Receipt = { operationId: string; revision: number; deleted: boolean; updatedAt: string };
class SyntheticServer {
  readonly states = new Map<string, { revision: number; deleted: boolean; updatedAt: string | null; document: unknown }>();
  readonly receipts = new Map<string, { receipt: Receipt; requestHash: string; body: string }>();
  readonly calls: { path: string; method: string; body?: string }[] = [];
  loseAfterCommit = false;
  loseBeforeCommit = false;
  writes = 0;
  notes: unknown[] | undefined;
  planResponse: (() => Response) | undefined;
  currentUser = user;
  private authenticated = false;
  private readonly session = 'cpa_session=' + 'b'.repeat(64);
  private json(value: unknown, status = 200, extra: Record<string, string> = {}) {
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...extra } });
  }
  seed(domain: 'plan' | 'profile', value: unknown, revision = 1) {
    this.states.set(domain, { revision, deleted: value === null, document: value, updatedAt: new Date().toISOString() });
  }
  state(domain: 'plan' | 'profile') {
    return this.states.get(domain) ?? { revision: 0, deleted: false, document: null, updatedAt: null };
  }
  transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    this.calls.push({ path: url.pathname, method, body });
    if (url.pathname === '/api/v1/health') return this.json({ status: 'ok', examSystem: 'CN_CPA', phase: 'P1', capabilities: ['learning-plan-v1', 'learning-profile-v1'] });
    if (url.pathname === '/api/v1/auth/login') {
      this.authenticated = true;
      return this.json({ user: this.currentUser, csrfToken: csrf }, 200, { 'set-cookie': this.session + '; HttpOnly; Path=/' });
    }
    if (!this.authenticated || new Headers(init?.headers).get('cookie') !== this.session) return this.json({ code: 'SESSION_EXPIRED', message: '会话失效' }, 401);
    if (url.pathname === '/api/v1/auth/logout') { this.authenticated = false; return new Response(null, { status: 204 }); }
    if (url.pathname === '/api/v1/notes') return this.json({ items: this.notes ?? [] });
    const match = /^\/api\/v1\/learning-(plan|profile)(?:\/operations\/([a-f0-9-]+))?$/.exec(url.pathname);
    if (!match) throw Error('Unexpected synthetic endpoint');
    const domain = match[1] as 'plan' | 'profile';
    if (match[2]) {
      const old = this.receipts.get(domain + '|' + match[2]);
      return old ? this.json({ receipt: old.receipt, requestHash: old.requestHash }) : this.json({ code: 'OPERATION_NOT_FOUND', message: '尚无回执' }, 404);
    }
    if (method === 'GET') return domain === 'plan' && this.planResponse ? this.planResponse() : this.json(this.state(domain));
    const parsed = JSON.parse(body!);
    const key = domain + '|' + parsed.operationId;
    const old = this.receipts.get(key);
    if (old) return old.body === body ? this.json(old.receipt) : this.json({ code: 'IDEMPOTENCY_CONFLICT', message: '操作内容已变化' }, 409);
    if (this.loseBeforeCommit) { this.loseBeforeCommit = false; throw Error('synthetic failure before commit'); }
    const current = this.state(domain);
    if (parsed.expectedRevision !== current.revision) return this.json({ code: 'VERSION_CONFLICT', message: '账号副本已变化' }, 409);
    const deleted = method === 'DELETE';
    const updatedAt = new Date().toISOString();
    const receipt = { operationId: parsed.operationId, revision: current.revision + 1, deleted, updatedAt };
    this.states.set(domain, { revision: receipt.revision, deleted, document: deleted ? null : parsed.document, updatedAt });
    const requestHash = domain === 'profile' && parsed.operationId === legacy.pending.request.operationId
      ? legacy.requestHash
      : createHash('sha256').update(JSON.stringify(accountPlanWriteSchema.parse({ ...parsed, kind: deleted ? 'delete' : 'save' }))).digest('hex');
    this.receipts.set(key, { receipt, requestHash, body: body! });
    this.writes++;
    if (this.loseAfterCommit) { this.loseAfterCommit = false; throw Error('synthetic response lost after commit'); }
    return this.json(receipt);
  };
}

function fixture(server = new SyntheticServer(), path = ':memory:', base = origin) {
  const store = createStore(path);
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'), {
    state: store.scope('learning.plan_revision'), transaction: store.transaction,
  });
  const p2 = p2Service(store, learning);
  const knowledge = knowledgeService(store.scope('knowledge.notes'));
  const connection = base === origin ? accountConnection(store) : undefined;
  const account = accountService(store, knowledge, base, 'desktop', { connection, transport: server.transport });
  const cloud = cloudPlanService(store, account, learning);
  const profile = cloudProfileService(store, account, { snapshot: p2.accountSnapshot, adopt: p2.adoptAccountProfile });
  const login = () => account.login({ email: user.email, password });
  return { store, learning, p2, account, cloud, profile, server, login };
}

test('legacy tasks start at revision zero and every effective normal mutation advances the local revision', async () => {
  const store = createStore(':memory:');
  const old = task({ done: true });
  store.scope<PlanTask>('learning.tasks').put(old.id, old);
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'), {
    state: store.scope('learning.plan_revision'), transaction: store.transaction,
  });
  try {
    assert.equal(learning.accountPlanSnapshot().revision, 0);
    assert.deepEqual(learning.tasks(), [old]);
    const created = learning.addTask({ title: '新增', subject: 'paper1', minutes: 35, dueDate: '2027-01-03' });
    assert.equal(learning.accountPlanSnapshot().revision, 1);
    learning.toggleTask(created.id, true);
    learning.toggleTask(created.id, true);
    assert.equal(learning.accountPlanSnapshot().revision, 2);
    learning.toggleTask(created.id, false);
    assert.equal(learning.accountPlanSnapshot().revision, 3);
    learning.restoreTasks([old]);
    assert.equal(learning.accountPlanSnapshot().revision, 3);
    const restored = task();
    learning.restoreTasks([restored]);
    assert.equal(learning.accountPlanSnapshot().revision, 4);
    learning.deleteTask(restored.id);
    assert.equal(learning.accountPlanSnapshot().revision, 5);
    assert.throws(() => learning.deleteTask(restored.id), /NOT_FOUND/);
    assert.equal(learning.accountPlanSnapshot().revision, 5);
  } finally { store.close(); }
});

test('changing a task and changing it back still invalidates a prior preview', async () => {
  const f = fixture();
  try {
    const created = f.learning.addTask(task());
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, user.id);
    f.learning.toggleTask(created.id, true);
    f.learning.toggleTask(created.id, false);
    await assert.rejects(f.cloud.confirm(confirmation(preview), user.id), codeIs('LOCAL_PLAN_CHANGED'));
    assert.equal(f.server.writes, 0);
  } finally { f.store.close(); }
});

test('explicit old backup import invalidates an existing plan preview without sending it to the account', async () => {
  const f = fixture();
  try {
    await f.login();
    const cloudPreview = await f.cloud.preview({ action: 'save' }, user.id);
    const backup = backupService({
      questions: { all: () => [], restore: () => {} },
      learning: f.learning,
      knowledge: { all: () => [], restore: () => {} },
      transaction: f.store.transaction,
    });
    const old = { formatVersion: 1, profile: f.learning.profile(), attempts: [], tasks: [task({ title: '备份中的计划' })], notes: [] };
    const prepared = backup.preview(old);
    backup.restore(old, prepared.fingerprint);
    assert.equal(f.learning.tasks().length, 1);
    await assert.rejects(f.cloud.confirm(confirmation(cloudPreview), user.id), codeIs('LOCAL_PLAN_CHANGED'));
    assert.equal(f.server.writes, 0);
  } finally { f.store.close(); }
});

test('adopting a complete copy preserves cloud IDs and completion, removes extras, and leaves the profile alone', async () => {
  const f = fixture();
  try {
    const local = f.learning.addTask(task({ title: '本机额外项目' }));
    const completed = task({ title: '综合案例', subject: 'paper1', done: true });
    const custom = task({ title: '用户项目', subject: '自定义科目' });
    const incoming = document([completed, custom]);
    const profile = structuredClone(f.learning.profile());
    f.server.seed('plan', incoming);
    await f.login();
    const preview = await f.cloud.preview({ action: 'adopt' }, user.id);
    assert.deepEqual(preview.local?.tasks.map(item => item.id), [local.id]);
    assert.deepEqual(preview.remote, incoming);
    assert.equal((await f.cloud.confirm(confirmation(preview), user.id)).localRevision, 2);
    assert.deepEqual(f.learning.tasks(), incoming.tasks);
    assert.deepEqual(f.learning.profile(), profile);
    f.learning.toggleTask(completed.id, false);
    assert.equal((await f.cloud.confirm(confirmation(preview), user.id)).reused, true);
    assert.equal(f.learning.tasks().find(item => item.id === completed.id)?.done, false);
  } finally { f.store.close(); }
});

test('an empty cloud plan is an adoptable document distinct from an absent or deleted plan', async () => {
  const f = fixture();
  try {
    f.learning.addTask(task());
    await f.login();
    assert.equal((await f.cloud.overview(user.id)).state.revision, 0);
    f.server.seed('plan', document([]));
    const preview = await f.cloud.preview({ action: 'adopt' }, user.id);
    await f.cloud.confirm(confirmation(preview), user.id);
    assert.deepEqual(f.learning.tasks(), []);
    const remove = await f.cloud.preview({ action: 'delete' }, user.id);
    await f.cloud.confirm(confirmation(remove), user.id);
    const deleted = (await f.cloud.overview(user.id)).state;
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.document, null);
    await assert.rejects(f.cloud.preview({ action: 'adopt' }, user.id), codeIs('CLOUD_PLAN_EMPTY'));
  } finally { f.store.close(); }
});

test('a local failure midway through adoption rolls back the replaced plan and its revision', async () => {
  const f = fixture();
  try {
    f.learning.addTask(task());
    const before = structuredClone(f.learning.accountPlanSnapshot());
    f.server.seed('plan', document([task({ title: '云端任务' })]));
    let shouldFail = true;
    const broken = { ...f.learning, adoptAccountPlan(input: unknown) {
      const result = f.learning.adoptAccountPlan(input);
      if (shouldFail) throw Error('synthetic failure after replacement');
      return result;
    } };
    const cloud = cloudPlanService(f.store, f.account, broken);
    await f.login();
    const preview = await cloud.preview({ action: 'adopt' }, user.id);
    await assert.rejects(cloud.confirm(confirmation(preview), user.id), /synthetic failure/);
    assert.deepEqual(f.learning.accountPlanSnapshot(), before);
    shouldFail = false;
    assert.equal((await cloud.confirm(confirmation(preview), user.id)).reused, false);
  } finally { f.store.close(); }
});

test('two preview slots are bounded, cancellation releases a slot, and the remote snapshot is exact', async () => {
  const f = fixture();
  try {
    const remote = document([task({ title: '云端已有任务', done: true })]);
    f.server.seed('plan', remote, 3);
    await f.login();
    const first = await f.cloud.preview({ action: 'save' }, user.id);
    const second = await f.cloud.preview({ action: 'adopt' }, user.id);
    assert.deepEqual(first.remote, remote);
    assert.deepEqual(second.remote, remote);
    await assert.rejects(f.cloud.preview({ action: 'save' }, user.id), codeIs('PLAN_PREVIEW_LIMIT'));
    await f.cloud.cancel({ id: first.id }, user.id);
    const replacement = await f.cloud.preview({ action: 'save' }, user.id);
    assert.equal(replacement.cloudRevision, 3);
    await assert.rejects(f.cloud.confirm(confirmation(first), user.id), codeIs('PLAN_PREVIEW_EXPIRED'));
  } finally { f.store.close(); }
});

test('committed unknown plan survives SQLite restart, reconciles the original request and frees preview capacity', async () => {
  const root = resolve(projectRoot, 'work/tasks/duli-server-s52-20261109/tmp/cloud-plan-tests');
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'restart-'));
  const path = join(directory, 'study.db'), server = new SyntheticServer();
  let f = fixture(server, path), closed = false;
  try {
    f.learning.addTask(task());
    await f.login();
    const first = await f.cloud.preview({ action: 'save' }, user.id);
    f.server.loseAfterCommit = true;
    await assert.rejects(f.cloud.confirm(confirmation(first), user.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    assert.equal(f.server.writes, 1);
    f.store.close(); closed = true;
    f = fixture(server, path); closed = false;
    await f.login();
    assert.equal((await f.cloud.overview(user.id)).pending?.operationId, first.operationId);
    assert.equal((await f.cloud.reconcile({ operationId: first.operationId, retry: false }, user.id)).status, 'ACKNOWLEDGED');
    assert.equal((await f.cloud.overview(user.id)).pending, undefined);
    assert.equal(f.server.writes, 1);
    await f.cloud.preview({ action: 'save' }, user.id);
    await f.cloud.preview({ action: 'save' }, user.id);
    await assert.rejects(f.cloud.preview({ action: 'save' }, user.id), codeIs('PLAN_PREVIEW_LIMIT'));
  } finally {
    if (!closed) f.store.close();
    assert.equal(dirname(directory), root);
    assert.ok(basename(directory).startsWith('restart-'));
    assert.ok(realpathSync(directory).startsWith(realpathSync(root) + sep));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('same-process reconciliation frees the original preview slot after an unknown commit', async () => {
  const f = fixture();
  try {
    await f.login();
    const first = await f.cloud.preview({ action: 'save' }, user.id);
    f.server.loseAfterCommit = true;
    await assert.rejects(f.cloud.confirm(confirmation(first), user.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    assert.equal((await f.cloud.reconcile({ operationId: first.operationId, retry: false }, user.id)).status, 'ACKNOWLEDGED');
    await f.cloud.preview({ action: 'save' }, user.id);
    await f.cloud.preview({ action: 'save' }, user.id);
    await assert.rejects(f.cloud.preview({ action: 'save' }, user.id), codeIs('PLAN_PREVIEW_LIMIT'));
  } finally { f.store.close(); }
});

test('uncommitted pending plan needs an explicit retry and remains separate from profile operations', async () => {
  const f = fixture();
  try {
    await f.login();
    const original = await f.cloud.preview({ action: 'save' }, user.id);
    f.server.loseBeforeCommit = true;
    await assert.rejects(f.cloud.confirm(confirmation(original), user.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    assert.equal((await f.profile.overview(user.id)).pending, undefined);
    assert.equal((await f.cloud.reconcile({ operationId: original.operationId, retry: false }, user.id)).status, 'UNKNOWN');
    await assert.rejects(f.cloud.reconcile({ operationId: original.operationId, retry: true }, user.id), codeIs('PLAN_RETRY_CONFIRM_REQUIRED'));
    assert.equal((await f.cloud.reconcile({ operationId: original.operationId, retry: true, confirmOriginalRequest: true }, user.id)).status, 'ACKNOWLEDGED');
    const calls = f.server.calls.filter(call => call.method === 'PUT' && call.path.endsWith('/learning-plan'));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body, calls[1].body);
    assert.equal(f.server.writes, 1);
  } finally { f.store.close(); }
});

test('an unresolved request stays scoped to its original account and server origin', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, user.id);
    f.server.loseBeforeCommit = true;
    await assert.rejects(f.cloud.confirm(confirmation(preview), user.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    await f.account.logout(user.id);
    f.server.currentUser = otherUser;
    await f.account.login({ email: otherUser.email, password });
    assert.equal((await f.cloud.overview(otherUser.id)).pending, undefined);
    await assert.rejects(f.cloud.reconcile({ operationId: preview.operationId, retry: false }, otherUser.id), codeIs('PLAN_PENDING_CHANGED'));
    await f.account.logout(otherUser.id);
    f.server.currentUser = user;
    await f.login();
    assert.equal((await f.cloud.overview(user.id)).pending?.operationId, preview.operationId);
    const secondAccount = accountService(f.store, knowledgeService(f.store.scope('knowledge.notes')), 'https://other-account.example.test', 'desktop', { transport: f.server.transport });
    const secondService = cloudPlanService(f.store, secondAccount, f.learning);
    await secondAccount.login({ email: user.email, password });
    assert.equal((await secondService.overview(user.id)).pending, undefined);
    await assert.rejects(secondService.reconcile({ operationId: preview.operationId, retry: false }, user.id), codeIs('PLAN_PENDING_CHANGED'));
    assert.equal((await f.cloud.overview(user.id)).pending?.operationId, preview.operationId);
  } finally { f.store.close(); }
});

test('plan upload contains the selected plan only and excludes account, profile and model data', async () => {
  const f = fixture();
  try {
    f.learning.addTask(task({ title: '仅同步计划项目' }));
    f.store.scope('synthetic.private').put('model', { apiKey: 'synthetic-key-marker', text: 'synthetic-private-note' });
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, user.id);
    await f.cloud.confirm(confirmation(preview), user.id);
    const request = f.server.calls.find(call => call.path.endsWith('/learning-plan') && call.method === 'PUT');
    const payload = JSON.parse(request!.body!);
    assert.deepEqual(Object.keys(payload).sort(), ['document', 'expectedRevision', 'operationId']);
    assert.deepEqual(Object.keys(payload.document).sort(), ['formatVersion', 'systemId', 'tasks']);
    assert.equal(request!.body!.includes('synthetic-key-marker'), false);
    assert.equal(request!.body!.includes('synthetic-private-note'), false);
    assert.equal(request!.body!.includes(user.email), false);
    assert.equal(request!.body!.includes(user.id), false);
  } finally { f.store.close(); }
});

test('the exact old 0.33 profile pending request still matches its independently recorded receipt hash', async () => {
  const f = fixture();
  try {
    const operationId: string = legacy.pending.request.operationId;
    assert.equal(createHash('sha256').update(legacy.requestJson).digest('hex'), legacy.requestHash);
    f.store.scope('account.profile_pending').put(origin + '|' + user.id, legacy.pending);
    f.server.receipts.set('profile|' + operationId, { requestHash: legacy.requestHash, body: 'historic', receipt: {
      operationId, revision: 8, deleted: false, updatedAt: '2026-11-09T09:01:00.000Z',
    } });
    await f.login();
    assert.equal((await f.profile.overview(user.id)).pending?.operationId, operationId);
    assert.equal((await f.profile.reconcile({ operationId, retry: false }, user.id)).status, 'ACKNOWLEDGED');
    assert.equal((await f.profile.overview(user.id)).pending, undefined);
    assert.equal((await f.cloud.overview(user.id)).pending, undefined);
  } finally { f.store.close(); }
});

test('a historical profile pending request is retried with the original exact fields and independent receipt hash', async () => {
  const f = fixture();
  try {
    const operationId: string = legacy.pending.request.operationId;
    f.store.scope('account.profile_pending').put(origin + '|' + user.id, legacy.pending);
    f.server.seed('profile', legacy.pending.request.document, 7);
    await f.login();
    assert.equal((await f.profile.reconcile({ operationId, retry: true, confirmOriginalRequest: true }, user.id)).status, 'ACKNOWLEDGED');
    const actual = f.server.calls.find(call => call.method === 'PUT' && call.path.endsWith('/learning-profile'));
    const oldRequest = JSON.parse(legacy.requestJson);
    delete oldRequest.kind;
    assert.equal(actual?.body, JSON.stringify(oldRequest));
    assert.equal(f.server.receipts.get('profile|' + operationId)?.requestHash, legacy.requestHash);
  } finally { f.store.close(); }
});

test('legacy-sized Chinese note responses remain readable after bounded byte streaming', async () => {
  const f = fixture();
  try {
    const text = '学'.repeat(18000);
    f.server.notes = Array.from({ length: 100 }, (_, index) => ({ id: randomUUID(), title: '笔记' + index, body: text, revision: 1, updatedAt: '2026-11-09T09:00:00.000Z' }));
    assert.ok(Buffer.byteLength(JSON.stringify({ items: f.server.notes })) > 5_000_000);
    await f.login();
    assert.equal((await f.account.notes(user.id)).items.length, 100);
  } finally { f.store.close(); }
});

test('a valid plan response larger than three million characters is accepted', async () => {
  const f = fixture();
  try {
    const plan = document(Array.from({ length: 5000 }, () => task({ title: '\u0001'.repeat(120), subject: '\u0002'.repeat(30) })));
    const encoded = JSON.stringify({ revision: 1, deleted: false, updatedAt: '2026-11-09T09:00:00.000Z', document: plan });
    assert.ok(encoded.length > 3_000_000);
    assert.ok(Buffer.byteLength(encoded) < MAX_PLAN_DOCUMENT_BYTES);
    f.server.seed('plan', plan);
    await f.login();
    assert.equal((await f.cloud.overview(user.id)).state.document?.tasks.length, 5000);
  } finally { f.store.close(); }
});

test('an oversized plan response is cancelled while streaming before the source finishes', async () => {
  const f = fixture();
  let reads = 0, cancelled = false;
  try {
    f.server.planResponse = () => new Response(new ReadableStream({
      pull(controller) { reads++; if (reads <= 20) controller.enqueue(new Uint8Array(1024 * 1024).fill(120)); else controller.close(); },
      cancel() { cancelled = true; },
    }), { status: 200 });
    await f.login();
    await assert.rejects(f.cloud.overview(user.id), codeIs('ACCOUNT_RESPONSE_INVALID'));
    assert.equal(cancelled, true);
    assert.ok(reads < 20);
  } finally { f.store.close(); }
});

test('plan count, encoded byte size and Unicode limits are enforced without rejecting emoji', () => {
  const tenThousand = Array.from({ length: 10000 }, () => task());
  assert.equal(accountPlanDocumentSchema.safeParse(document(tenThousand)).success, true);
  assert.equal(accountPlanDocumentSchema.safeParse(document([...tenThousand, task()])).success, false);
  const huge = document(tenThousand.map(item => ({ ...item, title: '\u0001'.repeat(120), subject: '\u0002'.repeat(30) })));
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) > MAX_PLAN_DOCUMENT_BYTES);
  assert.equal(accountPlanDocumentSchema.safeParse(huge).success, false);
  for (const bad of ['坏\0字符', '坏\uD800字符', '坏\uDC00字符']) {
    assert.equal(accountPlanDocumentSchema.safeParse(document([task({ title: bad })])).success, false);
  }
  assert.equal(accountPlanDocumentSchema.safeParse(document([task({ title: '练习😀' })])).success, true);
});

test('a plan at exactly 8MiB is accepted and one more encoded byte is rejected', () => {
  const plan = document(Array.from({ length: 10000 }, () => task({ title: '\u0001', subject: '' })));
  let remaining = MAX_PLAN_DOCUMENT_BYTES - Buffer.byteLength(JSON.stringify(plan));
  assert.ok(remaining > 0);
  for (const item of plan.tasks) {
    const titleControls = Math.min(119, Math.floor(remaining / 6));
    item.title += '\u0001'.repeat(titleControls);
    remaining -= titleControls * 6;
    const subjectControls = Math.min(30, Math.floor(remaining / 6));
    item.subject = '\u0002'.repeat(subjectControls);
    remaining -= subjectControls * 6;
    if (remaining > 0 && remaining < 6 && item.subject.length + remaining <= 30) {
      item.subject += 'x'.repeat(remaining);
      remaining = 0;
    }
    if (!remaining) break;
  }
  assert.equal(remaining, 0);
  assert.equal(Buffer.byteLength(JSON.stringify(plan)), MAX_PLAN_DOCUMENT_BYTES);
  assert.equal(accountPlanDocumentSchema.safeParse(plan).success, true);
  const adjustable = plan.tasks.find(item => item.subject.length < 30)!;
  adjustable.subject += 'x';
  assert.equal(Buffer.byteLength(JSON.stringify(plan)), MAX_PLAN_DOCUMENT_BYTES + 1);
  assert.equal(accountPlanDocumentSchema.safeParse(plan).success, false);
});

test('ten thousand valid tasks can be adopted and saved through the client service', async () => {
  const f = fixture();
  try {
    const previous = f.learning.addTask(task({ title: '将被替换的本机项目' }));
    const incoming = document(Array.from({ length: 10000 }, (_, index) => task({
      title: '计划项目' + index, subject: index % 2 ? 'paper1' : '自定义科目', done: index % 3 === 0,
    })));
    f.server.seed('plan', incoming);
    await f.login();
    const preview = await f.cloud.preview({ action: 'adopt' }, user.id);
    assert.equal(preview.document?.tasks.length, 10000);
    const result = await f.cloud.confirm(confirmation(preview), user.id);
    assert.equal(result.localRevision, 2);
    const adopted = f.learning.tasks();
    assert.equal(adopted.length, 10000);
    assert.equal(adopted.some(item => item.id === previous.id), false);
    assert.equal(adopted.filter(item => item.done).length, 3334);
    assert.equal(adopted[1].subject, 'paper1');
    const save = await f.cloud.preview({ action: 'save' }, user.id);
    assert.equal(save.document?.tasks.length, 10000);
    assert.equal((await f.cloud.confirm(confirmation(save), user.id)).cloudRevision, 2);
    assert.equal((f.server.state('plan').document as AccountPlanDocument).tasks.length, 10000);
  } finally { f.store.close(); }
});
