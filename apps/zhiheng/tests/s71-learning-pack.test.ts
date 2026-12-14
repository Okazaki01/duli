import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { workshopLearningPackService } from '../server/modules/content-workshop/learning-pack';
import { createApp } from '../server/app';
import type { WorkshopDocument, WorkshopView } from '../shared/content-workshop';
import type { WorkshopLearningPackInput } from '../shared/workshop-learning-pack';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const taskRoot = resolve('work/tasks/duli-s71-content-pack-20261115/tmp/tests');

function fixture(dataPath = ':memory:') {
  const store = createStore(dataPath);
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'),
    { state: store.scope('learning.plan_revision'), transaction: store.transaction });
  const p2 = p2Service(store, learning);
  let document: WorkshopDocument = {
    id: randomUUID(), revision: 1, createdAt: '2026-11-15T00:00:00.000Z', updatedAt: '2026-11-15T00:00:00.000Z',
    content: { title: '原创复习方法课程', kind: 'lecture', goal: '把复习任务拆成可以核对的小步骤', targetYear: 2026,
      scopeNote: '原创学习方法，专业内容需要另行核对', sections: [1, 2].map(index => ({ id: randomUUID(),
        title: '复习步骤' + index, body: '先概括目标，再写出自己的思路。', notes: '示例先写出今天要解决的一个问题。',
        answer: '复盘时说明已解决的内容和剩余问题。', explanation: '记录可验证的小目标。', support: 'inference', citations: [] })) },
    sources: [], contentHash: '', sourcesDigest: hash([]),
  };
  document.contentHash = hash(document.content);
  const view = (): WorkshopView => ({ document, issues: [], reviews: [], exports: [], history: [], allReviewed: true });
  const service = workshopLearningPackService(store, { workshop: { view }, learning: p2 });
  const input = (): WorkshopLearningPackInput => ({ revision: document.revision,
    sectionIds: document.content.sections.map(section => section.id), unit: 'accounting', year: 2026,
    version: 'r1', author: '合成作者', regulationAsOf: '2026-11-15', rights: 'original',
    rightsStatement: '本包为本次合成验证独立编写的原创内容。', gaps: ['未包含专业题库和其他章节'], minutesPerLesson: 20 });
  return { store, p2, service, input, view,
    change(patch: Partial<WorkshopDocument>) { document = { ...document, ...patch }; document.contentHash = hash(document.content); },
    confirmation() { const value = input(); const preview = service.preview(document.id, value); return { input: value, fingerprint: preview.fingerprint, acknowledge: true as const }; },
  };
}

test('S7.1 preview is read-only and preserves the actual selected lesson fields', () => {
  const f = fixture();
  try {
    const before = f.p2.snapshot().packs.length;
    const input = f.input(); input.sectionIds = [input.sectionIds[1]];
    const preview = f.service.preview(f.view().document.id, input);
    assert.equal(f.p2.snapshot().packs.length, before);
    assert.equal(preview.pack.lessons.length, 1);
    assert.equal(preview.pack.lessons[0].id, input.sectionIds[0]);
    assert.equal(preview.pack.lessons[0].example, f.view().document.content.sections[1].notes);
    assert.match(preview.pack.lessons[0].referenceAnswer, /记录可验证的小目标/);
    assert.equal(preview.pack.review.status, 'unreviewed');
    assert.equal(preview.pack.syllabus.status, 'unverified');
    assert.ok(preview.notices.some(value => value.includes('学习备份')));
  } finally { f.store.close(); }
});

test('S7.1 incomplete examples or answers cannot become fabricated learning material', () => {
  for (const field of ['notes', 'answer'] as const) {
    const f = fixture();
    try {
      const content = structuredClone(f.view().document.content);
      content.sections[0][field] = '';
      f.change({ content });
      assert.throws(() => f.service.preview(f.view().document.id, f.input()), /LESSON_INCOMPLETE/);
      const input = f.input(); input.sectionIds = [content.sections[1].id];
      assert.equal(f.service.preview(f.view().document.id, input).pack.lessons.length, 1);
    } finally { f.store.close(); }
  }
});

test('S7.1 selection and metadata validation reject unknown sections and invalid declarations', () => {
  const f = fixture();
  try {
    const id = f.view().document.id;
    assert.throws(() => f.service.preview(id, { ...f.input(), sectionIds: [randomUUID()] }), /SECTION_MISSING/);
    assert.throws(() => f.service.preview(id, { ...f.input(), sectionIds: [f.input().sectionIds[0], f.input().sectionIds[0]] }));
    assert.throws(() => f.service.preview(id, { ...f.input(), rightsStatement: '' }));
    assert.throws(() => f.service.preview(id, { ...f.input(), gaps: [] }));
  } finally { f.store.close(); }
});

test('S7.1 import uses the existing library, deduplicates retries and retains the result after document edits', () => {
  const f = fixture();
  try {
    const id = f.view().document.id, request = f.confirmation();
    const result = f.service.importPack(id, request);
    assert.equal(result.reused, false);
    assert.ok(f.p2.snapshot().packs.some(pack => pack.key === result.key));
    assert.equal(f.service.importPack(id, request).reused, true);
    f.change({ revision: 2 });
    assert.equal(f.service.importPack(id, request).key, result.key);
    assert.throws(() => f.service.importPack(id, { ...request, input: { ...request.input, author: '已变化的作者' } }), /PREVIEW_CHANGED/);
  } finally { f.store.close(); }
});

test('S7.1 changed document or package input invalidates an unconfirmed preview', () => {
  const f = fixture();
  try {
    const id = f.view().document.id, request = f.confirmation();
    assert.throws(() => f.service.importPack(id, { ...request, input: { ...request.input, year: 2027 } }), /PREVIEW_CHANGED/);
    f.change({ revision: 2 });
    assert.throws(() => f.service.importPack(id, request), /WORKSHOP_CHANGED/);
    assert.equal(f.p2.snapshot().packs.length, 2);
  } finally { f.store.close(); }
});

test('S7.1 a different package under the same version conflicts and old progress is preserved', () => {
  const f = fixture();
  try {
    const id = f.view().document.id, one = f.confirmation();
    const installed = f.service.importPack(id, one);
    const lessonId = one.input.sectionIds[0];
    f.p2.saveProgress({ packKey: installed.key, lessonId, draft: '原版本草稿', completed: false, acknowledgePractice: true, expectedRevision: 0 });
    assert.throws(() => f.service.preview(id, { ...one.input, author: '不同作者' }), /CONTENT_VERSION_CONFLICT/);
    const nextInput = { ...one.input, version: 'r2', author: '不同作者' };
    const preview = f.service.preview(id, nextInput);
    const next = f.service.importPack(id, { input: nextInput, fingerprint: preview.fingerprint, acknowledge: true });
    assert.notEqual(next.key, installed.key);
    assert.equal(f.p2.snapshot().progress.find(value => value.packKey === installed.key)?.draft, '原版本草稿');
  } finally { f.store.close(); }
});

test('S7.1 standard JSON exports reimport through P2 and include only selected source references', () => {
  const f = fixture();
  try {
    const document = structuredClone(f.view().document);
    const sourceId = randomUUID();
    document.sources = [{ id: sourceId, kind: 'event', title: '原创方法来源', locator: '合成资料第1段', version: 'v1',
      text: '引用这句。PRIVATE_UNSELECTED_SOURCE', start: 0, length: 35, capturedAt: '2026-11-15T00:00:00.000Z',
      contentHash: 'a'.repeat(64), excerptHash: 'b'.repeat(64), status: 'snapshot', notice: '' }];
    document.sourcesDigest = hash(document.sources);
    document.content.sections[0].citations = [{ sourceId, quote: '引用这句。' }];
    f.change(document);
    const id = document.id, request = f.confirmation();
    const exported = f.service.exportPack(id, request);
    const text = JSON.stringify(exported.pack);
    assert.match(text, /引用这句/);
    assert.ok(!text.includes('PRIVATE_UNSELECTED_SOURCE'));
    assert.equal(exported.digest, f.p2.previewImport(JSON.parse(text)).digest);
    assert.match(exported.filename, /学习包-r1\.json$/);
    assert.equal(f.p2.snapshot().packs.length, 2);
  } finally { f.store.close(); }
});

test('S7.1 transaction failure rolls back both the installed content and import receipt', () => {
  const f = fixture();
  try {
    const id = f.view().document.id, request = f.confirmation();
    const realScope = f.store.scope;
    const broken = { ...f.store, scope: ((name: string) => name === 'p71.workshop.content_imports'
      ? { ...realScope(name), put() { throw Error('INJECTED_RECEIPT_FAILURE'); } } : realScope(name)) as typeof f.store.scope };
    const service = workshopLearningPackService(broken, { workshop: { view: f.view }, learning: f.p2 });
    assert.throws(() => service.importPack(id, request), /INJECTED_RECEIPT_FAILURE/);
    assert.equal(f.p2.snapshot().packs.length, 2);
    assert.equal(realScope('p71.workshop.content_imports').all().length, 0);
  } finally { f.store.close(); }
});

test('S7.1 imports and receipts survive reopening the existing SQLite store', () => {
  const directory = resolve(taskRoot, randomUUID()); mkdirSync(directory, { recursive: true });
  const path = resolve(directory, 'study.db'), f = fixture(path);
  const documentId = f.view().document.id, request = f.confirmation();
  const result = f.service.importPack(documentId, request); f.store.close();
  const reopened = fixture(path);
  try {
    assert.ok(reopened.p2.snapshot().packs.some(pack => pack.key === result.key));
    assert.equal(reopened.service.importPack(documentId, request).key, result.key);
    assert.ok(reopened.p2.exportData().packs.some(pack => pack.id === 'workshop-' + documentId));
  } finally { reopened.store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('S7.1 normal HTTP entry points protect access and import a real workshop draft', async () => {
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, desktopToken: 's71-owner' });
  const headers = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318', 'x-desktop-session': 's71-owner' };
  try {
    const preview = (await app.inject({ method: 'POST', url: '/api/content-workshop/previews', headers,
      payload: { title: 'API合成课程', kind: 'lecture', goal: '核对本机内容转为课程', targetYear: 2026, scopeNote: '', sources: [], output: null } })).json();
    let view = (await app.inject({ method: 'POST', url: '/api/content-workshop/documents', headers,
      payload: { previewId: preview.id, payloadHash: preview.payloadHash, operationId: randomUUID(), acknowledge: true, acceptHistorical: false } })).json();
    const id = view.document.id;
    view = (await app.inject({ method: 'PUT', url: '/api/content-workshop/documents/' + id, headers,
      payload: { revision: view.document.revision, ...view.document.content, sections: view.document.content.sections.map((section: any) => ({ ...section,
        body: '这是测试中明确编写的课程正文。', notes: '这是对应的学习示例。', answer: '这是对应的参考复盘。' })) } })).json();
    const input: WorkshopLearningPackInput = { revision: view.document.revision, sectionIds: view.document.content.sections.map((section: any) => section.id), unit: 'accounting',
      year: 2026, version: 'r2', author: '接口测试作者', regulationAsOf: '2026-11-15', rights: 'original', rightsStatement: '该课程为合成测试原创内容。', gaps: ['未覆盖其他章节'], minutesPerLesson: 20 };
    const path = '/api/content-workshop/documents/' + id + '/learning-pack';
    assert.equal((await app.inject({ method: 'POST', url: path + '/preview', headers: { host: headers.host }, payload: input })).statusCode, 401);
    const packagePreview = await app.inject({ method: 'POST', url: path + '/preview', headers, payload: input });
    assert.equal(packagePreview.statusCode, 200, packagePreview.body);
    const confirmation = { input, fingerprint: packagePreview.json().fingerprint, acknowledge: true };
    const imported = await app.inject({ method: 'POST', url: path + '/import', headers, payload: confirmation });
    assert.equal(imported.statusCode, 200, imported.body);
    const state = (await app.inject({ url: '/api/state', headers })).json();
    assert.ok(state.p2.packs.some((pack: any) => pack.key === imported.json().key));
    const file = await app.inject({ method: 'POST', url: path + '/export', headers, payload: confirmation });
    assert.equal(file.statusCode, 200, file.body);
    assert.equal(file.json().pack.formatVersion, 1);
  } finally { await app.close(); }
});
