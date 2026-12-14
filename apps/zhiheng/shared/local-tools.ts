import { z } from 'zod';

export const localReaderId = 'local-knowledge-reader-v1' as const;
export const dshReaderId = 'dsh-supervised-reader-v1' as const;
export const readAgentIdSchema = z.enum([localReaderId, dshReaderId]);
export const localReadTools = ['knowledge.search', 'knowledge.read'] as const;
export type LocalReadTool = typeof localReadTools[number];
export const readScopeSchema = z.strictObject({
  bookId: z.enum(['accounting', 'audit', 'finance', 'strategy', 'law', 'tax']),
  fromPage: z.number().int().min(1).max(10000),
  toPage: z.number().int().min(1).max(10000),
});
export type ReadScope = z.infer<typeof readScopeSchema>;
export const readGrantInputSchema = z.strictObject({
  agentId: readAgentIdSchema,
  purpose: z.string().trim().min(2).max(160),
  year: z.number().int().min(2026).max(2040),
  scopes: z.array(readScopeSchema).min(1).max(6),
  tools: z.array(z.enum(localReadTools)).min(1).max(2),
  maxCalls: z.number().int().min(1).max(60),
  maxOutputChars: z.number().int().min(1000).max(100000),
  maxCharsPerCall: z.number().int().min(1000).max(8000),
  ttlMinutes: z.number().int().min(1).max(60),
  allowReferenceYear: z.boolean(),
});
export type ReadGrantInput = z.infer<typeof readGrantInputSchema>;
export type BoundReadScope = ReadScope & { bookTitle: string; sourceSha256: string };
export type ReadGrantPreview = {
  id: string; input: ReadGrantInput; scopes: BoundReadScope[];
  ownerId: string; space: 'local-personal'; location: 'local';
  sourceVersion: string; sourceDigest: string; payloadHash: string;
  createdAt: string; expiresAt: string; notices: string[];
};
export type ReadGrant = ReadGrantPreview & {
  previewId: string; revision: number; status: 'active' | 'revoked' | 'closed' | 'expired';
  callsUsed: number; outputCharsUsed: number; outputCharsReserved: number;
  currentSession: boolean;
};
export const readIssueSchema = z.strictObject({
  previewId: z.string().uuid(), payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  operationId: z.string().uuid(), acknowledgeLocal: z.literal(true),
});
const searchArgs = z.strictObject({
  query: z.string().trim().min(2).max(200), year: z.number().int(),
  bookIds: z.array(readScopeSchema.shape.bookId).min(1).max(6).optional(),
  limit: z.number().int().min(1).max(6).default(4),
  strategy: z.enum(['lexical', 'hybrid', 'vector']).default('hybrid'),
});
const readArgs = z.strictObject({
  bookId: readScopeSchema.shape.bookId, year: z.number().int(),
  page: z.number().int().min(1).max(10000),
  offset: z.number().int().min(0).max(200000).default(0),
  length: z.number().int().min(1).max(6000).default(1800),
});
const envelope = {
  grantId: z.string().uuid(), revision: z.number().int().positive(),
  agentId: readAgentIdSchema, operationId: z.string().uuid(),
};
export const readInvokeSchema = z.discriminatedUnion('tool', [
  z.strictObject({ ...envelope, tool: z.literal('knowledge.search'), arguments: searchArgs }),
  z.strictObject({ ...envelope, tool: z.literal('knowledge.read'), arguments: readArgs }),
]);
export type ReadInvoke = z.infer<typeof readInvokeSchema>;
export type ToolExcerpt = {
  recordId?: string; bookId: string; bookTitle: string; year: number; pdfPage: number;
  chapterId: string | null; sourceSha256: string; textSha256: string;
  startOffset: number; endOffset: number; text: string;
  quality: string; warnings: string[]; truncated: boolean;
};
export type ReadToolData = {
  kind: 'search' | 'read'; items: ToolExcerpt[]; sourceVersion: string;
  mode: string; truncated: boolean; notice: string; nextOffset?: number | null;
};
export type ReadCall = {
  id: string; grantId: string; operationId: string; tool: LocalReadTool;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  createdAt: string; finishedAt?: string; requestHash: string;
  outputChars: number; reservedChars: number; error?: string;
};
export type ReadCallResult = { call: ReadCall; data?: ReadToolData; replayed: boolean };
export type LocalToolsState = {
  agent: { id: typeof localReaderId; name: string; kind: 'deterministic'; location: 'local'; revision: 1; tools: readonly LocalReadTool[] };
  grants: ReadGrant[]; calls: ReadCall[]; sourceAvailable: boolean; sourceVersion: string;
  notice: string;
};
