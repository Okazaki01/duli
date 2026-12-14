import { z } from 'zod';
import { accountProfileReceiptSchema } from './learning-profile';

export const MAX_READING_RECORDS = 10000;
export const MAX_READING_DOCUMENT_BYTES = 256 * 1024;
const identifier = z.string().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/);
export const readingProgressSchema = z.strictObject({
  id: z.string().min(1).max(250), bookId: identifier, chapterId: identifier,
  sha256: z.string().regex(/^[a-f0-9]{64}$/), completed: z.boolean(),
}).refine(value => value.id === value.sha256 + '/' + value.chapterId, '阅读进度标识与来源不符');
export const accountReadingDocumentSchema = z.strictObject({
  formatVersion: z.literal(1), systemId: z.literal('CN_CPA'), catalogVersion: identifier,
  contentYear: z.number().int().min(2026).max(2040), records: z.array(readingProgressSchema).max(MAX_READING_RECORDS),
}).superRefine((value, context) => {
  if (new Set(value.records.map(record => record.id)).size !== value.records.length)
    context.addIssue({ code: 'custom', message: '阅读进度标识重复' });
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_READING_DOCUMENT_BYTES)
    context.addIssue({ code: 'custom', message: '阅读进度副本超过256KiB' });
});
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const operation = z.object({ operationId: z.string().uuid().transform(value => value.toLowerCase()), expectedRevision: revision });
export const accountReadingWriteSchema = z.discriminatedUnion('kind', [
  operation.extend({ kind: z.literal('save'), document: accountReadingDocumentSchema }).strict(),
  operation.extend({ kind: z.literal('delete') }).strict(),
]);
export const accountReadingStateSchema = z.strictObject({
  revision, deleted: z.boolean(), updatedAt: z.string().datetime().nullable(), document: accountReadingDocumentSchema.nullable(),
}).superRefine((value, context) => {
  if (value.revision === 0 ? value.deleted || value.document !== null || value.updatedAt !== null
    : value.updatedAt === null || value.deleted !== (value.document === null)) context.addIssue({ code: 'custom', message: '账号阅读进度状态无效' });
});
export const accountReadingReceiptSchema = accountProfileReceiptSchema;
export type ReadingProgress = z.infer<typeof readingProgressSchema>;
export type AccountReadingDocument = z.infer<typeof accountReadingDocumentSchema>;
