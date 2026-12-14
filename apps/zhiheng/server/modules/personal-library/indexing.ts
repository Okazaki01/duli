import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PersonalLibraryDocument, PersonalLibraryHit } from '../../../shared/personal-library';
import { createBgeM3, embeddingRevision, profile, type BgeM3 } from '../../../../../packages/knowledge-retrieval/bge-m3.mjs';
import { bm25Score, hybridScore, ranks, terms } from '../../../../../packages/knowledge-retrieval/rank.mjs';
import { documentSections, type TextSection } from './documents';

type Source = { id: string; kind: PersonalLibraryDocument['kind']; storage_name: string };
type IndexState = NonNullable<PersonalLibraryDocument['indexState']>;
type Indexed = { version: string; result: 'text' | 'semantic' | 'no-text' | 'failed' };
type Chunk = { id: number; body: string; vector: Uint8Array | null; version: string };
const textVersion = 'personal-sections-1';
const semanticVersion = textVersion + ':' + embeddingRevision;

export class PersonalIndex {
  private tail = Promise.resolve();
  private readonly scheduled = new Set<string>();
  private readonly failures = new Set<string>();
  private model?: Promise<BgeM3>;
  private closing = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly originals: string,
    private readonly modelDirectory?: string,
    private readonly runtimeDirectory?: string,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS personal_builds (
        document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        version TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS personal_chunks (
        id INTEGER PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, body TEXT NOT NULL, locator TEXT NOT NULL, vector BLOB
      );
      CREATE INDEX IF NOT EXISTS personal_chunks_document ON personal_chunks(document_id, ordinal);
      PRAGMA temp_store=FILE;
      CREATE TEMP TABLE personal_stage (ordinal INTEGER NOT NULL, body TEXT NOT NULL, locator TEXT NOT NULL, vector BLOB);
    `);
  }

  private hasModel(): boolean {
    return !!this.modelDirectory && Object.keys(profile.files).every(name => existsSync(join(this.modelDirectory!, name)));
  }

  private engine(): Promise<BgeM3> {
    if (!this.model) {
      const ort = createRequire(resolve(this.runtimeDirectory ?? process.cwd(), 'package.json'))('onnxruntime-node');
      this.model = createBgeM3(this.modelDirectory!, ort);
    }
    return this.model;
  }

  private built(id: string) {
    return this.db.prepare('SELECT version,result FROM personal_builds WHERE document_id=?').get(id) as Indexed | undefined;
  }

  schedule(source: Source, retry = false): IndexState | undefined {
    const withModel = this.hasModel();
    if (!withModel && (source.kind === 'txt' || source.kind === 'markdown')) return undefined;
    const version = withModel ? semanticVersion : textVersion;
    const existing = this.built(source.id);
    if (!withModel && existing?.result === 'semantic') return 'text';
    if (existing?.version === version && !(retry && existing.result === 'failed')) return existing.result;
    if (retry) this.failures.delete(source.id);
    if (this.failures.has(source.id)) return 'failed';
    if (!this.scheduled.has(source.id) && !this.closing) {
      this.scheduled.add(source.id);
      this.tail = this.tail.then(async () => {
        try {
          if (!this.closing && this.exists(source.id)) await this.index(source, version, withModel);
        } catch {
          this.failures.add(source.id);
        } finally {
          this.scheduled.delete(source.id);
        }
      });
    }
    return 'pending';
  }

  private exists(id: string) {
    return this.db.prepare("SELECT 1 FROM documents WHERE id=? AND state='ready'").get(id);
  }

  private async index(source: Source, version: string, withModel: boolean) {
    const insert = this.db.prepare('INSERT INTO personal_stage VALUES(?,?,?,?)');
    const batch: TextSection[] = [];
    let ordinal = 0;
    try {
      const engine = withModel ? await this.engine() : undefined;
      const flush = async () => {
        const encoded = engine ? (await engine.embed(batch.map(section => section.text))).vectors : [];
        batch.forEach((section, index) => {
          const vector = encoded[index];
          insert.run(ordinal++, section.text, section.locator, vector ? Buffer.from(vector.buffer) : null);
        });
        batch.length = 0;
      };
      for await (const section of documentSections(join(this.originals, source.storage_name), source.kind)) {
        if (this.closing || !this.exists(source.id)) return;
        batch.push(section);
        if (batch.length === 8) await flush();
      }
      if (batch.length) await flush();
      if (!this.closing) this.commit(source.id, version, ordinal ? (withModel ? 'semantic' : 'text') : 'no-text');
    } catch (error) {
      if (!this.closing && this.exists(source.id) && !this.built(source.id)) this.commit(source.id, version, 'failed');
      throw error;
    } finally {
      this.db.exec('DELETE FROM personal_stage');
    }
  }

  private commit(id: string, version: string, result: Indexed['result']) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.exists(id)) {
        this.db.prepare('DELETE FROM personal_chunks WHERE document_id=?').run(id);
        if (result === 'text' || result === 'semantic') {
          this.db.prepare('INSERT INTO personal_chunks(document_id,ordinal,body,locator,vector) SELECT ?,ordinal,body,locator,vector FROM personal_stage').run(id);
          this.db.prepare("UPDATE documents SET status='searchable' WHERE id=?").run(id);
        }
        this.db.prepare(`INSERT INTO personal_builds VALUES(?,?,?)
          ON CONFLICT(document_id) DO UPDATE SET version=excluded.version,result=excluded.result`).run(id, version, result);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async search(library: string, query: string, signal?: AbortSignal) {
    const queryTerms = [...new Set(terms(query))];
    const semantic = this.hasModel() && !!this.db.prepare(`SELECT 1 FROM documents d JOIN personal_builds b ON b.document_id=d.id
      WHERE d.library_id=? AND d.state='ready' AND b.version=? AND b.result='semantic' LIMIT 1`).get(library, semanticVersion);
    const queryVector = semantic ? (await (await this.engine()).embed([query], signal)).vectors[0] : undefined;
    const counts = queryTerms.map(() => 0);
    const lexical = new Map<number, { length: number; appearances: number[] }>();
    const vectorScores = new Map<number, number>();
    let totalLength = 0, totalChunks = 0;
    const rows = this.db.prepare(`SELECT c.id,c.body,c.vector,b.version
      FROM personal_chunks c JOIN documents d ON d.id=c.document_id JOIN personal_builds b ON d.id=b.document_id
      WHERE d.library_id=? AND d.state='ready'`);
    for (const row of rows.iterate(library) as unknown as Iterable<Chunk>) {
      signal?.throwIfAborted();
      const bodyTerms = terms(row.body);
      const frequencies = new Map<string, number>();
      for (const term of bodyTerms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
      const appearances = queryTerms.map((term, index) => {
        const count = frequencies.get(term) ?? 0;
        if (count) counts[index]++;
        return count;
      });
      const length = bodyTerms.length;
      if (appearances.some(Boolean)) lexical.set(row.id, { length, appearances });
      totalLength += length;
      totalChunks++;
      if (queryVector && row.vector && row.version === semanticVersion) {
        const vector = Buffer.from(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength);
        let score = 0;
        for (let dimension = 0; dimension < queryVector.length; dimension++) score += queryVector[dimension] * vector.readFloatLE(dimension * 4);
        if (score >= 0.45) vectorScores.set(row.id, score);
      }
    }
    const lexicalScores = new Map([...lexical].map(([id, candidate]) =>
      [id, bm25Score(candidate.length, candidate.appearances, counts, totalChunks, totalLength / totalChunks)]));
    const wordRanks = ranks(lexicalScores), vectorRanks = ranks(vectorScores);
    const ids = [...new Set([...wordRanks.keys(), ...vectorRanks.keys()])]
      .sort((a, b) => hybridScore(wordRanks.get(b), vectorRanks.get(b)) - hybridScore(wordRanks.get(a), vectorRanks.get(a)))
      .slice(0, 30);
    const lookup = this.db.prepare(`SELECT d.id AS documentId,d.name,c.body AS snippet,c.locator
      FROM personal_chunks c JOIN documents d ON d.id=c.document_id WHERE c.id=?`);
    return { hits: ids.map(id => lookup.get(id) as unknown as PersonalLibraryHit), semantic };
  }

  async close() {
    this.closing = true;
    await this.tail;
    if (this.model) await (await this.model.catch(() => undefined))?.close();
  }
}
