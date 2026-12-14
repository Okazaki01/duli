import type {MemoryHit} from './neurons';
import {presetIdSchema,type PresetSnapshot} from './agent-presets';
import {outputLimitSchema} from './output-limit';
import { z } from 'zod';
import { readScopeSchema } from './local-tools';
import {reasoningSelectionSchema} from './reasoning';
import type { SelectedSkill } from './extensions';
import { composerReferenceSchema, projectWorkspaceSchema, type ResourceSnapshot } from './composer';

export const harnessModes = ['live', 'local-rehearsal'] as const;
export const harnessEngines=['dsh'] as const;
// Historical transcripts retain the engine that actually ran. New inputs use harnessEngines.
export type HarnessEngine=typeof harnessEngines[number] | 'openhands';
export type ToolConsent={id:string;stepId:string;calls:{name:string;arguments:string;label:string}[]};
export const engineOf=(v:{engine?:HarnessEngine}):HarnessEngine=>v.engine??'dsh';
const common = { engine:z.enum(harnessEngines).optional(), prompt: z.string().refine(value=>!!value.trim()), maxOutputTokens: outputLimitSchema.default(null), conversationId: z.string().uuid().optional(), stream: z.boolean().optional(), assignmentId:z.string().uuid().optional(), skillIds: z.array(z.string().min(1).max(245)).max(3).optional(), references: z.array(composerReferenceSchema).max(8).optional() };
export const harnessInputSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('live'), ...common, sendPolicy:z.literal('direct').optional(),skipMemory:z.literal(true).optional(), presetId:presetIdSchema.optional(), providerId: z.string().uuid(), omitOutputLimit:z.literal(true).optional(), acceptUnknownPricing: z.boolean(), candidateExtension: z.boolean().optional(), duliTools: z.boolean().optional(),reasoningEffort:reasoningSelectionSchema.optional() }),
  z.strictObject({ mode: z.literal('local-rehearsal'), ...common, year: z.literal(2026), scopes: z.array(readScopeSchema).min(1).max(6), allowReferenceYear: z.boolean(), query: z.string().trim().min(2).max(120) }),
]).refine(v=>v.mode!=='live'||!v.omitOutputLimit||(v.maxOutputTokens===null&&!v.assignmentId),'取消本轮上限不能与指定长度或已分配任务同时使用');
export type HarnessInput = z.infer<typeof harnessInputSchema>;
export type HarnessStatus = 'starting' | 'running' | 'awaiting-confirmation' | 'sending' | 'stopping' | 'stop-unconfirmed' | 'succeeded' | 'cancelled' | 'failed' | 'interrupted';
export type HarnessComponent = {
  available: boolean; installed: boolean; installing: boolean;
  sdkVersion: string; componentHash: string; imageId?: string; imageTag?: string;
  dockerVersion?: string; message: string; error?: string;
};
export type HarnessPreview = {
  memories?:MemoryHit[];reviewMemories?:boolean;
  preset?:PresetSnapshot;
  id: string; input: HarnessInput; payloadHash: string; expiresAt: string;
  sdkVersion: string; componentHash: string; imageId: string;
  provider?: { id: string; name: string; model: string; configHash: string; pricingLabel: string;reasoningEffort?:string };
  scopes: { bookId: string; bookTitle: string; fromPage: number; toPage: number }[];
  tools: string[]; limits: { modelSteps: 3 | 12; toolCalls: 20; minutes: 15; foregroundLeaseSeconds: 15 };
  notices: string[];
  context?: { conversationRevision: number; previousTurns: number; runtimePrompt: string };
  skills?: SelectedSkill[];
  resources?: ResourceSnapshot[];
};
export type HarnessStep = {
  id: string; number: number; status: 'pending' | 'sending' | 'completed' | 'failed';
  requestHash: string; bodyJson?: string; expiresAt: string;
  estimatedInputTokens: number; maxOutputTokens: number|null; estimatedCostMicros: number | null;
  providerName?: string; model?: string; runId?: string; error?: string;
  preparedAt?:string;dispatchedAt?:string;completedAt?:string;
  durationMs?:number;firstOutputMs?:number;usage?:{inputTokens:number;outputTokens:number;totalTokens:number};budgetStatus?:string;
};
export type HarnessSession = {
  toolConsent?:ToolConsent;
  memorySources?:MemoryHit[];
  directSend?:boolean; presetName?:string; presetRevision?:number;
  engine?:HarnessEngine;
  reasoningEffort?:string;
  id: string; mode: HarnessInput['mode']; status: HarnessStatus;
  createdAt: string; endedAt?: string; sdkVersion: string; imageId: string;
  providerName?: string; model?: string; modelSteps: number; toolCalls: number;
  message: string; error?: string; currentPage: boolean;
  containerName: string; stopConfirmed: boolean;
  result?: string; steps: HarnessStep[];
  events: { id?:string;stepId?:string;at: string; kind: string; message: string }[];
  conversationId?: string;
  activity?: HarnessActivity[];
  traceContext?:{previousTurns?:number;tools:string[];scopes:string[];source:string};
};
export type HarnessActivity = { id: string; stepId?: string; kind: 'thinking' | 'assistant' | 'tool'; status: 'streaming' | 'requested' | 'running' | 'completed' | 'failed' | 'interrupted'; text: string; toolName?: string; argumentsJson?: string; resultJson?: string; candidateId?: string; error?: string; at: string;startedAt?:string;completedAt?:string;durationMs?:number;schema?:{name:string;description:string;inputSchema:Record<string,unknown>} };
export type HarnessProject = { id: string; name: string; createdAt: string; updatedAt: string; workspacePath?: string; workspaceMode?: 'default' | 'custom' };
export type LearningTopic={subject:string;chapter?:string};
export type QuestionRef={id:string;version:string;attemptId?:string};
export type HarnessConversation = { learningTopic?:LearningTopic; id: string; engine?:HarnessEngine; projectId: string | null; title: string; mode: HarnessInput['mode']; revision: number; archived: boolean; createdAt: string; updatedAt: string; workItemId?:string; preset?:PresetSnapshot; presetChoice?:string; classroomId?:string };
export type HarnessHistory = HarnessSession & { prompt: string };
export type HarnessCandidate = { id: string; sessionId: string; conversationId?: string; title: string; content: string; createdAt: string; status: 'candidate'; extensionId: 'candidate-markdown-v1' };
export const harnessProjectSchema = z.strictObject({ name: z.string().trim().min(1).max(80), operationId: z.string().uuid(), workspace: projectWorkspaceSchema.optional() });
export const harnessConversationSchema = z.strictObject({ studyQuestion:z.strictObject({id:z.string().max(150),version:z.string().max(150),attemptId:z.string().max(150).optional()}).optional(),presetId:presetIdSchema.optional(),classroomId:z.string().uuid().optional(),engine:z.enum(harnessEngines).optional(), title: z.string().trim().min(1).max(100), projectId: z.string().uuid().nullable().default(null), mode: z.enum(harnessModes), operationId: z.string().uuid() }).refine(v=>v.mode==='live'||engineOf(v)==='dsh');
export const harnessConversationUpdateSchema = z.strictObject({ presetId:presetIdSchema.optional(),title: z.string().trim().min(1).max(100).optional(), projectId: z.string().uuid().nullable().optional(), archived: z.boolean().optional(), revision: z.number().int().positive() });
export const harnessDraftSchema = z.strictObject({ title: z.string().trim().min(1).max(100), content: z.string().min(1).max(12000) });
export const harnessStartSchema = z.strictObject({ allowRecall:z.literal(true).optional(),previewId: z.string().uuid(), payloadHash: z.string().regex(/^[a-f0-9]{64}$/), operationId: z.string().uuid(), acknowledge: z.literal(true) });
export const harnessConfirmSchema = z.strictObject({ stepId: z.string().uuid(), requestHash: z.string().regex(/^[a-f0-9]{64}$/), operationId: z.string().uuid(), acknowledgeOutbound: z.literal(true) });
export const harnessHeartbeatSchema = z.strictObject({ visible: z.boolean() });
