import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { exactReference, referenceDigest, type AssetAccessContext, type AssetIntent, type ExactAssetReference } from '../../../../packages/recovery-witness/asset-publication.mjs';
import { verifyAssetRequestAcceptance } from '../../../../packages/recovery-witness/asset-acceptance.mjs';
import { digest } from '../../../../packages/recovery-witness/protocol.mjs';
import type { Database } from '../database';
import { fail, type Principal } from '../identity';
import type { S3ObjectStore } from './s3-store';

type WitnessPort = { call<T = Record<string, unknown>>(action: string, body: unknown, commandId?: string): Promise<T> };
type Approval = { approvalId: string; expectedLifecycleRevision: number; referenceDigest: string;
  authorization: { accountRevision: number; generation: string; credentialRevision: number }; notAfterMs: number };
type Purge = { approval: Approval; approvalRevision: number; previousApprovalIds: string[];
  dispatch: null | { approvalId: string; approvalRevision: number; requestHash: string;
    spec: { bucket: string; region: string; key: string; versionId: string; referenceDigest: string } };
  observed: null | { outcome: 'ABSENT'; evidenceHash: string } };
export type PublicationPurgeServices = {
  businessPrincipalId: string;
  rootTrust: { rootId: string; publicKey: string };
  // Providers preflight the server-owned identity and restrict it to this exact key.
  forPurge(intent: AssetIntent, access: AssetAccessContext): Promise<S3ObjectStore>;
  forReconcile(intent: AssetIntent, access: AssetAccessContext): Promise<S3ObjectStore>;
};
type Status = 'NOT_APPROVED' | 'APPROVED' | 'STALE' | 'UNKNOWN' | 'ABSENT';
const uuid = z.string().uuid().transform(value => value.toLowerCase());
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const invalid = (): never => fail(503, 'ASSET_PURGE_STATE_INVALID', '资料删除状态暂不可用。');

export class AssetPublicationPurge {
  private readonly scope: { realm: string; owner: string; intentId: string; access: AssetAccessContext };
  private readonly reference: ExactAssetReference;
  private readonly referenceHash: string;
  constructor(private readonly db: Database, private readonly actor: Principal, private readonly generation: string,
    private readonly intent: AssetIntent, private readonly access: AssetAccessContext,
    private readonly witness: WitnessPort, private readonly services: PublicationPurgeServices,
    private readonly accessNotAfterMs: number) {
    this.scope = { realm: uuid.parse(intent.realm), owner: uuid.parse(intent.owner), intentId: uuid.parse(intent.intentId), access };
    this.reference = exactReference(intent.reference);
    this.referenceHash = referenceDigest(this.reference);
    if (actor.id !== intent.owner || !intent.authorization || intent.state !== 'COMMITTED' ||
        this.reference.bucket !== intent.storage.bucket || this.reference.region !== intent.storage.region ||
        !this.reference.key.startsWith(intent.storage.keyPrefix) || this.reference.key.length <= intent.storage.keyPrefix.length ||
        this.reference.sha256 !== intent.contentHash || this.reference.size !== intent.size ||
        this.reference.encryption !== 'AES256' || this.reference.keyId !== null ||
        !Number.isSafeInteger(accessNotAfterMs) || accessNotAfterMs < 1 || !services?.rootTrust?.rootId ||
        !services.rootTrust.publicKey || !services.businessPrincipalId || typeof services.forPurge !== 'function' ||
        typeof services.forReconcile !== 'function') invalid();
  }
  private checkedStore(store: S3ObjectStore): S3ObjectStore {
    if (!store || store.bucket !== this.reference.bucket || typeof store.keyPrefix !== 'string' || !store.keyPrefix ||
        !store.keyPrefix.startsWith(this.intent.storage.keyPrefix) || !this.reference.key.startsWith(store.keyPrefix) ||
        this.reference.key.length <= store.keyPrefix.length) return invalid();
    return store;
  }
  private validate(purge: Purge | null): Purge | null {
    if (purge === null) return null;
    if (!purge || !purge.approval || !uuid.safeParse(purge.approval.approvalId).success ||
        !revision.safeParse(purge.approvalRevision).success || !revision.safeParse(purge.approval.expectedLifecycleRevision).success ||
        purge.approval.referenceDigest !== this.referenceHash || !Number.isSafeInteger(purge.approval.notAfterMs) ||
        purge.approval.notAfterMs < 1 || !purge.approval.authorization ||
        !Array.isArray(purge.previousApprovalIds) || purge.previousApprovalIds.some(id => !uuid.safeParse(id).success)) return invalid();
    if (purge.dispatch) {
      const item = purge.dispatch, spec = item.spec;
      if (item.approvalId !== purge.approval.approvalId || item.approvalRevision !== purge.approvalRevision ||
          !hash.safeParse(item.requestHash).success || !spec || digest(spec) !== item.requestHash ||
          spec.bucket !== this.reference.bucket || spec.region !== this.reference.region || spec.key !== this.reference.key ||
          spec.versionId !== this.reference.versionId || spec.referenceDigest !== this.referenceHash) return invalid();
    }
    if (purge.observed && (!purge.dispatch || purge.observed.outcome !== 'ABSENT' || !hash.safeParse(purge.observed.evidenceHash).success)) return invalid();
    return purge;
  }
  private async lookup(): Promise<Purge | null> {
    const result = await this.witness.call<{ purge: Purge | null; release: boolean }>('asset.purge.lookup', this.scope);
    if (!result || result.release !== false || !Object.hasOwn(result, 'purge')) return invalid();
    return this.validate(result.purge);
  }
  private async journal(purge: Purge) {
    const plan = digest({ intentId: this.scope.intentId, approvalId: purge.approval.approvalId,
      approvalRevision: purge.approvalRevision, referenceDigest: this.referenceHash });
    const response = (await this.db.identity.query('SELECT hub.publication_purge_record($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) result',
      [this.actor.id, this.actor.sessionId, this.actor.permissionRevision ?? 1, this.generation, this.intent.intentId,
        purge.approval.approvalId, purge.approvalRevision, plan, purge.dispatch?.requestHash ?? null, purge.observed?.evidenceHash ?? null])).rows[0].result;
    if (response?.status !== 'RECORDED') {
      const code = typeof response?.code === 'string' && /^PURGE_JOURNAL_[A-Z_]+$/.test(response.code)
        ? response.code : 'ASSET_PURGE_JOURNAL_UNAVAILABLE';
      fail(409, code, '资料删除记录需要核对。');
    }
  }
  private summary(status: Status, purge: Purge | null) {
    return { status, ...(purge ? { approvalId: purge.approval.approvalId, approvalRevision: purge.approvalRevision } : {}) };
  }
  private pendingStatus(purge: Purge): 'APPROVED' | 'STALE' {
    const stamp = purge.approval.authorization;
    return this.intent.lifecycle?.deleted && this.intent.lifecycle.revision === purge.approval.expectedLifecycleRevision &&
      stamp.accountRevision === this.access.accountRevision && stamp.generation === this.access.generation &&
      stamp.credentialRevision === this.access.credentialRevision && Date.now() < purge.approval.notAfterMs &&
      Date.now() < this.accessNotAfterMs
      ? 'APPROVED' : 'STALE';
  }
  async status() {
    const purge = await this.lookup();
    return this.summary(!purge ? 'NOT_APPROVED' : purge.observed ? 'ABSENT' : purge.dispatch ? 'UNKNOWN' : this.pendingStatus(purge), purge);
  }
  private async observeAbsent(purge: Purge): Promise<Purge> {
    if (!purge.dispatch) return invalid();
    const evidenceHash = digest({ version: 1, realm: this.scope.realm, owner: this.scope.owner, intentId: this.scope.intentId,
      approvalId: purge.approval.approvalId, approvalRevision: purge.approvalRevision,
      referenceDigest: this.referenceHash, operation: 'HEAD_AND_GET_EXACT_VERSION', headStatus: 404,
      getStatus: 404, getMissing: 'TARGET_VERSION_OR_KEY' });
    const body = { ...this.scope, approvalId: purge.approval.approvalId, approvalRevision: purge.approvalRevision,
      dispatchHash: purge.dispatch.requestHash, outcome: 'ABSENT', evidenceHash };
    const response = await this.witness.call<{ purge: Purge; release: boolean }>('asset.purge.observe', body);
    const result = this.validate(response?.purge);
    if (!result || response.release !== false || result.observed?.outcome !== 'ABSENT' || result.observed.evidenceHash !== evidenceHash)
      return invalid();
    await this.journal(result);
    return result;
  }
  private async reconcileFact(purge: Purge, store?: S3ObjectStore) {
    await this.journal(purge);
    if (purge.observed) return this.summary('ABSENT', purge);
    if (!purge.dispatch) return this.summary(this.pendingStatus(purge), purge);
    let reader: S3ObjectStore;
    try {
      reader = this.checkedStore(store ?? await this.services.forReconcile(this.intent, this.access));
      await reader.head({ key: this.reference.key, versionId: this.reference.versionId, signal: AbortSignal.timeout(15000) });
      return this.summary('UNKNOWN', purge);
    } catch (error) {
      if ((error as { code?: string; status?: number }).code !== 'NOT_FOUND' || (error as { status?: number }).status !== 404)
        return this.summary('UNKNOWN', purge);
    }
    try {
      const found = await reader!.get({ key: this.reference.key, versionId: this.reference.versionId, signal: AbortSignal.timeout(15000) });
      found.body.destroy();
      return this.summary('UNKNOWN', purge);
    } catch (error) {
      const missing = error as { code?: string; status?: number; missingKind?: string };
      if (missing.code !== 'NOT_FOUND' || missing.status !== 404 || !['VERSION', 'KEY'].includes(missing.missingKind ?? ''))
        return this.summary('UNKNOWN', purge);
      try { return this.summary('ABSENT', await this.observeAbsent(purge)); }
      catch { return this.summary('UNKNOWN', purge); }
    }
  }
  async reconcile() {
    const purge = await this.lookup();
    return purge ? this.reconcileFact(purge) : this.summary('NOT_APPROVED', null);
  }
  async execute(approvalId: string, approvalRevision: number) {
    approvalId = uuid.parse(approvalId); approvalRevision = revision.parse(approvalRevision);
    let purge = await this.lookup();
    if (!purge || purge.approval.approvalId !== approvalId || purge.approvalRevision !== approvalRevision)
      return fail(409, 'ASSET_PURGE_APPROVAL_REQUIRED', '请先确认当前资料删除授权。');
    if (purge.dispatch) return this.reconcileFact(purge);
    await this.journal(purge);
    const writer = this.checkedStore(await this.services.forPurge(this.intent, this.access));
    const reader = this.checkedStore(await this.services.forReconcile(this.intent, this.access));
    const action = 'asset.purge.dispatch', commandId = randomUUID();
    const body = { ...this.scope, approvalId, approvalRevision };
    let response: { purge: Purge; send: boolean; release: boolean; acceptance?: unknown };
    try { response = await this.witness.call(action, body, commandId); }
    catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (typeof code === 'string' && /^ASSET_[A-Z0-9_]+$/.test(code)) throw error;
      return this.summary('UNKNOWN', purge);
    }
    try {
      const updated = this.validate(response?.purge);
      if (!updated || !updated.dispatch || typeof response.send !== 'boolean' || response.send !== response.release) return invalid();
      if (response.send) {
        verifyAssetRequestAcceptance(response.acceptance, { realm: this.scope.realm,
          commandKey: digest([this.scope.realm, this.services.businessPrincipalId, action, commandId]),
          requestHash: digest({ action, body }), notAfterMs: Math.min(updated.approval.notAfterMs, this.accessNotAfterMs) }, this.services.rootTrust);
      }
      await this.journal(updated);
      purge = updated;
      if (!response.send) return this.reconcileFact(purge, reader);
    } catch { return this.summary('UNKNOWN', purge); }
    try {
      const deleted = await writer.deleteVersion({ key: this.reference.key, versionId: this.reference.versionId, signal: AbortSignal.timeout(30000) });
      if (deleted.versionId && deleted.versionId !== this.reference.versionId) return this.summary('UNKNOWN', purge);
    } catch { return this.summary('UNKNOWN', purge); }
    return this.reconcileFact(purge, reader);
  }
}
