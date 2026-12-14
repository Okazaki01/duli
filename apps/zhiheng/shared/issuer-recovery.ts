import {z} from 'zod';

export const issuerRecoveryPlainLimit=6*1024*1024;
export const issuerRecoveryFileLimit=9*1024*1024;
export const issuerRecoveryPasswordSchema=z.string().min(12).max(128);
const encoded=(length:number)=>z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${length}}$`));
export const issuerRecoveryEnvelopeSchema=z.strictObject({
  format:z.literal('DULI_ISSUER_RECOVERY'),formatVersion:z.literal(1),bundleId:z.string().uuid(),
  createdAt:z.string().datetime(),mode:z.enum(['backup','handover']),issuerFingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  kdf:z.strictObject({algorithm:z.literal('scrypt'),N:z.literal(32768),r:z.literal(8),p:z.literal(1),salt:encoded(22)}),
  cipher:z.strictObject({algorithm:z.literal('aes-256-gcm'),iv:encoded(16),tag:encoded(22),
    ciphertext:z.string().min(1).max(Math.ceil(issuerRecoveryPlainLimit*4/3)).regex(/^[A-Za-z0-9_-]+$/)}),
});
export type IssuerRecoveryEnvelope=z.infer<typeof issuerRecoveryEnvelopeSchema>;
export type IssuerRecoveryHeader=Pick<IssuerRecoveryEnvelope,'bundleId'|'createdAt'|'mode'|'issuerFingerprint'>;
export type IssuerRecoveryExportPreview={issuerId:string;fingerprint:string;name:string;sourceFingerprint:string;
  versions:number;collections:number;operations:number;withdrawalSequence:number;mode:'backup'|'handover';notices:string[]};
export type IssuerRecoveryRestorePreview={tokenId:string;fingerprint:string;bundleId:string;createdAt:string;mode:'backup'|'handover';
  issuerId:string;name:string;sourceFingerprint:string;versions:number;collections:number;operations:number;withdrawalSequence:number;
  expiresAt:string;alreadyRestored:boolean;notices:string[]};
export type IssuerRecoveryResult={bundleId:string;issuerId:string;restoredAt:string;mode:'backup'|'handover';reused:boolean};
