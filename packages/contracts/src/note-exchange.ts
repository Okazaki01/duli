import { z } from 'zod';
import { noteCreateSchema } from './index';

export const accountNoteSchema = z.strictObject({
  id: z.string().uuid(), title: z.string().min(1).max(120), body: z.string().max(20000),
  revision: z.number().int().positive(), updatedAt: z.string().datetime(),
});
export const notePageQuerySchema = z.strictObject({ cursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(512).optional() });
export const notePageSchema = z.strictObject({ items: z.array(accountNoteSchema).max(20), nextCursor: z.string().max(512).nullable() });
export const noteCreationProofSchema = z.strictObject({
  operationId: z.string().uuid(), requestHash: z.string().regex(/^[a-f0-9]{64}$/), noteId: z.string().uuid(),
  currentRevision: z.number().int().positive(), deleted: z.boolean(), updatedAt: z.string().datetime(),
});
export const noteTransferRequestSchema = noteCreateSchema.refine(value =>
  !/[\u0000\uD800-\uDFFF]/u.test(value.title) && !/[\u0000\uD800-\uDFFF]/u.test(value.body),
  '笔记包含无法存储的字符',
);
export type NoteCreationProof = z.infer<typeof noteCreationProofSchema>;
