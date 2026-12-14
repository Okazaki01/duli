import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import {
  coreQuestionSchema,
  answersSchema,
  corePlanInputSchema,
  coreVersion,
  unitSchema,
  type AnswerValue,
  type CoreAttempt,
  type CoreDraft,
  type CoreExam,
  type CorePlanPreview,
  type CoreQuestion,
  type CoreSnapshot,
  type PublicCoreExam,
  type ReadingRecord,
  type TextbookCatalog,
} from "../../../shared/learning-core";
import type { Profile, Task } from "../../../shared/contracts";
import type { LearningSetup } from "../../../shared/p2-contracts";
import { unitNames } from "../../../shared/p2-contracts";
import type { createStore } from "../../storage";
import rawCatalog from "./textbook-catalog";
import { coreQuestions } from "./question-bank";
import {
  gradeQuestion,
  needsReview,
  normalizeAnswers,
  objectiveTotals,
  publicQuestion,
  selfTotal,
} from "./grading";
import { textbookLibrary } from "./library";
import { historyExchange } from "./history";
import { accountExamPublicationSchema, accountExamStateSchema, type AccountExamState, type AccountExamPublication } from '../../../../../packages/contracts/src/account-exams';
import { accountExamAttemptId } from '../../../../../packages/contracts/src/exam-identity';
import { accountReadingDocumentSchema, readingProgressSchema, type ReadingProgress } from '../../../../../packages/contracts/src/learning-reading';
import { readingSourceMatches, type ReadingCatalog, type ReadingExcluded } from '../../../shared/reading-difference';
function latestAttempts(items: CoreAttempt[]) {
  const map = new Map<string, CoreAttempt>();
  for (const a of [...items].sort((a, b) =>
    a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id),
  ))
    map.set(`${a.question.version}/${a.question.id}`, a);
  return [...map.values()];
}
const hash = (x: unknown) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const date = (t = new Date()) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(t);
const addDays = (d: string, n: number) => {
  const t = new Date(d + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const uuid = z.string().uuid(),
  revision = z.number().int().nonnegative();
const readingSchema = z.strictObject({
  id: z.string().max(250),
  bookId: z.string().max(120),
  chapterId: z.string().max(120),
  sha256: z.string().length(64),
  completed: z.boolean(),
  note: z.string().max(20000),
  revision: z.number().int().positive(),
  updatedAt: z.string().datetime(),
});
const draftSchema = z.strictObject({
  id: z.string().max(250),
  questionId: z.string().max(120),
  version: z.string().max(120),
  answers: answersSchema,
  revision: z.number().int().positive(),
  updatedAt: z.string().datetime(),
});
const gradeSchema = z.strictObject({
  partId: z.string(),
  kind: z.enum(["single", "multiple", "numeric", "written"]),
  score: z.number().nullable(),
  maxScore: z.number().positive(),
  correct: z.boolean().nullable(),
  reference: z.string(),
  rubric: z.array(
    z.strictObject({
      id: z.string(),
      point: z.string(),
      maxScore: z.number().positive(),
    }),
  ),
});
const attemptRecord = z.strictObject({
  id: uuid,
  operationId: z.string().max(200),
  question: coreQuestionSchema,
  answers: answersSchema,
  grades: z.array(gradeSchema),
  objectiveScore: z.number().nonnegative(),
  objectiveMax: z.number().nonnegative(),
  submittedAt: z.string().datetime(),
  selfAssessment: z
    .strictObject({
      scores: z.record(z.string(), z.number().nonnegative()),
      revision: z.number().int().positive(),
      assessedAt: z.string().datetime(),
    })
    .optional(),
  wrongReason: z.string().max(2000).optional(),
  nextReviewDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reviewLevel: z.number().int().min(0).max(10),
  reviewRevision: revision.optional(),
});
const examRecord = z.strictObject({
  id: uuid,
  operationId: uuid,
  unit: unitSchema,
  year: z.number().int(),
  version: z.string(),
  title: z.string().max(200),
  questions: z.array(coreQuestionSchema).min(1).max(100),
  durationMinutes: z.number().int().positive().max(300),
  startedAt: z.string().datetime(),
  deadline: z.string().datetime(),
  status: z.enum(["draft", "submitted", "graded"]),
  answers: z.record(z.string(), answersSchema),
  revision: z.number().int().positive(),
  submittedAt: z.string().datetime().optional(),
  attemptIds: z.array(uuid).max(100),
});
const receiptSchema = z.strictObject({
  id: z.string().regex(/^(practice|exam|plan):[a-fA-F0-9-]{36}$/),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  request: z.unknown().refine((v) => v !== undefined),
  result: z.union([
    z.strictObject({ attemptId: uuid }),
    z.strictObject({ examId: uuid }),
    z.strictObject({
      taskIds: z.array(uuid).max(10000),
      added: z.number().int().nonnegative(),
    }),
  ]),
});
const coreBackupSchema = z.strictObject({
  version: z.literal(1),
  contentVersion: z.literal(coreVersion),
  sourceCatalogVersion: z.string(),
  drafts: z.array(draftSchema).max(10000),
  attempts: z.array(attemptRecord).max(50000),
  reading: z.array(readingSchema).max(10000),
  exams: z.array(examRecord).max(10000),
  operations: z.array(receiptSchema).max(100000),
  omittedAccountExams:z.array(z.strictObject({id:uuid,reason:z.string().max(200)})).optional(),
});
export type CoreBackup = z.infer<typeof coreBackupSchema>;
const durations = {
  accounting: 180,
  audit: 150,
  finance: 150,
  strategy: 120,
  law: 120,
  tax: 120,
  paper1: 210,
  paper2: 210,
};
const ruleUrls = [
  "https://www.cicpa.org.cn/xxfb/tzgg/202603/t20260304_65840.html",
  "https://www.cicpa.org.cn/xxfb/tzgg/202603/W020260304555799366109.pdf",
  "https://www.cicpa.org.cn/xxfb/tzgg/202603/W020260304555799388364.pdf",
];
type Ports = {
  profile(): Profile;
  tasks(): Task[];
  addTask(x: unknown): Task;
  setup(): LearningSetup;
};
export function cpaLearningService(
  store: ReturnType<typeof createStore>,
  ports: Ports,
  options: {
    textbookRoot?: string;
    corpusRoot?: string;
    now?: () => Date;
    backgroundExpiry?: boolean;
  } = {},
) {
  const now = options.now ?? (() => new Date());
  const catalog: TextbookCatalog = JSON.parse(JSON.stringify(rawCatalog));
  const location = store.scope<{ root: string; corpusRoot?: string }>(
    "learning.core.library-location",
  );
  const savedLocation = location.get("local");
  let library = textbookLibrary(
    catalog,
    savedLocation?.root ??
      options.textbookRoot ??
      process.env.DULI_TEXTBOOK_ROOT ??
      resolve(process.env.DULI_WORKSPACE_ROOT ?? process.cwd(), "data/textbooks/2026"),
    savedLocation?.corpusRoot ??
      options.corpusRoot ??
      process.env.DULI_CORPUS_ROOT ??
      resolve(process.env.DULI_WORKSPACE_ROOT ?? process.cwd(), "data/private/cpa-2026"),
  );
  const bank = coreQuestions.map((q) => ({
    ...q,
    references: q.references.map((ref) => ({
      ...ref,
      page:
        catalog.books
          .find((b) => b.id === ref.bookId)
          ?.chapters.find((c) => c.id === ref.chapterId)?.startPage ?? ref.page,
    })),
  }));
  const drafts = store.scope<CoreDraft>("learning.core.drafts"),
    attempts = store.scope<CoreAttempt>("learning.core.attempts"),
    reading = store.scope<ReadingRecord>("learning.core.reading"),
    exams = store.scope<CoreExam>("learning.core.exams");
  const operations = store.scope<z.infer<typeof receiptSchema>>(
    "learning.core.operations",
  );
  const assessmentVersions = store.scope<{ version: number }>('learning.core.assessment-versions');
  const examAuthorities=store.scope<{phase:'PUBLISH_PENDING'|'CONNECTED'|'CANCELLED'|'RESTORED_PAUSED';origin?:string;accountId?:string;generation?:string;cloudRevision?:number}>('learning.core.exam-authorities');
  function assessmentVersion(a: CoreAttempt) {
    const value = assessmentVersions.get(a.id)?.version ?? a.selfAssessment?.revision ?? 0;
    if (!Number.isSafeInteger(value) || value < 0 || (a.selfAssessment && value < a.selfAssessment.revision))
      throw Error('CORE_HISTORY_REVISION_INVALID');
    return value;
  }
  const publicAttempt = (a: CoreAttempt) => ({ ...a, assessmentRevision: assessmentVersion(a) });
  const readingState = store.scope<{ revision: number }>('learning.core.reading-revision');
  function readingRevision() {
    const value = readingState.get('local')?.revision ?? 0;
    if (!Number.isSafeInteger(value) || value < 0) throw Error('CORE_READING_REVISION_INVALID');
    return value;
  }
  function readingChanged() {
    const value = readingRevision() + 1;
    if (!Number.isSafeInteger(value)) throw Error('CORE_READING_REVISION_INVALID');
    readingState.put('local', { revision: value });
    return value;
  }
  function readingCatalog(): ReadingCatalog {
    return { version: catalog.version, year: catalog.year, books: catalog.books.map(book => ({ id: book.id, title: book.title, sha256: book.sha256,
      chapters: book.chapters.map(chapter => ({ id: chapter.id, title: chapter.title })) })) };
  }
  function validReading(record: ReadingRecord, sources: ReadingCatalog) {
    const parsed = readingSchema.safeParse(record);
    if (!parsed.success || !Number.isSafeInteger(record.revision)) return false;
    const progress = readingProgressSchema.safeParse({ id: record.id, bookId: record.bookId, chapterId: record.chapterId, sha256: record.sha256, completed: record.completed });
    return progress.success && readingSourceMatches(progress.data, sources);
  }
  function accountReadingSnapshot() {
    const records: ReadingProgress[] = [], excluded: ReadingExcluded[] = [], stamps: { id: string; revision: number; updatedAt: string }[] = [];
    const sources = readingCatalog(), ids = new Map<string, number>();
    const all = reading.all().filter(record => {
      if (record && typeof record.id === 'string') return true;
      excluded.push({ id: '无法识别的本机记录', reason: '阅读记录格式不兼容' }); return false;
    });
    for (const record of all) ids.set(record.id, (ids.get(record.id) ?? 0) + 1);
    for (const record of all) {
      const keyed = reading.get(record.id);
      const fields = ['id', 'bookId', 'chapterId', 'sha256', 'completed', 'note', 'revision', 'updatedAt'] as const;
      const matchesKey = keyed && fields.every(field => keyed[field] === record[field]);
      if (!validReading(record, sources) || !matchesKey || ids.get(record.id) !== 1) {
        excluded.push({ id: String(record.id), reason: '来源、存储标识或记录格式与当前目录不符' });
        continue;
      }
      records.push({ id: record.id, bookId: record.bookId, chapterId: record.chapterId, sha256: record.sha256, completed: record.completed });
      stamps.push({ id: record.id, revision: record.revision, updatedAt: record.updatedAt });
    }
    records.sort((left, right) => left.id.localeCompare(right.id)); stamps.sort((left, right) => left.id.localeCompare(right.id));
    excluded.sort((left, right) => left.id.localeCompare(right.id));
    return { revision: readingRevision(), document: { formatVersion: 1 as const, systemId: 'CN_CPA' as const, catalogVersion: catalog.version, contentYear: catalog.year, records },
      metadata: { catalog: sources, excluded }, stamps };
  }
  const getQuestion = (id: string, version = coreVersion) => {
    const q = bank.find((q) => q.id === id && q.version === version);
    if (!q) throw Error("CORE_QUESTION_NOT_FOUND");
    return q;
  };
  const key = (q: CoreQuestion) => `${q.version}/${q.id}`;
  const getExam = (id: string) => {
    const e = exams.get(id);
    if (!e) throw Error("CORE_EXAM_NOT_FOUND");
    return e;
  };
  const publicExam = (e: CoreExam): PublicCoreExam => ({
    ...e,
    questions: e.questions.map(publicQuestion),
    ...(examAuthorities.get(e.id)?{authority:examAuthorities.get(e.id)}:{}),
  });
  function publicationQuestions(p:AccountExamPublication){
    const questions=p.questions.map(ref=>{const question=getQuestion(ref.id,ref.version);if(hash(question)!==ref.sha256)throw Error('CORE_HISTORY_QUESTION_MISMATCH');return question;});
    const request=JSON.parse(p.creation.requestJson);
    if(questions.some(question=>question.unit!==p.unit||question.year!==p.year||question.version!==p.version)||p.durationMinutes>durations[p.unit]||
      hash(request)!==p.creation.requestHash||request.operationId!==p.operationId||request.unit!==p.unit||request.year!==p.year||(request.durationMinutes??durations[p.unit])!==p.durationMinutes)throw Error('CORE_HISTORY_QUESTION_MISMATCH');
    return questions;
  }
  function allowYear(year: number, allow: boolean) {
    if (year !== 2026) throw Error("CORE_YEAR_UNAVAILABLE");
    if (year !== ports.profile().targetYear && !allow)
      throw Error("CORE_REFERENCE_YEAR_ACK_REQUIRED");
  }
  function replay<T>(
    id: string,
    input: unknown,
    operation: () => T,
  ): T & { reused: boolean } {
    if (input === undefined) throw Error("INVALID_INPUT");
    const digest = hash(input),
      old = operations.get(id);
    if (old) {
      if (old.requestHash !== digest) throw Error("IDEMPOTENCY_CONFLICT");
      const result = old.result;
      const value =
        "attemptId" in result
          ? { attempt: attempts.get(result.attemptId) ? publicAttempt(attempts.get(result.attemptId)!) : undefined }
          : "examId" in result
            ? { exam: publicExam(getExam(result.examId)) }
            : result;
      return { ...value, reused: true } as unknown as T & { reused: boolean };
    }
    const result = operation() as any;
    const compact =
      "attempt" in result
        ? { attemptId: result.attempt.id }
        : "exam" in result
          ? { examId: result.exam.id }
          : result;
    operations.put(id, {
      id,
      requestHash: digest,
      request: input,
      result: compact,
    });
    return { ...result, reused: false };
  }
  function makeAttempt(
    q: CoreQuestion,
    answers: Record<string, AnswerValue>,
    operationId: string,
  ): CoreAttempt {
    const valid = normalizeAnswers(q, answers),
      grades = gradeQuestion(q, valid);
    return {
      id: randomUUID(),
      operationId,
      question: structuredClone(q),
      answers: valid,
      grades,
      ...objectiveTotals(grades),
      submittedAt: now().toISOString(),
      nextReviewDate: date(now()),
      reviewLevel: 0,
    };
  }
  function assessment(q: CoreQuestion, scores: Record<string, number>) {
    const criteria = q.parts
      .filter((p) => p.kind === "written")
      .flatMap((p) =>
        p.rubric.map((r) => ({ key: `${p.id}/${r.id}`, max: r.maxScore })),
      );
    if (
      Object.keys(scores).length !== criteria.length ||
      criteria.some(
        (c) =>
          !Number.isFinite(scores[c.key]) ||
          scores[c.key] < 0 ||
          scores[c.key] > c.max,
      ) ||
      Object.keys(scores).some((k) => !criteria.some((c) => c.key === k))
    )
      throw Error("SELF_ASSESSMENT_INVALID");
    return scores;
  }
  function seal(e: CoreExam) {
    if(examAuthorities.get(e.id))throw Error('CORE_EXAM_ACCOUNT_MANAGED');
    if (e.status !== "draft") return e;
    const attemptIds: string[] = [];
    for (const q of e.questions) {
      const a = makeAttempt(q, e.answers[q.id] ?? {}, `exam:${e.id}:${q.id}`);
      attempts.put(a.id, a);
      attemptIds.push(a.id);
    }
    const saved: CoreExam = {
      ...e,
      status: "submitted",
      submittedAt: now().toISOString(),
      attemptIds,
      revision: e.revision + 1,
    };
    exams.put(saved.id, saved);
    return saved;
  }
  function reconcileExpired() {
    const time = now().valueOf(),
      expired = exams
        .all()
        .filter((e) => e.status === "draft" && !examAuthorities.get(e.id) && Date.parse(e.deadline) <= time);
    if (!expired.length) return;
    store.transaction(() => {
      for (const item of expired) {
        const current = getExam(item.id);
        if (current.status === "draft" && Date.parse(current.deadline) <= time)
          seal(current);
      }
    });
  }
  let timingWarning: string | undefined;
  function checkExpiry() {
    try {
      reconcileExpired();
      timingWarning = undefined;
    } catch {
      timingWarning =
        "部分到期答卷尚未完成封卷，请保留已保存数据并重试；未将此状态报告为已交卷。";
    }
  }
  const expiryTimer = options.backgroundExpiry
    ? setInterval(checkExpiry, 1000)
    : undefined;
  expiryTimer?.unref();
  checkExpiry();
  function plan(input: unknown): CorePlanPreview {
    const v = corePlanInputSchema.parse(input);
    allowYear(v.contentYear, v.allowReferenceYear);
    const setup = ports.setup(),
      constraints = setup.completed ? setup.value : undefined;
    const tasks = ports.tasks(),
      saved = reading.all(),
      allAttempts = attempts.all(),
      items: CorePlanPreview["items"] = [],
      notices = [
        "零基础默认基线，结合已确认时间约束与真实学习记录调整；不调用模型、不推断通过率。",
        "本计划最多90天，只新增待办，不删除或改写原计划；后续Agent提案仍须预览确认。",
      ];
    if (v.contentYear !== ports.profile().targetYear)
      notices.push(
        `目标${ports.profile().targetYear}与内容${v.contentYear}分开；本次明确以2026资料作基础参考，未来年度规则待核验。`,
      );
    const passed = new Set(
        constraints?.passedSubjects.map((p) => p.subject) ?? [],
      ),
      units = v.units.filter((u) => !passed.has(u as any));
    if (!units.length)
      notices.push("所选科目均已标记通过，未新增专业科目学习任务。");
    const queues = new Map<
      string,
      {
        title: string;
        chapterId?: string;
        questionId?: string;
        minutes: number;
        reason: string;
      }[]
    >();
    for (const unit of units) {
      const b = catalog.books.find((b) => b.id === unit);
      const queue: {
        title: string;
        chapterId?: string;
        questionId?: string;
        minutes: number;
        reason: string;
      }[] = [];
      if (b) {
        for (const chapter of b.chapters) {
          if (
            saved.some(
              (r) =>
                r.bookId === b.id &&
                r.sha256 === b.sha256 &&
                r.chapterId === chapter.id &&
                r.completed,
            )
          )
            continue;
          const count = Math.max(1, Math.ceil(chapter.estimatedMinutes / 25));
          for (let n = 0; n < count; n++)
            queue.push({
              title: `${chapter.title} · 阅读${n + 1}/${count}`,
              chapterId: chapter.id,
              minutes: Math.min(25, chapter.estimatedMinutes - n * 25),
              reason: `零基础按章节依赖顺序阅读${b.title}，PDF ${chapter.startPage}–${chapter.endPage}页；${chapter.goals[0] ?? "先建立概念，再应用与复盘"}。`,
            });
        }
      } else {
        for (const q of bank.filter((q) => q.unit === unit))
          queue.push({
            title: q.title,
            questionId: q.id,
            minutes: 40,
            reason: "综合双卷按跨科材料分步作答；评分为参考自评。",
          });
      }
      queues.set(unit, queue);
    }
    const usedReview = new Set<string>();
    for (let i = 0; i < v.days; i++) {
      const dueDate = addDays(v.startDate, i),
        dow = new Date(dueDate + "T00:00:00Z").getUTCDay();
      if (
        constraints?.unavailableWeekdays.includes(dow) ||
        (constraints?.examDate && dueDate > constraints.examDate)
      )
        continue;
      let left =
        (constraints
          ? dow === 0 || dow === 6
            ? constraints.weekendMinutes
            : constraints.weekdayMinutes
          : ports.profile().dailyMinutes) -
        tasks
          .filter((t) => t.dueDate === dueDate)
          .reduce((n, t) => n + t.minutes, 0);
      if (left <= 0 || !units.length) continue;
      const unit = units[i % units.length];
      const due = latestAttempts(allAttempts)
        .filter(
          (a) =>
            a.question.unit === unit &&
            needsReview(a) &&
            a.nextReviewDate <= dueDate &&
            !usedReview.has(a.id),
        )
        .sort((a, b) => a.nextReviewDate.localeCompare(b.nextReviewDate))[0];
      if (due && left >= 10) {
        const title = `[复习] ${due.question.title}`.slice(0, 120);
        if (!tasks.some((t) => t.title === title && t.dueDate === dueDate)) {
          items.push({
            key: `${dueDate}:review:${due.id}`,
            title,
            subject: unit,
            minutes: 10,
            dueDate,
            questionId: due.question.id,
            phase: "review",
            reason: due.wrongReason
              ? `上次记录错因：${due.wrongReason}；按间隔复习安排。`
              : "来自实际作答或待自评的材料，优先回顾；不据此认定掌握度。",
          });
          left -= 10;
        }
        usedReview.add(due.id);
      }
      const queue = queues.get(unit)!;
      let slot = 0;
      while (left > 0 && slot < 4) {
        const item = queue.shift();
        if (!item) break;
        const phase =
          i < v.days * 0.65
            ? "foundation"
            : i < v.days * 0.85
              ? "consolidation"
              : "exam";
        const title =
          `[${phase === "foundation" ? "基础" : phase === "consolidation" ? "巩固" : "综合"}] ${unitNames[unit]} · ${item.title}`.slice(
            0,
            120,
          );
        const minutes = Math.min(item.minutes, left);
        if (
          !tasks.some(
            (t) =>
              t.dueDate === dueDate && t.subject === unit && t.title === title,
          )
        )
          items.push({
            key: `${dueDate}:${unit}:${item.chapterId ?? item.questionId}:${hash(item.title).slice(0, 12)}`,
            title,
            subject: unit,
            minutes,
            dueDate,
            chapterId: item.chapterId,
            questionId: item.questionId,
            phase,
            reason: item.reason + ` 当日已扣除既有待办，安排${minutes}分钟。`,
          });
        if (minutes < item.minutes)
          queue.unshift({
            ...item,
            minutes: item.minutes - minutes,
            title: item.title + "续",
          });
        left -= minutes;
        slot++;
      }
    }
    if ([...queues.values()].some((q) => q.length))
      notices.push(
        "当前时间预算不能覆盖全部教材；保留后续章节，完成本阶段后再预览，不伪造全科完成日期。",
      );
    return {
      input: v,
      items,
      notices,
      algorithmVersion: "zero-base-v1",
      fingerprint: hash({
        v,
        tasks,
        setup,
        reading: saved,
        attempts: allAttempts.map((a) => ({
          id: a.id,
          next: a.nextReviewDate,
          reason: a.wrongReason,
          level: a.reviewLevel,
        })),
        profile: ports.profile(),
        items,
      }),
    };
  }
  function exportData(): CoreBackup {
    const allExams=exams.all(),omitted=allExams.filter(exam=>exam.status==='draft'&&examAuthorities.get(exam.id)),omittedOps=new Set(omitted.map(exam=>'exam:'+exam.operationId));
    return {
      version: 1,
      contentVersion: coreVersion,
      sourceCatalogVersion: catalog.version,
      drafts: drafts.all(),
      attempts: attempts.all() as any,
      reading: reading.all(),
      exams: allExams.filter(exam=>!omitted.some(item=>item.id===exam.id)),
      operations: operations.all().filter(operation=>!omittedOps.has(operation.id)),
      omittedAccountExams:omitted.map(exam=>({id:exam.id,reason:'账号接续或已恢复的未交卷场次需单独认领，不包含可执行副本。'})),
    };
  }
  const history = historyExchange(store, bank, {
    validateBackup: (input): CoreBackup => service.validateImport(input),
    assessment, schemas: { attempt: attemptRecord, draft: draftSchema, exam: examRecord, receipt: receiptSchema },
    catalogVersion: catalog.version, durations,isHiddenActive:id=>examAuthorities.get(id)?.phase==='CANCELLED',
  });
  const service = {
    normalizePublishedExamAnswers(input:unknown,answers:Record<string,Record<string,AnswerValue>>){const publication=accountExamPublicationSchema.parse(input),questions=publicationQuestions(publication);if(Object.keys(answers).some(id=>!questions.some(question=>question.id===id)))throw Error('ANSWER_PART_UNKNOWN');return Object.fromEntries(questions.map(question=>[question.id,normalizeAnswers(question,answers[question.id]??{})]));},
    assertAccountExamBinding(id:string,binding:{origin:string;accountId:string;generation:string}){const authority=examAuthorities.get(id);if(!authority||authority.origin!==binding.origin||authority.accountId!==binding.accountId)throw Error('CORE_EXAM_ACCOUNT_CHANGED');if(authority.generation!==binding.generation)throw Error('CORE_EXAM_RECOVERY_REQUIRED');return authority;},
    accountExamPublication(id:string):AccountExamPublication{
      const exam=getExam(id);
      if(exam.status!=='draft'||examAuthorities.get(id))throw Error('CORE_EXAM_ACCOUNT_MANAGED');
      const creation=operations.get('exam:'+exam.operationId);if(!creation||!('examId'in creation.result)||creation.result.examId!==id)throw Error('CORE_HISTORY_LINK_INVALID');
      for(const question of exam.questions)if(hash(getQuestion(question.id,question.version))!==hash(question))throw Error('CORE_HISTORY_QUESTION_MISMATCH');
      const {revision:_revision,submittedAt:_submittedAt,...fields}=exam;
      const {request,...creationFields}=creation;
      const publication=accountExamPublicationSchema.parse({...fields,questions:exam.questions.map(question=>({id:question.id,version:question.version,sha256:hash(question)})),creation:{...creationFields,requestJson:JSON.stringify(request)}});publicationQuestions(publication);return publication;
    },
    freezeAccountExam(id:string,binding:{origin:string;accountId:string;generation:string}){
      const exam=getExam(id),old=examAuthorities.get(id);if(exam.status!=='draft'||old)throw Error('CORE_EXAM_ACCOUNT_MANAGED');
      examAuthorities.put(id,{...binding,phase:'PUBLISH_PENDING',cloudRevision:0});return publicExam(exam);
    },
    pauseRejectedAccountExam(id:string,binding:{origin:string;accountId:string;generation:string}){
      const authority=service.assertAccountExamBinding(id,binding);
      if(authority.phase!=='PUBLISH_PENDING')throw Error('CORE_EXAM_ACCOUNT_MANAGED');
      examAuthorities.put(id,{...authority,phase:'RESTORED_PAUSED'});
      return publicExam(getExam(id));
    },
    applyAccountExamState(input:unknown,binding:{origin:string;accountId:string;generation:string}){
      const state=accountExamStateSchema.parse(input),p=state.document.publication;
      return store.transaction(()=>{
        if(state.id!==p.id)throw Error('CORE_HISTORY_LINK_INVALID');
        const authority=examAuthorities.get(state.id),old=exams.get(state.id);
        if(old!==undefined&&!examRecord.safeParse(old).success)throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        if(authority&&authority.phase!=='RESTORED_PAUSED'&&(authority.origin!==binding.origin||authority.accountId!==binding.accountId))throw Error('CORE_EXAM_ACCOUNT_CHANGED');
        if(authority?.generation===binding.generation&&(authority.cloudRevision??0)>state.revision)throw Error('CORE_EXAM_RECOVERY_REQUIRED');
        if(state.document.status==='deleted'){
          if(old&&authority)examAuthorities.put(state.id,{...binding,phase:old.status==='draft'?'RESTORED_PAUSED':'CONNECTED',cloudRevision:state.revision});
          return old?publicExam(old):{id:state.id,deleted:true};
        }
        const questions=publicationQuestions(p);
        const raw=JSON.parse(p.creation.requestJson);if(hash(raw)!==p.creation.requestHash)throw Error('CORE_HISTORY_LINK_INVALID');
        const oldCreation=operations.get(p.creation.id);
        if(oldCreation!==undefined&&(!receiptSchema.safeParse(oldCreation).success||oldCreation.id!==p.creation.id||oldCreation.requestHash!==p.creation.requestHash||hash(oldCreation.request)!==p.creation.requestHash||hash(oldCreation.result)!==hash(p.creation.result)))throw Error('CORE_HISTORY_LOCAL_CONFLICT');
        if(old&&(hash({id:old.id,operationId:old.operationId,unit:old.unit,year:old.year,version:old.version,title:old.title,questions:old.questions,durationMinutes:old.durationMinutes,startedAt:old.startedAt,deadline:old.deadline})!==hash({id:p.id,operationId:p.operationId,unit:p.unit,year:p.year,version:p.version,title:p.title,questions,durationMinutes:p.durationMinutes,startedAt:p.startedAt,deadline:p.deadline})))throw Error('CORE_HISTORY_IMMUTABLE_CONFLICT');
        if(old?.status!=='draft'&&old&&state.document.status!=='submitted')throw Error('CORE_HISTORY_IMMUTABLE_CONFLICT');
        const answers=Object.fromEntries(questions.map(question=>[question.id,normalizeAnswers(question,state.document.answers[question.id]??{})]));
        const ids=state.document.status==='submitted'?questions.map(question=>accountExamAttemptId(p.id,question.version,question.id)):[];
        if(hash(ids)!==hash(state.document.attemptIds))throw Error('CORE_HISTORY_LINK_INVALID');
        if(old&&old.status!=='draft'&&(hash(old.answers)!==hash(answers)||hash(old.attemptIds)!==hash(ids)||old.submittedAt!==state.document.submittedAt))throw Error('CORE_HISTORY_IMMUTABLE_CONFLICT');
        const materialized:CoreAttempt[]=[];
        if(state.document.status==='submitted')for(const[index,question]of questions.entries()){
          const grades=gradeQuestion(question,answers[question.id]),attempt:CoreAttempt={id:ids[index],operationId:'exam:'+p.id+':'+question.id,question:structuredClone(question),answers:answers[question.id],grades,...objectiveTotals(grades),submittedAt:state.document.submittedAt!,reviewLevel:0,nextReviewDate:date(new Date(state.document.submittedAt!))};
          const existing=attempts.get(attempt.id);
          if(existing!==undefined&&!attemptRecord.safeParse(existing).success)throw Error('CORE_HISTORY_LOCAL_CONFLICT');
          if(existing&&(existing.operationId!==attempt.operationId||hash(existing.question)!==hash(attempt.question)||hash(existing.answers)!==hash(attempt.answers)||existing.submittedAt!==attempt.submittedAt))throw Error('CORE_HISTORY_IMMUTABLE_CONFLICT');
          if(attempts.all().some(item=>item.operationId===attempt.operationId&&item.id!==attempt.id))throw Error('CORE_HISTORY_LOCAL_CONFLICT');
          materialized.push(existing??attempt);
        }
        if(authority?.generation&&authority.generation!==binding.generation&&old)store.scope('learning.core.exam-recovery-archive').put(state.id+'|'+authority.generation,{exam:old,authority,at:now().toISOString()});
        const revision=(old?.revision??0)+1;if(!Number.isSafeInteger(revision))throw Error('CORE_HISTORY_REVISION_INVALID');
        const exam:CoreExam={...p,questions:structuredClone(questions),status:state.document.status==='submitted'?(old?.status==='graded'?'graded':'submitted'):'draft',answers,attemptIds:ids,revision,...(state.document.submittedAt?{submittedAt:state.document.submittedAt}:{})};
        delete (exam as CoreExam&{creation?:unknown}).creation;
        exams.put(exam.id,exam);for(const attempt of materialized)if(!attempts.get(attempt.id))attempts.put(attempt.id,attempt);
        if(!oldCreation)operations.put(p.creation.id,{id:p.creation.id,requestHash:p.creation.requestHash,request:raw,result:p.creation.result});
        examAuthorities.put(exam.id,{...binding,phase:state.document.status==='cancelled'?'CANCELLED':'CONNECTED',cloudRevision:state.revision});
        return publicExam(exam);
      });
    },
    restartRestoredExam(id:string,input:unknown){
      const value=z.strictObject({operationId:uuid,allowReferenceYear:z.boolean(),confirmNewTimer:z.literal(true)}).parse(input),old=getExam(id);
      if(examAuthorities.get(id)?.phase!=='RESTORED_PAUSED')throw Error('CORE_EXAM_ACCOUNT_MANAGED');
      return store.transaction(()=>{const result=service.startExam({unit:old.unit,year:old.year,durationMinutes:old.durationMinutes,operationId:value.operationId,allowReferenceYear:value.allowReferenceYear});service.saveExam(result.exam.id,{answers:old.answers,expectedRevision:result.exam.revision});return {exam:publicExam(getExam(result.exam.id))};});
    },
    ...history,
    accountReadingSnapshot,
    adoptAccountReading(input: unknown) {
      const document = accountReadingDocumentSchema.parse(input);
      return store.transaction(() => {
        const sources = readingCatalog();
        if (document.catalogVersion !== catalog.version || document.contentYear !== catalog.year || document.records.some(record => !readingSourceMatches(record, sources)))
          throw Error('CORE_READING_SOURCE_MISMATCH');
        const excludedIds = new Set(accountReadingSnapshot().metadata.excluded.map(record => record.id));
        for (const record of document.records) {
          const old = reading.get(record.id);
          if (excludedIds.has(record.id) || (old !== undefined && (!validReading(old, sources) || old.id !== record.id || old.bookId !== record.bookId))) throw Error('CORE_READING_LOCAL_CONFLICT');
          if (old && !Number.isSafeInteger(old.revision + 1)) throw Error('CORE_READING_REVISION_INVALID');
        }
        for (const record of document.records) {
          const old = reading.get(record.id);
          reading.put(record.id, { ...record, note: old?.note ?? '', revision: (old?.revision ?? 0) + 1, updatedAt: now().toISOString() });
        }
        return { revision: document.records.length ? readingChanged() : readingRevision() };
      });
    },
    sourceLocation(){return location.get('local')??{root:options.textbookRoot??process.env.DULI_TEXTBOOK_ROOT??resolve(process.env.DULI_WORKSPACE_ROOT ?? process.cwd(), 'data/textbooks/2026'),corpusRoot:options.corpusRoot??process.env.DULI_CORPUS_ROOT??resolve(process.env.DULI_WORKSPACE_ROOT ?? process.cwd(), 'data/private/cpa-2026')};},
    get sourceCatalog(): TextbookCatalog { return catalog; },
    sourceBinding(){return hash({catalogVersion:catalog.version,location:location.get('local')??{root:options.textbookRoot??process.env.DULI_TEXTBOOK_ROOT??resolve(process.env.DULI_WORKSPACE_ROOT ?? process.cwd(), 'data/textbooks/2026'),corpusRoot:options.corpusRoot??process.env.DULI_CORPUS_ROOT??resolve(process.env.DULI_WORKSPACE_ROOT ?? process.cwd(), 'data/private/cpa-2026')}});},
    close() {
      clearInterval(expiryTimer);
    },
    get library() {
      return library;
    },
    connectLibrary(input: unknown) {
      const v = z
        .strictObject({
          root: z.string().min(1).max(1024),
          corpusRoot: z.string().max(1024).optional(),
          acknowledgeLocal: z.literal(true),
        })
        .parse(input);
      for (const p of [v.root, v.corpusRoot].filter(Boolean) as string[])
        if (!isAbsolute(p) || /^(\\\\|\/\/)/.test(p) || p.includes("://"))
          throw Error("TEXTBOOK_LOCAL_PATH_REQUIRED");
      const next = textbookLibrary(catalog, v.root, v.corpusRoot);
      for (const b of catalog.books) next.path(b.id);
      location.put("local", {
        root: resolve(v.root),
        corpusRoot: v.corpusRoot ? resolve(v.corpusRoot) : undefined,
      });
      library = next;
      return library.status();
    },
    snapshot(): CoreSnapshot {
      checkExpiry();
      const all = attempts.all().map(publicAttempt),
        reads = reading.all();
      return {
        timingWarning,
        version: coreVersion,
        year: 2026,
        catalog,
        library: library.status(),
        questions: bank.map(publicQuestion),
        drafts: drafts.all(),
        attempts: all,
        reviewQueue: latestAttempts(all)
          .filter(needsReview)
          .sort((a, b) => a.nextReviewDate.localeCompare(b.nextReviewDate)),
        reading: reads,
        exams: exams.all().filter(exam=>examAuthorities.get(exam.id)?.phase!=='CANCELLED').map(publicExam),
        baseline: {
          foundation: "new",
          mode: "default-with-user-overrides",
          notice:
            "零基础初始内容是可修改基线；后续Agent定制化只提交建议，不覆盖已发生的作答与笔记。",
        },
        examRules: {
          year: 2026,
          sourceUrls: ruleUrls,
          durations,
          notice:
            "时长和双卷范围依据2026官方大纲；内置为原创范围演练，题量与分值分布不等同官方整卷。主观分数为用户参考自评，非AI自动评阅。",
        },
        statistics: {
          byUnit: [
            ...new Set(
              all.map(
                (a) =>
                  `${a.question.unit}|${a.question.year}|${a.question.version}`,
              ),
            ),
            ...catalog.books.map((b) => `${b.id}|2026|${coreVersion}`),
          ]
            .filter((v, i, a) => a.indexOf(v) === i)
            .map((group) => {
              const [unit, year, version] = group.split("|"),
                values = all.filter(
                  (a) =>
                    a.question.unit === unit &&
                    a.question.year === Number(year) &&
                    a.question.version === version,
                ),
                b = catalog.books.find((b) => b.id === unit),
                self = values.filter((a) => a.selfAssessment);
              return {
                unit,
                year: Number(year),
                version,
                attempts: values.length,
                uniqueQuestions: new Set(values.map((a) => a.question.id)).size,
                objectiveScore: values.reduce(
                  (n, a) => n + a.objectiveScore,
                  0,
                ),
                objectiveMax: values.reduce((n, a) => n + a.objectiveMax, 0),
                referenceSelfScore: self.length
                  ? self.reduce((n, a) => n + (selfTotal(a) ?? 0), 0)
                  : null,
                readChapters: reads.filter(
                  (r) =>
                    r.bookId === unit && r.completed && r.sha256 === b?.sha256,
                ).length,
                totalChapters: b?.chapters.length ?? 0,
              };
            }),
          dueReviews: latestAttempts(all).filter(
            (a) => needsReview(a) && a.nextReviewDate <= date(now()),
          ).length,
          notice:
            "按作答快照的科目、年度和内容版本重建；客观得分与主观参考自评分开。样本数量不代表掌握度或通过率。",
        },
      };
    },
    saveDraft(input: unknown) {
      const v = z
          .strictObject({
            questionId: z.string(),
            version: z.string(),
            answers: answersSchema,
            expectedRevision: revision,
          })
          .parse(input),
        q = getQuestion(v.questionId, v.version);
      return store.transaction(() => {
        const old = drafts.get(key(q));
        if ((old?.revision ?? 0) !== v.expectedRevision)
          throw Error("CORE_DRAFT_CHANGED");
        const record = {
          id: key(q),
          questionId: q.id,
          version: q.version,
          answers: normalizeAnswers(q, v.answers),
          revision: (old?.revision ?? 0) + 1,
          updatedAt: now().toISOString(),
        };
        drafts.put(record.id, record);
        return record;
      });
    },
    submit(input: unknown) {
      const v = z
          .strictObject({
            questionId: z.string(),
            version: z.string(),
            answers: answersSchema,
            operationId: uuid,
            allowReferenceYear: z.boolean(),
            expectedDraftRevision: revision.optional(),
          })
          .parse(input),
        q = getQuestion(v.questionId, v.version);
      allowYear(q.year, v.allowReferenceYear);
      return store.transaction(() =>
        replay("practice:" + v.operationId, v, () => {
          if (
            v.expectedDraftRevision !== undefined &&
            (drafts.get(key(q))?.revision ?? 0) !== v.expectedDraftRevision
          )
            throw Error("CORE_DRAFT_CHANGED");
          const a = makeAttempt(q, v.answers, v.operationId);
          attempts.put(a.id, a);
          return { attempt: publicAttempt(a) };
        }),
      );
    },
    assess(id: string, input: unknown) {
      const v = z
        .strictObject({
          scores: z.record(z.string(), z.number()),
          expectedRevision: revision,
        })
        .parse(input);
      return store.transaction(() => {
        const a = attempts.get(id);
        if (!a) throw Error("CORE_ATTEMPT_NOT_FOUND");
        if (assessmentVersion(a) !== v.expectedRevision)
          throw Error("CORE_ASSESSMENT_CHANGED");
        if (!Number.isSafeInteger(v.expectedRevision + 1)) throw Error('CORE_HISTORY_REVISION_INVALID');
        const value = {
          ...a,
          selfAssessment: {
            scores: assessment(a.question, v.scores),
            revision: v.expectedRevision + 1,
            assessedAt: now().toISOString(),
          },
        };
        attempts.put(id, value);
        assessmentVersions.put(id, { version: v.expectedRevision + 1 });
        return publicAttempt(value);
      });
    },
    review(id: string, input: unknown) {
      const v = z
        .strictObject({
          reason: z.string().max(2000),
          rating: z.enum(["again", "hard", "good", "easy"]),
          expectedRevision: revision,
        })
        .parse(input);
      return store.transaction(() => {
        const a = attempts.get(id) as
          (CoreAttempt & { reviewRevision?: number }) | undefined;
        if (!a) throw Error("CORE_ATTEMPT_NOT_FOUND");
        if ((a.reviewRevision ?? 0) !== v.expectedRevision)
          throw Error("CORE_REVIEW_CHANGED");
        const level =
            v.rating === "again" ? 0 : Math.min(10, a.reviewLevel + 1),
          days =
            v.rating === "again"
              ? 1
              : v.rating === "hard"
                ? 2
                : v.rating === "easy"
                  ? Math.min(60, 7 * (level + 1))
                  : [3, 7, 14, 30, 60][Math.min(4, level - 1)];
        const value = {
          ...a,
          wrongReason: v.reason,
          reviewLevel: level,
          nextReviewDate: addDays(date(now()), days),
          reviewRevision: v.expectedRevision + 1,
        };
        attempts.put(id, value);
        return publicAttempt(value);
      });
    },
    saveReading(input: unknown) {
      const v = z
        .strictObject({
          bookId: z.string(),
          chapterId: z.string(),
          completed: z.boolean(),
          note: z.string().max(20000),
          expectedRevision: revision,
          allowReferenceYear: z.boolean(),
        })
        .parse(input);
      allowYear(2026, v.allowReferenceYear);
      const b = library.book(v.bookId);
      if (!b.chapters.some((c) => c.id === v.chapterId))
        throw Error("TEXTBOOK_CHAPTER_NOT_FOUND");
      const id = `${b.sha256}/${v.chapterId}`;
      return store.transaction(() => {
        const old = reading.get(id);
        if ((old?.revision ?? 0) !== v.expectedRevision)
          throw Error("CORE_READING_CHANGED");
        const value = {
          id,
          bookId: b.id,
          sha256: b.sha256,
          chapterId: v.chapterId,
          completed: v.completed,
          note: v.note,
          revision: (old?.revision ?? 0) + 1,
          updatedAt: now().toISOString(),
        };
        reading.put(id, value);
        if (!Number.isSafeInteger(value.revision)) throw Error('CORE_READING_REVISION_INVALID');
        readingChanged();
        return value;
      });
    },
    previewPlan: plan,
    applyPlan(input: unknown) {
      const v = z
        .strictObject({
          input: corePlanInputSchema,
          fingerprint: z.string().length(64),
          operationId: uuid,
        })
        .parse(input);
      return store.transaction(() =>
        replay("plan:" + v.operationId, v, () => {
          const p = plan(v.input);
          if (p.fingerprint !== v.fingerprint) throw Error("PLAN_CHANGED");
          const taskIds = p.items.map(
            (i) =>
              ports.addTask({
                title: i.title,
                subject: i.subject,
                minutes: i.minutes,
                dueDate: i.dueDate,
              }).id,
          );
          return { taskIds, added: taskIds.length };
        }),
      );
    },
    startExam(input: unknown) {
      const v = z
        .strictObject({
          unit: unitSchema,
          year: z.number().int(),
          durationMinutes: z.number().int().min(1).max(300).optional(),
          operationId: uuid,
          allowReferenceYear: z.boolean(),
        })
        .parse(input);
      allowYear(v.year, v.allowReferenceYear);
      if (v.durationMinutes && v.durationMinutes > durations[v.unit])
        throw Error("CORE_EXAM_DURATION_INVALID");
      return store.transaction(() =>
        replay("exam:" + v.operationId, v, () => {
          const questions = bank.filter(
            (q) => q.unit === v.unit && q.year === v.year,
          );
          if (!questions.length) throw Error("CORE_YEAR_UNAVAILABLE");
          const durationMinutes = v.durationMinutes ?? durations[v.unit],
            startedAt = now(),
            e: CoreExam = {
              id: randomUUID(),
              operationId: v.operationId,
              unit: v.unit,
              year: v.year,
              version: coreVersion,
              title: `${unitNames[v.unit]} · ${durationMinutes === durations[v.unit] ? "按年度标准时长的范围演练" : "自定短时演练"}（非完整官方卷）`,
              questions: structuredClone(questions),
              durationMinutes,
              startedAt: startedAt.toISOString(),
              deadline: new Date(
                startedAt.valueOf() + durationMinutes * 60000,
              ).toISOString(),
              status: "draft",
              answers: {},
              revision: 1,
              attemptIds: [],
            };
          exams.put(e.id, e);
          return { exam: publicExam(e) };
        }),
      );
    },
    saveExam(id: string, input: unknown) {
      if(examAuthorities.get(id))throw Error('CORE_EXAM_ACCOUNT_MANAGED');
      const v = z
        .strictObject({
          answers: z.record(z.string(), answersSchema),
          expectedRevision: revision,
        })
        .parse(input);
      return store.transaction(() => {
        const e = getExam(id);
        if (e.status !== "draft") throw Error("CORE_EXAM_SUBMITTED");
        if (now().valueOf() >= Date.parse(e.deadline))
          return { exam: publicExam(seal(e)), expired: true };
        if (e.revision !== v.expectedRevision) throw Error("CORE_EXAM_CHANGED");
        if (
          Object.keys(v.answers).some(
            (id) => !e.questions.some((q) => q.id === id),
          )
        )
          throw Error("ANSWER_PART_UNKNOWN");
        const answers = Object.fromEntries(
          e.questions.map((q) => [
            q.id,
            normalizeAnswers(q, v.answers[q.id] ?? {}),
          ]),
        );
        const value = { ...e, answers, revision: e.revision + 1 };
        exams.put(id, value);
        return { exam: publicExam(value), expired: false };
      });
    },
    submitExam(id: string, input: unknown) {
      if(examAuthorities.get(id)&&getExam(id).status==='draft')throw Error('CORE_EXAM_ACCOUNT_MANAGED');
      const v = z.strictObject({ expectedRevision: revision }).parse(input);
      return store.transaction(() => {
        const e = getExam(id);
        if (e.status !== "draft") return { exam: publicExam(e), reused: true };
        if (e.revision !== v.expectedRevision) throw Error("CORE_EXAM_CHANGED");
        return { exam: publicExam(seal(e)), reused: false };
      });
    },
    gradeExam(id: string) {
      return store.transaction(() => {
        const e = getExam(id);
        if (e.status === "draft") throw Error("CORE_EXAM_NOT_SUBMITTED");
        if (
          e.attemptIds.some((id) => {
            const a = attempts.get(id)!;
            return (
              a.grades.some((g) => g.kind === "written") && !a.selfAssessment
            );
          })
        )
          throw Error("CORE_EXAM_ASSESSMENT_REQUIRED");
        const next = {
          ...e,
          status: "graded" as const,
          revision: e.revision + 1,
        };
        exams.put(id, next);
        return publicExam(next);
      });
    },
    agentContext() {
      return {
        schemaVersion: 1,
        profile: ports.profile(),
        setup: ports.setup(),
        baseline: { foundation: "new", canOverride: true },
        content: {
          year: 2026,
          version: coreVersion,
          catalogVersion: catalog.version,
          references: catalog.books.map((b) => ({
            bookId: b.id,
            sha256: b.sha256,
            chapters: b.chapters.map((c) => ({
              chapterId: c.id,
              title: c.title,
              startPage: c.startPage,
              endPage: c.endPage,
            })),
          })),
        },
        evidence: attempts.all().map((a) => ({
          attemptId: a.id,
          unit: a.question.unit,
          year: a.question.year,
          version: a.question.version,
          objectiveScore: a.objectiveScore,
          objectiveMax: a.objectiveMax,
          hasSelfAssessment: !!a.selfAssessment,
          nextReviewDate: a.nextReviewDate,
        })),
        privateTextIncluded: false,
        modelCalled: false,
        proposalContract:
          "建议只能通过现有计划预览与用户确认接口，不直接改写学习事实。",
      };
    },
    exportData,
    validateImport(input: unknown): CoreBackup {
      const v = coreBackupSchema.parse(input);
      for (const list of [
        v.drafts,
        v.attempts,
        v.reading,
        v.exams,
        v.operations,
      ])
        if (new Set(list.map((i) => i.id)).size !== list.length)
          throw Error("BACKUP_DUPLICATE_RECORD");
      if (
        new Set(v.attempts.map((a) => a.operationId)).size !==
          v.attempts.length ||
        new Set(v.exams.map((e) => e.operationId)).size !== v.exams.length
      )
        throw Error("BACKUP_DUPLICATE_RECORD");
      const incomingAttempts = new Map(v.attempts.map((a) => [a.id, a]));
      const incomingExams = new Map(v.exams.map((e) => [e.id, e]));
      const incomingOperations = new Map(v.operations.map((r) => [r.id, r]));
      const examByAttempt = new Map<string, (typeof v.exams)[number]>();
      for (const e of v.exams) for (const id of e.attemptIds)
        if (!examByAttempt.has(id)) examByAttempt.set(id, e);
      const existingAttemptOps = new Map(
        attempts.all().map((a) => [a.operationId, a]),
      );
      const existingExamOps = new Map(
        exams.all().map((e) => [e.operationId, e]),
      );
      for (const a of v.attempts) {
        const known = bank.find(
          (q) => q.id === a.question.id && q.version === a.question.version,
        );
        if (known && hash(known) !== hash(a.question))
          throw Error("BACKUP_CONFLICT");
        normalizeAnswers(a.question, a.answers);
        if (
          hash(gradeQuestion(a.question, a.answers)) !== hash(a.grades) ||
          hash(objectiveTotals(a.grades)) !==
            hash({
              objectiveScore: a.objectiveScore,
              objectiveMax: a.objectiveMax,
            })
        )
          throw Error("BACKUP_CONFLICT");
        if (a.selfAssessment) assessment(a.question, a.selfAssessment.scores);
        const current = attempts.get(a.id);
        if (
          current &&
          hash({
            q: current.question,
            answers: current.answers,
            at: current.submittedAt,
          }) !== hash({ q: a.question, answers: a.answers, at: a.submittedAt })
        )
          throw Error("BACKUP_CONFLICT");
      }
      for (const d of v.drafts) {
        if (d.id !== `${d.version}/${d.questionId}`)
          throw Error("BACKUP_CONFLICT");
        const q =
          bank.find((q) => q.id === d.questionId && q.version === d.version) ??
          v.attempts.find(
            (a) =>
              a.question.id === d.questionId &&
              a.question.version === d.version,
          )?.question;
        if (!q) throw Error("BACKUP_CONFLICT");
        normalizeAnswers(q, d.answers);
      }
      for (const r of v.reading) {
        const b = catalog.books.find((b) => b.id === r.bookId);
        if (
          !b ||
          r.sha256 !== b.sha256 ||
          r.id !== `${r.sha256}/${r.chapterId}` ||
          !b.chapters.some((c) => c.id === r.chapterId)
        )
          throw Error("BACKUP_CONFLICT");
      }
      for (const e of v.exams) {
        if (
          Date.parse(e.deadline) !==
            Date.parse(e.startedAt) + e.durationMinutes * 60000 ||
          new Set(e.questions.map((q) => q.id)).size !== e.questions.length ||
          e.year !== 2026 ||
          e.durationMinutes > durations[e.unit] ||
          Object.keys(e.answers).some(
            (id) => !e.questions.some((q) => q.id === id),
          )
        )
          throw Error("BACKUP_CONFLICT");
        for (const q of e.questions) {
          const known = bank.find(
            (k) => k.id === q.id && k.version === q.version,
          );
          if (
            q.unit !== e.unit ||
            q.year !== e.year ||
            q.version !== e.version ||
            (known && hash(known) !== hash(q))
          )
            throw Error("BACKUP_CONFLICT");
          normalizeAnswers(q, e.answers[q.id] ?? {});
        }
        if (e.status === "draft" && e.attemptIds.length)
          throw Error("BACKUP_CONFLICT");
        if (
          e.status !== "draft" &&
          (e.attemptIds.length !== e.questions.length ||
            e.attemptIds.some((id, i) => {
              const a = incomingAttempts.get(id);
              return (
                !a ||
                hash(a.question) !== hash(e.questions[i]) ||
                hash(a.answers) !==
                  hash(
                    normalizeAnswers(
                      e.questions[i],
                      e.answers[e.questions[i].id] ?? {},
                    ),
                  )
              );
            }))
        )
          throw Error("BACKUP_CONFLICT");
        if (
          e.status === "graded" &&
          e.attemptIds.some((id) => {
            const a = incomingAttempts.get(id)!;
            return (
              a.question.parts.some((p) => p.kind === "written") &&
              !a.selfAssessment
            );
          })
        )
          throw Error("BACKUP_CONFLICT");
        const old = exams.get(e.id);
        if (
          old &&
          hash({ q: old.questions, at: old.startedAt, op: old.operationId }) !==
            hash({ q: e.questions, at: e.startedAt, op: e.operationId })
        )
          throw Error("BACKUP_CONFLICT");
        if (
          old &&
          ((old.status === "draft" && e.status !== "draft") ||
            (old.status !== "draft" &&
              e.status !== "draft" &&
              hash({ answers: old.answers, ids: old.attemptIds }) !==
                hash({ answers: e.answers, ids: e.attemptIds })))
        )
          throw Error("CORE_BACKUP_EXAM_CONFLICT");
      }
      for (const a of v.attempts) {
        const old = existingAttemptOps.get(a.operationId);
        if (old && old.id !== a.id) throw Error("BACKUP_CONFLICT");
        if (a.operationId.startsWith("exam:")) {
          const e = examByAttempt.get(a.id);
          if (!e || a.operationId !== `exam:${e.id}:${a.question.id}`)
            throw Error("BACKUP_CONFLICT");
        } else {
          const r = incomingOperations.get("practice:" + a.operationId);
          if (!r || !("attemptId" in r.result) || r.result.attemptId !== a.id)
            throw Error("BACKUP_CONFLICT");
        }
      }
      for (const e of v.exams) {
        const old = existingExamOps.get(e.operationId);
        if (old && old.id !== e.id) throw Error("BACKUP_CONFLICT");
        const r = incomingOperations.get("exam:" + e.operationId);
        if (!r || !("examId" in r.result) || r.result.examId !== e.id)
          throw Error("BACKUP_CONFLICT");
      }
      for (const r of v.operations) {
        const result = r.result;
        if (hash(r.request) !== r.requestHash) throw Error("BACKUP_CONFLICT");
        const request = r.request as any;
        if (!request || r.id.split(":")[1] !== request.operationId)
          throw Error("BACKUP_CONFLICT");
        if ("attemptId" in result) {
          const a = incomingAttempts.get(result.attemptId);
          if (
            !r.id.startsWith("practice:") ||
            !a ||
            request.questionId !== a.question.id ||
            request.version !== a.question.version ||
            hash(
              normalizeAnswers(
                a.question,
                answersSchema.parse(request.answers),
              ),
            ) !== hash(a.answers)
          )
            throw Error("BACKUP_CONFLICT");
        } else if ("examId" in result) {
          const e = incomingExams.get(result.examId);
          if (
            !r.id.startsWith("exam:") ||
            !e ||
            request.unit !== e.unit ||
            request.year !== e.year ||
            (request.durationMinutes ?? durations[e.unit]) !== e.durationMinutes
          )
            throw Error("BACKUP_CONFLICT");
        } else {
          if (
            !r.id.startsWith("plan:") ||
            result.added !== result.taskIds.length
          )
            throw Error("BACKUP_CONFLICT");
          corePlanInputSchema.parse(request.input);
        }
        const old = operations.get(r.id);
        if (old && old.requestHash !== r.requestHash)
          throw Error("BACKUP_CONFLICT");
      }
      return v;
    },
    restoreData(v: CoreBackup) {
      for (const d of v.drafts) if (!drafts.get(d.id)) drafts.put(d.id, d);
      for (const a of v.attempts)
        if (!attempts.get(a.id)) attempts.put(a.id, a as CoreAttempt);
      store.transaction(() => {
        let changed = false;
        for (const r of v.reading) if (!reading.get(r.id)) { reading.put(r.id, r); changed = true; }
        if (changed) readingChanged();
      });
      for (const e of v.exams) if (!exams.get(e.id)) {exams.put(e.id, e);if(e.status==='draft')examAuthorities.put(e.id,{phase:'RESTORED_PAUSED'});}
      for (const r of v.operations)
        if (!operations.get(r.id)) operations.put(r.id, r);
    },
  };
  return service;
}
