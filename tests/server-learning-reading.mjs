import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createStore } from '../apps/zhiheng/server/storage.ts';
import { learningService } from '../apps/zhiheng/server/modules/learning/index.ts';
import { p2Service } from '../apps/zhiheng/server/modules/p2/index.ts';
import { cpaLearningService } from '../apps/zhiheng/server/modules/cpa-learning/index.ts';
import { accountService } from '../apps/zhiheng/server/modules/account/index.ts';
import { knowledgeService } from '../apps/zhiheng/server/modules/knowledge/index.ts';
import { cloudReadingService } from '../apps/zhiheng/server/modules/account/cloud-reading.ts';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import pg from 'pg';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const require = createRequire(import.meta.url);
const task = resolve(process.env.DULI_READING_TEST_TASK ?? 'work/tasks/duli-server-s55-20261109');
const build = resolve(process.env.DULI_READING_TEST_BUILD ?? join(task, 'tmp/api-build'));
const { createApplication } = require(resolve(build, 'services/api/src/main.js'));
const fixture = join(task, 'tmp/pg-reading-' + randomUUID());
await mkdir(join(task, 'evidence'), { recursive: true });
const database = await startDatabase({ directory: fixture });
const port = await freePort(), origin = 'http://127.0.0.1:' + port;
Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1',
  DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 'plan-integration-test', SCHEDULER_DATABASE_URL: '' });
const document = name => ({ formatVersion: 1, systemId: 'CN_CPA', catalogVersion: 'CN-CPA-TEXTBOOKS-2026-v1', contentYear: 2026, records: [
  { id: 'a'.repeat(64) + '/chapter-' + name, bookId: 'accounting', chapterId: 'chapter-' + name, sha256: 'a'.repeat(64), completed: true },
] });
const results = [];
const pass = name => { results.push(name); console.log('PASS ' + name); };
let runtime, proxy;
async function request(path, method = 'GET', body, user, base = origin) {
  const response = await fetch(base + '/api/v1' + path, { method,
    headers: { Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
async function register(name) {
  const credentials = { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  const result = await request('/auth/register', 'POST', { ...credentials, displayName: name });
  assert.equal(result.status, 201);
  return { id: result.data.user.id, cookie: result.cookie, csrf: result.data.csrfToken, credentials };
}
try {
  runtime = await createApplication();
  await runtime.app.listen(port, '127.0.0.1');
  const health = await request('/health');
  assert.equal(health.data.controlScope, 'account-learning');
  assert.ok(health.data.capabilities.includes('learning-reading-v1'));
  assert.equal((await fetch(origin + '/api/v2/hub/assets')).status, 503);
  pass('account-learning capability is explicit and asset routes remain closed');
  const a = await register('档案A'), b = await register('档案B');
  assert.equal((await request('/learning-reading')).status, 401);
  assert.deepEqual((await request('/learning-reading', 'GET', undefined, a)).data, { revision: 0, deleted: false, document: null, updatedAt: null });
  pass('authenticated absent state is revision zero');
  const first = { operationId: randomUUID(), expectedRevision: 0, document: document('first') };
  const rival = { operationId: randomUUID(), expectedRevision: 0, document: document('rival') };
  const races = await Promise.all([request('/learning-reading', 'PUT', first, a), request('/learning-reading', 'PUT', rival, a)]);
  assert.deepEqual(races.map(item => item.status).sort(), [200, 409]);
  const winning = races[0].status === 200 ? first : rival;
  const won = races.find(item => item.status === 200).data;
  assert.equal(won.revision, 1);
  assert.deepEqual((await request('/learning-reading', 'PUT', winning, a)).data, won);
  const savedOperation = await request('/learning-reading/operations/' + winning.operationId, 'GET', undefined, a);
  assert.equal(savedOperation.status, 200);
  assert.deepEqual(savedOperation.data.receipt, won);
  const canonical = require(resolve(build, 'packages/contracts/src/learning-reading.js')).accountReadingWriteSchema.parse({ ...winning, kind: 'save' });
  assert.equal(savedOperation.data.requestHash, createHash('sha256').update(JSON.stringify(canonical)).digest('hex'));
  assert.equal((await request('/learning-reading/operations/' + winning.operationId, 'GET', undefined, b)).status, 404);
  assert.equal((await request('/learning-reading', 'PUT', { ...winning, document: document('different') }, a)).status, 409);
  assert.equal((await request('/learning-reading', 'DELETE', { operationId: winning.operationId, expectedRevision: 1 }, a)).status, 409);
  pass('concurrent first creation has one winner and operation retries preserve exact semantics');
  assert.equal((await request('/learning-reading', 'GET', undefined, b)).data.revision, 0);
  assert.equal((await request('/learning-reading', 'PUT', { ...first, ownerId: a.id }, b)).status, 400);
  const role = new pg.Client({ connectionString: database.env.APP_DATABASE_URL });
  await role.connect();
  try {
    await role.query('BEGIN');
    await role.query("SELECT set_config('app.user_id',$1,true)", [b.id]);
    assert.equal((await role.query('SELECT * FROM learning.account_reading WHERE owner_id=$1', [a.id])).rowCount, 0);
    await assert.rejects(role.query('INSERT INTO learning.account_reading(owner_id,revision,deleted) VALUES($1,1,true)', [a.id]), error => error.code === '42501');
    await role.query('ROLLBACK');
    await assert.rejects(role.query('DELETE FROM learning.account_reading'), error => error.code === '42501');
    await assert.rejects(role.query("UPDATE learning.account_reading_operations SET request_hash=repeat('a',64)"), error => error.code === '42501');
  } finally { await role.end(); }
  pass('API ownership, forced RLS and immutable operation privileges reject cross-user access');
  const update = { operationId: randomUUID(), expectedRevision: 1, document: document('updated') };
  const deletion = { operationId: randomUUID(), expectedRevision: 1 };
  const secondRace = await Promise.all([request('/learning-reading', 'PUT', update, a), request('/learning-reading', 'DELETE', deletion, a)]);
  assert.deepEqual(secondRace.map(item => item.status).sort(), [200, 409]);
  let state = (await request('/learning-reading', 'GET', undefined, a)).data;
  if (!state.deleted) {
    assert.equal((await request('/learning-reading', 'DELETE', { operationId: randomUUID(), expectedRevision: state.revision }, a)).status, 200);
    state = (await request('/learning-reading', 'GET', undefined, a)).data;
  }
  assert.equal(state.deleted, true);
  assert.equal(state.document, null);
  assert.equal((await request('/learning-reading', 'PUT', { ...first, operationId: randomUUID() }, a)).status, 409);
  assert.deepEqual((await request('/learning-reading', 'PUT', winning, a)).data, won);
  assert.deepEqual((await request('/learning-reading', 'GET', undefined, a)).data, state);
  pass('update/delete contention and old receipt replay preserve the current tombstone');
  const recreation = { operationId: randomUUID(), expectedRevision: state.revision, document: document('explicit-new-save') };
  assert.equal((await request('/learning-reading', 'PUT', recreation, a)).status, 200);
  state = (await request('/learning-reading', 'GET', undefined, a)).data;
  assert.equal(state.deleted, false);
  pass('a newly approved save using the observed tombstone revision can create a successor');
  const rejectedId = randomUUID();
  await database.admin.query(`CREATE FUNCTION learning.reject_plan_receipt_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.operation_id='${rejectedId}'::uuid THEN RAISE EXCEPTION 'injected receipt rejection'; END IF; RETURN NEW; END $$`);
  await database.admin.query('CREATE TRIGGER reject_plan_receipt_test BEFORE INSERT ON learning.account_reading_operations FOR EACH ROW EXECUTE FUNCTION learning.reject_plan_receipt_test()');
  assert.equal((await request('/learning-reading', 'PUT', { operationId: rejectedId, expectedRevision: state.revision, document: document('must-rollback') }, a)).status, 500);
  assert.deepEqual((await request('/learning-reading', 'GET', undefined, a)).data, state);
  assert.equal(Number((await database.admin.query('SELECT count(*) FROM learning.account_reading_operations WHERE operation_id=$1', [rejectedId])).rows[0].count), 0);
  await database.admin.query('DROP TRIGGER reject_plan_receipt_test ON learning.account_reading_operations');
  await database.admin.query('DROP FUNCTION learning.reject_plan_receipt_test()');
  pass('a real receipt insertion failure rolls back the reading update in PostgreSQL');
  const lost = { operationId: randomUUID(), expectedRevision: state.revision, document: document('lost-ack') };
  proxy = createServer(async (incoming, outgoing) => {
    const bytes = [];
    for await (const chunk of incoming) bytes.push(chunk);
    const committed = await fetch(origin + incoming.url, { method: incoming.method, headers: { Origin: origin, Cookie: a.cookie,
      'X-CSRF-Token': a.csrf, 'Content-Type': 'application/json' }, body: Buffer.concat(bytes) });
    await committed.text();
    outgoing.destroy();
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  await assert.rejects(request('/learning-reading', 'PUT', lost, a, 'http://127.0.0.1:' + proxy.address().port));
  const retried = await request('/learning-reading', 'PUT', lost, a);
  assert.equal(retried.status, 200);
  assert.equal(retried.data.revision, state.revision + 1);
  assert.equal((await request('/learning-reading', 'GET', undefined, a)).data.revision, retried.data.revision);
  pass('dropped HTTP response after commit converges when the exact operation is retried');
  const observed = (await request('/learning-reading', 'GET', undefined, a)).data;
  const oversized = document('capacity');
  oversized.records = Array.from({ length: 2000 }, (_, index) => ({ ...oversized.records[0], chapterId: 'chapter-' + index, id: 'a'.repeat(64) + '/chapter-' + index }));
  assert.equal((await request('/learning-reading', 'PUT', { operationId: randomUUID(), expectedRevision: observed.revision, document: oversized }, a)).status, 400);
  const withNote = document('private'); withNote.records[0].note = 'must be rejected';
  assert.equal((await request('/learning-reading', 'PUT', { operationId: randomUUID(), expectedRevision: observed.revision, document: withNote }, a)).status, 400);
  assert.deepEqual((await request('/learning-reading', 'GET', undefined, a)).data, observed);
  const legacy = JSON.parse(await readFile(new URL('../apps/zhiheng/tests/fixtures/profile-033-request.json', import.meta.url), 'utf8'));
  assert.equal((await request('/learning-plan', 'PUT', { operationId: winning.operationId, expectedRevision: 0, document: { formatVersion: 1, systemId: 'CN_CPA', tasks: [] } }, a)).status, 200);
  assert.equal((await request('/learning-profile', 'PUT', { operationId: winning.operationId, expectedRevision: 0, document: legacy.pending.request.document }, a)).status, 200);
  assert.deepEqual((await request('/learning-reading', 'GET', undefined, a)).data, observed);
  pass('bounded reading metadata rejects private notes and oversize while the same operation ID remains independent in profile and plan');

  const localPath = join(task, 'tmp/local-reading-' + randomUUID() + '.db');
  const local = createStore(localPath);
  let lostOperation;
  const learning = learningService(local.scope('learning.profiles'), local.scope('learning.tasks'));
  const p2 = p2Service(local, learning), core = cpaLearningService(local, { ...learning, setup: () => p2.snapshot().setup });
  try {
    const book = core.sourceCatalog.books[0], chapter = book.chapters[0];
    core.saveReading({ bookId: book.id, chapterId: chapter.id, completed: false, note: 'LOCAL_READING_PRIVATE_NOTE', expectedRevision: 0, allowReferenceYear: true });
    const account = accountService(local, knowledgeService(local.scope('knowledge.notes')), origin);
    await account.login(b.credentials);
    const exchange = cloudReadingService(local, account, core);
    let preview = await exchange.preview({ action: 'save' }, b.id);
    await exchange.confirm({ id: preview.id, operationId: preview.operationId, fingerprint: preview.fingerprint }, b.id);
    assert.equal(JSON.stringify((await request('/learning-reading', 'GET', undefined, b)).data).includes('LOCAL_READING_PRIVATE_NOTE'), false);
    core.saveReading({ bookId: book.id, chapterId: chapter.id, completed: true, note: 'LATER_LOCAL_NOTE', expectedRevision: 1, allowReferenceYear: true });
    preview = await exchange.preview({ action: 'adopt' }, b.id);
    await exchange.confirm({ id: preview.id, operationId: preview.operationId, fingerprint: preview.fingerprint }, b.id);
    const current = core.exportData().reading[0]; assert.equal(current.completed, false); assert.equal(current.note, 'LATER_LOCAL_NOTE');
    assert.throws(() => core.saveReading({ bookId: book.id, chapterId: chapter.id, completed: true, note: 'old window', expectedRevision: 2, allowReferenceYear: true }), /CORE_READING_CHANGED/);
    const losingAccount = accountService(local, knowledgeService(local.scope('knowledge.notes')), origin, 'web', { transport: async (input, init) => {
      const response = await fetch(input, init);
      if (new URL(String(input)).pathname === '/api/v1/learning-reading' && init?.method === 'PUT') { await response.text(); throw Error('lost committed reading receipt'); }
      return response;
    } });
    await losingAccount.login(b.credentials);
    const losingExchange = cloudReadingService(local, losingAccount, core);
    const lostPreview = await losingExchange.preview({ action: 'save' }, b.id); lostOperation = lostPreview.operationId;
    await assert.rejects(losingExchange.confirm({ id: lostPreview.id, operationId: lostPreview.operationId, fingerprint: lostPreview.fingerprint }, b.id));
    assert.equal((await losingExchange.overview(b.id)).pending.operationId, lostOperation);
  } finally { core.close(); local.close(); }
  pass('actual local service and PostgreSQL exchange only progress, merge false flags and preserve later local notes with reader CAS');

  const reopened = createStore(localPath), reopenedLearning = learningService(reopened.scope('learning.profiles'), reopened.scope('learning.tasks'));
  const reopenedP2 = p2Service(reopened, reopenedLearning), reopenedCore = cpaLearningService(reopened, { ...reopenedLearning, setup: () => reopenedP2.snapshot().setup });
  try {
    const account = accountService(reopened, knowledgeService(reopened.scope('knowledge.notes')), origin); await account.login(b.credentials);
    const exchange = cloudReadingService(reopened, account, reopenedCore);
    assert.equal((await exchange.reconcile({ operationId: lostOperation, retry: false }, b.id)).status, 'ACKNOWLEDGED');
    assert.equal((await exchange.overview(b.id)).pending, undefined);
    assert.equal(reopenedCore.exportData().reading[0].note, 'LATER_LOCAL_NOTE');
  } finally { reopenedCore.close(); reopened.close(); }
  pass('real PostgreSQL committed response loss persists the local exact request and reconciles after SQLite reopening');

  await runtime.close(); runtime = undefined; process.env.DULI_CONTROL_SCOPE = 'account-notes';
  const notesPort = await freePort(), notesOrigin = 'http://127.0.0.1:' + notesPort;
  runtime = await createApplication(); await runtime.app.listen(notesPort, '127.0.0.1');
  assert.equal((await request('/learning-reading', 'GET', undefined, a, notesOrigin)).status, 503);
  assert.equal((await request('/learning-reading/operations/' + winning.operationId, 'GET', undefined, a, notesOrigin)).status, 503);
  assert.equal((await request('/health', 'GET', undefined, undefined, notesOrigin)).data.capabilities.includes('learning-reading-v1'), false);
  pass('account-notes scope keeps reading exchange closed and capability absent');
  await writeFile(join(task, 'evidence/reading-postgres.json'), JSON.stringify({ status: 'PASS', results, database: 'isolated real PostgreSQL',
    schemaMigrations: Number((await database.admin.query('SELECT count(*) FROM public.schema_migrations')).rows[0].count), serverScope: 'account-learning', credentialsRetainedInReport: false }, null, 2));
} finally {
  if (proxy) { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); }
  if (runtime) await runtime.close();
  await database.stop();
}
