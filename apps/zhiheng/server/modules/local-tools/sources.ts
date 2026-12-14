import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TextbookCatalog } from '../../../shared/learning-core';
import type { ReadScope } from '../../../shared/local-tools';
import type { RetrievalQuery, RetrievalResult } from '../../../shared/ai-contracts';

export const sourceHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export type ReadSourceSnapshot = {
  digest: string; catalogVersion: string; corpusSha256: string;
  books: { bookId: string; pdfSha256: string; pagesSha256: string }[];
};
export type ReadPage = { bookId: string; page: number; text: string; quality: string; pagesSha256: string };
export type ReadSourcePort = {
  catalog(): TextbookCatalog;
  available(): boolean;
  capture(scopes: ReadScope[], signal?: AbortSignal): Promise<ReadSourceSnapshot>;
  search(query: RetrievalQuery, scopes: ReadScope[], signal?: AbortSignal): Promise<RetrievalResult>;
  page(bookId: string, page: number, signal?: AbortSignal): Promise<ReadPage>;
};

async function fileHash(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(path, { signal })) hash.update(part);
  return hash.digest('hex');
}

export function localReadSources(options: {
  catalog(): TextbookCatalog;
  location(): { root?: string; corpusRoot?: string };
  pdfPath(bookId: string): string;
  retrieval(): {
    status(): { available: boolean; corpusSha256: string | null };
    searchScoped(query: RetrievalQuery, scopes: ReadScope[], signal?: AbortSignal): Promise<RetrievalResult>;
  };
}): ReadSourcePort {
  const corpus = () => {
    const path = options.location().corpusRoot;
    if (!path) throw Error('READ_SOURCE_UNAVAILABLE');
    return path;
  };
  return {
    catalog: options.catalog,
    available: () => options.retrieval().status().available,
    async capture(scopes, signal) {
      const catalog = options.catalog(), location = options.location();
      const ids = [...new Set(scopes.map(s => s.bookId))].sort();
      const books: ReadSourceSnapshot['books'] = [];
      for (const id of ids) {
        const book = catalog.books.find(b => b.id === id);
        if (!book) throw Error('READ_SCOPE_INVALID');
        const pdfSha256 = await fileHash(options.pdfPath(id), signal);
        if (pdfSha256 !== book.sha256) throw Error('READ_SOURCE_CHANGED');
        books.push({ bookId: id, pdfSha256, pagesSha256: await fileHash(join(corpus(), id + '.pages.json'), signal) });
      }
      const corpusSha256 = await fileHash(join(corpus(), 'knowledge-records.jsonl'), signal);
      const manifestBytes = await readFile(join(corpus(), 'manifest.json'), { signal });
      const manifest = JSON.parse(manifestBytes.toString('utf8'));
      if (manifest.version !== catalog.version || manifest.knowledgeRecords?.sha256 !== corpusSha256 ||
          options.retrieval().status().corpusSha256 !== corpusSha256) throw Error('READ_SOURCE_CHANGED');
      if (JSON.stringify(options.location()) !== JSON.stringify(location)) throw Error('READ_SOURCE_CHANGED');
      return { digest: sourceHash(JSON.stringify({ catalog, location, books, corpusSha256, manifestSha256: sourceHash(manifestBytes) })), catalogVersion: catalog.version, books, corpusSha256 };
    },
    search: (query, scopes, signal) => options.retrieval().searchScoped(query, scopes, signal),
    async page(bookId, page, signal) {
      const book = options.catalog().books.find(b => b.id === bookId);
      if (!book) throw Error('READ_SCOPE_INVALID');
      // Read fresh bytes; the older owner-facing reader cache is not an authority for this tool.
      const bytes = await readFile(join(corpus(), bookId + '.pages.json'), { signal });
      const data = JSON.parse(bytes.toString('utf8'));
      if (data.sha256 !== book.sha256 || !Array.isArray(data.pages) || data.pages.length !== book.pages) throw Error('READ_SOURCE_CHANGED');
      const matches = data.pages.filter((p: { page: number }) => p.page === page);
      if (matches.length !== 1 || typeof matches[0].text !== 'string') throw Error('READ_SOURCE_CHANGED');
      return { bookId, page, text: matches[0].text, quality: typeof matches[0].quality === 'string' ? matches[0].quality : 'ocr-unreviewed', pagesSha256: sourceHash(bytes) };
    },
  };
}
