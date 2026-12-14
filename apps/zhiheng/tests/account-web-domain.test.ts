import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { accountWebMutate, accountWebSnapshot, accountWebDomainFor, accountWebPreview,accountWebNormalizeExamAnswers,accountWebMaterializeExam, isAccountWebDomainError, AccountWebDomainError, type AccountWebDocuments, type AccountWebRequest } from '../server/account-web-domain';
import type { AccountWebDomainModule } from '../../../packages/contracts/src/account-web';
import { coreVersion } from '../shared/learning-core';

const domainPort: AccountWebDomainModule = { accountWebMutate, accountWebSnapshot, accountWebDomainFor, accountWebPreview,accountWebNormalizeExamAnswers,accountWebMaterializeExam, isAccountWebDomainError };
function empty(): AccountWebDocuments {
  const state = () => ({ revision: 0, deleted: false, document: null, updatedAt: null });
  return { profile: state(), plan: state(), reading: state(), history: state() };
}
function apply(docs: AccountWebDocuments, path: string, method: string, body: unknown) {
  const changed = accountWebMutate(docs, { path, method, body });
  // Emulates only the PostgreSQL document CAS; the production writer owns the real transaction.
  (docs as any)[changed.domain] = { revision: docs[changed.domain].revision + 1, deleted: false,
    document: changed.document, updatedAt: new Date().toISOString() };
  return changed.result as any;
}
function rejected(docs: AccountWebDocuments, request: AccountWebRequest, code: string) {
  assert.throws(() => accountWebMutate(docs, request), (error: unknown) => error instanceof AccountWebDomainError && error.code === code);
}

test('enrollment preview can be confirmed in a later workspace and returns both documents',async()=>{
  const docs=empty(),snapshot=accountWebSnapshot(docs);
  const input={profile:{...snapshot.profile,subjects:["accounting"]},revision:0,startDate:'2026-11-10',days:7,setup:{foundation:'new',occupation:'unspecified',studiedSubjects:[],passedSubjects:[],yearsToComplete:3,weekdayMinutes:60,weekendMinutes:90,unavailableWeekdays:[],annualSubjects:['accounting'],annualPapers:['paper1','paper2']}};
  const preview=accountWebPreview(docs,{path:'/learning/enrollment/preview',method:'POST',body:input}) as any;
  await new Promise(resolve=>setTimeout(resolve,5));
  const result=accountWebMutate(docs,{path:'/learning/enrollment/confirm',method:'POST',body:{input:preview.input,fingerprint:preview.fingerprint,operationId:randomUUID(),expectedPlanRevision:0}});
  assert.equal(result.domain,'profile');assert.equal((result.document as any).setup.completed,true);assert.ok(result.relatedPlan?.tasks.length);
  rejected(docs,{path:'/learning/enrollment/confirm',method:'POST',body:{input:preview.input,fingerprint:preview.fingerprint,operationId:randomUUID(),expectedPlanRevision:1}},'PLAN_CHANGED');
});

test('workspaces are isolated, default GET does not create documents, and private paths and answer keys are absent', () => {
  const alice = empty(), bob = empty();
  alice.profile = { revision: 4, deleted: true, document: null, updatedAt: new Date().toISOString() };
  const before = structuredClone(alice), state = accountWebSnapshot(alice);
  assert.equal(domainPort.accountWebDomainFor('/tasks', 'POST'), 'plan');
  assert.deepEqual(alice, before);
  assert.equal(state.accountWeb.versions.profile, 4);
  assert.equal(state.accountWeb.deleted.profile, true);
  assert.equal(state.runtime.mode, 'account-web');
  assert.equal(state.profile.displayName, '学习者');
  assert.ok(state.learningCore.questions.length > 0);
  for (const q of state.learningCore.questions) for (const part of q.parts) {
    assert.equal('answer' in part, false); assert.equal('reference' in part, false); assert.deepEqual(part.rubric, []);
  }
  for (const q of state.questions) { assert.equal('correct' in q, false); assert.equal('explanation' in q, false); }
  const serialized = JSON.stringify(state);
  assert.equal(/[A-Z]:[\\/]|官方资产库|data\/private/.test(serialized), false);
  assert.ok(state.learningCore.catalog.books.every(book => !('filename' in book)));
  apply(alice, '/tasks', 'POST', { title: '甲的计划', subject: 'accounting', minutes: 30, dueDate: '2026-11-10' });
  assert.equal(accountWebSnapshot(alice).tasks.length, 1);
  assert.equal(accountWebSnapshot(bob).tasks.length, 0);
  rejected(alice, { path: '/learning/core/library/connect', method: 'POST', body: { root: 'C:\\private' } }, 'ACCOUNT_WEB_PATH_UNSUPPORTED');
  rejected(alice, { path: '/learning/core/exams', method: 'POST', body: {} }, 'ACCOUNT_EXAM_UNAVAILABLE');
});

test('history reconstitutes grades and rebases independent draft, assessment and review CAS tokens', () => {
  const docs = empty(), questionId = 'tax-written-01';
  apply(docs, '/learning/core/draft', 'PUT', { questionId, version: coreVersion, answers: { p1: '我的草稿' }, expectedRevision: 0 });
  assert.equal(accountWebSnapshot(docs).learningCore.drafts[0].revision, 1);
  const submitted = apply(docs, '/learning/core/attempts', 'POST', { questionId, version: coreVersion,
    answers: { p1: '我的答案' }, operationId: randomUUID(), allowReferenceYear: true, expectedDraftRevision: 1 });
  const first = accountWebSnapshot(docs).learningCore;
  const attempt = first.attempts[0];
  assert.equal(attempt.id, submitted.attempt.id);
  assert.deepEqual(attempt.grades, submitted.attempt.grades);
  assert.equal(attempt.objectiveScore, submitted.attempt.objectiveScore);
  assert.equal(attempt.assessmentRevision, 2); assert.equal(attempt.reviewRevision, 2);
  assert.equal(first.drafts[0].revision, 2);
  rejected(docs, { path: '/learning/core/draft', method: 'PUT', body: { questionId, version: coreVersion,
    answers: { p1: '过期草稿' }, expectedRevision: 1 } }, 'CORE_DRAFT_CHANGED');
  const scores = { 'p1/r1': 1, 'p1/r2': 1, 'p1/r3': 1 };
  rejected(docs, { path: `/learning/core/attempts/${attempt.id}/assessment`, method: 'PUT', body: { scores, expectedRevision: 0 } }, 'CORE_ASSESSMENT_CHANGED');
  apply(docs, `/learning/core/attempts/${attempt.id}/assessment`, 'PUT', { scores, expectedRevision: 2 });
  const assessed = accountWebSnapshot(docs).learningCore.attempts[0];
  assert.equal(assessed.selfAssessment?.revision, 3); assert.equal(assessed.assessmentRevision, 3); assert.equal(assessed.reviewRevision, 3);
  rejected(docs, { path: `/learning/core/attempts/${attempt.id}/review`, method: 'PUT', body: { reason: '复习', rating: 'good', expectedRevision: 2 } }, 'CORE_REVIEW_CHANGED');
  apply(docs, `/learning/core/attempts/${attempt.id}/review`, 'PUT', { reason: '复习', rating: 'good', expectedRevision: 3 });
  assert.equal(accountWebSnapshot(docs).learningCore.attempts[0].reviewRevision, 4);
});

test('reading uses source validation and cloud CAS while keeping chapter notes local', () => {
  const docs = empty(), core = accountWebSnapshot(docs).learningCore, book = core.catalog.books[0], chapter = book.chapters[0];
  const body = { bookId: book.id, chapterId: chapter.id, completed: true, note: '', expectedRevision: 0, allowReferenceYear: true };
  apply(docs, '/learning/core/reading', 'PUT', body);
  assert.equal(accountWebSnapshot(docs).learningCore.reading[0].revision, 1);
  rejected(docs, { path: '/learning/core/reading', method: 'PUT', body }, 'CORE_READING_CHANGED');
  rejected(docs, { path: '/learning/core/reading', method: 'PUT', body: { ...body, note: '本机笔记', expectedRevision: 1 } }, 'INVALID_INPUT');
  apply(docs, '/learning/core/reading', 'PUT', { ...body, completed: false, expectedRevision: 1 });
  assert.equal(accountWebSnapshot(docs).learningCore.reading[0].revision, 2);
  const invalid = structuredClone(docs);
  invalid.reading.document!.catalogVersion = 'incorrect-catalog';
  assert.throws(() => accountWebSnapshot(invalid), (error: unknown) => error instanceof AccountWebDomainError && error.code === 'CORE_READING_SOURCE_MISMATCH');
});

test('snapshot and progress save make no local PDF or OCR existence probes', () => {
  const original = fs.existsSync, examined: string[] = [];
  fs.existsSync = ((path: fs.PathLike) => { const value = String(path);
    if (/\.pdf$|\.pages\.json$/i.test(value)) examined.push(value);
    return original(path);
  }) as typeof fs.existsSync;
  syncBuiltinESMExports();
  try {
    const docs = empty(), state = accountWebSnapshot(docs), book = state.learningCore.catalog.books[0];
    apply(docs, '/learning/core/reading', 'PUT', { bookId: book.id, chapterId: book.chapters[0].id,
      completed: true, note: '', expectedRevision: 0, allowReferenceYear: true });
    accountWebSnapshot(docs);
    assert.deepEqual(examined, []);
  } finally { fs.existsSync = original; syncBuiltinESMExports(); }
});

test('unknown or incompatible question history fails closed before any replacement document is returned', () => {
  const docs = empty();
  apply(docs, '/learning/core/attempts', 'POST', { questionId: 'accounting-single-01', version: coreVersion,
    answers: { p1: 1 }, operationId: randomUUID(), allowReferenceYear: true });
  const invalid = structuredClone(docs);
  invalid.history.document!.attempts[0].question.sha256 = 'f'.repeat(64);
  assert.throws(() => accountWebSnapshot(invalid), (error: unknown) => error instanceof AccountWebDomainError && error.code === 'CORE_HISTORY_QUESTION_MISMATCH');
  rejected(invalid, { path: '/tasks', method: 'POST', body: { title: '不可覆盖损坏历史', subject: '', minutes: 10, dueDate: '2026-11-10' } }, 'CORE_HISTORY_QUESTION_MISMATCH');
  invalid.history.document!.attempts[0].question.sha256 = docs.history.document!.attempts[0].question.sha256;
  invalid.history.document!.legacyAttempts = [{ id: randomUUID(), idempotencyKey: randomUUID(), questionId: 'unknown', choice: 1,
    createdAt: new Date().toISOString(), source: 'legacy-unversioned' }];
  assert.throws(() => accountWebSnapshot(invalid), (error: unknown) => error instanceof AccountWebDomainError && error.code === 'QUESTION_NOT_FOUND');
});

test('account setup and profile stay consistent and use the profile revision', () => {
  const docs = empty(), initial = accountWebSnapshot(docs);
  const setup = { foundation: 'new', occupation: 'working', studiedSubjects: [], passedSubjects: [], yearsToComplete: 3,
    weekdayMinutes: 60, weekendMinutes: 60, unavailableWeekdays: [], annualSubjects: initial.profile.subjects, annualPapers: [] };
  apply(docs, '/learning/enrollment/setup', 'PUT', { profile: initial.profile, setup, revision: 0 });
  assert.equal(accountWebSnapshot(docs).p2.setup.revision, 1);
  rejected(docs, { path: '/profile', method: 'PUT', body: { ...initial.profile, subjects: ['tax'] } }, 'INVALID_INPUT');
  rejected(docs, { path: '/learning/enrollment/reset', method: 'POST', body: { revision: 0 } }, 'PROFILE_CHANGED');
  apply(docs, '/learning/enrollment/reset', 'POST', { revision: 1 });
  assert.equal(accountWebSnapshot(docs).p2.setup.completed, false);
});
