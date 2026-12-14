import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { accountOriginSchema } from '../shared/account-connection.js';
import { createStore } from '../server/storage.js';
import { knowledgeService } from '../server/modules/knowledge/index.js';
import { accountConnection } from '../server/modules/account/connection.js';
import { accountService, AccountError } from '../server/modules/account/index.js';
import { createApp } from '../server/app.js';

const userId = randomUUID();
const noteId = randomUUID();
const localOrigin = 'http://127.0.0.1:4317';
const originA = 'https://account-a.example.test';
const originB = 'https://account-b.example.test';
const cookie = 'cpa_session=' + 'a'.repeat(64);
const csrf = 'b'.repeat(64);
const password = 'synthetic-test-password';
const credentials = { email: 'synthetic@example.test', password };
const user = { id: userId, email: credentials.email, displayName: '测试用户' };
const change = (origin: string, expectedRevision: number) => ({ origin, expectedRevision, confirmSignOut: true });

test('Electron SSL handshake rejections expose the safe TLS connection error', async () => {
  const store = createStore(':memory:');
  try {
    const knowledge = knowledgeService(store.scope('knowledge.notes'));
    const service = accountService(store, knowledge, originA, 'desktop', { transport: async () => { throw Error('net::ERR_SSL_UNRECOGNIZED_NAME_ALERT'); } });
    const status = await service.status();
    assert.equal(status.available, false);
    assert.equal(status.code, 'ACCOUNT_TLS_INVALID');
    assert.equal(status.message?.includes('net::'), false);
  } finally { store.close(); }
});

type Captured = { url: URL; method: string; headers: Headers; body?: Record<string, unknown>; credentials?: RequestCredentials };
type FakeOptions = {
  protocol?: string;
  rejectNotes?: boolean;
  onLogin?: () => Promise<void>;
};

function fakeServer(options: FakeOptions = {}) {
  const calls: Captured[] = [];
  const created = new Map<string, object>();
  let rejectNotes = options.rejectNotes ?? false;
  const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const headers = new Headers(init?.headers);
    calls.push({ url, method, headers, body, credentials: init?.credentials });
    const path = url.pathname;
    if (path === '/api/v1/health') {
      return json({ status: 'ok', examSystem: 'CN_CPA', phase: 'P1',
        ...(options.protocol ? { apiProtocol: options.protocol } : {}) });
    }
    if (path === '/api/v1/auth/login' || path === '/api/v1/auth/register') {
      await options.onLogin?.();
      return json({ user, csrfToken: csrf }, 200, { 'set-cookie': cookie + '; HttpOnly; Path=/' });
    }
    if (path === '/api/v1/auth/me') return json({ user, csrfToken: csrf });
    if (path === '/api/v1/auth/logout') return new Response(null, { status: 204 });
    if (path === '/api/v1/auth/sessions') return json({ items: [] });
    if (path.startsWith('/api/v1/auth/sessions/') && method === 'DELETE') return new Response(null, { status: 204 });
    if (path.startsWith('/api/v1/notes') && rejectNotes) return json({ code: 'SESSION_EXPIRED', message: '会话已失效' }, 401);
    if (path === '/api/v1/notes' && method === 'GET') return json({ items: [] });
    if (path === '/api/v1/notes' && method === 'POST') {
      const operation = String(body?.operationId);
      const key = url.origin + '|' + operation;
      let item = created.get(key);
      if (!item) {
        item = { id: randomUUID(), title: body?.title, body: body?.body, revision: 1, updatedAt: new Date().toISOString() };
        created.set(key, item);
      }
      return json({ item });
    }
    if (path.startsWith('/api/v1/notes/') && method === 'GET') {
      return json({ item: { id: noteId, title: '云笔记 ' + url.hostname, body: '合成内容', revision: 1, updatedAt: new Date().toISOString() } });
    }
    if (path.startsWith('/api/v1/notes/') && method === 'PUT') return json({ item: { id: noteId, ...body, revision: 2, updatedAt: new Date().toISOString() } });
    if (path.startsWith('/api/v1/notes/') && method === 'DELETE') return new Response(null, { status: 204 });
    throw Error('Unexpected synthetic request');
  };
  return { transport, calls, setRejectNotes(value: boolean) { rejectNotes = value; } };
}

function fixture(base = localOrigin, options: FakeOptions = {}) {
  const store = createStore(':memory:');
  const knowledge = knowledgeService(store.scope('knowledge.notes'), {
    transaction: operation => store.transaction(operation),
    operations: store.scope('knowledge.operations'),
    tombstones: store.scope('knowledge.tombstones'),
    journal: store.scope('knowledge.events'),
  });
  const server = fakeServer(options);
  const service = accountService(store, knowledge, base, 'desktop', { transport: server.transport });
  return { store, knowledge, server, service };
}

const hasCode = (code: string) => (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === code;

test('account origin is normalized and rejects credential, path, query and non-loopback HTTP', () => {
  assert.equal(accountOriginSchema.parse(' HTTPS://EXAMPLE.TEST:443/ '), 'https://example.test');
  assert.equal(accountOriginSchema.parse('http://127.0.0.1:4317/'), localOrigin);
  for (const value of [
    'https://user:password@example.test', 'https://example.test/path', 'https://example.test/?x=1',
    'https://example.test/#fragment', 'http://example.test', 'http://192.168.1.2:4317',
    'http://localhost:4317', 'file:///etc/passwd', 'https://example.test:99999',
  ]) assert.equal(accountOriginSchema.safeParse(value).success, false, value);
});

test('connection selection respects runtime, environment, saved and default priority', () => {
  const store = createStore(':memory:');
  try {
    assert.deepEqual(accountConnection(store).snapshot(), {
      activeOrigin: localOrigin, configuredOrigin: localOrigin, revision: 0, source: 'default',
      editable: true, restartRequired: false, configurationError: false,
    });
    accountConnection(store).save(change(originA, 0));
    assert.equal(accountConnection(store).snapshot().activeOrigin, originA);
    assert.equal(accountConnection(store).snapshot().source, 'saved');
    const env = accountConnection(store, undefined, originB);
    assert.equal(env.snapshot().activeOrigin, originB);
    assert.equal(env.snapshot().source, 'environment');
    assert.throws(() => env.save(change(originA, 1)), hasCode('ACCOUNT_CONNECTION_MANAGED'));
    const runtime = accountConnection(store, originA, originB);
    assert.equal(runtime.snapshot().activeOrigin, originA);
    assert.equal(runtime.snapshot().source, 'runtime');
    assert.equal(runtime.snapshot().editable, false);
    assert.throws(() => runtime.save(change(originB, 1)), hasCode('ACCOUNT_CONNECTION_MANAGED'));
  } finally { store.close(); }
});

test('changing a connection clears existing sessions, blocks requests and activates after restart', async () => {
  const { store, knowledge, server } = fixture();
  try {
    const connection = accountConnection(store);
    const service = accountService(store, knowledge, connection.snapshot().activeOrigin, 'desktop', { connection, transport: server.transport });
    const login = await service.login(credentials);
    assert.ok(service.nativeSession());
    assert.ok(service.hubSession(login.hubSession));
    const pending = await service.configure(change(originA, 0));
    assert.equal(pending.restartRequired, true);
    assert.equal(pending.activeOrigin, localOrigin);
    assert.equal(pending.configuredOrigin, originA);
    assert.equal(service.nativeSession(), undefined);
    assert.equal(service.hubSession(login.hubSession), undefined);
    const count = server.calls.length;
    await assert.rejects(service.notes(userId), hasCode('ACCOUNT_CONNECTION_RESTART_REQUIRED'));
    assert.equal(server.calls.length, count);
    const restarted = accountConnection(store);
    assert.equal(restarted.snapshot().activeOrigin, originA);
    assert.equal(restarted.snapshot().restartRequired, false);
    const next = accountService(store, knowledge, restarted.snapshot().activeOrigin, 'desktop', { connection: restarted, transport: server.transport });
    await next.login(credentials);
    assert.equal(server.calls.at(-1)?.url.origin, originA);
  } finally { store.close(); }
});

test('stale settings revisions reject conflicting changes without replacing the current origin', () => {
  const store = createStore(':memory:');
  try {
    const first = accountConnection(store);
    const second = accountConnection(store);
    const saved = first.save(change(originA, 0));
    assert.equal(saved.revision, 1);
    assert.throws(() => second.save(change(originB, 0)), hasCode('ACCOUNT_CONNECTION_CHANGED'));
    assert.equal(accountConnection(store).snapshot().activeOrigin, originA);
    assert.throws(() => first.save({ origin: originB, expectedRevision: 1, confirmSignOut: false }));
  } finally { store.close(); }
});

test('invalid saved connection is isolated from local notes and can be repaired', async () => {
  const { store, knowledge, server } = fixture();
  try {
    store.scope('account.connection').put('current', { origin: 'http://untrusted.example.test', revision: 3 });
    const connection = accountConnection(store);
    assert.equal(connection.snapshot().configurationError, true);
    const service = accountService(store, knowledge, connection.snapshot().activeOrigin, 'desktop', { connection, transport: server.transport });
    assert.equal((await service.status()).code, 'ACCOUNT_CONNECTION_INVALID');
    assert.equal(server.calls.length, 0);
    assert.equal(knowledge.save({ title: '本机仍可保存', content: '合成笔记', subject: 'general' }).title, '本机仍可保存');
    const fixed = await service.configure(change(localOrigin, 3));
    assert.equal(fixed.configurationError, false);
    assert.equal(fixed.revision, 4);
    assert.equal((await service.status()).available, true);
  } finally { store.close(); }
});

test('delayed login completes before a queued connection change, which clears the old session before later operations', { timeout: 5000 }, async () => {
  let announce!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { announce = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { store, knowledge, server } = fixture(localOrigin, { onLogin: async () => { announce(); await gate; } });
  try {
    const connection = accountConnection(store);
    const service = accountService(store, knowledge, localOrigin, 'desktop', { connection, transport: server.transport });
    const login = service.login(credentials);
    await started;
    const saved = service.configure(change(originA, 0));
    const queuedWrite = service.createNote({ title: '不能发送', body: '内容', operationId: randomUUID() }, userId);
    release();
    const first = await login;
    await saved;
    await assert.rejects(queuedWrite, hasCode('ACCOUNT_CONNECTION_RESTART_REQUIRED'));
    assert.equal(service.hubSession(first.hubSession), undefined);
    assert.equal(service.nativeSession(), undefined);
    assert.equal(server.calls.some(call => call.url.pathname === '/api/v1/notes' && call.method === 'POST'), false);
  } finally { release(); store.close(); }
});

test('the same account and note IDs on distinct services have independent import and export receipts', async () => {
  const { store, knowledge, server } = fixture();
  try {
    const first = accountService(store, knowledge, originA, 'desktop', { transport: server.transport });
    const second = accountService(store, knowledge, originB, 'desktop', { transport: server.transport });
    await first.login(credentials);
    await second.login(credentials);
    const input = { cloudId: noteId, expectedRevision: 1 };
    const firstCopy = await first.importNote(input, userId);
    assert.equal(firstCopy.created, true);
    assert.equal((await first.importNote(input, userId)).created, false);
    const secondCopy = await second.importNote(input, userId);
    assert.equal(secondCopy.created, true);
    assert.notEqual(firstCopy.note.id, secondCopy.note.id);
    assert.equal((await second.importNote(input, userId)).created, false);

    const local = knowledge.save({ title: '跨服务复制', content: '本机合成内容', subject: 'general' });
    const exportInput = { localId: local.id, revision: local.revision };
    const firstExport = await first.exportNote(exportInput, userId);
    const firstRetry = await first.exportNote(exportInput, userId);
    const secondExport = await second.exportNote(exportInput, userId);
    assert.equal(firstRetry.item.id, firstExport.item.id);
    assert.notEqual(secondExport.item.id, firstExport.item.id);
    const writes = server.calls.filter(call => call.url.pathname === '/api/v1/notes' && call.method === 'POST');
    assert.equal(writes.length, 3);
    assert.equal(writes[0].body?.operationId, writes[1].body?.operationId);
    assert.notEqual(writes[0].body?.operationId, writes[2].body?.operationId);
  } finally { store.close(); }
});

test('legacy receipts are reused only for the original default local service', async () => {
  const { store, knowledge, server } = fixture();
  try {
    const existing = knowledge.save({ title: '原有副本', content: '历史本机笔记', subject: 'general' });
    const localNote = knowledge.save({ title: '原有导出', content: '历史导出笔记', subject: 'general' });
    const importOp = randomUUID(), exportOp = randomUUID();
    store.scope('account.note_imports').put(`${userId}:${noteId}:1`, { operationId: importOp, noteId: existing.id });
    store.scope('account.note_exports').put(`${userId}:${localNote.id}:1`, { operationId: exportOp });
    const local = accountService(store, knowledge, localOrigin, 'desktop', { transport: server.transport });
    const remote = accountService(store, knowledge, originA, 'desktop', { transport: server.transport });
    await local.login(credentials);
    await remote.login(credentials);
    await assert.rejects(remote.importNote({ cloudId: noteId, expectedRevision: 1 }, userId), hasCode('ACCOUNT_LEGACY_RECEIPT_REVIEW_REQUIRED'));
    await assert.rejects(remote.exportNote({ localId: localNote.id, revision: 1 }, userId), hasCode('ACCOUNT_LEGACY_RECEIPT_REVIEW_REQUIRED'));
    assert.equal(server.calls.filter(call => call.url.origin === originA && call.url.pathname === '/api/v1/notes' && call.method === 'POST').length, 0);
    const imported = await local.importNote({ cloudId: noteId, expectedRevision: 1 }, userId);
    assert.equal(imported.created, false);
    assert.equal(imported.note.id, existing.id);
    await local.exportNote({ localId: localNote.id, revision: 1 }, userId);
    const write = server.calls.find(call => call.url.origin === localOrigin && call.url.pathname === '/api/v1/notes' && call.method === 'POST');
    assert.equal(write?.body?.operationId, exportOp);
  } finally { store.close(); }
});

test('legacy health is compatible and an explicit incompatible protocol is rejected before login', async () => {
  const good = fixture(localOrigin);
  const bad = fixture(localOrigin, { protocol: 'unsupported-v2' });
  try {
    const legacy = await good.service.status();
    assert.equal(legacy.available, true);
    assert.equal(legacy.server?.apiProtocol, undefined);
    await good.service.login(credentials);
    const state = await bad.service.status();
    assert.equal(state.available, false);
    assert.equal(state.code, 'ACCOUNT_SERVICE_INCOMPATIBLE');
    await assert.rejects(bad.service.login(credentials), hasCode('ACCOUNT_SERVICE_INCOMPATIBLE'));
    assert.equal(bad.server.calls.some(call => call.url.pathname === '/api/v1/auth/login'), false);
  } finally { good.store.close(); bad.store.close(); }
});

test('the injected transport handles all account operations including delete with its revision', async () => {
  const { store, service, server } = fixture();
  try {
    const current = await service.login(credentials);
    await service.status();
    await service.sessions(userId);
    await service.notes(userId);
    await service.createNote({ title: '测试', body: '内容', operationId: randomUUID() }, userId);
    await service.updateNote(noteId, { title: '测试2', body: '内容2', revision: 1 }, userId);
    await service.removeNote(noteId, { revision: 2 }, userId);
    await service.revoke(randomUUID(), userId);
    await service.logout(userId);
    assert.equal(service.hubSession(current.hubSession), undefined);
    const deleted = server.calls.find(call => call.method === 'DELETE' && call.url.pathname.startsWith('/api/v1/notes/'));
    assert.equal(deleted?.headers.get('if-match'), '2');
    assert.equal(deleted?.headers.get('cookie'), cookie);
    assert.ok(server.calls.every(call => call.credentials === 'omit'));
    assert.ok(server.calls.every(call => call.headers.get('origin') === localOrigin));
  } finally { store.close(); }
});

test('401 from the selected remote service clears identity and hub authorization', async () => {
  const { store, service, server } = fixture(originA);
  try {
    const login = await service.login(credentials);
    server.setRejectNotes(true);
    await assert.rejects(service.notes(userId), error => error instanceof AccountError && error.status === 401);
    assert.equal(service.hubSession(login.hubSession), undefined);
    assert.equal(service.nativeSession(), undefined);
    assert.equal((await service.status()).authenticated, false);
  } finally { store.close(); }
});

test('connection settings and account credentials stay outside the learning export', async () => {
  const original = process.env.DULI_ACCOUNT_ORIGIN;
  delete process.env.DULI_ACCOUNT_ORIGIN;
  const server = fakeServer();
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4317, accountTransport: server.transport });
  const headers = { host: '127.0.0.1:4317', origin: localOrigin };
  try {
    const login = await app.inject({ method: 'POST', url: '/api/account/login', headers, payload: credentials });
    assert.equal(login.statusCode, 200);
    const before = await app.inject({ method: 'GET', url: '/api/export', headers });
    assert.equal(before.statusCode, 200);
    assert.equal(before.body.includes(password), false);
    assert.equal(before.body.includes(cookie), false);
    assert.equal(before.body.includes(csrf), false);
    const origin = 'https://synthetic-private-account.example.test';
    const saved = await app.inject({ method: 'PUT', url: '/api/account/connection', headers, payload: change(origin, 0) });
    assert.equal(saved.statusCode, 200);
    const after = await app.inject({ method: 'GET', url: '/api/export', headers });
    assert.equal(after.statusCode, 200);
    assert.equal(after.body.includes(origin), false);
    assert.equal(after.body.includes(password), false);
    assert.equal(after.body.includes(cookie), false);
  } finally {
    await app.close();
    if (original === undefined) delete process.env.DULI_ACCOUNT_ORIGIN;
    else process.env.DULI_ACCOUNT_ORIGIN = original;
  }
});
