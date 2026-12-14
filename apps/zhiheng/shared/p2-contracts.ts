import { z } from 'zod';
import { profileSchema, taskSchema } from './contracts.js';
import { setupSchema } from '../../../packages/contracts/src/learning-profile';
import type { ContentSelection } from './content-versions';
import type { PackSourceStatus } from './content-sources';
export { setupSchema } from '../../../packages/contracts/src/learning-profile';

export const learningUnits = ['accounting', 'audit', 'finance', 'strategy', 'law', 'tax', 'paper1', 'paper2'] as const;
export const unitNames: Record<LearningUnit, string> = { accounting: '会计', audit: '审计', finance: '财务成本管理', strategy: '公司战略与风险管理', law: '经济法', tax: '税法', paper1: '综合试卷一', paper2: '综合试卷二' };
export type LearningUnit = typeof learningUnits[number];
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const text = z.string().trim().min(1).max(12000);
export const contentPackSchema = z.strictObject({
  formatVersion: z.literal(1), systemId: z.literal('CN_CPA'), id: identifier, version: identifier,
  title: z.string().trim().min(1).max(120), year: z.number().int().min(2026).max(2040),
  syllabus: z.strictObject({ status: z.enum(['unverified', 'verified']), version: z.string().max(120), source: text }),
  regulationAsOf: taskSchema.shape.dueDate,
  source: z.strictObject({ author: z.string().trim().min(1).max(120), title: text, locator: text, rights: z.enum(['original', 'licensed']), rightsStatement: text }),
  review: z.strictObject({ status: z.enum(['unreviewed', 'reviewed']), reviewer: z.string().max(120), reviewedAt: z.string().datetime().optional(), scope: text }),
  coverage: z.array(z.strictObject({ unit: z.enum(learningUnits), covered: z.array(z.string().trim().min(1).max(120)).min(1).max(100), gaps: z.array(z.string().trim().min(1).max(120)).min(1).max(100) })).min(1).max(8),
  lessons: z.array(z.strictObject({ id: identifier, unit: z.enum(learningUnits), chapter: z.string().trim().min(1).max(120), knowledgePoint: z.string().trim().min(1).max(120), relatedIds: z.array(identifier).max(30), title: z.string().trim().min(1).max(120), minutes: z.number().int().min(1).max(120), body: text, example: text, referenceAnswer: text })).min(1).max(200),
}).superRefine((pack, ctx) => {
  const units = pack.coverage.map(c => c.unit), ids = pack.lessons.map(l => l.id);
  if (new Set(units).size !== units.length || new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: '章节或内容标识重复' });
  if (pack.lessons.some(l => !units.includes(l.unit) || l.relatedIds.some(id => !ids.includes(id)))) ctx.addIssue({ code: 'custom', message: '内容结构或关联知识点不存在' });
  if (pack.coverage.some(c => c.covered.some(chapter=>!pack.lessons.some(l => l.unit===c.unit && l.chapter===chapter))) || pack.lessons.some(l=>!pack.coverage.find(c=>c.unit===l.unit)?.covered.includes(l.chapter))) ctx.addIssue({ code: 'custom', message: '覆盖声明与实际章节内容不一致' });
  if (pack.review.status === 'reviewed' && (!pack.review.reviewer.trim() || !pack.review.reviewedAt)) ctx.addIssue({ code: 'custom', message: '已审核内容必须登记审核人和时间' });
  if (pack.syllabus.status === 'verified' && !pack.syllabus.version.trim()) ctx.addIssue({ code: 'custom', message: '已核验大纲须有版本' });
});
export type ContentPack = z.infer<typeof contentPackSchema>;
export type InstalledPack = { key: string; digest: string; importedAt: string; pack: ContentPack };
export const enrollmentInputSchema = z.strictObject({ profile: profileSchema, setup: setupSchema, revision: z.number().int().min(0), startDate: taskSchema.shape.dueDate, days: z.number().int().min(1).max(7) }).superRefine((s, ctx) => {
  const selected = s.profile.stage === 'professional' ? s.setup.annualSubjects : s.setup.annualPapers;
  if (!selected.length) ctx.addIssue({ code: 'custom', message: '请至少选择一门本年报考科目或一张综合试卷' });
  if (s.profile.stage === 'professional' && JSON.stringify([...s.profile.subjects].sort()) !== JSON.stringify([...s.setup.annualSubjects].sort())) ctx.addIssue({ code: 'custom', message: '学习科目须与本年报考一致' });
  if (s.setup.examDate && (Number(s.setup.examDate.slice(0,4)) !== s.profile.targetYear || s.startDate > s.setup.examDate)) ctx.addIssue({ code: 'custom', message: '自定考试日期须属于目标年度且不早于计划起日' });
});
export type EnrollmentInput = z.infer<typeof enrollmentInputSchema>;
export type LearningSetup = { revision: number; completed: boolean; updatedAt: string; value?: z.infer<typeof setupSchema> };
export type EnrollmentPreview = { fingerprint: string; input: EnrollmentInput; items: { title: string; subject: string; minutes: number; dueDate: string; reason: string }[]; notices: string[]; algorithmVersion: 'p2-rules-v1' };
export type ContentProgress = { id: string; packKey: string; lessonId: string; completed: boolean; draft: string; updatedAt: string; revision: number };
export type P2Snapshot = { packs: InstalledPack[]; setup: LearningSetup; progress: ContentProgress[]; targetYear: number; verifiedPackKeys: string[]; packSelections?: ContentSelection[]; sourceStatuses?: PackSourceStatus[] };
