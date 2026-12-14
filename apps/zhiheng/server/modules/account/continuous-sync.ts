import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { createStore } from '../../storage';
import { syncDomains, type SyncDomain, type SyncState, type SyncEnablePreview } from '../../../shared/continuous-sync';
import { CloudDocumentError } from './cloud-exchange';

type Identity = { origin: string; userId: string; session: string; generation?: string; syncAvailable?: boolean };
type Overview = { origin: string; accountId: string; local: unknown | null; state: { revision: number; deleted: boolean; document: unknown | null }; pending?: { operationId: string } };
type Preview = { id: string; operationId: string; fingerprint: string; cloudRevision: number; local: unknown | null; document: unknown | null; remote?: unknown | null };
export type SyncExchange = {
  localDocument(): unknown | null;
  syncSafety?(): {signature:string;facts:string[]};
  pendingOperation?(origin: string, owner: string): string | undefined;
  overview(owner: string): Promise<Overview>;
  preview(input: { action: 'save' | 'adopt' }, owner: string): Promise<Preview>;
  confirm(input: { id: string; operationId: string; fingerprint: string }, owner: string, guard?: () => void): Promise<unknown>;
  cancel(input: { id: string }, owner: string): Promise<unknown>;
  reconcile(input: { operationId: string; retry: boolean }, owner: string): Promise<{ status: string }>;
};
type Account = {
  syncIdentity(expected?: string): Identity;
  documentHead(domain: SyncDomain, expected?: string): Promise<{ revision: number; deleted: boolean }>;
  observeIdentity?(observer:(identity:{origin:string;userId:string})=>void):()=>void;
};
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
export const syncHash = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export function continuousSync(store: ReturnType<typeof createStore>, account: Account, exchanges: Record<SyncDomain, SyncExchange>, options: { background?: boolean } = {}) {
  const states = store.scope<SyncState>('account.continuous_sync');
  const lastActor=store.scope<{origin:string;userId:string}>('account.continuous_last_actor');
  const unsubscribe=account.observeIdentity?.(identity=>store.transaction(()=>{
    const previous=lastActor.get('current');
    if(previous&&(previous.origin!==identity.origin||previous.userId!==identity.userId))for(const saved of states.all())if(saved.enabled)states.put(saved.origin+'|'+saved.accountId+'|'+saved.domain,{...saved,enabled:false,revision:saved.revision+1,phase:'RECOVERY_PAUSED',message:'账号或服务已切换，请重新核对后启用该关系。'});
    lastActor.put('current',identity);
  }));
  const tickets = new Map<string, { preview: SyncEnablePreview; identity: Identity; localHash: string; remoteHash: string; syncRevision:number; safety?:{signature:string;facts:string[]} }>();
  let closed = false, running: Promise<void> | undefined;
  const scope = (identity: Identity, domain: SyncDomain) => identity.origin + '|' + identity.userId + '|' + domain;
  const fail = (code: string, message: string) => new CloudDocumentError(code, 409, message);
  const nextRevision=(value:number)=>{if(!Number.isSafeInteger(value)||value<0||!Number.isSafeInteger(value+1))throw fail('SYNC_REVISION_INVALID','同步授权版本需要核对。');return value+1;};
  function state(identity: Identity, domain: SyncDomain): SyncState {
    const saved = states.get(scope(identity, domain));
    if (saved?.enabled && (saved.generation !== identity.generation || !identity.syncAvailable)) return { ...saved, phase: 'RECOVERY_PAUSED', message: '服务恢复代次或同步能力已变化，请重新预览并建立同步关系。' };
    return saved ?? { domain, origin: identity.origin, accountId: identity.userId, enabled: false, revision: 0, phase: 'PAUSED', message: '尚未启用持续同步。' };
  }
  function active(identity: Identity, original: SyncState) {
    if (closed) return false;
    try {
      const current = account.syncIdentity(identity.userId), saved = state(current, original.domain);
      return current.syncAvailable === true && current.origin === identity.origin && current.session === identity.session && current.generation === identity.generation && saved.enabled && saved.revision === original.revision;
    } catch { return false; }
  }
  function update(identity: Identity, original: SyncState, patch: Partial<SyncState>) {
    if (active(identity, original)) states.put(scope(identity, original.domain), { ...original, ...patch, lastCheckedAt: new Date().toISOString() });
  }
  function safetyAgainstBase(original:SyncState,exchange:SyncExchange){
    const safety=exchange.syncSafety?.(),base=original.base?.safety;
    if(base){const facts=new Set(safety?.facts??[]);if(!safety||safety.signature!==base.signature||base.facts.some(id=>!facts.has(id)))throw fail('SYNC_SOURCE_CHANGED','可导出记录或内容能力发生变化，请先人工预览核对。');}
    return safety;
  }
  async function inspect(identity: Identity, original: SyncState) {
    const domain = original.domain, exchange = exchanges[domain];
    if (!original.enabled || ['CONFLICT', 'RECOVERY_PAUSED', 'CLOUD_DELETED'].includes(original.phase)) return;
    if (!identity.generation || original.generation !== identity.generation) {
      update(identity, original, { phase: 'RECOVERY_PAUSED', message: '服务恢复代次已变化，请重新登录、预览并建立同步关系。' }); return;
    }
    try {
      const local = exchange.localDocument();
      if (local === null) { update(identity, original, { phase: 'LOCAL_INVALID', message: '本机数据暂时不能生成有效副本，请先核对。' }); return; }
      const safety=safetyAgainstBase(original,exchange);
      const head = await account.documentHead(domain, identity.userId);
      if (!active(identity, original)) return;
      if (!original.base || head.revision < original.base.cloudRevision) {
        update(identity, original, { phase: 'RECOVERY_PAUSED', message: '账号数据版本低于已确认基线，同步已暂停。' }); return;
      }
      if (head.deleted) { update(identity, original, { phase: 'CLOUD_DELETED', message: '账号副本已删除。重新发布需要新的预览与启用决定。' }); return; }
      const localHash = syncHash(local);
      if (head.revision === original.base.cloudRevision && localHash === original.base.localHash && original.phase !== 'UNKNOWN' && !exchange.pendingOperation?.(identity.origin, identity.userId)) {
        update(identity, original, { phase: 'SYNCED', message: '本机与账号副本一致。' }); return;
      }
      let next = await exchange.overview(identity.userId);
      if (!active(identity, original)) return;
      if (next.pending) {
        const result = await exchange.reconcile({ operationId: next.pending.operationId, retry: false }, identity.userId);
        if (!active(identity, original)) return;
        if (result.status === 'UNKNOWN') { update(identity, original, { phase: 'UNKNOWN', message: '原请求尚待核对，自动发送已暂停，请查看原请求。' }); return; }
        next = await exchange.overview(identity.userId);
      }
      if (!active(identity, original)) return;
      if (next.local === null) { update(identity, original, { phase: 'LOCAL_INVALID', message: '本机副本无效，请先核对。' }); return; }
      if (next.state.deleted || next.state.document === null) { update(identity, original, { phase: 'CLOUD_DELETED', message: '账号副本已移除，请重新预览后决定是否发布。' }); return; }
      const currentLocal = syncHash(next.local), remote = syncHash(next.state.document);
      if (next.state.revision < original.base.cloudRevision) { update(identity, original, { phase: 'RECOVERY_PAUSED', message: '账号版本发生回退，同步已暂停。' }); return; }
      if (currentLocal === remote) {
        const latestSafety=safetyAgainstBase(original,exchange);
        update(identity, original, { phase: 'SYNCED', message: '本机与账号副本一致。', base: { localHash: currentLocal, remoteHash: remote, cloudRevision: next.state.revision, ...(latestSafety?{safety:latestSafety}:{}) } }); return;
      }
      const localChanged = currentLocal !== original.base.localHash, remoteChanged = remote !== original.base.remoteHash;
      if (localChanged && remoteChanged) { update(identity, original, { phase: 'CONFLICT', message: '两端均有修改，请在对应副本预览中合并，再重新启用。' }); return; }
      const preview = await exchange.preview({ action: localChanged ? 'save' : 'adopt' }, identity.userId);
      if (!active(identity, original) || preview.cloudRevision !== next.state.revision || syncHash(preview.local) !== currentLocal || syncHash(preview.remote) !== remote) {
        await exchange.cancel({ id: preview.id }, identity.userId).catch(() => {}); return;
      }
      try { await exchange.confirm({ id: preview.id, operationId: preview.operationId, fingerprint: preview.fingerprint }, identity.userId, () => {
        if (!active(identity, original)) throw fail('SYNC_PERMISSION_CHANGED', '持续同步授权已停止或变化，本次后续操作已中止。');
        safetyAgainstBase(original,exchange);
      }); }
      finally { await exchange.cancel({ id: preview.id }, identity.userId).catch(() => {}); }
      if (!active(identity, original)) return;
      const settled = await exchange.overview(identity.userId);
      if (!active(identity, original)) return;
      const latestSafety=safetyAgainstBase(original,exchange);
      if (settled.local !== null && settled.state.document !== null && syncHash(settled.local) === syncHash(settled.state.document))
        update(identity, original, { phase: 'SYNCED', message: '本次变化已同步。', base: { localHash: syncHash(settled.local), remoteHash: syncHash(settled.state.document), cloudRevision: settled.state.revision, ...(latestSafety?{safety:latestSafety}:{}) } });
      else update(identity, original, { phase: 'CONFLICT', message: '同步期间出现后续变化，请核对两端后重新启用。' });
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      const phase = code.includes('GENERATION') || code.includes('RECOVERY') ? 'RECOVERY_PAUSED'
        : /CHANGED|CONFLICT|SOURCE|MISMATCH|INVALID|UNSUPPORTED/.test(code) ? 'CONFLICT' : 'OFFLINE';
      update(identity, original, { phase, message: (error as Error).message || '服务暂时不可达，请稍后核对。' });
    }
  }
  function tick() {
    if (closed) return Promise.resolve();
    if (running) return running;
    running = (async () => {
      let identity: Identity;
      try { identity = account.syncIdentity(); } catch { return; }
      for (const domain of syncDomains) if (!closed) await inspect(identity, state(identity, domain));
    })().finally(() => { running = undefined; });
    return running;
  }
  const timer = options.background ? setInterval(() => { void tick(); }, 30000) : undefined;
  timer?.unref();
  return {
    tick,
    overview(expected?: string) { const identity = account.syncIdentity(expected); return { origin: identity.origin, accountId: identity.userId, intervalSeconds: 30, domains: syncDomains.map(domain => state(identity, domain)) }; },
    async previewEnable(input: unknown, expected?: string) {
      const { domain } = z.strictObject({ domain: z.enum(syncDomains) }).parse(input), identity = account.syncIdentity(expected);
      if (!identity.generation) throw fail('SYNC_GENERATION_REQUIRED', '当前服务尚未提供恢复代次，持续同步暂不可用。');
      if (!identity.syncAvailable) throw fail('SYNC_CAPABILITY_REQUIRED', '当前服务尚未开放持续同步能力。');
      const next = await exchanges[domain].overview(identity.userId);
      if (next.pending || next.local === null || next.state.document === null || next.state.deleted || syncHash(next.local) !== syncHash(next.state.document))
        throw fail('SYNC_BASE_REQUIRED', '请先在对应副本中预览保存或采用，使两端一致后再启用。');
      const latest = account.syncIdentity(expected);
      if (latest.session !== identity.session || latest.origin !== identity.origin || latest.generation !== identity.generation) throw fail('SYNC_IDENTITY_CHANGED', '账号或服务已变化，请重新预览。');
      for (const [id, ticket] of tickets) if (Date.parse(ticket.preview.expiresAt) <= Date.now()) tickets.delete(id);
      if (tickets.size >= 8) throw fail('SYNC_PREVIEW_LIMIT', '请先完成或取消已有的同步预览。');
      const fields = { id: randomUUID(), domain, origin: identity.origin, accountId: identity.userId, generation: identity.generation, cloudRevision: next.state.revision,
        bytes: Buffer.byteLength(JSON.stringify(next.local)), expiresAt: new Date(Date.now() + 300000).toISOString() };
      const localHash = syncHash(next.local), remoteHash = syncHash(next.state.document);
      const preview = { ...fields, fingerprint: syncHash({ ...fields, localHash, remoteHash, session: identity.session }) };
      tickets.set(preview.id, { preview, identity, localHash, remoteHash, syncRevision:state(identity,domain).revision, safety:exchanges[domain].syncSafety?.() }); return preview;
    },
    async enable(input: unknown, expected?: string) {
      const value = z.strictObject({ id: z.string().uuid(), fingerprint: z.string().length(64), allowFutureChanges: z.literal(true) }).parse(input), identity = account.syncIdentity(expected);
      if (!identity.syncAvailable) throw fail('SYNC_CAPABILITY_REQUIRED', '当前服务尚未开放持续同步能力。');
      const ticket = tickets.get(value.id);
      if (!ticket || ticket.preview.fingerprint !== value.fingerprint || ticket.identity.session !== identity.session || ticket.identity.origin !== identity.origin || ticket.identity.userId !== identity.userId || ticket.identity.generation !== identity.generation || Date.parse(ticket.preview.expiresAt) <= Date.now()) throw fail('SYNC_PREVIEW_EXPIRED', '同步预览已失效，请重新核对。');
      if(state(identity,ticket.preview.domain).revision!==ticket.syncRevision)throw fail('SYNC_PERMISSION_CHANGED','同步授权已停止或变化，请重新预览。');
      const next = await exchanges[ticket.preview.domain].overview(identity.userId);
      if (next.pending || next.state.deleted || next.local === null || next.state.document === null || next.state.revision !== ticket.preview.cloudRevision || syncHash(next.local) !== ticket.localHash || syncHash(next.state.document) !== ticket.remoteHash) throw fail('SYNC_BASE_CHANGED', '启用前两端已有变化，请重新预览。');
      const latest = account.syncIdentity(expected);
      if (!latest.syncAvailable || latest.session !== identity.session || latest.generation !== identity.generation) throw fail('SYNC_IDENTITY_CHANGED', '账号状态已变化。');
      const previous = state(identity, ticket.preview.domain);
      if(previous.revision!==ticket.syncRevision)throw fail('SYNC_PERMISSION_CHANGED','同步授权已停止或变化，请重新预览。');
      if(ticket.safety&&syncHash(exchanges[ticket.preview.domain].syncSafety?.())!==syncHash(ticket.safety))throw fail('SYNC_BASE_CHANGED','导出范围已变化，请重新预览。');
      const saved: SyncState = { domain: ticket.preview.domain, origin: identity.origin, accountId: identity.userId, enabled: true, generation: identity.generation, revision: nextRevision(previous.revision),
        phase: 'SYNCED', message: '已启用持续同步，后续变化将按此域传输。', base: { localHash: ticket.localHash, remoteHash: ticket.remoteHash, cloudRevision: next.state.revision, ...(ticket.safety?{safety:ticket.safety}:{}) } };
      states.put(scope(identity, saved.domain), saved); tickets.delete(value.id); return saved;
    },
    cancelPreview(input: unknown, expected?: string) {
      const { id } = z.strictObject({ id: z.string().uuid() }).parse(input), identity = account.syncIdentity(expected), ticket = tickets.get(id);
      if (ticket?.identity.session === identity.session && ticket.identity.origin === identity.origin && ticket.identity.userId === identity.userId) tickets.delete(id);
      return { cancelled: true };
    },
    pauseForLocalRestore(){
      for(const saved of states.all())if(saved.enabled)states.put(saved.origin+'|'+saved.accountId+'|'+saved.domain,{...saved,enabled:false,revision:nextRevision(saved.revision),phase:'RECOVERY_PAUSED',message:'学习备份已导入，请重新核对两端并启用同步。'});
    },
    disable(input: unknown, expected?: string) {
      const { domain } = z.strictObject({ domain: z.enum(syncDomains) }).parse(input), identity = account.syncIdentity(expected), previous = state(identity, domain);
      const saved: SyncState = { ...previous, enabled: false, revision: nextRevision(previous.revision), phase: 'PAUSED', message: '持续同步已停止，未决原请求可单独核对。' };
      states.put(scope(identity, domain), saved); return saved;
    },
    async close() { closed = true; clearInterval(timer);unsubscribe?.(); await running; },
  };
}
