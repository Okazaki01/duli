import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newSchedulerDatabase } from './fixtures/p1315-r2-scheduler.mjs';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore } from '../packages/scheduler/src/stores.ts';
import { createCandidate } from '../packages/scheduler/src/consistency.ts';
import { recoveryStore, recoveryCommands, securityProjection } from '../packages/scheduler/src/recovery-store.ts';
import { digest, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startWitnessService } from '../services/recovery-witness/server.mjs';
import { startEffectTarget } from '../services/recovery-witness/effect-target.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runId = randomUUID();
const root = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'env-r1', 'tmp', 'evidence', runId);
const evidencePath = join(root, 'cancel-barrier-results.json');
const sourcePaths = [
  'tests/p1315-r2-cancel-barrier.mjs', 'tests/fixtures/p1315-r2-scheduler.mjs',
  'packages/recovery-witness/protocol.mjs', 'packages/recovery-witness/before-acceptance.mjs',
  'services/recovery-witness/server.mjs', 'services/recovery-witness/effect-target.mjs',
  'services/recovery-witness/ledger.mjs', 'services/recovery-witness/model.mjs', 'services/recovery-witness/schema.sql',
  'packages/scheduler/src/engine.ts', 'packages/scheduler/src/consistency.ts', 'packages/scheduler/src/stores.ts',
  'packages/scheduler/src/recovery-store.ts', 'packages/scheduler/src/sqlite-schema.ts', 'packages/scheduler/src/control-schema.ts',
  'packages/scheduler/src/consistency-schema.ts', 'packages/scheduler/src/checkpoint-schema.ts',
  'packages/scheduler/src/security-schema.ts', 'packages/scheduler/src/event-schema.ts',
  'apps/zhiheng/server/modules/assets/local.ts',
];
const sha = value => createHash('sha256').update(value).digest('hex');
const hashSources = async () => Object.fromEntries(await Promise.all(sourcePaths.map(async path => [path, sha(await readFile(join(workspace, path)))])));
const results = [];
let sourceStart;
const certProgram = String.raw`
from pathlib import Path
from datetime import datetime,timezone,timedelta
import ipaddress,sys
from cryptography import x509
from cryptography.x509.oid import NameOID,ExtendedKeyUsageOID
from cryptography.hazmat.primitives import hashes,serialization
from cryptography.hazmat.primitives.asymmetric import ec
root=Path(sys.argv[1]);now=datetime.now(timezone.utc)
ca_key=ec.generate_private_key(ec.SECP256R1());name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY cancellation CA')])
ca=(x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(ca_key.public_key())
 .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
 .add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True)
 .add_extension(x509.KeyUsage(digital_signature=True,content_commitment=False,key_encipherment=False,data_encipherment=False,
  key_agreement=False,key_cert_sign=True,crl_sign=True,encipher_only=False,decipher_only=False),critical=True).sign(ca_key,hashes.SHA256()))
(root/'test-ca.pem').write_bytes(ca.public_bytes(serialization.Encoding.PEM))
for label in ('anchor','witness','target'):
 key=ec.generate_private_key(ec.SECP256R1());subject=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY '+label)])
 cert=(x509.CertificateBuilder().subject_name(subject).issuer_name(name).public_key(key.public_key())
  .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
  .add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True)
  .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]),critical=False)
  .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),critical=False).sign(ca_key,hashes.SHA256()))
 (root/(label+'-tls-cert.pem')).write_bytes(cert.public_bytes(serialization.Encoding.PEM))
 (root/(label+'-tls-key.pem')).write_bytes(key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
`;
async function setup(ctx, name) {
  ctx.dir = join(root, name); await mkdir(ctx.dir, { recursive: true });
  execFileSync('python', ['-c', certProgram, ctx.dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  ctx.keys = {}; ctx.services = {};
  for (const key of ['anchor', 'witness', 'target', 'anchorWriter', 'control', 'coordinator']) {
    const pair = generateKeyPairSync('ed25519'), path = join(ctx.dir, `${key}-signing-key.pem`);
    await writeFile(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    ctx.keys[key] = { privateKeyPath: path, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  }
  ctx.data = await newSchedulerDatabase(join(ctx.dir, 'scheduler'));
  ctx.realm = `TEST-CANCEL-BARRIER-${randomUUID()}`;
  ctx.scope = { authority: ctx.data.authority, owner: ctx.data.owner, device: 'device-test', recoveryEpoch: 1 };
  const cfg = kind => ({ kind: kind === 'witness' ? 'witness' : 'anchor', realmId: ctx.realm,
    audience: `${kind}-${randomUUID()}`, database: join(ctx.dir, `${kind}.sqlite`), recoveryArchiveDirectory: ctx.dir,
    privateKeyPath: ctx.keys[kind].privateKeyPath, tlsKeyPath: join(ctx.dir, `${kind}-tls-key.pem`),
    tlsCertPath: join(ctx.dir, `${kind}-tls-cert.pem`), newRealmInitialization: true, port: 0, bind: '127.0.0.1' });
  const peer = (id, key, roles, extra = {}) => ({ id, publicKey: ctx.keys[key].publicKey, roles, ...extra });
  ctx.anchorConfig = { ...cfg('anchor'), identities: [peer('anchor-writer', 'anchorWriter', ['anchor-writer'])] };
  ctx.services.anchor = await startWitnessService(ctx.anchorConfig, true); ctx.anchorConfig.port = ctx.services.anchor.address.port;
  const clientConfig = (kind, principal, key) => ({ endpoint: `https://127.0.0.1:${ctx[`${kind}Config`].port}/`,
    audience: ctx[`${kind}Config`].audience, principal, privateKeyPath: ctx.keys[key].privateKeyPath,
    serverPublicKey: ctx.keys[kind].publicKey, caPath: join(ctx.dir, 'test-ca.pem'), timeoutMs: 5000 });
  ctx.clientConfig = clientConfig;
  const coordinator = peer('coordinator', 'coordinator', ['coordinator'], {
    authority: ctx.scope.authority, owner: ctx.scope.owner, device: ctx.scope.device });
  ctx.witnessConfig = { ...cfg('witness'), anchor: clientConfig('anchor', 'anchor-writer', 'anchorWriter'),
    identities: [peer('control', 'control', ['control']), coordinator, peer('target', 'target', ['target'])] };
  ctx.services.witness = await startWitnessService(ctx.witnessConfig, true); ctx.witnessConfig.port = ctx.services.witness.address.port;
  ctx.admin = new WitnessClient(clientConfig('witness', 'control', 'control'));
  ctx.coord = new WitnessClient(clientConfig('witness', 'coordinator', 'coordinator'));
  await ctx.admin.call('bootstrap', { ...ctx.scope, mode: 'local', snapshot: ctx.data.snapshot });
  ctx.base = sqliteStore(ctx.data.db);
  const config = { ...clientConfig('witness', 'coordinator', 'coordinator'), ...ctx.scope, mode: 'local' };
  ctx.scheduler = recoveryCommands(new Scheduler(recoveryStore(ctx.base, ctx.data.authority, config),
    { authority: ctx.data.authority, mode: 'local', leaseMs: 120000, heartbeatMs: 120000 }), 'scheduler', config);
}
async function attempt(action) {
  try { return { status: 'OK', value: await action() }; }
  catch (error) { return { status: 'ERROR', code: error?.code ?? error?.message ?? String(error) }; }
}
function safeOutcome(outcome) {
  if (outcome.status === 'ERROR') return outcome;
  return { status: 'OK', returnedNull: outcome.value == null,
    taskId: outcome.value && typeof outcome.value === 'object' ? outcome.value.taskId ?? null : null };
}
function securityDenial(outcome, extraCode = null) {
  return outcome.status === 'ERROR' && (/CANCEL|DENIED|FENCED|REVOKED|NOT_AUTHORIZED/i.test(String(outcome.code)) || (extraCode !== null && outcome.code === extraCode));
}
const project = ctx => ctx.base.transaction(async tx => { await tx.scope(ctx.data.owner); return securityProjection(tx, ctx.data.owner); });
async function authority(ctx) {
  const state = await ctx.admin.call('inspect', {});
  return Object.values(state.authorities).find(item => item.authority === ctx.scope.authority && item.owner === ctx.scope.owner);
}
async function runningTask(ctx, beforeClaim, capabilities = ['verify']) {
  const taskId = randomUUID(), workerId = randomUUID();
  const input = `synthetic cancellation ${randomUUID()}`;
  await ctx.scheduler.enqueue(ctx.data.owner, taskId, 'verify', input);
  if (beforeClaim) await beforeClaim({ taskId, input });
  const enrollment = await ctx.scheduler.authorize(workerId, ctx.data.owner, capabilities);
  const session = await ctx.scheduler.register(workerId, enrollment);
  const ticket = await ctx.scheduler.claim(session, randomUUID(), undefined, taskId);
  assert.ok(ticket && ticket.taskId === taskId);
  await ctx.scheduler.validate(session, ticket);
  return { taskId, workerId, session, ticket, input };
}
async function barrier(ctx, taskId) {
  const result = await ctx.admin.call('deny', { ...ctx.scope, taskId, kind: 'cancel' });
  assert.equal(result.cancelled, true);
  return result;
}
async function lateComplete(ctx, detail, enabled) {
  const run = await runningTask(ctx), before = await project(ctx);
  const prepareId = randomUUID(), commandId = randomUUID(), beforeHash = digest(before);
  const original = before.tasks.find(item => item.id === run.taskId);
  assert.equal(original.status, 'RUNNING');
  assert.equal(original.enabled, 1);
  const request = { ...ctx.scope, prepareId, beforeHash, action: 'scheduler.complete', commandDigest: digest({ test: randomUUID() }),
    proof: { taskId: run.taskId, executionId: run.ticket.executionId, epoch: run.ticket.epoch, token: run.ticket.token },
    workerProof: { sessionHash: sha(run.session) } };
  const prepared = await ctx.coord.call('prepare', request, commandId);
  assert.equal(prepared.prepareId, prepareId);
  detail.prepareAccepted = true;
  detail.cancelDeny = await barrier(ctx, run.taskId);
  const afterDeny = await authority(ctx);
  assert.equal(afterDeny.pending?.id, prepareId);
  assert.equal(afterDeny.denies[run.taskId]?.cancelled, true);
  const resultHash = sha('TEST ONLY malicious late completion');
  const after = await ctx.base.transaction(async tx => {
    await tx.scope(ctx.data.owner);
    assert.equal(digest(await securityProjection(tx, ctx.data.owner)), beforeHash);
    const changedTask = await tx.query("UPDATE sched_tasks SET status='SUCCEEDED',result_hash=?,enabled=?,revision=revision+1 WHERE id=? AND owner_id=? RETURNING id",
      resultHash, enabled, run.taskId, ctx.data.owner);
    const changedExecution = await tx.query("UPDATE sched_executions SET status='SUCCEEDED',ended_ms=@now WHERE id=? AND task_id=? RETURNING id",
      run.ticket.executionId, run.taskId);
    assert.equal(changedTask.length, 1); assert.equal(changedExecution.length, 1);
    await createCandidate(tx, run.taskId, run.ticket.executionId, resultHash, run.ticket.generation, await tx.clock());
    const snapshot = await securityProjection(tx, ctx.data.owner);
    await tx.query('INSERT INTO sched_recovery_commits(prepare_id,command_id,before_hash,after_hash,authority_id,committed_ms) VALUES(?,?,?,?,?,@now)',
      prepareId, commandId, beforeHash, digest(snapshot), ctx.data.authority);
    return snapshot;
  });
  const localTask = ctx.data.db.prepare('SELECT status,enabled FROM sched_tasks WHERE id=?').get(run.taskId);
  const candidate = ctx.data.db.prepare('SELECT id FROM sched_artifacts WHERE task_id=?').get(run.taskId);
  assert.equal(localTask.status, 'SUCCEEDED'); assert.equal(localTask.enabled, enabled); assert.ok(candidate);
  assert.ok(ctx.data.db.prepare('SELECT prepare_id FROM sched_recovery_commits WHERE prepare_id=?').get(prepareId));
  detail.localCommitted = { status: localTask.status, enabled: Number(localTask.enabled), candidateId: candidate.id, executionId: run.ticket.executionId };
  const finalized = await attempt(() => ctx.coord.call('finalize', { ...ctx.scope, prepareId, snapshot: after,
    commit: { prepareId, beforeHash, afterHash: digest(after) } }, commandId));
  detail.finalize = safeOutcome(finalized);
  const current = await authority(ctx), task = current.snapshot.tasks.find(item => item.id === run.taskId);
  detail.witness = { status: task.status, enabled: task.enabled, pendingId: current.pending?.id ?? null,
    cancelled: current.denies[run.taskId]?.cancelled ?? null,
    candidatePresent: current.snapshot.artifacts.some(item => item.id === candidate.id) };
  assert.ok(securityDenial(finalized, 'COMPLETE_TASK_MUTATION'), `late completion should be denied by cancellation barrier, got ${JSON.stringify(detail.finalize)}`);
  assert.equal(detail.witness.status, 'RUNNING');
  assert.equal(detail.witness.cancelled, true);
  assert.equal(detail.witness.candidatePresent, false);
  assert.equal(detail.witness.pendingId, prepareId);
}
async function completedCandidate(ctx) {
  const run = await runningTask(ctx);
  await ctx.scheduler.complete(run.session, run.ticket, sha('TEST ONLY genuine candidate'));
  const row = ctx.data.db.prepare('SELECT id,approval_id,approval_revision,upload_id FROM sched_artifacts WHERE task_id=?').get(run.taskId);
  assert.ok(row); assert.equal(row.approval_id, null); assert.equal(row.upload_id, null);
  return { ...run, candidateId: row.id, approvalRevision: Number(row.approval_revision) };
}
async function startTarget(ctx) {
  const audience = `target-${randomUUID()}`;
  ctx.target = await startEffectTarget({ database: join(ctx.dir, 'target.sqlite'), privateKeyPath: ctx.keys.target.privateKeyPath,
    tlsKeyPath: join(ctx.dir, 'target-tls-key.pem'), tlsCertPath: join(ctx.dir, 'target-tls-cert.pem'),
    port: 0, bind: '127.0.0.1', audience,
    identities: ctx.witnessConfig.identities.filter(item => ['coordinator', 'control'].includes(item.id)),
    witness: ctx.clientConfig('witness', 'target', 'target') });
  ctx.targetEndpoint = `https://127.0.0.1:${ctx.target.address.port}`;
  ctx.targetClient = new WitnessClient({ ...ctx.clientConfig('witness', 'coordinator', 'coordinator'),
    endpoint: `${ctx.targetEndpoint}/`, audience, serverPublicKey: ctx.keys.target.publicKey });
}
function withoutKeys(value, keys) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}
async function runCase(name, label, fn) {
  const ctx = {}, detail = {};
  let failure;
  try { await setup(ctx, label); await fn(ctx, detail); } catch (error) { failure = error; }
  finally {
    try { await ctx.target?.close(); } catch (error) { failure ??= error; }
    try { ctx.data?.close(); } catch (error) { failure ??= error; }
    for (const kind of ['witness', 'anchor']) try { await ctx.services?.[kind]?.close(); } catch (error) { failure ??= error; }
  }
  const entry = { name, status: failure ? 'FAIL' : 'PASS', fixtureRoot: ctx.dir ?? null, detail };
  if (failure) { entry.error = String(failure.stack ?? failure); entry.code = failure.code ?? null; console.error(`FAIL ${name}: ${failure.stack ?? failure}`); }
  else console.log(`PASS ${name}`);
  results.push(entry);
}
try {
  await mkdir(root, { recursive: true });
  sourceStart = await hashSources();
  await runCase('late COMPLETE after cancel cannot succeed even if task is disabled', 'late-disabled', (ctx, detail) => lateComplete(ctx, detail, 0));
  await runCase('late COMPLETE after cancel cannot succeed with task still enabled', 'late-enabled', (ctx, detail) => lateComplete(ctx, detail, 1));

  await runCase('unrelated inspect completes without pending and cancel converges', 'unrelated-read', async (ctx, detail) => {
    const c = randomUUID(), x = randomUUID();
    await ctx.scheduler.enqueue(ctx.data.owner, c, 'verify', 'TEST ONLY task C');
    await ctx.scheduler.enqueue(ctx.data.owner, x, 'verify', 'TEST ONLY task X');
    const localBefore = ctx.data.db.prepare('SELECT status,revision FROM sched_tasks WHERE id=?').get(c);
    assert.equal(localBefore.status, 'QUEUED');
    detail.cancelDeny = await barrier(ctx, c);
    const result = await attempt(() => ctx.scheduler.inspect(ctx.data.owner, x));
    detail.unrelatedInspect = safeOutcome(result);
    const afterRead = await authority(ctx);
    detail.afterRead = { pendingId: afterRead.pending?.id ?? null, cStatus: afterRead.snapshot.tasks.find(item => item.id === c).status,
      xStatus: afterRead.snapshot.tasks.find(item => item.id === x).status, cancelled: afterRead.denies[c]?.cancelled ?? null };
    const cancel = await attempt(() => ctx.scheduler.control(ctx.data.owner, c, 'cancel', randomUUID(), Number(localBefore.revision)));
    detail.controlCancel = safeOutcome(cancel);
    const afterCancel = await authority(ctx);
    detail.afterCancel = { pendingId: afterCancel.pending?.id ?? null, cStatus: afterCancel.snapshot.tasks.find(item => item.id === c).status,
      cancelled: afterCancel.denies[c]?.cancelled ?? null };
    assert.equal(result.status, 'OK');
    assert.equal(result.value.status, 'QUEUED');
    assert.equal(detail.afterRead.pendingId, null);
    assert.equal(detail.afterRead.cStatus, 'QUEUED');
    assert.equal(detail.afterRead.cancelled, true);
    assert.equal(cancel.status, 'OK');
    assert.equal(detail.afterCancel.cStatus, 'CANCELLED');
    assert.equal(detail.afterCancel.pendingId, null);
  });

  await runCase('cancelled queued task cannot grant a claim', 'denied-claim', async (ctx, detail) => {
    const c = randomUUID(), worker = randomUUID();
    await ctx.scheduler.enqueue(ctx.data.owner, c, 'verify', 'TEST ONLY denied claim');
    const enrollment = await ctx.scheduler.authorize(worker, ctx.data.owner, ['verify']);
    const session = await ctx.scheduler.register(worker, enrollment);
    await barrier(ctx, c);
    const result = await attempt(() => ctx.scheduler.claim(session, randomUUID(), undefined, c));
    detail.claim = safeOutcome(result);
    const current = await authority(ctx);
    detail.witness = { cStatus: current.snapshot.tasks.find(item => item.id === c).status,
      executionCount: current.snapshot.executions.filter(item => item.task_id === c).length,
      cancelled: current.denies[c]?.cancelled ?? null, pending: current.pending?.id ?? null };
    assert.ok((result.status === 'OK' && result.value == null) || securityDenial(result), `claim must be denied, got ${JSON.stringify(detail.claim)}`);
    assert.equal(detail.witness.executionCount, 0);
    assert.equal(detail.witness.cancelled, true);
  });

  await runCase('cancelled running ticket cannot renew or complete', 'denied-ticket', async (ctx, detail) => {
    const run = await runningTask(ctx);
    await barrier(ctx, run.taskId);
    const renew = await attempt(() => ctx.scheduler.renew(run.session, run.ticket));
    const complete = await attempt(() => ctx.scheduler.complete(run.session, run.ticket, sha('late result')));
    detail.renew = safeOutcome(renew); detail.complete = safeOutcome(complete);
    const current = await authority(ctx);
    detail.witness = { cStatus: current.snapshot.tasks.find(item => item.id === run.taskId).status,
      candidateCount: current.snapshot.artifacts.filter(item => item.task_id === run.taskId).length,
      cancelled: current.denies[run.taskId]?.cancelled ?? null, pending: current.pending?.id ?? null };
    assert.ok(securityDenial(renew), `renew must be denied, got ${JSON.stringify(detail.renew)}`);
    assert.ok(securityDenial(complete), `complete must be denied, got ${JSON.stringify(detail.complete)}`);
    assert.equal(detail.witness.cStatus, 'RUNNING');
    assert.equal(detail.witness.candidateCount, 0);
    assert.equal(detail.witness.cancelled, true);
  });

  for (const operation of ['approve', 'bindUpload']) {
    await runCase(`cancelled candidate cannot gain ${operation}`, `denied-${operation}`, async (ctx, detail) => {
      const run = await completedCandidate(ctx);
      const positive = await completedCandidate(ctx);
      const positiveRequest = randomUUID();
      if (operation === 'approve') {
        const result = await ctx.scheduler.consistency.approve(ctx.data.owner, positive.candidateId, positiveRequest, positive.approvalRevision);
        assert.equal(result.approvalId, positiveRequest);
        assert.equal(ctx.data.db.prepare('SELECT approval_id FROM sched_artifacts WHERE id=?').get(positive.candidateId).approval_id, positiveRequest);
      } else {
        await ctx.scheduler.consistency.bindUpload(ctx.data.owner, positive.candidateId, positiveRequest);
        assert.equal(ctx.data.db.prepare('SELECT upload_id FROM sched_artifacts WHERE id=?').get(positive.candidateId).upload_id, positiveRequest);
      }
      detail.positiveControl = { status: 'OK', separateTask: true };
      await barrier(ctx, run.taskId);
      const result = operation === 'approve' ?
        await attempt(() => ctx.scheduler.consistency.approve(ctx.data.owner, run.candidateId, randomUUID(), run.approvalRevision)) :
        await attempt(() => ctx.scheduler.consistency.bindUpload(ctx.data.owner, run.candidateId, randomUUID()));
      detail.operation = safeOutcome(result);
      const current = await authority(ctx);
      const artifact = current.snapshot.artifacts.find(item => item.id === run.candidateId);
      const local = ctx.data.db.prepare('SELECT approval_id,upload_id FROM sched_artifacts WHERE id=?').get(run.candidateId);
      detail.witness = { cancelled: current.denies[run.taskId]?.cancelled ?? null,
        approvalId: artifact?.approval_id ?? null, pending: current.pending?.id ?? null };
      detail.local = { approvalId: local.approval_id ?? null, uploadId: local.upload_id ?? null };
      assert.ok(securityDenial(result), `${operation} must be denied, got ${JSON.stringify(detail.operation)}`);
      assert.equal(detail.witness.cancelled, true);
      assert.equal(detail.witness.approvalId, null);
      if (operation === 'approve') assert.equal(detail.local.approvalId, null);
      if (operation === 'bindUpload') assert.equal(detail.local.uploadId, null);
    });
  }

  await runCase('approval PREPARE for A cannot approve same-owner candidate B', 'artifact-cross-binding', async (ctx, detail) => {
    const a = await completedCandidate(ctx), b = await completedCandidate(ctx);
    assert.notEqual(a.candidateId, b.candidateId);
    const before = await project(ctx), beforeHash = digest(before), prepareId = randomUUID(), commandId = randomUUID();
    const prepared = await ctx.coord.call('prepare', { ...ctx.scope, prepareId, beforeHash,
      action: 'scheduler.consistency.approve', artifactId: a.candidateId, commandDigest: digest({ test: randomUUID() }) }, commandId);
    assert.equal(prepared.prepareId, prepareId);
    const pendingBefore = await authority(ctx);
    detail.prepared = { id: prepareId, requestedArtifact: a.candidateId, pendingArtifact: pendingBefore.pending?.artifactId ?? null };
    assert.equal(pendingBefore.pending?.id, prepareId);
    const unauthorizedApproval = randomUUID();
    const after = await ctx.base.transaction(async tx => {
      await tx.scope(ctx.data.owner);
      assert.equal(digest(await securityProjection(tx, ctx.data.owner)), beforeHash);
      const changed = await tx.query('UPDATE sched_artifacts SET approval_id=?,approval_hash=?,approval_until=?,approval_revision=approval_revision+1 WHERE id=? AND owner_id=? RETURNING id',
        unauthorizedApproval, sha('TEST ONLY unauthorized approval'), Date.now() + 120000, b.candidateId, ctx.data.owner);
      assert.equal(changed.length, 1);
      const snapshot = await securityProjection(tx, ctx.data.owner);
      await tx.query('INSERT INTO sched_recovery_commits(prepare_id,command_id,before_hash,after_hash,authority_id,committed_ms) VALUES(?,?,?,?,?,@now)',
        prepareId, commandId, beforeHash, digest(snapshot), ctx.data.authority);
      return snapshot;
    });
    assert.ok(ctx.data.db.prepare('SELECT prepare_id FROM sched_recovery_commits WHERE prepare_id=?').get(prepareId));
    assert.equal(ctx.data.db.prepare('SELECT approval_id FROM sched_artifacts WHERE id=?').get(b.candidateId).approval_id, unauthorizedApproval);
    detail.localCommitted = { candidateB: b.candidateId, approvalId: unauthorizedApproval, actualSQLiteCommit: true };
    const result = await attempt(() => ctx.coord.call('finalize', { ...ctx.scope, prepareId, snapshot: after,
      commit: { prepareId, beforeHash, afterHash: digest(after) } }, commandId));
    detail.finalize = safeOutcome(result);
    const current = await authority(ctx);
    const witnessA = current.snapshot.artifacts.find(item => item.id === a.candidateId);
    const witnessB = current.snapshot.artifacts.find(item => item.id === b.candidateId);
    detail.witness = { pendingId: current.pending?.id ?? null, pendingArtifact: current.pending?.artifactId ?? null,
      pendingTask: current.pending?.artifactTaskId ?? null,
      approvalA: witnessA?.approval_id ?? null, approvalB: witnessB?.approval_id ?? null };
    assert.ok(result.status === 'ERROR' && /^(ARTIFACT_RESOURCE_MISMATCH|ARTIFACT_TASK_MUTATION|TASK_DENIED)$/i.test(String(result.code)),
      `cross-artifact FINAL must be rejected by resource binding, got ${JSON.stringify(detail.finalize)}`);
    assert.equal(detail.witness.pendingId, prepareId);
    assert.equal(detail.witness.pendingArtifact, a.candidateId);
    assert.equal(detail.witness.pendingTask, a.taskId);
    assert.equal(detail.witness.approvalA, null);
    assert.equal(detail.witness.approvalB, null);
  });

  await runCase('late signed target success updates existing effect without reviving cancelled work', 'late-signed-receipt', async (ctx, detail) => {
    await startTarget(ctx);
    const decisionId = randomUUID(), businessRoot = `late-receipt-${randomUUID()}`, witnessId = randomUUID();
    let intent;
    const run = await runningTask(ctx, async ({ taskId, input }) => {
      await ctx.admin.call('decision.authorize', { ...ctx.scope, decisionId, businessRoot,
        payloadHash: sha(input), target: ctx.targetEndpoint, budget: 1 });
      intent = await ctx.coord.call('intent.register', { ...ctx.scope, decisionId });
      assert.ok(intent.intentId && intent.approvalHash);
      await ctx.scheduler.setPolicy(ctx.data.owner, taskId, { budget: 1, provider: ctx.targetEndpoint, businessRoot,
        witnessId, approvalHash: intent.approvalHash, approvalUntil: Date.now() + 120000 });
    }, ['verify', 'external']);
    const effect = await ctx.scheduler.beginEffect(run.session, run.ticket, ctx.targetEndpoint, witnessId);
    const body = { ...ctx.scope, taskId: run.taskId, executionId: run.ticket.executionId, epoch: run.ticket.epoch,
      token: run.ticket.token, intentId: intent.intentId, effectKey: effect.key, payloadHash: sha(run.input), target: ctx.targetEndpoint };
    const prepared = await ctx.coord.call('operation.prepare', body);
    assert.equal(prepared.state, 'DISPATCHING');
    // WitnessClient verifies the actual target's signature and response binding;
    // the result is intentionally delivered to local reconciliation only after cancel.
    const signedReceipt = await ctx.targetClient.call('effect.accept', body);
    assert.equal(signedReceipt.state, 'CONFIRMED_SUCCESS');
    assert.equal(signedReceipt.operationId, prepared.operationId);
    assert.ok(signedReceipt.receipt);
    assert.equal(Number(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n), 1);
    const rev = ctx.data.db.prepare('SELECT revision FROM sched_tasks WHERE id=?').get(run.taskId).revision;
    const cancelled = await ctx.scheduler.control(ctx.data.owner, run.taskId, 'cancel', randomUUID(), Number(rev));
    assert.equal(cancelled.status, 'CANCELLING');
    const beforeState = await ctx.admin.call('inspect', {});
    const beforeAuthority = Object.values(beforeState.authorities).find(item => item.owner === ctx.data.owner);
    const beforeSnapshot = structuredClone(beforeAuthority.snapshot);
    const beforeTask = beforeSnapshot.tasks.find(item => item.id === run.taskId);
    const beforeExecution = beforeSnapshot.executions.find(item => item.id === run.ticket.executionId);
    const beforeEffect = beforeSnapshot.effects.find(item => item.effect_key === effect.key);
    assert.equal(beforeTask.status, 'CANCELLING');
    assert.equal(beforeExecution.status, 'FENCED');
    assert.equal(beforeEffect.state, 'UNKNOWN');
    assert.equal(beforeState.operations[prepared.operationId].state, 'CONFIRMED_SUCCESS');
    const receiptHash = sha(signedReceipt.receipt);
    detail.before = { taskStatus: beforeTask.status, taskResult: beforeTask.result_hash, executionStatus: beforeExecution.status,
      effectState: beforeEffect.state, candidateCount: beforeSnapshot.artifacts.filter(item => item.task_id === run.taskId).length,
      targetEffects: 1, signedResponseVerified: true, operationId: prepared.operationId, receiptHash };
    const settled = await attempt(() => ctx.scheduler.settleEffect(ctx.data.owner, effect.key, 'CONFIRMED_SUCCESS', receiptHash));
    detail.settle = safeOutcome(settled);
    const afterState = await ctx.admin.call('inspect', {});
    const afterAuthority = Object.values(afterState.authorities).find(item => item.owner === ctx.data.owner);
    const afterSnapshot = afterAuthority.snapshot;
    const afterTask = afterSnapshot.tasks.find(item => item.id === run.taskId);
    const afterExecution = afterSnapshot.executions.find(item => item.id === run.ticket.executionId);
    const afterEffect = afterSnapshot.effects.find(item => item.effect_key === effect.key);
    const local = ctx.data.db.prepare('SELECT state,receipt,cost_status,reconciliation_status FROM sched_effects WHERE effect_key=?').get(effect.key);
    detail.after = { taskStatus: afterTask.status, taskResult: afterTask.result_hash, executionStatus: afterExecution.status,
      effectState: afterEffect.state, effectReceipt: afterEffect.receipt, pendingId: afterAuthority.pending?.id ?? null,
      candidateCount: afterSnapshot.artifacts.filter(item => item.task_id === run.taskId).length,
      localState: local.state, localCost: local.cost_status, localReconciliation: local.reconciliation_status };
    assert.equal(settled.status, 'OK');
    assert.equal(detail.after.pendingId, null);
    assert.equal(afterTask.status, 'CANCELLING');
    assert.deepEqual(withoutKeys(afterTask, ['revision']), withoutKeys(beforeTask, ['revision']));
    assert.ok(Number(afterTask.revision) >= Number(beforeTask.revision));
    assert.equal(afterSnapshot.tasks.length, beforeSnapshot.tasks.length);
    assert.deepEqual(afterExecution, beforeExecution);
    assert.deepEqual(afterSnapshot.executions, beforeSnapshot.executions);
    assert.equal(afterSnapshot.effects.length, beforeSnapshot.effects.length);
    assert.deepEqual(afterSnapshot.artifacts, beforeSnapshot.artifacts);
    assert.deepEqual(afterSnapshot.archives, beforeSnapshot.archives);
    assert.deepEqual(afterSnapshot.grants, beforeSnapshot.grants);
    assert.deepEqual(afterSnapshot.workers, beforeSnapshot.workers);
    assert.deepEqual(afterSnapshot.policies, beforeSnapshot.policies);
    assert.deepEqual(afterSnapshot.roots, beforeSnapshot.roots);
    assert.deepEqual(withoutKeys(afterEffect, ['state', 'receipt']), withoutKeys(beforeEffect, ['state', 'receipt']));
    assert.equal(afterEffect.state, 'CONFIRMED_SUCCESS');
    assert.equal(afterEffect.receipt, receiptHash);
    assert.equal(local.state, 'CONFIRMED_SUCCESS');
    assert.equal(local.receipt, receiptHash);
    assert.equal(local.cost_status, 'POSSIBLY_CHARGED');
    assert.equal(local.reconciliation_status, 'VERIFIED');
    assert.deepEqual(afterState.operations[prepared.operationId], beforeState.operations[prepared.operationId]);
    assert.equal(Number(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n), 1);
  });
} catch (error) {
  results.push({ name: 'runner setup failure', status: 'FAIL', error: String(error.stack ?? error), code: error.code ?? null });
  console.error(`FAIL runner setup: ${error.stack ?? error}`);
} finally {
  const sourceEnd = await hashSources();
  const changedDuringRun = sourcePaths.filter(path => sourceStart?.[path] !== sourceEnd[path]);
  if (changedDuringRun.length) results.push({ name: 'source version remained unchanged during run', status: 'FAIL', error: changedDuringRun.join(', ') });
  await mkdir(root, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 cancellation barriers with real SQLite and signed TLS', runId,
    recordedAt: new Date().toISOString(), node: process.version, fixtureRoot: root,
    isolation: 'TEST_ONLY_SAME_HOST_W_H_NOT_PHYSICAL_INDEPENDENCE', sourceStart, sourceEnd, changedDuringRun,
    passed: results.filter(item => item.status === 'PASS').length, failed: results.filter(item => item.status === 'FAIL').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(item => item.status !== 'PASS')) process.exitCode = 1;
