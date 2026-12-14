import {z} from 'zod';

const version = z.string().regex(/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const programReleaseSchema = z.strictObject({
  appId: z.literal('cn.zhiheng.cpa'), channel: z.literal('internal-preview'),
  platform: z.literal('win32'), arch: z.literal('x64'),
  version, releaseSequence: z.number().int().positive().safe(), issuedAt: z.string().datetime(),
  minimumSourceVersion: version, maximumSourceVersion: version,
  notes: z.string().min(1).max(8000),
  artifact: z.strictObject({kind: z.literal('nsis'), bytes: z.number().int().positive().max(1073741824), sha256: hash}),
});
export const programEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(1), keyId: hash,
  payloadBase64: z.string().min(1).max(22000).regex(/^[A-Za-z0-9_-]+$/),
  signatureBase64: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
export const programPrepareSchema = z.strictObject({manifest: programEnvelopeSchema, operationId: z.string().uuid()});
export const programInstallSchema = z.strictObject({candidateId: z.string().uuid(), operationId: z.string().uuid(), acknowledge: z.literal(true)});
export type ProgramRelease = z.infer<typeof programReleaseSchema>;
export type ProgramEnvelope = z.infer<typeof programEnvelopeSchema>;
export type ProgramTrust = {keyId: string; publicKeySpki: string};
export type ProgramCandidate = {
  id: string; operationId: string; manifestHash: string; release: ProgramRelease; preparedAt: string;
  state: 'copying' | 'verified' | 'handoff' | 'awaiting-verification' | 'completed' | 'failed' | 'unknown';
  fromVersion: string; code?: string; nonce?: string;
  installOperationId?: string;
};
export type ProgramUpdateSnapshot = {
  available: boolean; keyId: string | null; candidate: ProgramCandidate | null; message?: string;
};
export function compareProgramVersions(left: string, right: string) {
  version.parse(left); version.parse(right);
  const a = left.split('.').map(Number), b = right.split('.').map(Number);
  for (let index = 0; index < 3; index++) { if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1; }
  return 0;
}
