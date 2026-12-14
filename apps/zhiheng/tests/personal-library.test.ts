import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { registerPersonalLibrary } from '../server/modules/personal-library';
import { personalLibraryMaxFileBytes } from '../shared/personal-library';

const base = '/api/knowledge-system/private';

async function fixture() {
  const directory = mkdtempSync(join(process.env.PERSONAL_LIBRARY_TEST_TMP ?? tmpdir(), 'personal-library-'));
  const dataPath = join(directory, 'learning.db');
  async function makeApp() {
    const app = Fastify({ logger: false });
    registerPersonalLibrary(app, { dataPath });
    await app.ready();
    return app;
  }
  return { directory, dataPath, makeApp, dispose: () => rmSync(directory, { recursive: true, force: true }) };
}

test('personal libraries persist locally, deduplicate within each library, search UTF-8, and remove originals', async () => {
  const f = await fixture();
  let app = await f.makeApp();
  const fetchBefore = globalThis.fetch;
  let outboundCalls = 0;
  globalThis.fetch = async () => { outboundCalls++; throw new Error('Unexpected outbound request'); };
  try {
    const call = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, headers?: Record<string, string>) =>
      app.inject({ method, url, payload: payload as never, headers });
    const first = await call('GET', base);
    assert.equal(first.statusCode, 200, first.body);
    const defaultLibrary = first.json().libraries[0];
    assert.equal(defaultLibrary.name, '我的资料');
    assert.equal(defaultLibrary.documentCount, 0);
    const added = await call('POST', `${base}/libraries`, { name: '税法资料' });
    assert.equal(added.statusCode, 200, added.body);
    const other = added.json();
    const docs = (id: string) => `${base}/libraries/${id}/documents`;
    const upload = (id: string, name: string, bytes: Buffer) => call('POST', `${docs(id)}?name=${encodeURIComponent(name)}`, bytes, { 'content-type': 'application/octet-stream' });

    const text = Buffer.from(`首行\n${'x'.repeat(65520)}\n跨块检索 MixedCase 增值税结转\n末行`, 'utf8');
    const result = await upload(defaultLibrary.id, '笔记.md', text);
    assert.equal(result.statusCode, 200, result.body);
    const document = result.json().document;
    assert.equal(result.json().duplicate, false);
    assert.equal(document.kind, 'markdown');
    assert.equal(document.status, 'searchable');
    assert.equal(document.bytes, text.length);
    const duplicate = await upload(defaultLibrary.id, '另一个名字.txt', text);
    assert.equal(duplicate.json().duplicate, true);
    assert.equal(duplicate.json().document.id, document.id);
    const copy = await upload(other.id, '另一库.txt', text);
    assert.equal(copy.statusCode, 200, copy.body);
    assert.equal(copy.json().duplicate, false);
    assert.notEqual(copy.json().document.id, document.id);

    const search = await call('POST', `${base}/libraries/${defaultLibrary.id}/search`, { query: 'mixedcase 增值税' });
    assert.equal(search.statusCode, 200, search.body);
    assert.equal(search.json().hits.length, 1);
    assert.match(search.json().hits[0].snippet, /MixedCase 增值税/);
    assert.equal(search.json().hits[0].locator, '文本第 3 行');
    const acrossChunks = await call('POST', `${base}/libraries/${defaultLibrary.id}/search`, { query: '跨块检索 MixedCase' });
    assert.equal(acrossChunks.json().hits[0].documentId, document.id);
    const exactOriginal = await call('GET', `${docs(defaultLibrary.id)}/${document.id}/file`);
    assert.equal(exactOriginal.statusCode, 200, exactOriginal.body);
    assert.deepEqual(exactOriginal.rawPayload, text);
    assert.equal((await call('GET', `${docs(other.id)}/${document.id}/file`)).statusCode, 404);
    assert.equal((await call('DELETE', `${docs(other.id)}/${document.id}`)).statusCode, 404);

    const pdf = await upload(defaultLibrary.id, '教材.PDF', Buffer.from('%PDF-1.7\n资料原件'));
    const docx = await upload(defaultLibrary.id, '讲义.docx', Buffer.from('PK\x03\x04资料原件'));
    assert.equal(pdf.json().document.status, 'original');
    assert.equal(pdf.json().document.kind, 'pdf');
    assert.equal(docx.json().document.status, 'original');
    assert.equal((await call('POST', `${base}/libraries/${defaultLibrary.id}/search`, { query: '资料原件' })).json().hits.length, 0);
    assert.equal((await upload(defaultLibrary.id, '坏编码.txt', Buffer.from([0x61, 0xc3, 0x28]))).json().error, 'INVALID_UTF8');
    assert.equal((await upload(defaultLibrary.id, '未知.bin', Buffer.from('data'))).statusCode, 415);
    assert.equal((await upload(defaultLibrary.id, '../路径.txt', Buffer.from('data'))).statusCode, 400);
    assert.equal((await call('POST', `${docs(defaultLibrary.id)}?name=remote.txt`, { url: 'https://example.invalid/private.txt' })).statusCode, 415);
    const tooLarge = await call('POST', `${docs(defaultLibrary.id)}?name=large.pdf`, Buffer.alloc(0), {
      'content-type': 'application/octet-stream', 'content-length': String(personalLibraryMaxFileBytes + 1),
    });
    assert.equal(tooLarge.statusCode, 413, tooLarge.body);
    assert.equal((await call('GET', docs(defaultLibrary.id))).json().documents.length, 3);

    const deadPid = 2147483647;
    const storage = join(f.directory, 'personal-library');
    const abandoned = `${deadPid}-${randomUUID()}`;
    const active = `${process.pid}-${randomUUID()}`;
    writeFileSync(join(storage, 'incoming', `${abandoned}.part`), 'interrupted');
    writeFileSync(join(storage, 'originals', abandoned), 'uncommitted');
    writeFileSync(join(storage, 'incoming', `${active}.part`), 'active');
    await app.close();
    app = await f.makeApp();
    const restarted = await call('GET', docs(defaultLibrary.id));
    assert.equal(existsSync(join(storage, 'incoming', `${abandoned}.part`)), false);
    assert.equal(existsSync(join(storage, 'originals', abandoned)), false);
    assert.equal(existsSync(join(storage, 'incoming', `${active}.part`)), true);
    assert.equal(restarted.json().documents.length, 3);
    assert.equal((await call('POST', `${base}/libraries/${other.id}/search`, { query: '增值税结转' })).json().hits[0].documentId, copy.json().document.id);
    assert.deepEqual((await call('GET', `${docs(defaultLibrary.id)}/${document.id}/file`)).rawPayload, text);
    assert.deepEqual((await call('DELETE', `${docs(defaultLibrary.id)}/${document.id}`)).json(), { deleted: true });
    assert.equal((await call('GET', `${docs(defaultLibrary.id)}/${document.id}/file`)).statusCode, 404);
    assert.equal((await call('GET', docs(other.id))).json().documents.length, 1);
    assert.equal(outboundCalls, 0);
  } finally {
    globalThis.fetch = fetchBefore;
    await app.close();
    f.dispose();
  }
});

test('concurrent duplicate imports produce one complete visible document', async () => {
  const f = await fixture(), app = await f.makeApp();
  try {
    const library = (await app.inject({ url: base })).json().libraries[0];
    const url = `${base}/libraries/${library.id}/documents?name=并发.txt`;
    const results = await Promise.all(Array.from({ length: 4 }, () => app.inject({
      method: 'POST', url, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('并发导入正文'),
    })));
    assert.ok(results.every(result => result.statusCode === 200), results.map(result => result.body).join('\n'));
    assert.equal(results.filter(result => !result.json().duplicate).length, 1);
    assert.equal(new Set(results.map(result => result.json().document.id)).size, 1);
    assert.equal((await app.inject({ url: `${base}/libraries/${library.id}/documents` })).json().documents.length, 1);
    assert.deepEqual(readdirSync(join(f.directory, 'personal-library', 'incoming')), []);
  } finally { await app.close(); f.dispose(); }
});

test('interrupted HTTP upload is not registered and its temporary file is removed', async () => {
  const f = await fixture(), app = await f.makeApp();
  try {
    const library = (await app.inject({ url: base })).json().libraries[0];
    const address = new URL(await app.listen({ host: '127.0.0.1', port: 0 }));
    const request = http.request({ hostname: address.hostname, port: address.port, method: 'POST',
      path: `${base}/libraries/${library.id}/documents?name=interrupted.pdf`,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '1000000' } });
    request.on('error', () => {});
    request.write(Buffer.alloc(65536, 7));
    const incoming = join(f.directory, 'personal-library', 'incoming');
    for (let attempt = 0; attempt < 100 && readdirSync(incoming).length === 0; attempt++) await delay(10);
    assert.equal(readdirSync(incoming).length, 1, 'upload began writing to a local temporary file');
    request.destroy();
    for (let attempt = 0; attempt < 100 && readdirSync(incoming).length !== 0; attempt++) await delay(10);
    assert.deepEqual(readdirSync(incoming), []);
    assert.deepEqual((await app.inject({ url: `${base}/libraries/${library.id}/documents` })).json().documents, []);
  } finally { await app.close(); f.dispose(); }
});

test('400 MiB PDF transfers over real localhost HTTP with bounded memory and exact original', {
  skip: process.env.DULI_PERSONAL_LARGE_CHECK !== '1', timeout: 240_000,
}, async () => {
  const f = await fixture(), app = await f.makeApp();
  try {
    const library = (await app.inject({ url: base })).json().libraries[0];
    const address = new URL(await app.listen({ host: '127.0.0.1', port: 0 }));
    const size = 400 * 1024 * 1024, block = Buffer.alloc(64 * 1024, 0x51);
    const request = http.request({ hostname: address.hostname, port: address.port, method: 'POST',
      path: `${base}/libraries/${library.id}/documents?name=400MiB.pdf`,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(size) } });
    const responsePromise = new Promise<http.IncomingMessage>((resolve, reject) => {
      request.once('response', resolve); request.once('error', reject);
    });
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const expected = createHash('sha256');
    for (let sent = 0; sent < size; sent += block.length) {
      expected.update(block);
      if (!request.write(block)) await once(request, 'drain');
      peak = Math.max(peak, process.memoryUsage().rss);
    }
    request.end();
    const response = await responsePromise;
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(response.statusCode, 200, JSON.stringify(body));
    assert.equal(body.document.bytes, size);
    assert.equal(body.document.status, 'original');
    const downloaded = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const get = http.get({ hostname: address.hostname, port: address.port,
        path: `${base}/libraries/${library.id}/documents/${body.document.id}/file` }, resolve);
      get.once('error', reject);
    });
    assert.equal(downloaded.statusCode, 200);
    const actual = createHash('sha256');
    let received = 0;
    for await (const chunk of downloaded) { actual.update(chunk as Buffer); received += (chunk as Buffer).length; peak = Math.max(peak, process.memoryUsage().rss); }
    assert.equal(received, size);
    assert.equal(actual.digest('hex'), expected.digest('hex'));
    assert.ok(peak - baseline < 160 * 1024 * 1024, `RSS grew by ${Math.round((peak - baseline) / 1024 / 1024)} MiB`);
    console.log(`400 MiB local transfer, peak RSS delta ${Math.round((peak - baseline) / 1024 / 1024)} MiB`);
  } finally { await app.close(); f.dispose(); }
});
