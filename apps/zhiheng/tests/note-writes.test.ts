import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../server/storage';
import { knowledgeService } from '../server/modules/knowledge';
import { accountService } from '../server/modules/account';
import { noteWriteRequestSchema, type NoteWriteReceipt, type NoteWriteRequest } from '../../../packages/contracts/src/note-write';

const origin = 'https://writes.example.test', owner = randomUUID();
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const makeRequest = (): NoteWriteRequest => ({ kind: 'create', operationId: randomUUID(), title: '直接账号笔记', body: '完整原文😀' });
function remoteServer() {
  const receipts = new Map<string, NoteWriteReceipt>(), posts: NoteWriteRequest[] = [];
  let fail = false, loseResponse = false, identity: string = owner, override: NoteWriteReceipt | undefined, available = true;
  const json = (data: unknown, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });
  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/v1', '');
    if (path === '/health') return json({ phase: 'P1', examSystem: 'CN_CPA', capabilities: available ? ['note-exchange-v1', 'note-write-v1'] : ['note-exchange-v1'] });
    if (path === '/auth/login') return json({ user: { id: identity, email: 'writes@example.test', displayName: '合成账号' }, csrfToken: 'b'.repeat(64) }, 200, { 'set-cookie': 'cpa_session=' + 'a'.repeat(64) });
    if (path.startsWith('/note-writes/')) return receipts.has(path.split('/').at(-1)!) ? json(receipts.get(path.split('/').at(-1)!)) : json({ code: 'OPERATION_NOT_FOUND' }, 404);
    if (path === '/note-writes' && init?.method === 'POST') {
      if (fail) throw Error('synthetic unavailable');
      const request = noteWriteRequestSchema.parse(JSON.parse(String(init.body))); posts.push(request);
      const key = request.operationId;
      if (!receipts.has(key)) receipts.set(key, override ?? { operationId: key, requestHash: hash(request), kind: request.kind, status: 'APPLIED',
        noteId: request.kind === 'create' ? randomUUID() : request.noteId, revision: request.kind === 'create' ? 1 : request.expectedRevision + 1,
        deleted: request.kind === 'delete', at: new Date().toISOString() });
      if (loseResponse) throw Error('synthetic committed response loss');
      return json(receipts.get(key));
    }
    throw Error('Unexpected request');
  };
  return { transport, receipts, posts, fail(value: boolean) { fail = value; }, lose(value: boolean) { loseResponse = value; }, as(id: string) { identity = id; }, downgrade() { available = false; }, override(receipt: NoteWriteReceipt) { override = receipt; } };
}
function fixture(path = ':memory:', remote = remoteServer(), selectedOrigin = origin) {
  const store = createStore(path), knowledge = knowledgeService(store.scope('knowledge.notes'));
  const client = accountService(store, knowledge, selectedOrigin, 'desktop', { transport: remote.transport });
  const login = () => client.login({ email: 'writes@example.test', password: 'synthetic-password-123' });
  return { store, client, remote, login };
}

test('a completed request retains a delivery marker until receipt acknowledgement', async () => {
  const f = fixture();
  try {
    await f.login(); const request = makeRequest();
    const result = await f.client.writeNote({ request }, owner);
    assert.equal(result.status, 'SETTLED');
    let state = await f.client.noteWriteOverview(owner);
    assert.equal(state.pending, null); assert.equal(state.delivery?.request.operationId, request.operationId);
    await assert.rejects(f.client.writeNote({ request: makeRequest() }, owner), { code: 'NOTE_WRITE_PENDING' });
    assert.deepEqual(await f.client.writeNote({ request }, owner), result); assert.equal(f.remote.posts.length, 1);
    assert.ok(state.delivery);
    await f.client.acknowledgeNoteWrite({ operationId: request.operationId, requestHash: state.delivery.requestHash }, owner);
    state = await f.client.noteWriteOverview(owner); assert.equal(state.pending, null); assert.equal(state.delivery, null);
  } finally { f.store.close(); }
});

test('unconfirmed pending and completed delivery both survive SQLite reopen', async () => {
  const directory = mkdtempSync(resolve(fileURLToPath(new URL('../../../', import.meta.url)), 'work/tasks/duli-server-s54-20261109/tmp/write-restart-'));
  const path = resolve(directory, 'study.db'), remote = remoteServer(), request = makeRequest();
  let f = fixture(path, remote); await f.login(); remote.lose(true);
  await assert.rejects(f.client.writeNote({ request }, owner)); f.store.close();
  f = fixture(path, remote); await f.login();
  const pendingRequest = (await f.client.noteWriteOverview(owner)).pending!.request;
  assert.equal(pendingRequest.kind !== 'delete' && pendingRequest.body, request.kind === 'create' ? request.body : '');
  const result = await f.client.reconcileNoteWrite({ operationId: request.operationId, retry: false }, owner);
  assert.equal(result.status, 'SETTLED'); assert.equal(remote.posts.length, 1); f.store.close();
  f = fixture(path, remote);
  try {
    await f.login(); const state = await f.client.noteWriteOverview(owner);
    assert.equal(state.delivery?.receipt.status, 'APPLIED');
    await assert.rejects(f.client.writeNote({ request: makeRequest() }, owner), { code: 'NOTE_WRITE_PENDING' });
    await f.client.acknowledgeNoteWrite({ operationId: request.operationId, requestHash: state.delivery!.requestHash }, owner);
    assert.equal((await f.client.noteWriteOverview(owner)).delivery, null);
  } finally { f.store.close(); }
});

test('not-found is UNKNOWN and explicit retry preserves the exact operation and normalized original text', async () => {
  const f = fixture();
  try {
    await f.login(); const request = { ...makeRequest(), title: '  原标题  ' };
    f.remote.fail(true); await assert.rejects(f.client.writeNote({ request }, owner));
    const pending = (await f.client.noteWriteOverview(owner)).pending!;
    assert.equal(pending.request.kind !== 'delete' && pending.request.title, '原标题');
    assert.deepEqual(await f.client.reconcileNoteWrite({ operationId: request.operationId, retry: false }, owner), { status: 'UNKNOWN' });
    await assert.rejects(f.client.reconcileNoteWrite({ operationId: request.operationId, retry: true }, owner), { code: 'NOTE_WRITE_RETRY_CONFIRM_REQUIRED' });
    f.remote.fail(false);
    const result = await f.client.reconcileNoteWrite({ operationId: request.operationId, retry: true, requestHash: pending.requestHash }, owner);
    assert.equal(result.status, 'SETTLED'); assert.deepEqual(f.remote.posts[0], pending.request);
  } finally { f.store.close(); }
});

test('terminal rejection is delivered durably and keeps the original request', async () => {
  const f = fixture();
  try {
    await f.login(); const request: NoteWriteRequest = { kind: 'update', operationId: randomUUID(), noteId: randomUUID(), expectedRevision: 1, title: '保留草稿', body: '原稿' };
    f.remote.override({ operationId: request.operationId, requestHash: hash(noteWriteRequestSchema.parse(request)), kind: 'update', status: 'REJECTED', code: 'VERSION_CONFLICT', at: new Date().toISOString() });
    const result = await f.client.writeNote({ request }, owner);
    assert.equal(result.status === 'SETTLED' && result.receipt.status, 'REJECTED');
    assert.deepEqual((await f.client.noteWriteOverview(owner)).delivery?.request, noteWriteRequestSchema.parse(request));
  } finally { f.store.close(); }
});

test('receipt mismatch preserves the pending request', async () => {
  const f = fixture();
  try {
    await f.login(); const request = makeRequest();
    f.remote.override({ operationId: request.operationId, requestHash: 'f'.repeat(64), kind: 'create', status: 'APPLIED', noteId: randomUUID(), revision: 1, deleted: false, at: new Date().toISOString() });
    await assert.rejects(f.client.writeNote({ request }, owner), { code: 'NOTE_WRITE_RECEIPT_INVALID' });
    assert.equal((await f.client.noteWriteOverview(owner)).pending?.request.operationId, request.operationId);
  } finally { f.store.close(); }
});

test('old acknowledgement and receipt replay do not remove a later pending operation', async () => {
  const f = fixture();
  try {
    await f.login(); const first = makeRequest(); await f.client.writeNote({ request: first }, owner);
    const receipt = (await f.client.noteWriteOverview(owner)).delivery!.receipt;
    const ack = { operationId: first.operationId, requestHash: receipt.requestHash };
    await f.client.acknowledgeNoteWrite(ack, owner);
    const next = makeRequest(); f.remote.fail(true); await assert.rejects(f.client.writeNote({ request: next }, owner));
    await f.client.acknowledgeNoteWrite(ack, owner); await f.client.writeNote({ request: first }, owner);
    assert.equal((await f.client.noteWriteOverview(owner)).pending?.request.operationId, next.operationId);
  } finally { f.store.close(); }
});

test('account and origin boundaries keep pending operations separate', async () => {
  const f = fixture();
  try {
    await f.login(); const request = makeRequest(); f.remote.fail(true); await assert.rejects(f.client.writeNote({ request }, owner));
    const other = randomUUID(); f.remote.as(other); await f.login();
    await assert.rejects(f.client.reconcileNoteWrite({ operationId: request.operationId, retry: true }, owner), { code: 'ACCOUNT_CHANGED' });
    assert.equal((await f.client.noteWriteOverview(other)).pending, null);
    const second = accountService(f.store, knowledgeService(f.store.scope('knowledge.notes')), 'https://other.example.test', 'desktop', { transport: f.remote.transport });
    await second.login({ email: 'writes@example.test', password: 'synthetic-password-123' });
    assert.equal((await second.noteWriteOverview(other)).pending, null);
    f.remote.as(owner); await f.login(); assert.ok((await f.client.noteWriteOverview(owner)).pending);
  } finally { f.store.close(); }
});

test('same operation ID with altered payload cannot reuse a completed local receipt', async () => {
  const f = fixture();
  try {
    await f.login(); const request = makeRequest(); await f.client.writeNote({ request }, owner);
    await assert.rejects(f.client.writeNote({ request: { ...request, body: 'changed' } }, owner), { code: 'NOTE_WRITE_RECEIPT_INVALID' });
    assert.equal(f.remote.posts.length, 1);
  } finally { f.store.close(); }
});

test('invalid storage characters and oversized bodies are rejected before persistence and transport', async () => {
  const f = fixture();
  try {
    await f.login();
    for (const body of ['\u0000', '\uD800', 'x'.repeat(20001)]) await assert.rejects(f.client.writeNote({ request: { ...makeRequest(), body } }, owner));
    assert.equal((await f.client.noteWriteOverview(owner)).pending, null); assert.equal(f.remote.posts.length, 0);
  } finally { f.store.close(); }
});

test('a downgraded service cannot bypass pending writes through legacy CRUD', async () => {
  const f = fixture();
  try {
    await f.login(); const request = makeRequest(); f.remote.fail(true);
    await assert.rejects(f.client.writeNote({ request }, owner)); f.remote.downgrade();
    assert.equal((await f.client.noteWriteOverview(owner)).pending?.request.operationId, request.operationId);
    await assert.rejects(f.client.createNote({ title: 'legacy', body: 'body', operationId: randomUUID() }, owner), { code: 'NOTE_WRITE_PENDING' });
    await assert.rejects(f.client.updateNote(randomUUID(), { title: 'legacy', body: 'body', revision: 1 }, owner), { code: 'NOTE_WRITE_PENDING' });
    await assert.rejects(f.client.removeNote(randomUUID(), { revision: 1 }, owner), { code: 'NOTE_WRITE_PENDING' });
    await assert.rejects(f.client.reconcileNoteWrite({ operationId: request.operationId, retry: false }, owner), { code: 'NOTE_EXCHANGE_UNAVAILABLE' });
  } finally { f.store.close(); }
});

test('a saved terminal result can be acknowledged while the service capability is downgraded', async () => {
  const f = fixture();
  try {
    await f.login(); const request = makeRequest(); await f.client.writeNote({ request }, owner); f.remote.downgrade();
    const result = (await f.client.noteWriteOverview(owner)).delivery!;
    await f.client.acknowledgeNoteWrite({ operationId: request.operationId, requestHash: result.requestHash }, owner);
    assert.equal((await f.client.noteWriteOverview(owner)).delivery, null);
  } finally { f.store.close(); }
});

test('rejected original text remains recoverable after acknowledgement and another process restart', async () => {
  const directory = mkdtempSync(resolve(fileURLToPath(new URL('../../../', import.meta.url)), 'work/tasks/duli-server-s54-20261109/tmp/rejected-draft-'));
  const path = resolve(directory, 'study.db'), remote = remoteServer();
  const request: NoteWriteRequest = { kind: 'update', operationId: randomUUID(), noteId: randomUUID(), expectedRevision: 1, title: '拒绝后保留', body: '不能消失的原稿' };
  remote.override({ operationId: request.operationId, requestHash: hash(noteWriteRequestSchema.parse(request)), kind: 'update', status: 'REJECTED', code: 'VERSION_CONFLICT', at: new Date().toISOString() });
  let f = fixture(path, remote); await f.login(); await f.client.writeNote({ request }, owner); f.store.close();
  f = fixture(path, remote); await f.login();
  const delivery = (await f.client.noteWriteOverview(owner)).delivery!;
  // Exercise recovery of a delivery written before rejected-draft archival was added.
  f.store.scope('account.note_write_rejected').remove(origin + '|' + owner + '|' + request.operationId);
  await f.client.acknowledgeNoteWrite({ operationId: request.operationId, requestHash: delivery.requestHash }, owner); f.store.close();
  f = fixture(path, remote);
  try {
    await f.login(); const state = await f.client.noteWriteOverview(owner);
    assert.equal(state.delivery, null); assert.deepEqual(state.rejectedDrafts[0].request, noteWriteRequestSchema.parse(request));
    assert.equal(state.rejectedDrafts[0].receipt.status, 'REJECTED');
  } finally { f.store.close(); }
});
