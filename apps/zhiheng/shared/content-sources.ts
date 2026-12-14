import { z } from 'zod';
import { contentCollectionSchema } from './content-collections';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const packId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
export const contentSourceCardSchema = z.strictObject({
  format: z.literal('DULI_CONTENT_SOURCE'), formatVersion: z.literal(1),
  name: z.string().trim().min(1).max(120),
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/),
  fingerprint: digest,
  packIds: z.array(packId).min(1).max(100),
});
export const signedContentPacketSchema = z.strictObject({
  sourceFingerprint: digest,
  payloadBase64: z.string().min(1).max(300000).regex(/^[A-Za-z0-9_-]+$/),
  signatureBase64: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
export const signedCollectionSchema = z.strictObject({
  format: z.literal('DULI_SIGNED_COLLECTION'), formatVersion: z.literal(1),
  statement: signedContentPacketSchema, collection: contentCollectionSchema,
});
export const withdrawalFileSchema = z.strictObject({
  format: z.literal('DULI_CONTENT_WITHDRAWALS'), formatVersion: z.literal(1),
  statement: signedContentPacketSchema,
});
const versionDigest = z.strictObject({ packKey: z.string().min(3).max(161), digest });
export const collectionStatementSchema = z.strictObject({
  kind: z.literal('collection'), formatVersion: z.literal(1), sourceFingerprint: digest,
  issuedAt: z.string().datetime(), collectionHash: digest,
  entries: z.array(versionDigest).min(1).max(20),
});
export const withdrawalStatementSchema = z.strictObject({
  kind: z.literal('withdrawals'), formatVersion: z.literal(1), sourceFingerprint: digest,
  sequence: z.number().int().positive().safe(), issuedAt: z.string().datetime(),
  entries: z.array(versionDigest.extend({ reason: z.string().trim().min(1).max(1000) })).max(500),
});
export const contentSourceFactsSchema = z.array(signedContentPacketSchema).max(200).default([]);
export type ContentSourceCard = z.infer<typeof contentSourceCardSchema>;
export type SignedContentPacket = z.infer<typeof signedContentPacketSchema>;
export type SignedCollection = z.infer<typeof signedCollectionSchema>;
export type WithdrawalStatement = z.infer<typeof withdrawalStatementSchema>;
export type ContentSourceRecord = { card: ContentSourceCard; active: boolean; revision: number; registeredAt: string };
export type PackSourceStatus = {
  key: string; digest: string;
  status: 'unverified' | 'verified' | 'signature_missing' | 'source_disabled' | 'withdrawn';
  sourceName?: string; fingerprint?: string; reason?: string; receivedAt?: string; sequence?: number;
};
export type ContentSourceSnapshot = {
  sources: ContentSourceRecord[];
  withdrawals: { fingerprint: string; sourceName: string; sequence: number; receivedAt: string; entries: WithdrawalStatement['entries'] }[];
};
export type SourceCardPreview = { card: ContentSourceCard; fingerprint: string; existing: boolean; affectedKeys: string[] };
export type SignedCollectionPreview = {
  file: SignedCollection; fingerprint: string; sourceName: string;
  added: number; existing: number;
};
export type WithdrawalPreview = {
  file: z.infer<typeof withdrawalFileSchema>; fingerprint: string; sourceName: string;
  statement: WithdrawalStatement; affectedKeys: string[]; alreadyReceived: boolean;
};
