import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { request } from 'node:http';
import express from 'express';
import { EventEmitter } from 'node:events';
const require = createRequire(import.meta.url);
const build = resolve(process.env.DULI_PLAN_TEST_BUILD ?? 'work/tasks/duli-server-s52-20261109/tmp/api-build');
const { createBodyAdmission, createUploadAdmission } = require(resolve(build, 'services/api/src/deployment/admission.js'));
function barrier() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(holdWork = false) {
  const admitted = [barrier(), barrier()], closed = [barrier(), barrier()], working = [barrier(), barrier()], done = [barrier(), barrier()];
  const release = barrier();
  if (!holdWork) release.resolve();
  const admission = createBodyAdmission(2, 'PLAN_CAPACITY_BUSY', '计划交换繁忙');
  const app = express();
  let entries = 0, starts = 0;
  app.post('/', admission.gate, (req, res, next) => {
    const index = entries++;
    if (index < 2) { admitted[index].resolve(); res.once('close', closed[index].resolve); }
    next();
  }, express.json({ limit: '32b' }), async (_req, res, next) => {
    const index = starts++;
    try {
      await admission.run(res, async () => { if (index < 2) working[index].resolve(); await release.promise; });
      if (index < 2) done[index].resolve();
      res.json({ ok: true });
    } catch (error) { next(error); }
  });
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ code: 'PARSER_ERROR' }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { origin, admission, admitted, closed, working, done, release,
    entries: () => entries, close: () => new Promise(resolve => { release.resolve(); server.closeAllConnections(); server.close(resolve); }) };
}
function pendingRequest(origin, complete) {
  const req = request(origin, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  req.on('error', () => {});
  req.on('response', res => res.resume());
  req.write(complete ? '{}' : '{');
  if (complete) req.end();
  return req;
}
const call = (origin, body = '{}') => fetch(origin, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

test('the third body is rejected before parsing and a parser-stage abort releases its slot', async () => {
  const f = await fixture();
  const first = pendingRequest(f.origin, false), second = pendingRequest(f.origin, false);
  try {
    await Promise.all(f.admitted.map(item => item.promise));
    const busy = await call(f.origin);
    assert.equal(busy.status, 503);
    assert.equal((await busy.json()).code, 'PLAN_CAPACITY_BUSY');
    assert.equal(busy.headers.get('retry-after'), '2');
    assert.equal(f.entries(), 2);
    first.destroy(); await f.closed[0].promise;
    assert.equal((await call(f.origin)).status, 200);
  } finally { first.destroy(); second.destroy(); await f.close(); }
});

test('a disconnected client keeps its slot while the actual operation is still running', async () => {
  const f = await fixture(true);
  const first = pendingRequest(f.origin, true), second = pendingRequest(f.origin, true);
  try {
    await Promise.all(f.working.map(item => item.promise));
    first.destroy(); second.destroy();
    await Promise.all(f.closed.map(item => item.promise));
    assert.equal((await call(f.origin)).status, 503);
    f.release.resolve();
    await Promise.all(f.done.map(item => item.promise));
    assert.equal((await call(f.origin)).status, 200);
  } finally { first.destroy(); second.destroy(); await f.close(); }
});

test('JSON parser errors release slots and already-closed requests never acquire one', async () => {
  const f = await fixture();
  try {
    let resumed = false;
    f.admission.gate({ aborted: true, resume() { resumed = true; } }, {}, () => assert.fail('closed request advanced'));
    assert.equal(resumed, true);
    assert.equal((await call(f.origin, JSON.stringify({ text: 'x'.repeat(100) }))).status, 413);
    assert.equal((await call(f.origin)).status, 200);
  } finally { await f.close(); }
});

test('upload callers retain their original invalid-lease error after the shared gate extraction', async () => {
  const admission = createUploadAdmission();
  assert.throws(() => admission.run({}, async () => {}), /UPLOAD_CAPACITY_LEASE_INVALID/);
});

test('large-response mode retains a completed operation until the response finishes or closes', async () => {
  const admission = createBodyAdmission(2, 'PLAN_CAPACITY_BUSY', 'busy', { holdForResponse: true });
  const request = Object.assign(new EventEmitter(), { aborted: false, resume() {} });
  const response = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writableFinished: false });
  admission.gate(request, response, () => {});
  await admission.run(response, async () => 'large result');
  assert.equal(admission.owns(response), true);
  response.writableFinished = true;
  response.emit('finish');
  assert.equal(admission.owns(response), false);
});

test('existing upload part and completion capacities remain independent', async () => {
  const admission = createUploadAdmission();
  function pair() {
    const req = Object.assign(new EventEmitter(), { aborted: false, resume() {} });
    const res = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writableFinished: false,
      code: 200, locals: {}, setHeader() {}, status(code) { this.code = code; return this; }, json() {} });
    return { req, res };
  }
  const first = pair(), second = pair(), completion = pair(), rejectedPart = pair(), rejectedCompletion = pair();
  let accepted = 0;
  admission.part(first.req, first.res, () => accepted++);
  admission.part(second.req, second.res, () => accepted++);
  admission.completion(completion.req, completion.res, () => accepted++);
  admission.part(rejectedPart.req, rejectedPart.res, () => assert.fail('third part admitted'));
  admission.completion(rejectedCompletion.req, rejectedCompletion.res, () => assert.fail('second completion admitted'));
  assert.equal(accepted, 3);
  assert.equal(rejectedPart.res.code, 503);
  assert.equal(rejectedCompletion.res.code, 503);
  await admission.run(first.res, async () => {});
  const replacement = pair();
  admission.part(replacement.req, replacement.res, () => accepted++);
  assert.equal(accepted, 4);
  for (const value of [second, completion, replacement]) await admission.run(value.res, async () => {});
});
