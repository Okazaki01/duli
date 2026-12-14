import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { cpaLearningService } from '../server/modules/cpa-learning';
import { knowledgeService } from '../server/modules/knowledge';
import { accountService } from '../server/modules/account';
import { cloudReadingService } from '../server/modules/account/cloud-reading';
import { accountReadingDocumentSchema, accountReadingWriteSchema, type AccountReadingDocument } from '../../../packages/contracts/src/learning-reading';
import { readingDifference } from '../shared/reading-difference';

const user = { id: randomUUID(), email: 'reading@example.test', displayName: '合成用户' };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function server() {
  let state = { revision: 0, deleted: false, document: null as AccountReadingDocument | null, updatedAt: null as string | null };
  const receipts = new Map<string, { receipt: object; requestHash: string }>();
  let lost = false, unreachable = false;
  let owner: string = user.id;
  const sent: unknown[] = [];
  const json = (value: unknown, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers });
  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/v1', ''), method = init?.method ?? 'GET';
    if (path === '/health') return json({ examSystem: 'CN_CPA', phase: 'P1', capabilities: ['learning-reading-v1'] });
    if (path === '/auth/login') return json({ user: { ...user, id: owner }, csrfToken: 'b'.repeat(64) }, 200, { 'set-cookie': 'cpa_session=' + 'a'.repeat(64) });
    if (path.startsWith('/learning-reading/operations/')) return receipts.has(path.split('/').at(-1)!) ? json(receipts.get(path.split('/').at(-1)!)) : json({ code: 'OPERATION_NOT_FOUND' }, 404);
    if (path === '/learning-reading' && method === 'GET') return json(state);
    if (path === '/learning-reading') {
      const body = JSON.parse(String(init?.body));
      const request = accountReadingWriteSchema.parse({ ...body, kind: method === 'PUT' ? 'save' : 'delete' }); sent.push(request);
      if (unreachable) throw Error('synthetic request did not reach server');
      const previous = receipts.get(request.operationId);
      if (previous) return previous.requestHash === hash(request) ? json(previous.receipt) : json({ code: 'IDEMPOTENCY_CONFLICT' }, 409);
      if (request.expectedRevision !== state.revision) return json({ code: 'VERSION_CONFLICT' }, 409);
      state = { revision: state.revision + 1, deleted: request.kind === 'delete', document: request.kind === 'save' ? request.document : null, updatedAt: new Date().toISOString() };
      const receipt = { operationId: request.operationId, revision: state.revision, deleted: state.deleted, updatedAt: state.updatedAt };
      receipts.set(request.operationId, { receipt, requestHash: hash(request) });
      if (lost) throw Error('synthetic committed response loss');
      return json(receipt);
    }
    throw Error('Unexpected synthetic path');
  };
  return { transport, sent, receipts, seed(document: AccountReadingDocument | null) { state = { revision: state.revision + 1, deleted: document === null, document, updatedAt: new Date().toISOString() }; },
    lose(value: boolean) { lost = value; }, unreachable(value: boolean) { unreachable = value; }, as(id: string) { owner = id; }, state: () => state };
}
function fixture(path = ':memory:', remote = server()) {
  const store = createStore(path), learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const p2 = p2Service(store, learning), core = cpaLearningService(store, { ...learning, setup: () => p2.snapshot().setup });
  const account = accountService(store, knowledgeService(store.scope('knowledge.notes')), 'https://reading.example.test', 'desktop', { transport: remote.transport });
  const exchange = cloudReadingService(store, account, core);
  const book = core.sourceCatalog.books[0], chapter = book.chapters[0];
  const record = (chapterIndex = 0, completed = true) => ({ id: book.sha256 + '/' + book.chapters[chapterIndex].id, bookId: book.id, chapterId: book.chapters[chapterIndex].id, sha256: book.sha256, completed });
  const document = (records = [record()]): AccountReadingDocument => ({ formatVersion: 1, systemId: 'CN_CPA', catalogVersion: core.sourceCatalog.version, contentYear: 2026, records });
  const save = (completed: boolean, note = '仅留本机的教材笔记', expectedRevision = 0, chapterIndex = 0) => core.saveReading({ bookId: book.id, chapterId: book.chapters[chapterIndex].id, completed, note, expectedRevision, allowReferenceYear: true });
  const login = () => account.login({ email: user.email, password: 'synthetic-reading-password' });
  const close = () => { core.close(); store.close(); };
  return { store, core, account, exchange, remote, book, chapter, record, document, save, login, close };
}
const confirmation = (preview: { id: string; operationId: string; fingerprint: string }) => ({ id: preview.id, operationId: preview.operationId, fingerprint: preview.fingerprint });

test('snapshot and cloud preview contain only valid progress, with notes absent from fingerprints and requests', async () => {
  const f = fixture();
  try {
    f.save(true); const old = { ...f.record(1), sha256: 'f'.repeat(64), id: 'f'.repeat(64) + '/' + f.book.chapters[1].id, note: '旧资料的私密笔记', revision: 1, updatedAt: new Date().toISOString() };
    f.store.scope('learning.core.reading').put(old.id, old);
    f.store.scope('learning.core.reading').put('malformed', null);
    await f.login(); const p = await f.exchange.preview({ action: 'save' }, user.id);
    assert.equal(p.document!.records.length, 1); assert.equal(p.metadata.excluded.length, 2);
    assert.equal(JSON.stringify(f.core.accountReadingSnapshot()).includes('教材笔记'), false);
    assert.equal(JSON.stringify(p).includes('教材笔记'), false);
    await f.exchange.confirm(confirmation(p), user.id);
    assert.equal(JSON.stringify(f.remote.sent).includes('教材笔记'), false);
    assert.deepEqual(f.store.scope('learning.core.reading').get(old.id), old);
  } finally { f.close(); }
});

test('adoption merges true and false flags, preserves notes and unlisted records, and invalidates an older reader', async () => {
  const f = fixture();
  try {
    f.save(true); f.save(true, '保留的未列出记录', 0, 1); f.remote.seed(f.document([f.record(0, false), f.record(2, true)])); await f.login();
    const p = await f.exchange.preview({ action: 'adopt' }, user.id);
    const difference = readingDifference(p.local, p.document, p.metadata.catalog, 'adopt');
    assert.equal(difference.rows.filter(row => row.kind === 'reopened').length, 1);
    assert.equal(difference.rows.filter(row => row.kind === 'retained').length, 1);
    await f.exchange.confirm(confirmation(p), user.id);
    const saved = f.core.exportData().reading;
    assert.equal(saved.find(record => record.id === f.record().id)?.completed, false);
    assert.equal(saved.find(record => record.id === f.record().id)?.note, '仅留本机的教材笔记');
    assert.equal(saved.find(record => record.id === f.record(1).id)?.note, '保留的未列出记录');
    assert.equal(saved.find(record => record.id === f.record(2).id)?.note, '');
    assert.throws(() => f.save(false, '旧窗口未保存草稿', 1), /CORE_READING_CHANGED/);
  } finally { f.close(); }
});

test('empty adoption changes no local reading records, while cloud deletion and old success replay preserve the tombstone', async () => {
  const f = fixture();
  try {
    f.save(true); await f.login(); const first = await f.exchange.preview({ action: 'save' }, user.id); await f.exchange.confirm(confirmation(first), user.id);
    f.remote.seed(f.document([])); const before = f.core.exportData().reading;
    const p = await f.exchange.preview({ action: 'adopt' }, user.id); await f.exchange.confirm(confirmation(p), user.id);
    assert.deepEqual(f.core.exportData().reading, before);
    const deletion = await f.exchange.preview({ action: 'delete' }, user.id); await f.exchange.confirm(confirmation(deletion), user.id);
    assert.equal((await f.exchange.confirm(confirmation(first), user.id)).reused, true);
    assert.equal(f.remote.state().deleted, true); assert.deepEqual(f.core.exportData().reading, before);
  } finally { f.close(); }
});

test('an unsupported catalog, book hash or chapter blocks the complete adoption', async () => {
  const f = fixture();
  try {
    f.save(false); await f.login(); const before = f.core.exportData().reading;
    const variants = [
      { ...f.document(), catalogVersion: 'future-version' },
      f.document([{ ...f.record(), sha256: 'f'.repeat(64), id: 'f'.repeat(64) + '/' + f.chapter.id }]),
      f.document([{ ...f.record(), chapterId: 'unknown-chapter', id: f.book.sha256 + '/unknown-chapter' }]),
    ];
    for (const document of variants) {
      f.remote.seed(document); const p = await f.exchange.preview({ action: 'adopt' }, user.id);
      assert.equal(readingDifference(p.local, p.document, p.metadata.catalog, 'adopt').compatible, false);
      await assert.rejects(f.exchange.confirm(confirmation(p), user.id), { code: 'READING_SOURCE_MISMATCH' });
      await f.exchange.cancel({ id: p.id }, user.id); assert.deepEqual(f.core.exportData().reading, before);
    }
  } finally { f.close(); }
});

test('an invalid local record occupying a target ID blocks all writes including earlier valid rows', () => {
  const f = fixture();
  try {
    f.save(false); const bad = { ...f.record(1), note: '不可覆盖的旧稿', revision: 0, updatedAt: 'invalid' };
    f.store.scope('learning.core.reading').put(bad.id, bad); const before = f.store.scope('learning.core.reading').all();
    assert.throws(() => f.core.adoptAccountReading(f.document([f.record(), f.record(1)])), /CORE_READING_LOCAL_CONFLICT/);
    assert.deepEqual(f.store.scope('learning.core.reading').all(), before);
    f.store.scope('learning.core.reading').put(bad.id, null);
    assert.throws(() => f.core.adoptAccountReading(f.document([f.record(1)])), /CORE_READING_LOCAL_CONFLICT/);
  } finally { f.close(); }
});

test('editing a note and reverting it invalidates a progress preview through revisions', async () => {
  const f = fixture();
  try {
    f.save(false, '原笔记'); await f.login(); const p = await f.exchange.preview({ action: 'save' }, user.id);
    f.save(false, '临时变化', 1); f.save(false, '原笔记', 2);
    await assert.rejects(f.exchange.confirm(confirmation(p), user.id), { code: 'LOCAL_READING_CHANGED' });
    assert.equal(f.remote.sent.length, 0);
  } finally { f.close(); }
});

test('backup additions invalidate previews but re-import of existing reading does not rewrite current records', async () => {
  const f = fixture();
  try {
    f.save(true); await f.login(); const p = await f.exchange.preview({ action: 'save' }, user.id);
    const backup = f.core.exportData(); backup.reading.push({ ...f.record(1), note: '备份原稿', revision: 1, updatedAt: new Date().toISOString() });
    f.core.restoreData(backup);
    await assert.rejects(f.exchange.confirm(confirmation(p), user.id), { code: 'LOCAL_READING_CHANGED' });
    const before = f.core.accountReadingSnapshot().revision; f.core.restoreData(backup);
    assert.equal(f.core.accountReadingSnapshot().revision, before);
  } finally { f.close(); }
});

test('counter exhaustion rolls back normal saves and whole-batch adoption', () => {
  const f = fixture();
  try {
    f.save(false); const before = f.core.exportData().reading;
    f.store.scope('learning.core.reading-revision').put('local', { revision: Number.MAX_SAFE_INTEGER });
    assert.throws(() => f.save(true, '不能留下的正文', 1), /CORE_READING_REVISION_INVALID/);
    assert.throws(() => f.core.adoptAccountReading(f.document([f.record(), f.record(1)])), /CORE_READING_REVISION_INVALID/);
    assert.deepEqual(f.core.exportData().reading, before);
  } finally { f.close(); }
});

test('UNKNOWN survives restart and exact original-request retry works independently of later local notes', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const path = resolve(mkdtempSync(resolve(root, 'work/tasks/duli-server-s55-20261109/tmp/reading-restart-')), 'study.db');
  const remote = server(); let f = fixture(path, remote); f.save(true); await f.login();
  const p = await f.exchange.preview({ action: 'save' }, user.id); remote.unreachable(true); await assert.rejects(f.exchange.confirm(confirmation(p), user.id)); f.close();
  f = fixture(path, remote);
  try {
    await f.login(); remote.unreachable(false);
    assert.equal((await f.exchange.overview(user.id)).pending?.operationId, p.operationId);
    assert.deepEqual(await f.exchange.reconcile({ operationId: p.operationId, retry: false }, user.id), { status: 'UNKNOWN' });
    f.save(false, '后来的本机笔记', 1);
    assert.equal((await f.exchange.reconcile({ operationId: p.operationId, retry: true, confirmOriginalRequest: true }, user.id)).status, 'ACKNOWLEDGED');
    assert.equal(remote.state().document?.records[0].completed, true); assert.equal(f.core.exportData().reading[0].completed, false);
    assert.deepEqual(remote.sent[0], remote.sent[1]);
  } finally { f.close(); }
});

test('committed response loss can be reconciled without another write', async () => {
  const f = fixture();
  try {
    f.save(true); await f.login(); f.remote.lose(true); const p = await f.exchange.preview({ action: 'save' }, user.id);
    await assert.rejects(f.exchange.confirm(confirmation(p), user.id));
    assert.equal((await f.exchange.reconcile({ operationId: p.operationId, retry: false }, user.id)).status, 'ACKNOWLEDGED');
    assert.equal(f.remote.sent.length, 1);
  } finally { f.close(); }
});

test('new login and account switching invalidate prior progress previews', async () => {
  const f = fixture();
  try {
    f.save(true); await f.login(); const p = await f.exchange.preview({ action: 'save' }, user.id); await f.login();
    await assert.rejects(f.exchange.confirm(confirmation(p), user.id), { code: 'READING_PREVIEW_EXPIRED' });
    const other = randomUUID(); f.remote.as(other); await f.login();
    await assert.rejects(f.exchange.confirm(confirmation(p), user.id), { code: 'ACCOUNT_CHANGED' });
  } finally { f.close(); }
});

test('strict progress schema rejects notes, duplicate identities, invalid hashes, oversized documents and wrong identity', () => {
  const f = fixture();
  try {
    const progress = f.record();
    for (const document of [
      f.document([{ ...progress, note: 'private' } as any]), f.document([progress, progress]),
      f.document([{ ...progress, sha256: 'invalid' }]), f.document([{ ...progress, id: 'wrong' }]),
      f.document(Array.from({ length: 2000 }, (_, index) => ({ ...progress, id: progress.sha256 + '/chapter-' + index, chapterId: 'chapter-' + index }))),
    ]) assert.equal(accountReadingDocumentSchema.safeParse(document).success, false);
    assert.equal(accountReadingDocumentSchema.safeParse(f.document([])).success, true);
  } finally { f.close(); }
});

test('wrong storage keys and duplicate embedded IDs are excluded while other current records remain usable', () => {
  const f = fixture();
  try {
    f.save(true); const other = { ...f.record(1), note: '旧稿', revision: 1, updatedAt: new Date().toISOString() };
    f.store.scope('learning.core.reading').put('incorrect-storage-key', other);
    let snapshot = f.core.accountReadingSnapshot(); assert.equal(snapshot.document.records.length, 1); assert.equal(snapshot.metadata.excluded.length, 1);
    assert.throws(() => f.core.adoptAccountReading(f.document([f.record(1, false)])), /CORE_READING_LOCAL_CONFLICT/);
    assert.equal(f.store.scope('learning.core.reading').get(other.id), undefined);
    f.store.scope('learning.core.reading').put(other.id, other);
    snapshot = f.core.accountReadingSnapshot(); assert.equal(snapshot.document.records.length, 1); assert.equal(snapshot.metadata.excluded.length, 2);
    assert.throws(() => f.core.adoptAccountReading(f.document([f.record(1, false)])), /CORE_READING_LOCAL_CONFLICT/);
  } finally { f.close(); }
});
