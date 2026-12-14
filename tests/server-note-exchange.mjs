import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { createStore } from '../apps/zhiheng/server/storage.ts';
import { knowledgeService } from '../apps/zhiheng/server/modules/knowledge/index.ts';
import { accountService } from '../apps/zhiheng/server/modules/account/index.ts';

const task = resolve('work/tasks/duli-server-s53-20261109');
const require = createRequire(import.meta.url);
const { createApplication } = require(join(task, 'tmp/api-build/services/api/src/main.js'));
const database = await startDatabase({ directory: join(task, 'tmp/pg-notes-' + randomUUID()) });
const port = await freePort(), origin = 'http://127.0.0.1:' + port;
Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 'notes-integration-test', SCHEDULER_DATABASE_URL: '' });
const results = [], pass = name => { results.push(name); console.log('PASS ' + name); };
let runtime, store;
async function call(path, method = 'GET', body, user) {
  const response = await fetch(origin + '/api/v1' + path, { method, headers: { Origin: origin,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
async function register() {
  const credentials = { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  const result = await call('/auth/register', 'POST', { ...credentials, displayName: '笔记合成账号' });
  assert.equal(result.status, 201);
  return { id: result.data.user.id, cookie: result.cookie, csrf: result.data.csrfToken, credentials };
}
try {
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  const a = await register(), b = await register();
  assert.ok((await call('/health')).data.capabilities.includes('note-exchange-v1'));
  assert.equal((await call('/notes-page')).status, 401);
  assert.equal((await fetch(origin + '/api/v2/hub/assets')).status, 503);
  const created = [];
  for (let index = 0; index < 123; index++) {
    const id = randomUUID(), operation = randomUUID(), title = '笔记' + index;
    await database.admin.query(`INSERT INTO learning.notes(id,owner_id,title,body,operation_id,request_hash,created_at) VALUES($1,$2,$3,$4,$5,$6,'2026-01-01T00:00:00.123456Z')`,
      [id, a.id, title, '合成正文', operation, createHash('sha256').update(JSON.stringify({ title, body: '合成正文' })).digest('hex')]);
    created.push(id);
  }
  let cursor, pages = 0; const seen = [], cursors = [];
  do {
    const response = await call('/notes-page' + (cursor ? '?cursor=' + cursor : ''), 'GET', undefined, a);
    assert.equal(response.status, 200); assert.ok(response.data.items.length <= 20);
    seen.push(...response.data.items.map(item => item.id)); cursor = response.data.nextCursor;
    if (cursor) cursors.push(cursor); pages++;
    if (pages === 1) await call('/notes/' + seen[0], 'PUT', { title: 'edited without moving page', body: '新内容', revision: 1 }, a);
  } while (cursor);
  assert.equal(pages, 7); assert.deepEqual(seen, created.sort().reverse()); assert.equal(new Set(seen).size, 123);
  assert.equal((await call('/notes', 'GET', undefined, a)).data.items.length, 100);
  assert.equal((await call('/notes-page?cursor=' + cursors[0], 'GET', undefined, b)).status, 400);
  assert.equal((await call('/notes-page?cursor=broken', 'GET', undefined, a)).status, 400);
  assert.equal((await call('/notes-page?unbounded=1', 'GET', undefined, a)).status, 400);
  assert.equal((await call('/notes-page', 'GET', undefined, b)).data.items.length, 0);
  pass('123 notes with identical microsecond timestamps traverse seven stable pages; legacy limit, invalid cursors and account isolation hold');

  const request = { title: '创建证明', body: '原始正文', operationId: randomUUID() };
  const races = await Promise.all([call('/notes', 'POST', request, a), call('/notes', 'POST', request, a)]);
  assert.equal(races[0].data.item.id, races[1].data.item.id);
  const note = races[0].data.item;
  const firstProof = (await call('/note-operations/' + request.operationId, 'GET', undefined, a)).data;
  assert.equal(firstProof.requestHash, createHash('sha256').update(JSON.stringify({ title: request.title, body: request.body })).digest('hex'));
  assert.equal((await call('/note-operations/' + request.operationId, 'GET', undefined, b)).status, 404);
  assert.equal((await call('/notes', 'POST', { ...request, body: 'conflict' }, a)).status, 409);
  await call('/notes/' + note.id, 'PUT', { title: '后续标题', body: '后续正文', revision: 1 }, a);
  let proof = (await call('/note-operations/' + request.operationId, 'GET', undefined, a)).data;
  assert.equal(proof.currentRevision, 2); assert.equal(proof.requestHash, firstProof.requestHash);
  const deletion = await fetch(origin + '/api/v1/notes/' + note.id, { method: 'DELETE', headers: { Origin: origin, Cookie: a.cookie, 'X-CSRF-Token': a.csrf, 'If-Match': '2' } });
  assert.equal(deletion.status, 204);
  proof = (await call('/note-operations/' + request.operationId, 'GET', undefined, a)).data;
  assert.equal(proof.deleted, true); assert.equal(proof.currentRevision, 3);
  assert.equal((await call('/notes', 'POST', request, a)).status, 409);
  assert.equal((await call('/notes/' + note.id, 'GET', undefined, a)).status, 404);
  pass('concurrent creation, immutable creation hash, later edit/delete and old retry retain one tombstoned note');

  const role = new pg.Client({ connectionString: database.env.APP_DATABASE_URL }); await role.connect();
  try {
    await role.query('BEGIN'); await role.query("SELECT set_config('app.user_id',$1,true)", [b.id]);
    assert.equal((await role.query('SELECT id FROM learning.notes WHERE operation_id=$1', [request.operationId])).rowCount, 0);
    await role.query('ROLLBACK');
    const index = await database.admin.query("SELECT indexdef FROM pg_indexes WHERE indexname='notes_owner_created_page'");
    assert.equal(index.rowCount, 1);
  } finally { await role.end(); }
  pass('real PostgreSQL RLS hides creation facts and the bounded paging index is installed');

  const path = join(task, 'tmp/client-restart-' + randomUUID() + '.db');
  store = createStore(path);
  let knowledge = knowledgeService(store.scope('knowledge.notes'));
  const local = knowledge.save({ title: '断线后核对', content: '精确原文😀', subject: 'general' });
  let lost = false, transport = async (input, init) => {
    if (lost && new URL(String(input)).pathname.includes('/note-operations/')) throw Error('synthetic proof interruption');
    const response = await fetch(input, init);
    if (new URL(String(input)).pathname === '/api/v1/notes' && init?.method === 'POST') { await response.text(); lost = true; throw Error('synthetic lost committed response'); }
    return response;
  };
  let client = accountService(store, knowledge, origin, 'web', { transport });
  await client.login(a.credentials);
  const preview = await client.previewNote({ localId: local.id, revision: 1 }, a.id);
  await assert.rejects(client.confirmNote({ id: preview.id, fingerprint: preview.fingerprint }, a.id));
  assert.equal((await client.notePending(a.id)).items.length, 1);
  knowledge.remove(local.id, 1); store.close(); store = createStore(path); knowledge = knowledgeService(store.scope('knowledge.notes'));
  client = accountService(store, knowledge, origin, 'web'); await client.login(a.credentials);
  const result = await client.reconcileNote({ operationId: preview.operationId, retry: false }, a.id);
  assert.equal(result.status, 'ACKNOWLEDGED'); assert.equal((await client.notePending(a.id)).items.length, 0);
  assert.equal(Number((await database.admin.query('SELECT count(*) FROM learning.notes WHERE owner_id=$1 AND operation_id=$2', [a.id, preview.operationId])).rows[0].count), 1);
  assert.equal(knowledge.get(local.id), undefined);
  pass('real committed response loss survives SQLite reopening and reconciles the original request after source deletion');

  await mkdir(join(task, 'evidence'), { recursive: true });
  await writeFile(join(task, 'evidence/notes-postgres.json'), JSON.stringify({ status: 'PASS', results, schemaMigrations: Number((await database.admin.query('SELECT count(*) FROM public.schema_migrations')).rows[0].count), credentialsRetained: false }, null, 2));
} finally { store?.close(); if (runtime) await runtime.close(); await database.stop(); }
