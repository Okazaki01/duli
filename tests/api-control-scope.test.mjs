// Run npm run build:api first, or point DULI_SCOPE_TEST_BUILD at an isolated server build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import express from 'express';

const require = createRequire(import.meta.url);
const build = resolve(process.env.DULI_SCOPE_TEST_BUILD ?? 'work/tasks/p1-implementation/cache/server');
const admission = require(resolve(build, 'services/api/src/deployment/admission.js'));
const { apiControlScope, createControlScopeAdmission } = admission;
const id = 'c67d6fa4-b640-4b36-9c10-73a56c44a003';

async function testServer(scope) {
  const app = express();
  app.use(createControlScopeAdmission(scope));
  app.use(express.json({ limit: '1kb' }));
  app.use((_req, res) => res.status(200).json({ reached: true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(done => { server.closeAllConnections(); server.close(done); }),
  };
}

test('scope accepts only the named profile and preserves the unset default', () => {
  assert.equal(apiControlScope({}), undefined);
  assert.equal(apiControlScope({ DULI_CONTROL_SCOPE: '' }), undefined);
  assert.equal(apiControlScope({ DULI_CONTROL_SCOPE: 'account-notes' }), 'account-notes');
  for (const invalid of ['account', 'ACCOUNT-NOTES', 'off', 'account-notes,other']) {
    assert.throws(() => apiControlScope({ DULI_CONTROL_SCOPE: invalid }), /DULI_CONTROL_SCOPE_INVALID/);
  }
});

test('HTTP admission permits only the specified methods and routes', async () => {
  const server = await testServer('account-notes');
  try {
    const allowed = [
      ['GET', '/api/v1/health'], ['HEAD', '/api/v1/health'],
      ['POST', '/api/v1/auth/register'], ['POST', '/api/v1/auth/login'],
      ['POST', '/api/v1/auth/logout'], ['GET', '/api/v1/auth/me'],
      ['GET', '/api/v1/auth/sessions'], ['DELETE', `/api/v1/auth/sessions/${id}`],
      ['GET', '/api/v1/notes'], ['HEAD', '/api/v1/notes'], ['POST', '/api/v1/notes'],
      ['GET', '/api/v1/notes-page'], ['GET', `/api/v1/note-operations/${id}`],
      ['POST', '/api/v1/note-writes'], ['GET', `/api/v1/note-writes/${id}`],
      ['GET', `/api/v1/notes/${id}`], ['PUT', `/api/v1/notes/${id}`],
      ['DELETE', `/api/v1/notes/${id}`], ['GET', `/API/V1/NOTES/${id.toUpperCase()}/`],
    ];
    for (const [method, path] of allowed) {
      const response = await fetch(server.base + path, { method });
      assert.equal(response.status, 200, `${method} ${path}`);
    }
    const denied = [
      ['GET', '/api/v1/objects'], ['POST', '/api/v1/objects'],
      ['GET', `/API/v1/OBJECTS/${id}/`], ['GET', '/api/v2/hub/assets'],
      ['GET', '/api/v1/auth/sessions/not-a-uuid'], ['GET', `/api/v1/auth/sessions/${id}`],
      ['PUT', '/api/v1/notes'], ['DELETE', '/api/v1/auth/sessions'],
      ['POST', '/api/v1/notes-page'], ['POST', `/api/v1/note-operations/${id}`], ['DELETE', `/api/v1/note-operations/${id}`],
      ['GET', '/api/v1/note-writes'], ['PUT', '/api/v1/note-writes'], ['DELETE', `/api/v1/note-writes/${id}`], ['POST', `/api/v1/note-writes/${id}`],
      ['GET', '/api/v1/learning-reading'], ['PUT', '/api/v1/learning-reading'], ['DELETE', '/api/v1/learning-reading'], ['GET', `/api/v1/learning-reading/operations/${id}`],
      ['POST', '/api/v1/auth/me'], ['OPTIONS', '/api/v1/notes'],
      ['GET', '/api/v1/notes//'], ['GET', '/api%2fv1/objects'], ['GET', '/'],
    ];
    for (const [method, path] of denied) {
      const response = await fetch(server.base + path, { method });
      assert.equal(response.status, 503, `${method} ${path}`);
      assert.equal((await response.json()).code, 'CONTROL_SCOPE_CLOSED');
    }
  } finally {
    await server.close();
  }
});

test('a denied request is rejected before a slow or oversized body is parsed', async () => {
  const server = await testServer('account-notes');
  try {
    const status = await new Promise((resolveStatus, reject) => {
      const req = request(server.base + '/api/v1/objects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '1000000' },
      }, res => { res.resume(); resolveStatus(res.statusCode); });
      req.setTimeout(3000, () => req.destroy(Error('rejection waited for request body')));
      req.on('error', reject);
      req.write('{');
    });
    assert.equal(status, 503);
  } finally {
    await server.close();
  }
});

test('unset scope passes requests to the original application', async () => {
  const server = await testServer(undefined);
  try {
    assert.equal((await fetch(server.base + '/api/v1/objects')).status, 200);
    assert.equal((await fetch(server.base + '/api/v2/hub/assets')).status, 200);
  } finally {
    await server.close();
  }
});

test('the real Nest entry point applies scope and starts reconciliation only by default', async () => {
  const reconcile = require(resolve(build, 'services/api/src/hub/reconcile.js'));
  const originalStart = reconcile.startAssetReconciliation;
  let starts = 0, stops = 0;
  reconcile.startAssetReconciliation = () => {
    starts++;
    return async () => { stops++; };
  };
  const envNames = [
    'DULI_CONTROL_SCOPE', 'IDENTITY_DATABASE_URL', 'APP_DATABASE_URL', 'WORKER_DATABASE_URL',
    'OBJECT_ENCRYPTION_KEY', 'NODE_ENV', 'PUBLIC_ORIGIN', 'DISABLE_WORKER', 'SCHEDULER_DATABASE_URL',
  ];
  const before = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  const env = {
    IDENTITY_DATABASE_URL: 'postgres://test:test@127.0.0.1:1/isolated',
    APP_DATABASE_URL: 'postgres://test:test@127.0.0.1:1/isolated',
    WORKER_DATABASE_URL: 'postgres://test:test@127.0.0.1:1/isolated',
    OBJECT_ENCRYPTION_KEY: '00'.repeat(32), NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'http://127.0.0.1:4317', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '',
  };
  Object.assign(process.env, env);
  let runtime;
  try {
    const { createApplication } = require(resolve(build, 'services/api/src/main.js'));
    process.env.DULI_CONTROL_SCOPE = 'invalid';
    await assert.rejects(createApplication(), /DULI_CONTROL_SCOPE_INVALID/);
    process.env.DULI_CONTROL_SCOPE = 'account-notes';
    runtime = await createApplication();
    await runtime.app.listen(0, '127.0.0.1');
    const address = runtime.app.getHttpServer().address();
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal(starts, 0);
    for (const path of ['/api/v1/objects', '/API/v1/objects', '/api/v2/hub/assets']) {
      const response = await fetch(base + path);
      assert.equal(response.status, 503, path);
      assert.equal((await response.json()).code, 'CONTROL_SCOPE_CLOSED');
    }
    const rejectedBody = await fetch(base + '/api/v1/objects', {
      method: 'POST',
      headers: { Origin: env.PUBLIC_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'x'.repeat(700_000) }),
    });
    assert.equal(rejectedBody.status, 503);
    assert.equal((await rejectedBody.json()).code, 'CONTROL_SCOPE_CLOSED');
    const invalidLogin = await fetch(base + '/api/v1/auth/login', {
      method: 'POST',
      headers: { Origin: env.PUBLIC_ORIGIN, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(invalidLogin.status, 400);
    assert.equal((await fetch(base + '/api/v1/notes')).status, 401);
    await runtime.close();
    runtime = undefined;
    delete process.env.DULI_CONTROL_SCOPE;
    runtime = await createApplication();
    assert.equal(starts, 1);
    await runtime.app.listen(0, '127.0.0.1');
    const defaultAddress = runtime.app.getHttpServer().address();
    assert.equal((await fetch(`http://127.0.0.1:${defaultAddress.port}/api/v1/objects`)).status, 401);
    await runtime.close();
    runtime = undefined;
    assert.equal(stops, 1);
  } finally {
    if (runtime) await runtime.close();
    reconcile.startAssetReconciliation = originalStart;
    for (const name of envNames) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
});
