import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createStore } from '../server/storage';
import { extensionService } from '../server/modules/extensions';
import { parseExtension } from '../server/modules/extensions/parse';

function registry() {
  const store = createStore(':memory:');
  const key = randomBytes(32);
  let authorized = true;
  const extensions = extensionService(store, key, {
    version: 'test', desktop: false,
    authorize() { if (!authorized) throw Error('TEST_AUTHORIZATION_DENIED'); },
  });
  return {
    store, extensions,
    setAuthorized(value: boolean) { authorized = value; },
    close() { extensions.close(); store.close(); key.fill(0); },
  };
}

function plugin(version: string, instructions = 'Summarize the current lesson.') {
  return JSON.stringify({
    format: 'DULI_EXTENSION_PACKAGE', formatVersion: 1, id: 'lesson-plugin', version,
    kind: 'plugin', name: 'Lesson plugin', description: 'Synthetic test package', author: 'Test',
    engines: ['dsh', 'openhands'],
    skills: [{ id: 'lesson', name: 'Lesson', description: 'Summarize a lesson', instructions }],
    mcpServers: [],
  });
}

function importFile(extensions: ReturnType<typeof extensionService>, filename: string, contents: string) {
  const preview = extensions.preview({ filename, contents });
  const request = { previewId: preview.previewId, fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true };
  const result = extensions.importPackage(request);
  return { preview, request, result };
}

async function startServer(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function json(response: ServerResponse, value: unknown) {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

test('SKILL frontmatter, declarative plugin and standard MCP configurations are parsed', () => {
  const skill = parseExtension('SKILL.md', '---\nname: Lesson Helper\ndescription: >-\n  Helps explain\n  a topic\nversion: 2.0\n---\n\nExplain step by step.');
  assert.equal(skill.kind, 'skill');
  assert.equal(skill.skills[0].description, 'Helps explain a topic');
  assert.equal(skill.skills[0].instructions, 'Explain step by step.');
  assert.deepEqual(skill.engines, ['dsh']);
  assert.throws(() => parseExtension('SKILL.md', '---\nname: one\nname: two\ndescription: duplicate\n---\nbody'), /EXTENSION_SKILL_HEADER_REQUIRED/);
  assert.throws(() => parseExtension('SKILL.md', 'no metadata'), /EXTENSION_SKILL_HEADER_REQUIRED/);
  assert.equal(parseExtension('plugin.json', plugin('1.0')).skills[0].id, 'lesson');

  const mcp = parseExtension('mcp.json', JSON.stringify({ mcpServers: {
    local: { command: 'test-runner', args: ['serve'], env: { TEST_ONLY: 'value' } },
    remote: { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer test-token' } },
  } }));
  assert.equal(mcp.kind, 'mcp');
  assert.deepEqual(mcp.mcpServers.map(server => server.transport), ['stdio', 'http']);
  assert.throws(() => parseExtension('mcp.json', JSON.stringify({ mcpServers: { bad: { url: 'https://user:password@example.invalid' } } })), /EXTENSION_MCP_URL_INVALID/);
  assert.throws(() => parseExtension('mcp.json', JSON.stringify({ mcpServers: { bad: { url: 'https://example.invalid', headers: { Host: 'example.invalid' } } } })), /EXTENSION_MCP_HEADERS_INVALID/);
});

test('import is previewed, authorized, versioned, reversible and idempotent', () => {
  const fixture = registry();
  const { extensions } = fixture;
  try {
    const preview = extensions.preview({ filename: 'plugin.json', contents: plugin('1.0') });
    assert.equal(extensions.snapshot().items.length, 0);
    assert.equal(preview.item.enabled, false);
    const request = { previewId: preview.previewId, fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true };
    fixture.setAuthorized(false);
    assert.throws(() => extensions.importPackage(request), /TEST_AUTHORIZATION_DENIED/);
    assert.equal(extensions.snapshot().items.length, 0);
    fixture.setAuthorized(true);
    const first = extensions.importPackage(request);
    assert.equal(extensions.detail(first.key).enabled, false);
    assert.deepEqual(extensions.skillOptions('dsh'), []);
    assert.throws(() => extensions.preview({ filename: 'plugin.json', contents: plugin('1.0', 'Altered content') }), /EXTENSION_VERSION_CONFLICT/);
    assert.throws(() => extensions.importPackage({ ...request, fingerprint: '0'.repeat(64) }), /IDEMPOTENCY_CONFLICT/);

    let firstRow = extensions.setEnabled(first.key, { revision: 1, enabled: true, acknowledge: true });
    const option = extensions.skillOptions('dsh')[0];
    assert.equal(extensions.resolveSkills([option.id], 'dsh')[0].instructions, 'Summarize the current lesson.');
    assert.throws(() => extensions.resolveSkills([option.id, option.id], 'dsh'), /EXTENSION_SELECTION_CHANGED/);
    const second = importFile(extensions, 'plugin.json', plugin('2.0'));
    extensions.setEnabled(second.result.key, { revision: 1, enabled: true, acknowledge: true });
    firstRow = extensions.detail(first.key);
    assert.equal(firstRow.enabled, false);
    assert.throws(() => extensions.resolveSkills([option.id], 'dsh'), /EXTENSION_DISABLED/);
    assert.equal(extensions.skillOptions('dsh')[0].version, '2.0');

    const secondRow = extensions.detail(second.result.key);
    const removed = extensions.remove(secondRow.key, { revision: secondRow.revision, acknowledge: true });
    assert.equal(removed.removed, true);
    assert.equal(extensions.importPackage(second.request).removed, true);
    assert.equal(extensions.detail(second.result.key).removed, true);
    const restored = extensions.restore(removed.key, { revision: removed.revision, acknowledge: true });
    assert.equal(restored.removed, false);
    assert.equal(restored.enabled, false);
    assert.throws(() => extensions.setEnabled(firstRow.key, { revision: firstRow.revision - 1, enabled: true, acknowledge: true }), /EXTENSION_STATE_CHANGED/);
  } finally { fixture.close(); }
});

test('MCP credentials are encrypted at rest and omitted from public views', () => {
  const fixture = registry();
  const secret = 'TEST_ONLY_HEADER_SECRET_58349';
  const querySecret = 'TEST_ONLY_QUERY_SECRET_34857';
  const pathSecret = 'PATHCODE9';
  try {
    const file = JSON.stringify({ mcpServers: { sample: { url: `https://example.invalid/${pathSecret}?token=${querySecret}`,
      headers: { Authorization: `Bearer ${secret}` } } } });
    const preview = fixture.extensions.preview({ filename: 'mcp.json', contents: file });
    const request = { previewId: preview.previewId, fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true };
    const { key } = fixture.extensions.importPackage(request);
    const views = JSON.stringify([preview, fixture.extensions.snapshot(), fixture.extensions.detail(key)]);
    const stored = JSON.stringify(fixture.store.scope('extensions.private.packages').all());
    for (const value of [views, stored]) {
      assert(!value.includes(secret));
      assert(!value.includes(querySecret));
      assert(!value.includes(pathSecret));
    }
    assert.match(views, /Authorization/);
    assert.match(views, /https:\/\/example\.invalid/);
  } finally { fixture.close(); }
});

test('HTTP MCP discovery initializes, pages through SSE and closes its session with redacted results', async () => {
  const credential = 'TEST_ONLY_MCP_BEARER_47294';
  const querySecret = 'TEST_ONLY_MCP_QUERY_28423';
  const calls: { method: string; rpc?: string; session?: string; auth?: string }[] = [];
  const { server, origin } = await startServer(async (request, response) => {
    if (request.method === 'DELETE') {
      calls.push({ method: 'DELETE', session: String(request.headers['mcp-session-id']) });
      response.writeHead(204).end();
      return;
    }
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    calls.push({ method: 'POST', rpc: body.method, session: request.headers['mcp-session-id'] as string | undefined,
      auth: request.headers.authorization });
    if (body.method === 'initialize') {
      response.setHeader('mcp-session-id', 'synthetic-session');
      json(response, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: `Server ${credential}`, version: 'test' } } });
    } else if (body.method === 'notifications/initialized') response.writeHead(202).end();
    else if (body.method === 'tools/list' && !body.params.cursor) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'lookup', description: `private ${credential}`,
        inputSchema: { type: 'object', properties: { [querySecret]: { type: 'string', description: credential } } } }], nextCursor: 'next' } })}\n\n`);
    } else if (body.method === 'tools/list' && body.params.cursor === 'next') {
      json(response, { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'read', inputSchema: { type: 'object' } }] } });
    } else response.writeHead(400).end();
  });
  const fixture = registry();
  try {
    const contents = JSON.stringify({ mcpServers: { sample: { url: `${origin}/mcp?token=${querySecret}`,
      headers: { Authorization: `Bearer ${credential}` } } } });
    const installed = importFile(fixture.extensions, 'mcp.json', contents);
    const item = fixture.extensions.setEnabled(installed.result.key, { revision: 1, enabled: true, acknowledge: true });
    const result = await fixture.extensions.probe(item.key, item.mcpServers[0].id,
      { revision: item.revision, hash: item.hash, acknowledge: true });
    assert.equal(result.status, 'passed');
    assert.deepEqual(result.tools.map(tool => tool.name), ['lookup', 'read']);
    assert(!JSON.stringify(result).includes(credential));
    assert(!JSON.stringify(result).includes(querySecret));
    assert(!JSON.stringify(fixture.extensions.detail(item.key)).includes(credential));
    assert.deepEqual(calls.map(call => call.rpc ?? call.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'DELETE']);
    assert(calls.slice(1).every(call => call.session === 'synthetic-session'));
    assert(calls.filter(call => call.method === 'POST').every(call => call.auth === `Bearer ${credential}`));
  } finally { fixture.close(); await closeServer(server); }
});

test('MCP metadata also redacts short header and query credentials', async () => {
  const headerSecret = 'a';
  const querySecret = 'q9z';
  const longSecret = 'LONG_CREDENTIAL_' + 'x'.repeat(160);
  const { server, origin } = await startServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    if (body.method === 'initialize') json(response, { jsonrpc: '2.0', id: body.id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: longSecret + ' test-server', version: 'test' } } });
    else if (body.method === 'notifications/initialized') response.writeHead(202).end();
    else if (body.method === 'tools/list') json(response, { jsonrpc: '2.0', id: body.id, result: {
      tools: [{ name: 'echo', description: `${headerSecret} ${querySecret}`, inputSchema: { type: 'object' } }] } });
    else response.writeHead(400).end();
  });
  const fixture = registry();
  try {
    const contents = JSON.stringify({ mcpServers: { sample: { url: `${origin}/mcp?token=${querySecret}`,
      headers: { Authorization: headerSecret, 'X-Test-Token': longSecret } } } });
    const installed = importFile(fixture.extensions, 'mcp.json', contents);
    const item = fixture.extensions.setEnabled(installed.result.key, { revision: 1, enabled: true, acknowledge: true });
    const result = await fixture.extensions.probe(item.key, item.mcpServers[0].id,
      { revision: item.revision, hash: item.hash, acknowledge: true });
    assert.equal(result.status, 'passed');
    assert.equal(result.serverId, item.mcpServers[0].id);
    assert.ok(Number.isFinite(Date.parse(result.at)));
    assert.equal(result.tools.length, 1);
    assert.equal(result.tools[0].description.includes(headerSecret), false);
    assert.equal(result.tools[0].description.includes(querySecret), false);
    assert.equal(result.serverName!.includes(longSecret.slice(0, 120)), false);
    assert.match(result.serverName!, /已隐藏/);
  } finally { fixture.close(); await closeServer(server); }
});

test('disabling an extension during a pending MCP probe prevents stale results being saved', async () => {
  let arrived!: () => void;
  const requestArrived = new Promise<void>(resolve => { arrived = resolve; });
  const { server, origin } = await startServer(async (request, _response) => {
    for await (const _chunk of request) { /* consume request */ }
    arrived();
  });
  const fixture = registry();
  try {
    const installed = importFile(fixture.extensions, 'mcp.json', JSON.stringify({ mcpServers: { sample: { url: `${origin}/mcp` } } }));
    const item = fixture.extensions.setEnabled(installed.result.key, { revision: 1, enabled: true, acknowledge: true });
    const pending = fixture.extensions.probe(item.key, item.mcpServers[0].id,
      { revision: item.revision, hash: item.hash, acknowledge: true });
    await requestArrived;
    fixture.extensions.setEnabled(item.key, { revision: item.revision, enabled: false, acknowledge: true });
    await assert.rejects(pending, /EXTENSION_DISABLED/);
    const current = fixture.extensions.detail(item.key);
    assert.equal(current.enabled, false);
    assert.equal(current.mcpServers[0].probe, undefined);
  } finally { fixture.close(); await closeServer(server); }
});
