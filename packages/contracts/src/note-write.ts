import { z } from 'zod';

const uuid = z.string().uuid();
const revision = z.number().int().positive().max(2147483647);
const text = (limit: number) => z.string().max(limit).refine(value => !/[\u0000\uD800-\uDFFF]/u.test(value), '笔记包含无法存储的字符');
const title = z.string().trim().min(1).max(120).refine(value => !/[\u0000\uD800-\uDFFF]/u.test(value), '笔记包含无法存储的字符');
const fields = { operationId: uuid, title, body: text(20000) };
export const noteWriteRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), ...fields }),
  z.strictObject({ kind: z.literal('update'), ...fields, noteId: uuid, expectedRevision: revision }),
  z.strictObject({ kind: z.literal('delete'), operationId: uuid, noteId: uuid, expectedRevision: revision }),
]);
const receiptFields = {
  operationId: uuid, requestHash: z.string().regex(/^[a-f0-9]{64}$/), kind: z.enum(['create', 'update', 'delete']), at: z.string().datetime(),
};
export const noteWriteReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...receiptFields, status: z.literal('APPLIED'), noteId: uuid, revision: z.number().int().positive().max(2147483647), deleted: z.boolean() }),
  z.strictObject({ ...receiptFields, status: z.literal('REJECTED'), code: z.enum(['VERSION_CONFLICT', 'NOT_FOUND', 'OPERATION_ID_RESERVED', 'REVISION_EXHAUSTED']) }),
]);
export type NoteWriteRequest = z.infer<typeof noteWriteRequestSchema>;
export type NoteWriteReceipt = z.infer<typeof noteWriteReceiptSchema>;
