import { z } from "zod";
import { taskSchema } from "./contracts";
import { learningUnits } from "./p2-contracts";
export const coreVersion = "DULI-CPA-CORE-2026-v1";
export const unitSchema = z.enum(learningUnits);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/);
export const partSchema = z
  .strictObject({
    id,
    kind: z.enum(["single", "multiple", "numeric", "written"]),
    prompt: z.string().min(1).max(12000),
    options: z.array(z.string().min(1).max(1000)).min(2).max(8).optional(),
    answer: z.union([z.number(), z.array(z.number().int()), z.string()]),
    tolerance: z.number().nonnegative().max(100).optional(),
    reference: z.string().min(1).max(12000),
    maxScore: z.number().int().positive().max(100),
    rubric: z
      .array(
        z.strictObject({
          id,
          point: z.string().min(1).max(1000),
          maxScore: z.number().int().positive().max(100),
        }),
      )
      .max(30)
      .default([]),
  })
  .superRefine((p, c) => {
    if (
      p.kind === "single" &&
      (!p.options ||
        !Number.isInteger(p.answer) ||
        typeof p.answer !== "number" ||
        p.answer < 0 ||
        p.answer >= p.options.length)
    )
      c.addIssue({ code: "custom", message: "单选题答案无效" });
    if (
      p.kind === "multiple" &&
      (!p.options ||
        !Array.isArray(p.answer) ||
        !p.answer.length ||
        new Set(p.answer).size !== p.answer.length ||
        p.answer.some((a) => a < 0 || a >= p.options!.length))
    )
      c.addIssue({ code: "custom", message: "多选题答案无效" });
    if (p.kind === "numeric" && typeof p.answer !== "number")
      c.addIssue({ code: "custom", message: "计算题应有数值答案" });
    if (
      p.kind === "written" &&
      (typeof p.answer !== "string" ||
        !p.rubric.length ||
        p.rubric.reduce((n, r) => n + r.maxScore, 0) !== p.maxScore)
    )
      c.addIssue({ code: "custom", message: "主观题需要分项量规" });
    if (new Set(p.rubric.map((r) => r.id)).size !== p.rubric.length)
      c.addIssue({ code: "custom", message: "量规标识重复" });
  });
export const coreQuestionSchema = z
  .strictObject({
    id,
    version: id,
    year: z.number().int().min(2026).max(2040),
    systemId: z.literal("CN_CPA"),
    unit: unitSchema,
    title: z.string().min(1).max(200),
    chapterId: id,
    material: z.string().max(30000),
    sourceLabel: z.string().min(1).max(1000),
    reviewStatus: z.enum(["original-reference", "professionally-reviewed"]),
    references: z
      .array(
        z.strictObject({
          bookId: id,
          chapterId: id,
          page: z.number().int().positive(),
          note: z.string().max(1000),
        }),
      )
      .max(30),
    parts: z.array(partSchema).min(1).max(30),
  })
  .superRefine((q, c) => {
    if (new Set(q.parts.map((p) => p.id)).size !== q.parts.length)
      c.addIssue({ code: "custom", message: "子题标识重复" });
  });
export type CoreQuestion = z.infer<typeof coreQuestionSchema>;
export type AnswerValue = number | number[] | string;
export const answersSchema = z.record(
  z.string().max(120),
  z.union([
    z.number(),
    z.array(z.number().int()).max(8),
    z.string().max(20000),
  ]),
);
export type PublicCoreQuestion = Omit<CoreQuestion, "parts"> & {
  parts: Omit<CoreQuestion["parts"][number], "answer" | "reference">[];
};
export type Chapter = {
  id: string;
  number: number;
  title: string;
  printedStart: number;
  startPage: number;
  endPage: number;
  goals: string[];
  prerequisites: string[];
  keyTerms: string[];
  difficulty: string;
  estimatedMinutes: number;
  verification: string;
};
export type Textbook = {
  id: string;
  subject: string;
  title: string;
  filename: string;
  sha256: string;
  pages: number;
  isbn: string;
  edition: string;
  publisher: string;
  sourceStatus: string;
  textQuality: string;
  chapters: Chapter[];
};
export type TextbookCatalog = {
  version: string;
  year: number;
  books: Textbook[];
};
export type CoreDraft = {
  id: string;
  questionId: string;
  version: string;
  answers: Record<string, AnswerValue>;
  revision: number;
  updatedAt: string;
};
export type PartGrade = {
  partId: string;
  kind: CoreQuestion["parts"][number]["kind"];
  score: number | null;
  maxScore: number;
  correct: boolean | null;
  reference: string;
  rubric: CoreQuestion["parts"][number]["rubric"];
};
export type CoreAttempt = {
  id: string;
  operationId: string;
  question: CoreQuestion;
  answers: Record<string, AnswerValue>;
  grades: PartGrade[];
  objectiveScore: number;
  objectiveMax: number;
  submittedAt: string;
  assessmentRevision?: number;
  selfAssessment?: {
    scores: Record<string, number>;
    revision: number;
    assessedAt: string;
  };
  wrongReason?: string;
  nextReviewDate: string;
  reviewLevel: number;
  reviewRevision?: number;
};
export function assessmentVersion(attempt: CoreAttempt) {
  return attempt.assessmentRevision ?? attempt.selfAssessment?.revision ?? 0;
}
export type ReadingRecord = {
  id: string;
  bookId: string;
  chapterId: string;
  sha256: string;
  completed: boolean;
  note: string;
  revision: number;
  updatedAt: string;
};
export type CoreExam = {
  id: string;
  operationId: string;
  unit: (typeof learningUnits)[number];
  year: number;
  version: string;
  title: string;
  questions: CoreQuestion[];
  durationMinutes: number;
  startedAt: string;
  deadline: string;
  status: "draft" | "submitted" | "graded";
  answers: Record<string, Record<string, AnswerValue>>;
  revision: number;
  submittedAt?: string;
  attemptIds: string[];
};
export type PublicCoreExam = Omit<CoreExam, "questions"> & {
  questions: PublicCoreQuestion[];
  authority?: {phase:string;origin?:string;accountId?:string};
};
export type CorePlanItem = {
  key: string;
  title: string;
  subject: string;
  minutes: number;
  dueDate: string;
  reason: string;
  chapterId?: string;
  questionId?: string;
  phase: "foundation" | "consolidation" | "exam" | "review";
};
export const corePlanInputSchema = z
  .strictObject({
    startDate: taskSchema.shape.dueDate,
    days: z.number().int().min(1).max(90),
    contentYear: z.number().int().min(2026).max(2040),
    units: z.array(unitSchema).min(1).max(8),
    allowReferenceYear: z.boolean().default(false),
  })
  .superRefine((v, c) => {
    if (new Set(v.units).size !== v.units.length)
      c.addIssue({ code: "custom", message: "科目重复" });
  });
export type CorePlanPreview = {
  input: z.infer<typeof corePlanInputSchema>;
  fingerprint: string;
  items: CorePlanItem[];
  notices: string[];
  algorithmVersion: "zero-base-v1";
};
export type CoreSnapshot = {
  timingWarning?: string;
  version: string;
  year: number;
  catalog: TextbookCatalog;
  library: { available: boolean; rootConfigured: boolean; message: string };
  questions: PublicCoreQuestion[];
  drafts: CoreDraft[];
  attempts: CoreAttempt[];
  reviewQueue: CoreAttempt[];
  reading: ReadingRecord[];
  exams: PublicCoreExam[];
  baseline: {
    foundation: "new";
    mode: "default-with-user-overrides";
    notice: string;
  };
  examRules: {
    year: number;
    sourceUrls: string[];
    durations: Record<string, number>;
    notice: string;
  };
  statistics: {
    byUnit: {
      unit: string;
      year: number;
      version: string;
      attempts: number;
      uniqueQuestions: number;
      objectiveScore: number;
      objectiveMax: number;
      referenceSelfScore: number | null;
      readChapters: number;
      totalChapters: number;
    }[];
    dueReviews: number;
    notice: string;
  };
};
