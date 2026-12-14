import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import pg from 'pg';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const require = createRequire(import.meta.url);
const task = resolve(process.env.DULI_PROFILE_TEST_TASK ?? 'work/tasks/duli-server-s5-s8-20261109');
const build = resolve(process.env.DULI_PROFILE_TEST_BUILD ?? join(task, 'tmp/api-build'));
const { createApplication } = require(resolve(build, 'services/api/src/main.js'));
const fixture = join(task, 'tmp/pg-profile-' + randomUUID());
await mkdir(join(task, 'evidence'), { recursive: true });
const database = await startDatabase({ directory: fixture });
const port = await freePort(), origin = 'http://127.0.0.1:' + port;
Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1',
  DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 'profile-integration-test', SCHEDULER_DATABASE_URL: '' });
const document = name => ({ formatVersion: 1, profile: { displayName: name, targetYear: 2027, dailyMinutes: 60,
  stage: 'professional', subjects: ['accounting'], systemId: 'CN_CPA' }, setup: { completed: false } });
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
  const result = await request('/auth/register', 'POST', { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID(), displayName: name });
  assert.equal(result.status, 201);
  return { id: result.data.user.id, cookie: result.cookie, csrf: result.data.csrfToken };
}
try {
  runtime = await createApplication();
  await runtime.app.listen(port, '127.0.0.1');
  const health = await request('/health');
  assert.equal(health.data.controlScope, 'account-learning');
  assert.ok(health.data.capabilities.includes('learning-profile-v1'));
  assert.equal((await fetch(origin + '/api/v2/hub/assets')).status, 503);
  pass('account-learning capability is explicit and asset routes remain closed');
  const a = await register('档案A'), b = await register('档案B');
  assert.equal((await request('/learning-profile')).status, 401);
  assert.deepEqual((await request('/learning-profile', 'GET', undefined, a)).data, { revision: 0, deleted: false, document: null, updatedAt: null });
  pass('authenticated absent state is revision zero');
  const first = { operationId: randomUUID(), expectedRevision: 0, document: document('first') };
  const rival = { operationId: randomUUID(), expectedRevision: 0, document: document('rival') };
  const races = await Promise.all([request('/learning-profile', 'PUT', first, a), request('/learning-profile', 'PUT', rival, a)]);
  assert.deepEqual(races.map(item => item.status).sort(), [200, 409]);
  const winning = races[0].status === 200 ? first : rival;
  const won = races.find(item => item.status === 200).data;
  assert.equal(won.revision, 1);
  assert.deepEqual((await request('/learning-profile', 'PUT', winning, a)).data, won);
  const savedOperation = await request('/learning-profile/operations/' + winning.operationId, 'GET', undefined, a);
  assert.equal(savedOperation.status, 200);
  assert.deepEqual(savedOperation.data.receipt, won);
  const canonical = require(resolve(build, 'packages/contracts/src/learning-profile.js')).accountProfileWriteSchema.parse({ ...winning, kind: 'save' });
  assert.equal(savedOperation.data.requestHash, createHash('sha256').update(JSON.stringify(canonical)).digest('hex'));
  assert.equal((await request('/learning-profile/operations/' + winning.operationId, 'GET', undefined, b)).status, 404);
  assert.equal((await request('/learning-profile', 'PUT', { ...winning, document: document('different') }, a)).status, 409);
  assert.equal((await request('/learning-profile', 'DELETE', { operationId: winning.operationId, expectedRevision: 1 }, a)).status, 409);
  pass('concurrent first creation has one winner and operation retries preserve exact semantics');
  assert.equal((await request('/learning-profile', 'GET', undefined, b)).data.revision, 0);
  assert.equal((await request('/learning-profile', 'PUT', { ...first, ownerId: a.id }, b)).status, 400);
  const role = new pg.Client({ connectionString: database.env.APP_DATABASE_URL });
  await role.connect();
  try {
    await role.query('BEGIN');
    await role.query("SELECT set_config('app.user_id',$1,true)", [b.id]);
    assert.equal((await role.query('SELECT * FROM learning.account_profiles WHERE owner_id=$1', [a.id])).rowCount, 0);
    await assert.rejects(role.query('INSERT INTO learning.account_profiles(owner_id,revision,deleted) VALUES($1,1,true)', [a.id]), error => error.code === '42501');
    await role.query('ROLLBACK');
    await assert.rejects(role.query('DELETE FROM learning.account_profiles'), error => error.code === '42501');
    await assert.rejects(role.query("UPDATE learning.account_profile_operations SET request_hash=repeat('a',64)"), error => error.code === '42501');
  } finally { await role.end(); }
  pass('API ownership, forced RLS and immutable operation privileges reject cross-user access');
  const update = { operationId: randomUUID(), expectedRevision: 1, document: document('updated') };
  const deletion = { operationId: randomUUID(), expectedRevision: 1 };
  const secondRace = await Promise.all([request('/learning-profile', 'PUT', update, a), request('/learning-profile', 'DELETE', deletion, a)]);
  assert.deepEqual(secondRace.map(item => item.status).sort(), [200, 409]);
  let state = (await request('/learning-profile', 'GET', undefined, a)).data;
  if (!state.deleted) {
    assert.equal((await request('/learning-profile', 'DELETE', { operationId: randomUUID(), expectedRevision: state.revision }, a)).status, 200);
    state = (await request('/learning-profile', 'GET', undefined, a)).data;
  }
  assert.equal(state.deleted, true);
  assert.equal(state.document, null);
  assert.equal((await request('/learning-profile', 'PUT', { ...first, operationId: randomUUID() }, a)).status, 409);
  assert.deepEqual((await request('/learning-profile', 'PUT', winning, a)).data, won);
  assert.deepEqual((await request('/learning-profile', 'GET', undefined, a)).data, state);
  pass('update/delete contention and old receipt replay preserve the current tombstone');
  const recreation = { operationId: randomUUID(), expectedRevision: state.revision, document: document('explicit-new-save') };
  assert.equal((await request('/learning-profile', 'PUT', recreation, a)).status, 200);
  state = (await request('/learning-profile', 'GET', undefined, a)).data;
  assert.equal(state.deleted, false);
  pass('a newly approved save using the observed tombstone revision can create a successor');
  const rejectedId = randomUUID();
  await database.admin.query(`CREATE FUNCTION learning.reject_profile_receipt_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.operation_id='${rejectedId}'::uuid THEN RAISE EXCEPTION 'injected receipt rejection'; END IF; RETURN NEW; END $$`);
  await database.admin.query('CREATE TRIGGER reject_profile_receipt_test BEFORE INSERT ON learning.account_profile_operations FOR EACH ROW EXECUTE FUNCTION learning.reject_profile_receipt_test()');
  assert.equal((await request('/learning-profile', 'PUT', { operationId: rejectedId, expectedRevision: state.revision, document: document('must-rollback') }, a)).status, 500);
  assert.deepEqual((await request('/learning-profile', 'GET', undefined, a)).data, state);
  assert.equal(Number((await database.admin.query('SELECT count(*) FROM learning.account_profile_operations WHERE operation_id=$1', [rejectedId])).rows[0].count), 0);
  await database.admin.query('DROP TRIGGER reject_profile_receipt_test ON learning.account_profile_operations');
  await database.admin.query('DROP FUNCTION learning.reject_profile_receipt_test()');
  pass('a real receipt insertion failure rolls back the profile update in PostgreSQL');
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
  await assert.rejects(request('/learning-profile', 'PUT', lost, a, 'http://127.0.0.1:' + proxy.address().port));
  const retried = await request('/learning-profile', 'PUT', lost, a);
  assert.equal(retried.status, 200);
  assert.equal(retried.data.revision, state.revision + 1);
  assert.equal((await request('/learning-profile', 'GET', undefined, a)).data.revision, retried.data.revision);
  pass('dropped HTTP response after commit converges when the exact operation is retried');
  await writeFile(join(task, 'evidence/profile-postgres.json'), JSON.stringify({ status: 'PASS', results, database: 'isolated real PostgreSQL',
    schemaMigrations: Number((await database.admin.query('SELECT count(*) FROM public.schema_migrations')).rows[0].count), serverScope: 'account-learning', credentialsRetainedInReport: false }, null, 2));
} finally {
  if (proxy) { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); }
  if (runtime) await runtime.close();
  await database.stop();
}
