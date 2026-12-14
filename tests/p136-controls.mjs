// Run with: node --import tsx tests/p136-controls.mjs
// Fresh SQLite and PostgreSQL stores, with real worker child processes using IPC.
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
import { startDatabase } from '../scripts/database-runtime.mjs';

const root = resolve('work/tasks/duli-p136');
const runRoot = join(root, 'tmp', randomUUID());
const evidenceDir = join(root, 'evidence');
await mkdir(runRoot, { recursive: true });
await mkdir(evidenceDir, { recursive: true });
const cases = [];
let runtime;
const effectBusinessRoot = '固定业务引用';
const effectProvider = 'http://127.0.0.1:19001';

function safeError(error) {
  return String(error?.stack || error)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, '[redacted database URL]')
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]');
}

class WorkerProcess {
  constructor(service) {
    this.service = service;
    this.pending = new Map();
    this.exited = false;
    const workerEnv = { ...Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]])), P136_WORKER: '1' };
    this.child = fork(resolve('tests/p136-controls.mjs'), [], { env: workerEnv, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    this.child.stderr.on('data', () => {});
    this.child.on('message', (message) => { void this.onMessage(message); });
    this.closed = new Promise((resolveClosed) => this.child.once('exit', (code, signal) => {
      this.exited = true;
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('worker child exited')); }
      this.pending.clear();
      resolveClosed({ code, signal });
    }));
    this.childExit = this.closed;
  }
  async onMessage(message) {
    if (message.type === 'answer') {
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error)); else item.resolve(message.value);
      return;
    }
    if (message.type !== 'request') return;
    try {
      if (!['register', 'beat', 'unregister', 'claim', 'renew', 'validate', 'complete', 'beginEffect'].includes(message.method)) throw new Error('worker method denied');
      const value = await this.service[message.method](...message.args);
      if (this.child.connected) this.child.send({ type: 'response', id: message.id, value });
    } catch (error) {
      if (this.child.connected) this.child.send({ type: 'response', id: message.id, error: safeError(error) });
    }
  }
  call(command, args = {}) {
    const id = randomUUID();
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`worker timeout: ${command}`)); }, 12000);
      this.pending.set(id, { resolve: resolveCall, reject, timer });
      this.child.send({ type: 'command', id, command, args }, (error) => {
        if (error && this.pending.delete(id)) { clearTimeout(timer); reject(error); }
      });
    });
  }
  async close() {
    if (!this.exited && this.child.connected) this.child.disconnect();
    await this.closed;
  }
}

class SQLiteHost {
  constructor(path, options) {
    this.pending = new Map();
    this.thread = new Thread(resolve('tests/p135-worker.mjs'), { workerData: { sqlitePath: path, options } });
    this.ready = new Promise((yes, no) => {
      this.thread.once('message', (message) => message.ready ? yes() : no(new Error('SQLite scheduler host failed')));
      this.thread.once('error', no);
    });
    this.thread.on('message', (message) => {
      if (!message.id) return;
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error)); else item.resolve(message.value);
    });
    this.thread.on('error', (error) => {
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
      this.pending.clear();
    });
    for (const method of ['register', 'beat', 'unregister', 'claim', 'renew', 'validate', 'complete', 'beginEffect']) this[method] = (...args) => this.invoke(method, args);
  }
  async invoke(method, args) {
    await this.ready;
    const id = randomUUID();
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`SQLite host timeout: ${method}`)); }, 12000);
      this.pending.set(id, { resolve: resolveCall, reject, timer });
      this.thread.postMessage({ id, method, args });
    });
  }
  async close() { await this.thread.terminate(); }
}

async function makeContext(mode) {
  let authority, owner, db, dbClosed = false, sqlitePath, pool, poolClosed = false, control, workerService;
  const resources = [];
  if (mode === 'local') {
    authority = owner = randomUUID();
    sqlitePath = join(runRoot, `local-${randomUUID()}.sqlite`);
    db = new DatabaseSync(sqlitePath);
    db.exec('CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)');
    const put = db.prepare('INSERT INTO meta(k,v) VALUES(?,?)');
    put.run('owner', owner); put.run('recoveryGeneration', randomUUID());
    db.exec(schedulerSchemaV2);
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL)');
    db.exec('PRAGMA user_version=2');
    upgradeControl(db);
    control = new Scheduler(sqliteStore(db), { authority, mode, leaseMs: 5000, heartbeatMs: 3000 });
    workerService = async () => {
      const host = new SQLiteHost(sqlitePath, { authority, mode, leaseMs: 5000, heartbeatMs: 3000 });
      resources.push(host); await host.ready; return host;
    };
  } else {
    authority = runtime.admin ? (await runtime.admin.query('SELECT id FROM hub.instance LIMIT 1')).rows[0].id : null;
    owner = randomUUID();
    await runtime.admin.query('INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)', [owner, `${owner}@p136.invalid`, 'P136 synthetic owner', 'test-only-not-a-password']);
    pool = new pg.Pool({ connectionString: runtime.env.SCHEDULER_DATABASE_URL, max: 1, idleTimeoutMillis: 0 });
    const closePool = async () => { if (!poolClosed) { poolClosed = true; await pool.end(); } };
    resources.push({ close: closePool });
    control = new Scheduler(pgStore(pool), { authority, mode, leaseMs: 5000, heartbeatMs: 3000 });
    workerService = async () => {
      const workerPool = new pg.Pool({ connectionString: runtime.env.SCHEDULER_DATABASE_URL, max: 1, idleTimeoutMillis: 0 });
      resources.push({ close: () => workerPool.end() });
      return new Scheduler(pgStore(workerPool), { authority, mode, leaseMs: 5000, heartbeatMs: 3000 });
    };
  }
  const children = [];
  async function createWorker(workerCapabilities = ['verify', 'summarize']) {
    const workerId = randomUUID();
    const enrollment = await control.authorize(workerId, owner, workerCapabilities);
    const child = new WorkerProcess(await workerService()); children.push(child);
    const init = await child.call('init', { workerId, secret: enrollment });
    assert.notEqual(init.pid, process.pid, 'work must run in a real child process');
    await child.call('register');
    return { workerId, child, processHandle: child };
  }
  async function close() {
    for (const child of children) await child.close();
    for (const resource of resources.reverse()) await resource.close();
    if (db && !dbClosed) db.close();
  }
  return { mode, authority, owner, db, get dbClosed() { return dbClosed; }, set dbClosed(value) { dbClosed = value; }, pool, closePool: async () => { if (pool && !poolClosed) { poolClosed = true; await pool.end(); } }, control, createWorker, close };
}

async function currentRevision(ctx, id) {
  const state = await ctx.control.inspect(ctx.owner, id);
  assert.ok(Number.isSafeInteger(Number(state.revision)));
  return Number(state.revision);
}

async function stopAttempt(ctx, worker, ticket, handleNonce) {
  const processHandle = worker.processHandle;
  assert.equal(processHandle.exited, false, 'worker child is still running before supervised stop');
  assert.equal(processHandle.child.connected, true);
  assert.equal(processHandle.child.kill(), true, 'the retained ChildProcess handle accepted termination');
  const exit = await processHandle.childExit;
  const after = { exitCode: exit.code, signalCode: exit.signal };
  assert.ok(after.exitCode !== null || after.signalCode !== null, 'OS exit status is present');
  assert.ok(exit.code !== null || exit.signal !== null, 'child exit event was observed');
  return JSON.stringify({
    executionId: ticket.executionId,
    epoch: ticket.epoch,
    handleNonce,
    process: { status: 'stopped', target: 'child-process', identity: String(processHandle.child.pid), before: { pid: processHandle.child.pid }, after },
    containers: [],
  });
}

async function bindAttempt(ctx, taskId, worker, ticket, nonce = randomUUID()) {
  await ctx.control.bindRuntime(ctx.owner, taskId, ticket.executionId, ticket.epoch, worker.processHandle.child.pid, nonce, '', '');
  return nonce;
}

async function runMode(mode) {
  const ctx = await makeContext(mode);
  try {
    let worker = await ctx.createWorker();
    const taskId = randomUUID();

    // Race a real IPC completion against a revision-fenced cancellation.
    await ctx.control.enqueue(ctx.owner, taskId, 'verify', 'synthetic cancellation race input');
    const ticket = await worker.child.call('claim');
    assert.equal(ticket.taskId, taskId);
    const cancelNonce = await bindAttempt(ctx, taskId, worker, ticket);
    const infoBefore = await ctx.control.controlInfo(ctx.owner, taskId);
    const requestId = randomUUID();
    const race = await Promise.allSettled([
      ctx.control.control(ctx.owner, taskId, 'cancel', requestId, await currentRevision(ctx, taskId)),
      worker.child.call('complete', { ticket, result: 'a'.repeat(64) }),
    ]);
    const raceInfo = await ctx.control.controlInfo(ctx.owner, taskId);
    let finalProof = null;
    if (raceInfo?.kind === 'cancel' && ['CANCELLING', 'CANCELLED'].includes(raceInfo.status)) {
      await ctx.control.acknowledge(ctx.owner, taskId, ticket.executionId, ticket.epoch);
      finalProof = await stopAttempt(ctx, worker, ticket, cancelNonce);
      await ctx.control.stopped(ctx.owner, taskId, ticket.executionId, ticket.epoch, finalProof);
      const settled = await ctx.control.controlInfo(ctx.owner, taskId);
      assert.equal(settled.status, 'CANCELLED');
      assert.ok(settled.epoch >= ticket.epoch);
      worker = await ctx.createWorker();
    } else {
      const task = await ctx.control.inspect(ctx.owner,taskId);
      assert.equal(task.status, 'SUCCEEDED', `race completion: ${JSON.stringify(race)}`);
      assert.equal(race[1].status,'fulfilled');
      assert.equal(race[0].status,'rejected');
    }
    const finalRaceInfo = (await ctx.control.controlInfo(ctx.owner, taskId)) ?? await ctx.control.inspect(ctx.owner,taskId);
    assert.ok(['CANCELLED', 'SUCCEEDED'].includes(finalRaceInfo.status));
    if (finalRaceInfo.status === 'CANCELLED') assert.equal(finalRaceInfo.execution_id, ticket.executionId);
    cases.push({ mode, case: 'cancel-vs-completion', status: 'passed', race: race.map((r) => r.status), final: finalRaceInfo.status, proof: finalProof ? JSON.parse(finalProof) : null });

    // An execution without a durable handle binding cannot be marked stopped.
    const unboundTask = randomUUID();
    await ctx.control.enqueue(ctx.owner, unboundTask, 'verify', 'missing runtime binding must fail');
    const unboundWorker = await ctx.createWorker();
    const unboundTicket = await unboundWorker.child.call('claim');
    assert.equal(unboundTicket.taskId, unboundTask);
    await ctx.control.control(ctx.owner, unboundTask, 'pause', randomUUID(), await currentRevision(ctx, unboundTask));
    await ctx.control.acknowledge(ctx.owner, unboundTask, unboundTicket.executionId, unboundTicket.epoch);
    const unboundNonce = randomUUID();
    const unboundProof = await stopAttempt(ctx, unboundWorker, unboundTicket, unboundNonce);
    await assert.rejects(() => ctx.control.stopped(ctx.owner, unboundTask, unboundTicket.executionId, unboundTicket.epoch, unboundProof));
    await ctx.control.bindRuntime(ctx.owner, unboundTask, unboundTicket.executionId, unboundTicket.epoch, unboundWorker.processHandle.child.pid, unboundNonce, '', '');
    await ctx.control.stopped(ctx.owner, unboundTask, unboundTicket.executionId, unboundTicket.epoch, unboundProof);
    cases.push({ mode, case: 'stopped-requires-runtime-binding', status: 'passed', missingBindingRejected: true, proof: JSON.parse(unboundProof) });
    worker = await ctx.createWorker();

    // A stale ticket cannot mutate state after a pause has been acknowledged.
    const pauseId = randomUUID();
    await ctx.control.enqueue(ctx.owner, pauseId, 'summarize', 'resume boundary must be original input');
    const pauseTicket = await worker.child.call('claim');
    const pauseNonce = await bindAttempt(ctx, pauseId, worker, pauseTicket);
    const beforePause = await ctx.control.controlInfo(ctx.owner, pauseId);
    await ctx.control.control(ctx.owner, pauseId, 'pause', randomUUID(), await currentRevision(ctx, pauseId));
    const pendingPause = await ctx.control.controlInfo(ctx.owner, pauseId);
    assert.equal(pendingPause.kind, 'pause');
    assert.equal(pendingPause.execution_id, pauseTicket.executionId);
    assert.ok(Number(pendingPause.epoch) >= pauseTicket.epoch);
    await assert.rejects(() => worker.child.call('validate', { ticket: pauseTicket }));
    await assert.rejects(() => worker.child.call('complete', { ticket: pauseTicket, result: 'd'.repeat(64) }));
    await ctx.control.acknowledge(ctx.owner, pauseId, pauseTicket.executionId, pauseTicket.epoch);
    assert.equal((await ctx.control.controlInfo(ctx.owner, pauseId)).status, 'PAUSING', 'acknowledge records notification only');
    const pauseProof = await stopAttempt(ctx, worker, pauseTicket, pauseNonce);
    await ctx.control.stopped(ctx.owner, pauseId, pauseTicket.executionId, pauseTicket.epoch, pauseProof);
    assert.equal((await ctx.control.controlInfo(ctx.owner, pauseId)).status, 'PAUSED');
    worker = await ctx.createWorker();
    await ctx.control.resume(ctx.owner, pauseId, await currentRevision(ctx, pauseId));
    const resumed = await worker.child.call('claim');
    assert.equal(resumed.taskId, pauseId);
    assert.equal(resumed.capability, 'summarize');
    assert.equal(resumed.input, 'resume boundary must be original input');
    assert.ok(resumed.epoch > pauseTicket.epoch);
    await worker.child.call('complete', { ticket: resumed, result: 'b'.repeat(64) });
    cases.push({ mode, case: 'pause-stale-ticket-resume-boundary', status: 'passed', oldEpoch: pauseTicket.epoch, resumedEpoch: resumed.epoch, capability: resumed.capability, proof: JSON.parse(pauseProof) });

    // Revocation remains authoritative and blocks automatic resume.
    const revokeId = randomUUID();
    await ctx.control.enqueue(ctx.owner, revokeId, 'verify', 'revocation boundary');
    const revokeTicket = await worker.child.call('claim');
    const revokeNonce = await bindAttempt(ctx, revokeId, worker, revokeTicket);
    await ctx.control.grantTask(ctx.owner, revokeId, false);
    await ctx.control.control(ctx.owner, revokeId, 'pause', randomUUID(), await currentRevision(ctx, revokeId));
    await ctx.control.acknowledge(ctx.owner, revokeId, revokeTicket.executionId, revokeTicket.epoch);
    const revokeProof = await stopAttempt(ctx, worker, revokeTicket, revokeNonce);
    await ctx.control.stopped(ctx.owner, revokeId, revokeTicket.executionId, revokeTicket.epoch, revokeProof);
    worker = await ctx.createWorker();
    const revokedInfo = await ctx.control.controlInfo(ctx.owner, revokeId);
    await assert.rejects(async () => ctx.control.resume(ctx.owner, revokeId, await currentRevision(ctx, revokeId)));
    assert.equal((await ctx.control.controlInfo(ctx.owner, revokeId)).status, 'PAUSED');
    cases.push({ mode, case: 'revocation-blocks-resume', status: 'passed', proof: JSON.parse(revokeProof) });

    const budgetId = randomUUID();
    await ctx.control.enqueue(ctx.owner, budgetId, 'verify', 'budget policy boundary');
    const budgetTicket = await worker.child.call('claim');
    const budgetNonce = await bindAttempt(ctx, budgetId, worker, budgetTicket);
    await ctx.control.control(ctx.owner, budgetId, 'pause', randomUUID(), await currentRevision(ctx, budgetId));
    await ctx.control.acknowledge(ctx.owner, budgetId, budgetTicket.executionId, budgetTicket.epoch);
    const budgetProof = await stopAttempt(ctx, worker, budgetTicket, budgetNonce);
    await ctx.control.stopped(ctx.owner, budgetId, budgetTicket.executionId, budgetTicket.epoch, budgetProof);
    worker = await ctx.createWorker();
    await ctx.control.setPolicy(ctx.owner, budgetId, { budget: 0 });
    await assert.rejects(async () => ctx.control.resume(ctx.owner, budgetId, await currentRevision(ctx, budgetId)));
    cases.push({ mode, case: 'budget-policy-blocks-resume', status: 'passed', proof: JSON.parse(budgetProof) });

    // Effect state is idempotent per execution and owner-scoped across IDs.
    const effectTask = randomUUID();
    await ctx.control.enqueue(ctx.owner, effectTask, 'verify', 'effect uncertainty');
    await ctx.control.setPolicy(ctx.owner, effectTask, { budget: 1, approvalHash: 'e'.repeat(64), approvalUntil: Date.now() + 60000, businessRoot: effectBusinessRoot, provider: effectProvider });
    assert.equal(await worker.child.call('claim'), null, 'ordinary Worker cannot claim an external-effect task');
    const effectWorker = await ctx.createWorker(['verify', 'summarize', 'external']);
    const effectTicket = await effectWorker.child.call('claim');
    assert.equal(effectTicket.taskId, effectTask);
    const policyProof = mode === 'local'
      ? ctx.db.prepare('SELECT approval_hash,budget,approval_until,business_root,provider FROM sched_policies WHERE task_id=?').get(effectTask)
      : (await runtime.admin.query('SELECT approval_hash,budget,approval_until,business_root,provider FROM hub.sched_policies WHERE task_id=$1', [effectTask])).rows[0];
    assert.equal(policyProof.approval_hash, 'e'.repeat(64));
    assert.equal(Number(policyProof.budget), 1);
    assert.ok(Number(policyProof.approval_until) > Date.now());
    assert.equal(policyProof.business_root, effectBusinessRoot);
    assert.equal(policyProof.provider, effectProvider);
    cases.push({ mode, case: 'effect-policy-approved', status: 'passed' });
    await assert.rejects(() => effectWorker.child.call('beginEffect', { ticket: effectTicket, provider: 'http://127.0.0.1:19002' }));
    const effect = await effectWorker.child.call('beginEffect', { ticket: effectTicket, provider: effectProvider });
    assert.ok(effect.key);
    cases.push({ mode, case: 'effect-reserved', status: 'passed' });
    await ctx.control.markSent(ctx.owner, effect.key);
    await ctx.control.settleEffect(ctx.owner, effect.key, 'UNKNOWN', `synthetic:${mode}:lost-ack`);
    const effectInfo = await ctx.control.effectInfo(ctx.owner, effect.key);
    assert.equal(effectInfo.state, 'UNKNOWN');
    const foreignEffect = await ctx.control.effectInfo(randomUUID(), effect.key).catch(() => null);
    assert.equal(foreignEffect, null, 'another owner cannot read the effect record');
    await assert.rejects(() => effectWorker.child.call('beginEffect', { ticket: effectTicket, provider: effectProvider }));
    await ctx.control.control(ctx.owner, effectTask, 'pause', randomUUID(), await currentRevision(ctx, effectTask));
    await ctx.control.acknowledge(ctx.owner, effectTask, effectTicket.executionId, effectTicket.epoch);
    const effectNonce = await bindAttempt(ctx, effectTask, effectWorker, effectTicket);
    const effectProof = await stopAttempt(ctx, effectWorker, effectTicket, effectNonce);
    await ctx.control.stopped(ctx.owner, effectTask, effectTicket.executionId, effectTicket.epoch, effectProof);
    worker = await ctx.createWorker();
    const unknownPaused = await ctx.control.controlInfo(ctx.owner, effectTask);
    assert.equal(unknownPaused.status, 'CANCELLED');
    await assert.rejects(async () => ctx.control.resume(ctx.owner, effectTask, await currentRevision(ctx, effectTask)));
    const otherTask = randomUUID();
    await ctx.control.enqueue(ctx.owner, otherTask, 'verify', 'changed body for same business root');
    await ctx.control.setPolicy(ctx.owner, otherTask, { budget: 1, approvalHash: 'f'.repeat(64), approvalUntil: Date.now() + 60000, businessRoot: effectBusinessRoot, provider: effectProvider });
    // Leave the UNKNOWN execution fenced; a separate active execution cannot reuse its key.
    assert.equal(await worker.child.call('claim'), null, 'ordinary Worker still cannot claim external tasks');
    const competingWorker = await ctx.createWorker(['verify', 'summarize', 'external']);
    const otherTicket = await competingWorker.child.call('claim');
    assert.equal(otherTicket.taskId, otherTask);
    await assert.rejects(() => competingWorker.child.call('beginEffect', { ticket: otherTicket, provider: effectProvider }));
    assert.equal((await ctx.control.effectInfo(ctx.owner, effect.key)).state, 'UNKNOWN');
    cases.push({ mode, case: 'unknown-effect-cross-task-id-business-root-and-provider', status: 'passed', effectKey: effect.key, competingTaskId: otherTask, ordinaryWorkerClaim: 'null', wrongProvider: 'rejected', proof: JSON.parse(effectProof) });

    // Closing the backing connection/database must fail closed rather than manufacture evidence.
    if (mode === 'local') {
      ctx.db.close();
      ctx.dbClosed = true;
      await assert.rejects(() => ctx.control.controlInfo(ctx.owner, randomUUID()));
    } else {
      await ctx.closePool();
      await assert.rejects(() => ctx.control.controlInfo(ctx.owner, randomUUID()));
    }
    cases.push({ mode, case: 'closed-storage-connection', status: 'passed' });
  } finally {
    await ctx.close();
  }
}

if (process.env.P136_WORKER === '1') {
  const waiting = new Map();
  let rpcId = 0, workerId, enrollment, session;
  const request = (method, ...args) => new Promise((resolveRequest, rejectRequest) => {
    const id = ++rpcId;
    waiting.set(id, { resolve: resolveRequest, reject: rejectRequest });
    process.send({ type: 'request', id, method, args }, (error) => {
      if (error && waiting.delete(id)) rejectRequest(error);
    });
  });
  process.on('message', async (message) => {
    if (message.type === 'response') {
      const item = waiting.get(message.id);
      if (!item) return;
      waiting.delete(message.id);
      if (message.error) item.reject(new Error(message.error)); else item.resolve(message.value);
      return;
    }
    if (message.type !== 'command') return;
    try {
      const a = message.args ?? {};
      let value;
      switch (message.command) {
        case 'init': workerId = a.workerId; enrollment = a.secret; value = { pid: process.pid }; break;
        case 'register': session = await request('register', workerId, enrollment); value = { registered: true }; break;
        case 'beat': value = await request('beat', session); break;
        case 'claim': value = await request('claim', session); break;
        case 'validate': value = await request('validate', session, a.ticket); break;
        case 'complete': value = await request('complete', session, a.ticket, a.result); break;
        case 'beginEffect': value = await request('beginEffect', session, a.ticket, a.provider); break;
        default: throw new Error('Unknown worker command');
      }
      process.send({ type: 'answer', id: message.id, value });
    } catch (error) {
      process.send({ type: 'answer', id: message.id, error: safeError(error) });
    }
  });
  process.on('disconnect', () => process.exit(0));
} else {
try {
  runtime = await startDatabase({ directory: join(runRoot, 'postgres') });
  await runMode('local');
  await runMode('cloud');
} catch (error) {
  cases.push({ case: 'suite', status: 'failed', error: safeError(error) });
  console.error(`FAIL P1.3.6 controls: ${safeError(error)}`);
} finally {
  if (runtime) await runtime.stop().catch((error) => cases.push({ case: 'database-stop', status: 'failed', error: safeError(error) }));
}

const failed = cases.filter((item) => item.status === 'failed');
const report = { suite: 'P1.3.6 controls', generatedAt: new Date().toISOString(), status: failed.length ? 'failed' : 'passed', cases };
await writeFile(join(evidenceDir, 'controls.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
}
