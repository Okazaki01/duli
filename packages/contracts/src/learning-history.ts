import { z } from 'zod';
import { calendarDateSchema, accountProfileReceiptSchema } from './learning-profile';
export const HISTORY_GRADING_VERSION = 'cpa-grading-v1';
export const MAX_HISTORY_DOCUMENT_BYTES = 8 * 1024 * 1024;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/);
const uuid = z.string().uuid();
const text = (max: number) => z.string().max(max).refine(value => !/[\u0000\uD800-\uDFFF]/u.test(value), '文字包含无法存储的字符');
const answers = z.record(id, z.union([z.number().finite(), z.array(z.number().int()).max(8), text(20000)]));
export const historyQuestionRefSchema = z.strictObject({ id, version: id, sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export const historyAttemptSchema = z.strictObject({
  id: uuid, operationId: z.string().min(1).max(250), question: historyQuestionRefSchema, answers, submittedAt: z.string().datetime(),
  selfAssessment: z.strictObject({ scores: z.record(z.string().max(250), z.number().finite().nonnegative().max(1000)), assessedAt: z.string().datetime() }).optional(),
  review: z.strictObject({ wrongReason: text(2000).optional(), nextReviewDate: calendarDateSchema, reviewLevel: z.number().int().min(0).max(10) }),
});
export const historyDraftSchema = z.strictObject({ id: z.string().max(250), question: historyQuestionRefSchema, answers, updatedAt: z.string().datetime() })
  .refine(value => value.id === value.question.version + '/' + value.question.id, '草稿标识不符');
export const historyExamSchema = z.strictObject({
  id: uuid, operationId: uuid, unit: z.enum(['accounting','audit','finance','strategy','law','tax','paper1','paper2']), year: z.number().int().min(2026).max(2040),
  version: id, title: text(200), questions: z.array(historyQuestionRefSchema).min(1).max(100), durationMinutes: z.number().int().min(1).max(300),
  startedAt: z.string().datetime(), deadline: z.string().datetime(), status: z.enum(['submitted','graded']), answers: z.record(id, answers),
  submittedAt: z.string().datetime(), attemptIds: z.array(uuid).min(1).max(100),
});
const practiceRequest = z.strictObject({ questionId:id, version:id, answers, operationId:uuid, allowReferenceYear:z.boolean(), expectedDraftRevision:z.number().int().nonnegative().optional() });
const examRequest = z.strictObject({ unit:historyExamSchema.shape.unit, year:z.number().int(), durationMinutes:z.number().int().min(1).max(300).optional(), operationId:uuid, allowReferenceYear:z.boolean() });
export const historyOperationSchema = z.strictObject({
  id: z.string().regex(/^(practice|exam):[a-fA-F0-9-]{36}$/), requestJson: text(256 * 1024), requestHash:z.string().regex(/^[a-f0-9]{64}$/),
  result:z.union([z.strictObject({attemptId:uuid}),z.strictObject({examId:uuid})]),
}).superRefine((value,context) => {
  try {
    const parsed = JSON.parse(value.requestJson);
    if (JSON.stringify(parsed) !== value.requestJson || !(value.id.startsWith('practice:') ? practiceRequest : examRequest).safeParse(parsed).success)
      context.addIssue({code:'custom',message:'原操作请求格式不符'});
  } catch { context.addIssue({code:'custom',message:'原操作请求无法读取'}); }
});
export const legacyHistoryAttemptSchema = z.strictObject({ id:uuid,questionId:id,choice:z.number().int().min(0).max(3),createdAt:z.string().datetime(),idempotencyKey:uuid,source:z.literal('legacy-unversioned') });
export const accountHistoryDocumentSchema = z.strictObject({
  formatVersion:z.literal(1),systemId:z.literal('CN_CPA'),contentVersion:id,gradingVersion:id,
  attempts:z.array(historyAttemptSchema).max(50000),drafts:z.array(historyDraftSchema).max(10000),exams:z.array(historyExamSchema).max(10000),operations:z.array(historyOperationSchema).max(100000),
  legacyAttempts:z.array(legacyHistoryAttemptSchema).max(100000).default([]),
}).superRefine((value,context)=>{
  for(const list of [value.attempts,value.drafts,value.exams,value.operations]) if(new Set(list.map(item=>item.id)).size!==list.length)context.addIssue({code:'custom',message:'学习历史标识重复'});
  if(new TextEncoder().encode(JSON.stringify(value)).byteLength>MAX_HISTORY_DOCUMENT_BYTES)context.addIssue({code:'custom',message:'学习历史副本超过8MiB'});
});
const revision=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const operation=z.object({operationId:uuid.transform(value=>value.toLowerCase()),expectedRevision:revision});
export const accountHistoryWriteSchema=z.discriminatedUnion('kind',[
  operation.extend({kind:z.literal('save'),document:accountHistoryDocumentSchema}).strict(),operation.extend({kind:z.literal('delete')}).strict(),
]);
export const accountHistoryStateSchema=z.strictObject({revision,deleted:z.boolean(),updatedAt:z.string().datetime().nullable(),document:accountHistoryDocumentSchema.nullable()})
 .superRefine((value,context)=>{if(value.revision===0?value.deleted||value.document!==null||value.updatedAt!==null:value.updatedAt===null||value.deleted!==(value.document===null))context.addIssue({code:'custom',message:'账号学习历史状态无效'});});
export const accountHistoryReceiptSchema=accountProfileReceiptSchema;
export type AccountHistoryDocument=z.infer<typeof accountHistoryDocumentSchema>;
export type HistoryQuestionRef=z.infer<typeof historyQuestionRefSchema>;
