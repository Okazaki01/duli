import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { createStore } from '../apps/zhiheng/server/storage.ts';
import { knowledgeService } from '../apps/zhiheng/server/modules/knowledge/index.ts';
import { accountService } from '../apps/zhiheng/server/modules/account/index.ts';

const task = resolve('work/tasks/duli-server-s54-20261109');
const require = createRequire(import.meta.url);
const { createApplication } = require(join(task, 'tmp/api-build/services/api/src/main.js'));
const database = await startDatabase({ directory: join(task, 'tmp/pg-writes-' + randomUUID()) });
const port = await freePort(), origin = 'http://127.0.0.1:' + port;
Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 'note-writes-test', SCHEDULER_DATABASE_URL: '' });
const results = [], pass = name => { results.push(name); console.log('PASS ' + name); };
let runtime, store;
async function call(path, method = 'GET', body, user) {
  const response = await fetch(origin + '/api/v1' + path, { method, headers: { Origin: origin,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
async function register() {
  const credentials = { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  const response = await call('/auth/register', 'POST', { ...credentials, displayName: '写入测试用户' }); assert.equal(response.status, 201);
  return { id: response.data.user.id, cookie: response.cookie, csrf: response.data.csrfToken, credentials };
}
const create = title => ({ kind: 'create', operationId: randomUUID(), title, body: '合成内容😀' });
async function write(request, user) { const result = await call('/note-writes', 'POST', request, user); assert.equal(result.status, 200); return result.data; }
async function state(id, user) { return call('/notes/' + id, 'GET', undefined, user); }
try {
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  const a = await register(), b = await register();
  assert.ok((await call('/health')).data.capabilities.includes('note-write-v1'));
  assert.equal((await call('/note-writes', 'POST', create('拒绝匿名'))).status, 401);
  assert.equal((await fetch(origin + '/api/v2/hub/assets')).status, 503);
  assert.equal(Number((await database.admin.query('SELECT count(*) FROM public.schema_migrations')).rows[0].count), 28);
  pass('new capability, authentication, frozen asset scope and 28 migrations are enforced');

  const first = create('原创建'), [one, two] = await Promise.all([write(first, a), write(first, a)]);
  assert.deepEqual(one, two); assert.equal(one.status, 'APPLIED'); assert.equal(one.revision, 1);
  const update = { kind: 'update', operationId: randomUUID(), noteId: one.noteId, expectedRevision: 1, title: '更新', body: '更新正文' };
  const revised = await write(update, a); assert.equal(revised.revision, 2);
  const deletion = { kind: 'delete', operationId: randomUUID(), noteId: one.noteId, expectedRevision: 2 };
  const deleted = await write(deletion, a); assert.equal(deleted.revision, 3); assert.equal(deleted.deleted, true);
  for (const [request, receipt] of [[first, one], [update, revised], [deletion, deleted]]) {
    assert.deepEqual(await write(request, a), receipt);
    assert.deepEqual((await call('/note-writes/' + request.operationId, 'GET', undefined, a)).data, receipt);
  }
  assert.equal((await state(one.noteId, a)).status, 404);
  assert.equal((await call('/note-writes', 'POST', { ...update, body: 'another payload' }, a)).status, 409);
  assert.equal(Number((await database.admin.query('SELECT count(*) FROM infrastructure.outbox WHERE aggregate_id=$1', [one.noteId])).rows[0].count), 3);
  pass('same-operation creation and all old receipt replays preserve one final tombstone and exactly three events');

  const concurrent = await write(create('竞争'), a);
  const contenders = [
    { kind: 'update', operationId: randomUUID(), noteId: concurrent.noteId, expectedRevision: 1, title: '竞态更新', body: '版本竞争' },
    { kind: 'delete', operationId: randomUUID(), noteId: concurrent.noteId, expectedRevision: 1 },
  ];
  const race = await Promise.all(contenders.map(request => write(request, a)));
  assert.equal(race.filter(receipt => receipt.status === 'APPLIED').length, 1);
  assert.equal(race.filter(receipt => receipt.status === 'REJECTED').length, 1);
  const beforeReplay = await state(concurrent.noteId, a);
  for (let index = 0; index < contenders.length; index++) assert.deepEqual(await write(contenders[index], a), race[index]);
  assert.deepEqual(await state(concurrent.noteId, a), beforeReplay);
  const missing = { kind: 'delete', operationId: randomUUID(), noteId: randomUUID(), expectedRevision: 1 };
  assert.equal((await write(missing, a)).code, 'NOT_FOUND');
  pass('update-delete contention has one applied result and persists the rival rejection for exact retry');

  assert.equal((await call('/note-writes/' + first.operationId, 'GET', undefined, b)).status, 404);
  assert.equal((await write({ ...update, operationId: randomUUID() }, b)).code, 'NOT_FOUND');
  const role = new pg.Client({ connectionString: database.env.APP_DATABASE_URL }); await role.connect();
  try {
    await role.query('BEGIN'); await role.query("SELECT set_config('app.user_id',$1,true)", [b.id]);
    assert.equal((await role.query('SELECT * FROM learning.note_write_operations WHERE owner_id=$1', [a.id])).rowCount, 0);
    await role.query('ROLLBACK');
    await assert.rejects(role.query("UPDATE learning.note_write_operations SET request_hash=repeat('f',64)"), error => error.code === '42501');
    await assert.rejects(role.query('DELETE FROM learning.note_write_operations'), error => error.code === '42501');
  } finally { await role.end(); }
  assert.equal((await database.admin.query("SELECT relforcerowsecurity AND relrowsecurity AS enabled FROM pg_class WHERE oid='learning.note_write_operations'::regclass")).rows[0].enabled, true);
  pass('forced RLS and immutable receipt privileges separate user operations and reject receipt alteration');

  const baseUpdate = await write(create('回滚更新'), a), baseDelete = await write(create('回滚删除'), a);
  const faultRequests = [create('回滚创建'),
    { kind: 'update', operationId: randomUUID(), noteId: baseUpdate.noteId, expectedRevision: 1, title: '失败更新', body: '应回滚' },
    { kind: 'delete', operationId: randomUUID(), noteId: baseDelete.noteId, expectedRevision: 1 }];
  const faultIds = faultRequests.map(request => "'" + request.operationId + "'").join(',');
  await database.admin.query(`CREATE FUNCTION learning.reject_note_write_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.operation_id=ANY(ARRAY[${faultIds}]::uuid[]) THEN RAISE EXCEPTION 'injected receipt failure'; END IF; RETURN NEW; END $$`);
  await database.admin.query('CREATE TRIGGER reject_note_write_test BEFORE INSERT ON learning.note_write_operations FOR EACH ROW EXECUTE FUNCTION learning.reject_note_write_test()');
  for (const request of faultRequests) {
    assert.equal((await call('/note-writes', 'POST', request, a)).status, 500);
    assert.equal((await call('/note-writes/' + request.operationId, 'GET', undefined, a)).status, 404);
  }
  assert.equal((await state(baseUpdate.noteId, a)).data.item.revision, 1);
  assert.equal((await state(baseDelete.noteId, a)).data.item.revision, 1);
  assert.equal(Number((await database.admin.query('SELECT count(*) FROM learning.notes WHERE operation_id=$1', [faultRequests[0].operationId])).rows[0].count), 0);
  await database.admin.query('DROP TRIGGER reject_note_write_test ON learning.note_write_operations');
  await database.admin.query('DROP FUNCTION learning.reject_note_write_test()');
  for (const request of faultRequests) assert.equal((await write(request, a)).status, 'APPLIED');
  pass('receipt insertion failures roll back create, update, delete and permit exact original requests after recovery');

  const clientPath = join(task, 'tmp/restarted-' + randomUUID() + '.db');
  let client, lose = true;
  function openClient(transport) {
    store = createStore(clientPath);
    client = accountService(store, knowledgeService(store.scope('knowledge.notes')), origin, 'web', { transport });
  }
  const dropping = async (input, init) => {
    const response = await fetch(input, init);
    if (lose && new URL(String(input)).pathname === '/api/v1/note-writes' && init?.method === 'POST') { await response.text(); throw Error('lost committed response'); }
    return response;
  };
  let target;
  for (const kind of ['create', 'update', 'delete']) {
    const request = kind === 'create' ? create('真实丢回执') : kind === 'update'
      ? { kind, operationId: randomUUID(), noteId: target, expectedRevision: 1, title: '真实更新', body: '重启后核对' }
      : { kind, operationId: randomUUID(), noteId: target, expectedRevision: 2 };
    openClient(dropping); await client.login(a.credentials);
    await assert.rejects(client.writeNote({ request }, a.id));
    assert.equal((await client.noteWriteOverview(a.id)).pending.request.operationId, request.operationId);
    store.close(); openClient(fetch); await client.login(a.credentials);
    const settled = await client.reconcileNoteWrite({ operationId: request.operationId, retry: false }, a.id);
    assert.equal(settled.receipt.status, 'APPLIED'); target = settled.receipt.noteId;
    store.close(); openClient(fetch); await client.login(a.credentials);
    const delivery = (await client.noteWriteOverview(a.id)).delivery;
    assert.equal(delivery.receipt.operationId, request.operationId);
    await assert.rejects(client.writeNote({ request: create('必须等待确认') }, a.id), { code: 'NOTE_WRITE_PENDING' });
    await client.acknowledgeNoteWrite({ operationId: request.operationId, requestHash: delivery.requestHash }, a.id);
    store.close(); store = undefined;
  }
  assert.equal((await state(target, a)).status, 404);
  pass('real committed response loss for all three actions survives two SQLite restarts and the final-delivery acknowledgement gate');

  const notSent = create('尚未到达服务器的原请求');
  openClient(async (input, init) => {
    if (new URL(String(input)).pathname === '/api/v1/note-writes' && init?.method === 'POST') throw Error('synthetic request did not reach server');
    return fetch(input, init);
  });
  await client.login(a.credentials); await assert.rejects(client.writeNote({ request: notSent }, a.id));
  store.close(); openClient(fetch); await client.login(a.credentials);
  const saved = (await client.noteWriteOverview(a.id)).pending;
  assert.deepEqual(await client.reconcileNoteWrite({ operationId: notSent.operationId, retry: false }, a.id), { status: 'UNKNOWN' });
  const retried = await client.reconcileNoteWrite({ operationId: notSent.operationId, retry: true, requestHash: saved.requestHash }, a.id);
  assert.equal(retried.receipt.status, 'APPLIED');
  assert.equal(Number((await database.admin.query('SELECT count(*) FROM learning.notes WHERE owner_id=$1 AND operation_id=$2', [a.id, notSent.operationId])).rows[0].count), 1);
  await client.acknowledgeNoteWrite({ operationId: notSent.operationId, requestHash: saved.requestHash }, a.id);
  store.close(); store = undefined;
  pass('real server not-found stays UNKNOWN and explicit persisted-request retry creates exactly one note');

  const legacyRequest = { title: '旧客户端', body: '原协议', operationId: randomUUID() };
  const legacy = await call('/notes', 'POST', legacyRequest, a); assert.equal(legacy.status, 201);
  assert.equal((await write({ kind: 'create', ...legacyRequest }, a)).code, 'OPERATION_ID_RESERVED');
  const saturated = await write(create('修订边界'), a);
  await database.admin.query('UPDATE learning.notes SET revision=2147483647 WHERE id=$1', [saturated.noteId]);
  assert.equal((await write({ kind: 'delete', operationId: randomUUID(), noteId: saturated.noteId, expectedRevision: 2147483647 }, a)).code, 'REVISION_EXHAUSTED');
  for (const body of ['\u0000', '\uD800', 'x'.repeat(20001)]) assert.equal((await call('/note-writes', 'POST', { ...create('无效字符'), body }, a)).status, 400);
  pass('legacy create IDs, maximum revisions and invalid text have explicit safe outcomes');

  await writeFile(join(task, 'evidence/note-writes-postgres.json'), JSON.stringify({ status: 'PASS', results, schemaMigrations: 28, database: 'isolated real PostgreSQL', lostResponseKinds: ['create', 'update', 'delete'], credentialsRetainedInReport: false }, null, 2));
} finally { store?.close(); if (runtime) await runtime.close(); await database.stop(); }
