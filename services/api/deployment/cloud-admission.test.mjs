import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import express from 'express';

const require = createRequire(import.meta.url);
const { apiNetworkPolicy, createUploadAdmission } = require(resolve('work/tasks/p1-implementation/cache/server/services/api/src/deployment/admission.js'));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function wait(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(done => setTimeout(done, 10));
  }
  throw Error('Condition timed out');
}
async function harness(trusted = []) {
  const app = express(), admission = createUploadAdmission(), gate = deferred();
  const observed = { raw: 0, part: 0, completion: 0 };
  if (trusted.length) app.set('trust proxy', trusted);
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));
  app.use('/part', (_req, _res, next) => { observed.raw++; next(); });
  app.put('/part', admission.part, express.raw({ type: 'application/octet-stream', limit: '8mb' }), async (req, res, next) => {
    try {
      const result = await admission.run(res, async () => {
        observed.part++;
        if (req.body.toString() === 'hold') await gate.promise;
        if (req.body.toString() === 'error') throw Error('SYNTHETIC_FAILURE');
        return { ok: true };
      });
      if (!res.destroyed) res.json(result);
    } catch (error) { next(error); }
  });
  app.post('/finish', admission.completion, async (_req, res, next) => {
    try {
      const result = await admission.run(res, async () => { observed.completion++; await gate.promise; return { ok: true }; });
      if (!res.destroyed) res.json(result);
    } catch (error) { next(error); }
  });
  app.use((error, _req, res, _next) => res.status(error.type === 'entity.too.large' ? 413 : 500).json({ code: 'SYNTHETIC_ERROR' }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, observed, release: gate.resolve,
    async close() { gate.resolve(); server.closeAllConnections(); await new Promise(done => server.close(done)); } };
}
const part = (base, body, signal) => fetch(base + '/part', { method: 'PUT',
  headers: { 'Content-Type': 'application/octet-stream' }, body, signal });

test('network defaults to loopback and accepts only explicit proxy IP addresses', () => {
  assert.deepEqual(apiNetworkPolicy({}), { bindAddress: '127.0.0.1', trustedProxyAddresses: [] });
  assert.deepEqual(apiNetworkPolicy({ API_BIND_ADDRESS: '0.0.0.0', API_TRUST_PROXY_ADDRESSES: '127.0.0.1,10.0.0.5,127.0.0.1' }),
    { bindAddress: '0.0.0.0', trustedProxyAddresses: ['127.0.0.1', '10.0.0.5'] });
  for (const address of ['*', 'https://example.test', 'localhost'])
    assert.throws(() => apiNetworkPolicy({ API_BIND_ADDRESS: address }), /API_BIND_ADDRESS_INVALID/);
  for (const proxy of ['true', '0.0.0.0/0', '172.17.0.0/16', '0.0.0.0', '127.0.0.1,'])
    assert.throws(() => apiNetworkPolicy({ API_TRUST_PROXY_ADDRESSES: proxy }), /API_TRUST_PROXY_ADDRESSES_INVALID/);
});

test('untrusted forwarded headers are ignored and trusted proxy takes closest untrusted hop', async () => {
  const untrusted = await harness(['10.0.0.5']);
  const trusted = await harness(['127.0.0.1']);
  try {
    const headers = { 'X-Forwarded-For': '203.0.113.8, 198.51.100.7' };
    const local = await (await fetch(untrusted.base + '/ip', { headers })).json();
    assert.match(local.ip, /127\.0\.0\.1$/);
    const proxied = await (await fetch(trusted.base + '/ip', { headers })).json();
    assert.equal(proxied.ip, '198.51.100.7');
  } finally { await untrusted.close(); await trusted.close(); }
});

test('two incomplete upload bodies consume slots before parsing and abort frees a slot', async () => {
  const app = await harness();
  const url = new URL(app.base + '/part');
  const open = () => {
    const req = request(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '100' } });
    req.on('error', () => {}); req.write('x'); return req;
  };
  const first = open(), second = open();
  try {
    await wait(() => app.observed.raw === 2);
    const rejected = await part(app.base, 'ok');
    assert.equal(rejected.status, 503);
    assert.equal((await rejected.json()).code, 'UPLOAD_CAPACITY_BUSY');
    first.destroy();
    let accepted;
    for (let i = 0; i < 100; i++) {
      const response = await part(app.base, 'ok');
      if (response.status === 200) { accepted = response; break; }
      await new Promise(done => setTimeout(done, 10));
    }
    assert.ok(accepted);
  } finally { first.destroy(); second.destroy(); await app.close(); }
});

test('disconnect during storage work retains both upload slots until the work settles', async () => {
  const app = await harness(), first = new AbortController(), second = new AbortController();
  const a = part(app.base, 'hold', first.signal).catch(() => null);
  const b = part(app.base, 'hold', second.signal).catch(() => null);
  try {
    await wait(() => app.observed.part === 2);
    first.abort();
    assert.equal(await a, null);
    const rejected = await part(app.base, 'ok');
    assert.equal(rejected.status, 503);
    app.release();
    assert.equal((await b)?.status, 200);
    await wait(() => app.observed.part === 2);
    assert.equal((await part(app.base, 'ok')).status, 200);
  } finally { first.abort(); second.abort(); app.release(); await app.close(); }
});

test('completion has one independent slot and a disconnected operation keeps it until settled', async () => {
  const app = await harness(), controller = new AbortController();
  const ongoing = fetch(app.base + '/finish', { method: 'POST', signal: controller.signal }).catch(() => null);
  try {
    await wait(() => app.observed.completion === 1);
    controller.abort();
    assert.equal(await ongoing, null);
    assert.equal((await fetch(app.base + '/finish', { method: 'POST' })).status, 503);
    assert.equal((await part(app.base, 'ok')).status, 200);
    app.release();
    let accepted;
    for (let i = 0; i < 100; i++) {
      const response = await fetch(app.base + '/finish', { method: 'POST' });
      if (response.status === 200) { accepted = response; break; }
      await new Promise(done => setTimeout(done, 10));
    }
    assert.ok(accepted);
  } finally { controller.abort(); app.release(); await app.close(); }
});

test('handler error and body parser limit both release their upload slot', async () => {
  const app = await harness();
  try {
    assert.equal((await part(app.base, 'error')).status, 500);
    assert.equal((await part(app.base, Buffer.alloc(8 * 1024 * 1024 + 1))).status, 413);
    assert.equal((await part(app.base, 'ok')).status, 200);
  } finally { await app.close(); }
});
