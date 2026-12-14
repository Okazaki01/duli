import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { cpaLearningService } from '../server/modules/cpa-learning';
import { coreVersion, type CoreAttempt, type CoreExam } from '../shared/learning-core';
import type { AccountHistoryDocument } from '../../../packages/contracts/src/learning-history';

function fixture() {
  const store = createStore(':memory:');
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const p2 = p2Service(store, learning);
  const core = cpaLearningService(store, { ...learning, setup: () => p2.snapshot().setup }, {
    now: () => new Date('2026-11-09T00:00:00.000Z'), textbookRoot: 'Z:/missing', corpusRoot: 'Z:/missing',
  });
  return { store, core, close() { core.close(); store.close(); } };
}
const request = (questionId = 'accounting-single-01', answers: any = { p1: 1 }) => ({
  questionId, version: coreVersion, answers, operationId: randomUUID(), allowReferenceYear: true,
});
const examRequest = () => ({ unit: 'paper2' as const, year: 2026, durationMinutes: 10, operationId: randomUUID(), allowReferenceYear: true });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const reorderObjects = (value: any): any => Array.isArray(value) ? value.map(reorderObjects) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, reorderObjects(value[key])])) : value;

test('history sends references only, restores exact exam closure, scores and original receipt replay', () => {
  const a = fixture(), b = fixture();
  try {
    const p = request('finance-numeric-01', { p1: '0' });
    const practice = a.core.submit(p).attempt;
    a.core.saveDraft({ questionId: 'tax-written-01', version: coreVersion, answers: { p1: '自己的草稿' }, expectedRevision: 0 });
    const er = examRequest(), started = a.core.startExam(er).exam;
    a.core.saveExam(started.id, { answers: { 'paper2-case-01': { npv: '0', risk: '自己的作答' } }, expectedRevision: 1 });
    a.core.submitExam(started.id, { expectedRevision: 2 });
    const active = a.core.startExam({ ...examRequest(), unit: 'paper1' }).exam;
    const snapshot = a.core.accountHistorySnapshot(), encoded = JSON.stringify(snapshot.document);
    assert.equal(snapshot.document.attempts.length, 2);
    assert.equal(snapshot.document.exams.length, 1);
    assert.equal(snapshot.document.operations.length, 2);
    assert.deepEqual(snapshot.metadata.activeExams.map(e => e.id), [active.id]);
    assert.equal(encoded.includes(practice.question.material), false);
    assert.equal(encoded.includes(practice.question.parts[0].reference), false);
    assert.equal(encoded.includes('objectiveScore'), false);
    assert.equal(encoded.includes('grades'), false);
    assert.ok(snapshot.document.attempts.every(attempt => Object.keys(attempt.question).sort().join(',') === 'id,sha256,version'));
    const reordered = reorderObjects(snapshot.document);
    assert.equal(reordered.operations[0].requestJson, snapshot.document.operations[0].requestJson);
    assert.equal(b.core.adoptAccountHistory(reordered).revision, 1);
    const result = b.core.snapshot(), copied = result.attempts.find(item => item.id === practice.id)!;
    assert.equal(copied.objectiveScore, practice.objectiveScore);
    assert.deepEqual(copied.grades, practice.grades);
    assert.equal(result.exams[0].id, started.id);
    assert.equal(result.exams[0].status, 'submitted');
    assert.equal(result.drafts[0].answers.p1, '自己的草稿');
    assert.equal(b.core.submit(p).attempt.id, practice.id);
    assert.equal(b.core.startExam(er).exam.id, started.id);
    assert.throws(() => b.core.submit({ ...p, answers: { p1: '100' } }), /IDEMPOTENCY_CONFLICT/);
    assert.equal(b.core.snapshot().attempts.length, 2);
    assert.equal(b.core.adoptAccountHistory(snapshot.document).revision, 2);
    assert.equal(b.core.snapshot().exams[0].revision, 2);
    assert.equal(b.core.snapshot().attempts.length, 2);
  } finally { a.close(); b.close(); }
});

test('explicit adoption merges mutable choices with monotonic CAS including a removed assessment', () => {
  const a = fixture(), b = fixture();
  try {
    const p = request('tax-written-01', { p1: '答题' }), created = a.core.submit(p).attempt;
    a.core.saveDraft({ questionId: p.questionId, version: coreVersion, answers: { p1: '云端草稿' }, expectedRevision: 0 });
    const remote = a.core.accountHistorySnapshot().document;
    b.core.adoptAccountHistory(remote);
    const scores = { 'p1/r1': 1, 'p1/r2': 1, 'p1/r3': 1 };
    b.core.assess(created.id, { scores, expectedRevision: 0 });
    b.core.review(created.id, { reason: '本机复习', rating: 'good', expectedRevision: 1 });
    const draftId = `${coreVersion}/${p.questionId}`;
    b.core.saveDraft({ questionId: p.questionId, version: coreVersion, answers: { p1: '本机草稿' }, expectedRevision: 1 });
    const before = b.core.accountHistorySnapshot();
    b.core.adoptAccountHistory(remote);
    const item = b.core.snapshot().attempts.find(a => a.id === created.id)!;
    assert.equal(item.selfAssessment, undefined);
    assert.equal(item.assessmentRevision, 2);
    assert.equal(item.reviewRevision, 3);
    assert.equal(item.wrongReason, undefined);
    assert.equal(b.core.snapshot().drafts.find(d => d.id === draftId)?.revision, 3);
    assert.equal(b.core.snapshot().drafts.find(d => d.id === draftId)?.answers.p1, '云端草稿');
    assert.notDeepEqual(before.stamps, b.core.accountHistorySnapshot().stamps);
    assert.throws(() => b.core.assess(created.id, { scores, expectedRevision: 0 }), /CORE_ASSESSMENT_CHANGED/);
    assert.throws(() => b.core.assess(created.id, { scores, expectedRevision: 1 }), /CORE_ASSESSMENT_CHANGED/);
    assert.equal(b.core.assess(created.id, { scores, expectedRevision: 2 }).assessmentRevision, 3);
    assert.equal(b.core.submit(p).attempt.assessmentRevision, 3);
    assert.equal('assessmentRevision' in b.core.exportData().attempts[0], false);
    b.core.adoptAccountHistory(remote);
    assert.equal(b.core.snapshot().attempts.length, 1);
    assert.equal(b.core.snapshot().attempts[0].assessmentRevision, 4);
  } finally { a.close(); b.close(); }
});

test('immutable conflicts, receipt mismatches and revision overflow reject the whole transaction', () => {
  const a = fixture(), b = fixture();
  try {
    const p = request(), first = a.core.submit(p).attempt;
    b.core.adoptAccountHistory(a.core.accountHistorySnapshot().document);
    const before = b.core.exportData(), original = b.core.accountHistorySnapshot();
    const altered = structuredClone(original.document);
    altered.attempts[0].answers.p1 = 0;
    const op = altered.operations[0], payload = JSON.parse(op.requestJson);
    payload.answers.p1 = 0; op.requestJson = JSON.stringify(payload); op.requestHash = sha(op.requestJson);
    assert.throws(() => b.core.adoptAccountHistory(altered), /CORE_HISTORY_IMMUTABLE_CONFLICT/);
    assert.deepEqual(b.core.exportData(), before);
    const wrongReceipt = structuredClone(original.document);
    wrongReceipt.operations[0].result = { attemptId: randomUUID() };
    assert.throws(() => b.core.adoptAccountHistory(wrongReceipt), /CORE_HISTORY_LINK_INVALID|CORE_HISTORY_LOCAL_CONFLICT/);
    assert.deepEqual(b.core.exportData(), before);
    a.core.submit(request('finance-numeric-01', { p1: '0' }));
    const larger = a.core.accountHistorySnapshot().document;
    const stored = b.store.scope<CoreAttempt>('learning.core.attempts');
    stored.put(first.id, { ...stored.get(first.id)!, reviewRevision: Number.MAX_SAFE_INTEGER });
    const overflowBefore = b.core.exportData(), revBefore = b.core.accountHistorySnapshot().revision;
    assert.throws(() => b.core.adoptAccountHistory(larger), /CORE_HISTORY_REVISION_INVALID/);
    assert.deepEqual(b.core.exportData(), overflowBefore);
    assert.equal(b.core.accountHistorySnapshot().revision, revBefore);
    assert.throws(() => b.store.transaction(() => { b.core.adoptAccountHistory(original.document); throw Error('ABORT'); }), /CORE_HISTORY_REVISION_INVALID|ABORT/);
    assert.deepEqual(b.core.exportData(), overflowBefore);
  } finally { a.close(); b.close(); }
});

test('unknown questions, invalid exam closure, missing receipts and active exams are excluded without deleting records', () => {
  const f = fixture();
  try {
    const missing = f.core.submit(request()).attempt;
    const opRepo = f.store.scope<any>('learning.core.operations');
    opRepo.remove(`practice:${missing.operationId}`);
    const er = examRequest(), exam = f.core.startExam(er).exam;
    f.core.submitExam(exam.id, { expectedRevision: 1 });
    const examRepo = f.store.scope<CoreExam>('learning.core.exams'), persisted = examRepo.get(exam.id)!;
    persisted.questions[0].version = 'unknown-version'; examRepo.put(exam.id, persisted);
    const active = f.core.startExam({ ...examRequest(), unit: 'paper1' }).exam;
    const count = f.core.exportData().attempts.length, snapshot = f.core.accountHistorySnapshot();
    assert.equal(snapshot.document.attempts.length, 0);
    assert.equal(snapshot.document.exams.length, 0);
    assert.equal(snapshot.document.operations.length, 0);
    assert.ok(snapshot.metadata.excluded.some(x => x.id === missing.id));
    assert.ok(snapshot.metadata.excluded.some(x => x.id === exam.id));
    assert.ok(snapshot.metadata.activeExams.some(x => x.id === active.id));
    assert.equal(f.core.exportData().attempts.length, count);
  } finally { f.close(); }
});

test('wrong storage keys and duplicate embedded identifiers cannot be exported or overwritten', () => {
  const source = fixture(), target = fixture();
  try {
    const saved = source.core.submit(request()).attempt, doc = source.core.accountHistorySnapshot().document;
    const repo = target.store.scope<CoreAttempt>('learning.core.attempts');
    const raw = source.core.exportData().attempts[0];
    repo.put('other-storage-key', raw);
    assert.ok(target.core.accountHistorySnapshot().metadata.excluded.some(x => x.id === saved.id));
    assert.throws(() => target.core.adoptAccountHistory(doc), /CORE_HISTORY_LOCAL_CONFLICT/);
    repo.put(saved.id, raw);
    assert.ok(target.core.accountHistorySnapshot().metadata.excluded.some(x => x.id === saved.id));
    assert.throws(() => target.core.adoptAccountHistory(doc), /CORE_HISTORY_LOCAL_CONFLICT/);
    assert.equal(repo.all().length, 2);
  } finally { source.close(); target.close(); }
});

test('a second receipt claiming an attempt invalidates that attempt and cannot be merged', () => {
  const a = fixture(), b = fixture();
  try {
    const first = a.core.submit(request()).attempt, second = a.core.submit(request('finance-numeric-01', { p1: '0' })).attempt;
    const document = a.core.accountHistorySnapshot().document;
    const repo = a.store.scope<any>('learning.core.operations'), otherId = `practice:${second.operationId}`;
    repo.put(otherId, { ...repo.get(otherId), result: { attemptId: first.id } });
    const damaged = a.core.accountHistorySnapshot();
    assert.equal(damaged.document.attempts.length, 0);
    assert.ok(damaged.metadata.excluded.some(record => record.id === first.id));
    assert.throws(() => a.core.adoptAccountHistory(document), /CORE_HISTORY_LOCAL_CONFLICT/);
    assert.equal(b.core.adoptAccountHistory(document).revision, 1);
  } finally { a.close(); b.close(); }
});

test('submitted exam cannot replace an active or divergent local branch', () => {
  const a = fixture(), b = fixture();
  try {
    const er = examRequest(), e = a.core.startExam(er).exam;
    b.core.restoreData(b.core.validateImport(a.core.exportData()));
    a.core.submitExam(e.id, { expectedRevision: 1 });
    const doc = a.core.accountHistorySnapshot().document, before = b.core.exportData();
    assert.throws(() => b.core.adoptAccountHistory(doc), /CORE_HISTORY_IMMUTABLE_CONFLICT|CORE_HISTORY_LOCAL_CONFLICT/);
    assert.deepEqual(b.core.exportData(), before);
    assert.throws(()=>b.core.submitExam(e.id,{expectedRevision:1}),/CORE_EXAM_ACCOUNT_MANAGED/);
    // A historical client predating restore fencing could have produced this fork.
    b.store.scope('learning.core.exam-authorities').remove(e.id);
    b.core.submitExam(e.id, { expectedRevision: 1 });
    assert.throws(() => b.core.adoptAccountHistory(doc), /CORE_HISTORY_IMMUTABLE_CONFLICT|CORE_HISTORY_LOCAL_CONFLICT/);
  } finally { a.close(); b.close(); }
});

test('unrecognized references, request fields, oversized documents and outer rollback are rejected', () => {
  const a = fixture(), b = fixture();
  try {
    a.core.submit(request());
    const original = a.core.accountHistorySnapshot().document;
    const unknown = structuredClone(original); unknown.attempts[0].question.sha256 = '0'.repeat(64);
    assert.throws(() => b.core.adoptAccountHistory(unknown), /CORE_HISTORY_QUESTION_MISMATCH/);
    const badRequest = structuredClone(original), op = badRequest.operations[0], data = JSON.parse(op.requestJson);
    data.extra = 'unknown'; op.requestJson = JSON.stringify(data); op.requestHash = sha(op.requestJson);
    assert.throws(() => b.core.adoptAccountHistory(badRequest));
    const tooBig: AccountHistoryDocument = { ...original, attempts: Array.from({ length: 430 }, () => ({ ...original.attempts[0], id: randomUUID(), operationId: randomUUID(), answers: { p1: 'x'.repeat(20000) } })) };
    assert.throws(() => b.core.adoptAccountHistory(tooBig), /8MiB/);
    assert.throws(() => b.store.transaction(() => { b.core.adoptAccountHistory(original); throw Error('ABORT'); }), /ABORT/);
    assert.equal(b.core.accountHistorySnapshot().document.attempts.length, 0);
    assert.equal(b.core.accountHistorySnapshot().revision, 0);
  } finally { a.close(); b.close(); }
});
