import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRagServer } from '../runtime/server.mjs';

test('MCP serves only the requested source, year, subject and valid date', async () => {
  const server = createRagServer();
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/mcp`;
  const call = async (method, params, id = 1) => {
    const response = await fetch(base, {method: 'POST', headers: {'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'},
      body: JSON.stringify({jsonrpc: '2.0', id, method, params})});
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const init = await call('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '1'}});
    assert.equal(init.result.protocolVersion, '2025-06-18');
    const notice = await fetch(base, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
    assert.equal(notice.status, 202);
    const list = await call('tools/list', {});
    assert.deepEqual(list.result.tools.map(item => item.name), ['duli_rag_search', 'duli_rag_read']);
    const search = async args => (await call('tools/call', {name:'duli_rag_search', arguments: args})).result;
    const result = await search({query:'资料来源核对', subject:'general', year:2026, asOf:'2026-11-23'});
    assert.equal(result.structuredContent.mode, 'keyword-only');
    assert.ok(result.structuredContent.results.length);
    const record = result.structuredContent.results[0];
    assert.equal(record.subject, 'general');
    assert.match(record.locator, /^sources\/duli-learning-guide-v1\.md#/);
    for (const filters of [{subject:'tax'}, {year:2027}, {asOf:'2028-01-01'}]) {
      const empty = await search({query:'资料来源核对', ...filters});
      assert.deepEqual(empty.structuredContent.results, []);
    }
    const denied = await call('tools/call', {name:'duli_rag_read', arguments:{id:record.id, subject:'accounting'}});
    assert.equal(denied.result.isError, true);
    const invalid = await search({query:'资料来源核对', asOf:'2026-02-31'});
    assert.equal(invalid.isError, true);
    const vectors = readFileSync(new URL('../data/vectors.f32', import.meta.url));
    const manifest = JSON.parse(readFileSync(new URL('../data/manifest.json', import.meta.url), 'utf8'));
    const values = Array.from({length:512}, (_, index) => vectors.readFloatLE(index * 4));
    const hybrid = await search({query:'资料来源核对', queryVector:{modelSha256:manifest.modelSha256, tokenizerSha256:manifest.tokenizerSha256, values}});
    assert.equal(hybrid.structuredContent.mode, 'hybrid-bm25-bge-2-to-1');
    const outside = await search({query:'资料来源核对', scope:'private'});
    assert.equal(outside.isError, true);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
