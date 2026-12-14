import { z } from 'zod';
import { taskSchema, type SubjectId, type Task } from './contracts';
import type { WorkflowInput } from './workflows';
import type { WorkshopPreview, WorkshopSection, WorkshopSource } from './content-workshop';

export const bridgeSourceSchema = z.strictObject({ eventId: z.string().regex(/^[a-f0-9]{64}$/), start: z.number().int().min(0).max(50000), length: z.number().int().min(1).max(400) });
export const bridgeGoalInputSchema = z.strictObject({ title: z.string().trim().min(2).max(100), goal: z.string().trim().min(2).max(500), subject: z.enum(['accounting','audit','finance','strategy','law','tax']), year: z.number().int().min(2026).max(2040), source: bridgeSourceSchema.nullable() });
export type BridgeGoalInput = z.infer<typeof bridgeGoalInputSchema>;
export type BridgeSource = z.infer<typeof bridgeSourceSchema> & { sourceId: string; sourceRevision: number; sourceName: string; title: string; version: string; contentHash: string; excerpt: string; excerptHash: string };
export type BridgeGoal = Omit<BridgeGoalInput, 'source'> & { id: string; createdAt: string; source: BridgeSource | null; workflowId: string; workflowRevision: number; documentIds: string[] };
export type BridgeGoalPreview = { id: string; payloadHash: string; expiresAt: string; goal: Omit<BridgeGoal, 'workflowId'|'workflowRevision'|'documentIds'>; workflow: WorkflowInput };
export type BridgeImportPreview = { id: string; payloadHash: string; expiresAt: string; goalId: string; runId: string; nodeId: string; channel: 'response'|'candidates'; workshop: WorkshopPreview };
export const bridgeImportInputSchema = z.strictObject({ runId: z.string().uuid(), nodeId: z.string().uuid(), channel: z.enum(['response','candidates']) });
export const bridgeSaveInputSchema = z.strictObject({ documentId: z.string().uuid(), revision: z.number().int().positive(), sectionIds: z.array(z.string().uuid()).min(1).max(24).refine(v => new Set(v).size === v.length), note: z.boolean(), plan: z.strictObject({ dueDate: taskSchema.shape.dueDate, minutes: taskSchema.shape.minutes }).nullable() }).refine(v => v.note || v.plan !== null, '请选择保存笔记或加入复习');
export type BridgeSaveInput = z.infer<typeof bridgeSaveInputSchema>;
export type BridgeSavePreview = { id: string; payloadHash: string; expiresAt: string; goalId: string; documentId: string; revision: number; contentHash: string; sourcesDigest: string; subject: SubjectId; year: number; goal: string; title: string; sources: WorkshopSource[]; sections: WorkshopSection[]; noteContent: string; note: boolean; plan: BridgeSaveInput['plan']; existingTasks: Task[]; existingMinutes: number; noteAlreadySaved: boolean; planAlreadySaved: boolean };
export type BridgeSaveResult = { goalId: string; documentId: string; revision: number; noteId: string | null; taskId: string | null };
export type BridgeState = { goals: BridgeGoal[]; events: { id: string; title: string; sourceName: string; version: string; chars: number; current: boolean }[]; runs: { id: string; title: string; workflowId: string; definitionRevision: number; nodes: { id: string; title: string; channel: 'response'|'candidates' }[] }[] };
export const bridgeConfirmSchema = z.strictObject({ previewId: z.string().uuid(), payloadHash: z.string().length(64), operationId: z.string().uuid(), acknowledge: z.literal(true) });
