import { createHash } from 'node:crypto';
import {
  accountHistoryDocumentSchema, historyAttemptSchema, historyDraftSchema,
  historyExamSchema, historyOperationSchema, HISTORY_GRADING_VERSION,
  type AccountHistoryDocument, type HistoryQuestionRef,
} from '../../../../../packages/contracts/src/learning-history';
import { coreVersion, type CoreAttempt, type CoreDraft, type CoreExam, type CoreQuestion } from '../../../shared/learning-core';
import type { createStore, Repository } from '../../storage';
import { gradeQuestion, normalizeAnswers, objectiveTotals } from './grading';
import type { CoreBackup } from './index';

type Receipt = CoreBackup['operations'][number];
type Attempt = AccountHistoryDocument['attempts'][number];
type Draft = AccountHistoryDocument['drafts'][number];
type Exam = AccountHistoryDocument['exams'][number];
type Operation = AccountHistoryDocument['operations'][number];
type Check = { safeParse(value: unknown): { success: boolean } };
type Ports = {
  validateBackup(value: unknown): CoreBackup;
  assessment(question: CoreQuestion, scores: Record<string, number>): unknown;
  schemas: { attempt: Check; draft: Check; exam: Check; receipt: Check };
  catalogVersion: string;
  durations: Record<CoreExam['unit'], number>;
  isHiddenActive?(id:string):boolean;
};

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown) => JSON.stringify(value);
const hash = (value: unknown) => digest(json(value));
// JSONB may reorder object keys. Array order, including answer and exam order, remains significant.
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
const equal = (a: unknown, b: unknown) => json(canonical(a)) === json(canonical(b));
const nextRevision = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(value + 1)) throw Error('CORE_HISTORY_REVISION_INVALID');
  return value + 1;
};
const validRevision = (value: number, min = 0) => Number.isSafeInteger(value) && value >= min;
const label = (v: any) => typeof v?.id === 'string' ? v.id : '无法识别的本机记录';
function counts<T>(values: T[], field: (v: T) => unknown) {
  const result = new Map<unknown, number>();
  for (const value of values) result.set(field(value), (result.get(field(value)) ?? 0) + 1);
  return result;
}
function keyed<T extends { id: string }>(repo: Repository<T>, value: T, ids: Map<unknown, number>) {
  return typeof value?.id === 'string' && ids.get(value.id) === 1 && equal(repo.get(value.id), value);
}

export function historyExchange(store: ReturnType<typeof createStore>, bank: CoreQuestion[], ports: Ports) {
  const attempts = store.scope<CoreAttempt>('learning.core.attempts');
  const drafts = store.scope<CoreDraft>('learning.core.drafts');
  const exams = store.scope<CoreExam>('learning.core.exams');
  const operations = store.scope<Receipt>('learning.core.operations');
  const state = store.scope<{ revision: number }>('learning.core.history-revision');
  const assessmentState = store.scope<{ version: number }>('learning.core.assessment-versions');
  const byQuestion = new Map(bank.map(q => [`${q.version}/${q.id}`, q]));
  const questionRef = (q: CoreQuestion): HistoryQuestionRef => ({ id: q.id, version: q.version, sha256: hash(q) });
  const resolveQuestion = (ref: HistoryQuestionRef) => {
    const q = byQuestion.get(`${ref.version}/${ref.id}`);
    if (!q || hash(q) !== ref.sha256) throw Error('CORE_HISTORY_QUESTION_MISMATCH');
    return q;
  };
  const localQuestion = (q: CoreQuestion) => {
    const known = byQuestion.get(`${q?.version}/${q?.id}`);
    if (!known || hash(q) !== hash(known)) throw Error('CORE_HISTORY_QUESTION_MISMATCH');
    return known;
  };
  const revision = () => {
    const value = state.get('local')?.revision ?? 0;
    if (!validRevision(value)) throw Error('CORE_HISTORY_REVISION_INVALID');
    return value;
  };
  const selfRevision = (a: CoreAttempt) => {
    const value = assessmentState.get(a.id)?.version ?? a.selfAssessment?.revision ?? 0;
    if (!validRevision(value) || (a.selfAssessment && value < a.selfAssessment.revision)) throw Error('CORE_HISTORY_REVISION_INVALID');
    return value;
  };
  function attemptDto(a: CoreAttempt): Attempt {
    if (!ports.schemas.attempt.safeParse(a).success || !validRevision(a.reviewRevision ?? 0) ||
        (a.selfAssessment && !validRevision(a.selfAssessment.revision, 1))) throw Error('CORE_HISTORY_RECORD_INVALID');
    selfRevision(a);
    const q = localQuestion(a.question), normalized = normalizeAnswers(q, a.answers), grades = gradeQuestion(q, a.answers);
    if (!equal(normalized, a.answers) || !equal(grades, a.grades) || !equal(objectiveTotals(grades), { objectiveScore: a.objectiveScore, objectiveMax: a.objectiveMax })) throw Error('CORE_HISTORY_RECORD_INVALID');
    if (a.selfAssessment) ports.assessment(q, a.selfAssessment.scores);
    return historyAttemptSchema.parse({ id: a.id, operationId: a.operationId, question: questionRef(q), answers: a.answers, submittedAt: a.submittedAt,
      ...(a.selfAssessment ? { selfAssessment: { scores: a.selfAssessment.scores, assessedAt: a.selfAssessment.assessedAt } } : {}),
      review: { ...(a.wrongReason !== undefined ? { wrongReason: a.wrongReason } : {}), nextReviewDate: a.nextReviewDate, reviewLevel: a.reviewLevel } });
  }
  function draftDto(d: CoreDraft): Draft {
    if (!ports.schemas.draft.safeParse(d).success || !validRevision(d.revision, 1)) throw Error('CORE_HISTORY_RECORD_INVALID');
    const q = byQuestion.get(`${d.version}/${d.questionId}`);
    if (!q || d.id !== `${q.version}/${q.id}` || !equal(normalizeAnswers(q, d.answers), d.answers)) throw Error('CORE_HISTORY_RECORD_INVALID');
    return historyDraftSchema.parse({ id: d.id, question: questionRef(q), answers: d.answers, updatedAt: d.updatedAt });
  }
  function examDto(e: CoreExam): Exam {
    if (!ports.schemas.exam.safeParse(e).success || !validRevision(e.revision, 1) || e.status === 'draft' || !e.submittedAt ||
        e.year !== 2026 || e.durationMinutes > ports.durations[e.unit] ||
        Date.parse(e.deadline) !== Date.parse(e.startedAt) + e.durationMinutes * 60000 ||
        new Set(e.questions.map(q => q.id)).size !== e.questions.length ||
        new Set(e.attemptIds).size !== e.attemptIds.length || e.questions.length !== e.attemptIds.length ||
        Object.keys(e.answers).some(id => !e.questions.some(q => q.id === id))) throw Error('CORE_HISTORY_RECORD_INVALID');
    const questions = e.questions.map(q => {
      const known = localQuestion(q);
      if (q.unit !== e.unit || q.year !== e.year || q.version !== e.version) throw Error('CORE_HISTORY_RECORD_INVALID');
      normalizeAnswers(q, e.answers[q.id] ?? {});
      return questionRef(known);
    });
    return historyExamSchema.parse({ id: e.id, operationId: e.operationId, unit: e.unit, year: e.year, version: e.version, title: e.title,
      questions, durationMinutes: e.durationMinutes, startedAt: e.startedAt, deadline: e.deadline, status: e.status,
      answers: e.answers, submittedAt: e.submittedAt, attemptIds: e.attemptIds });
  }
  function operationDto(r: Receipt): Operation {
    if (!ports.schemas.receipt.safeParse(r).success) throw Error('CORE_HISTORY_RECORD_INVALID');
    const requestJson = json(r.request);
    if (typeof requestJson !== 'string' || digest(requestJson) !== r.requestHash) throw Error('CORE_HISTORY_RECORD_INVALID');
    return historyOperationSchema.parse({ id: r.id, requestJson, requestHash: r.requestHash, result: r.result });
  }
  function checkOperation(op: Operation, record: Attempt | Exam, kind: 'practice' | 'exam') {
    const request = JSON.parse(op.requestJson);
    if (digest(op.requestJson) !== op.requestHash || op.id !== `${kind}:${record.operationId}` || request.operationId !== record.operationId) throw Error('CORE_HISTORY_LINK_INVALID');
    if (kind === 'practice') {
      const a = record as Attempt, q = resolveQuestion(a.question);
      if (!('attemptId' in op.result) || op.result.attemptId !== a.id || request.questionId !== q.id || request.version !== q.version ||
          !equal(normalizeAnswers(q, request.answers), a.answers)) throw Error('CORE_HISTORY_LINK_INVALID');
    } else {
      const e = record as Exam;
      if (!('examId' in op.result) || op.result.examId !== e.id || request.unit !== e.unit || request.year !== e.year ||
          (request.durationMinutes ?? ports.durations[e.unit]) !== e.durationMinutes) throw Error('CORE_HISTORY_LINK_INVALID');
    }
  }
  function checkExamClosure(e: Exam, byId: Map<string, Attempt>) {
    if (new Set(e.questions.map(q => q.id)).size !== e.questions.length || new Set(e.attemptIds).size !== e.attemptIds.length ||
        e.questions.length !== e.attemptIds.length || e.year !== 2026 || e.durationMinutes > ports.durations[e.unit] ||
        Date.parse(e.deadline) !== Date.parse(e.startedAt) + e.durationMinutes * 60000 ||
        Object.keys(e.answers).some(id => !e.questions.some(q => q.id === id))) throw Error('CORE_HISTORY_LINK_INVALID');
    e.questions.forEach((ref, index) => {
      const q = resolveQuestion(ref), a = byId.get(e.attemptIds[index]);
      if (q.unit !== e.unit || q.year !== e.year || q.version !== e.version || !a || !equal(a.question, ref) ||
          a.operationId !== `exam:${e.id}:${q.id}` || !equal(a.answers, normalizeAnswers(q, e.answers[q.id] ?? {})) ||
          (e.status === 'graded' && q.parts.some(p => p.kind === 'written') && !a.selfAssessment)) throw Error('CORE_HISTORY_LINK_INVALID');
    });
  }

  function accountHistorySnapshot() {
    const allA = attempts.all(), allD = drafts.all(), allE = exams.all(), allO = operations.all();
    const aIds = counts(allA, a => a?.id), dIds = counts(allD, d => d?.id), eIds = counts(allE, e => e?.id), oIds = counts(allO, o => o?.id);
    const aOps = counts(allA, a => a?.operationId), eOps = counts(allE, e => e?.operationId);
    const resultAttempts = counts(allO.filter(o => o?.result && typeof o.result === 'object' && 'attemptId' in o.result), o => 'attemptId' in o.result ? o.result.attemptId : undefined);
    const resultExams = counts(allO.filter(o => o?.result && typeof o.result === 'object' && 'examId' in o.result), o => 'examId' in o.result ? o.result.examId : undefined);
    const claims = new Map<string, number>();
    for (const e of allE) if (Array.isArray(e?.attemptIds))
      for (const id of e.attemptIds) claims.set(id, (claims.get(id) ?? 0) + 1);
    const excluded: { id: string; reason: string }[] = [], activeExams: { id: string; title: string; deadline: string }[] = [];
    const reject = (v: unknown, reason = '来源、存储标识或记录关系不符') => excluded.push({ id: label(v), reason });
    const candidatesA = new Map<string, Attempt>(), candidatesO = new Map<string, Operation>(), selectedA = new Map<string, Attempt>(), selectedO = new Map<string, Operation>();
    const selectedD: Draft[] = [], selectedE: Exam[] = [];
    for (const a of allA) try {
      if (!keyed(attempts, a, aIds) || aOps.get(a.operationId) !== 1) throw Error();
      candidatesA.set(a.id, attemptDto(a));
    } catch { reject(a); }
    for (const r of allO) {
      if (typeof r?.id !== 'string' || (!r.id.startsWith('practice:') && !r.id.startsWith('exam:'))) continue;
      try { if (!keyed(operations, r, oIds)) throw Error(); candidatesO.set(r.id, operationDto(r)); } catch { reject(r); }
    }
    for (const d of allD) try {
      if (!keyed(drafts, d, dIds)) throw Error();
      selectedD.push(draftDto(d));
    } catch { reject(d); }
    for (const e of allE) {
      if (e?.status === 'draft') {
        if(ports.isHiddenActive?.(e.id))continue;
        if (keyed(exams, e, eIds) && eOps.get(e.operationId) === 1 && ports.schemas.exam.safeParse(e).success && e.attemptIds.length === 0)
          activeExams.push({ id: e.id, title: e.title, deadline: e.deadline });
        else reject(e);
        continue;
      }
      try {
        if (!keyed(exams, e, eIds) || eOps.get(e.operationId) !== 1 || resultExams.get(e.id) !== 1 ||
            !Array.isArray(e.attemptIds) || e.attemptIds.some(id => claims.get(id) !== 1 || (resultAttempts.get(id) ?? 0) !== 0)) throw Error();
        const value = examDto(e), op = candidatesO.get(`exam:${e.operationId}`);
        if (!op) throw Error();
        checkOperation(op, value, 'exam'); checkExamClosure(value, candidatesA);
        selectedE.push(value); selectedO.set(op.id, op);
        for (const id of value.attemptIds) selectedA.set(id, candidatesA.get(id)!);
      } catch { reject(e, '已交卷模考的题目、回执或答题关系不完整'); }
    }
    for (const a of candidatesA.values()) {
      if (a.operationId.startsWith('exam:')) {
        if (!selectedA.has(a.id)) reject(a, '所属模考未形成可用的完整闭包');
        continue;
      }
      try {
        if (claims.has(a.id) || resultAttempts.get(a.id) !== 1) throw Error();
        const op = candidatesO.get(`practice:${a.operationId}`);
        if (!op) throw Error();
        checkOperation(op, a, 'practice'); selectedA.set(a.id, a); selectedO.set(op.id, op);
      } catch { reject(a, '练习的原操作回执缺失或不符'); }
    }
    const activeOperations = new Set(allE.filter(e => e?.status === 'draft').map(e => `exam:${e.operationId}`));
    for (const op of candidatesO.values()) if (!selectedO.has(op.id) && !activeOperations.has(op.id)) reject(op, '原操作没有可用的完整记录');
    const sort = <T extends { id: string }>(values: T[]) => values.sort((a, b) => a.id.localeCompare(b.id));
    const document = accountHistoryDocumentSchema.parse({ formatVersion: 1, systemId: 'CN_CPA', contentVersion: coreVersion, gradingVersion: HISTORY_GRADING_VERSION,
      attempts: sort([...selectedA.values()]), drafts: sort(selectedD), exams: sort(selectedE), operations: sort([...selectedO.values()]) });
    const stampsFor = (values: any[]) => values.map(v => ({ id: label(v), hash: hash(v) })).sort((a, b) => a.id.localeCompare(b.id) || a.hash.localeCompare(b.hash));
    const stamps = { revision: revision(), attempts: stampsFor(allA), drafts: stampsFor(allD), exams: stampsFor(allE), operations: stampsFor(allO),
      assessmentRevisions: allA.map(a => ({ id: label(a), version: typeof a?.id === 'string' ? assessmentState.get(a.id)?.version ?? a.selfAssessment?.revision ?? 0 : 0 })).sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version) };
    return { revision: revision(), document, metadata: { questions: bank.map(q => ({ ...questionRef(q), title: q.title })), excluded: sort(excluded), activeExams: sort(activeExams) }, stamps };
  }

  function adoptAccountHistory(input: unknown) {
    const document = accountHistoryDocumentSchema.parse(input);
    if (document.contentVersion !== coreVersion || document.gradingVersion !== HISTORY_GRADING_VERSION) throw Error('CORE_HISTORY_VERSION_MISMATCH');
    return store.transaction(() => {
      const allA = attempts.all(), allD = drafts.all(), allE = exams.all(), allO = operations.all();
      const aIds = counts(allA, a => a?.id), dIds = counts(allD, d => d?.id), eIds = counts(allE, e => e?.id), oIds = counts(allO, o => o?.id);
      const aOps = counts(allA, a => a?.operationId), eOps = counts(allE, e => e?.operationId);
      const resultAttempts = counts(allO.filter(o => o?.result && typeof o.result === 'object' && 'attemptId' in o.result), o => 'attemptId' in o.result ? o.result.attemptId : undefined);
      const resultExams = counts(allO.filter(o => o?.result && typeof o.result === 'object' && 'examId' in o.result), o => 'examId' in o.result ? o.result.examId : undefined);
      const existingClaims = new Map<string, string[]>();
      for (const e of allE) if (Array.isArray(e?.attemptIds)) for (const id of e.attemptIds)
        existingClaims.set(id, [...(existingClaims.get(id) ?? []), e.id]);
      if (new Set(document.attempts.map(a => a.operationId)).size !== document.attempts.length ||
          new Set(document.exams.map(e => e.operationId)).size !== document.exams.length) throw Error('CORE_HISTORY_DUPLICATE');
      const safeOld = <T extends { id: string }>(repo: Repository<T>, id: string, ids: Map<unknown, number>) => {
        const old = repo.get(id), count = ids.get(id) ?? 0;
        if ((old !== undefined && (!keyed(repo, old, ids) || old.id !== id)) || (count && (old === undefined || count !== 1))) throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        return old;
      };
      const preparedA: CoreAttempt[] = document.attempts.map(a => {
        const q = resolveQuestion(a.question), normalized = normalizeAnswers(q, a.answers);
        if (!equal(normalized, a.answers)) throw Error('CORE_HISTORY_RECORD_INVALID');
        if (a.selfAssessment) ports.assessment(q, a.selfAssessment.scores);
        const old = safeOld(attempts, a.id, aIds);
        if ((aOps.get(a.operationId) ?? 0) > (old?.operationId === a.operationId ? 1 : 0)) throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        const receiptId = `practice:${a.operationId}`, oldReceipt = operations.get(receiptId);
        if ((resultAttempts.get(a.id) ?? 0) > (oldReceipt?.result && typeof oldReceipt.result === 'object' && 'attemptId' in oldReceipt.result && oldReceipt.result.attemptId === a.id ? 1 : 0)) throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        const claims = existingClaims.get(a.id) ?? [];
        if (claims.length > 1 || claims.some(id => a.operationId !== `exam:${id}:${q.id}`)) throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        if (old && (!ports.schemas.attempt.safeParse(old).success || !equal({ id: old.id, operationId: old.operationId, question: old.question, answers: old.answers, submittedAt: old.submittedAt },
          { id: a.id, operationId: a.operationId, question: q, answers: normalized, submittedAt: a.submittedAt }))) throw Error('CORE_HISTORY_IMMUTABLE_CONFLICT');
        const self = old ? nextRevision(selfRevision(old)) : a.selfAssessment ? 1 : 0;
        const review = old ? nextRevision(old.reviewRevision ?? 0) : 1;
        const grades = gradeQuestion(q, normalized);
        return { id: a.id, operationId: a.operationId, question: structuredClone(q), answers: normalized, grades, ...objectiveTotals(grades), submittedAt: a.submittedAt,
          ...(a.selfAssessment ? { selfAssessment: { ...a.selfAssessment, revision: self } } : {}), ...a.review, reviewRevision: review };
      });
      const preparedD: CoreDraft[] = document.drafts.map(d => {
        const q = resolveQuestion(d.question), normalized = normalizeAnswers(q, d.answers), old = safeOld(drafts, d.id, dIds);
        if (!equal(normalized, d.answers) || (old && (!ports.schemas.draft.safeParse(old).success || old.questionId !== q.id || old.version !== q.version))) throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        return { id: d.id, questionId: q.id, version: q.version, answers: normalized, updatedAt: d.updatedAt, revision: nextRevision(old?.revision ?? 0) };
      });
      const attemptMap = new Map(document.attempts.map(a => [a.id, a]));
      const operationMap = new Map(document.operations.map(o => [o.id, o]));
      const usedAttempts = new Set<string>(), usedOperations = new Set<string>();
      const preparedE: CoreExam[] = document.exams.map(e => {
        checkExamClosure(e, attemptMap);
        const op = operationMap.get(`exam:${e.operationId}`); if (!op) throw Error('CORE_HISTORY_LINK_INVALID');
        checkOperation(op, e, 'exam'); usedOperations.add(op.id);
        for (const id of e.attemptIds) { if (usedAttempts.has(id)) throw Error('CORE_HISTORY_LINK_INVALID'); usedAttempts.add(id); }
        const questions = e.questions.map(resolveQuestion), old = safeOld(exams, e.id, eIds);
        if ((eOps.get(e.operationId) ?? 0) > (old?.operationId === e.operationId ? 1 : 0)) throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        const oldReceipt = operations.get(`exam:${e.operationId}`);
        if ((resultExams.get(e.id) ?? 0) > (oldReceipt?.result && typeof oldReceipt.result === 'object' && 'examId' in oldReceipt.result && oldReceipt.result.examId === e.id ? 1 : 0)) throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        if (old) {
          if (!ports.schemas.exam.safeParse(old).success || old.status === 'draft' || !equal(
            { id: old.id, operationId: old.operationId, unit: old.unit, year: old.year, version: old.version, title: old.title, questions: old.questions,
              durationMinutes: old.durationMinutes, startedAt: old.startedAt, deadline: old.deadline, answers: old.answers, submittedAt: old.submittedAt, attemptIds: old.attemptIds },
            { id: e.id, operationId: e.operationId, unit: e.unit, year: e.year, version: e.version, title: e.title, questions,
              durationMinutes: e.durationMinutes, startedAt: e.startedAt, deadline: e.deadline, answers: e.answers, submittedAt: e.submittedAt, attemptIds: e.attemptIds })) throw Error('CORE_HISTORY_IMMUTABLE_CONFLICT');
        }
        return { ...e, questions: structuredClone(questions), answers: old?.answers ?? e.answers, revision: nextRevision(old?.revision ?? 0) };
      });
      for (const a of document.attempts) {
        if (a.operationId.startsWith('exam:')) { if (!usedAttempts.has(a.id)) throw Error('CORE_HISTORY_LINK_INVALID'); }
        else { const op = operationMap.get(`practice:${a.operationId}`); if (!op) throw Error('CORE_HISTORY_LINK_INVALID');
          checkOperation(op, a, 'practice'); if (usedOperations.has(op.id)) throw Error('CORE_HISTORY_LINK_INVALID'); usedOperations.add(op.id); }
      }
      const preparedO: Receipt[] = document.operations.map(op => {
        if (!usedOperations.has(op.id) || digest(op.requestJson) !== op.requestHash) throw Error('CORE_HISTORY_LINK_INVALID');
        const old = safeOld(operations, op.id, oIds);
        if (old && (!ports.schemas.receipt.safeParse(old).success || old.requestHash !== op.requestHash || json(old.request) !== op.requestJson || !equal(old.result, op.result))) throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        return { id: op.id, requestHash: op.requestHash, request: JSON.parse(op.requestJson), result: op.result };
      });
      const backup = ports.validateBackup({ version: 1, contentVersion: coreVersion, sourceCatalogVersion: ports.catalogVersion,
        attempts: preparedA, drafts: preparedD, reading: [], exams: preparedE, operations: preparedO });
      const next = nextRevision(revision());
      for (const a of backup.attempts) {
        const old = attempts.get(a.id), self = old ? nextRevision(selfRevision(old)) : a.selfAssessment ? 1 : 0;
        attempts.put(a.id, a); assessmentState.put(a.id, { version: self });
      }
      for (const d of backup.drafts) drafts.put(d.id, d);
      for (const e of backup.exams) exams.put(e.id, e);
      for (const o of backup.operations) if (!operations.get(o.id)) operations.put(o.id, o);
      state.put('local', { revision: next });
      return { revision: next };
    });
  }
  return { accountHistorySnapshot, adoptAccountHistory };
}
