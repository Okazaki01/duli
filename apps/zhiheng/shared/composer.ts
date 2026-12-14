import { z } from 'zod';

export const composerReferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('workflow'), id: z.string().uuid(), revision: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('asset'), assetId: z.string().uuid(), versionId: z.string().uuid() }),
  z.strictObject({ kind: z.literal('file'), projectId: z.string().uuid().nullable(), path: z.string().min(1).max(1024) }),
]);
export type ComposerReference = z.infer<typeof composerReferenceSchema>;
export type ComposerResource = { key: string; title: string; description: string; reference?: ComposerReference;
  directory?: string; disabledReason?: string };
export type ComposerPage = { kind: 'workflow' | 'asset' | 'file'; items: ComposerResource[]; next: number | null;
  directory?: string; rootPath?: string; parent?: string | null; notice?: string };
export type ResourceSnapshot = { reference: ComposerReference; key: string; title: string; version: string;
  digest: string; content: string; originalChars: number; sentChars: number; truncated: boolean };
export type ProjectLocation = { defaultPath: string; canPickDirectory: boolean };
export const projectWorkspaceSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('default') }),
  z.strictObject({ mode: z.literal('custom'), path: z.string().trim().min(1).max(4096) }),
]);
