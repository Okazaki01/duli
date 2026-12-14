// Run from the workspace root: node --import tsx tests/p135-schedule.mjs
// Uses an isolated SQLite file and a fresh, isolated PostgreSQL cluster.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker as Thread } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore, pgStore } from '../packages/scheduler/src/stores.ts';
import { schedulerSchemaV2 } from '../packages/scheduler/src/sqlite-schema.ts';
import { startDatabase } from '../scripts/database-runtime.mjs';

const runId = `${Date.now()}-${randomUUID()}`;
const root = resolve('work/tasks/duli-p135');
const runRoot = join(root, 'tmp', runId);
const evidencePath = join(root, 'evidence', `schedule-${runId}.json`);
const workerFile = resolve('tests/p135-worker.mjs');
const disconnectOnly = process.argv.includes('--pg-disconnect-only');
const leaseMs = 1200;
const heartbeatMs = 700;
const resultHash = (text) => createHash('sha256').update(text).digest('hex');
const results = [];
const runtimeNotes = [];
let runtime;
let cloudAuthority;

function safeMessage(error) {
  return String(error?.stack || error)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, '[redacted database URL]')
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]');
}

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, status: 'passed', durationMs: Date.now() - started, detail });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, status: 'failed', durationMs: Date.now() - started, error: safeMessage(error) });
    console.error(`FAIL ${name}: ${safeMessage(error)}`);
  }
}

// All messages from the child are limited to worker methods; administrative
// authorize/enqueue/revoke and all DB connections stay in this process.
const allowedMethods = new Set(['register', 'beat', 'unregister', 'claim', 'renew', 'complete', 'validate']);
const childEnv = Object.fromEntries(
  ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]),
);
childEnv.DULI_TEST_WORKER = '1';
// Windows may add standard OS environment entries to a spawned process. This
// canary verifies that a database-like value in the parent is not inherited.
process.env.P135_DATABASE_CREDENTIAL_CANARY = 'parent-only-test-canary';

class RpcProcess {
  constructor(service) {
    this.service = service;
    this.pending = new Map();
    this.child = fork(workerFile, [], { env: childEnv, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    this.stderr = '';
    this.child.stderr.on('data', (chunk) => { this.stderr += String(chunk).slice(0, 2000); });
    this.child.on('message', (message) => { void this.onMessage(message); });
    this.closed = new Promise((resolveClosed) => {
      this.child.once('exit', (code, signal) => {
        for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('Worker process exited')); }
        this.pending.clear();
        resolveClosed({ code, signal });
      });
    });
    this.child.on('error', (error) => {
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
      this.pending.clear();
    });
  }

  async onMessage(message) {
    if (message.type === 'answer') {
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error));
      else item.resolve(message.value);
      return;
    }
    if (message.type !== 'request') return;
    try {
      if (!allowedMethods.has(message.method)) throw new Error('Method not available to a worker');
      const value = await this.service[message.method](...message.args);
      if (this.child.connected) this.child.send({ type: 'response', id: message.id, value }, () => {});
    } catch (error) {
      if (this.child.connected) this.child.send({ type: 'response', id: message.id, error: safeMessage(error) }, () => {});
    }
  }

  call(command, args = {}) {
    const id = randomUUID();
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Worker command timed out: ${command}`));
      }, 12000);
      this.pending.set(id, { resolve: resolveCall, reject, timer });
      try {
        this.child.send({ type: 'command', id, command, args }, (error) => {
          if (error && this.pending.delete(id)) { clearTimeout(timer); reject(error); }
        });
      } catch (error) {
        if (this.pending.delete(id)) { clearTimeout(timer); reject(error); }
      }
    });
  }

  async stop() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      if (this.child.connected) this.child.disconnect();
      else this.child.kill();
    }
    await this.closed;
  }

  async forceKill() {
    assert.equal(this.child.kill('SIGKILL'), true, 'the actual child process must be signalled');
    const exit = await this.closed;
    assert.ok(exit.code !== null || exit.signal !== null, 'the child must actually exit');
    return exit;
  }
}

class SQLiteThreadHost {
  constructor(sqlitePath, options) {
    this.pending = new Map();
    this.thread = new Thread(workerFile, { workerData: { sqlitePath, options } });
    this.ready = new Promise((yes, no) => {
      this.thread.once('message', (message) => message.ready ? yes() : no(new Error('SQLite host did not start')));
      this.thread.once('error', no);
    });
    this.thread.on('message', (message) => {
      if (!message.id) return;
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error));
      else item.resolve(message.value);
    });
    this.thread.on('error', (error) => {
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
      this.pending.clear();
    });
    for (const method of allowedMethods) this[method] = (...args) => this.invoke(method, args);
  }

  async invoke(method, args = []) {
    await this.ready;
    const id = randomUUID();
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`SQLite host timed out: ${method}`));
      }, 12000);
      this.pending.set(id, { resolve: resolveCall, reject, timer });
      this.thread.postMessage({ id, method, args });
    });
  }

  async close() {
    try { await this.invoke('close'); } finally { await this.thread.terminate(); }
  }
}

async function createCloudOwner() {
  const id = randomUUID();
  await runtime.admin.query(
    'INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)',
    [id, `${id}@p135.invalid`, 'P135 test owner', 'test-only-not-a-login'],
  );
  return id;
}

async function createContext(mode, overrides = {}) {
  const children = [];
  const resources = [];
  let authority;
  let owner;
  let sqlitePath;
  let localDb;
  if (mode === 'local') {
    authority = randomUUID();
    owner = authority;
    sqlitePath = join(runRoot, `local-${randomUUID()}.sqlite`);
    localDb = new DatabaseSync(sqlitePath);
    localDb.exec('CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)');
    const put = localDb.prepare('INSERT INTO meta(k,v) VALUES(?,?)');
    put.run('owner', owner);
    put.run('recoveryGeneration', randomUUID());
    localDb.exec(schedulerSchemaV2);
  } else {
    authority = cloudAuthority;
    owner = await createCloudOwner();
  }
  const options = { authority, mode, leaseMs, heartbeatMs, ...overrides };
  const pool = () => {
    const p = new pg.Pool({ connectionString: runtime.env.SCHEDULER_DATABASE_URL, max: 1, idleTimeoutMillis: 0 });
    p.on('error', (error) => runtimeNotes.push(`PG pool idle error: ${safeMessage(error)}`));
    resources.push({ close: () => p.end() });
    return p;
  };
  const controlPool = mode === 'cloud' ? pool() : null;
  const control = new Scheduler(mode === 'local' ? sqliteStore(localDb) : pgStore(controlPool), options);

  async function workerService() {
    if (mode === 'local') {
      const host = new SQLiteThreadHost(sqlitePath, options);
      resources.push(host);
      await host.ready;
      return { service: host };
    }
    const workerPool = pool();
    return { service: new Scheduler(pgStore(workerPool), options), pool: workerPool };
  }

  async function createWorker(capabilities = ['verify'], { id = randomUUID(), secret, workerOwner = owner, register = true } = {}) {
    const registrationSecret = secret ?? await control.authorize(id, workerOwner, capabilities);
    assert.equal(typeof registrationSecret, 'string');
    assert.ok(registrationSecret.length >= 32, 'registration secret must have sufficient length');
    const host = await workerService();
    const child = new RpcProcess(host.service);
    children.push(child);
    const init = await child.call('init', { workerId: id, secret: registrationSecret });
    const env = await child.call('environment');
    assert.notEqual(init.pid, process.pid);
    assert.equal(env.pid, init.pid);
    assert.equal(env.hasDatabaseCredentials, false);
    assert.ok(!env.keys.includes('P135_DATABASE_CREDENTIAL_CANARY'), 'parent database canary must not reach the child');
    if (register) await child.call('register');
    return { id, secret: registrationSecret, pid: init.pid, child, ...host };
  }

  async function snapshot(taskId) {
    if (mode === 'local') {
      return {
        tasks: localDb.prepare('SELECT id,owner_id,status,epoch,attempt,result_hash,revision FROM sched_tasks WHERE id=?').all(taskId),
        executions: localDb.prepare('SELECT task_id,epoch,status FROM sched_executions WHERE task_id=? ORDER BY epoch').all(taskId),
        events: localDb.prepare('SELECT task_id,seq,kind FROM sched_events WHERE task_id=? ORDER BY seq').all(taskId),
      };
    }
    return {
      tasks: (await runtime.admin.query('SELECT id,owner_id,status,epoch,attempt,result_hash,revision FROM hub.sched_tasks WHERE id=$1', [taskId])).rows,
      executions: (await runtime.admin.query('SELECT task_id,epoch,status FROM hub.sched_executions WHERE task_id=$1 ORDER BY epoch', [taskId])).rows,
      events: (await runtime.admin.query('SELECT task_id,seq,kind FROM hub.sched_events WHERE task_id=$1 ORDER BY seq', [taskId])).rows,
    };
  }

  async function close() {
    for (const child of children) await child.stop();
    for (const resource of resources.reverse()) await resource.close();
    if (localDb) localDb.close();
  }
  return { mode, authority, owner, control, createWorker, snapshot, close };
}

async function withContext(mode, fn, overrides) {
  const ctx = await createContext(mode, overrides);
  try { return await fn(ctx); } finally { await ctx.close(); }
}

async function alive(...workers) {
  await Promise.all(workers.map((worker) => worker.child.call('beat')));
}

async function keepAlive(duration, ...workers) {
  const until = Date.now() + duration;
  while (Date.now() < until) {
    await delay(Math.min(Math.floor(heartbeatMs / 3), Math.max(1, until - Date.now())));
    await alive(...workers);
  }
}

async function completeOnce(ctx, worker, ticket, value) {
  await worker.child.call('complete', { ticket, result: value });
  const before = await ctx.snapshot(ticket.taskId);
  assert.equal(before.tasks.length, 1);
  assert.equal(before.tasks[0].result_hash, value);
  // A second same-ticket request may return its receipt or be rejected. Either
  // way the durable task, execution, and event facts must remain unchanged.
  await worker.child.call('complete', { ticket, result: value }).catch(() => {});
  assert.deepEqual(await ctx.snapshot(ticket.taskId), before);
  await assert.rejects(worker.child.call('complete', { ticket, result: resultHash('conflicting completion') }));
  assert.deepEqual(await ctx.snapshot(ticket.taskId), before);
  return before;
}

async function race(mode) {
  return withContext(mode, async (ctx) => {
    const [a, b] = await Promise.all([ctx.createWorker(), ctx.createWorker()]);
    assert.notEqual(a.secret, b.secret);
    const id = randomUUID();
    await ctx.control.enqueue(ctx.owner, id, 'verify');
    await alive(a, b);
    const tickets = await Promise.all([a.child.call('claim'), b.child.call('claim')]);
    assert.equal(tickets.filter(Boolean).length, 1);
    const winner = tickets[0] ? a : b;
    const ticket = tickets.find(Boolean);
    assert.equal(ticket.taskId, id);
    const facts = await completeOnce(ctx, winner, ticket, resultHash(`${mode} race`));
    assert.equal(facts.executions.length, 1);
    return { childPids: [a.pid, b.pid], claims: 1, executions: facts.executions.length, events: facts.events.length };
  });
}

async function takeover(mode) {
  return withContext(mode, async (ctx) => {
    const [a, b] = await Promise.all([ctx.createWorker(), ctx.createWorker()]);
    const id = randomUUID();
    await ctx.control.enqueue(ctx.owner, id, 'verify');
    await alive(a, b);
    const first = await a.child.call('claim');
    assert.equal(first?.taskId, id);
    // Continue heartbeats without renewing the lease: fencing must hold even
    // when the old worker's session is still live after another worker claims.
    await keepAlive(leaseMs + 250, a, b);
    const second = await b.child.call('claim');
    assert.equal(second?.taskId, id);
    assert.ok(Number(second.epoch) > Number(first.epoch));
    await alive(a);
    await assert.rejects(a.child.call('renew', { ticket: first }));
    await assert.rejects(a.child.call('validate', { ticket: first }));
    await assert.rejects(a.child.call('complete', { ticket: first, result: resultHash('stale') }));
    const facts = await completeOnce(ctx, b, second, resultHash(`${mode} takeover`));
    assert.equal(facts.executions.length, 2);
    return { oldEpoch: first.epoch, newEpoch: second.epoch, executions: facts.executions.length };
  });
}

async function heartbeat(mode) {
  return withContext(mode, async (ctx) => {
    const [a, b] = await Promise.all([ctx.createWorker(), ctx.createWorker()]);
    const id = randomUUID();
    await ctx.control.enqueue(ctx.owner, id, 'verify');
    await alive(a, b);
    assert.equal((await ctx.control.health(a.id)).online, true);
    const started = Date.now();
    const first = await a.child.call('claim');
    assert.equal(first?.taskId, id);
    // The lease is deliberately much longer than the heartbeat. This proves
    // recovery results from a lost heartbeat, not ordinary lease expiration.
    await keepAlive(heartbeatMs + 300, b);
    assert.equal((await ctx.control.health(a.id)).online, false);
    await assert.rejects(a.child.call('beat'), 'an expired session cannot silently revive itself');
    const second = await b.child.call('claim');
    assert.equal(second?.taskId, id);
    assert.ok(Number(second.epoch) > Number(first.epoch));
    const takeoverElapsedMs = Date.now() - started;
    assert.ok(takeoverElapsedMs < 5000, 'takeover should occur before the original lease deadline');
    await assert.rejects(a.child.call('complete', { ticket: first, result: resultHash('lost heartbeat') }));
    await completeOnce(ctx, b, second, resultHash(`${mode} heartbeat recovery`));
    const replacement = await ctx.createWorker(['verify'], { id: a.id });
    assert.equal((await ctx.control.health(a.id)).online, true);
    return { childPids: [a.pid, b.pid, replacement.pid], observed: ['online', 'offline', 'takeover', 'online after reauthorization'], originalLeaseMs: 5000, takeoverElapsedMs };
  }, { leaseMs: 5000 });
}

async function killAndRecover(mode) {
  return withContext(mode, async (ctx) => {
    const [a, b] = await Promise.all([ctx.createWorker(), ctx.createWorker()]);
    const id = randomUUID();
    await ctx.control.enqueue(ctx.owner, id, 'verify');
    await alive(a, b);
    const first = await a.child.call('claim');
    assert.equal(first?.taskId, id);
    const exit = await a.child.forceKill();
    await keepAlive(leaseMs + 250, b);
    const second = await b.child.call('claim');
    assert.equal(second?.taskId, id);
    assert.ok(Number(second.epoch) > Number(first.epoch));
    const facts = await completeOnce(ctx, b, second, resultHash(`${mode} child killed`));
    assert.equal(facts.executions.length, 2);
    return { killedPid: a.pid, observedExit: exit, recoveredByPid: b.pid, epochs: [first.epoch, second.epoch] };
  });
}

async function duplicateIdentity(mode) {
  return withContext(mode, async (ctx) => {
    const a = await ctx.createWorker();
    const duplicate = await ctx.createWorker(['verify'], { id: a.id, secret: a.secret, register: false });
    await assert.rejects(duplicate.child.call('register'));
    await alive(a);
    assert.equal((await ctx.control.health(a.id)).online, true);
    return { childPids: [a.pid, duplicate.pid], duplicateRegistration: 'rejected', originalStillOnline: true };
  });
}

async function capabilities(mode) {
  return withContext(mode, async (ctx) => {
    const [verify, summarize] = await Promise.all([ctx.createWorker(['verify']), ctx.createWorker(['summarize'])]);
    await assert.rejects(async () => ctx.control.authorize(randomUUID(), ctx.owner, ['arbitrary-execution']));
    await assert.rejects(async () => ctx.control.enqueue(ctx.owner, randomUUID(), 'arbitrary-execution'));
    const id = randomUUID();
    await ctx.control.enqueue(ctx.owner, id, 'summarize');
    await alive(verify, summarize);
    assert.equal(await verify.child.call('claim'), null);
    const ticket = await summarize.child.call('claim');
    assert.equal(ticket?.taskId, id);
    await completeOnce(ctx, summarize, ticket, resultHash(`${mode} summary`));
    return { unsupportedCapability: 'rejected', wrongWorkerClaim: null, compatibleWorkerClaim: id };
  });
}

async function multipleDevices(mode) {
  return withContext(mode, async (ctx) => {
    const workers = await Promise.all(Array.from({ length: 3 }, () => ctx.createWorker()));
    const ids = Array.from({ length: 3 }, () => randomUUID());
    await Promise.all(ids.map((id) => ctx.control.enqueue(ctx.owner, id, 'verify')));
    await alive(...workers);
    const tickets = await Promise.all(workers.map((worker) => worker.child.call('claim')));
    assert.equal(tickets.filter(Boolean).length, ids.length);
    assert.equal(new Set(tickets.map((ticket) => ticket.taskId)).size, ids.length);
    assert.deepEqual(new Set(tickets.map((ticket) => ticket.taskId)), new Set(ids));
    await Promise.all(tickets.map((ticket, i) => workers[i].child.call('complete', { ticket, result: resultHash(`${mode} device ${i}`) })));
    for (const id of ids) {
      const facts = await ctx.snapshot(id);
      assert.equal(facts.executions.length, 1);
      assert.ok(facts.tasks[0].result_hash);
    }
    return { childPids: workers.map((worker) => worker.pid), distinctTasks: tickets.length };
  });
}

async function revokeAndReauthorize(mode) {
  return withContext(mode, async (ctx) => {
    const a = await ctx.createWorker();
    const id = randomUUID();
    await ctx.control.enqueue(ctx.owner, id, 'verify');
    await alive(a);
    const first = await a.child.call('claim');
    assert.equal(first?.taskId, id);
    await ctx.control.revoke(a.id);
    await assert.rejects(a.child.call('validate', { ticket: first }));
    await assert.rejects(a.child.call('renew', { ticket: first }));
    await assert.rejects(a.child.call('complete', { ticket: first, result: resultHash('revoked') }));
    const b = await ctx.createWorker(['verify'], { id: a.id });
    assert.notEqual(b.secret, a.secret);
    await assert.rejects(a.child.call('validate', { ticket: first }));
    await keepAlive(leaseMs + 250, b);
    const second = await b.child.call('claim');
    assert.equal(second?.taskId, id);
    assert.ok(Number(second.epoch) > Number(first.epoch));
    await assert.rejects(a.child.call('complete', { ticket: first, result: resultHash('old after reauthorization') }));
    await completeOnce(ctx, b, second, resultHash(`${mode} reauthorized`));
    return { epochs: [first.epoch, second.epoch], oldSessionRejected: true };
  });
}

async function authorityIsolation() {
  const local = await createContext('local');
  let cloud;
  try {
    cloud = await createContext('cloud');
    const otherOwner = await createCloudOwner();
    const [l, c, other] = await Promise.all([
      local.createWorker(), cloud.createWorker(), cloud.createWorker(['verify'], { workerOwner: otherOwner }),
    ]);
    const id = randomUUID();
    await assert.rejects(async () => local.control.enqueue(cloud.owner, randomUUID(), 'verify'));
    await assert.rejects(async () => local.control.authorize(randomUUID(), cloud.owner, ['verify']));
    await assert.rejects(async () => cloud.control.enqueue(local.owner, randomUUID(), 'verify'));
    await local.control.enqueue(local.owner, id, 'verify');
    await cloud.control.enqueue(cloud.owner, id, 'verify');
    await alive(l, c, other);
    assert.equal(await other.child.call('claim'), null, 'a different cloud user cannot claim this task');
    const [localTicket, cloudTicket] = await Promise.all([l.child.call('claim'), c.child.call('claim')]);
    assert.equal(localTicket?.taskId, id);
    assert.equal(cloudTicket?.taskId, id);
    await assert.rejects(l.child.call('validate', { ticket: cloudTicket }));
    await assert.rejects(c.child.call('validate', { ticket: localTicket }));
    await assert.rejects(l.child.call('complete', { ticket: cloudTicket, result: resultHash('cross cloud to local') }));
    await assert.rejects(c.child.call('complete', { ticket: localTicket, result: resultHash('cross local to cloud') }));
    const [lf, cf] = await Promise.all([
      completeOnce(local, l, localTicket, resultHash('local authority result')),
      completeOnce(cloud, c, cloudTicket, resultHash('cloud authority result')),
    ]);
    assert.notEqual(lf.tasks[0].result_hash, cf.tasks[0].result_hash);
    return { sameTaskId: id, separateAuthorities: true, secondCloudUserClaim: null, crossAuthorityTicketsRejected: true };
  } finally {
    if (cloud) await cloud.close();
    await local.close();
  }
}

async function waitForBlockedBackend(pid) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    // pg_stat_activity snapshots are cached for the lifetime of this admin
    // transaction unless explicitly cleared.
    await runtime.admin.query('SELECT pg_stat_clear_snapshot()');
    const row = (await runtime.admin.query('SELECT state,wait_event_type FROM pg_stat_activity WHERE pid=$1', [pid])).rows[0];
    if (row?.state === 'active' && row.wait_event_type === 'Lock') return;
    await delay(40);
  }
  throw new Error(`PostgreSQL backend ${pid} did not block on the held task-table lock`);
}

async function databaseDisconnect() {
  return withContext('cloud', async (ctx) => {
    const [a, b] = await Promise.all([ctx.createWorker(), ctx.createWorker()]);
    const id = randomUUID();
    await ctx.control.enqueue(ctx.owner, id, 'verify');
    await alive(a, b);
    const first = await a.child.call('claim');
    assert.equal(first?.taskId, id);
    await keepAlive(leaseMs + 250, a, b);
    const before = await ctx.snapshot(id);
    const pid = Number((await b.pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    let pending;
    await runtime.admin.query('BEGIN');
    try {
      await runtime.admin.query('LOCK TABLE hub.sched_tasks IN ACCESS EXCLUSIVE MODE');
      // Attach both handlers immediately, since the backend will be terminated.
      pending = b.child.call('claim').then((value) => ({ value }), (error) => ({ error }));
      await waitForBlockedBackend(pid);
      const killed = await runtime.admin.query('SELECT pg_terminate_backend($1) AS terminated', [pid]);
      assert.equal(killed.rows[0].terminated, true);
      assert.ok((await pending).error, 'the in-flight takeover must observe the real connection loss');
    } finally {
      await runtime.admin.query('ROLLBACK');
    }
    assert.deepEqual(await ctx.snapshot(id), before, 'interrupted transaction must leave no partial claim facts');
    await alive(b);
    const second = await b.child.call('claim');
    assert.equal(second?.taskId, id);
    assert.ok(Number(second.epoch) > Number(first.epoch));
    await assert.rejects(a.child.call('complete', { ticket: first, result: resultHash('old after disconnect') }));
    const facts = await completeOnce(ctx, b, second, resultHash('postgres disconnect retry'));
    assert.equal(facts.executions.length, 2, 'only the original attempt and successful takeover may persist');
    return { terminatedBackendPid: pid, realConnectionTerminated: true, oldEpoch: first.epoch, newEpoch: second.epoch, executions: facts.executions.length };
  });
}

await mkdir(runRoot, { recursive: true });
await mkdir(join(root, 'evidence'), { recursive: true });
try {
  runtime = await startDatabase({ directory: join(runRoot, 'database') });
  cloudAuthority = (await runtime.admin.query('SELECT id FROM hub.instance')).rows[0].id;
  if (!disconnectOnly) {
    for (const mode of ['local', 'cloud']) {
      await check(`${mode}: two workers race and a repeated completion adds no facts`, () => race(mode));
      await check(`${mode}: lease expires, takeover fences the recovered worker`, () => takeover(mode));
      await check(`${mode}: missing heartbeat expires the session until reauthorization`, () => heartbeat(mode));
      await check(`${mode}: killed child is observed exiting and task is recovered`, () => killAndRecover(mode));
      await check(`${mode}: duplicate identity cannot register`, () => duplicateIdentity(mode));
      await check(`${mode}: worker capability and supported operations are enforced`, () => capabilities(mode));
      await check(`${mode}: concurrent devices claim distinct tasks`, () => multipleDevices(mode));
      await check(`${mode}: revoke and reauthorize never revive the old ticket`, () => revokeAndReauthorize(mode));
    }
    await check('SQLite and PostgreSQL authorities and cloud owners remain isolated', authorityIsolation);
  }
  await check('PostgreSQL takeover survives a real terminated connection without duplicate facts', databaseDisconnect);
} catch (error) {
  results.push({ name: 'test environment setup', status: 'failed', error: safeMessage(error) });
  console.error(`FAIL test environment setup: ${safeMessage(error)}`);
} finally {
  if (runtime) await runtime.stop().catch((error) => runtimeNotes.push(`PostgreSQL stop: ${safeMessage(error)}`));
  const summary = {
    date: new Date().toISOString(),
    command: `node --import tsx tests/p135-schedule.mjs${disconnectOnly ? ' --pg-disconnect-only' : ''}`,
    node: process.version,
    platform: process.platform,
    databases: 'isolated SQLite files and isolated local PostgreSQL using cpa_scheduler',
    workers: 'actual child processes; scheduler IPC only; explicit credential-free environment',
    concurrency: 'SQLite connections on parent-process threads; PostgreSQL independent pools',
    connectionFault: 'admin pg_terminate_backend after observing a blocked in-flight takeover',
    results,
    notes: runtimeNotes,
  };
  await writeFile(evidencePath, JSON.stringify(summary, null, 2));
  const failed = results.filter((item) => item.status === 'failed').length;
  console.log(`P1.3.5 scheduler: ${results.length - failed} passed, ${failed} failed; evidence ${evidencePath}`);
  if (failed || runtimeNotes.length) process.exitCode = 1;
}
