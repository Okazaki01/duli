import { z } from 'zod';
import { digest, WitnessError } from './protocol.mjs';

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const bucket = z.string().regex(/^[a-z0-9][a-z0-9-]*-[0-9]+$/).max(100);
const region = z.string().regex(/^[a-z]{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
export const MAX_PUBLICATION_BYTES = 512 * 1024 * 1024;
export const MAX_RELEASE_BYTES = 64 * 1024;
export const referenceSchema = z.strictObject({
  bucket,
  region,
  key: z.string().min(1).max(1024).refine(value => !value.startsWith('/') && !/[\\\x00-\x1f\x7f]/.test(value) && !value.split('/').some(part => !part || part === '.' || part === '..')),
  versionId: z.string().min(1).max(1024).refine(value => !['null', 'latest'].includes(value) && !/[\x00-\x20\x7f]/.test(value)),
  sha256: hash,
  size: z.number().int().min(1).max(MAX_PUBLICATION_BYTES),
  encryption: z.enum(['AES256', 'aws:kms']),
  keyId: z.string().min(1).max(1024).nullable(),
}).refine(value => value.encryption === 'AES256' ? value.keyId === null : value.keyId !== null);

const common = { realm: uuid, owner: uuid };
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const authorizationSchema = z.strictObject({ accountRevision: revision, generation: uuid, credentialRevision: revision });
const accessSchema = authorizationSchema.extend({ sessionId: uuid, permissionRevision: revision });
const predecessorSchema = z.strictObject({ intentId: uuid, referenceDigest: hash, purgeApprovalId: uuid });
const intent = { ...common, intentId: uuid, access: accessSchema.optional() };
const current = { ...intent, serviceEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) };
export const storageScopeSchema = z.strictObject({
  bucket,
  region,
  keyPrefix: z.string().min(1).max(900).refine(value => value.endsWith('/') && !value.startsWith('/') && !/[\\\x00-\x1f\x7f]/.test(value) && !value.slice(0, -1).split('/').some(part => !part || part === '.' || part === '..')),
});
const decisionFields = { ...common, decisionId: uuid, semanticSlot: uuid, requestHash: hash,
  contentHash: hash, size: z.number().int().min(1).max(MAX_PUBLICATION_BYTES), purpose: z.literal('new-private-asset'), storage: storageScopeSchema,
  authorization: authorizationSchema.optional(), predecessor: predecessorSchema.optional() };
export const gatewayIdentitySchema = z.strictObject({ ...common, gatewayId: z.string().regex(/^[a-zA-Z0-9._:-]{1,160}$/), incarnation: uuid });
const decisionFactSchema = z.strictObject({ ...decisionFields, publishNotAfterMs: timestamp.optional() });
const uploadStep = z.enum(['allocate','part','complete']);
const partNumber = z.number().int().min(1).max(64);
const uploadText = z.string().min(1).max(1024).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const uploadResult = z.union([
  z.strictObject({ uploadId: uploadText }),
  z.strictObject({ etag: uploadText, size: z.number().int().positive().max(8 * 1024 * 1024) }),
  z.strictObject({ reference: referenceSchema }),
]);
const credentialFields = { ...intent, issuerIncarnation: uuid, kind: z.enum(['publication','read']), scopeHash: hash, policyHash: hash,
  gatewayId: z.string().regex(/^[a-zA-Z0-9._:-]{1,160}$/).optional(), gatewayIncarnation: uuid.optional() };
const validCredentialGateway = value => value.kind === 'read' ? !!value.gatewayId && !!value.gatewayIncarnation :
  value.gatewayId === undefined && value.gatewayIncarnation === undefined;
export const assetCommandSchemas = {
  'asset.issuer.admit': z.strictObject({ ...common, issuerId: z.string().regex(/^[a-zA-Z0-9._:-]{1,160}$/), incarnation: uuid,
    serviceEpoch: revision, notAfterMs: timestamp }),
  'asset.issuer.open': z.strictObject({ ...common, incarnation: uuid }),
  'asset.credential.lookup': z.strictObject(credentialFields).refine(validCredentialGateway),
  'asset.credential.dispatch': z.strictObject({ ...credentialFields, issueId: uuid, requestedAtMs: timestamp,
    durationSeconds: z.number().int().min(900).max(3600), replaceKnownSuccess: z.boolean().optional() }).refine(validCredentialGateway),
  'asset.credential.observe': z.strictObject({ ...common, issueId: uuid, scopeHash: hash, expiresAtMs: timestamp, credentialHash: hash }),
  'asset.credential.abandon': z.strictObject({ ...common, issueId: uuid, scopeHash: hash, reason: z.literal('EXPLICIT_RECONCILIATION') }),
  'asset.credential.status': z.strictObject({ ...common, issuerIncarnation: uuid }),
  'asset.purge.lookup': z.strictObject(intent),
  'asset.purge.approve': z.strictObject({ ...intent, approvalId: uuid, expectedLifecycleRevision: revision, referenceDigest: hash,
    authorization: authorizationSchema, notAfterMs: timestamp }),
  'asset.purge.dispatch': z.strictObject({ ...intent, approvalId: uuid, approvalRevision: revision }),
  'asset.purge.observe': z.strictObject({ ...intent, approvalId: uuid, approvalRevision: revision, dispatchHash: hash,
    outcome: z.literal('ABSENT'), evidenceHash: hash }),
  'asset.upload.lookup': z.strictObject(intent),
  'asset.upload.dispatch': z.strictObject({ ...intent, step: uploadStep, partNumber: partNumber.optional(), sha256: hash.optional(),
    size: z.number().int().positive().max(8 * 1024 * 1024).optional() }).refine(value => value.step === 'part' ?
      value.partNumber !== undefined && value.sha256 !== undefined && value.size !== undefined : value.partNumber === undefined && value.sha256 === undefined && value.size === undefined),
  'asset.upload.observe': z.strictObject({ ...intent, step: uploadStep, partNumber: partNumber.optional(), dispatchHash: hash, result: uploadResult })
    .refine(value => value.step === 'part' ? value.partNumber !== undefined : value.partNumber === undefined),
  'asset.account.admit': z.strictObject({ ...common, expectedRevision: revision.or(z.literal(0)), revision, generation: uuid, credentialRevision: revision }),
  'asset.account.lookup': z.strictObject(common),
  'asset.account.fence': z.strictObject({ ...common, credentialRevision: revision.optional(), operationId: uuid.optional(), sessionId: uuid.optional(), requestHash: hash.optional(), access: accessSchema.optional() })
    .refine(value => value.credentialRevision === undefined ? value.operationId === undefined && value.sessionId === undefined && value.requestHash === undefined && value.access === undefined :
      !!value.operationId && !!value.sessionId && !!value.requestHash && (!value.access || value.access.sessionId === value.sessionId)),
  'asset.session.admit': z.strictObject({ ...common, access: accessSchema, notAfterMs: timestamp }),
  'asset.session.revoke': z.strictObject({ ...common, sessionId: uuid }),
  'asset.access.check': z.strictObject({ ...common, access: accessSchema }),
  'asset.authorize': z.strictObject({ ...decisionFields, publishNotAfterMs: timestamp }),
  'asset.register': z.strictObject({ ...common, decisionId: uuid, access: accessSchema.optional(), requireAuthorization: z.boolean().optional(), requirePredecessor: uuid.optional() }),
  'asset.bind': z.strictObject({ ...intent, reference: referenceSchema }),
  'asset.prepare': z.strictObject(intent),
  'asset.decide': z.strictObject({ ...intent, terminal: z.enum(['COMMITTED', 'CANCELLED']), prepareId: uuid.nullable(), projectionDigest: hash.nullable() }),
  'asset.lookup': z.strictObject(intent),
  'asset.gateway.admit': gatewayIdentitySchema.extend({ serviceEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), gatewayNotAfterMs: timestamp }),
  'asset.gateway.open': z.strictObject({ ...common, incarnation: uuid, access: accessSchema.optional() }),
  'asset.lifecycle': z.strictObject({ ...intent, expectedRevision: revision, deleted: z.boolean() }),
  'asset.read.open': z.strictObject({ ...current, readId: uuid, incarnation: uuid, referenceDigest: hash, lifecycleRevision: revision.optional() }),
  'asset.read.consume': z.strictObject({ ...current, readId: uuid, incarnation: uuid, referenceDigest: hash,
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), offset: z.number().int().nonnegative().max(MAX_PUBLICATION_BYTES),
    length: z.number().int().min(1).max(MAX_RELEASE_BYTES), lifecycleRevision: revision.optional() }),
  'asset.read.close': z.strictObject({ ...current, readId: uuid, incarnation: uuid, lifecycleRevision: revision.optional() }),
};

export function assetAccessContext(value) {
  const parsed = accessSchema.safeParse(value);
  if (!parsed.success) throw new WitnessError('ASSET_ACCESS_INVALID');
  return parsed.data;
}

export function assetInput(action, value) {
  const schema = assetCommandSchemas[action];
  if (!schema) throw new WitnessError('ASSET_ACTION_UNSUPPORTED');
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WitnessError('ASSET_INPUT_INVALID');
  return parsed.data;
}
export function exactReference(value) {
  const parsed = referenceSchema.safeParse(value);
  if (!parsed.success) throw new WitnessError('ASSET_REFERENCE_INVALID');
  return parsed.data;
}
export function referenceDigest(value) { return digest(exactReference(value)); }
export function decisionFact(value) {
  const parsed = decisionFactSchema.safeParse(value);
  if (!parsed.success) throw new WitnessError('ASSET_INPUT_INVALID');
  return parsed.data;
}
export function projectionBinding(intent) {
  const binding = { version: 1, purpose: 'new-private-asset', realm: intent.realm, owner: intent.owner,
    intentId: intent.intentId, assetId: intent.intentId, decisionId: intent.decisionId,
    semanticSlot: intent.semanticSlot, requestHash: intent.requestHash, prepareId: intent.prepareId, storage: intent.storage,
    reference: exactReference(intent.reference) };
  if (Object.hasOwn(intent, 'publishNotAfterMs')) {
    binding.version = 2;
    binding.publishNotAfterMs = timestamp.parse(intent.publishNotAfterMs);
  }
  if (intent.authorization) {
    binding.version = 3;
    binding.authorization = authorizationSchema.parse(intent.authorization);
  }
  if (intent.predecessor) {
    binding.version = 4;
    binding.predecessor = predecessorSchema.parse(intent.predecessor);
  }
  return binding;
}
