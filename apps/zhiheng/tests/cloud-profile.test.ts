import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createStore } from '../server/storage.js';
import { knowledgeService } from '../server/modules/knowledge/index.js';
import { learningService } from '../server/modules/learning/index.js';
import { p2Service } from '../server/modules/p2/index.js';
import { accountConnection } from '../server/modules/account/connection.js';
import { accountService } from '../server/modules/account/index.js';
import { cloudProfileService } from '../server/modules/account/cloud-profile.js';
import { accountProfileDocumentSchema, accountProfileWriteSchema, type AccountProfileDocument, type AccountProfileState } from '../../../packages/contracts/src/learning-profile.js';
import type { CloudProfilePreview } from '../shared/cloud-profile.js';

const originA = 'http://127.0.0.1:4317';
const originB = 'https://other-account.example.test';
const password = 'synthetic-profile-password';
const userA = { id: randomUUID(), email: 'profile-a@example.test', displayName: '用户甲' };
const userB = { id: randomUUID(), email: 'profile-b@example.test', displayName: '用户乙' };
const csrf = 'a'.repeat(64);
const now = () => new Date().toISOString();
const codeIs = (code: string) => (error: unknown) => error instanceof Error && 'code' in error && error.code === code;
const confirmation = (preview: CloudProfilePreview) => ({ id: preview.id, operationId: preview.operationId, fingerprint: preview.fingerprint });

test('an older adopt preview cannot bypass a subsequently unresolved save from another window', async () => {
  const f = fixture();
  try {
    enroll(f);
    f.server.seed(originA, userA.id, document('账号现有档案'));
    await f.login();
    const upload = await f.cloud.preview({ action: 'save' }, userA.id);
    const adoption = await f.cloud.preview({ action: 'adopt' }, userA.id);
    const before = structuredClone(f.p2.accountSnapshot());
    f.server.loseNextWriteBeforeCommit = true;
    await assert.rejects(f.cloud.confirm(confirmation(upload), userA.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    await assert.rejects(f.cloud.confirm(confirmation(adoption), userA.id), codeIs('PROFILE_RESULT_PENDING'));
    assert.deepEqual(f.p2.accountSnapshot(), before);
    assert.equal((await f.cloud.overview(userA.id)).pending?.operationId, upload.operationId);
  } finally { f.store.close(); }
});

function document(name: string, subject: 'accounting' | 'audit' = 'accounting'): AccountProfileDocument {
  return accountProfileDocumentSchema.parse({
    formatVersion: 1,
    profile: { displayName: name, targetYear: 2027, dailyMinutes: 60, stage: 'professional', subjects: [subject], systemId: 'CN_CPA' },
    setup: { completed: true, value: { foundation: 'new', occupation: 'working', studiedSubjects: [], passedSubjects: [],
      yearsToComplete: 3, weekdayMinutes: 50, weekendMinutes: 100, unavailableWeekdays: [0],
      annualSubjects: [subject], annualPapers: [], examDate: '2027-10-24' } },
  });
}

type ProfileRequest = { url: URL; method: string; body?: Record<string, unknown> };
type SavedReceipt = { request: string; requestHash: string; result: { operationId: string; revision: number; deleted: boolean; updatedAt: string } };

class SyntheticServer {
  readonly calls: ProfileRequest[] = [];
  readonly states = new Map<string, AccountProfileState>();
  readonly receipts = new Map<string, SavedReceipt>();
  readonly identities = new Map<string, typeof userA>();
  supportsProfiles = true;
  loseNextWriteResponse = false;
  loseNextWriteBeforeCommit = false;
  corruptReceiptHash = false;
  writeCount = 0;

  private key(origin: string, userId: string) { return origin + '|' + userId; }
  private json(value: unknown, status = 200, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
  }
  state(origin: string, userId: string): AccountProfileState {
    return this.states.get(this.key(origin, userId)) ?? { revision: 0, deleted: false, updatedAt: null, document: null };
  }
  seed(origin: string, userId: string, value: AccountProfileDocument | null, revision = 1) {
    this.states.set(this.key(origin, userId), { revision, deleted: value === null, updatedAt: now(), document: value });
  }
  transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    this.calls.push({ url, method, body });
    if (url.pathname === '/api/v1/health') return this.json({ status: 'ok', examSystem: 'CN_CPA', phase: 'P1',
      apiProtocol: 'duli-account-v1', capabilities: this.supportsProfiles ? ['learning-profile-v1'] : [] });
    if (url.pathname === '/api/v1/auth/login') {
      const user = body?.email === userA.email ? userA : userB;
      const token = createHash('sha256').update(randomUUID()).digest('hex');
      this.identities.set(token, user);
      return this.json({ user, csrfToken: csrf }, 200, { 'set-cookie': 'cpa_session=' + token + '; HttpOnly; Path=/' });
    }
    const token = new Headers(init?.headers).get('cookie')?.replace('cpa_session=', '');
    const user = token ? this.identities.get(token) : undefined;
    if (!user) return this.json({ code: 'SESSION_EXPIRED', message: '会话失效' }, 401);
    if (url.pathname === '/api/v1/auth/logout') {
      this.identities.delete(token!);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.startsWith('/api/v1/learning-profile/operations/')) {
      const operationId = url.pathname.split('/').at(-1)!;
      const receipt = this.receipts.get(this.key(url.origin, user.id) + '|' + operationId);
      return receipt ? this.json({ receipt: receipt.result, requestHash: this.corruptReceiptHash ? '0'.repeat(64) : receipt.requestHash })
        : this.json({ code: 'OPERATION_NOT_FOUND', message: '尚无回执' }, 404);
    }
    if (url.pathname !== '/api/v1/learning-profile') throw Error('Unexpected synthetic endpoint');
    if (method === 'GET') return this.json(this.state(url.origin, user.id));
    if (method !== 'PUT' && method !== 'DELETE') throw Error('Unexpected synthetic method');
    const operationId = String(body?.operationId);
    const receiptKey = this.key(url.origin, user.id) + '|' + operationId;
    const request = JSON.stringify({ method, body });
    const old = this.receipts.get(receiptKey);
    if (old) return old.request === request ? this.json(old.result)
      : this.json({ code: 'IDEMPOTENCY_CONFLICT', message: '操作内容已变化' }, 409);
    if (this.loseNextWriteBeforeCommit) {
      this.loseNextWriteBeforeCommit = false;
      throw Error('synthetic transport failure before server commit');
    }
    const current = this.state(url.origin, user.id);
    if (body?.expectedRevision !== current.revision) return this.json({ code: 'VERSION_CONFLICT', message: '云端档案已变化' }, 409);
    const updatedAt = now();
    const deleted = method === 'DELETE';
    const result = { operationId, revision: current.revision + 1, deleted, updatedAt };
    this.states.set(this.key(url.origin, user.id), { revision: result.revision, deleted, updatedAt,
      document: deleted ? null : accountProfileDocumentSchema.parse(body?.document) });
    const canonical = accountProfileWriteSchema.parse({ ...body, kind: deleted ? 'delete' : 'save' });
    const requestHash = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    this.receipts.set(receiptKey, { request, requestHash, result });
    this.writeCount++;
    if (this.loseNextWriteResponse) {
      this.loseNextWriteResponse = false;
      throw Error('synthetic response lost after server commit');
    }
    return this.json(result);
  };
}

function fixture(origin = originA, server = new SyntheticServer(), dataPath = ':memory:') {
  const store = createStore(dataPath);
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const p2 = p2Service(store, learning);
  const knowledge = knowledgeService(store.scope('knowledge.notes'));
  const settings = origin === originA ? accountConnection(store) : undefined;
  const account = accountService(store, knowledge, origin, 'desktop', { connection: settings, transport: server.transport });
  const cloud = cloudProfileService(store, account, { snapshot: p2.accountSnapshot, adopt: p2.adoptAccountProfile });
  const login = (user = userA) => account.login({ email: user.email, password });
  return { store, learning, p2, knowledge, settings, account, cloud, server, login };
}

function enroll(f: ReturnType<typeof fixture>) {
  const original = document('本机原档案');
  const input = { profile: original.profile, setup: original.setup.value!, revision: 0, startDate: '2026-11-09', days: 2 };
  const preview = f.p2.previewEnrollment(input);
  f.p2.confirmEnrollment({ input, fingerprint: preview.fingerprint, operationId: randomUUID() });
  return original;
}

test('preview and actual cloud write contain only the selected profile and setup', async () => {
  const f = fixture();
  try {
    const expected = enroll(f);
    f.store.scope('synthetic.private').put('local', { modelKey: 'synthetic-secret-marker', text: 'private-notes-marker' });
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    assert.deepEqual(preview.document, expected);
    assert.equal(JSON.stringify(preview).includes('synthetic-secret-marker'), false);
    assert.equal(JSON.stringify(preview).includes('private-notes-marker'), false);
    const saved = await f.cloud.confirm(confirmation(preview), userA.id);
    assert.equal(saved.cloudRevision, 1);
    const request = f.server.calls.find(call => call.url.pathname.endsWith('/learning-profile') && call.method === 'PUT');
    assert.deepEqual(request?.body?.document, expected);
    assert.deepEqual(Object.keys(request!.body!).sort(), ['document', 'expectedRevision', 'operationId']);
  } finally { f.store.close(); }
});

test('a local profile change invalidates the preview before any cloud write', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    f.learning.saveProfile({ ...f.learning.profile(), displayName: '预览后的修改' });
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('LOCAL_PROFILE_CHANGED'));
    assert.equal(f.server.writeCount, 0);
  } finally { f.store.close(); }
});

test('adoption increases local setup revision atomically without creating tasks or altering progress', async () => {
  const f = fixture();
  try {
    enroll(f);
    const installed = f.p2.snapshot().packs[0];
    f.p2.saveProgress({ packKey: installed.key, lessonId: installed.pack.lessons[0].id, completed: true,
      draft: '原有进度', acknowledgePractice: true, expectedRevision: 0 });
    const tasks = structuredClone(f.learning.tasks());
    const progress = structuredClone(f.p2.snapshot().progress);
    const priorRevision = f.p2.snapshot().setup.revision;
    const cloudDocument = document('云端档案', 'audit');
    f.server.seed(originA, userA.id, cloudDocument);
    await f.login();
    const preview = await f.cloud.preview({ action: 'adopt' }, userA.id);
    const applied = await f.cloud.confirm(confirmation(preview), userA.id);
    assert.equal(applied.localRevision, priorRevision + 1);
    assert.deepEqual(f.learning.profile(), cloudDocument.profile);
    assert.deepEqual(f.p2.snapshot().setup.value, cloudDocument.setup.value);
    assert.deepEqual(f.learning.tasks(), tasks);
    assert.deepEqual(f.p2.snapshot().progress, progress);
  } finally { f.store.close(); }
});

test('adoption rolls back local changes and its receipt if the transaction fails', async () => {
  const f = fixture();
  try {
    const before = structuredClone(f.p2.accountSnapshot());
    f.server.seed(originA, userA.id, document('拟采用云档案'));
    let fail = true;
    const cloud = cloudProfileService(f.store, f.account, { snapshot: f.p2.accountSnapshot, adopt: value => {
      const applied = f.p2.adoptAccountProfile(value);
      if (fail) throw Error('synthetic failure after local changes');
      return applied;
    } });
    await f.login();
    const preview = await cloud.preview({ action: 'adopt' }, userA.id);
    await assert.rejects(cloud.confirm(confirmation(preview), userA.id), /synthetic failure/);
    assert.deepEqual(f.p2.accountSnapshot(), before);
    fail = false;
    assert.equal((await cloud.confirm(confirmation(preview), userA.id)).reused, false);
    assert.equal(f.learning.profile().displayName, '拟采用云档案');
  } finally { f.store.close(); }
});

test('repeating an already adopted confirmation never overwrites later local edits', async () => {
  const f = fixture();
  try {
    f.server.seed(originA, userA.id, document('云端原值'));
    await f.login();
    const preview = await f.cloud.preview({ action: 'adopt' }, userA.id);
    assert.equal((await f.cloud.confirm(confirmation(preview), userA.id)).reused, false);
    f.learning.saveProfile({ ...f.learning.profile(), displayName: '之后的本机修改' });
    assert.equal((await f.cloud.confirm(confirmation(preview), userA.id)).reused, true);
    assert.equal(f.learning.profile().displayName, '之后的本机修改');
  } finally { f.store.close(); }
});

test('a changed or deleted cloud document invalidates an adoption preview', async () => {
  for (const changed of [document('另一设备的新版本', 'audit'), null]) {
    const f = fixture();
    try {
      f.server.seed(originA, userA.id, document('预览时的档案'));
      await f.login();
      const before = structuredClone(f.p2.accountSnapshot());
      const preview = await f.cloud.preview({ action: 'adopt' }, userA.id);
      f.server.seed(originA, userA.id, changed, 2);
      await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('CLOUD_PROFILE_CHANGED'));
      assert.deepEqual(f.p2.accountSnapshot(), before);
    } finally { f.store.close(); }
  }
});

test('a confirmed operation identity cannot be reused for a different confirmation', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    await f.cloud.confirm(confirmation(preview), userA.id);
    const changed = { ...confirmation(preview), fingerprint: '0'.repeat(64) };
    await assert.rejects(f.cloud.confirm(changed, userA.id), codeIs('IDEMPOTENCY_CONFLICT'));
    assert.equal(f.server.writeCount, 1);
  } finally { f.store.close(); }
});

test('logout and logging back into the same account invalidate an unconfirmed preview', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    await f.account.logout(userA.id);
    await f.login();
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('PROFILE_PREVIEW_EXPIRED'));
    assert.equal(f.server.writeCount, 0);
  } finally { f.store.close(); }
});

test('account switch rejects old-owner requests and old preview tokens', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    await f.account.logout(userA.id);
    await f.login(userB);
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('ACCOUNT_CHANGED'));
    await assert.rejects(f.cloud.confirm(confirmation(preview), userB.id), codeIs('PROFILE_PREVIEW_EXPIRED'));
    assert.equal(f.server.writeCount, 0);
  } finally { f.store.close(); }
});

test('saving another service endpoint blocks the old preview before contacting the server', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    await f.account.configure({ origin: originB, expectedRevision: 0, confirmSignOut: true });
    const requestsBefore = f.server.calls.length;
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('ACCOUNT_CONNECTION_RESTART_REQUIRED'));
    assert.equal(f.server.calls.length, requestsBefore);
  } finally { f.store.close(); }
});

test('a receipt on one service cannot authorize the same operation on another service', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    await f.cloud.confirm(confirmation(preview), userA.id);
    const accountB = accountService(f.store, f.knowledge, originB, 'desktop', { transport: f.server.transport });
    const cloudB = cloudProfileService(f.store, accountB, { snapshot: f.p2.accountSnapshot, adopt: f.p2.adoptAccountProfile });
    await accountB.login({ email: userA.email, password });
    await assert.rejects(cloudB.confirm(confirmation(preview), userA.id), codeIs('PROFILE_PREVIEW_EXPIRED'));
    assert.equal(f.server.state(originB, userA.id).revision, 0);
  } finally { f.store.close(); }
});

test('an unconfirmed preview expires after five minutes', async () => {
  const f = fixture();
  const actualNow = Date.now;
  let clock = actualNow();
  Date.now = () => clock;
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    clock += 300_001;
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('PROFILE_PREVIEW_EXPIRED'));
    assert.equal(f.server.writeCount, 0);
  } finally { Date.now = actualNow; f.store.close(); }
});

test('a lost reply after cloud commit retries the same operation and request without a second write', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    f.server.loseNextWriteResponse = true;
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    assert.equal(f.server.state(originA, userA.id).revision, 1);
    const result = await f.cloud.confirm(confirmation(preview), userA.id);
    assert.equal(result.cloudRevision, 1);
    assert.equal(f.server.writeCount, 1);
    const writes = f.server.calls.filter(call => call.url.pathname.endsWith('/learning-profile') && call.method === 'PUT');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0].body, writes[1].body);
    assert.equal(writes[0].body?.operationId, preview.operationId);
  } finally { f.store.close(); }
});

test('a committed response loss survives service restart and preview expiry, then reconciles without rewriting', async () => {
  const root = resolve('work/tasks/duli-server-s5-s8-20261109/tmp/cloud-profile-tests');
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'restart-'));
  const dataPath = join(directory, 'study.db');
  const server = new SyntheticServer();
  let f = fixture(originA, server, dataPath);
  let closed = false;
  const actualNow = Date.now;
  let clock = actualNow();
  Date.now = () => clock;
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    server.loseNextWriteResponse = true;
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    assert.equal(server.writeCount, 1);
    f.learning.saveProfile({ ...f.learning.profile(), displayName: '响应丢失后的本机修改' });
    f.store.close(); closed = true;
    clock += 300_001;
    f = fixture(originA, server, dataPath); closed = false;
    await f.login();
    const recovered = await f.cloud.overview(userA.id);
    assert.equal(recovered.pending?.operationId, preview.operationId);
    assert.deepEqual(recovered.pending?.kind, 'save');
    assert.deepEqual(recovered.pending?.kind === 'save' && recovered.pending.document, preview.document);
    await assert.rejects(f.cloud.preview({ action: 'save' }, userA.id), codeIs('PROFILE_RESULT_PENDING'));
    const reconciled = await f.cloud.reconcile({ operationId: preview.operationId, retry: false }, userA.id);
    assert.equal(reconciled.status, 'ACKNOWLEDGED');
    assert.equal((await f.cloud.overview(userA.id)).pending, undefined);
    assert.equal(f.learning.profile().displayName, '响应丢失后的本机修改');
    assert.equal(server.writeCount, 1);
    assert.equal(server.calls.filter(call => call.method === 'PUT' && call.url.pathname.endsWith('/learning-profile')).length, 1);
  } finally {
    Date.now = actualNow;
    if (!closed) f.store.close();
    assert.equal(dirname(directory), root);
    assert.ok(basename(directory).startsWith('restart-'));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an unconfirmed cloud outcome remains pending until the original request is explicitly retried', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    f.server.loseNextWriteBeforeCommit = true;
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    const reloaded = cloudProfileService(f.store, f.account, { snapshot: f.p2.accountSnapshot, adopt: f.p2.adoptAccountProfile });
    await f.account.logout(userA.id);
    await f.login();
    const unknown = await reloaded.reconcile({ operationId: preview.operationId, retry: false }, userA.id);
    assert.equal(unknown.status, 'UNKNOWN');
    assert.equal((await reloaded.overview(userA.id)).pending?.operationId, preview.operationId);
    await assert.rejects(reloaded.preview({ action: 'save' }, userA.id), codeIs('PROFILE_RESULT_PENDING'));
    await assert.rejects(reloaded.reconcile({ operationId: preview.operationId, retry: true }, userA.id), codeIs('PROFILE_RETRY_CONFIRM_REQUIRED'));
    assert.equal(f.server.writeCount, 0);
    const result = await reloaded.reconcile({ operationId: preview.operationId, retry: true, confirmOriginalRequest: true }, userA.id);
    assert.equal(result.status, 'ACKNOWLEDGED');
    assert.equal(f.server.writeCount, 1);
    const writes = f.server.calls.filter(call => call.method === 'PUT' && call.url.pathname.endsWith('/learning-profile'));
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0].body, writes[1].body);
  } finally { f.store.close(); }
});

test('a mismatching remote receipt keeps the original request pending for investigation', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    f.server.loseNextWriteResponse = true;
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    f.server.corruptReceiptHash = true;
    await assert.rejects(f.cloud.reconcile({ operationId: preview.operationId, retry: false }, userA.id), codeIs('PROFILE_RESPONSE_INVALID'));
    assert.equal((await f.cloud.overview(userA.id)).pending?.operationId, preview.operationId);
    assert.equal(f.server.writeCount, 1);
  } finally { f.store.close(); }
});

test('a definitive version conflict closes the pending request and permits a fresh preview', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    f.server.loseNextWriteBeforeCommit = true;
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    f.server.seed(originA, userA.id, document('另一设备已修改'), 1);
    await assert.rejects(f.cloud.reconcile({ operationId: preview.operationId, retry: true, confirmOriginalRequest: true }, userA.id), codeIs('VERSION_CONFLICT'));
    assert.equal((await f.cloud.overview(userA.id)).pending, undefined);
    assert.equal((await f.cloud.preview({ action: 'save' }, userA.id)).cloudRevision, 1);
    assert.equal(f.store.scope<{ code: string }>('account.profile_failures').all()[0].code, 'VERSION_CONFLICT');
  } finally { f.store.close(); }
});

test('pending operations stay scoped to their original account and service', async () => {
  const f = fixture();
  try {
    await f.login();
    const preview = await f.cloud.preview({ action: 'save' }, userA.id);
    f.server.loseNextWriteBeforeCommit = true;
    await assert.rejects(f.cloud.confirm(confirmation(preview), userA.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    await f.account.logout(userA.id);
    await f.login(userB);
    assert.equal((await f.cloud.overview(userB.id)).pending, undefined);
    await assert.rejects(f.cloud.reconcile({ operationId: preview.operationId, retry: false }, userB.id), codeIs('PROFILE_PENDING_CHANGED'));
    const accountB = accountService(f.store, f.knowledge, originB, 'desktop', { transport: f.server.transport });
    const otherService = cloudProfileService(f.store, accountB, { snapshot: f.p2.accountSnapshot, adopt: f.p2.adoptAccountProfile });
    await accountB.login({ email: userA.email, password });
    assert.equal((await otherService.overview(userA.id)).pending, undefined);
    await assert.rejects(otherService.reconcile({ operationId: preview.operationId, retry: false }, userA.id), codeIs('PROFILE_PENDING_CHANGED'));
    await f.account.logout(userB.id);
    await f.login();
    assert.equal((await f.cloud.overview(userA.id)).pending?.operationId, preview.operationId);
  } finally { f.store.close(); }
});

test('delete tombstone preserves later saves against an old repeated confirmation', async () => {
  const f = fixture();
  try {
    f.server.seed(originA, userA.id, document('待删除的云档案'));
    await f.login();
    const remove = await f.cloud.preview({ action: 'delete' }, userA.id);
    assert.equal((await f.cloud.confirm(confirmation(remove), userA.id)).cloudRevision, 2);
    assert.equal(f.server.state(originA, userA.id).deleted, true);
    await assert.rejects(f.cloud.preview({ action: 'adopt' }, userA.id), codeIs('CLOUD_PROFILE_EMPTY'));
    const restore = await f.cloud.preview({ action: 'save' }, userA.id);
    assert.equal(restore.cloudRevision, 2);
    assert.equal((await f.cloud.confirm(confirmation(restore), userA.id)).cloudRevision, 3);
    assert.equal((await f.cloud.confirm(confirmation(remove), userA.id)).reused, true);
    assert.equal(f.server.state(originA, userA.id).deleted, false);
    assert.equal(f.server.state(originA, userA.id).revision, 3);
    assert.equal(f.server.writeCount, 2);
  } finally { f.store.close(); }
});

test('a late conflict from an old request cannot remove a newer pending operation', { timeout: 5000 }, async () => {
  const f = fixture();
  let releaseFirst: (() => void) | undefined;
  let signalFirst: (() => void) | undefined;
  const held = new Promise<void>(resolve => { releaseFirst = resolve; });
  const started = new Promise<void>(resolve => { signalFirst = resolve; });
  let firstWrite = true;
  const delayedTransport: typeof fetch = async (input, init) => {
    const response = await f.server.transport(input, init);
    if (firstWrite && init?.method === 'PUT' && new URL(String(input)).pathname.endsWith('/learning-profile')) {
      firstWrite = false;
      assert.equal(response.status, 409);
      signalFirst!();
      await held;
    }
    return response;
  };
  try {
    const accountA = accountService(f.store, f.knowledge, originA, 'desktop', { transport: delayedTransport });
    const accountB = accountService(f.store, f.knowledge, originA, 'desktop', { transport: f.server.transport });
    const cloudA = cloudProfileService(f.store, accountA, { snapshot: f.p2.accountSnapshot, adopt: f.p2.adoptAccountProfile });
    const cloudB = cloudProfileService(f.store, accountB, { snapshot: f.p2.accountSnapshot, adopt: f.p2.adoptAccountProfile });
    await accountA.login({ email: userA.email, password });
    await accountB.login({ email: userA.email, password });
    const old = await cloudA.preview({ action: 'save' }, userA.id);
    f.server.seed(originA, userA.id, document('另一设备提交的档案'), 1);
    const oldResponse = cloudA.confirm(confirmation(old), userA.id);
    await started;
    await assert.rejects(cloudB.reconcile({ operationId: old.operationId, retry: true, confirmOriginalRequest: true }, userA.id), codeIs('VERSION_CONFLICT'));
    const newer = await cloudB.preview({ action: 'save' }, userA.id);
    f.server.loseNextWriteResponse = true;
    await assert.rejects(cloudB.confirm(confirmation(newer), userA.id), codeIs('ACCOUNT_SERVICE_UNAVAILABLE'));
    assert.equal((await cloudB.overview(userA.id)).pending?.operationId, newer.operationId);
    releaseFirst!();
    await assert.rejects(oldResponse, codeIs('VERSION_CONFLICT'));
    assert.equal((await cloudB.overview(userA.id)).pending?.operationId, newer.operationId);
  } finally {
    releaseFirst?.();
    f.store.close();
  }
});

test('old health without the profile capability rejects before making a profile request', async () => {
  const f = fixture();
  try {
    f.server.supportsProfiles = false;
    await f.login();
    await assert.rejects(f.cloud.overview(userA.id), codeIs('ACCOUNT_PROFILE_UNAVAILABLE'));
    assert.equal(f.server.calls.some(call => call.url.pathname.endsWith('/learning-profile')), false);
  } finally { f.store.close(); }
});

test('an inconsistent old local setup can be repaired by explicitly adopting a valid cloud profile', async () => {
  const f = fixture();
  try {
    const desired = document('核对后的云档案', 'audit');
    f.server.seed(originA, userA.id, desired);
    f.store.scope('learning.setup').put('local', { revision: 4, completed: true, value: desired.setup.value, updatedAt: now() });
    await f.login();
    const initial = await f.cloud.overview(userA.id);
    assert.equal(initial.local, null);
    assert.match(initial.localError!, /不一致/);
    await assert.rejects(f.cloud.preview({ action: 'save' }, userA.id), codeIs('LOCAL_PROFILE_INVALID'));
    const preview = await f.cloud.preview({ action: 'adopt' }, userA.id);
    const result = await f.cloud.confirm(confirmation(preview), userA.id);
    assert.equal(result.localRevision, 5);
    const repaired = await f.cloud.overview(userA.id);
    assert.deepEqual(repaired.local, desired);
    assert.equal(repaired.localError, undefined);
  } finally { f.store.close(); }
});
