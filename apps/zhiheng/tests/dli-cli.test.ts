import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createStore } from '../server/storage';
import { localToolService } from '../server/modules/local-tools';
import type { ReadSourcePort } from '../server/modules/local-tools/sources';
import { createDliService, dliPipeName } from '../server/modules/dli';
import { localReaderId } from '../shared/local-tools';
import type { TextbookCatalog } from '../shared/learning-core';
import type { RetrievalEvidence } from '../shared/ai-contracts';

const exec = promisify(execFile);
const executable = process.env.DULI_TEST_CLI_EXE;
const hash = 'a'.repeat(64);
const catalog = { year: 2026, version: 'fixture-v1', books: [
  { id: 'accounting', title: '合成教材', sha256: hash, pages: 40, chapters: [] },
] } as unknown as TextbookCatalog;

test('CLI uses the desktop grant and rejects requests outside its page scope', { skip: process.platform !== 'win32' || !executable }, async () => {
  let searchCount = 0, readCount = 0;
  const source: ReadSourcePort = {
    catalog: () => catalog,
    available: () => true,
    capture: async () => ({ digest: hash, catalogVersion: catalog.version, corpusSha256: hash,
      books: [{ bookId: 'accounting', pdfSha256: hash, pagesSha256: hash }] }),
    search: async query => {
      searchCount++;
      const evidence: RetrievalEvidence = { id: hash, bookId: 'accounting', bookTitle: '合成教材', subject: 'accounting', year: 2026, pdfPage: 12,
        chapterId: null, chapterTitle: null, sourceSha256: hash, startOffset: 0, endOffset: 6, text: '合成检索结果', textSha256: hash,
        kind: 'text', quality: 'fixture', reviewStatus: 'fixture', chapterPosition: 'PDF 12', score: 1, lexicalScore: 1, vectorScore: null,
        warnings: [], sourceVersion: catalog.version };
      return { query, evidence: [evidence], mode: 'keyword-only', sourceVersion: catalog.version,
        corpusSha256: hash, notice: '合成来源', elapsedMs: 0 };
    },
    page: async (bookId, page) => { readCount++; return { bookId, page, text: '合成页内容', quality: 'fixture', pagesSha256: hash }; },
  };
  const store = createStore(':memory:');
  const readTools = localToolService(store, randomBytes(32), { source, sessionId: 'fixture-session', sessionActive: () => true, targetYear: () => 2026 });
  const dataDir = `C:/dli-fixture-${randomUUID()}`;
  const workspace = resolve(import.meta.dirname, '../../..');
  const dli = createDliService({ readTools, dataDir, executablePath: executable, ragEmbedding: {
    modelDir: resolve(workspace, 'assets/models/bge-small-zh-v1.5'), runtimeDir: resolve(workspace, 'apps/zhiheng/.desktop/embedding-runtime'),
  } });
  const env = { ...process.env };
  const run = async (...args: string[]) => {
    try {
      const result = await exec(executable!, ['--pipe', dliPipeName(dataDir), ...args, '--json'], { env, windowsHide: true, timeout: 45000 });
      return { code: 0, value: JSON.parse(result.stdout) };
    } catch (error) {
      const result = error as { code?: number; stdout?: string };
      return { code: result.code, value: JSON.parse(result.stdout ?? '') };
    }
  };
  try {
    const help = await exec(executable!, ['--help'], { env, windowsHide: true });
    assert.match(help.stdout, /textbook search/);
    await dli.start();
    assert.equal(dli.state().available, true);
    const noGrant = await run('textbook', 'search', '--book', 'accounting', '--year', '2026', '--query', '合成');
    assert.equal(noGrant.code, 1);
    assert.equal(noGrant.value.error, 'DLI_GRANT_REQUIRED');
    const preview = await dli.preview({ agentId: localReaderId, purpose: '合成 CLI 验证', year: 2026,
      scopes: [{ bookId: 'accounting', fromPage: 10, toPage: 15 }], tools: ['knowledge.search', 'knowledge.read'],
      maxCalls: 6, maxOutputChars: 30000, maxCharsPerCall: 5000, ttlMinutes: 15, allowReferenceYear: false });
    const issue = { previewId: preview.id, payloadHash: preview.payloadHash, operationId: randomUUID(), acknowledgeLocal: true as const };
    await dli.activate(issue);
    await dli.activate(issue); // Retrying an uncertain confirmation must not create another grant.
    assert.equal(readTools.snapshot().grants.length, 1);
    const socket = connect('\\\\.\\pipe\\' + dliPipeName(dataDir));
    const socketLines = createInterface({ input: socket });
    await once(socket, 'connect');
    socket.write(JSON.stringify({ command: 'shell', commandLine: 'fixture' }) + '\n');
    const [raw] = await once(socketLines, 'line') as [string];
    assert.equal(JSON.parse(raw).error, 'DLI_REQUEST_INVALID');
    socketLines.close(); socket.destroy();
    const embeddingSocket = connect('\\\\.\\pipe\\' + dliPipeName(dataDir));
    const embeddingLines = createInterface({ input: embeddingSocket });
    await once(embeddingSocket, 'connect');
    embeddingSocket.write(JSON.stringify({ command: 'rag.embed', query: '本机资料来源如何核对' }) + '\n');
    const [embeddingRaw] = await once(embeddingLines, 'line') as [string];
    const embedded = JSON.parse(embeddingRaw);
    assert.equal(embedded.ok, true);
    assert.equal(embedded.data.values.length, 512);
    assert.ok(Math.abs(embedded.data.values.reduce((sum: number, value: number) => sum + value * value, 0) - 1) < 0.001);
    assert.equal(embedded.data.modelSha256, '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc');
    embeddingLines.close(); embeddingSocket.destroy();
    const status = await run('status');
    assert.equal(status.value.data.grant.scopes[0].fromPage, 10);
    assert.equal(JSON.stringify(status.value).includes('duli-read.'), false);
    const found = await run('textbook', 'search', '--book', 'accounting', '--year', '2026', '--query', '合成');
    assert.equal(found.code, 0);
    assert.equal(found.value.data.items[0].pdfPage, 12);
    assert.equal(searchCount, 1);
    const outside = await run('textbook', 'read', '--book', 'accounting', '--year', '2026', '--page', '16');
    assert.equal(outside.code, 1);
    assert.equal(outside.value.error, 'READ_OUT_OF_SCOPE');
    assert.equal(readCount, 0);
    const inside = await run('textbook', 'read', '--book', 'accounting', '--year', '2026', '--page', '12');
    assert.equal(inside.code, 0);
    assert.equal(inside.value.data.items[0].pdfPage, 12);
    assert.equal(readCount, 1);
    dli.stop();
    const revoked = await run('textbook', 'read', '--book', 'accounting', '--year', '2026', '--page', '12');
    assert.equal(revoked.value.error, 'DLI_GRANT_REQUIRED');
    assert.equal(readCount, 1);
  } finally {
    await dli.close(); await readTools.close(); store.close();
  }
});

test('CLI pipe broker exits when its desktop parent exits', { skip: process.platform !== 'win32' || !executable, timeout: 15000 }, async () => {
  const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  await once(parent, 'spawn');
  const name = dliPipeName(`C:/dli-fixture-${randomUUID()}`);
  const broker = spawn(executable!, ['--serve', '--pipe', name, '--parent', String(parent.pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = createInterface({ input: broker.stdout });
  try {
    const [line] = await once(output, 'line') as [string];
    assert.equal(JSON.parse(line).kind, 'ready');
    const exited = once(broker, 'exit');
    parent.kill();
    await exited;
  } finally {
    parent.kill(); broker.kill(); output.close();
  }
});
