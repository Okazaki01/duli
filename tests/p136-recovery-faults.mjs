// Run with: node --import tsx tests/p136-recovery-faults.mjs
// These cases use private test databases, real worker child processes and real service restarts.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Worker as Thread } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore, pgStore } from '../packages/scheduler/src/stores.ts';
import { schedulerSchemaV2 } from '../packages/scheduler/src/sqlite-schema.ts';
import { upgradeControl } from '../packages/scheduler/src/control-schema.ts';
import { localSchemaV1 } from '../apps/zhiheng/server/modules/assets/migrations.ts';
import { startDatabase } from '../scripts/database-runtime.mjs';

const root = resolve('work/tasks/duli-p136');
const runRoot = join(root, 'tmp', `recovery-${randomUUID()}`);
const evidenceDir = join(root, 'evidence');
await mkdir(runRoot, { recursive: true });
await mkdir(evidenceDir, { recursive: true });
const cases = [];
const optionsFor = (authority, mode) => ({ authority, mode, leaseMs: 500, heartbeatMs: 5000 });
const safeError = (error) => String(error?.stack || error).replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, '[redacted database URL]');

class ChildHost {
  constructor(service) {
    this.service = service;
    this.pending = new Map();
    this.exited = false;
    const env = { ...Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]])), P136_RECOVERY_WORKER: '1' };
    this.child = fork(resolve('tests/p136-recovery-faults.mjs'), [], { env, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    this.child.stderr.on('data', () => {});
    this.child.on('message', (message) => { void this.message(message); });
    this.closed = new Promise((resolveExit) => this.child.once('exit', (code, signal) => {
      this.exited = true;
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('worker process exited')); }
      this.pending.clear(); resolveExit({ code, signal });
    }));
  }
  async message(message) {
    if (message.type === 'answer') {
      const item = this.pending.get(message.id); if (!item) return;
      this.pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error)); else item.resolve(message.value);
      return;
    }
    if (message.type !== 'request') return;
    try {
      if (!['register', 'beat', 'claim', 'validate', 'renew'].includes(message.method)) throw new Error('worker method denied');
      const value = await this.service[message.method](...message.args);
      if (message.method === 'register') this.session = value;
      if (this.child.connected) this.child.send({ type: 'response', id: message.id, value });
    } catch (error) {
      if (this.child.connected) this.child.send({ type: 'response', id: message.id, error: safeError(error) });
    }
  }
  call(command, args = {}) {
    const id = randomUUID();
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`worker timeout: ${command}`)); }, 15000);
      this.pending.set(id, { resolve: resolveCall, reject, timer });
      this.child.send({ type: 'command', id, command, args }, (error) => {
        if (error && this.pending.delete(id)) { clearTimeout(timer); reject(error); }
      });
    });
  }
  async killAndProve(ticket, handleNonce) {
    assert.equal(this.exited, false);
    assert.equal(this.child.connected, true);
    assert.equal(this.child.kill(), true, 'signal sent through the retained process handle');
    const exit = await this.closed;
    assert.ok(exit.code !== null || exit.signal !== null, 'actual exit event includes OS status');
    return JSON.stringify({ executionId: ticket.executionId, epoch: ticket.epoch, handleNonce,
      process: { status: 'stopped', target: 'child-process', identity: String(this.child.pid), before: { pid: this.child.pid }, after: { exitCode: exit.code, signalCode: exit.signal } },
      containers: [] });
  }
  async close() { if (!this.exited && this.child.connected) this.child.disconnect(); await this.closed; }
}

class SQLiteHost {
  constructor(path, options) {
    this.pending = new Map();
    this.thread = new Thread(resolve('tests/p135-worker.mjs'), { workerData: { sqlitePath: path, options } });
    this.ready = new Promise((yes, no) => { this.thread.once('message', (m) => m.ready ? yes() : no(new Error('SQLite host failed'))); this.thread.once('error', no); });
    this.thread.on('message', (m) => {
      if (!m.id) return; const p = this.pending.get(m.id); if (!p) return;
      this.pending.delete(m.id); clearTimeout(p.timer); if (m.error) p.reject(new Error(m.error)); else p.resolve(m.value);
    });
    this.thread.on('error', (e) => { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(e); } this.pending.clear(); });
    for (const name of ['register', 'beat', 'claim', 'validate', 'renew']) this[name] = (...args) => this.invoke(name, args);
  }
  async invoke(method, args) {
    await this.ready; const id = randomUUID();
    return new Promise((yes, no) => {
      const timer = setTimeout(() => { this.pending.delete(id); no(new Error(`SQLite host timeout: ${method}`)); }, 15000);
      this.pending.set(id, { resolve: yes, reject: no, timer }); this.thread.postMessage({ id, method, args });
    });
  }
  async close() { await this.thread.terminate(); }
}

class Harness {
  constructor(mode) { this.mode = mode; this.resources = []; this.children = []; this.hosts = []; this.pools = []; this.runtime = null; this.db = null; this.authority = null; this.owner = null; this.control = null; }
  async start() {
    if (this.mode === 'local') {
      await mkdir(join(runRoot, 'local'), { recursive: true });
      this.db = new DatabaseSync(join(runRoot, 'local', 'scheduler.sqlite'));
      if (!this.initialized) {
        this.db.exec('CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)');
        this.authority = this.owner = randomUUID();
        const put = this.db.prepare('INSERT INTO meta(k,v) VALUES(?,?)'); put.run('owner', this.owner); put.run('recoveryGeneration', randomUUID());
        this.db.exec(localSchemaV1); this.db.exec(schedulerSchemaV2);
        this.db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL); PRAGMA user_version=2');
        upgradeControl(this.db); this.initialized = true;
      }
      this.control = new Scheduler(sqliteStore(this.db), optionsFor(this.authority, 'local'));
    } else {
      this.runtime = await startDatabase({ directory: join(runRoot, 'postgres') });
      this.authority = (await this.runtime.admin.query('SELECT id FROM hub.instance WHERE singleton=true')).rows[0].id;
      if (!this.owner) {
        this.owner = randomUUID(); this.otherOwner = randomUUID();
        for (const id of [this.owner, this.otherOwner]) await this.runtime.admin.query(
          'INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)', [id, `${id}@p136.invalid`, 'P136 synthetic owner', 'not-a-login']);
      }
      this.pool = new pg.Pool({ connectionString: this.runtime.env.SCHEDULER_DATABASE_URL, max: 1, idleTimeoutMillis: 0 }); this.pools.push(this.pool);
      this.control = new Scheduler(pgStore(this.pool), optionsFor(this.authority, 'cloud'));
    }
  }
  async createWorker() {
    const workerId = randomUUID(); const secret = await this.control.authorize(workerId, this.owner, ['verify', 'summarize']);
    let service;
    if (this.mode === 'local') { service = new SQLiteHost(join(runRoot, 'local', 'scheduler.sqlite'), optionsFor(this.authority, 'local')); this.hosts.push(service); await service.ready; }
    else { const p = new pg.Pool({ connectionString: this.runtime.env.SCHEDULER_DATABASE_URL, max: 1, idleTimeoutMillis: 0 }); this.pools.push(p); service = new Scheduler(pgStore(p), optionsFor(this.authority, 'cloud')); }
    const child = new ChildHost(service); this.children.push(child);
    const init = await child.call('init', { workerId, secret }); assert.notEqual(init.pid, process.pid);
    await child.call('register');
    return child;
  }
  async bindRuntime(worker, id, ticket, nonce = randomUUID()) {
    await this.control.bindRuntime(this.owner, id, ticket.executionId, ticket.epoch, worker.child.pid, nonce, '', '');
    return nonce;
  }
  async restart() {
    for (const c of this.children) await c.close(); this.children = [];
    for (const h of this.hosts.splice(0)) await h.close();
    for (const p of this.pools.splice(0)) await p.end().catch(() => {});
    if (this.mode === 'local') {
      this.db.close(); this.db = new DatabaseSync(join(runRoot, 'local', 'scheduler.sqlite'));
      this.control = new Scheduler(sqliteStore(this.db), optionsFor(this.authority, 'local'));
    } else {
      await this.runtime.stop(); this.runtime = null;
      this.runtime = await startDatabase({ directory: join(runRoot, 'postgres') });
      this.pool = new pg.Pool({ connectionString: this.runtime.env.SCHEDULER_DATABASE_URL, max: 1, idleTimeoutMillis: 0 }); this.pools.push(this.pool);
      this.control = new Scheduler(pgStore(this.pool), optionsFor(this.authority, 'cloud'));
    }
  }
  async task(id = randomUUID(), cap = 'verify', input = 'synthetic resume boundary') { await this.control.enqueue(this.owner, id, cap, input); return id; }
  async asset() {
    const assetId = randomUUID(), versionId = randomUUID(), digest = '1'.repeat(64);
    if (this.mode === 'local') {
      const now = new Date().toISOString();
      this.db.prepare('INSERT INTO assets(id,name,category,revision,source_type,source_ref,rights,review,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(assetId, 'P136 synthetic asset', 'test', 1, 'synthetic', 'p136-recovery', 'private-test', 'approved', now, now);
      this.db.prepare('INSERT INTO versions(id,asset_id,seq,filename,mime,size_bytes,sha256,state,object_id,created_at,source_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(versionId, assetId, 1, 'synthetic.txt', 'text/plain', 10, digest, 'ACTIVE', randomUUID(), now, 'p136');
    } else {
      await this.runtime.admin.query("INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,review,revision) VALUES($1,$2,'private','P136 synthetic asset','test','synthetic','p136-recovery','private-test','approved',1)", [assetId, this.owner]);
      await this.runtime.admin.query("INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state) VALUES($1,$2,1,'synthetic.txt','text/plain',10,$3,'synthetic-key','v1','ACTIVE')", [versionId, assetId, digest]);
    }
    return { assetId, versionId, digest };
  }
  async mutateAsset(assetId, digest) {
    const nextVersion = randomUUID();
    if (this.mode === 'local') {
      const now = new Date().toISOString();
      this.db.prepare('UPDATE assets SET revision=2,updated_at=? WHERE id=?').run(now, assetId);
      this.db.prepare('INSERT INTO versions(id,asset_id,seq,filename,mime,size_bytes,sha256,state,object_id,created_at,source_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(nextVersion, assetId, 2, 'synthetic-v2.txt', 'text/plain', 12, digest, 'ACTIVE', randomUUID(), now, 'p136-v2');
    } else {
      await this.runtime.admin.query('UPDATE hub.assets SET revision=2,updated_at=now() WHERE id=$1', [assetId]);
      await this.runtime.admin.query("INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state) VALUES($1,$2,2,'synthetic-v2.txt','text/plain',12,$3,'synthetic-key-v2','v2','ACTIVE')", [nextVersion, assetId, digest]);
    }
  }
  async injectCheckpointFailure(taskId) {
    if (this.mode === 'local') this.db.exec(`CREATE TRIGGER p136_checkpoint_abort BEFORE UPDATE ON sched_tasks WHEN NEW.id='${taskId}' AND NEW.status='PAUSED' BEGIN SELECT RAISE(ABORT,'P136_CHECKPOINT_INJECTED'); END`);
    else {
      await this.runtime.admin.query(`CREATE OR REPLACE FUNCTION public.p136_checkpoint_abort() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.id='${taskId}' AND NEW.status='PAUSED' THEN RAISE EXCEPTION 'P136_CHECKPOINT_INJECTED'; END IF; RETURN NEW; END $f$`);
      await this.runtime.admin.query('CREATE TRIGGER p136_checkpoint_abort BEFORE UPDATE ON hub.sched_tasks FOR EACH ROW EXECUTE FUNCTION public.p136_checkpoint_abort()');
    }
  }
  async clearCheckpointFailure() {
    if (this.mode === 'local') this.db.exec('DROP TRIGGER p136_checkpoint_abort');
    else { await this.runtime.admin.query('DROP TRIGGER p136_checkpoint_abort ON hub.sched_tasks'); await this.runtime.admin.query('DROP FUNCTION public.p136_checkpoint_abort()'); }
  }
  async checkpointRow(id) {
    return this.mode === 'local' ? this.db.prepare('SELECT * FROM sched_controls WHERE task_id=?').get(id)
      : (await this.runtime.admin.query('SELECT * FROM hub.sched_controls WHERE task_id=$1', [id])).rows[0];
  }
  async tamperCheckpoint(id, checkpoint, hash) {
    if (this.mode === 'local') this.db.prepare('UPDATE sched_controls SET checkpoint=?,checkpoint_hash=? WHERE task_id=?').run(checkpoint, hash, id);
    else await this.runtime.admin.query('UPDATE hub.sched_controls SET checkpoint=$1,checkpoint_hash=$2 WHERE task_id=$3', [checkpoint, hash, id]);
  }
  async revision(id) { return Number((await this.control.inspect(this.owner, id)).revision); }
  async close() {
    for (const c of this.children) await c.close();
    for (const h of this.hosts) await h.close();
    for (const p of this.pools) await p.end().catch(() => {});
    if (this.db) this.db.close();
    if (this.runtime) await this.runtime.stop();
  }
}

async function workerBranch() {
  const waiting = new Map(); let next = 0, workerId, secret, session;
  const rpc = (method, ...args) => new Promise((yes, no) => {
    const id = ++next; waiting.set(id, { resolve: yes, reject: no });
    process.send({ type: 'request', id, method, args }, (error) => { if (error && waiting.delete(id)) no(error); });
  });
  process.on('message', async (m) => {
    if (m.type === 'response') { const p = waiting.get(m.id); if (!p) return; waiting.delete(m.id); if (m.error) p.reject(new Error(m.error)); else p.resolve(m.value); return; }
    if (m.type !== 'command') return;
    try {
      let value; const a = m.args ?? {};
      switch (m.command) {
        case 'init': workerId = a.workerId; secret = a.secret; value = { pid: process.pid }; break;
        case 'register': session = await rpc('register', workerId, secret); value = { registered: true }; break;
        case 'beat': value = await rpc('beat', session); break;
        case 'claim': value = await rpc('claim', session); break;
        case 'validate': value = await rpc('validate', session, a.ticket); break;
        case 'renew': value = await rpc('renew', session, a.ticket); break;
        default: throw new Error('unknown worker command');
      }
      process.send({ type: 'answer', id: m.id, value });
    } catch (error) { process.send({ type: 'answer', id: m.id, error: safeError(error) }); }
  });
  process.on('disconnect', () => process.exit(0));
}

async function runMode(mode) {
  const h = new Harness(mode);
  try {
    await h.start();
    const asset = await h.asset();

    // 1) Pause with a live execution, expire its old lease, kill the worker, then fail midway through checkpoint commit.
    const assetTask = await h.task(randomUUID(), 'verify', 'asset checkpoint input');
    await h.control.setPolicy(h.owner, assetTask, { assetId: asset.assetId, versionId: asset.versionId, approvalHash: '2'.repeat(64), approvalUntil: Date.now() + 120000, budget: 4 });
    let worker = await h.createWorker();
    const oldTicket = await worker.call('claim'); assert.equal(oldTicket.taskId, assetTask);
    const assetNonce = await h.bindRuntime(worker, assetTask, oldTicket);
    await new Promise((r) => setTimeout(r, 650));
    await assert.rejects(() => h.control.validate(worker.session, oldTicket), /FENCED/);
    cases.push({ mode, case: 'expired-old-lease-fenced-before-control', status: 'passed', configuredLeaseMs: 500, waitMs: 650, outcome: 'FENCED' });
    await h.control.control(h.owner, assetTask, 'pause', randomUUID(), await h.revision(assetTask));
    await h.control.acknowledge(h.owner, assetTask, oldTicket.executionId, oldTicket.epoch);
    const ackInfo = await h.control.controlInfo(h.owner, assetTask); assert.ok(ackInfo.notice_ms);
    const assetProof = await worker.killAndProve(oldTicket, assetNonce);

    await h.injectCheckpointFailure(assetTask);
    await assert.rejects(() => h.control.stopped(h.owner, assetTask, oldTicket.executionId, oldTicket.epoch, assetProof), /P136_CHECKPOINT_INJECTED/);
    const afterRollback = await h.control.controlInfo(h.owner, assetTask);
    assert.equal(afterRollback.status, 'PAUSING');
    const controlRowAfterRollback = await h.checkpointRow(assetTask);
    assert.equal(controlRowAfterRollback.cleanup_ms, null);
    assert.equal(controlRowAfterRollback.checkpoint, null);
    cases.push({ mode, case: 'checkpoint-transaction-failure-rollback', status: 'passed', injection: 'BEFORE UPDATE sched_tasks status=PAUSED; raise after sched_controls checkpoint/cleanup update', after: { taskStatus: afterRollback.status, cleanup_ms: controlRowAfterRollback.cleanup_ms, checkpoint: controlRowAfterRollback.checkpoint }, processProof: JSON.parse(assetProof) });
    await h.clearCheckpointFailure();

    // This stops and reopens SQLite and PostgreSQL services, preserving the database directory.
    await h.restart();
    const afterRestart = await h.control.controlInfo(h.owner, assetTask);
    assert.equal(afterRestart.status, 'PAUSING');
    assert.ok(afterRestart.notice_ms, 'ACK persisted across database/service restart');
    await assert.rejects(() => h.control.stopped(h.owner, assetTask, randomUUID(), oldTicket.epoch, assetProof), /STALE_CLEANUP/);
    assert.equal((await h.control.controlInfo(h.owner, assetTask)).status, 'PAUSING');
    const stopped = await h.control.stopped(h.owner, assetTask, oldTicket.executionId, oldTicket.epoch, assetProof);
    assert.equal(stopped.status, 'PAUSED');
    await assert.rejects(() => h.control.validate(worker.session, oldTicket), /FENCED|WORKER_SESSION_INVALID/);

    // Tamper with the persisted checkpoint and its digest, verify rejection, then restore bytes for the asset check.
    const saved = await h.checkpointRow(assetTask);
    await h.tamperCheckpoint(assetTask, `${saved.checkpoint}tampered`, saved.checkpoint_hash);
    const tamperedRevision = await h.revision(assetTask);
    await assert.rejects(() => h.control.resume(h.owner, assetTask, tamperedRevision), /CHECKPOINT_INVALID/);
    await h.tamperCheckpoint(assetTask, saved.checkpoint, saved.checkpoint_hash);
    await h.mutateAsset(asset.assetId, '3'.repeat(64));
    const changedAssetRevision = await h.revision(assetTask);
    await assert.rejects(() => h.control.resume(h.owner, assetTask, changedAssetRevision), /ASSET_CHANGED/);
    if (mode === 'cloud') {
      const foreign = randomUUID();
      await h.runtime.admin.query('INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)', [foreign, `${foreign}@p136.invalid`, 'P136 foreign asset owner', 'not-a-login']);
      const foreignAsset = randomUUID(), foreignVersion = randomUUID();
      await h.runtime.admin.query("INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,review,revision) VALUES($1,$2,'private','foreign','test','synthetic','foreign','private-test','approved',1)", [foreignAsset, foreign]);
      await h.runtime.admin.query("INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state) VALUES($1,$2,1,'foreign.txt','text/plain',1,$3,'foreign-key','v1','ACTIVE')", [foreignVersion, foreignAsset, '4'.repeat(64)]);
      const foreignTask = await h.task();
      await assert.rejects(() => h.control.setPolicy(h.owner, foreignTask, { assetId: foreignAsset, versionId: foreignVersion, budget: 1 }), /ASSET_UNAVAILABLE/);
      await h.control.control(h.owner, foreignTask, 'cancel', randomUUID(), await h.revision(foreignTask));
      cases.push({ mode, case: 'postgres-asset-rls-scope', status: 'passed', injection: 'scheduler scoped asset stamp for a different private owner', outcome: 'ASSET_UNAVAILABLE' });
    }
    cases.push({ mode, case: 'checkpoint-tamper-and-asset-revision', status: 'passed', tamperOutcome: 'CHECKPOINT_INVALID', assetChangeOutcome: 'ASSET_CHANGED' });

    // 2) A second persisted PAUSING handoff is completed after another real service restart; then a new attempt runs.
    const recoveryTask = await h.task(randomUUID(), 'summarize', 'restart resumes from original input boundary');
    worker = await h.createWorker();
    const prior = await worker.call('claim'); assert.equal(prior.taskId, recoveryTask);
    const recoveryNonce = await h.bindRuntime(worker, recoveryTask, prior);
    await h.control.control(h.owner, recoveryTask, 'pause', randomUUID(), await h.revision(recoveryTask));
    await h.control.acknowledge(h.owner, recoveryTask, prior.executionId, prior.epoch);
    const restartProof = await worker.killAndProve(prior, recoveryNonce);
    await h.restart();
    assert.equal((await h.control.controlInfo(h.owner, recoveryTask)).status, 'PAUSING');
    await h.control.stopped(h.owner, recoveryTask, prior.executionId, prior.epoch, restartProof);
    await new Promise((r) => setTimeout(r, 600));
    await assert.rejects(() => h.control.validate(worker.session, prior), /FENCED|WORKER_SESSION_INVALID/);
    await assert.rejects(() => h.control.renew(worker.session, prior), /FENCED|WORKER_SESSION_INVALID/);
    await h.control.resume(h.owner, recoveryTask, await h.revision(recoveryTask));
    const nextWorker = await h.createWorker();
    const resumed = await nextWorker.call('claim');
    assert.equal(resumed.taskId, recoveryTask);
    assert.equal(resumed.capability, 'summarize');
    assert.equal(resumed.input, 'restart resumes from original input boundary');
    assert.notEqual(resumed.executionId, prior.executionId);
    assert.ok(resumed.epoch > prior.epoch);
    assert.equal(Number((await h.control.inspect(h.owner, recoveryTask)).attempt), 2);
    assert.equal(await nextWorker.call('validate', { ticket: resumed }), true);
    await assert.rejects(() => h.control.validate(nextWorker.session, prior), /FENCED/);
    cases.push({ mode, case: 'reopened-service-old-lease-and-new-attempt', status: 'passed', restart: mode === 'local' ? 'closed/reopened SQLite database and scheduler service' : 'stopped/restarted PostgreSQL service from same data directory', oldExecutionId: prior.executionId, newExecutionId: resumed.executionId, oldEpoch: prior.epoch, newEpoch: resumed.epoch, attempt: 2, processProof: JSON.parse(restartProof) });

    // 3) Approval expires while a real child is stopped at a valid checkpoint.
    const approvalTask = await h.task(randomUUID(), 'verify', 'approval expiration boundary');
    const approvalUntil = Date.now() + 5000;
    await h.control.setPolicy(h.owner, approvalTask, { approvalHash: '5'.repeat(64), approvalUntil, budget: 3 });
    const approvalWorker = await h.createWorker();
    const approvalTicket = await approvalWorker.call('claim'); assert.equal(approvalTicket.taskId, approvalTask);
    const approvalNonce = await h.bindRuntime(approvalWorker, approvalTask, approvalTicket);
    await h.control.control(h.owner, approvalTask, 'pause', randomUUID(), await h.revision(approvalTask));
    await h.control.acknowledge(h.owner, approvalTask, approvalTicket.executionId, approvalTicket.epoch);
    const approvalProof = await approvalWorker.killAndProve(approvalTicket, approvalNonce);
    await h.control.stopped(h.owner, approvalTask, approvalTicket.executionId, approvalTicket.epoch, approvalProof);
    assert.ok(Date.now() < approvalUntil, 'approval must still be valid when the checkpoint is committed');
    await new Promise((r) => setTimeout(r, Math.max(0, approvalUntil - Date.now() + 100)));
    const expiredApprovalRevision = await h.revision(approvalTask);
    await assert.rejects(() => h.control.resume(h.owner, approvalTask, expiredApprovalRevision), /APPROVAL_EXPIRED/);
    cases.push({ mode, case: 'approval-expires-during-paused-checkpoint', status: 'passed', approvalWasValidAtCheckpoint: true, waitedPastApprovalUntil: true, proof: JSON.parse(approvalProof) });
  } finally {
    await h.close();
  }
}

if (process.env.P136_RECOVERY_WORKER === '1') {
  await workerBranch();
} else {
  for (const mode of ['local', 'cloud']) {
    try { await runMode(mode); }
    catch (error) { cases.push({ mode, case: 'suite', status: 'failed', error: safeError(error) }); console.error(`FAIL ${mode} recovery faults: ${safeError(error)}`); }
  }
  const failed = cases.filter((x) => x.status === 'failed');
  const report = { suite: 'P1.3.6 recovery faults', generatedAt: new Date().toISOString(), status: failed.length ? 'failed' : 'passed', cases,
    injectionSummary: ['SQLite trigger abort after sched_controls update before task PAUSED update', 'PostgreSQL trigger exception at same transaction boundary', 'persisted checkpoint content tamper', 'real local/PG asset revision change', 'expired approval while paused', 'old execution validate/renew after service restart'] };
  await writeFile(join(evidenceDir, 'recovery-faults.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(report, null, 2));
  if (failed.length) process.exitCode = 1;
}
