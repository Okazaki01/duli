import { z } from 'zod';
import { calendarDateSchema, accountProfileReceiptSchema } from './learning-profile';

export const MAX_PLAN_ITEMS = 10000;
export const MAX_PLAN_DOCUMENT_BYTES = 8 * 1024 * 1024;
export const MAX_PLAN_REQUEST_BYTES = MAX_PLAN_DOCUMENT_BYTES + 1024;
export const taskInputSchema = z.object({
  title: z.string().trim().min(1).max(120), subject: z.string().max(30),
  minutes: z.number().int().min(1).max(480), dueDate: calendarDateSchema,
});
export const planTaskSchema = taskInputSchema.extend({ id: z.string().uuid(), done: z.boolean() }).strict();
export const accountPlanDocumentSchema = z.strictObject({
  formatVersion: z.literal(1), systemId: z.literal('CN_CPA'), tasks: z.array(planTaskSchema).max(MAX_PLAN_ITEMS),
}).superRefine((value, context) => {
  if (new Set(value.tasks.map(task => task.id)).size !== value.tasks.length) context.addIssue({ code: 'custom', message: '计划项目标识重复' });
  if (value.tasks.some(task => /\0|[\uD800-\uDFFF]/u.test(task.title) || /\0|[\uD800-\uDFFF]/u.test(task.subject))) context.addIssue({ code: 'custom', message: '计划包含无法存入账号的字符，请核对相关项目' });
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_PLAN_DOCUMENT_BYTES) context.addIssue({ code: 'custom', message: '整份计划副本超过8MiB，请先整理后保存' });
});
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const operation = z.object({ operationId: z.string().uuid().transform(value => value.toLowerCase()), expectedRevision: revision });
export const accountPlanWriteSchema = z.discriminatedUnion('kind', [
  operation.extend({ kind: z.literal('save'), document: accountPlanDocumentSchema }).strict(),
  operation.extend({ kind: z.literal('delete') }).strict(),
]);
export const accountPlanStateSchema = z.strictObject({
  revision, deleted: z.boolean(), updatedAt: z.string().datetime().nullable(), document: accountPlanDocumentSchema.nullable(),
}).superRefine((value, context) => {
  if (value.revision === 0 ? value.deleted || value.document !== null || value.updatedAt !== null
    : value.updatedAt === null || value.deleted !== (value.document === null)) context.addIssue({ code: 'custom', message: '账号计划状态无效' });
});
export const accountPlanReceiptSchema = accountProfileReceiptSchema;
export type AccountPlanDocument = z.infer<typeof accountPlanDocumentSchema>;
export type AccountPlanState = z.infer<typeof accountPlanStateSchema>;
export type PlanTask = z.infer<typeof planTaskSchema>;
