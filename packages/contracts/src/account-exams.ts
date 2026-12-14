import { z } from 'zod';
import { historyExamSchema, historyOperationSchema } from './learning-history';

export const accountExamPublicationSchema = historyExamSchema.omit({ status: true, submittedAt: true, attemptIds: true }).extend({
  status: z.literal('draft'), attemptIds: z.array(z.string().uuid()).length(0), creation: historyOperationSchema,
}).superRefine((value, context) => {
  if (value.questions.some(question => question.version !== value.version) || new Set(value.questions.map(question => question.id)).size !== value.questions.length ||
    Date.parse(value.deadline) !== Date.parse(value.startedAt) + value.durationMinutes * 60000 ||
    value.creation.id !== 'exam:' + value.operationId || !('examId' in value.creation.result) || value.creation.result.examId !== value.id)
    context.addIssue({ code: 'custom', message: '模考创建关系不一致' });
});
export const accountExamDocumentSchema = z.strictObject({
  publication: accountExamPublicationSchema,
  status: z.enum(['draft', 'submitted', 'cancelled','deleted']), answers: historyExamSchema.shape.answers,
  submittedAt: z.string().datetime().nullable(), attemptIds: z.array(z.string().uuid()).max(100),
}).superRefine((value, context) => {
  if (value.status === 'submitted' ? !value.submittedAt || value.attemptIds.length !== value.publication.questions.length || new Set(value.attemptIds).size !== value.attemptIds.length
    : value.submittedAt !== null || value.attemptIds.length !== 0) context.addIssue({ code: 'custom', message: '模考终态关系不一致' });
});
export const accountExamStateSchema = z.strictObject({ id: z.string().uuid(), revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), document: accountExamDocumentSchema });
const change = { operationId: z.string().uuid(), examId: z.string().uuid(), expectedRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) };
export const accountExamCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('publish'), operationId: z.string().uuid(), publication: accountExamPublicationSchema }),
  z.strictObject({ kind: z.literal('save'), ...change, answers: historyExamSchema.shape.answers }),
  z.strictObject({ kind: z.literal('submit'), ...change }), z.strictObject({ kind: z.literal('cancel'), ...change }),z.strictObject({kind:z.literal('delete'),...change}),
]);
export const accountExamReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('APPLIED'), operationId: z.string().uuid(), requestHash: z.string().regex(/^[a-f0-9]{64}$/),examId:z.string().uuid(),revision:z.number().int().positive(),phase:accountExamDocumentSchema.shape.status }),
  z.strictObject({ status: z.literal('REJECTED'), operationId: z.string().uuid(), requestHash: z.string().regex(/^[a-f0-9]{64}$/), code: z.enum(['NOT_FOUND', 'VERSION_CONFLICT', 'EXAM_TERMINAL', 'CREATION_CONFLICT', 'EXAM_SOURCE_INVALID']) }),
]);
export type AccountExamState = z.infer<typeof accountExamStateSchema>;
export type AccountExamPublication = z.infer<typeof accountExamPublicationSchema>;
export type AccountExamCommand = z.infer<typeof accountExamCommandSchema>;
export type AccountExamReceipt = z.infer<typeof accountExamReceiptSchema>;
