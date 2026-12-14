import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../server/storage';
import { knowledgeService } from '../server/modules/knowledge';
import { accountService } from '../server/modules/account';

const origin = 'https://notes.example.test', owner = randomUUID();
const user = { id: owner, email: 'note@example.test', displayName: '合成账号' };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function server() {
  const records = new Map<string, { requestHash: string; operationId: string; noteId: string; currentRevision: number; deleted: boolean; updatedAt: string }>();
  const posts: any[] = [];
  let unavailable = false, dropped = false;
  let userId: string = owner;
  const json = (value: unknown, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers });
  const transport: typeof fetch = async (input, options) => {
    const path = new URL(String(input)).pathname.replace('/api/v1', '');
    if (path === '/health') return json({ examSystem: 'CN_CPA', phase: 'P1', capabilities: ['notes-v1', 'note-exchange-v1'] });
    if (path === '/auth/login') return json({ user: { ...user, id: userId }, csrfToken: 'b'.repeat(64) }, 200, { 'set-cookie': 'cpa_session=' + 'a'.repeat(64) });
    if (path === '/auth/logout') return new Response(null, { status: 204 });
    if (path === '/notes-page') return json({ items: [], nextCursor: null });
    if (path.startsWith('/note-operations/')) {
      if (unavailable) throw Error('synthetic read interruption');
      const record = records.get(path.split('/').at(-1)!);
      return record ? json(record) : json({ code: 'OPERATION_NOT_FOUND' }, 404);
    }
    if (path === '/notes' && options?.method === 'POST') {
      const body = JSON.parse(String(options.body)); posts.push(body);
      if (dropped) { unavailable = true; throw Error('synthetic request never reached server'); }
      const requestHash = digest({ title: body.title, body: body.body });
      const previous = records.get(body.operationId);
      if (previous && (previous.requestHash !== requestHash || previous.deleted)) return json({ code: 'IDEMPOTENCY_CONFLICT' }, 409);
      if (!previous) records.set(body.operationId, { requestHash, operationId: body.operationId, noteId: randomUUID(), currentRevision: 1, deleted: false, updatedAt: new Date().toISOString() });
      return json({ item: { id: records.get(body.operationId)!.noteId, title: body.title, body: body.body, revision: 1, updatedAt: new Date().toISOString() } });
    }
    throw Error('Unexpected synthetic request ' + path);
  };
  return { transport, records, posts, offline(value: boolean) { unavailable = value; }, drop(value: boolean) { dropped = value; }, as(id: string) { userId = id; } };
}
function fixture(path = ':memory:', remote = server()) {
  const store = createStore(path);
  const knowledge = knowledgeService(store.scope('knowledge.notes'), { transaction: store.transaction, operations: store.scope('knowledge.operations'), tombstones: store.scope('knowledge.tombstones'), journal: store.scope('knowledge.events') });
  const account = accountService(store, knowledge, origin, 'desktop', { transport: remote.transport });
  const login = () => account.login({ email: user.email, password: 'synthetic-password-123' });
  const note = () => knowledge.save({ title: '笔记', content: '原文😀\n完整内容', subject: 'accounting' });
  return { store, knowledge, account, remote, login, note };
}
const confirm = (preview: { id: string; fingerprint: string }) => ({ id: preview.id, fingerprint: preview.fingerprint });

test('preview is local-only, includes exact UTF8 request bytes and confirmation uploads one selected note', async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note(); f.note();
    const p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    assert.equal(f.remote.posts.length, 0);
    assert.equal(p.body, note.content);
    assert.equal(p.bytes, Buffer.byteLength(JSON.stringify({ title: p.title, body: p.body, operationId: p.operationId })));
    const result = await f.account.confirmNote(confirm(p), owner);
    assert.equal(result.status, 'ACKNOWLEDGED'); assert.equal(f.remote.records.size, 1);
    assert.equal((await f.account.notePending(owner)).items.length, 0);
  } finally { f.store.close(); }
});

test('source edit and deletion invalidate a fresh preview', async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note();
    const p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    f.knowledge.save({ ...note, content: 'new' }, note.id);
    await assert.rejects(f.account.confirmNote(confirm(p), owner), { code: 'VERSION_CONFLICT' });
    const second = await f.account.previewNote({ localId: note.id, revision: 2 }, owner);
    f.knowledge.remove(note.id, 2);
    await assert.rejects(f.account.confirmNote(confirm(second), owner), { code: 'VERSION_CONFLICT' });
    assert.equal(f.remote.posts.length, 0);
  } finally { f.store.close(); }
});

test('a new login invalidates old preview and another account cannot use it', async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note();
    const p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    await f.login(); await assert.rejects(f.account.confirmNote(confirm(p), owner), { code: 'NOTE_PREVIEW_EXPIRED' });
    const other = randomUUID(); f.remote.as(other); await f.login();
    await assert.rejects(f.account.confirmNote(confirm(p), owner), { code: 'ACCOUNT_CHANGED' });
    assert.equal((await f.account.notePending(other)).items.length, 0);
  } finally { f.store.close(); }
});

test('UNKNOWN survives SQLite reopening and exact old text can be retried after deleting the source', async () => {
  const directory = mkdtempSync(resolve(fileURLToPath(new URL('../../../', import.meta.url)), 'work/tasks/duli-server-s53-20261109/tmp/note-restart-'));
  const path = resolve(directory, 'study.db'), remote = server();
  let f = fixture(path, remote);
  await f.login(); const note = f.note(), p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
  remote.drop(true);
  await assert.rejects(f.account.confirmNote(confirm(p), owner));
  assert.equal((await f.account.notePending(owner)).items[0].request.body, note.content);
  await assert.rejects(f.account.exportNote({ localId: note.id, revision: 1 }, owner), { code: 'NOTE_RESULT_PENDING' });
  f.knowledge.remove(note.id, 1); f.store.close();
  f = fixture(path, remote);
  try {
    await f.login(); remote.drop(false); remote.offline(false);
    const pending = (await f.account.notePending(owner)).items[0];
    assert.equal(pending.sourceState, 'deleted');
    assert.deepEqual(await f.account.reconcileNote({ operationId: p.operationId, retry: false }, owner), { status: 'UNKNOWN' });
    await assert.rejects(f.account.reconcileNote({ operationId: p.operationId, retry: true }, owner), { code: 'NOTE_RETRY_CONFIRM_REQUIRED' });
    const result = await f.account.reconcileNote({ operationId: p.operationId, retry: true, requestHash: pending.requestHash }, owner);
    assert.equal(result.status, 'ACKNOWLEDGED'); assert.equal(remote.records.size, 1);
    assert.deepEqual(remote.posts[0], remote.posts[1]);
    assert.equal(f.knowledge.get(note.id), undefined);
  } finally { f.store.close(); }
});

test('committed-but-unacknowledged creation is reconciled without a second POST', async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note(), p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    f.remote.offline(true); await assert.rejects(f.account.confirmNote(confirm(p), owner));
    const pending = (await f.account.notePending(owner)).items[0];
    f.remote.records.set(p.operationId, { operationId: p.operationId, noteId: randomUUID(), requestHash: pending.requestHash, currentRevision: 1, deleted: false, updatedAt: new Date().toISOString() });
    f.remote.offline(false);
    assert.equal((await f.account.reconcileNote({ operationId: p.operationId, retry: true, requestHash: pending.requestHash }, owner)).status, 'ACKNOWLEDGED');
    assert.equal(f.remote.posts.length, 0);
  } finally { f.store.close(); }
});

for (const deleted of [false, true]) test('original creation proof survives later ' + (deleted ? 'deletion' : 'editing'), async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note();
    let p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    await f.account.confirmNote(confirm(p), owner);
    Object.assign(f.remote.records.get(p.operationId)!, { currentRevision: 3, deleted });
    p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    const result = await f.account.confirmNote(confirm(p), owner);
    assert.equal(result.status, 'ACKNOWLEDGED');
    if (result.status === 'ACKNOWLEDGED') { assert.equal(result.proof.currentRevision, 3); assert.equal(result.proof.deleted, deleted); }
    assert.equal(f.remote.posts.length, 1);
  } finally { f.store.close(); }
});

test('conflicting proof retains UNKNOWN and does not create a new operation', async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note(), p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    f.remote.records.set(p.operationId, { operationId: p.operationId, noteId: randomUUID(), requestHash: 'f'.repeat(64), currentRevision: 1, deleted: false, updatedAt: new Date().toISOString() });
    await assert.rejects(f.account.confirmNote(confirm(p), owner), { code: 'NOTE_PROOF_MISMATCH' });
    assert.equal((await f.account.notePending(owner)).items.length, 1); assert.equal(f.remote.posts.length, 0);
  } finally { f.store.close(); }
});

test('legacy receipt without original content is not automatically re-sent', async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note(), operationId = randomUUID();
    f.store.scope('account.note_exports').put(origin + '|' + owner + ':' + note.id + ':1', { operationId });
    const p = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    await assert.rejects(f.account.confirmNote(confirm(p), owner), { code: 'NOTE_LEGACY_UNKNOWN' });
    assert.equal(f.remote.posts.length, 0); assert.equal((await f.account.notePending(owner)).items[0].legacy, true);
  } finally { f.store.close(); }
});

test('unscoped legacy receipt cannot be attributed to a remote origin', async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note();
    f.store.scope('account.note_exports').put(owner + ':' + note.id + ':1', { operationId: randomUUID() });
    await assert.rejects(f.account.previewNote({ localId: note.id, revision: 1 }, owner), { code: 'ACCOUNT_LEGACY_RECEIPT_REVIEW_REQUIRED' });
  } finally { f.store.close(); }
});

test('cancelled and duplicate previews cannot create two operations for one local revision', async () => {
  const f = fixture();
  try {
    await f.login(); const note = f.note();
    const a = await f.account.previewNote({ localId: note.id, revision: 1 }, owner), b = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    await f.account.confirmNote(confirm(a), owner);
    await assert.rejects(f.account.confirmNote(confirm(b), owner), { code: 'NOTE_PREVIEW_EXPIRED' });
    const c = await f.account.previewNote({ localId: note.id, revision: 1 }, owner);
    await f.account.cancelNote({ id: c.id }, owner);
    await assert.rejects(f.account.confirmNote(confirm(c), owner), { code: 'NOTE_PREVIEW_EXPIRED' });
    assert.equal(f.remote.records.size, 1);
  } finally { f.store.close(); }
});
