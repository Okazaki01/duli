// Run against an independently initialized PostgreSQL cluster:
// node --import tsx tests/server-s5-recovery.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fork } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { createStore } from '../apps/zhiheng/server/storage.ts';
import { learningService } from '../apps/zhiheng/server/modules/learning/index.ts';
import { p2Service } from '../apps/zhiheng/server/modules/p2/index.ts';
import { cpaLearningService } from '../apps/zhiheng/server/modules/cpa-learning/index.ts';
import { accountService } from '../apps/zhiheng/server/modules/account/index.ts';
import { accountExamsService } from '../apps/zhiheng/server/modules/account/account-exams.ts';
import { knowledgeService } from '../apps/zhiheng/server/modules/knowledge/index.ts';
import { coreVersion } from '../apps/zhiheng/shared/learning-core.ts';

const task = resolve('work/tasks/duli-server-s5-complete-20261109');
const build = resolve(process.env.DULI_S5_TEST_BUILD ?? join(task, 'tmp/api-build'));
const fixture = resolve(process.env.DULI_S5_TEST_FIXTURE ?? join(task, 'tmp', 's5-pg-' + randomUUID()));
if (!fixture.startsWith(join(task, 'tmp', 's5-pg-'))) throw Error('invalid isolated S5 fixture path');
const generationFile = join(fixture, 'generation');
const evidence = join(task, 'evidence/server-s5-integration.json');
const require = createRequire(import.meta.url);
const { createApplication } = require(join(build, 'services/api/src/main.js'));
const { accountExamAttemptId } = require(join(build, 'packages/contracts/src/exam-identity.js'));
const results = [];
let runtime, database, admin, origin, generation;
let teardownFailure;

async function check(name, work) {
  try { await work(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name); return true; }
  catch (error) {
    const location = String(error?.stack ?? '').split('\n').find(line => line.includes('server-s5-recovery.mjs:'))?.trim();
    // Do not include request objects, credentials, cookies, CSRF tokens or database URLs in evidence.
    const detail = String(error?.message ?? error).split('\n')[0].slice(0, 300);
    results.push({ name, status: 'FAIL', detail, ...(location ? { location } : {}) });
    console.error('FAIL ' + name + ': ' + detail + (location ? ' ' + location : ''));
    return false;
  }
}
function expectStatus(response, wanted, label) {
  const code = typeof response.data?.code === 'string' && /^[A-Z_]{1,80}$/.test(response.data.code) ? response.data.code : '';
  assert.equal(response.status, wanted, `${label}: HTTP ${response.status}${code ? ' ' + code : ''}`);
  return response.data;
}
function denied(response, label) { assert.ok(response.status >= 400 && response.status < 500, `${label}: HTTP ${response.status}`); }
async function request(path, { method = 'GET', body, user, accountId, omitAccount = false, generation: sentGeneration = generation } = {}) {
  const response = await fetch(origin + '/api/v1' + path, {
    method, headers: { Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf } : {}),
      ...(!omitAccount && (accountId ?? user?.id) ? { 'X-Account-Id': accountId ?? user.id } : {}),
      ...(sentGeneration ? { 'X-Duli-Generation': sentGeneration } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
async function register(label) {
  const credentials = { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  const response = await request('/auth/register', { method: 'POST', body: { ...credentials, displayName: label } });
  const data = expectStatus(response, 201, 'register');
  assert.ok(data.user.id && data.csrfToken && response.cookie);
  return { id: data.user.id, cookie: response.cookie, csrf: data.csrfToken, credentials };
}
async function login(user) {
  const response = await request('/auth/login', { method: 'POST', body: user.credentials });
  const data = expectStatus(response, 200, 'login');
  assert.equal(data.user.id, user.id); assert.ok(data.csrfToken && response.cookie);
  return { ...user, cookie: response.cookie, csrf: data.csrfToken };
}
async function state(user) { return expectStatus(await request('/account-web/state', { user }), 200, 'account web state'); }
async function mutate(user, path, method, body, domain, options = {}) {
  const baseRevision = options.baseRevision ?? (domain ? (await state(user)).accountWeb.versions[domain] : 0);
  const operationId = options.operationId ?? randomUUID();
  const payload = { operationId, path, method, body, baseRevision };
  const response = await request('/account-web/mutations', { method: 'POST', body: payload, user });
  return { response, payload, receipt: response.data };
}
function applied(result, label) { expectStatus(result.response, 200, label); assert.equal(result.receipt.status, 'APPLIED', label + ': receipt'); return result.receipt.result; }
function rejected(result, code, label) { expectStatus(result.response, 200, label); assert.equal(result.receipt.status, 'REJECTED', label + ': receipt'); if (code) assert.equal(result.receipt.code, code); }
async function command(user, body) {
  const response = await request('/account-exams/commands', { method: 'POST', body, user });
  return expectStatus(response, 200, 'exam command');
}
async function exam(user, id) { return expectStatus(await request('/account-exams/' + id, { user }), 200, 'exam current'); }
function publication({ pastMs = 0, minutes = 10, unit = 'accounting' } = {}) {
  const store = createStore(':memory:');
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const p2 = p2Service(store, learning);
  const instant = new Date(Date.now() - pastMs);
  const core = cpaLearningService(store, { ...learning, setup: () => p2.snapshot().setup },
    { now: () => instant, backgroundExpiry: false, textbookRoot: '', corpusRoot: '' });
  try {
    const started = core.startExam({ unit, year: 2026, durationMinutes: minutes, operationId: randomUUID(), allowReferenceYear: true }).exam;
    return core.accountExamPublication(started.id);
  } finally { core.close(); store.close(); }
}
async function restart(nextGeneration, urls = database.env) {
  if (runtime) { await runtime.close(); runtime = undefined; }
  generation = nextGeneration;
  Object.assign(process.env, urls);
  process.env.SCHEDULER_DATABASE_URL = '';
  if (generation) { await writeFile(generationFile, generation); process.env.DULI_SYNC_GENERATION_FILE = generationFile; }
  else delete process.env.DULI_SYNC_GENERATION_FILE;
  runtime = await createApplication();
  await runtime.app.listen(Number(new URL(origin).port), '127.0.0.1');
}
async function withRejectedInsert(table, id, work) {
  assert.ok(['learning.account_exam_operations', 'learning.web_operations'].includes(table));
  await admin.query(`CREATE FUNCTION public.s5_reject_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.operation_id='${id}'::uuid THEN RAISE EXCEPTION 'test receipt fault'; END IF; RETURN NEW; END $$`);
  await admin.query(`CREATE TRIGGER s5_reject_receipt BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION public.s5_reject_receipt()`);
  try { return await work(); }
  finally { await admin.query(`DROP TRIGGER s5_reject_receipt ON ${table}`); await admin.query('DROP FUNCTION public.s5_reject_receipt()'); }
}
async function rowCount(table, owner) {
  assert.ok(['learning.account_profiles', 'learning.account_plans', 'learning.account_reading', 'learning.account_history', 'learning.account_exam_operations', 'learning.web_operations'].includes(table));
  return Number((await admin.query(`SELECT count(*) AS count FROM ${table} WHERE owner_id=$1`, [owner])).rows[0].count);
}

try {
  await mkdir(join(task, 'evidence'), { recursive: true });
  database = await startDatabase({ directory: fixture });
  admin = database.admin;
  const port = await freePort(); origin = 'http://127.0.0.1:' + port;
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1',
    DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 's5-isolated-integration', SCHEDULER_DATABASE_URL: '' });
  const g1 = randomUUID(), g2 = randomUUID(), g3 = randomUUID();
  await restart(g1);
  let a = await register('S5 测试甲'), b = await register('S5 测试乙');
  const aG1 = a;

  await check('health exposes only the configured recovery UUID and web reads do not create rows', async () => {
    const health = expectStatus(await request('/health'), 200, 'health');
    assert.equal(health.syncGeneration, g1);
    assert.equal(/postgres(?:ql)?:\/\/|OBJECT_ENCRYPTION_KEY|BEGIN (?:RSA |EC )?PRIVATE KEY/i.test(JSON.stringify(health)), false);
    const initial = await state(a), other = await state(b);
    assert.deepEqual(initial.accountWeb.versions, { profile: 0, plan: 0, reading: 0, history: 0 });
    assert.deepEqual(other.accountWeb.versions, initial.accountWeb.versions);
    for (const owner of [a.id, b.id]) for (const table of ['learning.account_profiles', 'learning.account_plans', 'learning.account_reading', 'learning.account_history'])
      assert.equal(await rowCount(table, owner), 0, table + ' must not be written by GET');
    assert.ok(initial.learningCore.questions.length > 0);
    for (const question of initial.learningCore.questions) for (const part of question.parts) assert.deepEqual(part.rubric, []);
  });

  async function enrollmentPreview(user) {
    const snapshot = await state(user);
    const input = { profile: { ...snapshot.profile, targetYear: 2026, subjects: ['accounting'] }, revision: snapshot.accountWeb.versions.profile,
      startDate: '2026-11-10', days: 7, setup: { foundation: 'new', occupation: 'unspecified', studiedSubjects: [], passedSubjects: [], yearsToComplete: 3,
        weekdayMinutes: 60, weekendMinutes: 90, unavailableWeekdays: [], annualSubjects: ['accounting'], annualPapers: ['paper1', 'paper2'] } };
    const preview = expectStatus(await request('/account-web/preview', { method: 'POST', user, body: { path: '/learning/enrollment/preview', body: input } }), 200, 'enrollment preview');
    assert.ok(preview.items.length > 0);
    return { snapshot, preview };
  }
  function enrollmentBody(preview, operationId, expectedPlanRevision) {
    return { input: preview.input, fingerprint: preview.fingerprint, operationId, expectedPlanRevision };
  }

  await check('enrollment confirmation atomically saves profile and generated plan and replays its receipt', async () => {
    const user = await register('S5 建档成功'), { snapshot, preview } = await enrollmentPreview(user);
    assert.deepEqual((await state(user)).accountWeb.versions, snapshot.accountWeb.versions);
    const operationId = randomUUID(), result = await mutate(user, '/learning/enrollment/confirm', 'POST', enrollmentBody(preview, operationId, 0), 'profile', { operationId });
    applied(result, 'enrollment confirmation');
    const after = await state(user);
    assert.equal(after.accountWeb.versions.profile, 1); assert.equal(after.accountWeb.versions.plan, 1);
    assert.equal(after.p2.setup.completed, true); assert.equal(after.tasks.length, preview.items.length);
    assert.equal(await rowCount('learning.account_profiles', user.id), 1); assert.equal(await rowCount('learning.account_plans', user.id), 1);
    assert.deepEqual(expectStatus(await request('/account-web/mutations', { method: 'POST', user, body: result.payload }), 200, 'enrollment replay'), result.receipt);
    assert.deepEqual((await state(user)).accountWeb.versions, after.accountWeb.versions);
  });

  await check('enrollment rejects a changed plan without writing the profile', async () => {
    const user = await register('S5 建档冲突'), { preview } = await enrollmentPreview(user);
    applied(await mutate(user, '/tasks', 'POST', { title: '其他设备新增', subject: 'accounting', minutes: 10, dueDate: '2026-11-11' }, 'plan'), 'concurrent plan edit');
    const before = await state(user), operationId = randomUUID();
    const result = await mutate(user, '/learning/enrollment/confirm', 'POST', enrollmentBody(preview, operationId, 0), 'profile', { operationId });
    rejected(result, 'PLAN_CHANGED', 'stale enrollment plan');
    const after = await state(user); assert.deepEqual(after.accountWeb.versions, before.accountWeb.versions); assert.deepEqual(after.tasks, before.tasks);
    assert.equal(after.p2.setup.completed, false); assert.equal(await rowCount('learning.account_profiles', user.id), 0);
  });

  await check('enrollment receipt insertion fault rolls back both domains and both domain receipts', async () => {
    const user = await register('S5 建档回滚'), { snapshot, preview } = await enrollmentPreview(user), operationId = randomUUID();
    await withRejectedInsert('learning.web_operations', operationId, async () => {
      const result = await mutate(user, '/learning/enrollment/confirm', 'POST', enrollmentBody(preview, operationId, 0), 'profile', { operationId });
      assert.equal(result.response.status, 500);
    });
    const after = await state(user); assert.deepEqual(after.accountWeb.versions, snapshot.accountWeb.versions); assert.deepEqual(after.tasks, snapshot.tasks);
    for (const table of ['learning.account_profiles', 'learning.account_plans', 'learning.web_operations']) assert.equal(await rowCount(table, user.id), 0, table);
    for (const table of ['learning.account_profile_operations', 'learning.account_plan_operations'])
      assert.equal(Number((await admin.query(`SELECT count(*) FROM ${table} WHERE owner_id=$1 AND operation_id=$2`, [user.id, operationId])).rows[0].count), 0, table);
  });

  await check('account binding applies to web/exams and explicitly supplied auth headers', async () => {
    for (const path of ['/account-web/state', '/account-web/notes', '/account-exams']) {
      denied(await request(path, { user: a, omitAccount: true }), path + ' missing account');
      denied(await request(path, { user: a, accountId: b.id }), path + ' wrong account');
    }
    const payload = { operationId: randomUUID(), path: '/tasks', method: 'POST', body: { title: 'forbidden', subject: 'accounting', minutes: 15, dueDate: '2027-01-01' }, baseRevision: 0 };
    denied(await request('/account-web/mutations', { method: 'POST', user: a, accountId: b.id, body: payload }), 'web write wrong account');
    denied(await request('/account-exams/commands', { method: 'POST', user: a, accountId: b.id, body: { kind: 'cancel', examId: randomUUID(), operationId: randomUUID(), expectedRevision: 1 } }), 'exam write wrong account');
    for (const path of ['/auth/me', '/auth/sessions']) denied(await request(path, { user: a, accountId: b.id }), path + ' wrong account');
    for (const path of ['/notes', '/learning-profile', '/learning-plan', '/learning-reading', '/learning-history'])
      denied(await request(path, { user: a, accountId: b.id }), path + ' wrong account');
    denied(await request('/auth/logout', { method: 'POST', user: a, accountId: b.id }), 'logout wrong account');
    expectStatus(await request('/auth/me', { user: a }), 200, 'session survives denied logout');
  });

  await check('web plan, path allowlist, note CRUD and immutable operation replay isolate accounts', async () => {
    const add = await mutate(a, '/tasks', 'POST', { title: '仅甲的计划', subject: 'accounting', minutes: 30, dueDate: '2027-01-01' }, 'plan');
    applied(add, 'add plan task');
    assert.ok((await state(a)).tasks.some(item => item.title === '仅甲的计划'));
    assert.equal((await state(b)).tasks.some(item => item.title === '仅甲的计划'), false);
    for (const path of ['/providers', '/models', '/files', '/learning/core/library/connect', '/harness/run'])
      rejected(await mutate(a, path, 'POST', {}, null), 'ACCOUNT_WEB_PATH_UNSUPPORTED', path);
    const op = randomUUID();
    const bad = await request('/account-web/mutations', { method: 'POST', user: a, body: { operationId: op, path: '/notes', method: 'POST', baseRevision: 0, body: { title: 'x', content: 'x', operationId: randomUUID() } } });
    denied(bad, 'different inner operation UUID');
    const create = await mutate(a, '/notes', 'POST', { title: '原始笔记', content: 'isolated-note', subject: 'accounting', operationId: op }, null, { operationId: op });
    const created = applied(create, 'create note'); assert.ok(created.id); assert.equal(created.revision, 1); assert.equal(created.content, 'isolated-note');
    const list = expectStatus(await request('/account-web/notes', { user: a }), 200, 'notes list');
    assert.ok(list.items.some(note => note.id === created.id && note.content === 'isolated-note'));
    assert.equal((expectStatus(await request('/account-web/notes', { user: b }), 200, 'other notes')).items.some(note => note.id === created.id), false);
    const update = await mutate(a, '/notes/' + created.id, 'PUT', { title: '更新笔记', content: 'new content', subject: 'general', revision: 1 }, null, { baseRevision: 1 });
    const updated = applied(update, 'update note'); assert.equal(updated.revision, 2);
    const remove = await mutate(a, '/notes/' + created.id, 'DELETE', { revision: 2 }, null, { baseRevision: 2 });
    applied(remove, 'delete note');
    const replay = await request('/account-web/mutations', { method: 'POST', user: a, body: create.payload });
    assert.deepEqual(expectStatus(replay, 200, 'replay create note'), create.receipt);
    assert.deepEqual(expectStatus(await request('/account-web/operations/' + op, { user: a }), 200, 'note receipt'), create.receipt);
    assert.equal((await request('/account-web/operations/' + op, { user: b })).status, 404);
    assert.equal((expectStatus(await request('/account-web/notes', { user: a }), 200, 'notes after replay')).items.some(note => note.id === created.id), false);
  });

  await check('plan preview and apply use the same real account state', async () => {
    const input = { startDate: '2026-11-10', days: 3, contentYear: 2026, units: ['accounting'], allowReferenceYear: true };
    const preview = expectStatus(await request('/account-web/preview', { method: 'POST', user: a, body: { path: '/learning/core/plan/preview', body: input } }), 200, 'plan preview');
    assert.ok(Array.isArray(preview.items)); assert.equal(typeof preview.fingerprint, 'string');
    const id = randomUUID();
    const apply = await mutate(a, '/learning/core/plan/apply', 'POST', { input, fingerprint: preview.fingerprint, operationId: id }, 'plan', { operationId: id });
    assert.equal(applied(apply, 'apply plan').added, preview.items.length);
    assert.deepEqual(expectStatus(await request('/account-web/mutations', { method: 'POST', user: a, body: apply.payload }), 200, 'plan replay'), apply.receipt);
  });

  await check('practice, draft, review and self-assessment retain independent per-field tokens in both orders', async () => {
    async function attempt(withDraft) {
      let draftRevision;
      if (withDraft) {
        const draft = applied(await mutate(a, '/learning/core/draft', 'PUT', { questionId: 'tax-written-01', version: coreVersion, answers: { p1: '测试草稿' }, expectedRevision: 0 }, 'history'), 'save draft');
        draftRevision = draft.revision;
      }
      const id = randomUUID();
      const body = { questionId: 'tax-written-01', version: coreVersion, answers: { p1: '测试作答' }, operationId: id, allowReferenceYear: true, ...(withDraft ? { expectedDraftRevision: draftRevision } : {}) };
      const result = applied(await mutate(a, '/learning/core/attempts', 'POST', body, 'history', { operationId: id }), 'submit practice');
      assert.ok(result.attempt.id); assert.ok(Array.isArray(result.attempt.grades));
      return (await state(a)).learningCore.attempts.find(item => item.id === result.attempt.id);
    }
    const scores = { 'p1/r1': 1, 'p1/r2': 1, 'p1/r3': 1 };
    for (const reviewFirst of [true, false]) {
      const current = await attempt(reviewFirst), assessmentToken = current.assessmentRevision, reviewToken = current.reviewRevision;
      const assessmentPath = `/learning/core/attempts/${current.id}/assessment`, reviewPath = `/learning/core/attempts/${current.id}/review`;
      const assess = () => mutate(a, assessmentPath, 'PUT', { scores, expectedRevision: assessmentToken }, 'history');
      const review = () => mutate(a, reviewPath, 'PUT', { reason: '测试复习', rating: 'good', expectedRevision: reviewToken }, 'history');
      if (reviewFirst) { applied(await review(), 'review first'); applied(await assess(), 'assessment after review'); }
      else { applied(await assess(), 'assessment first'); applied(await review(), 'review after assessment'); }
      rejected(await assess(), 'CORE_ASSESSMENT_CHANGED', 'old assessment token');
      rejected(await review(), 'CORE_REVIEW_CHANGED', 'old review token');
      const fresh = (await state(a)).learningCore.attempts.find(item => item.id === current.id);
      assert.ok(fresh.selfAssessment); assert.equal(fresh.wrongReason, '测试复习');
    }
  });

  await check('reading tokens are independent across chapters and reject an old token for the same chapter', async () => {
    const snapshot = await state(a), book = snapshot.learningCore.catalog.books.find(item => item.chapters.length >= 2);
    assert.ok(book); const [first, second] = book.chapters;
    const save = (chapter, completed, expectedRevision) => mutate(a, '/learning/core/reading', 'PUT', { bookId: book.id, chapterId: chapter.id, completed, note: '', expectedRevision, allowReferenceYear: true }, 'reading');
    const firstResult = applied(await save(first, true, 0), 'first chapter');
    applied(await save(second, true, 0), 'second chapter');
    applied(await save(first, false, firstResult.revision), 'first chapter after second');
    rejected(await save(first, true, firstResult.revision), 'CORE_READING_CHANGED', 'stale chapter token');
  });

  await check('web receipt insertion failure rolls back the domain write in PostgreSQL', async () => {
    const before = await state(a), id = randomUUID();
    await withRejectedInsert('learning.web_operations', id, async () => {
      const result = await mutate(a, '/tasks', 'POST', { title: '必须回滚', subject: 'accounting', minutes: 20, dueDate: '2027-01-02' }, 'plan', { operationId: id });
      assert.equal(result.response.status, 500);
    });
    const after = await state(a); assert.deepEqual(after.tasks, before.tasks); assert.equal(after.accountWeb.versions.plan, before.accountWeb.versions.plan);
    assert.equal(Number((await admin.query('SELECT count(*) FROM learning.web_operations WHERE owner_id=$1 AND operation_id=$2', [a.id, id])).rows[0].count), 0);
  });

  await check('exam publication, retries, submit races, current state and history closure use real question references', async () => {
    const p = publication(), publish = { kind: 'publish', operationId: randomUUID(), publication: p };
    assert.ok(p.questions.length); assert.deepEqual(Object.keys(p.questions[0]).sort(), ['id', 'sha256', 'version']);
    const published = await command(a, publish); assert.equal(published.status, 'APPLIED'); assert.equal(published.phase, 'draft');
    assert.equal('document' in published, false); assert.equal('state' in published, false);
    assert.deepEqual(await command(a, publish), published);
    const sameRoot = await command(a, { ...publish, operationId: randomUUID() }); assert.equal(sameRoot.status, 'APPLIED'); assert.equal(sameRoot.examId, p.id);
    assert.equal((await request('/account-exams/' + p.id, { user: b })).status, 404);
    assert.equal((await request('/account-exams/operations/' + publish.operationId, { user: b })).status, 404);
    const unknownPart = await command(a, { kind: 'save', examId: p.id, expectedRevision: 1, operationId: randomUUID(), answers: { [p.questions[0].id]: { unknownPart: 1 } } });
    assert.equal(unknownPart.status, 'REJECTED'); assert.equal(unknownPart.code, 'EXAM_SOURCE_INVALID');
    const invalid = structuredClone(publication()); invalid.questions[0].sha256 = 'f'.repeat(64);
    const badSource = await command(a, { kind: 'publish', operationId: randomUUID(), publication: invalid });
    assert.equal(badSource.status, 'REJECTED'); assert.equal(badSource.code, 'EXAM_SOURCE_INVALID');
    const submits = await Promise.all([0, 1].map(() => command(a, { kind: 'submit', examId: p.id, expectedRevision: 1, operationId: randomUUID() })));
    assert.deepEqual(submits.map(item => item.status).sort(), ['APPLIED', 'REJECTED']);
    const current = await exam(a, p.id); assert.equal(current.document.status, 'submitted'); assert.equal(current.revision, 2);
    assert.deepEqual(current.document.attemptIds, p.questions.map(q => accountExamAttemptId(p.id, q.version, q.id)));
    assert.deepEqual(await command(a, publish), published); assert.equal((await exam(a, p.id)).document.status, 'submitted');
    assert.equal((await request('/account-exams/operations/' + publish.operationId, { user: a })).data.phase, 'draft');
    const history = expectStatus(await request('/learning-history', { user: a }), 200, 'history after exam').document;
    const completed = history.exams.find(item => item.id === p.id); assert.ok(completed); assert.deepEqual(completed.attemptIds, current.document.attemptIds);
    assert.ok(history.operations.some(item => item.id === 'exam:' + p.operationId && item.result.examId === p.id));
    for (const id of current.document.attemptIds) assert.ok(history.attempts.some(item => item.id === id));
    const metadata = expectStatus(await request('/account-exams', { user: a }), 200, 'exam list');
    assert.ok(metadata.items.some(item => item.id === p.id));
  });

  await check('submit versus cancel has one terminal winner', async () => {
    const p = publication(); await command(a, { kind: 'publish', operationId: randomUUID(), publication: p });
    const race = await Promise.all(['submit', 'cancel'].map(kind => command(a, { kind, examId: p.id, expectedRevision: 1, operationId: randomUUID() })));
    assert.deepEqual(race.map(item => item.status).sort(), ['APPLIED', 'REJECTED']);
    const current = await exam(a, p.id); assert.ok(['submitted', 'cancelled'].includes(current.document.status));
    assert.equal(current.document.status, race.find(item => item.status === 'APPLIED').phase);
  });

  await check('real local account client reconciles an old draft receipt using the current submitted exam', async () => {
    const store = createStore(':memory:');
    const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
    const p2 = p2Service(store, learning);
    const core = cpaLearningService(store, { ...learning, setup: () => p2.snapshot().setup }, { backgroundExpiry: false, textbookRoot: '', corpusRoot: '' });
    let dropPublishedResponse = true;
    try {
      const account = accountService(store, knowledgeService(store.scope('knowledge.notes')), origin, 'web', { transport: async (input, init) => {
        const response = await fetch(input, init);
        if (dropPublishedResponse && new URL(String(input)).pathname === '/api/v1/account-exams/commands' && init?.method === 'POST') {
          dropPublishedResponse = false; await response.text(); throw Error('synthetic lost response after actual commit');
        }
        return response;
      } });
      await account.login(a.credentials);
      const client = accountExamsService(store, account, core);
      const local = core.startExam({ unit: 'accounting', year: 2026, durationMinutes: 10, operationId: randomUUID(), allowReferenceYear: true }).exam;
      const preview = await client.preview({ action: 'publish', examId: local.id }, a.id);
      await assert.rejects(client.confirm({ id: preview.id, fingerprint: preview.fingerprint, confirmReplaceDraft: true }, a.id));
      assert.equal(dropPublishedResponse, false);
      assert.equal((await exam(a, local.id)).document.status, 'draft');
      const submitted = await command(a, { kind: 'submit', operationId: randomUUID(), examId: local.id, expectedRevision: 1 });
      assert.equal(submitted.status, 'APPLIED'); assert.equal(submitted.phase, 'submitted');
      const settled = await client.reconcile({ operationId: preview.operationId, retry: false }, a.id);
      assert.equal(settled.status, 'SETTLED'); assert.equal(settled.receipt.phase, 'draft');
      const recovered = core.snapshot().exams.find(item => item.id === local.id);
      assert.equal(recovered.status, 'submitted');
      assert.deepEqual(recovered.attemptIds, (await exam(a, local.id)).document.attemptIds);
      assert.equal(core.exportData().attempts.length, recovered.attemptIds.length);
    } finally { core.close(); store.close(); }
  });

  await check('concurrent GET expiry yields one finalization and deterministic history closure', async () => {
    const p = publication({ pastMs: 50000, minutes: 1 });
    const published = await command(a, { kind: 'publish', operationId: randomUUID(), publication: p }); assert.equal(published.phase, 'draft');
    const delay = Math.max(0, Date.parse(p.deadline) - Date.now() + 300);
    assert.ok(delay < 15000); await new Promise(resolve => setTimeout(resolve, delay));
    const [first, second] = await Promise.all([exam(a, p.id), exam(a, p.id)]);
    assert.deepEqual(first, second); assert.equal(first.document.status, 'submitted'); assert.equal(first.revision, 2);
    assert.deepEqual(first.document.attemptIds, p.questions.map(q => accountExamAttemptId(p.id, q.version, q.id)));
    const history = expectStatus(await request('/learning-history', { user: a }), 200, 'history after expiry').document;
    assert.equal(history.exams.filter(item => item.id === p.id).length, 1);
    for (const id of first.document.attemptIds) assert.equal(history.attempts.filter(item => item.id === id).length, 1);
  });

  await check('exam receipt insert fault rolls back terminal state and materialized history together', async () => {
    const p = publication(); await command(a, { kind: 'publish', operationId: randomUUID(), publication: p });
    const before = await exam(a, p.id), historyBefore = expectStatus(await request('/learning-history', { user: a }), 200, 'history before fault'), id = randomUUID();
    await withRejectedInsert('learning.account_exam_operations', id, async () => {
      const response = await request('/account-exams/commands', { method: 'POST', user: a, body: { kind: 'submit', examId: p.id, expectedRevision: 1, operationId: id } });
      assert.equal(response.status, 500);
    });
    assert.deepEqual(await exam(a, p.id), before);
    assert.deepEqual(expectStatus(await request('/learning-history', { user: a }), 200, 'history after fault'), historyBefore);
    assert.equal(Number((await admin.query('SELECT count(*) FROM learning.account_exam_operations WHERE owner_id=$1 AND operation_id=$2', [a.id, id])).rows[0].count), 0);
  });

  await check('web exam preview publishes real references and paginated metadata stays account-bound', async () => {
    const before = await state(b), start = { unit: 'accounting', year: 2026, durationMinutes: 10, operationId: randomUUID(), allowReferenceYear: true };
    const preview = expectStatus(await request('/account-web/preview', { method: 'POST', user: b, body: { path: '/learning/core/exams/preview', body: start } }), 200, 'web exam preview');
    assert.equal(preview.publication.id, preview.exam.id);
    assert.ok(preview.publication.questions.length > 0);
    assert.deepEqual(Object.keys(preview.publication.questions[0]).sort(), ['id', 'sha256', 'version']);
    assert.deepEqual((await state(b)).accountWeb.versions, before.accountWeb.versions);
    const published = await command(b, { kind: 'publish', operationId: randomUUID(), publication: preview.publication });
    assert.equal(published.status, 'APPLIED'); assert.equal((await exam(b, published.examId)).document.status, 'draft');
    for (let offset = 0; offset < 50; offset += 5) {
      const batch = Array.from({ length: 5 }, () => ({ kind: 'publish', operationId: randomUUID(), publication: publication() }));
      const receipts = await Promise.all(batch.map(value => command(b, value)));
      assert.ok(receipts.every(value => value.status === 'APPLIED'));
    }
    const first = expectStatus(await request('/account-exams', { user: b }), 200, 'exam first page');
    assert.equal(first.items.length, 50); assert.equal(typeof first.nextCursor, 'string');
    const second = expectStatus(await request('/account-exams?cursor=' + encodeURIComponent(first.nextCursor), { user: b }), 200, 'exam second page');
    assert.equal(second.items.length, 1); assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 51);
    assert.ok([...first.items, ...second.items].every(item => !('document' in item) && !('questions' in item)));
    assert.equal((await request('/account-exams?cursor=' + encodeURIComponent(first.nextCursor), { user: a })).status, 400);
    assert.equal((await request('/account-exams?cursor=not-valid', { user: b })).status, 400);
  });

  // Create a real PostgreSQL snapshot as a separate database. All API connections
  // and the template's admin connection are closed during CREATE DATABASE TEMPLATE.
  await runtime.close(); runtime = undefined;
  const p = database.admin.connectionParameters;
  const adminConfig = { host: p.host, port: p.port, user: p.user, password: p.password };
  await database.admin.end();
  const system = new pg.Client({ ...adminConfig, database: 'postgres' }); await system.connect();
  const restoredName = 's5_restore_' + randomUUID().replaceAll('-', '');
  await system.query(`CREATE DATABASE ${restoredName} TEMPLATE cpa_platform`);
  await system.end();
  admin = new pg.Client({ ...adminConfig, database: 'cpa_platform' }); await admin.connect();

  await restart(undefined);
  await check('G1 sessions remain invalid when generation configuration is removed', async () => {
    denied(await request('/auth/me', { user: aG1 }), 'G1 session without generation');
    denied(await request('/account-web/state', { user: aG1 }), 'G1 web session without generation');
  });
  await restart(g2);
  await check('G1 session is rejected on G2 despite a G2 header and new login works', async () => {
    denied(await request('/auth/me', { user: aG1 }), 'G1 auth under G2');
    denied(await request('/account-web/state', { user: aG1 }), 'G1 read under G2');
    denied(await request('/account-web/mutations', { method: 'POST', user: aG1, body: { operationId: randomUUID(), path: '/tasks', method: 'POST', baseRevision: 0, body: { title: 'x', subject: 'accounting', minutes: 10, dueDate: '2027-01-01' } } }), 'G1 write under G2');
    a = await login(aG1); expectStatus(await request('/auth/me', { user: a }), 200, 'fresh G2 auth');
    expectStatus(await request('/account-web/state', { user: a }), 200, 'fresh G2 state');
  });
  await check('every learning write family rejects a missing or stale generation before mutation', async () => {
    const before = await state(a);
    const paths = [
      ['/notes', 'POST'], ['/notes/' + randomUUID(), 'PUT'], ['/notes/' + randomUUID(), 'DELETE'],
      ['/note-writes', 'POST'], ['/learning-profile', 'PUT'], ['/learning-profile', 'DELETE'],
      ['/learning-plan', 'PUT'], ['/learning-plan', 'DELETE'], ['/learning-reading', 'PUT'], ['/learning-reading', 'DELETE'],
      ['/learning-history', 'PUT'], ['/learning-history', 'DELETE'], ['/account-exams/commands', 'POST'],
      ['/account-web/mutations', 'POST'], ['/account-web/preview', 'POST'],
    ];
    for (const [path, method] of paths) for (const sent of [null, g1]) {
      const response = await request(path, { method, user: a, generation: sent, body: {} });
      assert.equal(response.status, 409, path + ' ' + method + ' generation fence');
      assert.equal(response.data.code, sent ? 'RECOVERY_GENERATION_CHANGED' : 'CLIENT_UPGRADE_REQUIRED', path + ' ' + method + ' generation code');
    }
    assert.deepEqual((await state(a)).accountWeb.versions, before.accountWeb.versions);
  });
  const aG2 = a;
  await check('post-snapshot mutation exists only on original database', async () => {
    applied(await mutate(a, '/tasks', 'POST', { title: '快照之后', subject: 'accounting', minutes: 10, dueDate: '2027-01-03' }, 'plan'), 'post-snapshot task');
    assert.ok((await state(a)).tasks.some(item => item.title === '快照之后'));
  });
  await runtime.close(); runtime = undefined; await admin.end();
  admin = new pg.Client({ ...adminConfig, database: restoredName }); await admin.connect();
  const restoredUrls = Object.fromEntries(Object.entries(database.env).map(([key, value]) => {
    if (!key.endsWith('_DATABASE_URL')) return [key, value];
    const url = new URL(value); url.pathname = '/' + restoredName; return [key, url.toString()];
  }));
  restoredUrls.SCHEDULER_DATABASE_URL = '';
  await restart(g3, restoredUrls);
  await check('restored PostgreSQL cannot revive G1 sessions or accept a G2 pending write', async () => {
    assert.equal((expectStatus(await request('/health'), 200, 'restored health')).syncGeneration, g3);
    denied(await request('/auth/me', { user: aG1 }), 'restored G1 session');
    denied(await request('/account-web/state', { user: aG1 }), 'restored G1 read');
    denied(await request('/account-web/mutations', { method: 'POST', user: aG1, body: { operationId: randomUUID(), path: '/tasks', method: 'POST', baseRevision: 0, body: { title: 'x', subject: 'accounting', minutes: 10, dueDate: '2027-01-01' } } }), 'restored G1 write');
    denied(await request('/auth/me', { user: aG2 }), 'G2 session not in backup');
    const fresh = await login(aG1), restored = await state(fresh);
    assert.ok(restored.tasks.some(item => item.title === '仅甲的计划'));
    assert.equal(restored.tasks.some(item => item.title === '快照之后'), false);
    const pending = { operationId: randomUUID(), path: '/tasks', method: 'POST', baseRevision: restored.accountWeb.versions.plan, body: { title: '旧代待决', subject: 'accounting', minutes: 10, dueDate: '2027-01-04' } };
    const response = await request('/account-web/mutations', { method: 'POST', user: fresh, generation: g2, body: pending });
    assert.equal(response.status, 409); assert.equal(response.data.code, 'RECOVERY_GENERATION_CHANGED');
    assert.equal((await state(fresh)).tasks.some(item => item.title === '旧代待决'), false);
  });

  await check('configured scheduler survives the frozen maintenance timer for over five seconds', async () => {
    const schedulerUrl = new URL(database.env.SCHEDULER_DATABASE_URL); schedulerUrl.pathname = '/' + restoredName;
    const port = await freePort(), childOrigin = 'http://127.0.0.1:' + port;
    const child = fork(join(build, 'services/api/src/main.js'), [], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, ...restoredUrls, SCHEDULER_DATABASE_URL: schedulerUrl.toString(), PUBLIC_ORIGIN: childOrigin, PORT: String(port), DISABLE_WORKER: '1' } });
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    try {
      let ready = false;
      for (let n = 0; n < 80 && child.exitCode === null; n++) {
        try { if ((await fetch(childOrigin + '/api/v1/health')).status === 200) { ready = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      assert.ok(ready, 'scheduler test API started');
      await new Promise(resolve => setTimeout(resolve, 6500));
      assert.equal(child.exitCode, null, 'scheduler test API remained running');
      assert.equal((await fetch(childOrigin + '/api/v1/health')).status, 200);
    } finally {
      if (child.exitCode === null) child.send('shutdown');
      const ended = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve(null), 8000))]);
      if (!ended) { child.kill(); await exited; }
    }
  });
} catch (error) {
  const location = String(error?.stack ?? '').split('\n').find(line => line.includes('server-s5-recovery.mjs:'))?.trim();
  const detail = String(error?.message ?? error).split('\n')[0].slice(0, 300);
  results.push({ name: 'suite setup or recovery sequencing', status: 'FAIL', detail, ...(location ? { location } : {}) });
  console.error('FAIL suite setup or recovery sequencing: ' + detail + (location ? ' ' + location : ''));
} finally {
  try { if (runtime) await runtime.close(); } catch { teardownFailure = 'API runtime'; }
  try { if (admin && admin !== database?.admin) await admin.end(); } catch { teardownFailure = 'PostgreSQL admin'; }
  let stopped = false;
  try { if (database) { await database.stop(); stopped = true; } } catch { teardownFailure = 'PostgreSQL cluster; fixture retained'; }
  // The path is generated by this process under the fixed task's tmp directory.
  if (stopped && process.env.DULI_S5_PRESERVE_FIXTURE !== '1' && fixture.startsWith(join(task, 'tmp', 's5-pg-'))) {
    try { await rm(fixture, { recursive: true, force: true }); } catch { teardownFailure = 'isolated fixture cleanup'; }
  }
  if (teardownFailure) results.push({ name: 'fixture teardown', status: 'FAIL', detail: teardownFailure });
  const status = results.length && results.every(item => item.status === 'PASS') ? 'PASS' : 'FAIL';
  await mkdir(join(task, 'evidence'), { recursive: true });
  await writeFile(evidence, JSON.stringify({ status, checkedAt: new Date().toISOString(), database: 'isolated real PostgreSQL; template database used as a controlled restore snapshot', credentialsRetainedInEvidence: false, fixturePreserved: process.env.DULI_S5_PRESERVE_FIXTURE === '1' || !stopped, results }, null, 2));
  console.log(`S5 ${status}: ${results.filter(item => item.status === 'PASS').length}/${results.length} checks`);
  if (status !== 'PASS') process.exitCode = 1;
}
