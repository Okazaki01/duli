import {outputLimitSchema} from './output-limit';
import { z } from "zod";
import { profileSchema } from '../../../packages/contracts/src/learning-profile';
import { taskInputSchema } from '../../../packages/contracts/src/learning-plan';
export { profileSchema } from '../../../packages/contracts/src/learning-profile';
import {reasoningProfileSchema,reasoningSelectionSchema} from './reasoning';
import type { StudyHubSnapshot, HubBackup } from './hub-contracts';
export const subjects = [
  { id: "accounting", name: "会计", short: "会计" },
  { id: "audit", name: "审计", short: "审计" },
  { id: "finance", name: "财务成本管理", short: "财管" },
  { id: "strategy", name: "公司战略与风险管理", short: "战略" },
  { id: "law", name: "经济法", short: "经济法" },
  { id: "tax", name: "税法", short: "税法" },
] as const;
export type SubjectId = (typeof subjects)[number]["id"];
export const context = Object.freeze({
  systemId: "CN_CPA",
  stageId: "professional",
  syllabusYear: 2026,
  packVersion: "CN-DEMO-2026-v1",
});
export type Profile = z.infer<typeof profileSchema>;
export interface Question {
  id: string;
  systemId: "CN_CPA";
  packVersion: string;
  subject: SubjectId;
  title: string;
  stem: string;
  options: string[];
  correct: number;
  explanation: string;
  knowledge: string;
  difficulty: string;
  sourceLabel: string;
}
export type PublicQuestion = Omit<Question, "correct" | "explanation">;
export interface Attempt {
  id: string;
  questionId: string;
  choice: number;
  correct: boolean;
  createdAt: string;
  idempotencyKey: string;
}
export interface Task {
  id: string;
  title: string;
  subject: string;
  minutes: number;
  dueDate: string;
  done: boolean;
}
export interface Note {
  id: string;
  title: string;
  content: string;
  subject: string;
  updatedAt: string;
  revision?: number;
}
export const attemptSchema = z.object({
  questionId: z.string().max(80),
  choice: z.number().int().min(0).max(3),
  systemId: z.literal("CN_CPA"),
  packVersion: z.literal("CN-DEMO-2026-v1"),
  idempotencyKey: z.string().uuid(),
});
export const taskSchema = taskInputSchema;
export const noteSchema = z.object({
  title: z.string().trim().min(1).max(120),
  content: z.string().max(20000),
  subject: z.string().max(30),
});
export const providerSchema = z.object({
  name: z.string().trim().min(1).max(50),
  type: z.enum(["openai-chat", "openai-responses", "anthropic", "ollama"]),
  baseUrl: z.string().url().max(500),
  model: z.string().trim().min(1).max(120),
  apiKey: z.string().max(2000).optional(),
  dailyLimit: z.number().int().min(1).max(10000).optional(),
  enabled: z.boolean(),
  maxOutputTokens: outputLimitSchema.optional(),
  thinking: z.enum(['auto','disabled','enabled']).optional(),
  reasoning:reasoningProfileSchema.optional(),
  reasoningEffort:reasoningSelectionSchema.optional(),
  jsonOutput: z.boolean().optional(),
  publicDns: z.boolean().optional(),
  pricing: z.object({inputPerMillionUsd:z.number().nonnegative().max(10000),outputPerMillionUsd:z.number().nonnegative().max(10000),source:z.string().min(1).max(1000),checkedAt:z.string().datetime(),status:z.enum(['public-ceiling','user-estimate'])}).optional(),
});
export type ProviderInput = z.infer<typeof providerSchema>;
export interface Provider extends Omit<ProviderInput, "apiKey"> {
  authMode?: 'chatgpt-plan';
  id: string;
  hasKey: boolean;
  createdAt: string;
  supplierId?: string;
  supplierName?: string;
  supplierIdentifier?: string;
  supplierEnabled?: boolean;
  modelEnabled?: boolean;
  harnesses?: import('./harness').HarnessEngine[];
}
export interface State {
  learningCore?: import('./learning-core').CoreSnapshot;
  p2?: import('./p2-contracts').P2Snapshot;
  studyHub?: StudyHubSnapshot;
  runtime?: { mode: "desktop" | "local-personal" | "account-web"; appVersion: string };
  accountWeb?: { versions: Record<import('../../../packages/contracts/src/account-web').AccountWebDomain, number>; deleted: Record<import('../../../packages/contracts/src/account-web').AccountWebDomain, boolean> };
  profile: Profile;
  questions: PublicQuestion[];
  attempts: Attempt[];
  tasks: Task[];
  notes: Note[];
  providers: Provider[];
  modelRuns: {
    id: string;
    providerId: string;
    status: string;
    createdAt: string;
  }[];
}
