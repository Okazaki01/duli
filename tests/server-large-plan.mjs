import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { createStore } from '../apps/zhiheng/server/storage.ts';
import { createApp } from '../apps/zhiheng/server/app.ts';
import { MAX_PLAN_DOCUMENT_BYTES } from '../packages/contracts/src/learning-plan.ts';
const require = createRequire(import.meta.url);
const task = resolve('work/tasks/duli-server-s52-20261109');
const build = resolve(process.env.DULI_PLAN_TEST_BUILD ?? join(task, 'tmp/api-build'));
const directory = join(task, 'tmp/large-plan-' + randomUUID());
await mkdir(directory, { recursive: true });
const path = join(directory, 'study.db');
const seed = createStore(path), repository = seed.scope('learning.tasks');
const tasks = Array.from({ length: 10000 }, (_, index) => ({ id: randomUUID(), title: 'T' + '\u0001'.repeat(80) + 'x'.repeat(39),
  subject: index % 2 ? 'paper1' : '自定义科目', minutes: 30, dueDate: '2027-01-01', done: index % 3 === 0 }));
seed.transaction(() => { for (const value of tasks) repository.put(value.id, value); });
seed.close();
const database = await startDatabase({ directory: join(directory, 'pg') });
const port = await freePort(), origin = 'http://127.0.0.1:' + port;
Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', DULI_CONTROL_SCOPE: 'account-learning', SCHEDULER_DATABASE_URL: '' });
const { createApplication } = require(resolve(build, 'services/api/src/main.js'));
let server, client, local;
const results = [];
async function call(path, method = 'GET', body, owner) {
  const response = await fetch(local + '/api' + path, { method, headers: { Origin: local,
    ...(owner ? { 'X-Account-Id': owner } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}
const pass = name => { results.push(name); console.log('PASS ' + name); };
try {
  server = await createApplication(); await server.app.listen(port, '127.0.0.1');
  client = await createApp({ dataPath: path, vaultKey: randomBytes(32), port: 0, accountBaseUrl: origin });
  local = await client.listen({ host: '127.0.0.1', port: 0 });
  const registered = await call('/account/register', 'POST', { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID(), displayName: '大计划测试' });
  assert.equal(registered.status, 200);
  const owner = registered.data.user.id;
  const prepared = await call('/account/learning-plan/preview', 'POST', { action: 'save' }, owner);
  assert.equal(prepared.status, 200);
  assert.equal(prepared.data.document.tasks.length, 10000);
  const encoded = JSON.stringify(prepared.data.document), bytes = Buffer.byteLength(encoded);
  assert.ok(encoded.length > 3_000_000 && bytes < MAX_PLAN_DOCUMENT_BYTES);
  const confirmation = { id: prepared.data.id, operationId: prepared.data.operationId, fingerprint: prepared.data.fingerprint };
  assert.equal((await call('/account/learning-plan/confirm', 'POST', confirmation, owner)).status, 200);
  const overview = (await call('/account/learning-plan', 'GET', undefined, owner)).data;
  assert.equal(overview.state.document.tasks.length, 10000);
  assert.equal(overview.state.document.tasks.filter(item => item.done).length, tasks.filter(item => item.done).length);
  assert.equal(overview.state.document.tasks.some(item => item.subject === 'paper1'), true);
  pass('10000 legacy tasks round-trip through actual client and PG beyond the old character limit');
  await call('/tasks/' + tasks[0].id, 'DELETE');
  await call('/tasks/' + tasks[1].id, 'DELETE');
  const extra = (await call('/tasks', 'POST', { title: '采用时明确移除的本机额外项', subject: 'general', minutes: 20, dueDate: '2027-01-02' })).data;
  await call('/tasks/' + extra.id, 'PATCH', { done: true });
  const adoption = (await call('/account/learning-plan/preview', 'POST', { action: 'adopt' }, owner)).data;
  assert.equal(adoption.local.tasks.length, 9999);
  assert.equal((await call('/account/learning-plan/confirm', 'POST', { id: adoption.id, operationId: adoption.operationId, fingerprint: adoption.fingerprint }, owner)).status, 200);
  const adopted = (await call('/state')).data;
  assert.equal(adopted.tasks.length, 10000);
  assert.equal(adopted.tasks.some(item => item.id === extra.id), false);
  assert.equal(adopted.tasks.some(item => item.id === tasks[0].id), true);
  pass('large whole-plan adoption restores exact identities and removes the previewed local extra');
  const auth = client.nativeProtectedSession();
  const headers = { Origin: origin, Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf, 'Content-Type': 'application/json' };
  const oversized = { formatVersion: 1, systemId: 'CN_CPA', tasks: tasks.map(item => ({ ...item,
    title: 'T' + '\u0001'.repeat(100) + 'x'.repeat(19), subject: '\u0001'.repeat(25) })) };
  const oversizedBytes = Buffer.byteLength(JSON.stringify(oversized));
  assert.ok(oversizedBytes > MAX_PLAN_DOCUMENT_BYTES && oversizedBytes < 9 * 1024 * 1024 - 1024);
  const rejected = await fetch(origin + '/api/v1/learning-plan', { method: 'PUT', headers,
    body: JSON.stringify({ operationId: randomUUID(), expectedRevision: 1, document: oversized }) });
  assert.equal(rejected.status, 400);
  assert.equal((await call('/account/learning-plan', 'GET', undefined, owner)).data.state.revision, 1);
  pass('the encoded byte ceiling rejects oversized valid-count documents without a partial update');
  const profile = { formatVersion: 1, profile: adopted.profile, setup: { completed: false } };
  const otherDomain = await fetch(origin + '/api/v1/learning-profile', { method: 'PUT', headers,
    body: JSON.stringify({ operationId: prepared.data.operationId, expectedRevision: 0, document: profile }) });
  assert.equal(otherDomain.status, 200);
  assert.equal((await call('/account/learning-plan', 'GET', undefined, owner)).data.state.revision, 1);
  pass('identical operation IDs in profile and plan remain independent');
  await writeFile(join(task, 'evidence/large-plan.json'), JSON.stringify({ status: 'PASS', taskCount: 10000, encodedBytes: bytes,
    oversizedEncodedBytes: oversizedBytes, results, scope: 'real isolated PostgreSQL plus actual local app HTTP entry points' }, null, 2));
} finally { if (client) await client.close(); if (server) await server.close(); await database.stop(); }
