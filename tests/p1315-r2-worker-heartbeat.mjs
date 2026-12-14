import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { newSchedulerDatabase } from './fixtures/p1315-r2-scheduler.mjs';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore } from '../packages/scheduler/src/stores.ts';
import { recoveryStore, recoveryCommands } from '../packages/scheduler/src/recovery-store.ts';
import { dispatch } from '../packages/scheduler/src/dispatch.ts';
import { sendExternal } from '../packages/scheduler/external.mjs';
import { checked, digest, publicKey, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startWitnessService } from '../services/recovery-witness/server.mjs';
import { startEffectTarget } from '../services/recovery-witness/effect-target.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runId = randomUUID();
const root = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'env-r1', 'tmp', 'evidence', runId);
const evidencePath = join(root, 'worker-heartbeat-results.json');
const workerPath = join(workspace, 'packages', 'scheduler', 'worker.mjs');
const sourcePaths = [
  'tests/p1315-r2-worker-heartbeat.mjs', 'tests/fixtures/p1315-r2-scheduler.mjs',
  'packages/scheduler/worker.mjs', 'packages/scheduler/native-integrity.mjs', 'packages/scheduler/external.mjs',
  'packages/scheduler/src/engine.ts', 'packages/scheduler/src/dispatch.ts', 'packages/scheduler/src/stores.ts',
  'packages/scheduler/src/recovery-store.ts', 'packages/scheduler/src/sqlite-schema.ts', 'packages/scheduler/src/control-schema.ts',
  'packages/scheduler/src/consistency-schema.ts', 'packages/scheduler/src/checkpoint-schema.ts',
  'packages/scheduler/src/security-schema.ts', 'packages/scheduler/src/event-schema.ts',
  'packages/recovery-witness/protocol.mjs', 'packages/recovery-witness/before-acceptance.mjs',
  'services/recovery-witness/server.mjs', 'services/recovery-witness/ledger.mjs', 'services/recovery-witness/model.mjs',
  'services/recovery-witness/schema.sql', 'services/recovery-witness/effect-target.mjs',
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
ca_key=ec.generate_private_key(ec.SECP256R1());name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY worker heartbeat CA')])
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
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitUntil(predicate, timeoutMs, message) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) { if (predicate()) return; await sleep(30); }
  throw new Error(message);
}
function bounded(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function postBytes(url, ca, body) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', agent: false, ca, rejectUnauthorized: true, minVersion: 'TLSv1.3', timeout: 6000,
      headers: { 'content-type': 'application/json', 'content-length': body.length } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.once('timeout', () => req.destroy(new Error('RELAY_TARGET_TIMEOUT'))); req.once('error', reject); req.end(body);
  });
}
async function startRelay(ctx) {
  const ca = await readFile(join(ctx.dir, 'test-ca.pem'));
  const held = deferred(), release = deferred();
  let delayActive = false, timer, holdAt, releasedAt, verified;
  const server = createServer({ key: await readFile(join(ctx.dir, 'target-tls-key.pem')),
    cert: await readFile(join(ctx.dir, 'target-tls-cert.pem')), minVersion: 'TLSv1.3' }, async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks), original = JSON.parse(body.toString('utf8')).value;
      const upstream = await postBytes(ctx.targetEndpoint, ca, body);
      if (original.action === 'effect.accept' && !delayActive) {
        delayActive = true;
        const envelope = JSON.parse(upstream.body.toString('utf8'));
        const reply = checked(envelope, publicKey(ctx.keys.target.publicKey));
        assert.equal(upstream.status, 200); assert.equal(reply.ok, true);
        assert.equal(reply.audience, original.principal); assert.equal(reply.requestNonce, original.nonce);
        assert.equal(reply.commandId, original.commandId); assert.equal(reply.requestDigest, digest(original));
        verified = { signatureVerified: true, requestBindingVerified: true,
          state: reply.body.state, operationId: reply.body.operationId, http: upstream.status };
        holdAt = performance.now();
        timer = setTimeout(() => release.resolve(), 9000);
        held.resolve(verified);
        await bounded(release.promise, 12000, 'RELAY_RELEASE_TIMEOUT');
        releasedAt = performance.now();
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json', 'content-length': upstream.body.length });
      res.end(upstream.body);
    } catch (error) {
      held.reject(error);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { origin: `https://127.0.0.1:${server.address().port}`, held: held.promise,
    release() { if (timer) clearTimeout(timer); release.resolve(); },
    get holdAt() { return holdAt; }, get releasedAt() { return releasedAt; }, get verified() { return verified; },
    async close() { if (timer) clearTimeout(timer); release.resolve(); await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }); },
  };
}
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
  ctx.realm = `TEST-WORKER-BEAT-${randomUUID()}`;
  ctx.scope = { authority: ctx.data.authority, owner: ctx.data.owner, device: 'device-test', recoveryEpoch: 1 };
  const cfg = kind => ({ kind: kind === 'witness' ? 'witness' : 'anchor', realmId: ctx.realm, audience: `${kind}-${randomUUID()}`,
    database: join(ctx.dir, `${kind}.sqlite`), privateKeyPath: ctx.keys[kind].privateKeyPath,
    tlsKeyPath: join(ctx.dir, `${kind}-tls-key.pem`), tlsCertPath: join(ctx.dir, `${kind}-tls-cert.pem`),
    recoveryArchiveDirectory: ctx.dir, newRealmInitialization: true, port: 0, bind: '127.0.0.1' });
  const peer = (id, key, roles, extra = {}) => ({ id, publicKey: ctx.keys[key].publicKey, roles, ...extra });
  ctx.anchorConfig = { ...cfg('anchor'), identities: [peer('anchor-writer', 'anchorWriter', ['anchor-writer'])] };
  ctx.services.anchor = await startWitnessService(ctx.anchorConfig, true);
  ctx.anchorConfig.port = ctx.services.anchor.address.port;
  const clientConfig = (kind, principal, key) => ({ endpoint: `https://127.0.0.1:${ctx[`${kind}Config`].port}/`,
    audience: ctx[`${kind}Config`].audience, principal, privateKeyPath: ctx.keys[key].privateKeyPath,
    serverPublicKey: ctx.keys[kind].publicKey, caPath: join(ctx.dir, 'test-ca.pem'), timeoutMs: 5000 });
  const coord = peer('coordinator', 'coordinator', ['coordinator'], { authority: ctx.scope.authority, owner: ctx.scope.owner, device: ctx.scope.device });
  ctx.witnessConfig = { ...cfg('witness'), anchor: clientConfig('anchor', 'anchor-writer', 'anchorWriter'),
    identities: [peer('control', 'control', ['control']), coord, peer('target', 'target', ['target'])] };
  ctx.services.witness = await startWitnessService(ctx.witnessConfig, true);
  ctx.witnessConfig.port = ctx.services.witness.address.port;
  ctx.control = new WitnessClient(clientConfig('witness', 'control', 'control'));
  ctx.coordinator = new WitnessClient(clientConfig('witness', 'coordinator', 'coordinator'));
  await ctx.control.call('bootstrap', { ...ctx.scope, mode: 'local', snapshot: ctx.data.snapshot });
  ctx.targetAudience = `target-${randomUUID()}`;
  ctx.target = await startEffectTarget({ database: join(ctx.dir, 'target.sqlite'), privateKeyPath: ctx.keys.target.privateKeyPath,
    tlsKeyPath: join(ctx.dir, 'target-tls-key.pem'), tlsCertPath: join(ctx.dir, 'target-tls-cert.pem'),
    port: 0, bind: '127.0.0.1', audience: ctx.targetAudience, identities: [coord, peer('control', 'control', ['control'])],
    witness: clientConfig('witness', 'target', 'target') });
  ctx.targetEndpoint = `https://127.0.0.1:${ctx.target.address.port}/`;
  ctx.relay = await startRelay(ctx);
  ctx.config = { ...clientConfig('witness', 'coordinator', 'coordinator'), ...ctx.scope, mode: 'local', witnessId: randomUUID(),
    intents: {}, effectTarget: { ...clientConfig('witness', 'coordinator', 'coordinator'), endpoint: `${ctx.relay.origin}/`,
      audience: ctx.targetAudience, serverPublicKey: ctx.keys.target.publicKey, timeoutMs: 18000 } };
  ctx.configPath = join(ctx.dir, 'client-config.json');
  ctx.engine = recoveryCommands(new Scheduler(recoveryStore(sqliteStore(ctx.data.db), ctx.data.authority, ctx.config),
    { authority: ctx.data.authority, mode: 'local', leaseMs: 6000, heartbeatMs: 6000 }), 'scheduler', ctx.config);
  ctx.taskId = randomUUID(); ctx.workerId = randomUUID();
  const input = `TEST ONLY slow external ${randomUUID()}`, businessRoot = `worker-beat-${randomUUID()}`, decisionId = randomUUID();
  await ctx.engine.enqueue(ctx.data.owner, ctx.taskId, 'verify', input);
  await ctx.control.call('decision.authorize', { ...ctx.scope, decisionId, businessRoot,
    payloadHash: sha(input), target: ctx.relay.origin, budget: 1 });
  const intent = await ctx.coordinator.call('intent.register', { ...ctx.scope, decisionId });
  ctx.config.intents[businessRoot] = intent.intentId;
  await writeFile(ctx.configPath, JSON.stringify(ctx.config), { mode: 0o600 });
  await ctx.engine.setPolicy(ctx.data.owner, ctx.taskId, { budget: 1, provider: ctx.relay.origin, businessRoot,
    witnessId: ctx.config.witnessId, approvalHash: intent.approvalHash, approvalUntil: Date.now() + 120000 });
  ctx.enrollment = await ctx.engine.authorize(ctx.workerId, ctx.data.owner, ['verify', 'external']);
  ctx.previousEnv = { DULI_RECOVERY_CLIENT_CONFIG: process.env.DULI_RECOVERY_CLIENT_CONFIG, DULI_EFFECT_ENDPOINT: process.env.DULI_EFFECT_ENDPOINT };
  process.env.DULI_RECOVERY_CLIENT_CONFIG = ctx.configPath;
  process.env.DULI_EFFECT_ENDPOINT = ctx.relay.origin;
}
function startWorker(ctx, options = {}) {
  ctx.events = []; ctx.heartbeatInflight = new Set(); ctx.maxHeartbeatInflight = 0;
  ctx.drainHeld = deferred(); ctx.releaseDrain = deferred(); ctx.externalFinished = deferred();
  ctx.abort = new AbortController();
  ctx.child = fork(workerPath, [], { execArgv: [], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  ctx.stderrBytes = 0; ctx.child.stdout.on('data', () => {}); ctx.child.stderr.on('data', b => { ctx.stderrBytes += b.length; });
  ctx.childExited = new Promise((resolve, reject) => { ctx.child.once('error', reject); ctx.child.once('exit', (code, signal) => resolve({ code, signal, at: performance.now() })); });
  const invoke = (op, ...args) => dispatch(ctx.engine, { op, args });
  ctx.child.on('message', message => {
    if (message.controlAck) { ctx.controlAckAt = performance.now(); return; }
    if (message.finished) { ctx.finished = { processed: message.processed, at: performance.now() }; return; }
    if (!message.op) return;
    const event = { op: message.op, id: message.id, receivedAt: performance.now(), resolvedAt: null, repliedAt: null, ok: null, code: null };
    ctx.events.push(event);
    if (['beat', 'renew'].includes(message.op)) {
      ctx.heartbeatInflight.add(message.id);
      ctx.maxHeartbeatInflight = Math.max(ctx.maxHeartbeatInflight, ctx.heartbeatInflight.size);
    }
    void (async () => {
      try {
        let value;
        if (message.op === 'external') {
          ctx.externalPromise = sendExternal(invoke, ctx.data.owner, message.args[0], message.args[1], ctx.abort.signal);
          value = await ctx.externalPromise;
          ctx.externalResult = { state: value.state, reason: value.reason ?? null };
          if (value.state !== 'CONFIRMED_SUCCESS') {
            const error = new Error(value.reason ?? 'EXTERNAL_RESULT_UNKNOWN');
            error.code = value.reason ?? 'EXTERNAL_RESULT_UNKNOWN';
            throw error;
          }
        } else value = await invoke(message.op, ...message.args);
        event.resolvedAt = performance.now(); event.ok = true;
        if (message.op === 'claim' && value) ctx.ticket = value;
        if (options.holdRenew && message.op === 'renew' && ctx.relay.holdAt &&
            event.receivedAt - ctx.relay.holdAt >= 6200 && !ctx.holdUsed) {
          ctx.holdUsed = true; ctx.drainHeld.resolve({ id: message.id, resolvedAt: event.resolvedAt });
          await bounded(ctx.releaseDrain.promise, 12000, 'DRAIN_RELEASE_TIMEOUT');
        }
        if (ctx.child.connected) { ctx.child.send({ reply: message.id, ok: true, value }); event.repliedAt = performance.now(); }
        if (message.op === 'external') { ctx.externalReplyAt = event.repliedAt; ctx.externalFinished.resolve(ctx.externalResult); }
      } catch (error) {
        event.resolvedAt = performance.now(); event.ok = false;
        event.code = /^[A-Z][A-Z0-9_]{0,90}$/.test(error?.code ?? error?.message ?? '') ? (error.code ?? error.message) : 'BROKER_ERROR';
        if (ctx.child.connected) { ctx.child.send({ reply: message.id, ok: false }); event.repliedAt = performance.now(); }
        if (message.op === 'external') ctx.externalFinished.resolve({ state: 'ERROR', reason: event.code });
      } finally {
        if (['beat', 'renew'].includes(message.op)) ctx.heartbeatInflight.delete(message.id);
      }
    })();
  });
  ctx.child.send({ start: true, worker: ctx.workerId, secret: ctx.enrollment, once: true, idempotent: true, checkpoints: true, external: true });
}
function timeline(ctx) {
  const base = ctx.relay.holdAt ?? 0;
  return ctx.events.map(event => ({ op: event.op, id: event.id, receivedMsFromHold: Math.round(event.receivedAt - base),
    resolvedMsFromHold: event.resolvedAt === null ? null : Math.round(event.resolvedAt - base),
    repliedMsFromHold: event.repliedAt === null ? null : Math.round(event.repliedAt - base), ok: event.ok, code: event.code }));
}
async function cleanup(ctx) {
  ctx.releaseDrain?.resolve(); ctx.relay?.release();
  if (ctx.child && ctx.child.exitCode === null && ctx.child.signalCode === null) {
    ctx.child.kill(); try { await bounded(ctx.childExited, 4000, 'WORKER_TERMINATION_TIMEOUT'); } catch { }
  }
  if (ctx.externalPromise) try { await bounded(ctx.externalPromise, 8000, 'EXTERNAL_DRAIN_TIMEOUT'); } catch { }
  await ctx.relay?.close(); await ctx.target?.close();
  ctx.data?.close();
  for (const kind of ['witness', 'anchor']) await ctx.services?.[kind]?.close();
  if (ctx.previousEnv) for (const key of Object.keys(ctx.previousEnv)) {
    if (ctx.previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = ctx.previousEnv[key];
  }
}
async function runCase(name, label, fn) {
  const ctx = {}, detail = {};
  let failure;
  try { await setup(ctx, label); await fn(ctx, detail); } catch (error) { failure = error; }
  finally { try { await cleanup(ctx); } catch (error) { failure ??= error; } }
  if (ctx.events) { detail.workerEvents = timeline(ctx); detail.maxHeartbeatInflight = ctx.maxHeartbeatInflight; detail.workerStderrBytes = ctx.stderrBytes; }
  const result = { name, status: failure ? 'FAIL' : 'PASS', fixtureRoot: ctx.dir ?? null, detail };
  if (failure) { result.code = failure.code ?? null; result.error = String(failure.stack ?? failure); console.error(`FAIL ${name}: ${failure.stack ?? failure}`); }
  else console.log(`PASS ${name}`);
  results.push(result);
}

try {
  await mkdir(root, { recursive: true });
  sourceStart = await hashSources();
  const workerHash = sha(await readFile(workerPath));
  const { FIXED_WORKER_SHA256 } = await import('../packages/scheduler/native-integrity.mjs');
  assert.equal(workerHash, FIXED_WORKER_SHA256, 'fixed worker must match native-integrity pinned hash');

  await runCase('signed 9s E response keeps 6s lease alive and drains heartbeat before complete', 'slow-success', async (ctx, detail) => {
    startWorker(ctx, { holdRenew: true });
    detail.targetResponse = await bounded(ctx.relay.held, 20000, 'SIGNED_TARGET_RESPONSE_NOT_REACHED');
    const held = await bounded(ctx.drainHeld.promise, 11000, 'HEARTBEAT_RENEW_NOT_HELD');
    await bounded(ctx.externalFinished.promise, 13000, 'EXTERNAL_RESPONSE_NOT_FINISHED');
    await sleep(500);
    detail.completeBeforeDrainReleased = ctx.events.some(event => event.op === 'complete');
    detail.drainHeldAtMs = Math.round(held.resolvedAt - ctx.relay.holdAt);
    detail.externalReplyAtMs = Math.round(ctx.externalReplyAt - ctx.relay.holdAt);
    const drainReleasedAt = performance.now();
    detail.heartbeatReplyReleasedAtMs = Math.round(drainReleasedAt - ctx.relay.holdAt);
    ctx.releaseDrain.resolve();
    detail.childExit = await bounded(ctx.childExited, 12000, 'WORKER_DID_NOT_FINISH');
    const state = await ctx.engine.inspect(ctx.data.owner, ctx.taskId);
    const heldDuration = ctx.relay.releasedAt - ctx.relay.holdAt;
    const during = ctx.events.filter(event => event.receivedAt >= ctx.relay.holdAt && event.receivedAt <= ctx.relay.releasedAt && event.ok);
    const beats = during.filter(event => event.op === 'beat');
    const renews = during.filter(event => event.op === 'renew');
    const periodic = ctx.events.filter(event => ['beat', 'renew'].includes(event.op) &&
      event.receivedAt <= ctx.relay.releasedAt && (event.repliedAt === null || event.repliedAt >= ctx.relay.holdAt));
    const maximumPeriodicInflight = Math.max(0, ...periodic.map(event => periodic.filter(other =>
      other.receivedAt <= event.receivedAt && (other.repliedAt === null || other.repliedAt > event.receivedAt)).length));
    detail.heldDurationMs = Math.round(heldDuration);
    detail.heartbeatDuringHold = { beats: beats.length, renews: renews.length, maxInflight: maximumPeriodicInflight,
      latestBeatMs: beats.length ? Math.round(beats.at(-1).receivedAt - ctx.relay.holdAt) : null,
      latestRenewMs: renews.length ? Math.round(renews.at(-1).receivedAt - ctx.relay.holdAt) : null };
    detail.taskStatus = state.status;
    detail.targetEffects = Number(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n);
    detail.targetArrivals = Number(ctx.target.db.prepare('SELECT count(*) n FROM arrivals').get().n);
    const complete = ctx.events.find(event => event.op === 'complete');
    detail.heartbeatAfterComplete = complete ? ctx.events.filter(event => ['beat', 'renew'].includes(event.op) && event.receivedAt > complete.receivedAt).map(event => event.op) : [];
    const wstate = await ctx.control.call('inspect', {});
    const authority = Object.values(wstate.authorities).find(item => item.owner === ctx.data.owner);
    detail.witnessPending = authority.pending;
    assert.equal(detail.completeBeforeDrainReleased, false);
    assert.ok(heldDuration >= 8000 && heldDuration <= 10500);
    assert.ok(beats.length >= 3 && renews.length >= 3);
    assert.ok(beats.some(event => event.receivedAt - ctx.relay.holdAt >= 6000));
    assert.ok(renews.some(event => event.receivedAt - ctx.relay.holdAt >= 6000));
    assert.equal(maximumPeriodicInflight, 1);
    assert.equal(detail.childExit.code, 0);
    assert.equal(detail.taskStatus, 'SUCCEEDED');
    assert.equal(detail.targetEffects, 1);
    assert.equal(detail.targetArrivals, 1);
    assert.ok(complete && complete.receivedAt >= drainReleasedAt);
    assert.deepEqual(detail.heartbeatAfterComplete, []);
    assert.equal(detail.witnessPending, null);
  });

  async function signalCase(ctx, detail, signal) {
    startWorker(ctx);
    detail.targetResponse = await bounded(ctx.relay.held, 20000, 'SIGNED_TARGET_RESPONSE_NOT_REACHED');
    await waitUntil(() => ctx.events.some(event => event.op === 'renew' && event.repliedAt !== null && event.receivedAt >= ctx.relay.holdAt) && ctx.heartbeatInflight.size === 0,
      6000, 'NO_COMPLETED_HEARTBEAT_BEFORE_SIGNAL');
    detail.targetEffectsAtSignal = Number(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n);
    detail.targetArrivalsAtSignal = Number(ctx.target.db.prepare('SELECT count(*) n FROM arrivals').get().n);
    const signalAt = performance.now();
    ctx.child.send(signal === 'control' ? { control: 'cancel' } : { stop: true });
    if (signal === 'control') {
      detail.childExit = await bounded(ctx.childExited, 7000, 'CONTROL_DID_NOT_STOP_WORKER');
      ctx.relay.release();
    } else {
      await sleep(1500);
      ctx.relay.release();
      detail.childExit = await bounded(ctx.childExited, 10000, 'STOP_DID_NOT_STOP_WORKER');
    }
    await bounded(ctx.externalFinished.promise, 10000, 'EXTERNAL_DID_NOT_DRAIN');
    await sleep(300);
    detail.signal = signal; detail.signalMsFromHold = Math.round(signalAt - ctx.relay.holdAt);
    detail.controlAck = Boolean(ctx.controlAckAt);
    detail.workerRequestsAfterSignal = ctx.events.filter(event => event.receivedAt > signalAt &&
      ['external', 'beat', 'renew', 'validate', 'claim', 'complete', 'recovery:load', 'recovery:write'].includes(event.op)).map(event => event.op);
    detail.targetEffectsAfterSignal = Number(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n);
    detail.targetArrivalsAfterSignal = Number(ctx.target.db.prepare('SELECT count(*) n FROM arrivals').get().n);
    if (signal === 'control') { assert.equal(detail.childExit.code, 0); assert.equal(detail.controlAck, true); }
    else { assert.ok(Number.isInteger(detail.childExit.code)); assert.equal(detail.childExit.signal, null); }
    assert.deepEqual(detail.workerRequestsAfterSignal, []);
    assert.equal(detail.targetEffectsAtSignal, 1);
    assert.equal(detail.targetEffectsAfterSignal, 1);
    assert.equal(detail.targetArrivalsAfterSignal, detail.targetArrivalsAtSignal);
  }
  await runCase('cancel control stops new worker tool and lease calls', 'control-cancel', (ctx, detail) => signalCase(ctx, detail, 'control'));
  await runCase('stop signal stops new worker tool and lease calls', 'stop-signal', (ctx, detail) => signalCase(ctx, detail, 'stop'));
} catch (error) {
  results.push({ name: 'runner setup or pinned worker verification', status: 'FAIL', error: String(error.stack ?? error), code: error.code ?? null });
  console.error(`FAIL runner setup: ${error.stack ?? error}`);
} finally {
  const sourceEnd = await hashSources();
  const changedDuringRun = sourcePaths.filter(path => sourceStart?.[path] !== sourceEnd[path]);
  if (changedDuringRun.length) results.push({ name: 'source version remained unchanged during run', status: 'FAIL', error: changedDuringRun.join(', ') });
  await mkdir(root, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 fixed worker heartbeat, drain and control', runId, recordedAt: new Date().toISOString(), node: process.version,
    fixtureRoot: root, sourceStart, sourceEnd, changedDuringRun,
    scope: 'Actual fixed worker process, isolated SQLite, real W/H HTTPS and signed synthetic E via transparent delayed TLS relay; no VM or independent physical hosts.',
    passed: results.filter(item => item.status === 'PASS').length, failed: results.filter(item => item.status === 'FAIL').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(item => item.status !== 'PASS')) process.exitCode = 1;
