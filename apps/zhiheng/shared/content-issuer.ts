import { z } from 'zod';
import { contentPackSchema } from './p2-contracts';
import { contentCollectionSchema } from './content-collections';
import { signedCollectionSchema, signedContentPacketSchema, withdrawalFileSchema, type ContentSourceCard, type SignedCollection } from './content-sources';
import { workshopLearningPackInputSchema } from './workshop-learning-pack';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const packKey = z.string().min(3).max(161);
export const issuerCreateInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  packIds: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/)).min(1).max(100),
  rightsStatement: z.string().trim().min(4).max(4000),
});
export const issuerCollectionInputSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('library'), issuerId: z.string().uuid(), title: z.string().trim().min(1).max(120), packKeys: z.array(packKey).min(1).max(20) }),
  z.strictObject({ mode: z.literal('file'), issuerId: z.string().uuid(), draft: z.union([contentCollectionSchema, contentPackSchema]) }),
  z.strictObject({ mode: z.literal('workshop'), issuerId: z.string().uuid(), documentId: z.string().uuid(), input: workshopLearningPackInputSchema }),
]);
export const issuerWithdrawalInputSchema = z.strictObject({
  issuerId: z.string().uuid(), packKeys: z.array(packKey).min(1).max(100), reason: z.string().trim().min(1).max(1000),
});
export const issuerUpdateInputSchema = z.strictObject({ issuerId: z.string().uuid(), collectionRecordId: z.string().uuid().nullable() });
export const signedUpdateSchema = z.strictObject({
  format: z.literal('DULI_SIGNED_UPDATE'), formatVersion: z.literal(1),
  collection: signedCollectionSchema.nullable(), withdrawal: withdrawalFileSchema, statement: signedContentPacketSchema,
});
export const updateStatementSchema = z.strictObject({
  kind: z.literal('update'), formatVersion: z.literal(1), sourceFingerprint: hash,
  updateId: z.string().uuid(), createdAt: z.string().datetime(), collectionHash: hash.nullable(),
  withdrawalHash: hash, withdrawalSequence: z.number().int().positive().safe(),
});
export type IssuedVersion = { packKey: string; digest: string; title: string; year: number; issuedAt: string };
export type IssuerView = {
  id: string; card: ContentSourceCard; rightsStatement: string; createdAt: string; active: boolean;
  issued: IssuedVersion[]; withdrawalSequence: number;
  issuanceState?:'active'|'transferred';handover?:{bundleId:string;createdAt:string;digest:string};
};
export type IssuerCollectionRecord = { id: string; issuerId: string; title: string; createdAt: string; packKeys: string[] };
export type IssuerSnapshot = {
  issuers: IssuerView[]; collections: IssuerCollectionRecord[];
  workshops: { id: string; title: string; revision: number; packId: string }[];
};
export type IssuerCreatePreview = { input: z.infer<typeof issuerCreateInputSchema>; affectedKeys: string[]; fingerprint: string };
export type IssuerCollectionPreview = {
  issuerId: string; collection: z.infer<typeof contentCollectionSchema>; fingerprint: string;
  sourceName: string; added: number; existing: number;
  workshopBinding?: { documentId: string; revision: number; contentHash: string; sourcesDigest: string };
};
export type IssuerWithdrawalPreview = {
  input: z.infer<typeof issuerWithdrawalInputSchema>; sequence: number; fingerprint: string;
  sourceName: string; entries: { packKey: string; digest: string; reason: string }[];
};
export type IssuerUpdatePreview = {
  input: z.infer<typeof issuerUpdateInputSchema>; updateId: string; createdAt: string;
  sourceName: string; collection: SignedCollection | null;
  withdrawal: z.infer<typeof withdrawalFileSchema>; withdrawalSequence: number; fingerprint: string;
};
export type SignedUpdate = z.infer<typeof signedUpdateSchema>;
export type UpdatePreview = {
  file: SignedUpdate; fingerprint: string; sourceName: string; added: number; existing: number;
  withdrawalSequence: number; affectedKeys: string[];
};
export type IssuerFile = { filename: string; contents: string; recordId: string; reused: boolean;
  historical?: boolean; currentWithdrawalSequence?: number };
