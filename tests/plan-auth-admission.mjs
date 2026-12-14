import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
const require = createRequire(import.meta.url);
const task = resolve('work/tasks/duli-server-s52-20261109'), build = resolve(process.env.DULI_PLAN_TEST_BUILD ?? join(task, 'tmp/api-build'));
const { Identity } = require(resolve(build, 'services/api/src/identity.js'));
const { AccountLearningPlan } = require(resolve(build, 'services/api/src/learning-plan.js'));
const { createApplication } = require(resolve(build, 'services/api/src/main.js'));
const database = await startDatabase({ directory: join(task, 'tmp/auth-window-' + randomUUID()) });
const port = await freePort(), origin = 'http://127.0.0.1:' + port;
Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', DULI_CONTROL_SCOPE: 'account-learning', SCHEDULER_DATABASE_URL: '' });
function barrier() { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; }
const entered = barrier(), closed = barrier(), release = barrier(), completed = barrier();
const operations = [randomUUID(), randomUUID()], blocked = new Set();
let closeCount = 0, completeCount = 0, runtime, first, second;
const authenticate = Identity.prototype.authenticate, write = AccountLearningPlan.prototype.write;
Identity.prototype.authenticate = async function(req) {
  const principal = await authenticate.call(this, req);
  const id = req.body?.operationId;
  if (operations.includes(id) && !blocked.has(id)) {
    blocked.add(id);
    req.res.once('close', () => { if (++closeCount === 2) closed.resolve(); });
    if (blocked.size === 2) entered.resolve();
    await release.promise;
  }
  return principal;
};
AccountLearningPlan.prototype.write = async function(owner, input) {
  try { return await write.call(this, owner, input); }
  finally { if (operations.includes(input.operationId) && ++completeCount === 2) completed.resolve(); }
};
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('AUTH_WINDOW_TIMEOUT')), 15000); })]); }
  finally { clearTimeout(timer); }
}
try {
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  const registered = await fetch(origin + '/api/v1/auth/register', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID(), displayName: '认证窗口测试' }) });
  const identity = await registered.json(), cookie = registered.headers.get('set-cookie').split(';')[0];
  const headers = { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': identity.csrfToken };
  const document = { formatVersion: 1, systemId: 'CN_CPA', tasks: Array.from({ length: 4000 }, () => ({ id: randomUUID(), title: 'x'.repeat(120),
    subject: 'general', minutes: 30, dueDate: '2027-01-01', done: false })) };
  const bodies = operations.map(operationId => JSON.stringify({ operationId, expectedRevision: 0, document }));
  assert.ok(Buffer.byteLength(bodies[0]) > 600 * 1024);
  function start(body) {
    const req = request(origin + '/api/v1/learning-plan', { method: 'PUT', headers });
    req.on('error', () => {}); req.on('response', response => response.resume()); req.end(body); return req;
  }
  first = start(bodies[0]); second = start(bodies[1]);
  await bounded(entered.promise);
  first.destroy(); second.destroy();
  await bounded(closed.promise);
  const third = await fetch(origin + '/api/v1/learning-plan', { method: 'PUT', headers,
    body: JSON.stringify({ operationId: randomUUID(), expectedRevision: 0, document: { formatVersion: 1, systemId: 'CN_CPA', tasks: [] } }) });
  assert.equal(third.status, 503);
  assert.equal((await third.json()).code, 'PLAN_CAPACITY_BUSY');
  release.resolve(); await bounded(completed.promise);
  const current = await fetch(origin + '/api/v1/learning-plan', { headers });
  assert.equal(current.status, 200);
  await current.text();
  await writeFile(join(task, 'evidence/plan-auth-window.json'), JSON.stringify({ status: 'PASS', parsedBodyBytes: Buffer.byteLength(bodies[0]),
    disconnectedParsedRequests: 2, thirdRequestStatus: 503, phase: 'real Nest parsed JSON followed by authentication barrier', afterSettlingGetStatus: 200 }, null, 2));
  console.log('PASS parsed-body authentication wait retains both slots after client disconnect');
} finally {
  release.resolve(); first?.destroy(); second?.destroy();
  Identity.prototype.authenticate = authenticate; AccountLearningPlan.prototype.write = write;
  if (runtime) await runtime.close(); await database.stop();
}
