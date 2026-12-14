import { z, ZodError } from 'zod';
import { accountProfileDocumentSchema } from '../../../packages/contracts/src/learning-profile.js';
import { accountPlanDocumentSchema } from '../../../packages/contracts/src/learning-plan.js';
import { accountReadingDocumentSchema } from '../../../packages/contracts/src/learning-reading.js';
import { accountHistoryDocumentSchema } from '../../../packages/contracts/src/learning-history.js';
import type { AccountWebDocuments, AccountWebDomain, AccountWebDomainRequest } from '../../../packages/contracts/src/account-web.js';
import type { CoreAttempt, CoreDraft, CoreExam, ReadingRecord } from '../shared/learning-core.js';
import type { LearningSetup } from '../shared/p2-contracts.js';
import { createStore } from './storage.js';
import { learningService } from './modules/learning/index.js';
import { p2Service } from './modules/p2/index.js';
import { cpaLearningService } from './modules/cpa-learning/index.js';
import { questionService } from './modules/questions/index.js';
import { publicQuestions } from './modules/catalog/index.js';
import type{AccountExamPublication,AccountExamState}from '../../../packages/contracts/src/account-exams';

export type { AccountWebDocuments, AccountWebDomain } from '../../../packages/contracts/src/account-web.js';
export type AccountWebRequest = AccountWebDomainRequest;

export class AccountWebDomainError extends Error {
  constructor(readonly code: string, message = '学习操作未完成，请检查输入或刷新后重试。') {
    super(message);
  }
}
export function isAccountWebDomainError(error: unknown): error is AccountWebDomainError {
  return error instanceof AccountWebDomainError;
}

/** Only these paths operate on the isolated account learning copy. */
export function accountWebDomainFor(path: string, method: string): AccountWebDomain {
  if (method === 'PUT' && (path === '/profile' || path === '/learning/enrollment/setup')) return 'profile';
  if (method === 'POST' && path === '/learning/enrollment/reset') return 'profile';
  if (method === 'POST' && path === '/learning/enrollment/confirm') return 'profile';
  if (method === 'POST' && path === '/tasks') return 'plan';
  if ((method === 'PATCH' || method === 'DELETE') && /^\/tasks\/[0-9a-fA-F-]{36}$/.test(path)) return 'plan';
  if (method === 'PUT' && path === '/learning/core/reading') return 'reading';
  if (method === 'PUT' && (path === '/learning/core/draft' || path === '/review')) return 'history';
  if (method === 'POST' && path === '/learning/core/attempts') return 'history';
  if (method === 'POST' && path === '/attempts') return 'history';
  if (method === 'POST' && path === '/learning/core/plan/apply') return 'plan';
  if (method === 'PUT' && /^\/learning\/core\/attempts\/[0-9a-fA-F-]{36}\/(assessment|review)$/.test(path)) return 'history';
  if (path.startsWith('/learning/core/exams')) throw new AccountWebDomainError('ACCOUNT_EXAM_UNAVAILABLE', '活动模考由独立的账号模考服务处理。');
  throw new AccountWebDomainError('ACCOUNT_WEB_PATH_UNSUPPORTED', '该功能未在账号 Web 中开放。');
}

function localError(error: unknown): never {
  if (error instanceof AccountWebDomainError) throw error;
  if (error instanceof ZodError) throw new AccountWebDomainError('INVALID_INPUT', '输入格式不正确，请检查后重试。');
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,100}$/.test(error.message))
    throw new AccountWebDomainError(error.message);
  throw error;
}

function workspace<T>(docs: AccountWebDocuments, work: (context: {
  store: ReturnType<typeof createStore>;
  learning: ReturnType<typeof learningService>;
  p2: ReturnType<typeof p2Service>;
  core: ReturnType<typeof cpaLearningService>;
  legacy: ReturnType<typeof questionService>;
}) => T): T {
  const store = createStore(':memory:');
  let core: ReturnType<typeof cpaLearningService> | undefined;
  try {
    const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'),
      { state: store.scope('learning.plan_revision'), transaction: store.transaction });
    const p2 = p2Service(store, learning);
    core = cpaLearningService(store, { ...learning, setup: () => p2.snapshot().setup },
      { textbookRoot: '', corpusRoot: '', backgroundExpiry: false });
    // core.snapshot uses the same public question projection as the desktop. This replacement
    // prevents even a local source-file existence probe in the server environment.
    core.library.status = () => ({ available: false, rootConfigured: false, message: '账号 Web 不连接本机教材；阅读进度可在此管理。' });
    const legacy = questionService(store.scope('questions.attempts'));
    if (docs.profile.document) p2.adoptAccountProfile(accountProfileDocumentSchema.parse(docs.profile.document));
    if (docs.plan.document) learning.adoptAccountPlan(accountPlanDocumentSchema.parse(docs.plan.document));
    if (docs.reading.document) core.adoptAccountReading(accountReadingDocumentSchema.parse(docs.reading.document));
    if (docs.history.document) {
      const history = accountHistoryDocumentSchema.parse(docs.history.document);
      store.transaction(() => { core!.adoptAccountHistory(history); legacy.adoptHistory(history.legacyAttempts); });
    }

    // Cloud DTOs intentionally omit desktop record revisions. Rebase every retained CAS
    // token onto its document revision, including the separate assessment version ledger.
    const setupRepo = store.scope<LearningSetup>('learning.setup');
    const setup = p2.snapshot().setup;
    if (docs.profile.revision || setup.completed) setupRepo.put('local', { ...setup, revision: docs.profile.revision, updatedAt: docs.profile.updatedAt ?? '1970-01-01T00:00:00.000Z' });
    store.scope<{ revision: number }>('learning.plan_revision').put('local', { revision: docs.plan.revision });
    const reading = store.scope<ReadingRecord>('learning.core.reading');
    for (const record of reading.all()) reading.put(record.id, { ...record, revision: docs.entityVersions?.reading['reading:'+record.id]??docs.reading.revision });
    store.scope<{ revision: number }>('learning.core.reading-revision').put('local', { revision: docs.reading.revision });
    const attempts = store.scope<CoreAttempt>('learning.core.attempts');
    const assessments = store.scope<{ version: number }>('learning.core.assessment-versions');
    for (const attempt of attempts.all()) {
      const self=docs.entityVersions?.history['assessment:'+attempt.id]??docs.history.revision;
      attempts.put(attempt.id, { ...attempt, reviewRevision:docs.entityVersions?.history['review:'+attempt.id]??docs.history.revision,
        ...(attempt.selfAssessment ? { selfAssessment: { ...attempt.selfAssessment, revision:self } } : {}) });
      assessments.put(attempt.id, { version:self });
    }
    const drafts = store.scope<CoreDraft>('learning.core.drafts');
    for (const draft of drafts.all()) drafts.put(draft.id, { ...draft, revision:docs.entityVersions?.history['draft:'+draft.id]??docs.history.revision });
    const exams = store.scope<CoreExam>('learning.core.exams');
    for (const exam of exams.all()) exams.put(exam.id, { ...exam, revision:docs.entityVersions?.history['exam:'+exam.id]??docs.history.revision });
    store.scope<{ revision: number }>('learning.core.history-revision').put('local', { revision: docs.history.revision });
    return work({ store, learning, p2, core, legacy });
  } catch (error) { return localError(error); }
  finally { core?.close(); store.close(); }
}

function profileDocument(p2: ReturnType<typeof p2Service>) {
  const { profile, setup } = p2.accountSnapshot();
  return accountProfileDocumentSchema.parse({ formatVersion: 1, profile,
    setup: { completed: setup.completed, ...(setup.completed ? { value: setup.value } : {}) } });
}
function historyDocument(core: ReturnType<typeof cpaLearningService>, legacy: ReturnType<typeof questionService>) {
  const history = core.accountHistorySnapshot(), old = legacy.historySnapshot();
  if (history.metadata.excluded.length || history.metadata.activeExams.length || old.excluded.length)
    throw new AccountWebDomainError('CORE_HISTORY_RECORD_INVALID', '学习历史存在不兼容记录，已停止保存，请先核对来源。');
  return accountHistoryDocumentSchema.parse({ ...history.document, legacyAttempts: old.included });
}

export function accountWebSnapshot(docs: AccountWebDocuments) {
  return workspace(docs, ({ learning, p2, core, legacy }) => {
    const snapshot = core.snapshot();
    // The desktop projection omits answers and references, but its rubric points are
    // scoring hints. Hide those too until the corresponding attempt is submitted.
    const questions = snapshot.questions.map(question => ({ ...question,
      parts: question.parts.map(part => ({ ...part, rubric: [] })) }));
    const catalog = { ...snapshot.catalog, books: snapshot.catalog.books.map(({ filename: _filename, ...book }) => book) };
    const p2state = p2.snapshot();
    return {
      runtime: { mode: 'account-web' as const, appVersion: '0.42.0' },
      accountWeb: { versions: { profile: docs.profile.revision, plan: docs.plan.revision, reading: docs.reading.revision, history: docs.history.revision },
        deleted: { profile: docs.profile.deleted, plan: docs.plan.deleted, reading: docs.reading.deleted, history: docs.history.deleted } },
      profile: learning.profile(), tasks: learning.tasks(), questions: publicQuestions(), attempts: legacy.all(),
      learningCore: { ...snapshot, catalog, questions },
      p2: { ...p2state, packs: p2state.packs.map(item => ({ ...item, pack: { ...item.pack, source: { ...item.pack.source, locator: '内置学习材料' } } })) },
      notes: [], providers: [], modelRuns: [],
    };
  });
}

export function accountWebMutate(docs: AccountWebDocuments, request: AccountWebRequest) {
  const domain = accountWebDomainFor(request.path, request.method);
  return workspace(docs, ({ learning, p2, core, legacy }) => {
    const { path, method, body } = request;
    let result: unknown;
    let relatedPlan: ReturnType<typeof accountPlanDocumentSchema.parse> | undefined;
    if (path === '/profile') result = learning.saveProfile(body);
    else if (path === '/learning/enrollment/setup') {
      const value = z.strictObject({ profile: accountProfileDocumentSchema.shape.profile,
        setup: accountProfileDocumentSchema.shape.setup.shape.value.unwrap(), revision: z.number().int().nonnegative() }).parse(body);
      if (value.revision !== p2.snapshot().setup.revision) throw Error('PROFILE_CHANGED');
      result = p2.adoptAccountProfile({ formatVersion: 1, profile: value.profile, setup: { completed: true, value: value.setup } });
    } else if (path === '/learning/enrollment/confirm') {
      const value = z.object({ expectedPlanRevision: z.number().int().nonnegative() }).passthrough().parse(body);
      if (value.expectedPlanRevision !== docs.plan.revision) throw Error('PLAN_CHANGED');
      const { expectedPlanRevision: _revision, ...confirmation } = value;
      result = p2.confirmEnrollment(confirmation);
      relatedPlan = accountPlanDocumentSchema.parse({ formatVersion: 1, systemId: 'CN_CPA', tasks: learning.accountPlanSnapshot().tasks });
    } else if (path === '/learning/enrollment/reset') result = p2.resetEnrollment(body);
    else if (path === '/tasks') result = learning.addTask(body);
    else if (path.startsWith('/tasks/')) {
      const id = z.string().uuid().parse(path.slice('/tasks/'.length));
      if (method === 'PATCH') { const { done } = z.strictObject({ done: z.boolean() }).parse(body); learning.toggleTask(id, done); }
      else learning.deleteTask(id);
      result = { ok: true };
    } else if (path === '/learning/core/plan/apply') result = core.applyPlan(body);
    else if (path === '/attempts') result = legacy.submit(body);
    else if (path === '/learning/core/draft') result = core.saveDraft(body);
    else if (path === '/learning/core/attempts') result = core.submit(body);
    else if (path === '/learning/core/reading') {
      const value = z.strictObject({ bookId: z.string(), chapterId: z.string(), completed: z.boolean(), note: z.literal(''),
        expectedRevision: z.number().int().nonnegative(), allowReferenceYear: z.boolean() }).parse(body);
      result = core.saveReading(value);
    } else if (path === '/review') {
      const value = z.strictObject({ attemptId: z.string().uuid(), reason: z.string().max(2000),
        rating: z.enum(['again', 'hard', 'good', 'easy']), expectedRevision: z.number().int().nonnegative() }).parse(body);
      result = core.review(value.attemptId, { reason: value.reason, rating: value.rating, expectedRevision: value.expectedRevision });
    } else {
      const match = /^\/learning\/core\/attempts\/([0-9a-fA-F-]{36})\/(assessment|review)$/.exec(path)!;
      const id = z.string().uuid().parse(match[1]);
      result = match[2] === 'assessment' ? core.assess(id, body) : core.review(id, body);
    }
    const document = domain === 'profile' ? profileDocument(p2)
      : domain === 'plan' ? accountPlanDocumentSchema.parse({ formatVersion: 1, systemId: 'CN_CPA', tasks: learning.accountPlanSnapshot().tasks })
      : domain === 'reading' ? (() => { const snapshot = core.accountReadingSnapshot();
          if (snapshot.metadata.excluded.length) throw new AccountWebDomainError('CORE_READING_LOCAL_CONFLICT');
          return accountReadingDocumentSchema.parse(snapshot.document); })()
      : historyDocument(core, legacy);
    return { domain, document, result, ...(relatedPlan ? { relatedPlan } : {}) };
  });
}
export function accountWebPreview(docs:AccountWebDocuments,request:AccountWebRequest){
  if(request.path==='/learning/enrollment/preview'&&request.method==='POST')return workspace(docs,({p2})=>p2.previewEnrollment(request.body));
  if(request.path==='/learning/core/exams/preview'&&request.method==='POST')return workspace(docs,({core})=>{const started=core.startExam(request.body);return {publication:core.accountExamPublication(started.exam.id),exam:started.exam};});
  if(request.path!=='/learning/core/plan/preview'||request.method!=='POST')throw new AccountWebDomainError('ACCOUNT_WEB_PATH_UNSUPPORTED');
  return workspace(docs,({core})=>core.previewPlan(request.body));
}
export function accountWebNormalizeExamAnswers(publication:AccountExamPublication,answers:AccountExamState['document']['answers']){
  const empty=()=>({revision:0,deleted:false,document:null,updatedAt:null});
  return workspace({profile:empty(),plan:empty(),reading:empty(),history:empty()},({core})=>core.normalizePublishedExamAnswers(publication,answers));
}
export function accountWebMaterializeExam(history:AccountWebDocuments['history'],state:AccountExamState){
  const empty=()=>({revision:0,deleted:false,document:null,updatedAt:null});
  return workspace({profile:empty(),plan:empty(),reading:empty(),history},({core,legacy})=>{core.applyAccountExamState(state,{origin:'account-web-authority',accountId:'11111111-1111-4111-8111-111111111111',generation:'22222222-2222-4222-8222-222222222222'});return historyDocument(core,legacy);});
}
