import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createR2Environment } from './fixtures/p1315-r2-environment.mjs';
import { newSchedulerDatabase } from './fixtures/p1315-r2-scheduler.mjs';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore } from '../packages/scheduler/src/stores.ts';
import { recoveryStore, recoveryCommands, securityProjection } from '../packages/scheduler/src/recovery-store.ts';
import { digest, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startEffectTarget } from '../services/recovery-witness/effect-target.mjs';
import { beforeAcceptance } from '../packages/recovery-witness/before-acceptance.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const evidenceDir = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'evidence');
const evidencePath = join(evidenceDir, `ledger-security-${randomUUID()}.json`);
const sourcePaths = [
  'tests/p1315-r2-security.mjs', 'tests/fixtures/p1315-r2-environment.mjs', 'tests/fixtures/p1315-r2-scheduler.mjs',
  'packages/recovery-witness/protocol.mjs', 'services/recovery-witness/server.mjs',
  'packages/recovery-witness/before-acceptance.mjs',
  'services/recovery-witness/model.mjs', 'services/recovery-witness/schema.sql', 'services/recovery-witness/effect-target.mjs',
  'packages/scheduler/src/engine.ts', 'packages/scheduler/src/stores.ts', 'packages/scheduler/src/recovery-store.ts',
  'packages/scheduler/src/sqlite-schema.ts', 'packages/scheduler/src/control-schema.ts',
  'packages/scheduler/src/consistency-schema.ts', 'packages/scheduler/src/checkpoint-schema.ts',
  'packages/scheduler/src/security-schema.ts', 'packages/scheduler/src/event-schema.ts',
  'apps/zhiheng/server/modules/assets/local.ts',
];
const hashSources = async () => Object.fromEntries(await Promise.all(sourcePaths.map(async path => [
  path, createHash('sha256').update(await readFile(join(workspace, path))).digest('hex'),
])));
const sha = value => createHash('sha256').update(value).digest('hex');
const results = [];
let sourceStart;

async function runCase(name, action) {
  const ctx = {};
  let detail, failure;
  try {
    ctx.env = await createR2Environment();
    ctx.data = await newSchedulerDatabase(join(ctx.env.root, 'security-scheduler-data'));
    ctx.otherOwner = randomUUID();
    await ctx.env.stopWitness();
    for (const identity of ctx.env.configs.witness.identities.filter(item => item.roles.includes('coordinator'))) {
      identity.authority = ctx.data.authority;
      identity.owner = identity.id === 'coordinatorRecovered' ? ctx.otherOwner : ctx.data.owner;
    }
    await ctx.env.startWitness();
    ctx.scope = { authority: ctx.data.authority, owner: ctx.data.owner, device: 'device-test', recoveryEpoch: 1 };
    ctx.config = { ...ctx.env.configs.coordinatorClient, ...ctx.scope, mode: 'local' };
    await ctx.env.admin.call('bootstrap', { ...ctx.scope, mode: 'local', snapshot: ctx.data.snapshot });
    ctx.base = sqliteStore(ctx.data.db);
    ctx.scheduler = recoveryCommands(new Scheduler(recoveryStore(ctx.base, ctx.data.authority, ctx.config), {
      authority: ctx.data.authority, mode: 'local', leaseMs: 120000, heartbeatMs: 120000,
    }), 'scheduler', ctx.config);
    detail = await action(ctx);
  } catch (error) {
    failure = error;
  } finally {
    for (const close of [() => ctx.target?.close(), () => ctx.data?.close(), () => ctx.env?.close()]) {
      try { await close(); } catch (error) { failure ??= error; }
    }
  }
  const common = { name, fixtureRoot: ctx.env?.root ?? null, isolation: ctx.env?.isolation ?? 'startup failed' };
  if (failure) {
    results.push({ ...common, status: 'FAIL', error: String(failure.stack ?? failure) });
    console.error(`FAIL ${name}: ${failure.stack ?? failure}`);
  } else {
    results.push({ ...common, status: 'PASS', detail: detail ?? null });
    console.log(`PASS ${name}`);
  }
}

async function projection(ctx) {
  return ctx.base.transaction(async tx => { await tx.scope(ctx.data.owner); return securityProjection(tx, ctx.data.owner); });
}
async function prepare(ctx, action, extra = {}) {
  const before = await projection(ctx), beforeHash = digest(before);
  const prepareId = randomUUID(), commandId = randomUUID();
  const request = { ...ctx.scope, prepareId, beforeHash, action,
    commandDigest: digest({ action, test: randomUUID() }), ...extra };
  await ctx.env.client.call('prepare', request, commandId);
  return { before, beforeHash, prepareId, commandId, request };
}
async function actualLocalCommit(ctx, reservation, mutate) {
  const after = await ctx.base.transaction(async tx => {
    await tx.scope(ctx.data.owner);
    assert.equal(digest(await securityProjection(tx, ctx.data.owner)), reservation.beforeHash);
    if (mutate) await mutate(tx);
    const result = await securityProjection(tx, ctx.data.owner);
    await tx.query('INSERT INTO sched_recovery_commits(prepare_id,command_id,before_hash,after_hash,authority_id,committed_ms) VALUES(?,?,?,?,?,@now)',
      reservation.prepareId, reservation.commandId, reservation.beforeHash, digest(result), ctx.data.authority);
    return result;
  });
  const row = ctx.data.db.prepare('SELECT * FROM sched_recovery_commits WHERE prepare_id=?').get(reservation.prepareId);
  assert.ok(row);
  assert.equal(row.command_id, reservation.commandId);
  assert.equal(row.before_hash, reservation.beforeHash);
  assert.equal(row.after_hash, digest(after));
  return after;
}
function finalBody(ctx, reservation, after) {
  return { ...ctx.scope, prepareId: reservation.prepareId, snapshot: after,
    commit: { prepareId: reservation.prepareId, beforeHash: reservation.beforeHash, afterHash: digest(after) } };
}
async function witnessAuthority(ctx) {
  return (await ctx.env.client.call('inspect', { authority: ctx.scope.authority, owner: ctx.scope.owner })).authority;
}
async function startTarget(ctx) {
  const targetAudience = `synthetic-target-${randomUUID()}`;
  ctx.target = await startEffectTarget({
    database: join(ctx.env.root, 'security-effect-target.sqlite'), privateKeyPath: ctx.env.keys.target.privateKeyPath,
    tlsKeyPath: ctx.env.paths.witnessTlsKey, tlsCertPath: ctx.env.paths.witnessTlsCert,
    port: 0, bind: '127.0.0.1', audience: targetAudience,
    identities: ctx.env.configs.witness.identities.filter(item => ['coordinator', 'control'].includes(item.id)),
    witness: ctx.env.configs.targetClient,
  });
  ctx.endpoint = `https://127.0.0.1:${ctx.target.address.port}`;
  ctx.targetClient = new WitnessClient({ ...ctx.env.configs.coordinatorClient,
    endpoint: `${ctx.endpoint}/`, audience: targetAudience, serverPublicKey: ctx.env.keys.target.publicKey });
}
async function prepareRealEffect(ctx) {
  await startTarget(ctx);
  const taskId = randomUUID(), workerId = randomUUID(), decisionId = randomUUID(), witnessId = randomUUID();
  const input = `synthetic security payload ${randomUUID()}`, businessRoot = `security-${randomUUID()}`;
  await ctx.scheduler.enqueue(ctx.data.owner, taskId, 'verify', input);
  await ctx.env.admin.call('decision.authorize', { ...ctx.scope, decisionId, businessRoot,
    payloadHash: sha(input), target: ctx.endpoint, budget: 1 });
  const registered = await ctx.env.client.call('intent.register', { ...ctx.scope, decisionId });
  assert.ok(registered.intentId && registered.approvalHash);
  await ctx.scheduler.setPolicy(ctx.data.owner, taskId, { budget: 1, provider: ctx.endpoint,
    businessRoot, witnessId, approvalHash: registered.approvalHash, approvalUntil: Date.now() + 120000 });
  const secret = await ctx.scheduler.authorize(workerId, ctx.data.owner, ['verify', 'external']);
  const session = await ctx.scheduler.register(workerId, secret);
  const ticket = await ctx.scheduler.claim(session);
  assert.ok(ticket && ticket.taskId === taskId && ticket.workerId === workerId);
  assert.match(ticket.token, /^[a-f0-9]{64}$/);
  const effect = await ctx.scheduler.beginEffect(session, ticket, ctx.endpoint, witnessId);
  assert.ok(effect.key);
  const authority = await witnessAuthority(ctx);
  const task = authority.snapshot.tasks.find(row => row.id === taskId);
  const execution = authority.snapshot.executions.find(row => row.id === ticket.executionId);
  const worker = authority.snapshot.workers.find(row => row.id === workerId);
  const projectedEffect = authority.snapshot.effects.find(row => row.effect_key === effect.key);
  const policy = authority.snapshot.policies.find(row => row.task_id === taskId);
  assert.equal(task?.status, 'RUNNING');
  assert.equal(execution?.status, 'ACTIVE');
  assert.ok(execution.lease_until > Date.now());
  assert.equal(worker?.enabled, 1);
  assert.equal(projectedEffect?.state, 'DISPATCHING');
  assert.equal(policy?.budget, 0);
  assert.equal(policy?.approval_hash, registered.approvalHash);
  const body = { ...ctx.scope, taskId, executionId: ticket.executionId, epoch: ticket.epoch,
    token: ticket.token, intentId: registered.intentId, effectKey: effect.key, payloadHash: sha(input), target: ctx.endpoint };
  await assert.rejects(() => ctx.env.client.call('operation.prepare', { ...body, token: sha(ticket.token) }),
    { code: 'EXECUTION_FENCED' });
  const prepared = await ctx.env.client.call('operation.prepare', body);
  assert.equal(prepared.state, 'DISPATCHING');
  assert.ok(prepared.operationId);
  const batchText = ctx.env.witness.db.prepare('SELECT payload FROM batches ORDER BY seq').all().map(row => row.payload).join('\n');
  assert.ok(batchText.includes(sha(ticket.token)), 'execution token hash must be recorded');
  assert.ok(!batchText.includes(ticket.token), 'plaintext execution token must not be persisted in W batches');
  for (const path of [ctx.env.paths.witnessDb, `${ctx.env.paths.witnessDb}-wal`]) {
    let bytes;
    try { bytes = await readFile(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (bytes) assert.ok(!bytes.includes(Buffer.from(ticket.token)), 'plaintext execution token must not appear in W database or WAL');
  }
  return { workerId, ticket, body, prepared };
}

try {
  sourceStart = await hashSources();

  await runCase('W rejects scheduler.complete prepare without execution proof', async ctx => {
    const before = await projection(ctx);
    await assert.rejects(() => ctx.env.client.call('prepare', { ...ctx.scope, prepareId: randomUUID(),
      beforeHash: digest(before), action: 'scheduler.complete', commandDigest: digest({ action: 'complete' }) }),
    { code: 'EXECUTION_PROOF_REQUIRED' });
    assert.equal((await witnessAuthority(ctx)).pending, null);
  });

  await runCase('read command cannot finalize a mutated worker and remains pending', async ctx => {
    const workerId = randomUUID();
    await ctx.scheduler.authorize(workerId, ctx.data.owner, ['verify']);
    const reservation = await prepare(ctx, 'scheduler.inspect', { target: randomUUID() });
    const after = await actualLocalCommit(ctx, reservation, async tx => {
      const changed = await tx.query('UPDATE sched_workers SET enabled=0 WHERE id=? AND owner_id=? RETURNING id', workerId, ctx.data.owner);
      assert.equal(changed.length, 1);
    });
    assert.equal(after.workers.find(row => row.id === workerId).enabled, 0);
    await assert.rejects(() => ctx.env.client.call('finalize', finalBody(ctx, reservation, after), reservation.commandId),
      { code: 'READ_COMMAND_MUTATION' });
    const current = await witnessAuthority(ctx);
    assert.equal(current.pending?.id, reservation.prepareId);
    assert.equal(current.snapshot.workers.find(row => row.id === workerId).enabled, 1);
    await assert.rejects(() => ctx.env.client.call('abort-known-rollback', { ...ctx.scope,
      prepareId: reservation.prepareId, beforeHash: reservation.beforeHash }),
    { code: 'INDEPENDENT_GLOBAL_ROLLBACK_PROOF_REQUIRED' });
    assert.equal((await witnessAuthority(ctx)).pending?.id, reservation.prepareId);
    return { localCommitRecorded: true, witnessPendingRetained: true };
  });

  await runCase('committed and finalized prepare receipt cannot be replayed as current', async ctx => {
    const reservation = await prepare(ctx, 'scheduler.inspect', { target: randomUUID() });
    const after = await actualLocalCommit(ctx, reservation);
    assert.deepEqual(after, reservation.before);
    await ctx.env.client.call('finalize', finalBody(ctx, reservation, after), reservation.commandId);
    assert.equal((await witnessAuthority(ctx)).pending, null);
    await assert.rejects(() => ctx.env.client.call('prepare', reservation.request, reservation.commandId),
      { code: 'STALE_PREPARE_RECEIPT' });
    assert.equal((await witnessAuthority(ctx)).pending, null);
    return { localCommitRecorded: true };
  });

  await runCase('cancel deny survives later revoke before any business FINAL', async ctx => {
    const taskId = randomUUID();
    await ctx.scheduler.enqueue(ctx.data.owner, taskId, 'verify', 'synthetic cancel');
    const cancelled = await ctx.env.client.call('deny', { ...ctx.scope, taskId, kind: 'cancel' });
    assert.equal(cancelled.cancelled, true);
    const revoked = await ctx.env.client.call('deny', { ...ctx.scope, taskId, kind: 'revoke' });
    assert.equal(revoked.cancelled, true);
    assert.ok(revoked.revision > cancelled.revision);
    const current = await witnessAuthority(ctx);
    assert.equal(current.denies[taskId].cancelled, true);
    assert.equal(current.snapshot.tasks.find(row => row.id === taskId).status, 'QUEUED');
    const history = await ctx.env.clients.anchor.call('anchor.history', { realm: ctx.env.realmId });
    assert.deepEqual(history.slice(-2).map(batch => batch.payload.action), ['deny', 'deny']);
    return { businessFinalAfterDeny: false, cancelled: true };
  });

  await runCase('real worker revoke fences old valid ticket at synthetic target', async ctx => {
    const effect = await prepareRealEffect(ctx);
    await ctx.scheduler.revoke(effect.workerId);
    const authority = await witnessAuthority(ctx);
    assert.equal(authority.snapshot.tasks.find(row => row.id === effect.ticket.taskId).status, 'RUNNING');
    const execution = authority.snapshot.executions.find(row => row.id === effect.ticket.executionId);
    assert.equal(execution.status, 'ACTIVE');
    assert.ok(execution.lease_until > Date.now());
    assert.equal(authority.snapshot.workers.find(row => row.id === effect.workerId).enabled, 0);
    const before = ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n;
    await assert.rejects(() => ctx.targetClient.call('effect.accept', effect.body), { code: 'WORKER_REVOKED' });
    assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n, before);
    assert.equal(before, 0);
    const latest = ctx.target.db.prepare('SELECT outcome FROM arrivals ORDER BY id DESC LIMIT 1').get();
    assert.equal(latest.outcome, 'WORKER_REVOKED');
    const operations = (await ctx.env.admin.call('inspect', {})).operations;
    assert.equal(Object.keys(operations).length, 1);
    assert.equal(operations[effect.prepared.operationId].state, 'DISPATCHING');
    assert.equal(operations[effect.prepared.operationId].receipt, null);
    return { runningTask: true, activeLease: true, oldTicketRejected: 'WORKER_REVOKED', targetEffects: 0 };
  });

  await runCase('authenticated preaccept BUSY waits under one command and one target request',async ctx=>{
    const effect=await prepareRealEffect(ctx);
    const reservation=await prepare(ctx,'scheduler.inspect');
    const after=await actualLocalCommit(ctx,reservation);
    const finalize=new Promise((resolve,reject)=>setTimeout(()=>{
      ctx.env.client.call('finalize',finalBody(ctx,reservation,after)).then(resolve,reject);
    },150));
    const result=await ctx.targetClient.call('effect.accept',effect.body);
    await finalize;
    assert.equal(result.state,'CONFIRMED_SUCCESS');
    assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n,1);
    assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM arrivals').get().n,1);
    const denies=ctx.env.witness.db.prepare("SELECT count(*) n FROM security_audit WHERE action='operation.accept' AND reason='AUTHORITY_BUSY'").get().n;
    assert.ok(denies>=1);return {authenticatedBusyDenials:denies,targetRequests:1,effects:1};
  });

  await runCase('lost service is not retried as a preaccept BUSY denial',async ctx=>{
    const effect=await prepareRealEffect(ctx);await ctx.env.stopWitness();
    let attempts=0;const observed={call:(...args)=>{attempts++;return ctx.env.clients.target.call(...args);}};
    await assert.rejects(()=>beforeAcceptance(observed,'operation.accept',effect.body),{code:'WITNESS_UNAVAILABLE'});
    assert.equal(attempts,1);assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n,0);
    return {actualClientConnectionAttempts:attempts,effects:0};
  });

  await runCase('same authority different owner cannot look up known operation receipt', async ctx => {
    const effect = await prepareRealEffect(ctx);
    const original = await ctx.targetClient.call('effect.accept', effect.body);
    assert.equal(original.state, 'CONFIRMED_SUCCESS');
    assert.ok(original.operationId && original.receipt);
    assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n, 1);
    const owned = await ctx.env.client.call('operation.lookup', { ...ctx.scope, operationId: original.operationId });
    assert.equal(owned.receipt, original.receipt);
    const otherScope = { authority: ctx.scope.authority, owner: ctx.otherOwner, device: 'recovered-device', recoveryEpoch: 1 };
    await ctx.env.admin.call('bootstrap', { ...otherScope, mode: 'cloud', snapshot: ctx.data.snapshot });
    await assert.rejects(() => ctx.env.clients.recovered.call('operation.lookup', { ...otherScope, operationId: original.operationId }),
      { code: 'OPERATION_UNKNOWN' });
    assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n, 1);
    return { scope: 'W cloud namespace metadata isolation; no PostgreSQL runtime', ownerCanLookup: true, otherOwnerRejected: true };
  });
} catch (error) {
  results.push({ name: 'runner setup failure', status: 'FAIL', error: String(error.stack ?? error) });
  console.error(error.stack ?? error);
} finally {
  const sourceEnd = await hashSources();
  const changedDuringRun = sourcePaths.filter(path => sourceStart?.[path] !== sourceEnd[path]);
  if (changedDuringRun.length) results.push({ name: 'source version remained unchanged during run', status: 'FAIL', error: changedDuringRun.join(', ') });
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 security scenarios, real HTTPS and independent SQLite fixtures',
    recordedAt: new Date().toISOString(), node: process.version, sourceStart, sourceEnd, changedDuringRun,
    passed: results.filter(row => row.status === 'PASS').length,
    failed: results.filter(row => row.status === 'FAIL').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(row => row.status === 'FAIL')) process.exitCode = 1;
