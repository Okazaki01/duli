import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createR2Environment } from './fixtures/p1315-r2-environment.mjs';
import { newSchedulerDatabase } from './fixtures/p1315-r2-scheduler.mjs';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore } from '../packages/scheduler/src/stores.ts';
import { recoveryStore, recoveryCommands, securityProjection } from '../packages/scheduler/src/recovery-store.ts';
import { digest, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startEffectTarget } from '../services/recovery-witness/effect-target.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const evidenceDir = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'evidence');
const evidencePath = join(evidenceDir, `ledger-${randomUUID()}.json`);
const sourcePaths = [
  'tests/p1315-r2-ledger.mjs', 'tests/fixtures/p1315-r2-environment.mjs', 'tests/fixtures/p1315-r2-scheduler.mjs',
  'packages/recovery-witness/protocol.mjs', 'services/recovery-witness/server.mjs',
  'services/recovery-witness/model.mjs', 'services/recovery-witness/schema.sql', 'services/recovery-witness/effect-target.mjs',
  'packages/scheduler/src/engine.ts', 'packages/scheduler/src/stores.ts', 'packages/scheduler/src/recovery-store.ts',
  'packages/scheduler/src/sqlite-schema.ts', 'packages/scheduler/src/control-schema.ts',
  'packages/scheduler/src/consistency-schema.ts', 'packages/scheduler/src/checkpoint-schema.ts',
  'packages/scheduler/src/security-schema.ts', 'packages/scheduler/src/event-schema.ts',
  'apps/zhiheng/server/modules/assets/local.ts',
];
const sha = text => createHash('sha256').update(text).digest('hex');
const hashSources = async () => Object.fromEntries(await Promise.all(sourcePaths.map(async path => [
  path, createHash('sha256').update(await readFile(join(workspace, path))).digest('hex'),
])));
const results = [];
let sourceStart;

async function runCase(name, action, { otherOwner = false } = {}) {
  const ctx = { targets: [] };
  let failure, detail;
  try {
    ctx.env = await createR2Environment();
    ctx.data = await newSchedulerDatabase(join(ctx.env.root, 'ledger-scheduler-data'));
    ctx.otherOwner = randomUUID();
    await ctx.env.stopWitness();
    for (const principal of ctx.env.configs.witness.identities.filter(item => item.roles.includes('coordinator'))) {
      principal.authority = ctx.data.authority;
      principal.owner = otherOwner && principal.id === 'coordinatorRecovered' ? ctx.otherOwner : ctx.data.owner;
    }
    await ctx.env.startWitness();
    ctx.scope = { authority: ctx.data.authority, owner: ctx.data.owner, device: 'device-test', recoveryEpoch: 1 };
    ctx.recoveredScope = { ...ctx.scope, device: 'recovered-device', recoveryEpoch: 2 };
    ctx.config = { ...ctx.env.configs.coordinatorClient, ...ctx.scope, mode: 'local' };
    await ctx.env.admin.call('bootstrap', { ...ctx.scope, mode: 'local', snapshot: ctx.data.snapshot });
    ctx.base = sqliteStore(ctx.data.db);
    ctx.scheduler = recoveryCommands(new Scheduler(recoveryStore(ctx.base, ctx.data.authority, ctx.config), {
      authority: ctx.data.authority, mode: 'local', leaseMs: 120000, heartbeatMs: 120000,
    }), 'scheduler', ctx.config);
    detail = await action(ctx);
  } catch (error) { failure = error; }
  finally {
    for (const target of ctx.targets) {
      try { await target.server.close(); } catch (error) { failure ??= error; }
    }
    for (const close of [() => ctx.data?.close(), () => ctx.env?.close()]) {
      try { await close(); } catch (error) { failure ??= error; }
    }
  }
  const entry = { name, fixtureRoot: ctx.env?.root ?? null, isolation: ctx.env?.isolation ?? 'startup failed' };
  if (failure) {
    results.push({ ...entry, status: 'FAIL', error: String(failure.stack ?? failure) });
    console.error(`FAIL ${name}: ${failure.stack ?? failure}`);
  } else {
    results.push({ ...entry, status: 'PASS', detail: detail ?? null });
    console.log(`PASS ${name}`);
  }
}
const project = ctx => ctx.base.transaction(async tx => { await tx.scope(ctx.data.owner); return securityProjection(tx, ctx.data.owner); });
const witnessAuthority = async ctx => (await ctx.env.client.call('inspect', { authority: ctx.scope.authority, owner: ctx.scope.owner })).authority;
const decisionBody = (ctx, decisionId, root, payloadHash, target) => ({ ...ctx.scope,
  decisionId, businessRoot: root, payloadHash, target, budget: 1 });

async function recoveryScenario(ctx) {
  const oldWitness = join(ctx.env.root, 'ledger-old-witness.sqlite');
  await backup(ctx.env.witness.db, oldWitness);
  const decisionId = randomUUID(), commandId = randomUUID();
  const body = decisionBody(ctx, decisionId, `recover-root-${randomUUID()}`, sha('recover-body'), 'https://127.0.0.1:19001');
  await ctx.env.admin.call('decision.authorize', body);
  const intentRequest = { ...ctx.scope, decisionId };
  const registered = await ctx.env.client.call('intent.register', intentRequest, commandId);
  const expected = await ctx.env.clients.anchor.call('anchor.history', { realm: ctx.env.realmId });
  assert.ok(expected.length > 1);
  const original = ctx.env.configs.witness.database;
  await ctx.env.stopWitness();
  ctx.env.configs.witness.database = oldWitness;
  assert.notEqual(ctx.env.configs.witness.database, original);
  await ctx.env.startWitness(false);
  await assert.rejects(() => ctx.env.admin.call('inspect', {}), { code: 'WITNESS_BEHIND_TRUSTED_ANCHOR' });
  await assert.rejects(() => ctx.env.client.call('recover-witness', {}), { code: 'CONTROL_IDENTITY_REQUIRED' });
  const repaired = await ctx.env.admin.call('recover-witness', {});
  assert.equal(repaired.recovered, true);
  assert.equal(repaired.serviceEpoch, 2);
  assert.equal(repaired.requiresIndependentReadmission, true);
  const restored = ctx.env.witness.db.prepare('SELECT seq,previous_hash,row_hash,command_key,request_hash,payload FROM batches ORDER BY seq').all()
    .map(row => ({ seq: Number(row.seq), previousHash: row.previous_hash, hash: row.row_hash,
      commandKey: row.command_key, requestHash: row.request_hash, payload: JSON.parse(row.payload) }));
  assert.deepEqual(restored.slice(0, expected.length), expected);
  assert.equal(restored.length, expected.length + 1);
  assert.equal(restored.at(-1).payload.action, 'service.recovered');
  assert.deepEqual(await ctx.env.clients.anchor.call('anchor.history', { realm: ctx.env.realmId }), restored);
  const state = await ctx.env.admin.call('inspect', {});
  assert.equal(state.serviceEpoch, 2);
  assert.ok(state.intents[registered.intentId]);
  assert.ok(Object.values(state.authorities).length > 0);
  assert.ok(Object.values(state.authorities).every(item => item.closed === true));
  await assert.rejects(() => ctx.env.client.call('intent.register', intentRequest), { code: 'RECOVERY_FENCED' });
  await assert.rejects(() => ctx.env.clients.recovered.call('intent.register', { ...ctx.recoveredScope, decisionId }),
    { code: 'RECOVERY_FENCED' });
  return { registered, decisionId, commandId, intentRequest, restored, oldWitness };
}
async function startTarget(ctx) {
  const audience = `ledger-target-${randomUUID()}`;
  const server = await startEffectTarget({
    database: join(ctx.env.root, `ledger-target-${randomUUID()}.sqlite`), privateKeyPath: ctx.env.keys.target.privateKeyPath,
    tlsKeyPath: ctx.env.paths.witnessTlsKey, tlsCertPath: ctx.env.paths.witnessTlsCert,
    port: 0, bind: '127.0.0.1', audience,
    identities: ctx.env.configs.witness.identities.filter(item => ['coordinator', 'control'].includes(item.id)),
    witness: ctx.env.configs.targetClient,
  });
  const endpoint = `https://127.0.0.1:${server.address.port}`;
  const client = new WitnessClient({ ...ctx.env.configs.coordinatorClient, endpoint: `${endpoint}/`,
    audience, serverPublicKey: ctx.env.keys.target.publicKey });
  const target = { server, endpoint, client };
  ctx.targets.push(target);
  return target;
}
async function actualEffect(ctx, target) {
  const taskId = randomUUID(), workerId = randomUUID(), decisionId = randomUUID(), witnessId = randomUUID();
  const input = `synthetic ledger ${randomUUID()}`, businessRoot = `ledger-root-${randomUUID()}`;
  await ctx.scheduler.enqueue(ctx.data.owner, taskId, 'verify', input);
  await ctx.env.admin.call('decision.authorize', decisionBody(ctx, decisionId, businessRoot, sha(input), target.endpoint));
  const intent = await ctx.env.client.call('intent.register', { ...ctx.scope, decisionId });
  assert.ok(intent.intentId && intent.approvalHash);
  await ctx.scheduler.setPolicy(ctx.data.owner, taskId, { budget: 1, provider: target.endpoint, businessRoot,
    witnessId, approvalHash: intent.approvalHash, approvalUntil: Date.now() + 120000 });
  const enrollment = await ctx.scheduler.authorize(workerId, ctx.data.owner, ['verify', 'external']);
  const session = await ctx.scheduler.register(workerId, enrollment);
  const ticket = await ctx.scheduler.claim(session);
  assert.ok(ticket && ticket.taskId === taskId && ticket.workerId === workerId);
  assert.match(ticket.token, /^[a-f0-9]{64}$/);
  const effect = await ctx.scheduler.beginEffect(session, ticket, target.endpoint, witnessId);
  assert.ok(effect.key);
  const state = await witnessAuthority(ctx);
  assert.equal(state.snapshot.tasks.find(item => item.id === taskId)?.status, 'RUNNING');
  assert.equal(state.snapshot.effects.find(item => item.effect_key === effect.key)?.state, 'DISPATCHING');
  assert.equal(state.snapshot.policies.find(item => item.task_id === taskId)?.budget, 0);
  const body = { ...ctx.scope, taskId, executionId: ticket.executionId, epoch: ticket.epoch,
    token: ticket.token, intentId: intent.intentId, effectKey: effect.key, payloadHash: sha(input), target: target.endpoint };
  const prepared = await ctx.env.client.call('operation.prepare', body);
  assert.equal(prepared.state, 'DISPATCHING');
  assert.ok(prepared.operationId);
  return { taskId, workerId, ticket, effectKey: effect.key, body, prepared };
}

try {
  sourceStart = await hashSources();

  await runCase('independent control bootstraps an empty real scheduler projection', async ctx => {
    const actual = await project(ctx);
    assert.deepEqual(actual, ctx.data.snapshot);
    const state = await witnessAuthority(ctx);
    assert.equal(state.owner, ctx.data.owner);
    assert.deepEqual(state.snapshot, actual);
    const fakeTask = { id: randomUUID() };
    await assert.rejects(() => ctx.env.admin.call('bootstrap', { ...ctx.scope, authority: randomUUID(),
      mode: 'local', snapshot: { ...actual, tasks: [fakeTask] } }), { code: 'NEW_EMPTY_AUTHORITY_REQUIRED' });
    await assert.rejects(() => ctx.env.client.call('bootstrap', { ...ctx.scope, authority: randomUUID(),
      mode: 'local', snapshot: actual }), { code: 'CONTROL_IDENTITY_REQUIRED' });
  });

  await runCase('independent decision yields one intent under distinct concurrent commands', async ctx => {
    const decisionId = randomUUID(), commandIds = Array.from({ length: 6 }, () => randomUUID());
    const body = decisionBody(ctx, decisionId, `unique-root-${randomUUID()}`, sha('decision-input'), 'https://127.0.0.1:19002');
    await ctx.env.admin.call('decision.authorize', body);
    assert.equal(new Set(commandIds).size, commandIds.length);
    const receipts = await Promise.all(commandIds.map(commandId => ctx.env.client.call('intent.register', { ...ctx.scope, decisionId }, commandId)));
    assert.equal(new Set(receipts.map(item => item.intentId)).size, 1);
    assert.equal(new Set(receipts.map(item => item.approvalHash)).size, 1);
    assert.ok(receipts[0].intentId && receipts[0].approvalHash);
    const state = await ctx.env.admin.call('inspect', {});
    assert.equal(Object.values(state.intents).filter(item => item.decisionId === decisionId).length, 1);
    await assert.rejects(() => ctx.env.admin.call('decision.authorize', { ...body, decisionId: randomUUID() }),
      { code: 'BUSINESS_SLOT_ALREADY_RESERVED' });
  });

  await runCase('ordinary coordinator cannot authorize independent decision', async ctx => {
    await assert.rejects(() => ctx.env.client.call('decision.authorize',
      decisionBody(ctx, randomUUID(), `forbidden-${randomUUID()}`, sha('payload'), 'https://127.0.0.1:19003')),
    { code: 'CONTROL_IDENTITY_REQUIRED' });
  });

  await runCase('older W fails closed and recovers complete H history with all authorities closed', async ctx => {
    await ctx.env.admin.call('bootstrap', { authority: randomUUID(), owner: randomUUID(), device: 'other-device',
      recoveryEpoch: 1, mode: 'cloud', snapshot: ctx.data.snapshot });
    const recovery = await recoveryScenario(ctx);
    const state = await ctx.env.admin.call('inspect', {});
    assert.equal(Object.values(state.authorities).length, 2);
    assert.ok(Object.values(state.authorities).every(item => item.closed === true));
    return { restoredBatches: recovery.restored.length, oldWitness: recovery.oldWitness, serviceEpoch: state.serviceEpoch };
  });

  await runCase('control readmission permits only independent recovered key and fences old key', async ctx => {
    const recovery = await recoveryScenario(ctx);
    const result = await ctx.env.admin.call('authority.recover', { authority: ctx.scope.authority,
      owner: ctx.scope.owner, expectedEpoch: 1, device: ctx.recoveredScope.device });
    assert.equal(result.recoveryEpoch, 2);
    assert.notEqual(ctx.env.keys.coordinator.publicKey, ctx.env.keys.coordinatorRecovered.publicKey);
    for (const scope of [ctx.scope, { ...ctx.scope, recoveryEpoch: 2 },
      { ...ctx.recoveredScope, recoveryEpoch: 1 }, ctx.recoveredScope]) {
      await assert.rejects(() => ctx.env.client.call('intent.register', { ...scope, decisionId: recovery.decisionId }),
        { code: 'RECOVERY_FENCED' });
    }
    await assert.rejects(() => ctx.env.client.call('intent.register', recovery.intentRequest, recovery.commandId),
      { code: 'RECOVERY_FENCED' });
    const accepted = await ctx.env.clients.recovered.call('intent.register', { ...ctx.recoveredScope, decisionId: recovery.decisionId });
    assert.equal(accepted.intentId, recovery.registered.intentId);
    assert.equal(accepted.approvalHash, recovery.registered.approvalHash);
  });

  await runCase('UNKNOWN and missing effect cannot create an operation; real clean task succeeds', async ctx => {
    const unknownTarget = await startTarget(ctx);
    const uncertain = await actualEffect(ctx, unknownTarget);
    const before = await ctx.env.admin.call('inspect', {});
    assert.equal(before.operations[uncertain.prepared.operationId].state, 'DISPATCHING');
    assert.equal(unknownTarget.server.db.prepare('SELECT count(*) n FROM effects').get().n, 0);
    await ctx.scheduler.settleEffect(ctx.data.owner, uncertain.effectKey, 'UNKNOWN', 'no-verifiable-receipt');
    const updated = await witnessAuthority(ctx);
    assert.equal(updated.snapshot.effects.find(item => item.effect_key === uncertain.effectKey)?.state, 'UNKNOWN');
    const missing = { ...uncertain.body, effectKey: `missing-${randomUUID()}` };
    await assert.rejects(() => ctx.env.client.call('operation.prepare', missing), { code: 'EFFECT_PREPARATION_REQUIRED' });
    await assert.rejects(() => ctx.env.client.call('operation.lookup', { ...ctx.scope, operationId: `missing-${randomUUID()}` }),
      { code: 'OPERATION_UNKNOWN' });
    await assert.rejects(() => unknownTarget.client.call('effect.accept', uncertain.body), { code: 'EFFECT_PREPARATION_REQUIRED' });
    assert.equal(unknownTarget.server.db.prepare('SELECT count(*) n FROM effects').get().n, 0);
    const after = await ctx.env.admin.call('inspect', {});
    assert.equal(Object.keys(after.operations).length, Object.keys(before.operations).length);
    assert.equal(after.operations[uncertain.prepared.operationId].state, 'UNKNOWN');
    assert.equal(after.operations[uncertain.prepared.operationId].receipt, null);
    // An independent real task and different synthetic target provide a live positive control.
    const cleanTarget = await startTarget(ctx);
    const clean = await actualEffect(ctx, cleanTarget);
    const accepted = await cleanTarget.client.call('effect.accept', clean.body);
    assert.equal(accepted.state, 'CONFIRMED_SUCCESS');
    assert.equal(accepted.operationId, clean.prepared.operationId);
    assert.ok(accepted.receipt);
    assert.equal(cleanTarget.server.db.prepare('SELECT count(*) n FROM effects').get().n, 1);
    assert.equal(unknownTarget.server.db.prepare('SELECT count(*) n FROM effects').get().n, 0);
    return { unknownEffects: 0, cleanControlEffects: 1, actualUnknownSettlement: true };
  });

  await runCase('real CANCELLED task cannot be rolled back by malicious FINAL projection', async ctx => {
    const taskId = randomUUID();
    await ctx.scheduler.enqueue(ctx.data.owner, taskId, 'verify', 'synthetic terminal task');
    const beforeControl = await ctx.scheduler.inspect(ctx.data.owner, taskId);
    await ctx.scheduler.control(ctx.data.owner, taskId, 'cancel', randomUUID(), beforeControl.revision);
    const before = await project(ctx);
    assert.equal(before.tasks.find(item => item.id === taskId)?.status, 'CANCELLED');
    assert.equal((await witnessAuthority(ctx)).snapshot.tasks.find(item => item.id === taskId)?.status, 'CANCELLED');
    const beforeHash = digest(before), prepareId = randomUUID(), commandId = randomUUID();
    await ctx.env.client.call('prepare', { ...ctx.scope, prepareId, beforeHash, action: 'scheduler.resume',
      target: taskId, commandDigest: digest({ negative: 'terminal-regression' }) }, commandId);
    const after = await ctx.base.transaction(async tx => {
      await tx.scope(ctx.data.owner);
      assert.equal(digest(await securityProjection(tx, ctx.data.owner)), beforeHash);
      const updated = await tx.query("UPDATE sched_tasks SET status='RUNNING',revision=revision+1 WHERE id=? AND owner_id=? RETURNING id", taskId, ctx.data.owner);
      assert.equal(updated.length, 1);
      const snapshot = await securityProjection(tx, ctx.data.owner);
      await tx.query('INSERT INTO sched_recovery_commits(prepare_id,command_id,before_hash,after_hash,authority_id,committed_ms) VALUES(?,?,?,?,?,@now)',
        prepareId, commandId, beforeHash, digest(snapshot), ctx.data.authority);
      return snapshot;
    });
    assert.ok(ctx.data.db.prepare('SELECT prepare_id FROM sched_recovery_commits WHERE prepare_id=?').get(prepareId));
    await assert.rejects(() => ctx.env.client.call('finalize', { ...ctx.scope, prepareId, snapshot: after,
      commit: { prepareId, beforeHash, afterHash: digest(after) } }, commandId), { code: 'TERMINAL_REGRESSION' });
    const state = await witnessAuthority(ctx);
    assert.equal(state.snapshot.tasks.find(item => item.id === taskId).status, 'CANCELLED');
    assert.equal(state.pending?.id, prepareId);
    return { realCancelledTask: true, actualLocalCommitRecorded: true, witnessRemainsTerminal: true };
  });

  await runCase('same-authority cross-owner and different-authority inspect are rejected', async ctx => {
    await ctx.env.admin.call('bootstrap', { authority: ctx.scope.authority, owner: ctx.otherOwner,
      device: 'recovered-device', recoveryEpoch: 1, mode: 'cloud', snapshot: ctx.data.snapshot });
    const own = await ctx.env.client.call('inspect', { authority: ctx.scope.authority, owner: ctx.scope.owner });
    assert.equal(own.authority.owner, ctx.scope.owner);
    for (const body of [{ authority: randomUUID(), owner: ctx.scope.owner },
      { authority: ctx.scope.authority, owner: ctx.otherOwner }]) {
      await assert.rejects(() => ctx.env.client.call('inspect', body), { code: 'AUTHORITY_NOT_ADMITTED' });
    }
    const other = await ctx.env.clients.recovered.call('inspect', { authority: ctx.scope.authority, owner: ctx.otherOwner });
    assert.equal(other.authority.owner, ctx.otherOwner);
    return { scope: 'separate W namespace metadata; no PostgreSQL runtime' };
  }, { otherOwner: true });
} catch (error) {
  results.push({ name: 'runner setup failure', status: 'FAIL', error: String(error.stack ?? error) });
  console.error(error.stack ?? error);
} finally {
  const sourceEnd = await hashSources();
  const changedDuringRun = sourcePaths.filter(path => sourceStart?.[path] !== sourceEnd[path]);
  if (changedDuringRun.length) results.push({ name: 'source version remained unchanged during run', status: 'FAIL', error: changedDuringRun.join(', ') });
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 ledger faults with actual scheduler, HTTPS and SQLite', recordedAt: new Date().toISOString(),
    node: process.version, sourceStart, sourceEnd, changedDuringRun,
    passed: results.filter(row => row.status === 'PASS').length,
    failed: results.filter(row => row.status === 'FAIL').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(row => row.status === 'FAIL')) process.exitCode = 1;
