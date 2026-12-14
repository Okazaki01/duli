import { z } from 'zod';

const subject = z.enum(['accounting', 'audit', 'finance', 'strategy', 'law', 'tax']);
export const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(date.valueOf()) && date.toISOString().startsWith(value);
}, '日期无效');
export const profileSchema = z.object({
  displayName: z.string().trim().min(1).max(24), targetYear: z.number().int().min(2026).max(2040),
  dailyMinutes: z.number().int().min(10).max(480), stage: z.enum(['professional', 'comprehensive']),
  subjects: z.array(subject).min(1), systemId: z.literal('CN_CPA'),
});
export const setupSchema = z.strictObject({
  foundation: z.enum(['unspecified', 'new', 'some', 'experienced']),
  occupation: z.enum(['unspecified', 'working', 'student', 'other']),
  studiedSubjects: z.array(subject).max(6),
  passedSubjects: z.array(z.strictObject({ subject, year: z.number().int().min(2000).max(2040) })).max(6),
  yearsToComplete: z.number().int().min(1).max(10),
  weekdayMinutes: z.number().int().min(0).max(480), weekendMinutes: z.number().int().min(0).max(480),
  unavailableWeekdays: z.array(z.number().int().min(0).max(6)).max(7),
  annualSubjects: z.array(subject).max(6), annualPapers: z.array(z.enum(['paper1', 'paper2'])).max(2),
  examDate: calendarDateSchema.optional(),
}).superRefine((value, context) => {
  for (const list of [value.studiedSubjects, value.passedSubjects.map(item => item.subject), value.annualSubjects, value.annualPapers, value.unavailableWeekdays]) {
    if (new Set<string | number>(list).size !== list.length) context.addIssue({ code: 'custom', message: '选择包含重复项' });
  }
  if (value.annualSubjects.some(id => value.passedSubjects.some(item => item.subject === id))) {
    context.addIssue({ code: 'custom', message: '本年报考与已过科目重复，请先核对成绩有效性' });
  }
});
export const accountProfileDocumentSchema = z.strictObject({
  formatVersion: z.literal(1), profile: profileSchema.strict(),
  setup: z.strictObject({ completed: z.boolean(), value: setupSchema.optional() }),
}).superRefine((document, context) => {
  const { profile, setup } = document;
  if (new Set(profile.subjects).size !== profile.subjects.length || profile.subjects.length > 6) {
    context.addIssue({ code: 'custom', message: '学习科目重复或过多' });
  }
  if (setup.completed !== Boolean(setup.value)) {
    context.addIssue({ code: 'custom', message: '建档状态与配置不一致，请重新核对学习档案' });
    return;
  }
  if (!setup.value) return;
  const selected = profile.stage === 'professional' ? setup.value.annualSubjects : setup.value.annualPapers;
  if (!selected.length || (profile.stage === 'professional' && JSON.stringify([...profile.subjects].sort()) !== JSON.stringify([...setup.value.annualSubjects].sort()))) {
    context.addIssue({ code: 'custom', message: '学习科目须与本年报考一致' });
  }
  if (setup.value.examDate && Number(setup.value.examDate.slice(0, 4)) !== profile.targetYear) {
    context.addIssue({ code: 'custom', message: '考试日期须属于目标年度' });
  }
});
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const operationId = z.string().uuid().transform(value => value.toLowerCase());
const operation = z.object({ operationId, expectedRevision: revision });
export const accountProfileWriteSchema = z.discriminatedUnion('kind', [
  operation.extend({ kind: z.literal('save'), document: accountProfileDocumentSchema }).strict(),
  operation.extend({ kind: z.literal('delete') }).strict(),
]);
export const accountProfileStateSchema = z.strictObject({
  revision, deleted: z.boolean(), updatedAt: z.string().datetime().nullable(), document: accountProfileDocumentSchema.nullable(),
}).superRefine((value, context) => {
  if (value.revision === 0 ? value.deleted || value.document !== null || value.updatedAt !== null
    : value.updatedAt === null || value.deleted !== (value.document === null)) context.addIssue({ code: 'custom', message: '账号档案状态无效' });
});
export const accountProfileReceiptSchema = z.strictObject({
  operationId, revision: revision.refine(value => value > 0), deleted: z.boolean(), updatedAt: z.string().datetime(),
});
export type AccountProfileDocument = z.infer<typeof accountProfileDocumentSchema>;
export type AccountProfileState = z.infer<typeof accountProfileStateSchema>;
export type AccountProfileWrite = z.infer<typeof accountProfileWriteSchema>;
