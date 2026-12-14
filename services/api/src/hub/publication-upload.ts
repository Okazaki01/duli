import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { exactReference, type AssetAccessContext, type AssetIntent, type AssetUpload, type AssetUploadSlot, type ExactAssetReference } from '../../../../packages/recovery-witness/asset-publication.mjs';
import { verifyAssetRequestAcceptance } from '../../../../packages/recovery-witness/asset-acceptance.mjs';
import { verifyExactObject } from '../../../../packages/recovery-witness/exact-object.mjs';
import { digest } from '../../../../packages/recovery-witness/protocol.mjs';
import type { Database } from '../database';
import { fail, type Principal } from '../identity';
import type { S3ObjectStore, S3Part } from './s3-store';

export const PUBLICATION_PART_BYTES = 8 * 1024 * 1024;
type WitnessPort = { call<T = Record<string, unknown>>(action: string, body: unknown, commandId?: string): Promise<T> };
export type PublicationUploadServices = {
  businessPrincipalId: string;
  rootTrust: { rootId: string; publicKey: string };
  // Implementations preflight a currently authorized server-owned identity before returning.
  forUpload(intent: AssetIntent, access: AssetAccessContext): Promise<S3ObjectStore>;
  // This store is restricted to the approved owner prefix and has read-only inventory permissions.
  forReconcile(intent: AssetIntent, access: AssetAccessContext): Promise<S3ObjectStore>;
  // Cancellation uses an independently authorized cleanup identity for this exact intent prefix.
  forCleanup(intent: AssetIntent, access: AssetAccessContext): Promise<S3ObjectStore>;
};
type Step = 'allocate' | 'part' | 'complete';
type PartInput = { number: number; sha256: string; bytes: Buffer };
type Resolution = { status: 'READY' | 'UNKNOWN'; upload: AssetUpload | null };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const keyString = z.string().min(1).max(1024).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const uploadId = z.string().min(1).max(1024).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const tag = z.string().min(1).max(1024).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const partSchema = z.strictObject({ partNumber: z.number().int().min(1).max(64), etag: tag,
  size: z.number().int().min(1).max(PUBLICATION_PART_BYTES) });
const allocateSpec = z.strictObject({ key: keyString });
const partSpec = z.strictObject({ key: keyString, uploadId, partNumber: z.number().int().min(1).max(64),
  sha256: hash, size: z.number().int().min(1).max(PUBLICATION_PART_BYTES) });
const completeSpec = z.strictObject({ key: keyString, uploadId, parts: z.array(partSchema).min(1).max(64), sha256: hash,
  size: z.number().int().positive().max(512 * 1024 * 1024) });
const observationSchemas = {
  allocate: z.strictObject({ uploadId }),
  part: z.strictObject({ etag: tag, size: z.number().int().min(1).max(PUBLICATION_PART_BYTES) }),
  complete: z.strictObject({ reference: z.unknown() }),
};
const invalid = (): never => fail(503, 'ASSET_UPLOAD_STATE_INVALID', '资料上传状态暂不可用。');
const conflict = (): never => fail(409, 'ASSET_UPLOAD_STEP_CONFLICT', '原分片内容与本次请求不一致。');
const slotName = (step: Step, number?: number) => step === 'part' ? `part:${number}` : step;
const plan = (step: Step, part?: { number: number; sha256: string; size: number }) =>
  digest(step === 'part' ? { step, partNumber: part?.number, sha256: part?.sha256, size: part?.size } : { step });

export class AssetPublicationUpload {
  private readonly scope: { realm: string; owner: string; intentId: string; access: AssetAccessContext };
  private readonly expectedKey: string;
  constructor(private readonly db: Database, private readonly actor: Principal, private readonly generation: string,
    private readonly intent: AssetIntent, private readonly access: AssetAccessContext,
    private readonly witness: WitnessPort, private readonly services: PublicationUploadServices,
    private readonly accessNotAfterMs: number) {
    this.scope = { realm: intent.realm, owner: intent.owner, intentId: intent.intentId, access };
    this.expectedKey = `${intent.storage.keyPrefix}${intent.intentId}/payload.bin`;
    if (actor.id !== intent.owner || !intent.authorization || !intent.publishNotAfterMs ||
        !Number.isSafeInteger(accessNotAfterMs) || accessNotAfterMs < 1 ||
        !services || !services.rootTrust || typeof services.rootTrust.rootId !== 'string' ||
        typeof services.rootTrust.publicKey !== 'string' || typeof services.businessPrincipalId !== 'string' ||
        !services.businessPrincipalId || typeof services.forUpload !== 'function' ||
        typeof services.forReconcile !== 'function' || typeof services.forCleanup !== 'function') invalid();
  }
  private checkedStore(store: S3ObjectStore, write: boolean): S3ObjectStore {
    if (!store || store.bucket !== this.intent.storage.bucket || typeof store.keyPrefix !== 'string' ||
        !store.keyPrefix || !store.keyPrefix.startsWith(this.intent.storage.keyPrefix) ||
        !this.expectedKey.startsWith(store.keyPrefix) || this.expectedKey.length <= store.keyPrefix.length ||
        (write && store.encryption !== 'AES256')) return invalid();
    return store;
  }
  private validate(upload: AssetUpload | null): AssetUpload | null {
    if (upload === null) return null;
    if (!upload || upload.key !== this.expectedKey || upload.partSize !== PUBLICATION_PART_BYTES ||
        upload.partsTotal !== Math.ceil(this.intent.size / PUBLICATION_PART_BYTES) ||
        !upload.slots || typeof upload.slots !== 'object' || Array.isArray(upload.slots)) return invalid();
    for (const [name, slot] of Object.entries(upload.slots)) {
      if (!slot || typeof slot !== 'object' || !hash.safeParse(slot.requestHash).success ||
          !slot.spec || digest(slot.spec) !== slot.requestHash || !Object.hasOwn(slot, 'observed')) return invalid();
      let parsed: { key: string; sha256?: string; size?: number };
      if (name === 'allocate') parsed = allocateSpec.parse(slot.spec);
      else if (name === 'complete') parsed = completeSpec.parse(slot.spec);
      else {
        const match = /^part:([1-9]|[1-5][0-9]|6[0-4])$/.exec(name);
        if (!match) return invalid();
        const part = partSpec.parse(slot.spec);
        parsed = part;
        const number = Number(match[1]);
        if (part.partNumber !== number || number > upload.partsTotal ||
            part.size !== Math.min(PUBLICATION_PART_BYTES, this.intent.size - (number - 1) * PUBLICATION_PART_BYTES)) return invalid();
      }
      if (parsed.key !== this.expectedKey) return invalid();
      if (name === 'complete' && (parsed.sha256 !== this.intent.contentHash || parsed.size !== this.intent.size)) return invalid();
      if (slot.observed !== null) {
        const step: Step = name === 'allocate' ? 'allocate' : name === 'complete' ? 'complete' : 'part';
        const observed = observationSchemas[step].parse(slot.observed);
        if (step === 'part' && (observed as { size: number }).size !== parsed.size) return invalid();
        if (step === 'complete') this.reference((observed as { reference: unknown }).reference);
      }
    }
    return upload;
  }
  private reference(value: unknown): ExactAssetReference {
    const reference = exactReference(value);
    if (reference.bucket !== this.intent.storage.bucket || reference.region !== this.intent.storage.region ||
        reference.key !== this.expectedKey || reference.sha256 !== this.intent.contentHash || reference.size !== this.intent.size ||
        reference.encryption !== 'AES256' || reference.keyId !== null) return invalid();
    return reference;
  }
  private async lookup(): Promise<AssetUpload | null> {
    const result = await this.witness.call<{ upload: AssetUpload | null; release: boolean }>('asset.upload.lookup', this.scope);
    if (!result || result.release !== false || !Object.hasOwn(result, 'upload')) return invalid();
    return this.validate(result.upload);
  }
  private async journal(name: string, planHash: string, rootHash: string | null = null, observedHash: string | null = null) {
    const response = (await this.db.identity.query('SELECT hub.publication_upload_record($1,$2,$3,$4,$5,$6,$7,$8,$9) result',
      [this.actor.id, this.actor.sessionId, this.actor.permissionRevision ?? 1, this.generation, this.intent.intentId,
        name, planHash, rootHash, observedHash])).rows[0].result;
    if (response?.status !== 'RECORDED') {
      const code = typeof response?.code === 'string' && /^UPLOAD_JOURNAL_[A-Z_]+$/.test(response.code)
        ? response.code : 'ASSET_UPLOAD_JOURNAL_UNAVAILABLE';
      fail(409, code, '资料上传记录需要核对。');
    }
  }
  private planFor(name: string, slot: AssetUploadSlot): string {
    if (name === 'allocate' || name === 'complete') return plan(name);
    const value = partSpec.parse(slot.spec);
    return plan('part', { number: value.partNumber, sha256: value.sha256, size: value.size });
  }
  private async project(upload: AssetUpload) {
    for (const [name, slot] of Object.entries(upload.slots))
      await this.journal(name, this.planFor(name, slot), slot.requestHash, slot.observed === null ? null : digest(slot.observed));
  }
  private async observe(step: Step, upload: AssetUpload, result: unknown, number?: number): Promise<AssetUpload> {
    const name = slotName(step, number), original = upload.slots[name];
    if (!original) return invalid();
    observationSchemas[step].parse(result);
    const response = await this.witness.call<{ upload: AssetUpload; release: boolean }>('asset.upload.observe', {
      ...this.scope, step, ...(step === 'part' ? { partNumber: number } : {}), dispatchHash: original.requestHash, result,
    });
    const current = this.validate(response?.upload);
    if (!current || response.release !== false || !current.slots[name]?.observed ||
        digest(current.slots[name].observed) !== digest(result)) return invalid();
    await this.journal(name, this.planFor(name, current.slots[name]), current.slots[name].requestHash, digest(result));
    return current;
  }
  private existing(upload: AssetUpload | null, step: Step, part?: PartInput): AssetUploadSlot | undefined {
    const slot = upload?.slots[slotName(step, part?.number)];
    if (slot && step === 'part') {
      const spec = partSpec.parse(slot.spec);
      if (!part || spec.partNumber !== part.number || spec.sha256 !== part.sha256 || spec.size !== part.bytes.length) return conflict();
    }
    return slot;
  }
  private async dispatch(step: Step, part?: PartInput): Promise<
    { status: 'UNKNOWN' } | { status: 'KNOWN'; upload: AssetUpload; store: S3ObjectStore; send: boolean }> {
    const name = slotName(step, part?.number), planHash = plan(step, part && { number: part.number, sha256: part.sha256, size: part.bytes.length });
    await this.journal(name, planHash);
    const store = this.checkedStore(await this.services.forUpload(this.intent, this.access), true);
    const action = 'asset.upload.dispatch';
    const body = { ...this.scope, step, ...(part ? { partNumber: part.number, sha256: part.sha256, size: part.bytes.length } : {}) };
    const commandId = randomUUID();
    let response: { upload: AssetUpload; send: boolean; release: boolean; acceptance?: unknown };
    try { response = await this.witness.call(action, body, commandId); }
    catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (typeof code === 'string' && /^ASSET_[A-Z0-9_]+$/.test(code)) throw error;
      return { status: 'UNKNOWN' };
    }
    try {
      const upload = this.validate(response?.upload), slot = upload?.slots[name];
      if (!upload || !slot || typeof response.send !== 'boolean' || response.release !== response.send) return invalid();
      this.existing(upload, step, part);
      if (response.send) {
        if (slot.observed !== null) return invalid();
        verifyAssetRequestAcceptance(response.acceptance, { realm: this.scope.realm,
          commandKey: digest([this.scope.realm, this.services.businessPrincipalId, action, commandId]),
          requestHash: digest({ action, body }), notAfterMs: Math.min(this.intent.publishNotAfterMs!, this.accessNotAfterMs) }, this.services.rootTrust);
      }
      await this.journal(name, planHash, slot.requestHash, slot.observed === null ? null : digest(slot.observed));
      return { status: 'KNOWN', upload, store, send: response.send };
    } catch { return { status: 'UNKNOWN' }; }
  }
  private async reconcileSlot(upload: AssetUpload, name: string, store: S3ObjectStore): Promise<AssetUpload> {
    const slot = upload.slots[name];
    if (!slot || slot.observed !== null) return upload;
    if (name === 'allocate') {
      const candidates = await store.findMultipart(this.expectedKey);
      if (candidates.length !== 1 || !uploadId.safeParse(candidates[0]).success) return upload;
      return this.observe('allocate', upload, { uploadId: candidates[0] });
    }
    if (name.startsWith('part:')) {
      const spec = partSpec.parse(slot.spec);
      const matches = (await store.listAllParts({ key: spec.key, uploadId: spec.uploadId })).filter(part => part.partNumber === spec.partNumber);
      if (matches.length !== 1 || matches[0].size !== spec.size || !tag.safeParse(matches[0].etag).success) return upload;
      return this.observe('part', upload, { etag: matches[0].etag, size: spec.size }, spec.partNumber);
    }
    const spec = completeSpec.parse(slot.spec), matching: ExactAssetReference[] = [];
    let keyMarker: string | undefined, versionMarker: string | undefined;
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const page = await store.inventory(keyMarker, versionMarker);
      for (const item of page.objects) {
        if (item.key !== spec.key || !item.version || item.version === 'null') continue;
        const candidate = this.reference({ bucket: this.intent.storage.bucket, region: this.intent.storage.region, key: spec.key,
          versionId: item.version, sha256: spec.sha256, size: spec.size, encryption: 'AES256', keyId: null });
        try { await verifyExactObject(store, candidate, { region: this.intent.storage.region }); matching.push(candidate); }
        catch (error) {
          // An unavailable version is not evidence that the candidate is different.
          if ((error as { code?: string }).code !== 'ASSET_OBJECT_MISMATCH') return upload;
        }
        if (matching.length > 1) return upload;
      }
      if (!page.more) return matching.length === 1 ? this.observe('complete', upload, { reference: matching[0] }) : upload;
      if (!page.keyMarker || (page.keyMarker === keyMarker && page.versionMarker === versionMarker)) return invalid();
      keyMarker = page.keyMarker; versionMarker = page.versionMarker;
    }
    return upload;
  }
  async reconcile(): Promise<Resolution> {
    let upload = await this.lookup();
    if (!upload) return { status: 'UNKNOWN', upload: null };
    await this.project(upload);
    if (Object.values(upload.slots).some(slot => slot.observed === null)) {
      const store = this.checkedStore(await this.services.forReconcile(this.intent, this.access), false);
      for (const name of Object.keys(upload.slots)) {
        try { upload = await this.reconcileSlot(upload, name, store); }
        catch { return { status: 'UNKNOWN', upload }; }
      }
    }
    return { status: Object.values(upload.slots).some(slot => slot.observed === null) ? 'UNKNOWN' : 'READY', upload };
  }
  private async execute(step: Step, part?: PartInput): Promise<Resolution> {
    let current = await this.lookup();
    const prior = this.existing(current, step, part);
    if (prior) {
      if (prior.observed === null) return this.reconcile();
      await this.project(current!);
      return { status: 'READY', upload: current };
    }
    const dispatched = await this.dispatch(step, part);
    if (dispatched.status === 'UNKNOWN') return { status: 'UNKNOWN', upload: current };
    current = dispatched.upload;
    if (!dispatched.send) return current.slots[slotName(step, part?.number)].observed === null ? this.reconcile() : { status: 'READY', upload: current };
    try {
      if (step === 'allocate') {
        const spec = allocateSpec.parse(current.slots.allocate.spec);
        const response = await dispatched.store.createMultipart({ key: spec.key, sha256: this.intent.contentHash, signal: AbortSignal.timeout(30000) });
        current = await this.observe('allocate', current, { uploadId: response.uploadId });
      } else if (step === 'part') {
        const spec = partSpec.parse(current.slots[slotName(step, part?.number)].spec);
        const response = await dispatched.store.uploadPart({ key: spec.key, uploadId: spec.uploadId, partNumber: spec.partNumber,
          body: part!.bytes, signal: AbortSignal.timeout(120000) });
        current = await this.observe('part', current, { etag: response.etag, size: response.size }, spec.partNumber);
      } else {
        const spec = completeSpec.parse(current.slots.complete.spec);
        const response = await dispatched.store.complete({ key: spec.key, uploadId: spec.uploadId, parts: spec.parts as S3Part[],
          ifAbsent: false, signal: AbortSignal.timeout(120000) });
        const reference = this.reference({ bucket: this.intent.storage.bucket, region: this.intent.storage.region, key: spec.key,
          versionId: response.versionId, sha256: spec.sha256, size: spec.size, encryption: 'AES256', keyId: null });
        await verifyExactObject(dispatched.store, reference, { region: this.intent.storage.region });
        current = await this.observe('complete', current, { reference });
      }
      return { status: 'READY', upload: current };
    } catch { return { status: 'UNKNOWN', upload: current }; }
  }
  allocate() { return this.execute('allocate'); }
  async part(number: number, sha256: string, bytes: Buffer) {
    if (!Number.isInteger(number) || number < 1 || number > 64 || !hash.safeParse(sha256).success || !Buffer.isBuffer(bytes) ||
        !bytes.length || bytes.length > PUBLICATION_PART_BYTES || createHash('sha256').update(bytes).digest('hex') !== sha256)
      return fail(400, 'ASSET_UPLOAD_PART_INVALID', '请核对分片内容与摘要。');
    const expected = Math.min(PUBLICATION_PART_BYTES, this.intent.size - (number - 1) * PUBLICATION_PART_BYTES);
    if (expected <= 0 || bytes.length !== expected) return fail(400, 'ASSET_UPLOAD_PART_INVALID', '请核对分片大小。');
    return this.execute('part', { number, sha256, bytes });
  }
  async complete() {
    const result = await this.execute('complete');
    const value = result.upload?.slots.complete?.observed;
    return { status: result.status, reference: value?.reference ? this.reference(value.reference) : undefined };
  }
  async cancel() {
    try {
      let upload = await this.lookup();
      if (!upload) return { cleanup: 'NOT_REQUIRED' as const };
      if (upload.slots.allocate?.observed === null) {
        const found = await this.reconcile(); upload = found.upload;
      }
      const id = upload?.slots.allocate?.observed?.uploadId;
      if (!id) return { cleanup: 'UNKNOWN' as const };
      const cleanup = this.checkedStore(await this.services.forCleanup(this.intent, this.access), false);
      try { await cleanup.abort({ key: this.expectedKey, uploadId: id, signal: AbortSignal.timeout(30000) }); }
      catch (error) { if ((error as { code?: string }).code !== 'NOT_FOUND') throw error; }
      return { cleanup: 'REQUESTED' as const };
    } catch { return { cleanup: 'UNKNOWN' as const }; }
  }
}
