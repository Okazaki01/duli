import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createStore } from '../server/storage';
import { continuousSync, syncHash, type SyncExchange } from '../server/modules/account/continuous-sync';
import type { SyncDomain } from '../shared/continuous-sync';

function fixture() {
  const store = createStore(':memory:');
  let generation: string | undefined = randomUUID(), user = randomUUID() as string, session = randomUUID() as string, authenticated = true;
  let local: unknown = { value: 1 }, remote: unknown = { value: 1 }, revision = 1, deleted = false, pending: string | undefined, offline = false;
  let writes = 0, adopts = 0, cancels = 0, overviews = 0, reconciles = 0;
  let barrier: (() => Promise<void>) | undefined;
  let confirmBarrier:(()=>Promise<void>)|undefined,overviewBarrier:(()=>Promise<void>)|undefined;
  let safety={signature:'original-source',facts:['record-a']};
  const identity = (expected?: string) => { if (!authenticated || (expected && expected !== user)) throw Error('ACCOUNT_CHANGED'); return { origin: 'https://sync.example.test', userId: user, session, generation, syncAvailable: true }; };
  const previews = new Map<string, any>();
  const exchange: SyncExchange = {
    localDocument: () => local,
    pendingOperation: () => pending,
    syncSafety:()=>safety,
    async overview() { if(overviewBarrier)await overviewBarrier();overviews++; return { origin: identity().origin, accountId: user, local, state: { revision, deleted, document: remote }, ...(pending ? { pending: { operationId: pending } } : {}) }; },
    async preview(input) {
      if (barrier) await barrier();
      const id = randomUUID(), value = { id, operationId: randomUUID(), fingerprint: 'a'.repeat(64), cloudRevision: revision, local: structuredClone(local), remote: structuredClone(remote), document: structuredClone(input.action === 'save' ? local : remote), action: input.action };
      previews.set(id, value); return value;
    },
    async confirm(input,_owner,guard) {if(confirmBarrier)await confirmBarrier();guard?.(); const p = previews.get(input.id); if (p.action === 'save') { writes++; remote = p.document; revision++; } else { adopts++; local = p.document; } return {}; },
    async cancel(input) { cancels++; previews.delete(input.id); return {}; },
    async reconcile() { reconciles++; return { status: pending ? 'UNKNOWN' : 'ACKNOWLEDGED' }; },
  };
  const service = continuousSync(store, { syncIdentity: identity, documentHead: async () => { if (offline) throw Error('offline'); return { revision, deleted }; } }, Object.fromEntries(['profile', 'plan', 'reading', 'history'].map(domain => [domain, exchange])) as Record<SyncDomain, SyncExchange>);
  async function enable() { const p = await service.previewEnable({ domain: 'profile' }, user); await service.enable({ id: p.id, fingerprint: p.fingerprint, allowFutureChanges: true }, user); }
  const state = () => service.overview(user).domains[0];
  return { store, service, enable, state, actor: () => user, counters: () => ({ writes, adopts, cancels, overviews, reconciles }),
    local(value: unknown) { local = value; }, remote(value: unknown) { remote = value; revision++; }, delete() { remote = null; deleted = true; revision++; },
    pending(value?: string) { pending = value; }, offline(value: boolean) { offline = value; }, generation(value?: string) { generation = value; },
    rollback() { revision = 0; }, logout() { authenticated = false; }, switchUser() { user = randomUUID(); session = randomUUID(); },
    barrier(value: () => Promise<void>) { barrier = value; },confirmBarrier(value:()=>Promise<void>){confirmBarrier=value;},overviewBarrier(value:()=>Promise<void>){overviewBarrier=value;},safety(value:typeof safety){safety=value;}, close: async () => { await service.close(); store.close(); } };
}

test('enabling requires the selected domain to share an exact confirmed baseline', async () => {
  const f = fixture(); try { f.local({ value: 2 }); await assert.rejects(f.enable(), { code: 'SYNC_BASE_REQUIRED' }); assert.equal(f.state().enabled, false); } finally { await f.close(); }
});
test('an unchanged baseline uses metadata head requests without downloading the entire document', async () => {
  const f = fixture(); try { await f.enable(); const before = f.counters().overviews; await f.service.tick(); assert.equal(f.state().phase, 'SYNCED'); assert.equal(f.counters().overviews, before); assert.equal(f.counters().writes, 0); } finally { await f.close(); }
});
test('a local-only change saves and advances the confirmed baseline', async () => {
  const f = fixture(); try { await f.enable(); f.local({ value: 2 }); await f.service.tick(); assert.equal(f.counters().writes, 1); assert.equal(f.state().phase, 'SYNCED'); await f.service.tick(); assert.equal(f.counters().writes, 1); } finally { await f.close(); }
});
test('a remote-only change adopts and advances the confirmed baseline', async () => {
  const f = fixture(); try { await f.enable(); f.remote({ value: 2 }); await f.service.tick(); assert.equal(f.counters().adopts, 1); assert.equal(f.state().phase, 'SYNCED'); } finally { await f.close(); }
});
test('simultaneous differing changes pause without overwriting either side', async () => {
  const f = fixture(); try { await f.enable(); f.local({ value: 2 }); f.remote({ value: 3 }); await f.service.tick(); assert.equal(f.state().phase, 'CONFLICT'); assert.equal(f.counters().writes + f.counters().adopts, 0); await f.service.tick(); assert.equal(f.counters().writes + f.counters().adopts, 0); } finally { await f.close(); }
});
test('remote deletion pauses publication and old local data cannot automatically recreate the cloud copy', async () => {
  const f = fixture(); try { await f.enable(); f.delete(); await f.service.tick(); assert.equal(f.state().phase, 'CLOUD_DELETED'); f.local({ value: 2 }); await f.service.tick(); assert.equal(f.counters().writes, 0); } finally { await f.close(); }
});
test('disable during an asynchronous preview cancels it before any write starts', async () => {
  const f = fixture(); let release!: () => void, started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  try { await f.enable(); f.local({ value: 2 }); f.barrier(async () => { started(); await new Promise<void>(resolve => { release = resolve; }); }); const tick = f.service.tick(); await waiting; f.service.disable({ domain: 'profile' }, f.actor()); release(); await tick; assert.equal(f.state().enabled, false); assert.equal(f.counters().writes, 0); assert.equal(f.counters().cancels, 1); } finally { await f.close(); }
});
test('UNKNOWN requests are queried but never automatically resent', async () => {
  const f = fixture(); try { await f.enable(); f.pending(randomUUID()); await f.service.tick(); assert.equal(f.state().phase, 'UNKNOWN'); assert.equal(f.counters().reconciles, 1); assert.equal(f.counters().writes, 0); } finally { await f.close(); }
});
test('generation changes and lower server revisions each stop automatic changes', async () => {
  const f = fixture(); try { await f.enable(); f.generation(randomUUID()); await f.service.tick(); assert.equal(f.state().phase, 'RECOVERY_PAUSED'); assert.equal(f.counters().writes, 0); } finally { await f.close(); }
  const g = fixture(); try { await g.enable(); g.rollback(); await g.service.tick(); assert.equal(g.state().phase, 'RECOVERY_PAUSED'); } finally { await g.close(); }
});
test('missing recovery generation prevents enabling, while offline and account switching preserve isolation', async () => {
  const f = fixture(); try { f.generation(undefined); await assert.rejects(f.enable(), { code: 'SYNC_GENERATION_REQUIRED' }); } finally { await f.close(); }
  const g = fixture(); try { await g.enable(); g.offline(true); await g.service.tick(); assert.equal(g.state().phase, 'OFFLINE'); g.switchUser(); assert.equal(g.state().enabled, false); await g.service.tick(); assert.equal(g.counters().writes, 0); } finally { await g.close(); }
});
test('equivalent object field order has the same semantic hash', () => { assert.equal(syncHash({ a: 1, b: { c: 2, d: 3 } }), syncHash({ b: { d: 3, c: 2 }, a: 1 })); });
test('a stop inside confirm health waiting cancels the final side-effect permit',async()=>{
 const f=fixture();let release!:()=>void,started!:()=>void;const waiting=new Promise<void>(resolve=>{started=resolve;});
 try{await f.enable();f.local({value:2});f.confirmBarrier(async()=>{started();await new Promise<void>(resolve=>{release=resolve;});});const run=f.service.tick();await waiting;f.service.disable({domain:'profile'},f.actor());release();await run;assert.equal(f.counters().writes,0);assert.equal(f.state().enabled,false);}finally{await f.close();}
});
test('a stop while enable waits invalidates the older enable ticket',async()=>{
 const f=fixture();let release!:()=>void,started!:()=>void;const waiting=new Promise<void>(resolve=>{started=resolve;});
 try{const p=await f.service.previewEnable({domain:'profile'},f.actor());f.overviewBarrier(async()=>{started();await new Promise<void>(resolve=>{release=resolve;});});const run=f.service.enable({id:p.id,fingerprint:p.fingerprint,allowFutureChanges:true},f.actor());const rejected=assert.rejects(run,{code:'SYNC_PERMISSION_CHANGED'});await waiting;f.service.disable({domain:'profile'},f.actor());release();await rejected;assert.equal(f.state().enabled,false);}finally{await f.close();}
});
test('source exclusions or shrinking immutable facts pause instead of overwriting a complete cloud copy',async()=>{
 for(const safety of[{signature:'new-exclusion',facts:[]},{signature:'original-source',facts:[]}]){const f=fixture();try{await f.enable();f.local({value:2});f.safety(safety);await f.service.tick();assert.equal(f.state().phase,'CONFLICT');assert.equal(f.counters().writes,0);}finally{await f.close();}}
});
test('learning backup restore disables every existing relationship until an explicit new decision',async()=>{
 const f=fixture();try{await f.enable();f.service.pauseForLocalRestore();f.local({value:2});await f.service.tick();assert.equal(f.state().enabled,false);assert.equal(f.state().phase,'RECOVERY_PAUSED');assert.equal(f.counters().writes,0);}finally{await f.close();}
});
