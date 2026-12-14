import { z } from 'zod';
import { Database } from '../database';
import type { Principal } from '../identity';
import type { S3ObjectStore } from './s3-store';
import { digest, WitnessError } from '../../../../packages/recovery-witness/protocol.mjs';
import { exactReference, projectionBinding, referenceDigest, type AssetIntent, type ExactAssetReference } from '../../../../packages/recovery-witness/asset-publication.mjs';
import { verifyExactObject } from '../../../../packages/recovery-witness/exact-object.mjs';

type WitnessPort = { call<T = Record<string, unknown>>(action: string, body: unknown, commandId?: string): Promise<T> };
type Projection = { intentId: string; owner: string; prepareId: string; projectionDigest: string; binding: unknown; state: 'PREPARED' | 'VISIBLE' };
type Observation = { status: 'OBSERVED'; projection: Projection | null } | { status: 'UNKNOWN' };
type Options = { realm: string; owner: string; generation: string; region: string; coordinator: WitnessPort; business: WitnessPort; store: S3ObjectStore };
const uuid = (value: string) => z.string().uuid().parse(value).toLowerCase();
function fail(code: string): never { throw new WitnessError(code); }
function ordinaryReference(value: unknown): ExactAssetReference {
  const reference = exactReference(value);
  if (reference.encryption !== 'AES256' || reference.keyId !== null) fail('ASSET_ENCRYPTION_PROFILE_CLOSED');
  return reference;
}

/** Internal protocol coordinator. Formal asset HTTP routes retain their existing admission gate. */
export class AssetPublicationCoordinator {
  constructor(private readonly db: Database, private readonly options: Options) {
    uuid(options.realm); uuid(options.owner); uuid(options.generation);
  }
  private scope(user: Principal) {
    if (user.id !== this.options.owner) fail('ASSET_PRINCIPAL_SCOPE');
    return { realm: this.options.realm, owner: user.id };
  }
  private actor(user: Principal) { this.scope(user); return [user.id, user.sessionId, user.permissionRevision ?? 1, this.options.generation]; }
  private async observed(user: Principal, intent: AssetIntent): Promise<Observation> {
    let result;
    try { result = (await this.db.identity.query('SELECT hub.publication_projection($1,$2,$3,$4,$5) result', [...this.actor(user), intent.intentId])).rows[0].result; }
    catch { return { status: 'UNKNOWN' }; }
    if (result?.status === 'REJECTED') fail('ASSET_PROJECTION_ACCESS_DENIED');
    if (result?.status !== 'OBSERVED') fail('ASSET_PROJECTION_INVALID');
    const row = result.projection as Projection | null;
    if (row) {
      if (!intent.reference || !intent.prepareId || !intent.projectionDigest || row.intentId !== intent.intentId || row.owner !== intent.owner ||
          row.prepareId !== intent.prepareId || row.projectionDigest !== intent.projectionDigest || digest(row.binding) !== intent.projectionDigest ||
          digest(projectionBinding(intent)) !== intent.projectionDigest || !['PREPARED', 'VISIBLE'].includes(row.state)) fail('ASSET_PROJECTION_CONFLICT');
    }
    return { status: 'OBSERVED', projection: row };
  }
  lookup(user: Principal, id: string) { return this.options.coordinator.call<AssetIntent>('asset.lookup', { ...this.scope(user), intentId: uuid(id) }); }
  register(user: Principal, decisionId: string) { return this.options.coordinator.call<AssetIntent>('asset.register', { ...this.scope(user), decisionId: uuid(decisionId) }); }
  async bind(user: Principal, id: string, input: ExactAssetReference) {
    const current = await this.lookup(user, id), reference = ordinaryReference(input);
    if (current.state === 'CANCELLED') fail('ASSET_CANCELLED');
    if (reference.sha256 !== current.contentHash || reference.size !== current.size) fail('ASSET_CONTENT_CONFLICT');
    if (reference.bucket !== current.storage.bucket || reference.region !== current.storage.region ||
        !reference.key.startsWith(current.storage.keyPrefix) || reference.key.length === current.storage.keyPrefix.length) fail('ASSET_STORAGE_SCOPE_CONFLICT');
    if (current.reference && referenceDigest(current.reference) !== referenceDigest(reference)) fail('ASSET_CANDIDATE_CONFLICT');
    await verifyExactObject(this.options.store, reference, { region: this.options.region });
    return this.options.coordinator.call<AssetIntent>('asset.bind', { ...this.scope(user), intentId: uuid(id), reference });
  }
  async prepare(user: Principal, id: string) {
    const current = await this.lookup(user, id);
    if (!current.reference) fail('ASSET_REFERENCE_REQUIRED');
    ordinaryReference(current.reference);
    const intent = await this.options.business.call<AssetIntent>('asset.prepare', { ...this.scope(user), intentId: uuid(id) });
    let result;
    try {
      result = (await this.db.identity.query('SELECT hub.publication_stage($1,$2,$3,$4,$5,$6,$7,$8) result',
        [...this.actor(user), intent.intentId, intent.prepareId, intent.projectionDigest, projectionBinding(intent)])).rows[0].result;
    } catch { return { status: 'UNKNOWN' as const, intent }; }
    if (result?.status === 'REJECTED') fail('ASSET_PROJECTION_REJECTED');
    const observation = await this.observed(user, intent);
    return { status: observation.status === 'UNKNOWN' || !observation.projection ? 'UNKNOWN' as const : 'PREPARED' as const, intent, observation };
  }
  async reconcile(user: Principal, id: string) {
    const intent = await this.lookup(user, id);
    return { intent, observation: await this.observed(user, intent) };
  }
  async commit(user: Principal, id: string) {
    const intent = await this.lookup(user, id);
    if (!['PREPARED', 'COMMITTED'].includes(intent.state)) fail('ASSET_NOT_PREPARED');
    ordinaryReference(intent.reference);
    const observation = await this.observed(user, intent);
    if (observation.status === 'UNKNOWN') return { status: 'UNKNOWN_PROJECTION' as const, intent };
    if (!observation.projection) fail('ASSET_PROJECTION_MISSING');
    try {
      const decision = await this.options.business.call<AssetIntent>('asset.decide', { ...this.scope(user), intentId: intent.intentId,
        terminal: 'COMMITTED', prepareId: intent.prepareId, projectionDigest: intent.projectionDigest });
      return { status: 'COMMITTED' as const, intent: decision };
    } catch (error) {
      if ((error as { code?: string }).code === 'WITNESS_UNAVAILABLE') return { status: 'UNKNOWN_DECISION' as const, intent };
      throw error;
    }
  }
  async activate(user: Principal, id: string) {
    const intent = await this.lookup(user, id);
    if (intent.state !== 'COMMITTED' || !intent.reference) fail('ASSET_NOT_COMMITTED');
    ordinaryReference(intent.reference);
    await verifyExactObject(this.options.store, intent.reference, { region: this.options.region });
    let result;
    try { result = (await this.db.identity.query('SELECT hub.publication_activate($1,$2,$3,$4,$5,$6,$7) result',
      [...this.actor(user), intent.intentId, intent.prepareId, intent.projectionDigest])).rows[0].result; }
    catch { return { status: 'UNKNOWN_PROJECTION' as const, intent }; }
    if (result?.status === 'REJECTED') fail('ASSET_PROJECTION_REJECTED');
    return { status: 'VISIBLE' as const, intent: await this.visible(user, id) };
  }
  async visible(user: Principal, id: string): Promise<AssetIntent> {
    let intent = await this.lookup(user, id);
    const observation = await this.observed(user, intent);
    if (observation.status !== 'OBSERVED' || !observation.projection || observation.projection.state !== 'VISIBLE') fail('ASSET_PROJECTION_UNAVAILABLE');
    intent = await this.lookup(user, id);
    if (intent.state !== 'COMMITTED' || digest(projectionBinding(intent)) !== observation.projection.projectionDigest) fail('ASSET_NOT_COMMITTED');
    ordinaryReference(intent.reference);
    return intent;
  }
  cancel(user: Principal, id: string) {
    return this.options.coordinator.call<AssetIntent>('asset.decide', { ...this.scope(user), intentId: uuid(id), terminal: 'CANCELLED', prepareId: null, projectionDigest: null });
  }
}
