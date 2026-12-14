import { randomBytes, randomUUID } from 'node:crypto';
import { createStore } from '../server/storage';
import { localToolService } from '../server/modules/local-tools';
import { sourceHash, type ReadSourcePort, type ReadSourceSnapshot } from '../server/modules/local-tools/sources';
import { localReaderId, type ReadGrantInput, type ReadInvoke } from '../shared/local-tools';
import type { TextbookCatalog } from '../shared/learning-core';
import type { RetrievalEvidence, RetrievalResult } from '../shared/ai-contracts';

export function syntheticReadSource() {
  let revision = 0;
  const accounting = ['授权第一页：资产等于负债加所有者权益。😀'.repeat(80), '第二页范围外，不得泄漏。'], tax = ['另一本税法资料，不得泄漏。', '税法第二页。'];
  const catalog = { version: 'synthetic-p4-v1', year: 2026, books: ['accounting', 'tax'].map(id => ({
    id, subject: id, title: id === 'accounting' ? '合成会计' : '合成税法', pages: 2, filename: id + '.pdf',
    sha256: sourceHash(id), chapters: [{ id: id + '-ch-01', title: '合成章节', startPage: 1, endPage: 2, verification: 'toc-and-page-checked' }],
  })) } as TextbookCatalog;
  const text = (book: string, page: number) => (book === 'accounting' ? accounting : tax)[page - 1];
  const pagesSha = (book: string) => sourceHash(JSON.stringify(book === 'accounting' ? accounting : tax));
  const controls = { searchCalls: 0, readCalls: 0, captureCalls: 0, seenScopes: [] as unknown[], mutate: () => revision++,
    searchHook: undefined as (() => Promise<void>) | undefined, captureHook: undefined as (() => Promise<void>) | undefined,
    outOfScope: false };
  const port: ReadSourcePort = {
    catalog: () => catalog, available: () => true,
    async capture(scopes, signal) {
      controls.captureCalls++; await controls.captureHook?.(); if (signal?.aborted) throw Error('aborted');
      const books = [...new Set(scopes.map(s => s.bookId))].sort().map(bookId => ({ bookId, pdfSha256: sourceHash(bookId), pagesSha256: pagesSha(bookId) }));
      return { digest: sourceHash(JSON.stringify({ revision, books, catalog })), catalogVersion: catalog.version, corpusSha256: sourceHash('corpus'), books } satisfies ReadSourceSnapshot;
    },
    async search(query, scopes, signal) {
      controls.searchCalls++; controls.seenScopes.push(scopes); await controls.searchHook?.(); if (signal?.aborted) throw Error('aborted');
      const page = controls.outOfScope ? 2 : scopes[0].fromPage, book = scopes[0].bookId, t = text(book, page);
      const item = { id: sourceHash(book + page), bookId: book, subject: book, bookTitle: catalog.books.find(b => b.id === book)!.title,
        year: 2026, pdfPage: page, sourceSha256: sourceHash(book), sourceVersion: catalog.version, text: t, textSha256: sourceHash(t),
        startOffset: 0, endOffset: t.length, chapterId: book + '-ch-01', quality: 'synthetic-unreviewed', warnings: ['合成测试资料。'] } as RetrievalEvidence;
      return { query, evidence: [item], mode: 'keyword-only', sourceVersion: catalog.version, corpusSha256: sourceHash('corpus'), elapsedMs: 0, notice: 'synthetic' } as RetrievalResult;
    },
    async page(bookId, page, signal) { controls.readCalls++; if (signal?.aborted) throw Error('aborted'); return { bookId, page, text: text(bookId, page), quality: 'synthetic-unreviewed', pagesSha256: pagesSha(bookId) }; },
  };
  return { port, controls, text };
}

export const grantInput: ReadGrantInput = {
  agentId: localReaderId, purpose: '合成本机工具合同验证', year: 2026,
  scopes: [{ bookId: 'accounting', fromPage: 1, toPage: 1 }], tools: ['knowledge.search', 'knowledge.read'],
  maxCalls: 10, maxOutputChars: 10000, maxCharsPerCall: 3000, ttlMinutes: 15, allowReferenceYear: true,
};
export function readFixture(options: { path?: string; key?: Buffer; timeoutMs?: number } = {}) {
  const store = createStore(options.path ?? ':memory:'), key = options.key ?? randomBytes(32), sessionId = randomUUID(), live = new Set<string>([sessionId]);
  let time = new Date('2026-11-07T01:00:00Z');
  const source = syntheticReadSource();
  const service = localToolService(store, key, { source: source.port, sessionId, sessionActive: id => live.has(id), targetYear: () => 2027, now: () => time, callTimeoutMs: options.timeoutMs });
  return { store, key, service, source, sessionId, live, now: () => time, advance: (ms: number) => time = new Date(time.valueOf() + ms),
    async issue(patch: Partial<ReadGrantInput> = {}) { const p = await service.preview({ ...grantInput, ...patch }); return service.issue({ previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledgeLocal: true }); },
    async close() { await service.close(); live.delete(sessionId); store.close(); },
  };
}
export function searchCall(grant: { id: string; revision: number }, operationId = randomUUID()): ReadInvoke {
  return { grantId: grant.id, revision: grant.revision, agentId: localReaderId, operationId, tool: 'knowledge.search', arguments: { query: '资产权益', year: 2026, bookIds: ['accounting'], limit: 2, strategy: 'lexical' } };
}
