import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { createApp } from '../server/app';
import type { accountService } from '../server/modules/account';
import { registerClassroomRoutes } from '../server/modules/classroom';
import { registerKnowledgeWorkspaces } from '../server/modules/knowledge-workspaces';
import { seal } from '../server/modules/model-gateway/security';
import { createStore } from '../server/storage';
import type { ClassroomLesson } from '../shared/classroom';
import type { KnowledgeWorkspaceState } from '../shared/knowledge-workspaces';

const workspaceRoute = '/api/knowledge-system/workspaces';
const first = '330dad1d-be2d-4c9c-a92d-ee4cbda76624';
const second = '641295b7-df42-4643-bc0a-e769ec262498';
const origin = 'https://account.example.test';
const teacherId = 'aa8fb970-c335-47ba-86ae-6ced59a931dd';
const providerId = 'c3d280fd-cb07-4e7e-9494-3b85bf9f01b9';
const scopeOf = (id: string) => createHash('sha256').update(origin + '|' + id).digest('hex');

function directory() {
  const root = resolve('../../work/tasks/duli-knowledge-workspaces-20261124/tmp');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, 'separation-test-'));
}

function oldLesson(ownerScope: string): ClassroomLesson {
  const at = '2026-11-24T08:00:00.000Z';
  return {
    id: randomUUID(), title: '公开资料历史课堂', createdAt: at, updatedAt: at,
    sessionId: randomUUID(), turnId: null, lastSeq: 1, status: 'completed', evidence: [],
    knowledge: { ownerScope, workspaceName: '审计研读', libraryId: 'public', query: '怎么监盘', subject: 'audit',
      sources: [{ id: 'a'.repeat(64), documentId: 'old-document', fragmentId: 'old-fragment', title: '监盘', text: '历史资料原文' }] },
    messages: [{ role: 'user', text: '怎么监盘', sentText: '此前发送的历史资料原文' },
      { role: 'assistant', text: '此前导师回答' }],
  };
}

function persistLesson(store: ReturnType<typeof createStore>, key: Buffer, lesson: ClassroomLesson) {
  store.scope<{ id: string; encrypted: string }>('classroom.lessons')
    .put(lesson.id, { id: lesson.id, encrypted: seal(JSON.stringify(lesson), key, 'DULI_CLASSROOM_V1/' + lesson.id) });
}

test('workspace profiles keep device and account settings isolated and read legacy fields without rewriting', async t => {
  const dir = directory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = randomUUID(), otherId = randomUUID(), scope = scopeOf(first);
  const legacy = { revision: 4, currentId: id, workspaces: [
    { id, name: '审计研读', home: 'published', libraryId: 'public', subject: 'audit', teacherId },
    { id: otherId, name: '个人资料', home: 'personal', libraryId: '', subject: '', teacherId: null },
  ] };
  const oldFile = join(dir, scope + '.json');
  writeFileSync(oldFile, JSON.stringify(legacy));
  let viewer: string | null = first;
  const account = {
    nativeSession: () => viewer ? { userId: viewer } : null,
    syncIdentity: () => ({ userId: viewer, origin }),
  } as unknown as ReturnType<typeof accountService>;
  const app = Fastify();
  registerKnowledgeWorkspaces(app, account, dir);
  const getState = async () => (await app.inject(workspaceRoute)).json<KnowledgeWorkspaceState>();
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload });
  try {
    const start = await getState();
    assert.equal(start.scope, scope);
    assert.equal(start.currentId, id);
    assert.deepEqual(start.workspaces, [
      { id, name: '审计研读', home: 'published', libraryId: 'public' },
      { id: otherId, name: '个人资料', home: 'personal', libraryId: '' },
    ]);
    assert.deepEqual(JSON.parse(readFileSync(oldFile, 'utf8')), legacy, 'reading does not rewrite existing user data');
    const saved = await app.inject({ method: 'PUT', url: workspaceRoute + '/' + id,
      payload: { scope, revision: start.revision, settings: { name: '审计研读', home: 'agent', libraryId: 'public' } } });
    assert.equal(saved.statusCode, 200, saved.body);
    const changed = saved.json<KnowledgeWorkspaceState>();
    assert.equal(changed.workspaces[0].home, 'agent');
    assert.equal(changed.workspaces[0].libraryId, 'public');
    assert.equal(changed.workspaces[1].name, '个人资料');
    assert.equal('subject' in JSON.parse(readFileSync(oldFile, 'utf8')).workspaces[0], false);
    assert.equal('teacherId' in JSON.parse(readFileSync(oldFile, 'utf8')).workspaces[1], false);

    viewer = second;
    const different = await getState();
    assert.notEqual(different.scope, scope);
    assert.equal(different.workspaces.length, 1);
    assert.equal((await post(workspaceRoute + '/' + id + '/activate', { scope, revision: changed.revision })).statusCode, 409);
    assert.equal((await post(workspaceRoute + '/' + id + '/activate', { scope: different.scope, revision: different.revision })).statusCode, 404);
    viewer = null;
    const device = await getState();
    assert.equal(device.scope, 'device');
    const deviceAdded = await post(workspaceRoute, { scope: device.scope, revision: device.revision, name: '本机工作区' });
    assert.equal(deviceAdded.statusCode, 200, deviceAdded.body);
    viewer = first;
    const restored = await getState();
    assert.equal(restored.currentId, id);
    assert.equal(restored.workspaces[0].home, 'agent');
    assert.equal(restored.workspaces[0].libraryId, 'public');
    assert.equal(restored.workspaces.length, 2);
  } finally { await app.close(); }
});

test('knowledge classroom history is owner-scoped, read-only, and cannot create or preview a new handoff', async t => {
  const dir = directory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore(':memory:'), app = Fastify(), key = Buffer.alloc(32, 1);
  let viewer: string | null = first, sends = 0, bindings = 0;
  const account = {
    nativeSession: () => viewer ? { userId: viewer } : null,
    syncIdentity: () => ({ userId: viewer, origin }),
  } as unknown as ReturnType<typeof accountService>;
  const knowledge = registerKnowledgeWorkspaces(app, account, dir);
  const old = oldLesson(scopeOf(first));
  persistLesson(store, key, old);
  const oldRow = store.scope<{id:string;encrypted:string}>('classroom.lessons').get(old.id);
  const evidence = { id: 'b'.repeat(64), bookId: 'accounting', bookTitle: '会计教材', pdfPage: 3, year: 2026, text: '教材依据' };
  const catalog = { year: 2026, books: [{ id: 'accounting', title: '会计教材', subject: 'accounting',
    chapters: [{ id: 'chapter-1', title: '第一章', startPage: 1, endPage: 20, goals: ['理解资产'] }] }] };
  const classroom = registerClassroomRoutes(app, store, key, {
    knowledge, dataDir: dir, catalog: () => catalog,
    teachers: { binding: () => { bindings++; return { id: teacherId, revision: 1, name: '测试导师', instructions: '讲清概念' }; } },
    gateway: {
      binding: () => ({ provider: { id: providerId, type: 'openai-chat', name: '测试模型', model: 'test' }, configHash: 'test' }),
      generate: async () => { sends++; throw Error('unexpected dispatch'); },
    },
    retrieval: () => ({ resolve: async () => [evidence], verify: async () => {}, searchScoped: async () => ({ evidence: [evidence] }) }),
  } as never);
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload });
  const baseRequest = { teacherId, teacherRevision: 1, providerId, question: '继续讲解', evidenceIds: [] };
  try {
    assert.equal((await app.inject('/api/classroom/lessons/' + old.id)).json().knowledge.sources[0].text, '历史资料原文');
    assert.equal((await app.inject('/api/classroom/lessons')).json().length, 1);
    const blocked = await post('/api/classroom/previews', { ...baseRequest, lessonId: old.id });
    assert.equal(blocked.statusCode, 400);
    assert.equal(blocked.json().error, 'CLASSROOM_KNOWLEDGE_READ_ONLY');
    const draft = await post('/api/classroom/previews', { ...baseRequest, knowledgeDraftId: randomUUID() });
    assert.equal(draft.json().error, 'CLASSROOM_KNOWLEDGE_READ_ONLY');
    assert.equal(bindings, 0);
    assert.equal(sends, 0);
    assert.deepEqual(store.scope<{id:string;encrypted:string}>('classroom.lessons').get(old.id), oldRow);
    assert.throws(() => classroom.assertDelegatable(old.id), /CLASSROOM_KNOWLEDGE_READ_ONLY/);
    assert.doesNotThrow(() => classroom.assertDelegatable(randomUUID()));
    assert.equal((await post(workspaceRoute + '/' + randomUUID() + '/classroom', {})).statusCode, 404);

    viewer = second;
    assert.equal((await app.inject('/api/classroom/lessons')).json().length, 0);
    assert.equal((await app.inject('/api/classroom/lessons/' + old.id)).statusCode, 404);
    assert.equal((await post('/api/classroom/previews', { ...baseRequest, lessonId: old.id })).statusCode, 404);
    viewer = null;
    assert.equal((await app.inject('/api/classroom/lessons')).json().length, 0);

    const ordinary = await post('/api/classroom/previews', { ...baseRequest, bookId: 'accounting', chapterId: 'chapter-1', evidenceIds: [evidence.id] });
    assert.equal(ordinary.statusCode, 200, ordinary.body);
    assert.match(ordinary.json().prompt, /教材依据/);
    assert.doesNotMatch(ordinary.json().prompt, /历史资料原文/);
    assert.doesNotThrow(() => classroom.assertDelegatable(ordinary.json().lessonId));
    assert.equal(sends, 0);
  } finally { await app.close(); store.close(); }
});

test('the real harness conversation route rejects new delegation from legacy knowledge courses', async t => {
  const dir = directory(), dbPath = join(dir, 'study.db'), key = Buffer.alloc(32, 3), port = 4318;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lesson = oldLesson(scopeOf(first)), store = createStore(dbPath);
  persistLesson(store, key, lesson);
  const ordinary: ClassroomLesson = { ...lesson, id: randomUUID(), title: '普通课程', knowledge: undefined,
    course: { bookId: 'accounting', bookTitle: '会计教材', chapterId: 'chapter-1', chapterTitle: '第一章',
      subject: 'accounting', year: 2026, startPage: 1, endPage: 20, goals: ['理解资产'], phase: 'awaiting-answer' } };
  persistLesson(store, key, ordinary);
  store.close();
  const app = await createApp({ dataPath: dbPath, vaultKey: key, port, personalKnowledgeDir: join(dir, 'knowledge') });
  const headers = { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port };
  const body = { title: '课堂练习', mode: 'live', engine: 'dsh', projectId: null, operationId: randomUUID() };
  try {
    const denied = await app.inject({ method: 'POST', url: '/api/harness/conversations', headers, payload: { ...body, classroomId: lesson.id } });
    assert.equal(denied.statusCode, 400, denied.body);
    assert.equal(denied.json().error, 'CLASSROOM_KNOWLEDGE_READ_ONLY');
    const allowed = await app.inject({ method: 'POST', url: '/api/harness/conversations', headers, payload: { ...body, classroomId: ordinary.id } });
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(allowed.json().classroomId, ordinary.id);
  } finally { await app.close(); }
});
