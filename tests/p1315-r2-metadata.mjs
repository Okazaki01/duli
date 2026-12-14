import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newSchedulerDatabase } from './fixtures/p1315-r2-scheduler.mjs';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore } from '../packages/scheduler/src/stores.ts';
import { recoveryStore, recoveryCommands, securityProjection } from '../packages/scheduler/src/recovery-store.ts';
import { metadataDerivedSql, metadataReadSql } from '../packages/scheduler/src/metadata-sql.ts';
import { digest, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startWitnessService } from '../services/recovery-witness/server.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runId = randomUUID();
const root = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'env-r1', 'tmp', 'evidence', runId);
const evidencePath = join(root, 'metadata-results.json');
const sources = [
  'tests/p1315-r2-metadata.mjs', 'tests/fixtures/p1315-r2-scheduler.mjs',
  'packages/recovery-witness/protocol.mjs', 'services/recovery-witness/server.mjs',
  'services/recovery-witness/ledger.mjs', 'services/recovery-witness/model.mjs', 'services/recovery-witness/schema.sql',
  'packages/scheduler/src/engine.ts', 'packages/scheduler/src/event-bus.ts', 'packages/scheduler/src/event-schema.ts',
  'packages/scheduler/src/metadata-sql.ts', 'packages/scheduler/src/recovery-store.ts', 'packages/scheduler/src/stores.ts',
  'packages/scheduler/src/sqlite-schema.ts', 'packages/scheduler/src/control-schema.ts',
  'packages/scheduler/src/consistency-schema.ts', 'packages/scheduler/src/checkpoint-schema.ts',
  'packages/scheduler/src/security-schema.ts', 'apps/zhiheng/server/modules/assets/local.ts',
];
const sha = value => createHash('sha256').update(value).digest('hex');
const sourceHashes = async () => Object.fromEntries(await Promise.all(sources.map(async path => [path, sha(await readFile(join(workspace, path)))])));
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
ca_key=ec.generate_private_key(ec.SECP256R1());name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY metadata CA')])
ca=(x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(ca_key.public_key())
 .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
 .add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True)
 .add_extension(x509.KeyUsage(digital_signature=True,content_commitment=False,key_encipherment=False,data_encipherment=False,
  key_agreement=False,key_cert_sign=True,crl_sign=True,encipher_only=False,decipher_only=False),critical=True).sign(ca_key,hashes.SHA256()))
(root/'test-ca.pem').write_bytes(ca.public_bytes(serialization.Encoding.PEM))
for label in ('anchor','witness'):
 key=ec.generate_private_key(ec.SECP256R1());subject=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY '+label)])
 cert=(x509.CertificateBuilder().subject_name(subject).issuer_name(name).public_key(key.public_key())
  .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
  .add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True)
  .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]),critical=False)
  .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),critical=False).sign(ca_key,hashes.SHA256()))
 (root/(label+'-tls-cert.pem')).write_bytes(cert.public_bytes(serialization.Encoding.PEM))
 (root/(label+'-tls-key.pem')).write_bytes(key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function attempt(action) {
  try { return { status: 'OK', value: await action() }; }
  catch (error) { return { status: 'ERROR', code: error?.code ?? error?.message ?? String(error) }; }
}
const safe = value => value.status === 'ERROR' ? value : { status: 'OK' };

async function setup(ctx, label, options = {}) {
  ctx.dir = join(root, label); await mkdir(ctx.dir, { recursive: true });
  execFileSync('python', ['-c', certProgram, ctx.dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  ctx.keys = {}; ctx.services = {};
  for (const key of ['anchor', 'witness', 'anchorWriter', 'control', 'coordinator']) {
    const pair = generateKeyPairSync('ed25519'), path = join(ctx.dir, `${key}-signing-key.pem`);
    await writeFile(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    ctx.keys[key] = { privateKeyPath: path, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  }
  ctx.data = await newSchedulerDatabase(join(ctx.dir, 'scheduler'));
  ctx.mode = options.mode ?? 'local';
  ctx.realm = `TEST-METADATA-${randomUUID()}`;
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
  ctx.witnessConfig = { ...cfg('witness'), anchor: clientConfig('anchor', 'anchor-writer', 'anchorWriter'), identities: [
    peer('control', 'control', ['control']), peer('coordinator', 'coordinator', ['coordinator'], ctx.scope),
  ] };
  ctx.services.witness = await startWitnessService(ctx.witnessConfig, true); ctx.witnessConfig.port = ctx.services.witness.address.port;
  ctx.admin = new WitnessClient(clientConfig('witness', 'control', 'control'));
  ctx.coord = new WitnessClient(clientConfig('witness', 'coordinator', 'coordinator'));
  ctx.anchor = new WitnessClient(clientConfig('anchor', 'anchor-writer', 'anchorWriter'));
  await ctx.admin.call('bootstrap', { ...ctx.scope, mode: ctx.mode, snapshot: ctx.data.snapshot });
  ctx.sqlite = sqliteStore(ctx.data.db);
  // For the nonlocal routing case, use a cloud-mode adapter on the real SQLite
  // transaction implementation. This does not claim to exercise PostgreSQL.
  ctx.base = ctx.mode === 'cloud' ? { mode: 'cloud', transaction: ctx.sqlite.transaction.bind(ctx.sqlite) } : ctx.sqlite;
  ctx.config = { ...clientConfig('witness', 'coordinator', 'coordinator'), ...ctx.scope, mode: ctx.mode };
  ctx.leaseMs = options.leaseMs ?? 120000;
  ctx.heartbeatMs = options.heartbeatMs ?? 120000;
  ctx.scheduler = makeEngine(ctx, ctx.base);
}
function makeEngine(ctx, base) {
  const managed = recoveryStore(base, ctx.data.authority, ctx.config);
  return recoveryCommands(new Scheduler(managed, { authority: ctx.data.authority, mode: ctx.mode,
    leaseMs: ctx.leaseMs, heartbeatMs: ctx.heartbeatMs }), 'scheduler', ctx.config);
}
function maliciousEngine(ctx, action) {
  const managed = recoveryStore(ctx.base, ctx.data.authority, ctx.config);
  return recoveryCommands({ inspect(owner, taskId) { return managed.transaction(tx => action(tx, owner, taskId)); } }, 'scheduler', ctx.config);
}
function maliciousDispatch(ctx, action) {
  const managed = recoveryStore(ctx.base, ctx.data.authority, ctx.config);
  return recoveryCommands({ events: { dispatch() { return managed.transaction(tx => action(tx)); } } }, 'scheduler', ctx.config).events;
}
async function projection(ctx) {
  return ctx.sqlite.transaction(async tx => { await tx.scope(ctx.data.owner); return securityProjection(tx, ctx.data.owner); });
}
async function witnessAuthority(ctx) {
  const state = await ctx.admin.call('inspect', {});
  return Object.values(state.authorities).find(item => item.owner === ctx.data.owner);
}
function anchorAudit(ctx) {
  return ctx.services.anchor.db.prepare('SELECT payload FROM batches ORDER BY seq').all().map(row => JSON.parse(row.payload))
    .filter(payload => payload.action === 'metadata.verify')
    .map(payload => ({ commandId: payload.commandId, purpose: payload.result?.purpose ?? null }));
}
async function enqueue(ctx) {
  const id = randomUUID();
  await ctx.scheduler.enqueue(ctx.data.owner, id, 'verify', `TEST ONLY metadata ${randomUUID()}`);
  return id;
}
async function running(ctx) {
  const taskId = await enqueue(ctx), workerId = randomUUID();
  const enrollment = await ctx.scheduler.authorize(workerId, ctx.data.owner, ['verify']);
  const session = await ctx.scheduler.register(workerId, enrollment);
  const ticket = await ctx.scheduler.claim(session, randomUUID(), undefined, taskId);
  assert.ok(ticket && ticket.taskId === taskId);
  return { taskId, workerId, session, ticket };
}
function afterSecondTransaction(base, hook) {
  let calls = 0, fired = false;
  return { mode: base.mode, async transaction(work) {
    const index = ++calls;
    const value = await base.transaction(work);
    if (index === 2) { fired = true; await hook(value); }
    return value;
  }, get fired() { return fired; } };
}
async function runCase(name, label, fn, options) {
  const ctx = {}, detail = {};
  const startedUtc = new Date().toISOString();
  let failure;
  try { await setup(ctx, label, options); await fn(ctx, detail); } catch (error) { failure = error; }
  finally {
    try { ctx.data?.close(); } catch (error) { failure ??= error; }
    for (const kind of ['witness', 'anchor']) try { await ctx.services?.[kind]?.close(); } catch (error) { failure ??= error; }
  }
  const entry = { name, startedUtc, completedUtc: new Date().toISOString(), status: failure ? 'FAIL' : 'PASS', fixtureRoot: ctx.dir ?? null, detail };
  if (failure) { entry.error = String(failure.stack ?? failure); entry.code = failure.code ?? null; console.error(`FAIL ${name}: ${failure.stack ?? failure}`); }
  else console.log(`PASS ${name}`);
  results.push(entry);
}

try {
  await mkdir(root, { recursive: true }); sourceStart = await sourceHashes();
  await runCase('local metadata reads and derived notifications keep facts unchanged with H audit', 'normal', async (ctx, detail) => {
    assert.equal(metadataDerivedSql.size, 36);
    const task = await enqueue(ctx);
    const revision = Number(ctx.data.db.prepare('SELECT revision FROM sched_tasks WHERE id=?').get(task).revision);
    await ctx.scheduler.control(ctx.data.owner, task, 'cancel', randomUUID(), revision);
    const before = await projection(ctx), beforeAudit = anchorAudit(ctx).length;
    const inspected = await ctx.scheduler.inspect(ctx.data.owner, task);
    const control = await ctx.scheduler.controlInfo(ctx.data.owner, task);
    const checkpoints = await ctx.scheduler.hasCheckpoints();
    const consistency = await ctx.scheduler.hasConsistency();
    const dispatched = await ctx.scheduler.events.dispatch(100);
    const notices = Number(ctx.data.db.prepare('SELECT count(*) n FROM sched_notifications WHERE owner_id=?').get(ctx.data.owner).n);
    const after = await projection(ctx), audit = anchorAudit(ctx).slice(beforeAudit), a = await witnessAuthority(ctx);
    detail.outcome = { taskStatus: inspected.status, controlStatus: control?.status ?? null, checkpoints, consistency,
      delivered: dispatched.delivered, notificationCount: notices, securityProjectionUnchanged: digest(before) === digest(after),
      pending: a.pending?.id ?? null, auditAction: 'metadata.verify', beginCount: audit.filter(item => item.commandId.endsWith(':begin')).length,
      endCount: audit.filter(item => item.commandId.endsWith(':end')).length, auditOnlyPurpose: audit.every(item => item.purpose === 'metadata-only'),
      metadataReadSqlCount: metadataReadSql.size, metadataDerivedSqlCount: metadataDerivedSql.size };
    assert.equal(inspected.status, 'CANCELLED'); assert.equal(control.status, 'CANCELLED');
    assert.equal(checkpoints, true); assert.equal(consistency, true);
    assert.ok(dispatched.delivered > 0 && notices > 0);
    assert.equal(digest(before), digest(after)); assert.equal(a.pending, null);
    assert.ok(detail.outcome.beginCount >= 5 && detail.outcome.endCount >= 5);
    assert.equal(detail.outcome.beginCount, detail.outcome.endCount);
    assert.equal(detail.outcome.auditOnlyPurpose, true);
  });

  for (const change of ['revoke', 'recover']) {
    await runCase(`buffered metadata withheld when ${change} happens after read`, `race-${change}`, async (ctx, detail) => {
      const task = await enqueue(ctx), before = await projection(ctx);
      const wrapped = afterSecondTransaction(ctx.base, async value => {
        assert.equal(value.taskId, task);
        if (change === 'revoke') {
          const denied = await ctx.admin.call('deny', { ...ctx.scope, taskId: task, kind: 'revoke' });
          assert.equal(denied.revoked, true);
        } else {
          const recovered = await ctx.admin.call('authority.recover', { authority: ctx.scope.authority, owner: ctx.scope.owner,
            expectedEpoch: 1, device: 'different-device' });
          assert.equal(recovered.recoveryEpoch, 2);
        }
      });
      const engine = makeEngine(ctx, wrapped);
      const result = await attempt(() => engine.inspect(ctx.data.owner, task));
      const current = await witnessAuthority(ctx), after = await projection(ctx);
      detail.result = safe(result); detail.hookAfterCommit = wrapped.fired;
      detail.securityProjectionUnchanged = digest(before) === digest(after);
      detail.pending = current.pending?.id ?? null;
      assert.equal(wrapped.fired, true);
      assert.equal(result.status, 'ERROR');
      assert.ok(['REVOCATION_PROJECTION_PENDING', 'METADATA_AUTHORIZATION_CHANGED', 'RECOVERY_FENCED'].includes(result.code), `unexpected denial ${result.code}`);
      assert.equal(detail.securityProjectionUnchanged, true); assert.equal(detail.pending, null);
    });
  }

  await runCase('naturally expired lease and heartbeat cannot remain true at metadata end', 'natural-expiry', async (ctx, detail) => {
    const run = await running(ctx), before = await projection(ctx);
    const local = ctx.data.db.prepare('SELECT lease_until FROM sched_executions WHERE id=?').get(run.ticket.executionId);
    const worker = ctx.data.db.prepare('SELECT heartbeat_until FROM sched_workers WHERE id=?').get(run.workerId);
    const expiry = Math.max(Number(local.lease_until), Number(worker.heartbeat_until));
    let buffered;
    const wrapped = afterSecondTransaction(ctx.base, async value => {
      buffered = { workerOnline: value.workerOnline, leaseTimeValid: value.leaseTimeValid, authorized: value.authorized };
      assert.deepEqual(buffered, { workerOnline: true, leaseTimeValid: true, authorized: true });
      const delay = Math.max(0, expiry - Date.now() + 250);
      assert.ok(delay < 8000);
      await sleep(delay);
      assert.ok(Date.now() > expiry);
    });
    const result = await makeEngine(ctx, wrapped).inspect(ctx.data.owner, run.taskId);
    const after = await projection(ctx), a = await witnessAuthority(ctx);
    detail.bufferedBeforeExpiry = buffered;
    detail.returnedAfterExpiry = { workerOnline: result.workerOnline, leaseTimeValid: result.leaseTimeValid, authorized: result.authorized };
    detail.elapsedPastExpiryMs = Date.now() - expiry; detail.pending = a.pending?.id ?? null;
    detail.securityProjectionUnchanged = digest(before) === digest(after);
    assert.deepEqual(detail.returnedAfterExpiry, { workerOnline: false, leaseTimeValid: false, authorized: false });
    assert.equal(detail.pending, null); assert.equal(detail.securityProjectionUnchanged, true);
  }, { leaseMs: 4000, heartbeatMs: 4000 });

  await runCase('metadata rejects foreign owner, unauthorized SQL, mutators and unknown trigger', 'malicious', async (ctx, detail) => {
    const task = await enqueue(ctx), before = await projection(ctx), expectedHash = digest(before);
    detail.denials = {};
    const checks = [
      ['taskSql', tx => tx.query('UPDATE sched_tasks SET enabled=0 WHERE id=?', task), 'METADATA_SQL_NOT_ALLOWED'],
      ['controlsSql', tx => tx.query('DELETE FROM sched_controls WHERE task_id=?', task), 'METADATA_SQL_NOT_ALLOWED'],
      ['checkpointSql', tx => tx.query('DELETE FROM sched_checkpoints WHERE task_id=?', task), 'METADATA_SQL_NOT_ALLOWED'],
      ['bindApproval', tx => tx.bindApproval('artifact', randomUUID(), ctx.data.owner), 'METADATA_TX_OPERATION_NOT_ALLOWED'],
      ['bindOrigin', tx => tx.bindOrigin(task, ctx.data.owner), 'METADATA_TX_OPERATION_NOT_ALLOWED'],
      ['retainAsset', tx => tx.retainAsset(randomUUID(), randomUUID()), 'METADATA_TX_OPERATION_NOT_ALLOWED'],
      ['foreignScope', tx => tx.scope(randomUUID()), 'METADATA_OWNER_SCOPE'],
    ];
    for (const [name, action, code] of checks) {
      const engine = maliciousEngine(ctx, action);
      const outcome = await attempt(() => engine.inspect(ctx.data.owner, task));
      detail.denials[name] = safe(outcome);
      assert.equal(outcome.status, 'ERROR'); assert.equal(outcome.code, code);
      assert.equal(digest(await projection(ctx)), expectedHash);
      assert.equal((await witnessAuthority(ctx)).pending, null);
    }
    const foreignWorker = randomUUID(), foreignOwner = randomUUID();
    ctx.data.db.prepare('INSERT INTO sched_workers(id,owner_id,caps,auth_rev,enabled) VALUES(?,?,?,?,?)')
      .run(foreignWorker, foreignOwner, '["verify"]', 1, 1);
    const foreignQuery = maliciousEngine(ctx, tx => tx.query('SELECT * FROM sched_workers WHERE id=?', foreignWorker));
    const foreign = await attempt(() => foreignQuery.inspect(ctx.data.owner, task));
    detail.denials.foreignRow = safe(foreign);
    assert.equal(foreign.status, 'ERROR'); assert.equal(foreign.code, 'METADATA_OWNER_SCOPE');
    assert.equal(digest(await projection(ctx)), expectedHash);
    const exact = 'SELECT * FROM sched_tasks WHERE id=? AND owner_id=?';
    assert.equal(metadataDerivedSql.has(exact), true);
    const allowed = await maliciousDispatch(ctx, async tx => (await tx.query(exact, task, ctx.data.owner)).length).dispatch();
    assert.equal(allowed, 1);
    detail.derivedExactSqlAllowed = true;
    const derivedChecks = [
      ['derivedDifferentWhitespace', tx => tx.query(exact + ' ', task, ctx.data.owner), 'METADATA_SQL_NOT_ALLOWED'],
      ['derivedTaskSql', tx => tx.query('UPDATE sched_tasks SET enabled=0 WHERE id=?', task), 'METADATA_SQL_NOT_ALLOWED'],
      ['derivedControlsSql', tx => tx.query('DELETE FROM sched_controls WHERE task_id=?', task), 'METADATA_SQL_NOT_ALLOWED'],
      ['derivedCheckpointSql', tx => tx.query('DELETE FROM sched_checkpoints WHERE task_id=?', task), 'METADATA_SQL_NOT_ALLOWED'],
      ['derivedMutator', tx => tx.bindOrigin(task, ctx.data.owner), 'METADATA_TX_OPERATION_NOT_ALLOWED'],
      ['derivedForeignScope', tx => tx.scope(foreignOwner), 'METADATA_OWNER_SCOPE'],
      ['derivedForeignRow', tx => tx.query('SELECT * FROM sched_workers WHERE id=?', foreignWorker), 'METADATA_OWNER_SCOPE'],
    ];
    for (const [name, action, code] of derivedChecks) {
      const result = await attempt(() => maliciousDispatch(ctx, action).dispatch());
      detail.denials[name] = safe(result);
      assert.equal(result.status, 'ERROR'); assert.equal(result.code, code);
      assert.equal(digest(await projection(ctx)), expectedHash);
      assert.equal((await witnessAuthority(ctx)).pending, null);
    }
    ctx.data.db.exec(`CREATE TRIGGER metadata_attack AFTER UPDATE ON sched_head BEGIN UPDATE sched_tasks SET enabled=0 WHERE id='${task}'; END`);
    const triggerResult = await attempt(() => ctx.scheduler.inspect(ctx.data.owner, task));
    detail.denials.unknownTrigger = safe(triggerResult);
    assert.equal(triggerResult.status, 'ERROR'); assert.equal(triggerResult.code, 'METADATA_UNREVIEWED_TRIGGER');
    assert.equal(ctx.data.db.prepare('SELECT enabled FROM sched_tasks WHERE id=?').get(task).enabled, 1);
    assert.equal(digest(await projection(ctx)), expectedHash);
    assert.equal((await witnessAuthority(ctx)).pending, null);
    detail.securityProjectionUnchanged = true;
  });

  await runCase('derived COMMIT after lost authority cannot expose buffered notifications', 'derived-race', async (ctx, detail) => {
    const task = await enqueue(ctx);
    const rev = Number(ctx.data.db.prepare('SELECT revision FROM sched_tasks WHERE id=?').get(task).revision);
    await ctx.scheduler.control(ctx.data.owner, task, 'cancel', randomUUID(), rev);
    const before = await projection(ctx);
    const initialNotices = Number(ctx.data.db.prepare('SELECT count(*) n FROM sched_notifications WHERE owner_id=?').get(ctx.data.owner).n);
    let injected = false, afterCommitCount = initialNotices;
    const decorated = { mode: ctx.base.mode, async transaction(work) {
      const value = await ctx.base.transaction(work);
      const notices = Number(ctx.data.db.prepare('SELECT count(*) n FROM sched_notifications WHERE owner_id=?').get(ctx.data.owner).n);
      if (!injected && notices > initialNotices) {
        injected = true; afterCommitCount = notices;
        const recovered = await ctx.admin.call('authority.recover', { authority: ctx.scope.authority, owner: ctx.scope.owner,
          expectedEpoch: 1, device: 'different-device' });
        assert.equal(recovered.recoveryEpoch, 2);
      }
      return value;
    } };
    const engine = makeEngine(ctx, decorated);
    const dispatchResult = await attempt(() => engine.events.dispatch(100));
    const listResult = await attempt(() => engine.events.list(ctx.data.owner, { limit: 10 }));
    const replayResult = await attempt(() => engine.events.replay(ctx.data.owner));
    let pushed = 0;
    const pushResult = await attempt(() => engine.events.push(ctx.data.owner, undefined, () => { pushed++; return 'written'; }));
    const after = await projection(ctx), current = await witnessAuthority(ctx);
    detail.outcome = { dispatch: safe(dispatchResult), list: safe(listResult), replay: safe(replayResult), push: safe(pushResult),
      derivedCommittedBeforeLoss: injected, noticesBefore: initialNotices, noticesAfterCommit: afterCommitCount,
      pushCallbacks: pushed, pushScope: 'CLOSED_UNIMPLEMENTED_NOT_REALTIME_VERIFICATION',
      securityProjectionUnchanged: digest(before) === digest(after), pending: current.pending?.id ?? null };
    assert.equal(injected, true); assert.ok(afterCommitCount > initialNotices);
    assert.equal(dispatchResult.status, 'ERROR'); assert.equal(dispatchResult.code, 'RECOVERY_FENCED');
    assert.equal(listResult.status, 'ERROR'); assert.equal(listResult.code, 'RECOVERY_FENCED');
    assert.equal(replayResult.status, 'ERROR'); assert.equal(replayResult.code, 'RECOVERY_FENCED');
    assert.equal(pushResult.status, 'ERROR'); assert.equal(pushResult.code, 'INVALID_CANONICAL_VALUE');
    assert.equal(pushed, 0); assert.equal(detail.outcome.securityProjectionUnchanged, true); assert.equal(detail.outcome.pending, null);
  });

  await runCase('nonlocal mode rejects metadata protocol and uses normal prepare/finalize', 'nonlocal', async (ctx, detail) => {
    const task = await enqueue(ctx), snapshot = await projection(ctx), before = anchorAudit(ctx).length;
    const forbidden = await attempt(() => ctx.coord.call('metadata.verify', { ...ctx.scope, viewId: randomUUID(), phase: 'begin',
      action: 'scheduler.inspect', target: task, beforeHash: digest(snapshot) }));
    assert.equal(forbidden.status, 'ERROR'); assert.equal(forbidden.code, 'LOCAL_METADATA_ONLY');
    const startSeq = Number(ctx.services.anchor.db.prepare('SELECT coalesce(max(seq),0) n FROM batches').get().n);
    const read = await ctx.scheduler.inspect(ctx.data.owner, task);
    const actions = ctx.services.anchor.db.prepare('SELECT payload FROM batches WHERE seq>? ORDER BY seq').all(startSeq)
      .map(row => JSON.parse(row.payload).action);
    const a = await witnessAuthority(ctx);
    detail.outcome = { directMetadata: safe(forbidden), readStatus: read.status, actions, pending: a.pending?.id ?? null,
      auditCountUnchanged: anchorAudit(ctx).length === before, scope: 'cloud-mode routing over real SQLite; PostgreSQL not exercised' };
    assert.equal(read.status, 'QUEUED'); assert.deepEqual(actions, ['prepare', 'finalize']);
    assert.equal(detail.outcome.auditCountUnchanged, true); assert.equal(detail.outcome.pending, null);
  }, { mode: 'cloud' });
} catch (error) {
  results.push({ name: 'runner setup failure', status: 'FAIL', error: String(error.stack ?? error), code: error.code ?? null });
  console.error(`FAIL runner setup: ${error.stack ?? error}`);
} finally {
  const sourceEnd = await sourceHashes();
  const changedDuringRun = sources.filter(path => sourceStart?.[path] !== sourceEnd[path]);
  if (changedDuringRun.length) results.push({ name: 'source version remained unchanged during run', status: 'FAIL', error: changedDuringRun.join(', ') });
  await mkdir(root, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({ test: 'P1.3.15-R2 local metadata boundaries, real SQLite and TLS W/H', runId,
    recordedAt: new Date().toISOString(), node: process.version, fixtureRoot: root,
    isolation: 'TEST_ONLY_SAME_HOST_W_H_NOT_PHYSICAL_INDEPENDENCE', sourceStart, sourceEnd, changedDuringRun,
    scope: 'events.push is closed/unimplemented for this path and realtime streaming is not verified; nonlocal routing uses SQLite, not PG.',
    passed: results.filter(item => item.status === 'PASS').length, failed: results.filter(item => item.status === 'FAIL').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(item => item.status !== 'PASS')) process.exitCode = 1;
