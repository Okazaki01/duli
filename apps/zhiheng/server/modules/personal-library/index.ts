import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PersonalIndex } from './indexing';
import {
  personalLibraryMaxFileBytes,
  type PersonalLibrary,
  type PersonalLibraryDocument,
  type PersonalLibraryHit,
} from '../../../shared/personal-library';

const libraryId = z.string().uuid();
const libraryName = z.string().trim().min(1).max(80).refine(value => !/[\u0000-\u001f\u007f]/.test(value));
const uploadName = z.string().trim().min(1).max(180).refine(value =>
  value !== '.' && value !== '..' && !/[\\/\u0000-\u001f\u007f]/.test(value) &&
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value));
const fileKinds: Record<string, PersonalLibraryDocument['kind']> = {
  '.txt': 'txt', '.md': 'markdown', '.markdown': 'markdown', '.pdf': 'pdf', '.docx': 'docx',
};

type DocumentRow = {
  id: string;
  library_id: string;
  name: string;
  bytes: number;
  kind: PersonalLibraryDocument['kind'];
  status: PersonalLibraryDocument['status'];
  created_at: string;
  storage_name: string;
  state: 'ready' | 'deleting';
};

class PersonalLibraryError extends Error {
  constructor(public code: string, public statusCode: number, message: string) { super(message); }
}

function problem(code: string, status: number, message: string): never {
  throw new PersonalLibraryError(code, status, message);
}

function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) problem('INVALID_INPUT', 400, '输入无效，请检查资料库名称、文件名或搜索内容。');
  return result.data;
}

function documentFromRow(row: DocumentRow): PersonalLibraryDocument {
  return { id: row.id, name: row.name, bytes: Number(row.bytes), kind: row.kind, status: row.status, createdAt: row.created_at };
}

function processIsAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function asciiFold(text: string) {
  return text.replace(/[A-Z]/g, character => character.toLowerCase());
}

function lineBreaks(text: string) {
  let count = 0;
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') count++;
  return count;
}

// Keep only one input chunk and enough overlap for the query and its context.
async function findInText(path: string, query: string, signal?: AbortSignal): Promise<{snippet: string; locator: string} | null> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const needle = asciiFold(query);
  let window = '', firstLine = 1, scanFrom = 0;
  function scan(final: boolean) {
    const safeEnd = final ? window.length : Math.max(0, window.length - needle.length - 80);
    const position = asciiFold(window).indexOf(needle, scanFrom);
    if (position >= 0 && (final || position < safeEnd)) {
      const snippet = window.slice(Math.max(0, position - 60), Math.min(window.length, position + needle.length + 80))
        .replace(/\s+/g, ' ').trim();
      return { snippet, locator: `文本第 ${firstLine + lineBreaks(window.slice(0, position))} 行` };
    }
    scanFrom = safeEnd;
    const remove = Math.max(0, safeEnd - 80);
    if (remove) {
      firstLine += lineBreaks(window.slice(0, remove));
      window = window.slice(remove);
      scanFrom -= remove;
    }
    return null;
  }
  for await (const chunk of createReadStream(path, { highWaterMark: 64 * 1024, signal })) {
    window += decoder.decode(chunk as Buffer, { stream: true });
    const match = scan(false);
    if (match) return match;
  }
  window += decoder.decode();
  return scan(true);
}

class PersonalLibraryStore {
  private readonly root: string;
  private readonly originals: string;
  private readonly incoming: string;
  private readonly temporaryRoot: boolean;
  private readonly db: DatabaseSync;
  private readonly index: PersonalIndex;
  private activeUploads = 0;

  constructor(dataPath: string, directory?: string, modelDirectory?: string, runtimeDirectory?: string) {
    this.temporaryRoot = dataPath === ':memory:';
    this.root = this.temporaryRoot
      ? mkdtempSync(join(tmpdir(), 'duli-personal-library-'))
      : directory ?? join(dirname(resolve(dataPath)), 'personal-library');
    this.originals = join(this.root, 'originals');
    this.incoming = join(this.root, 'incoming');
    mkdirSync(this.originals, { recursive: true, mode: 0o700 });
    mkdirSync(this.incoming, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(this.root, 'library.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS libraries (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_default_library ON libraries(is_default) WHERE is_default=1;
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY, library_id TEXT NOT NULL REFERENCES libraries(id), name TEXT NOT NULL,
        bytes INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
        storage_name TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, state TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_ready_copy ON documents(library_id,sha256) WHERE state='ready';`);
    this.db.prepare('INSERT OR IGNORE INTO libraries(id,name,is_default) VALUES(?,?,1)').run(randomUUID(), '我的资料');
    this.recover();
    this.index = new PersonalIndex(this.db, this.originals, modelDirectory, runtimeDirectory);
  }

  private recover() {
    // Another live app process may currently be importing; only clean files whose owner is gone.
    for (const file of readdirSync(this.incoming)) {
      const match = /^(\d+)-[0-9a-f-]{36}\.part$/.exec(file);
      if (match && !processIsAlive(Number(match[1]))) {
        try { unlinkSync(join(this.incoming, file)); } catch { /* Retry on a later start. */ }
      }
    }
    for (const row of this.db.prepare("SELECT * FROM documents WHERE state='deleting'").all() as unknown as DocumentRow[]) {
      try { this.finishDeletion(row); } catch { /* Keep the hidden record for the next retry. */ }
    }
    const exists = this.db.prepare('SELECT 1 FROM documents WHERE storage_name=?');
    for (const file of readdirSync(this.originals)) {
      const match = /^(\d+)-[0-9a-f-]{36}$/.exec(file);
      if (match && !processIsAlive(Number(match[1])) && !exists.get(file)) {
        try { unlinkSync(join(this.originals, file)); } catch { /* Retry on a later start. */ }
      }
    }
  }

  async close() {
    await this.index.close();
    this.db.close();
    if (this.temporaryRoot) rmSync(this.root, { recursive: true, force: true });
  }

  private requireLibrary(id: string) {
    if (!this.db.prepare('SELECT 1 FROM libraries WHERE id=?').get(id)) {
      problem('LIBRARY_NOT_FOUND', 404, '资料库不存在，请刷新后重试。');
    }
  }

  listLibraries(): PersonalLibrary[] {
    return (this.db.prepare(`SELECT l.id,l.name,COUNT(d.id) AS documentCount FROM libraries l
      LEFT JOIN documents d ON d.library_id=l.id AND d.state='ready'
      GROUP BY l.id ORDER BY l.is_default DESC,l.rowid`).all() as unknown as PersonalLibrary[])
      .map(row => ({ id: row.id, name: row.name, documentCount: Number(row.documentCount) }));
  }

  createLibrary(name: string): PersonalLibrary {
    const library = { id: randomUUID(), name, documentCount: 0 };
    this.db.prepare('INSERT INTO libraries(id,name) VALUES(?,?)').run(library.id, library.name);
    return library;
  }

  documents(library: string): PersonalLibraryDocument[] {
    this.requireLibrary(library);
    return (this.db.prepare("SELECT * FROM documents WHERE library_id=? AND state='ready' ORDER BY rowid DESC")
      .all(library) as unknown as DocumentRow[]).map(row => ({ ...documentFromRow(row), indexState: this.index.schedule(row) }));
  }

  private findDocument(library: string, id: string, includeDeleting = false): DocumentRow {
    this.requireLibrary(library);
    const row = this.db.prepare(`SELECT * FROM documents WHERE library_id=? AND id=? ${includeDeleting ? '' : "AND state='ready'"}`)
      .get(library, id) as unknown as DocumentRow | undefined;
    if (!row) problem('DOCUMENT_NOT_FOUND', 404, '资料不存在，请刷新后重试。');
    return row;
  }

  async import(library: string, name: string, source: Readable, declaredLength?: number) {
    this.requireLibrary(library);
    const kind = fileKinds[extname(name).toLowerCase()];
    if (!kind) problem('UNSUPPORTED_FILE', 415, '请选择 TXT、Markdown、PDF 或 DOCX 文件。');
    if (declaredLength !== undefined && (!Number.isSafeInteger(declaredLength) || declaredLength < 0)) {
      problem('INVALID_INPUT', 400, '文件大小无效。');
    }
    if (declaredLength !== undefined && declaredLength > personalLibraryMaxFileBytes) {
      source.resume();
      problem('FILE_TOO_LARGE', 413, '单个文件不能超过 1 GiB。');
    }
    if (this.activeUploads >= 4) {
      source.resume();
      problem('IMPORT_BUSY', 429, '正在导入的文件较多，请稍后重试。');
    }

    this.activeUploads++;
    const id = randomUUID();
    const storageName = `${process.pid}-${id}`;
    const temporary = join(this.incoming, `${storageName}.part`);
    const destination = join(this.originals, storageName);
    const text = kind === 'txt' || kind === 'markdown';
    const decoder = text ? new TextDecoder('utf-8', { fatal: true }) : undefined;
    const hash = createHash('sha256');
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let bytes = 0, moved = false, committed = false, inTransaction = false;
    try {
      handle = await open(temporary, 'wx', 0o600);
      for await (const value of source.iterator({ destroyOnReturn: false })) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        bytes += chunk.length;
        if (bytes > personalLibraryMaxFileBytes) problem('FILE_TOO_LARGE', 413, '单个文件不能超过 1 GiB。');
        hash.update(chunk);
        if (decoder) {
          try { decoder.decode(chunk, { stream: true }); }
          catch { problem('INVALID_UTF8', 400, 'TXT 和 Markdown 需要保存为 UTF-8 编码。'); }
        }
        let offset = 0;
        while (offset < chunk.length) {
          const result = await handle.write(chunk, offset, chunk.length - offset);
          if (!result.bytesWritten) throw new Error('PERSONAL_LIBRARY_WRITE_FAILED');
          offset += result.bytesWritten;
        }
      }
      if (declaredLength !== undefined && bytes !== declaredLength) problem('INCOMPLETE_UPLOAD', 400, '文件传输不完整，请重新导入。');
      if (decoder) {
        try { decoder.decode(); }
        catch { problem('INVALID_UTF8', 400, 'TXT 和 Markdown 需要保存为 UTF-8 编码。'); }
      }
      await handle.sync();
      await handle.close();
      handle = undefined;

      const digest = hash.digest('hex');
      this.db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      this.requireLibrary(library);
      const existing = this.db.prepare("SELECT * FROM documents WHERE library_id=? AND sha256=? AND state='ready'")
        .get(library, digest) as unknown as DocumentRow | undefined;
      if (existing) {
        this.db.exec('COMMIT');
        inTransaction = false;
        return { document: { ...documentFromRow(existing), indexState: this.index.schedule(existing, true) }, duplicate: true };
      }
      const createdAt = new Date().toISOString();
      renameSync(temporary, destination);
      moved = true;
      this.db.prepare(`INSERT INTO documents(id,library_id,name,bytes,kind,status,created_at,storage_name,sha256,state)
        VALUES(?,?,?,?,?,?,?,?,?,'ready')`)
        .run(id, library, name, bytes, kind, text ? 'searchable' : 'original', createdAt, storageName, digest);
      this.db.exec('COMMIT');
      inTransaction = false;
      committed = true;
      const indexState = this.index.schedule({ id, kind, storage_name: storageName });
      return { document: { id, name, bytes, kind, status: text ? 'searchable' as const : 'original' as const, createdAt, indexState }, duplicate: false };
    } catch (error) {
      source.resume();
      if (inTransaction) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve the original error. */ } }
      throw error;
    } finally {
      await handle?.close().catch(() => {});
      if (!committed) {
        try { unlinkSync(moved ? destination : temporary); } catch { /* A missing file needs no cleanup. */ }
      }
      this.activeUploads--;
    }
  }

  async search(library: string, query: string, signal?: AbortSignal) {
    this.requireLibrary(library);
    const rows = this.db.prepare("SELECT * FROM documents WHERE library_id=? AND state='ready' AND status='searchable' AND kind IN ('txt','markdown') AND NOT EXISTS (SELECT 1 FROM personal_chunks WHERE document_id=documents.id) ORDER BY rowid DESC")
      .all(library) as unknown as DocumentRow[];
    const indexed = await this.index.search(library, query, signal);
    const hits: PersonalLibraryHit[] = [];
    for (const row of rows) {
      signal?.throwIfAborted();
      let match: Awaited<ReturnType<typeof findInText>>;
      try { match = await findInText(join(this.originals, row.storage_name), query, signal); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !this.db.prepare("SELECT 1 FROM documents WHERE id=? AND state='ready'").get(row.id)) continue;
        throw error;
      }
      if (match) hits.push({ documentId: row.id, name: row.name, ...match });
      if (hits.length >= 30) break;
    }
    const matched = new Set(hits.map(hit => hit.documentId));
    return { hits: [...hits, ...indexed.hits.filter(hit => !matched.has(hit.documentId))].slice(0, 30),
      mode: indexed.semantic ? 'hybrid' as const : 'keyword' as const };
  }

  async original(library: string, id: string) {
    const row = this.findDocument(library, id);
    const handle = await open(join(this.originals, row.storage_name), 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== Number(row.bytes)) throw new Error('PERSONAL_LIBRARY_FILE_MISMATCH');
      return { document: documentFromRow(row), stream: handle.createReadStream({ autoClose: true }) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  private finishDeletion(row: DocumentRow) {
    try { unlinkSync(join(this.originals, row.storage_name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.db.prepare("DELETE FROM documents WHERE id=? AND state='deleting'").run(row.id);
  }

  delete(library: string, id: string) {
    const row = this.findDocument(library, id, true);
    this.db.prepare("UPDATE documents SET state='deleting' WHERE id=? AND library_id=? AND state='ready'").run(id, library);
    this.finishDeletion(row);
    return { deleted: true };
  }
}

export function registerPersonalLibrary(app: FastifyInstance, options: {
  dataPath: string; directory?: string; modelDirectory?: string; runtimeDirectory?: string;
}) {
  app.register(async sub => {
    let store: PersonalLibraryStore | undefined;
    const local = () => store ??= new PersonalLibraryStore(options.dataPath, options.directory, options.modelDirectory, options.runtimeDirectory);
    sub.addHook('onClose', async () => { await store?.close(); });
    sub.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
    sub.setErrorHandler((error, _request, reply) => {
      if (error instanceof PersonalLibraryError) {
        if (error.statusCode === 413) reply.header('Connection', 'close');
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      if ((error as {code?: string}).code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        return reply.code(415).send({ error: 'UNSUPPORTED_FILE', message: '请选择本机文件上传。' });
      }
      return reply.code(500).send({ error: 'PERSONAL_LIBRARY_ERROR', message: '本机资料库操作未完成，请检查文件后重试。' });
    });

    const base = '/api/knowledge-system/private';
    sub.get(base, async () => ({ libraries: local().listLibraries() }));
    sub.post(`${base}/libraries`, async req => {
      const input = validated(z.strictObject({ name: libraryName }), req.body);
      return local().createLibrary(input.name);
    });
    sub.get<{Params: {id: string}}>(`${base}/libraries/:id/documents`, async req => ({
      documents: local().documents(validated(libraryId, req.params.id)),
    }));
    sub.post<{Params: {id: string}}>(`${base}/libraries/:id/documents`, {
      bodyLimit: personalLibraryMaxFileBytes,
      onRequest: async (req, reply) => {
        const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
        if (contentType !== 'application/octet-stream') {
          return reply.code(415).send({ error: 'UNSUPPORTED_FILE', message: '请选择本机文件上传。' });
        }
      },
    }, async req => {
      const id = validated(libraryId, req.params.id);
      const { name } = validated(z.strictObject({ name: uploadName }), req.query);
      if (!(req.body instanceof Readable)) problem('UNSUPPORTED_FILE', 415, '请选择本机文件上传。');
      const contentLength = req.headers['content-length'];
      return local().import(id, name, req.body, contentLength === undefined ? undefined : Number(contentLength));
    });
    sub.post<{Params: {id: string}}>(`${base}/libraries/:id/search`, async (req,reply) => {
      const id = validated(libraryId, req.params.id);
      const { query } = validated(z.strictObject({ query: z.string().trim().min(1).max(200) }), req.body);
      const controller = new AbortController();
      const disconnected = () => { if (!reply.raw.writableEnded) controller.abort(); };
      reply.raw.once('close',disconnected);
      try { return await local().search(id, query, controller.signal); }
      finally { reply.raw.off('close',disconnected); }
    });
    sub.get<{Params: {id: string; docId: string}}>(`${base}/libraries/:id/documents/:docId/file`, async (req, reply) => {
      const result = await local().original(validated(libraryId, req.params.id), validated(libraryId, req.params.docId));
      const name=encodeURIComponent(result.document.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
      return reply.type('application/octet-stream').header('Content-Length', result.document.bytes)
        .header('Content-Disposition', `attachment; filename*=UTF-8''${name}`).send(result.stream);
    });
    sub.delete<{Params: {id: string; docId: string}}>(`${base}/libraries/:id/documents/:docId`, async req =>
      local().delete(validated(libraryId, req.params.id), validated(libraryId, req.params.docId)));
  });
}
