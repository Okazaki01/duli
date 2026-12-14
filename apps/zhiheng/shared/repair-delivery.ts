import { z } from 'zod';

const uuid = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const deliveryEvidenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('source'), candidateId: uuid, runId: uuid }),
  z.strictObject({ kind: z.literal('json'), runId: uuid }),
]);
export type DeliveryEvidence = z.infer<typeof deliveryEvidenceSchema>;
export type DeliveryFacts = {
  evidence: DeliveryEvidence;
  proposalId: string;
  ticketId: string;
  ticketRevision: number;
  proposalRevision: number;
  contentHash: string;
  workspaceId: string;
  workspaceRevision: number;
  contractId: string;
  beforeHash: string;
  afterHash: string;
  verification: { result: 'passed'; version: string; notes: string; at: string; source: 'user-recorded' };
  testSummary: string;
};
export type DeliveryRuntime = { version: string; packaged: boolean; edition: 'desktop' | 'web'; startedAt: string };
export type DeliveryOption = { evidence: DeliveryEvidence; title: string; eligible: boolean; reason?: string };
export type DeliveryRecord = {
  id: string;
  revision: number;
  status: 'active' | 'withdrawn';
  title: string;
  summary: string;
  targetVersion: string;
  createdAt: string;
  facts: DeliveryFacts;
  factsHash: string;
  adoption?: { status: 'user-adopted' | 'user-rejected'; note: string; at: string };
  withdrawn?: { note: string; at: string };
  history: { revision: number; action: 'created' | 'adoption' | 'withdrawn'; at: string; note: string }[];
};
export type DeliveryView = {
  record: DeliveryRecord;
  evidenceStatus: 'current' | 'changed' | 'unavailable';
  reason?: string;
  fingerprint: string;
  unread: boolean;
  runtime: DeliveryRuntime;
  versionMatches: boolean;
};
export type DeliveryState = { runtime: DeliveryRuntime; options: DeliveryOption[]; deliveries: DeliveryView[]; unread: number };
export const deliveryPreviewSchema = z.strictObject({
  proposalId: uuid, evidence: deliveryEvidenceSchema,
  targetVersion: z.string().trim().regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/).max(80),
  title: z.string().trim().min(2).max(120), summary: z.string().trim().min(2).max(1500),
});
export type DeliveryPreviewInput = z.infer<typeof deliveryPreviewSchema>;
export type DeliveryPreview = {
  id: string;
  payloadHash: string;
  expiresAt: string;
  input: DeliveryPreviewInput;
  facts: DeliveryFacts;
  runtime: DeliveryRuntime;
};
export const deliveryCommitSchema = z.strictObject({ operationId: uuid, previewId: uuid, payloadHash: hash, acknowledge: z.literal(true) });
