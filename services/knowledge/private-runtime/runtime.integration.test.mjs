import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { launchPrivateRuntime } from './launch.mjs';

const embeddingId = 'd0110001-0000-4000-8000-000000000001';
const chatId = 'd0110001-0000-4000-8000-000000000002';

async function fakeBridge(key) {
  const calls = [];
  const server = createServer(async (req, res) => {
    calls.push({ path: req.url, authorized: req.headers.authorization === 'Bearer ' + key });
    if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(401).end(); return; }
    let text = '';
    for await (const part of req) text += part;
    const body = JSON.parse(text);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/embeddings') {
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      res.end(JSON.stringify({ object: 'list', model: body.model,
        data: inputs.map((_, index) => ({ object: 'embedding', index, embedding: Array(1024).fill(0.01) })),
        usage: { prompt_tokens: 1, total_tokens: 1 } }));
    } else if (req.url === '/v1/chat/completions') {
      res.end(JSON.stringify({ id: 'fixture', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: '合成测试回答' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    } else res.writeHead(404).end();
  });
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, calls,
    close: () => new Promise(resolveClose => server.close(resolveClose)) };
}

async function request(runtime, path, { method = 'GET', body, authenticated = true } = {}) {
  const response = await fetch(runtime.origin + path, {
    method, headers: { ...(authenticated ? { authorization: 'Bearer ' + runtime.accessToken } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json() };
}

test('private Lite launches with account-scoped roles, disabled registration and a loopback-only model bridge',
  { timeout: 300_000, skip: process.platform !== 'win32' }, async () => {
    const root = resolve('work/tasks/duli-native-kb-20261210/tmp');
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, 'runtime-test-'));
    let runtime, bridge;
    try {
      bridge = await fakeBridge('synthetic-bridge-one');
      const options = { directory, userId: 'synthetic-account', role: 'contributor',
        runtimeDirectory: process.env.DULI_TEST_RUNTIME_DIRECTORY || undefined,
        modelBridge: { baseUrl: bridge.baseUrl, apiKey: 'synthetic-bridge-one',
          embeddingModel: 'duli-bge-m3', chatModel: 'duli-private-chat' } };
      runtime = await launchPrivateRuntime(options);
      assert.match(runtime.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
      const homepage = await fetch(runtime.origin + '/');
      assert.equal(homepage.status, 200);
      assert.match(await homepage.text(), /<html/i);
      const me = await request(runtime, '/api/v1/auth/me');
      assert.equal(me.status, 200);
      assert.equal(me.body.data.memberships[0].role, 'contributor');
      assert.equal(me.body.data.user.is_system_admin, false);
      assert.equal((await request(runtime, '/api/v1/auth/register', { method: 'POST', body: {}, authenticated: false })).status, 403);
      assert.equal((await request(runtime, '/api/v1/auth/register-by-invite', { method: 'POST', body: {}, authenticated: false })).status, 403);
      assert.equal((await request(runtime, '/api/v1/auth/auto-setup', { method: 'POST', body: {}, authenticated: false })).status, 401);
      const list = await request(runtime, '/api/v1/models');
      assert.equal(list.status, 200);
      assert.ok(list.body.data.some(item => item.id === embeddingId && item.status === 'active'));
      assert.ok(list.body.data.some(item => item.id === chatId && item.status === 'active'));
      assert.equal(JSON.stringify(list.body).includes('synthetic-bridge-one'), false);
      assert.equal((await request(runtime, '/api/v1/models', { method: 'POST', body: {} })).status, 403);
      await runtime.close(); runtime = undefined;
      await bridge.close(); bridge = undefined;

      bridge = await fakeBridge('synthetic-bridge-two');
      runtime = await launchPrivateRuntime({ ...options, role: 'owner', modelBridge: { ...options.modelBridge,
        baseUrl: bridge.baseUrl, apiKey: 'synthetic-bridge-two' } });
      const owner = await request(runtime, '/api/v1/auth/me');
      assert.equal(owner.body.data.memberships[0].role, 'owner');
      assert.equal(owner.body.data.user.is_system_admin, false);
      const check = { source: 'remote', provider: 'openai', modelName: 'duli-bge-m3',
        modelId: embeddingId, baseUrl: bridge.baseUrl, dimension: 1024 };
      const embedded = await request(runtime, '/api/v1/initialization/embedding/test', { method: 'POST', body: check });
      assert.equal(embedded.status, 200);
      assert.equal(embedded.body.data.available, true, JSON.stringify(embedded.body));
      assert.equal(embedded.body.data.dimension, 1024);
      assert.ok(bridge.calls.some(call => call.path === '/v1/embeddings' && call.authorized));
      const blocked = await request(runtime, '/api/v1/initialization/embedding/test', { method: 'POST',
        body: { ...check, baseUrl: 'http://127.0.0.1:65530/v1' } });
      assert.equal(blocked.status, 400);
      const checkedChat = await request(runtime, '/api/v1/initialization/remote/check', { method: 'POST',
        body: { source: 'remote', provider: 'openai', modelName: 'duli-private-chat', modelId: chatId, baseUrl: bridge.baseUrl } });
      assert.equal(checkedChat.status, 200);
      assert.equal(checkedChat.body.data.available, true, JSON.stringify(checkedChat.body));
      assert.ok(bridge.calls.some(call => call.path === '/v1/chat/completions' && call.authorized));
      const refreshed = await runtime.refreshAccessToken();
      assert.equal(refreshed, runtime.accessToken);
      await runtime.close(); runtime = undefined;

      runtime = await launchPrivateRuntime({ ...options, modelBridge: { baseUrl: bridge.baseUrl,
        apiKey: 'synthetic-bridge-two', embeddingModel: 'duli-bge-m3' } });
      const downgraded = await request(runtime, '/api/v1/auth/me');
      assert.equal(downgraded.body.data.memberships[0].role, 'contributor');
      const after = await request(runtime, '/api/v1/models');
      const chat = after.body.data.find(item => item.id === chatId);
      assert.equal(chat.status, 'download_failed');
      assert.notEqual(chat.parameters?.base_url, bridge.baseUrl);
      assert.notEqual((await request(runtime, '/api/v1/models/' + chatId)).status, 200);
      await runtime.close(); runtime = undefined;
      const db = new DatabaseSync(join(directory, 'weknora.db'), { readOnly: true });
      try {
        const rows = db.prepare('SELECT parameters FROM models WHERE id IN (?, ?)').all(embeddingId, chatId);
        assert.equal(rows.length, 2);
        assert.equal(JSON.stringify(rows).includes('synthetic-bridge-two'), false);
        const tokens = db.prepare('SELECT token FROM auth_tokens').all();
        assert.ok(tokens.length > 0);
        assert.ok(tokens.every(row => /^[a-f0-9]{64}$/.test(row.token)), 'local database stores token hashes, not JWTs');
      } finally { db.close(); }
    } finally {
      if (runtime) await runtime.close();
      if (bridge) await bridge.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
