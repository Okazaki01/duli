import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localReadSources, sourceHash } from '../server/modules/local-tools/sources';
import { textbookLibrary } from '../server/modules/cpa-learning/library';
import { syntheticReadSource } from './p4-fixture';
import { randomUUID } from 'node:crypto';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { cpaLearningService } from '../server/modules/cpa-learning';

test('P4 source catalog access is pure and does not trigger the owner snapshot exam settlement', () => {
  const store = createStore(':memory:');
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const p2 = p2Service(store, learning); let now = new Date('2026-11-07T01:00:00Z');
  const core = cpaLearningService(store, { ...learning, setup: () => p2.snapshot().setup }, { now: () => now, backgroundExpiry: false });
  try {
    const exam = core.startExam({ unit: 'paper1', year: 2026, durationMinutes: 1, operationId: randomUUID(), allowReferenceYear: true }).exam;
    now = new Date(now.valueOf() + 61000);
    assert.equal(core.sourceCatalog.books.length, 6);
    assert.equal(store.scope<any>('learning.core.exams').get(exam.id)!.status, 'draft');
    assert.equal(core.snapshot().exams.find(e => e.id === exam.id)!.status, 'submitted');
  } finally { core.close(); store.close(); }
});

test('P4 fresh source snapshots detect same-size/same-mtime PDF changes and do not reuse old page text caches', async () => {
  const task = join(fileURLToPath(new URL('../../../', import.meta.url)), 'work/tasks/duli-p4-readtools-20261107/tmp/sources'); mkdirSync(task, { recursive: true });
  const dir = mkdtempSync(join(task, 'test-')), catalog = structuredClone(syntheticReadSource().port.catalog());
  catalog.books = catalog.books.filter(b => b.id === 'accounting'); const bytes = Buffer.from('original synthetic pdf bytes'); catalog.books[0].sha256 = sourceHash(bytes);
  const pdf = join(dir, 'accounting.pdf'), pageFile = join(dir, 'accounting.pages.json'); writeFileSync(pdf, bytes); utimesSync(pdf, 1700000000, 1700000000);
  const pages = { sha256: sourceHash(bytes), pages: [{ page: 1, text: '原始OCR', quality: 'synthetic' }, { page: 2, text: '第二页', quality: 'synthetic' }] }; writeFileSync(pageFile, JSON.stringify(pages));
  const corpus = 'synthetic corpus binding'; writeFileSync(join(dir, 'knowledge-records.jsonl'), corpus); writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: catalog.version, knowledgeRecords: { sha256: sourceHash(corpus) } }));
  const library = textbookLibrary(catalog, dir, dir);
  const source = localReadSources({ catalog: () => catalog, location: () => ({ root: dir, corpusRoot: dir }), pdfPath: library.path,
    retrieval: () => ({ status: () => ({ available: true, corpusSha256: sourceHash(corpus) }), searchScoped: async () => { throw Error('unused'); } }) });
  const scopes = [{ bookId: 'accounting' as const, fromPage: 1, toPage: 1 }];
  const first = await source.capture(scopes); assert.equal(library.page('accounting', 1).text, '原始OCR');
  pages.pages[0].text = '改变OCR'; writeFileSync(pageFile, JSON.stringify(pages));
  assert.equal(library.page('accounting', 1).text, '原始OCR'); assert.equal((await source.page('accounting', 1)).text, '改变OCR');
  assert.notEqual((await source.capture(scopes)).digest, first.digest);
  const before = statSync(pdf); const altered = Buffer.from(bytes); altered[0] = 88; writeFileSync(pdf, altered); utimesSync(pdf, before.atime, before.mtime);
  assert.equal(statSync(pdf).mtimeMs, before.mtimeMs); assert.equal(library.path('accounting'), pdf);
  await assert.rejects(() => source.capture(scopes), /SOURCE_CHANGED/);
  assert.equal(readFileSync(pdf).length, bytes.length);
});
