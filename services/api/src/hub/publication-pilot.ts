import { HttpException } from '@nestjs/common';
import express, { type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { type AssetAccessContext, type AssetIntent, type ExactAssetReference } from '../../../../packages/recovery-witness/asset-publication.mjs';
import { verifyExactObject } from '../../../../packages/recovery-witness/exact-object.mjs';
import type { Database } from '../database';
import { fail, type Principal } from '../identity';
import { AssetPublicationCoordinator } from './publication';
import { AssetPublicationUpload, type PublicationUploadServices } from './publication-upload';
import { AssetPublicationPurge, type PublicationPurgeServices } from './publication-purge';
import type { S3ObjectStore } from './s3-store';

type WitnessPort = { call<T = Record<string, unknown>>(action: string, body: unknown, commandId?: string): Promise<T> };
type PilotIntent = AssetIntent & {
  authorization?: { accountRevision: number; generation: string; credentialRevision: number };
  lifecycle?: { revision: number; deleted: boolean };
  predecessor?: { intentId: string; referenceDigest: string; purgeApprovalId: string };
};
type Gateway = {
  open(): Promise<unknown>;
  release(intentId: string, sink: { write(block: { bytes: Buffer }): Promise<unknown> }): Promise<unknown>;
  close(): Promise<unknown>;
};

/** Test-only, server-owned dependencies for an independently authorized owner. */
export type PilotOwnerServices = {
  realm: string;
  coordinator: WitnessPort;
  business: WitnessPort;
  store: S3ObjectStore;
  region: string;
  // This only observes a candidate already staged by a separately authorized service.
  findCandidate?(intent: PilotIntent): Promise<ExactAssetReference>;
  upload?: PublicationUploadServices;
  purge?: PublicationPurgeServices;
  // The returned gateway must already have been admitted by the independent decision authority.
  openGateway(access: AssetAccessContext, publication: (intentId: string) => Promise<AssetIntent>): Promise<Gateway>;
};
export type PilotOptions = {
  generation: string;
  forOwner(owner: string): PilotOwnerServices | undefined;
};

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const empty = z.strictObject({});
const beginInput = z.strictObject({ decisionId: uuid });
const lifecycleInput = z.strictObject({ expectedRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
const purgeInput = z.strictObject({ approvalId: uuid, approvalRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
const recoverInput = z.strictObject({ decisionId: uuid });
const denied = () => fail(503, 'ASSET_PILOT_UNAVAILABLE', '私人资料试点当前不可用。');

function pilotIntent(intent: AssetIntent): PilotIntent {
  const value = intent as PilotIntent;
  if (!value.authorization || !value.lifecycle || !Number.isSafeInteger(value.lifecycle.revision) ||
      value.lifecycle.revision < 1 || typeof value.lifecycle.deleted !== 'boolean')
    return fail(409, 'ASSET_PILOT_POLICY_REQUIRED', '资料尚未获得当前试点所需的独立授权。');
  return value;
}
function publicIntent(intent: PilotIntent) {
  return { intentId: intent.intentId, decisionId: intent.decisionId, state: intent.state,
    size: intent.size, contentHash: intent.contentHash, lifecycle: intent.lifecycle,
    ...(intent.predecessor ? { predecessor: { intentId: intent.predecessor.intentId } } : {}) };
}
function scopedPort(port: WitnessPort, access: AssetAccessContext): WitnessPort {
  return {
    call(action, body, commandId) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('ASSET_PILOT_INPUT_INVALID');
      return port.call(action, { ...body, access, ...(action === 'asset.register' ? { requireAuthorization: true } : {}) }, commandId);
    },
  };
}

export class AssetPublicationPilot {
  private readonly generation: string;
  constructor(private readonly db: Database, private readonly options: PilotOptions) {
    this.generation = uuid.parse(options.generation);
    if (typeof options.forOwner !== 'function') throw Error('ASSET_PILOT_CONFIG_INVALID');
  }
  private owner(owner: string): PilotOwnerServices | undefined {
    return this.options.forOwner(uuid.parse(owner));
  }
  async fenceSession(owner: string, sessionId: string) {
    const services = this.owner(owner);
    if (!services) return;
    const scope = { realm: uuid.parse(services.realm), owner: uuid.parse(owner) };
    const current = await services.business.call<{ account: unknown }>('asset.account.lookup', scope);
    if (!current || !Object.hasOwn(current, 'account')) return denied();
    if (current.account) {
      const revoked = await services.business.call<{ sessionId: string; revoked: boolean; release: boolean }>(
        'asset.session.revoke', { ...scope, sessionId: uuid.parse(sessionId) });
      if (revoked.sessionId !== sessionId || !revoked.revoked || revoked.release !== false) return denied();
    }
  }
  async fenceAccount(user: Principal, operationId: string, credentialRevision: number, requestHash: string) {
    const services = this.owner(user.id);
    if (!services) return;
    const scope = { realm: uuid.parse(services.realm), owner: uuid.parse(user.id) };
    const current = await services.business.call<{ account: { active: boolean; credentialRevision: number;
      lastFence?: { operationId: string; sessionId: string; credentialRevision: number; requestHash: string } | null } | null }>('asset.account.lookup', scope);
    if (!current || !Object.hasOwn(current, 'account')) return denied();
    if (!Number.isSafeInteger(credentialRevision) || credentialRevision < 1) return denied();
    if (current.account && (!Number.isSafeInteger(current.account.credentialRevision) ||
      current.account.credentialRevision < 1 || typeof current.account.active !== 'boolean')) return denied();
    if (current.account && (current.account.credentialRevision > credentialRevision ||
        (current.account.active && current.account.credentialRevision >= credentialRevision) ||
        current.account.credentialRevision + 1 < credentialRevision))
      return fail(409, 'ASSET_CREDENTIAL_ROLLBACK', '账号安全修订已变化，请重新核对恢复状态。');
    if (current.account && !current.account.active && current.account.credentialRevision === credentialRevision) {
      const last = current.account.lastFence;
      if (!last || last.operationId !== operationId || last.sessionId !== user.sessionId ||
          last.credentialRevision !== credentialRevision || last.requestHash !== requestHash)
        return fail(409, 'ASSET_FENCE_CONFLICT', '原密码操作需要重新核对。');
      return;
    }
    if (current.account) {
      const access = current.account.active ? (await this.context(user)).access : undefined;
      const fenced = await services.business.call<{ account: { active: boolean; credentialRevision: number;
        lastFence?: { operationId: string; sessionId: string; credentialRevision: number; requestHash: string } | null } | null; release: boolean }>(
        'asset.account.fence', { ...scope, credentialRevision, operationId: uuid.parse(operationId),
          sessionId: uuid.parse(user.sessionId), requestHash, ...(access ? { access } : {}) }, uuid.parse(operationId));
      const last = fenced.account?.lastFence;
      if (!fenced.account || fenced.account.active || fenced.account.credentialRevision !== credentialRevision || fenced.release !== false ||
          !last || last.operationId !== operationId || last.sessionId !== user.sessionId ||
          last.credentialRevision !== credentialRevision || last.requestHash !== requestHash) return denied();
    }
  }
  private async context(user: Principal) {
    const services = this.owner(user.id);
    if (!services) return denied();
    if (user.generation !== this.generation || !Number.isSafeInteger(user.permissionRevision) ||
        !Number.isSafeInteger(user.credentialRevision) || Number(user.permissionRevision) < 1 || Number(user.credentialRevision) < 1)
      return fail(401, 'ASSET_SESSION_EXPIRED', '资料访问会话已失效。');
    const scope = { realm: uuid.parse(services.realm), owner: uuid.parse(user.id) };
    const current = await services.business.call<{ account: { revision: number; active: boolean } | null }>('asset.account.lookup', scope);
    if (!current?.account?.active || !Number.isSafeInteger(current.account.revision))
      return fail(403, 'ASSET_ACCOUNT_NOT_ADMITTED', '当前账号尚未获得资料访问授权。');
    const access: AssetAccessContext = { accountRevision: current.account.revision, generation: this.generation,
      credentialRevision: Number(user.credentialRevision), sessionId: uuid.parse(user.sessionId),
      permissionRevision: Number(user.permissionRevision) };
    const authorization = await services.business.call<{ authorized: boolean; release: boolean; notAfterMs: number }>('asset.access.check', { ...scope, access });
    if (!authorization?.authorized || authorization.release !== false || !Number.isSafeInteger(authorization.notAfterMs))
      return fail(403, 'ASSET_SESSION_NOT_ADMITTED', '当前会话尚未获得资料访问授权。');
    const publication = new AssetPublicationCoordinator(this.db, { ...scope, generation: this.generation, region: services.region,
      store: services.store, coordinator: scopedPort(services.coordinator, access), business: scopedPort(services.business, access) });
    return { services, scope, access, publication, accessNotAfterMs: authorization.notAfterMs };
  }
  private uploader(user: Principal, ctx: Awaited<ReturnType<AssetPublicationPilot['context']>>, intent: PilotIntent) {
    if (!ctx.services.upload) return denied();
    return new AssetPublicationUpload(this.db, user, this.generation, intent, ctx.access, ctx.services.business,
      ctx.services.upload, ctx.accessNotAfterMs);
  }
  private purger(user: Principal, ctx: Awaited<ReturnType<AssetPublicationPilot['context']>>, intent: PilotIntent) {
    if (!ctx.services.purge) return denied();
    return new AssetPublicationPurge(this.db, user, this.generation, intent, ctx.access, ctx.services.business,
      ctx.services.purge, ctx.accessNotAfterMs);
  }
  private progress(upload: import('../../../../packages/recovery-witness/asset-publication.mjs').AssetUpload | null) {
    if (!upload) return { allocated: false, partsTotal: 0, uploadedParts: [], completed: false, pending: false };
    const parts = Object.entries(upload.slots).filter(([name]) => name.startsWith('part:'));
    return { allocated: !!upload.slots.allocate?.observed, partsTotal: upload.partsTotal,
      uploadedParts: parts.filter(([, slot]) => !!slot.observed).map(([name]) => Number(name.slice(5))).sort((a, b) => a - b),
      completed: !!upload.slots.complete?.observed, pending: Object.values(upload.slots).some(slot => slot.observed === null) };
  }
  async begin(user: Principal, input: unknown) {
    const body = beginInput.parse(input), ctx = await this.context(user);
    let intent: PilotIntent;
    try { intent = pilotIntent(await ctx.publication.register(user, body.decisionId)); }
    catch (error) {
      if ((error as { code?: string }).code === 'WITNESS_UNAVAILABLE') return { status: 'UNKNOWN', decisionId: body.decisionId };
      throw error;
    }
    if (!ctx.services.upload) return { status: 'REGISTERED', intent: publicIntent(intent) };
    if (intent.state !== 'REGISTERED') return { status: intent.state, intent: publicIntent(intent) };
    const allocated = await this.uploader(user, ctx, intent).allocate();
    return { status: allocated.status === 'READY' ? 'UPLOADING' : 'UNKNOWN', intent: publicIntent(intent), upload: this.progress(allocated.upload) };
  }
  async inspect(user: Principal, id: string) {
    const ctx = await this.context(user), state = await ctx.publication.reconcile(user, uuid.parse(id));
    const intent = pilotIntent(state.intent);
    return { status: state.observation.status, intent: publicIntent(intent),
      projection: state.observation.status === 'OBSERVED' ? state.observation.projection?.state ?? null : null };
  }
  async finish(user: Principal, id: string, input: unknown) {
    empty.parse(input ?? {});
    const ctx = await this.context(user), intentId = uuid.parse(id);
    try {
      let current = pilotIntent(await ctx.publication.lookup(user, intentId));
      if (current.lifecycle?.deleted) return fail(409, 'ASSET_DELETED', '资料已删除，请先恢复。');
      if (current.state === 'CANCELLED') return fail(409, 'ASSET_CANCELLED', '这次资料登记已取消。');
      if (current.state === 'REGISTERED') {
        let reference: ExactAssetReference;
        if (ctx.services.upload) {
          const completed = await this.uploader(user, ctx, current).complete();
          if (completed.status !== 'READY' || !completed.reference) return { status: 'UNKNOWN', intent: publicIntent(current) };
          reference = completed.reference;
        } else {
          if (!ctx.services.findCandidate) return denied();
          reference = await ctx.services.findCandidate(current);
        }
        current = pilotIntent(await ctx.publication.bind(user, intentId, reference));
      }
      if (current.state === 'BOUND' || current.state === 'PREPARED') {
        const prepared = await ctx.publication.prepare(user, intentId);
        if (prepared.status !== 'PREPARED') return { status: 'UNKNOWN', intent: publicIntent(pilotIntent(prepared.intent)) };
        const committed = await ctx.publication.commit(user, intentId);
        if (committed.status !== 'COMMITTED') return { status: 'UNKNOWN', intent: publicIntent(pilotIntent(committed.intent)) };
        current = pilotIntent(committed.intent);
      }
      if (current.state !== 'COMMITTED') return fail(409, 'ASSET_NOT_COMMITTED', '资料尚未完成登记。');
      // A restored PG projection is rebuilt from this already committed Root fact.
      const observed = await ctx.publication.reconcile(user, intentId);
      if (observed.observation.status !== 'OBSERVED') return { status: 'UNKNOWN', intent: publicIntent(pilotIntent(observed.intent)) };
      if (!observed.observation.projection) {
        const rebuilt = await ctx.publication.prepare(user, intentId);
        if (rebuilt.status !== 'PREPARED') return { status: 'UNKNOWN', intent: publicIntent(pilotIntent(rebuilt.intent)) };
      }
      const result = await ctx.publication.activate(user, intentId);
      if (result.status !== 'VISIBLE') return { status: 'UNKNOWN', intent: publicIntent(pilotIntent(result.intent)) };
      return { status: 'VISIBLE', intent: publicIntent(pilotIntent(result.intent)) };
    } catch (error) {
      if ((error as { code?: string }).code === 'WITNESS_UNAVAILABLE') return { status: 'UNKNOWN', intentId };
      throw error;
    }
  }
  async cancel(user: Principal, id: string) {
    const ctx = await this.context(user), intentId = uuid.parse(id);
    const existing = pilotIntent(await ctx.publication.lookup(user, intentId));
    let intent: PilotIntent;
    try { intent = pilotIntent(await ctx.publication.cancel(user, intentId)); }
    catch (error) {
      if ((error as { code?: string }).code === 'WITNESS_UNAVAILABLE') return { status: 'UNKNOWN', intentId };
      throw error;
    }
    const cleanup = ctx.services.upload ? await this.uploader(user, ctx, existing).cancel() : undefined;
    return { status: 'CANCELLED', intent: publicIntent(intent), ...(cleanup ? { cleanup: cleanup.cleanup } : {}) };
  }
  async part(user: Principal, id: string, number: unknown, sha256: unknown, body: unknown) {
    const ctx = await this.context(user), intent = pilotIntent(await ctx.publication.lookup(user, uuid.parse(id)));
    if (intent.state !== 'REGISTERED') return fail(409, 'ASSET_UPLOAD_CLOSED', '这次资料上传已结束。');
    const partNumber = z.coerce.number().int().min(1).max(64).parse(number);
    const partHash = z.string().regex(/^[a-f0-9]{64}$/).parse(sha256);
    if (!Buffer.isBuffer(body)) return fail(415, 'ASSET_PART_BINARY_REQUIRED', '请提交二进制分片。');
    const result = await this.uploader(user, ctx, intent).part(partNumber, partHash, body);
    return { status: result.status, upload: this.progress(result.upload) };
  }
  async reconcileUpload(user: Principal, id: string, input: unknown) {
    empty.parse(input ?? {});
    const ctx = await this.context(user), intent = pilotIntent(await ctx.publication.lookup(user, uuid.parse(id)));
    const result = await this.uploader(user, ctx, intent).reconcile();
    return { status: result.status, intent: publicIntent(intent), upload: this.progress(result.upload) };
  }
  async purge(user: Principal, id: string, input: unknown) {
    const body = purgeInput.parse(input), ctx = await this.context(user);
    const intent = pilotIntent(await ctx.publication.lookup(user, uuid.parse(id)));
    return this.purger(user, ctx, intent).execute(body.approvalId, body.approvalRevision);
  }
  async purgeStatus(user: Principal, id: string) {
    const ctx = await this.context(user), intent = pilotIntent(await ctx.publication.lookup(user, uuid.parse(id)));
    return this.purger(user, ctx, intent).status();
  }
  async reconcilePurge(user: Principal, id: string, input: unknown) {
    empty.parse(input ?? {});
    const ctx = await this.context(user), intent = pilotIntent(await ctx.publication.lookup(user, uuid.parse(id)));
    return this.purger(user, ctx, intent).reconcile();
  }
  async recover(user: Principal, id: string, input: unknown) {
    const body = recoverInput.parse(input), ctx = await this.context(user), predecessorId = uuid.parse(id);
    const previous = pilotIntent(await ctx.publication.lookup(user, predecessorId));
    if (previous.state !== 'COMMITTED') return fail(409, 'ASSET_NOT_COMMITTED', '原资料的发布状态需要核对。');
    let created: PilotIntent;
    try {
      created = pilotIntent(await ctx.services.coordinator.call<AssetIntent>('asset.register', { ...ctx.scope,
        decisionId: body.decisionId, access: ctx.access, requireAuthorization: true, requirePredecessor: predecessorId }));
    } catch (error) {
      if ((error as { code?: string }).code === 'WITNESS_UNAVAILABLE') return { status: 'UNKNOWN', decisionId: body.decisionId, predecessorId };
      throw error;
    }
    if (created.predecessor?.intentId !== predecessorId) return fail(409, 'ASSET_RECOVERY_PREDECESSOR_REQUIRED', '资料恢复授权与原资料不匹配。');
    if (!ctx.services.upload || created.state !== 'REGISTERED') return { status: created.state, intent: publicIntent(created) };
    const allocated = await this.uploader(user, ctx, created).allocate();
    return { status: allocated.status === 'READY' ? 'UPLOADING' : 'UNKNOWN', intent: publicIntent(created), upload: this.progress(allocated.upload) };
  }
  async lifecycle(user: Principal, id: string, input: unknown, deleted: boolean) {
    const body = lifecycleInput.parse(input), ctx = await this.context(user), intentId = uuid.parse(id);
    const intent = pilotIntent(await ctx.publication.visible(user, intentId));
    if (!deleted) {
      if (!intent.reference) return fail(409, 'ASSET_REFERENCE_REQUIRED', '资料版本不可用。');
      await verifyExactObject(ctx.services.store, intent.reference, { region: ctx.services.region });
    }
    const result = await ctx.services.business.call<PilotIntent & { release: boolean }>('asset.lifecycle',
      { ...ctx.scope, intentId, access: ctx.access, expectedRevision: body.expectedRevision, deleted });
    if (result.release !== false || result.lifecycle?.deleted !== deleted || !Number.isSafeInteger(result.lifecycle.revision)) return denied();
    return { status: deleted ? 'DELETED' : 'RESTORED', lifecycle: result.lifecycle };
  }
  async read(user: Principal, id: string, res: Response) {
    const ctx = await this.context(user), intentId = uuid.parse(id);
    const visible = pilotIntent(await ctx.publication.visible(user, intentId));
    if (visible.lifecycle?.deleted) return fail(404, 'ASSET_DELETED', '资料已删除。');
    const gateway = await ctx.services.openGateway(ctx.access, target => ctx.publication.visible(user, target));
    try {
      await gateway.open();
      res.status(200).type('application/octet-stream').setHeader('Content-Length', String(visible.size));
      await gateway.release(intentId, { write: async block => {
        if (res.destroyed || res.writableEnded) throw Error('ASSET_CLIENT_CLOSED');
        if (!res.write(block.bytes)) await new Promise<void>((resolve, reject) => {
          const cleanup = () => { res.off('drain', drained); res.off('close', closed); res.off('error', failed); };
          const drained = () => { cleanup(); resolve(); };
          const closed = () => { cleanup(); reject(Error('ASSET_CLIENT_CLOSED')); };
          const failed = () => { cleanup(); reject(Error('ASSET_CLIENT_CLOSED')); };
          res.once('drain', drained); res.once('close', closed); res.once('error', failed);
        });
      } });
      res.end();
    } finally { await gateway.close(); }
  }
}

export function createPilotRouter(pilot: AssetPublicationPilot, principal: (request: Request) => Promise<Principal>,
  partAdmission?: { run<T>(response: Response, work: () => Promise<T>): Promise<T> }) {
  const router = express.Router();
  const route = (action: (req: Request, res: Response, user: Principal) => Promise<unknown>, stream = false,
    admission?: { run<T>(response: Response, work: () => Promise<T>): Promise<T> }) =>
    async (req: Request, res: Response) => {
      try {
        const perform = async () => {
          const user = await principal(req);
          if (admission && (req.aborted || res.destroyed || res.writableEnded)) throw Error('ASSET_CLIENT_CLOSED');
          return action(req, res, user);
        };
        const result = admission ? await admission.run(res, perform) : await perform();
        if (!stream && !res.writableEnded) res.json(result);
      } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        if (res.headersSent) { res.destroy(); return; }
        res.removeHeader('Content-Length');
        if (error instanceof HttpException) return res.status(error.getStatus()).json(error.getResponse());
        if (error instanceof ZodError) return res.status(400).json({ code: 'ASSET_INPUT_INVALID', message: '请核对资料请求。' });
        const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : '';
        const allowed = /^ASSET_[A-Z0-9_]{1,80}$/.test(code);
        res.status(allowed ? 409 : 503).json({ code: allowed ? code : 'ASSET_PILOT_UNAVAILABLE', message: '资料操作未完成，请核对原请求。' });
      }
    };
  router.post('/imports', route((req, _res, user) => pilot.begin(user, req.body)));
  router.get('/imports/:id', route((req, _res, user) => pilot.inspect(user, uuid.parse(req.params.id))));
  router.put('/imports/:id/parts/:no', route((req, _res, user) => {
    if (!partAdmission) return denied();
    return pilot.part(user, uuid.parse(req.params.id), req.params.no, req.get('x-content-sha256'), req.body);
  }, false, partAdmission));
  router.post('/imports/:id/reconcile', route((req, _res, user) => pilot.reconcileUpload(user, uuid.parse(req.params.id), req.body)));
  router.post('/imports/:id/finish', route((req, _res, user) => pilot.finish(user, uuid.parse(req.params.id), req.body)));
  router.delete('/imports/:id', route((req, _res, user) => pilot.cancel(user, uuid.parse(req.params.id))));
  router.post('/assets/:id/delete', route((req, _res, user) => pilot.lifecycle(user, uuid.parse(req.params.id), req.body, true)));
  router.post('/assets/:id/restore', route((req, _res, user) => pilot.lifecycle(user, uuid.parse(req.params.id), req.body, false)));
  router.get('/assets/:id/purge', route((req, _res, user) => pilot.purgeStatus(user, uuid.parse(req.params.id))));
  router.post('/assets/:id/purge', route((req, _res, user) => pilot.purge(user, uuid.parse(req.params.id), req.body)));
  router.post('/assets/:id/purge/reconcile', route((req, _res, user) => pilot.reconcilePurge(user, uuid.parse(req.params.id), req.body)));
  router.post('/assets/:id/recover', route((req, _res, user) => pilot.recover(user, uuid.parse(req.params.id), req.body)));
  router.get('/assets/:id/content', route((req, res, user) => pilot.read(user, uuid.parse(req.params.id), res), true));
  return router;
}
