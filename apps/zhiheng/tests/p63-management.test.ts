import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const workspaceRoot=fileURLToPath(new URL('../../../',import.meta.url));
import { createStore } from '../server/storage';
import { Worker } from 'node:worker_threads';
import { seal, unseal } from '../server/modules/model-gateway/security';
import { founderService } from '../server/modules/founder';
import { createApp } from '../server/app';
import { localToolService } from '../server/modules/local-tools';
import { developerBridge } from '../server/modules/developer-bridge';
import { gatewayService } from '../server/modules/model-gateway';
import { harnessService } from '../server/modules/harness';
import { grantInput, syntheticReadSource } from './p4-fixture';
import type { ManagementActor } from '../shared/founder';

const pass = 'synthetic-management-2026', nextPass = 'changed-management-2026';
const actor = (): ManagementActor => ({ browser: randomUUID(), client: randomUUID() });
function fixture() {
  const store = createStore(':memory:'), key = randomBytes(32); let now = Date.now(), monotonic = 0;
  const service = founderService(store, key, { grants: () => ({ grants: [], gaps: [] }), revoke() {}, now: () => now, monotonic: () => monotonic });
  return { store, key, service, advance: (ms: number) => { monotonic += ms; }, wall: (ms: number) => { now += ms; }, close() { service.close(); store.close(); } };
}
async function setup(service: ReturnType<typeof founderService>, a = actor()) { const r = await service.change(a, { revision: 0, password: pass, acknowledge: true }, 'setup'); return { ...a, token: r.token!, recovery: r.recoveryCode! }; }
const issue = (p: { id: string; payloadHash: string }) => ({ previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledgeLocal: true });
function latch() { let release!: () => void, started!: () => void; const gate = new Promise<void>(r => release = r), entered = new Promise<void>(r => started = r); return { release, entered, hook: async () => { started(); await gate; } }; }

test('P6.3 personal mode remains open; tokens are browser/tab-bound and expire without polling renewal', async () => {
  const f = fixture(), a = actor(); try {
    f.service.withActor(a, () => f.service.authorize('grant')); assert.equal(f.service.state(a).enabled, false);
    const owner = await setup(f.service, a); f.service.withActor(owner, () => f.service.authorize('grant'));
    for (const other of [{ ...owner, browser: randomUUID() }, { ...owner, client: randomUUID() }, { ...owner, token: undefined }]) assert.throws(() => f.service.withActor(other, () => f.service.authorize('grant')), /FOUNDER_SESSION_REQUIRED/);
    const expiry = f.service.state(owner).session!.expiresAt; f.advance(599999); assert.equal(f.service.state(owner).session!.expiresAt, expiry);
    f.advance(2); f.wall(-3600000); assert.equal(f.service.state(owner).session, null); assert.throws(() => f.service.withActor(owner, () => f.service.authorize('grant')), /FOUNDER_SESSION_REQUIRED/);
  } finally { f.close(); }
});
test('P6.3 credential rotation, one-time recovery and disable invalidate old management sessions', async () => {
  const f = fixture(); try {
    const a = await setup(f.service), other = actor(), b = await f.service.unlock(other, { password: pass });
    const changed = await f.service.change(a, { revision: 1, password: pass, newPassword: nextPass }, 'credential');
    assert.equal(f.service.state(a).session, null); assert.equal(f.service.state({ ...other, token: b.token }).session, null);
    await assert.rejects(f.service.change(a, { revision: 2, recoveryCode: a.recovery, newPassword: pass }, 'recover'), /FOUNDER_PASSWORD_INVALID/);
    const recovered = await f.service.change(a, { revision: 2, recoveryCode: changed.recoveryCode, newPassword: pass }, 'recover');
    await assert.rejects(f.service.change(a, { revision: 3, recoveryCode: changed.recoveryCode, newPassword: nextPass }, 'recover'), /FOUNDER_PASSWORD_INVALID/);
    await f.service.change({ ...a, token: recovered.token }, { revision: 3, password: pass }, 'disable');
    assert.equal(f.service.state(a).enabled, false); assert.equal(f.service.state(a).session, null);
    const persisted = JSON.stringify(f.store.scope('p63.private.management').all()) + JSON.stringify(f.store.scope('p63.private.audits').all());
    for (const secret of [pass, nextPass, a.token!, a.recovery, recovered.recoveryCode!]) assert.ok(!persisted.includes(secret));
  } finally { f.close(); }
});
test('P6.3 concurrent setup and stale password verification cannot publish an old session', async () => {
  const f = fixture(); try {
    const a = actor(), b = actor(); const results = await Promise.allSettled([setup(f.service, a), setup(f.service, b)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const pending = f.service.unlock(a, { password: pass }); f.service.lockAll(a);
    await assert.rejects(pending, /FOUNDER_CHANGED/);
  } finally { f.close(); }
});
test('P6.3 persistent epoch closes sessions across two instances; restart never restores tokens', async () => {
  const root = resolve(workspaceRoot,'work/tasks/duli-p63-20261108/tmp/unit'); mkdirSync(root, { recursive: true }); const path = join(mkdtempSync(join(root, 'cross-')), 'study.db'), key = randomBytes(32);
  const aStore = createStore(path), bStore = createStore(path), ports = { grants: () => ({ grants: [], gaps: [] }), revoke() {} };
  const aService = founderService(aStore, key, ports), bService = founderService(bStore, key, ports);
  try {
    const a = await setup(aService), b = actor(), result = await bService.unlock(b, { password: pass });
    bService.lockAll({ ...b, token: result.token }); assert.equal(aService.state(a).session, null);
    assert.throws(() => aService.withActor(a, () => aService.authorize('grant')), /FOUNDER_SESSION_REQUIRED/);
    aService.close(); const restart = founderService(aStore, key, ports); assert.equal(restart.state(a).enabled, true); assert.equal(restart.state(a).session, null); restart.close();
  } finally { aService.close(); bService.close(); aStore.close(); bStore.close(); }
});
test('P6.3 failed authentication is throttled; malformed management state fails closed', async () => {
  const f = fixture(); try {
    const a = await setup(f.service); for (let i = 0; i < 5; i++) await assert.rejects(f.service.unlock(a, { password: 'wrong' }), /FOUNDER_PASSWORD_INVALID/);
    await assert.rejects(f.service.unlock(a, { password: pass }), /FOUNDER_RATE_LIMIT/); f.wall(30001); assert.ok((await f.service.unlock(a, { password: pass })).token);
    f.store.scope<any>('p63.private.management').put('local', { id: 'local', encrypted: 'corrupt' });
    assert.throws(() => f.service.withActor(a, () => f.service.authorize('grant')), /FOUNDER_STATE_INVALID/);
  } finally { f.close(); }
});
test('P6.3 local grant commit and replay recheck management state after async source validation', async () => {
  const f = fixture(), source = syntheticReadSource(), read = localToolService(f.store, f.key, { source: source.port, sessionId: 'test', sessionActive: () => true, targetYear: () => 2027, authorizeGrant: id => f.service.authorize('local grant', id) });
  try {
    const a = await setup(f.service), p = await read.preview(grantInput), hold = latch(); source.controls.captureHook = hold.hook;
    const pending = f.service.withActor(a, () => read.issue(issue(p))); await hold.entered; f.service.lock(a); hold.release();
    await assert.rejects(pending, /FOUNDER_SESSION_REQUIRED/); assert.equal(read.managementGrants().length, 0);
    source.controls.captureHook = undefined; const unlocked = await f.service.unlock(a, { password: pass }), current = { ...a, token: unlocked.token }, raw = issue(p);
    const issued = await f.service.withActor(current, () => read.issue(raw)); assert.ok(issued.capability);
    const replayHold = latch(); source.controls.captureHook = replayHold.hook; const replay = f.service.withActor(current, () => read.issue(raw)); await replayHold.entered; f.service.lock(current); replayHold.release();
    await assert.rejects(replay, /FOUNDER_SESSION_REQUIRED/); read.revoke(issued.grant.id, issued.grant.revision); assert.equal(read.managementGrants()[0].status, 'revoked');
  } finally { await read.close(); f.close(); }
});
test('P6.3 diagnostic grant is not minted when management lock wins during capture', async () => {
  const f = fixture(); let hook: (() => Promise<void>) | undefined;
  const bridge = developerBridge(f.store, f.key, { authorizeGrant: id => f.service.authorize('diagnostics', id), source: { workspaces: () => [{ id: 'local', name: '本机', kind: 'local' }], async capture() { await hook?.(); return { sourceDigest: 'a'.repeat(64), workspaceName: '本机', document: { format: 'duli-diagnostics-v1', capturedAt: '2026-11-08', scope: 'local', data: {}, notice: 'test' } }; } }, sessionId: 'test', sessionActive: () => true, clientPath: resolve(workspaceRoot,'apps/zhiheng/package.json'), command: process.execPath, electron: false });
  try {
    const a = await setup(f.service), p = await bridge.preview({ workspaceId: 'local', clientName: '合成客户端', purpose: '只读测试', fields: ['runtime'], ttlMinutes: 1, maxReads: 2 }), hold = latch(); hook = hold.hook;
    const pending = f.service.withActor(a, () => bridge.issue({ previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledge: true })); await hold.entered; f.service.lock(a); hold.release();
    await assert.rejects(pending, /FOUNDER_SESSION_REQUIRED/); assert.equal(bridge.state().grants.length, 0);
  } finally { await bridge.close(); f.close(); }
});
async function apiFixture(dataPath = ':memory:') {
  const key=randomBytes(32),source = syntheticReadSource(), app = await createApp({ dataPath, vaultKey: key, port: 4318, desktopToken: 'synthetic-owner', localReadSource: source.port });
  const headers: Record<string, string> = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318', 'x-desktop-session': 'synthetic-owner', 'x-duli-management-client': randomUUID() };
  const send = (url: string, payload?: any, method = payload === undefined ? 'GET' : 'POST', patch = {}) => app.inject({ url: '/api' + url, method: method as any, headers: { ...headers, ...patch }, payload });
  const state = await send('/founder/state'); headers.cookie = String(state.headers['set-cookie']).split(';')[0];
  return { app, key, source, headers, send, async enable() { const r = await send('/founder/setup', { revision: 0, password: pass, acknowledge: true }); assert.equal(r.statusCode, 200, r.body); headers['x-duli-management-token'] = r.json().token; return r.json(); }, async lock() { await send('/founder/lock', {}); delete headers['x-duli-management-token']; } };
}
test('P6.3 management revocation committed while waiting for SQLite write lock wins over earlier route admission',async()=>{
  const root=resolve(workspaceRoot,'work/tasks/duli-p63-20261108/tmp/unit');mkdirSync(root,{recursive:true});const path=join(mkdtempSync(join(root,'write-lock-')),'study.db'),f=await apiFixture(path);let worker:Worker|undefined;
  try{await f.enable();const db=createStore(path),row=db.scope<any>('p63.private.management').get('local'),p=JSON.parse(unseal(row.encrypted,f.key,'p63-policy'));p.epoch++;const next={id:'local',encrypted:seal(JSON.stringify(p),f.key,'p63-policy')};db.close();
    worker=new Worker(`const {parentPort,workerData}=require('node:worker_threads');const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(workerData.path);db.exec('PRAGMA busy_timeout=5000;BEGIN IMMEDIATE');db.prepare('UPDATE records SET value=? WHERE namespace=? AND id=?').run(workerData.value,'p63.private.management','local');parentPort.postMessage('locked');setTimeout(()=>{db.exec('COMMIT');db.close();},350);`,{eval:true,workerData:{path,value:JSON.stringify(next)}});
    await new Promise<void>((yes,no)=>{worker!.once('message',()=>yes());worker!.once('error',no);});
    const r=await f.send('/workforce/agents',{operationId:randomUUID(),name:'不能迟到启用',responsibility:'合成事务竞态验证',mode:'local-rehearsal',providerId:null,enabled:true,candidateExtension:false,location:'local-foreground'});
    assert.equal(r.statusCode,409,r.body);assert.equal(r.json().error,'FOUNDER_CHANGED');const after=createStore(path);assert.equal(after.scope('p50.private.agents').all().length,0);after.close();
  }finally{await worker?.terminate();await f.app.close();}
});
test('P6.3 original APIs enforce management guards but ordinary learning and negative actions remain open', async () => {
  const f = await apiFixture(); try {
    await f.enable(); await f.lock();
    for (const [url, payload] of [['/local-tools/grants', {}], ['/developer-bridge/grants', {}], ['/harness/component/install', { acknowledge: true }], ['/automation-rules/rules/' + randomUUID() + '/enable', {}], ['/source-observation/sources', { mode: 'observe' }], ['/workforce/agents', { enabled: true }]] as const) { const r = await f.send(url, payload); assert.equal(r.json().error, 'FOUNDER_SESSION_REQUIRED', url); }
    assert.equal((await f.send('/openhands/install', {})).statusCode, 404);
    const sid = randomUUID(); assert.equal((await f.send('/source-observation/sources/' + sid, { revision: 1, mode: 'observe' }, 'PATCH')).json().error, 'FOUNDER_SESSION_REQUIRED');
    assert.notEqual((await f.send('/source-observation/sources/' + sid, { revision: 1, mode: 'off' }, 'PATCH')).json().error, 'FOUNDER_SESSION_REQUIRED');
    assert.equal((await f.send('/automation-rules/stop-all', {})).statusCode, 200);
    assert.equal((await f.send('/ai/revoke-all', {})).statusCode, 200);
    assert.equal((await f.send('/state')).statusCode, 200);
    const provider = await f.send('/providers', { name: '本机合成配置', type: 'openai-chat', baseUrl: 'https://synthetic.example/v1', model: 'synthetic', apiKey: 'SYNTHETIC_PRIVATE_CREDENTIAL', enabled: true }); assert.equal(provider.statusCode, 200, provider.body); assert.equal(provider.json().maxOutputTokens ?? null, null);
    assert.equal((await f.send('/ai/providers/' + provider.json().id + '/budget', {}, 'PUT')).statusCode, 410);
    const backup = await f.send('/export'); assert.ok(!backup.body.includes('p63.private')); assert.ok(!backup.body.includes('duli-manage.'));
  } finally { await f.app.close(); }
});
test('P6.3 owner cookie binding, original async grant race, central revoke and replay work end-to-end', async () => {
  const f = await apiFixture(); try {
    const enabled = await f.enable();
    assert.equal((await f.send('/local-tools/grants', {}, 'POST', { cookie: '' })).json().error, 'FOUNDER_SESSION_REQUIRED');
    assert.equal((await f.send('/local-tools/grants', {}, 'POST', { 'x-duli-management-client': randomUUID() })).json().error, 'FOUNDER_SESSION_REQUIRED');
    const p = (await f.send('/local-tools/previews', grantInput)).json(), hold = latch(); f.source.controls.captureHook = hold.hook;
    const pending = f.send('/local-tools/grants', issue(p)); await hold.entered; await f.lock(); hold.release(); assert.equal((await pending).json().error, 'FOUNDER_SESSION_REQUIRED');
    f.source.controls.captureHook = undefined; const unlocked = (await f.send('/founder/unlock', { password: pass })).json(); f.headers['x-duli-management-token'] = unlocked.token;
    const granted = (await f.send('/local-tools/grants', issue(p))).json(); assert.ok(granted.grant?.id, JSON.stringify(granted));
    await f.lock(); const body = { kind: 'local-read', id: granted.grant.id, revision: 1, operationId: randomUUID() };
    assert.equal((await f.send('/founder/grants/revoke', body)).json().revoked, true); assert.equal((await f.send('/founder/grants/revoke', body)).json().replayed, true);
    assert.equal((await f.send('/founder/state')).json().grants[0].status, 'revoked');
    const backup = (await f.send('/export')).body; for (const secret of [pass, enabled.recoveryCode, granted.capability]) assert.ok(!backup.includes(secret));
  } finally { await f.app.close(); }
});
test('P6.3 Harness internal read grant cannot bypass management guard', async () => {
  const f = fixture(), source = syntheticReadSource(), root = resolve(workspaceRoot,'work/tasks/duli-p63-20261108/tmp/unit'); mkdirSync(root, { recursive: true }); const dataDir = mkdtempSync(join(root, 'harness-'));
  const gateway = gatewayService(f.store.scope('providers'), f.store.scope('runs'), f.key, f.store), readTools = localToolService(f.store, f.key, { authorizeGrant: id => f.service.authorize('read', id), source: source.port, sessionId: gateway.sessionId, sessionActive: gateway.sessionActive, targetYear: () => 2027 });
  const status = { available: true, installed: true, installing: false, sdkVersion: '0.2.1-rc.5', componentHash: 'a'.repeat(64), imageId: 'sha256:' + 'b'.repeat(64), message: 'synthetic' }, component = { componentDir: '', supervisorPath: '', dataDir, status: async () => status, requireInstalled: async () => ({ ...status, dockerPath: 'synthetic' }), install: async () => ({ accepted: true }), waitInstall: async () => {} };
  let launches = 0; const harness = harnessService(f.store, f.key, { gateway, readTools, component, dataDir, authorizeExtension: id => f.service.authorize('extension', id), launcher: () => { launches++; throw Error('MUST_NOT_LAUNCH'); } });
  try {
    const a = await setup(f.service), p = await harness.preview({ mode: 'local-rehearsal', year: 2026, scopes: grantInput.scopes, allowReferenceYear: true, query: '资产权益', prompt: '合成本机资料演练', maxOutputTokens: null }); f.service.lock(a);
    await assert.rejects(f.service.withActor(a, () => harness.start({ previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledge: true })), /FOUNDER_SESSION_REQUIRED/);
    assert.equal(readTools.managementGrants().length, 0); assert.equal(launches, 0);
  } finally { await harness.close(); await readTools.close(); gateway.close(); f.close(); }
});
