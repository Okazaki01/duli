import { z } from 'zod';
import type { CodeContract, CodeChange, CodeRun } from './code-workspace';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const sourceScopeSchema = z.strictObject({
  workspaceId: z.string().uuid(),
  revision: z.number().int().positive(),
  currentHash: hash,
  paths: z.array(z.string().min(1).max(1024)).min(1).max(40)
    .refine(paths => new Set(paths).size === paths.length),
  allowCandidate: z.literal(true),
});
export type SourceScope = z.infer<typeof sourceScopeSchema>;
export type SourceSnapshot = {
  workspaceId: string;
  name: string;
  revision: number;
  currentHash: string;
  proposalId: string;
  ticketId: string;
  ticketRevision: number;
  decisionRevision: number;
  contentHash: string;
  files: { path: string; content: string; bytes: number; sha256: string }[];
};
export const sourceCandidateInputSchema = z.strictObject({
  operationId: z.string().uuid(),
  snapshotHash: hash,
  title: z.string().trim().min(2).max(150),
  explanation: z.string().trim().min(2).max(4000),
  risks: z.string().max(2000),
  changes: z.array(z.strictObject({ path: z.string().min(1).max(1024), content: z.string().max(262144) }))
    .min(1).max(40).refine(changes => new Set(changes.map(change => change.path)).size === changes.length),
  testFiles: z.array(z.string().min(1).max(1024)).min(1).max(10)
    .refine(paths => new Set(paths).size === paths.length),
});
export type SourceCandidateInput = z.infer<typeof sourceCandidateInputSchema>;
export type SourceCandidateBinding = {
  grantId: string;
  sourceDigest: string;
  documentHash: string;
  scope: SourceScope;
};
export type SourceCandidate = {
  id: string;
  binding: SourceCandidateBinding;
  proposalId: string;
  title: string;
  explanation: string;
  risks: string;
  changes: CodeChange[];
  testFiles: string[];
  contentHash: string;
  createdAt: string;
  adoptedContractId?: string;
  adoptedAt?: string;
  verifications?: {
    operationId: string;
    runId: string;
    result: 'passed' | 'failed' | 'unknown';
    version: string;
    notes: string;
    at: string;
    proposalDecisionRevision: number;
  }[];
};
export type SourceCandidateState = {
  candidates: (SourceCandidate & { usable: boolean; reason?: string; contract?: CodeContract; runs: CodeRun[];
    verificationTarget?: { proposalId: string; revision: number; contentHash: string };
  })[];
};
