import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { newSchedulerDatabase } from './fixtures/p1315-r2-scheduler.mjs';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore } from '../packages/scheduler/src/stores.ts';
import { recoveryStore, recoveryCommands } from '../packages/scheduler/src/recovery-store.ts';
import { canonical, checked, digest, privateKey, publicKey, signed, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startWitnessService } from '../services/recovery-witness/server.mjs';
import { startEffectTarget } from '../services/recovery-witness/effect-target.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const self = fileURLToPath(import.meta.url);
const sourcePaths = [
  'tests/p1315-r2-http-lifecycle.mjs', 'tests/fixtures/p1315-r2-scheduler.mjs',
  'packages/recovery-witness/protocol.mjs', 'packages/recovery-witness/before-acceptance.mjs',
  'services/recovery-witness/server.mjs', 'services/recovery-witness/effect-target.mjs',
  'services/recovery-witness/ledger.mjs', 'services/recovery-witness/model.mjs', 'services/recovery-witness/schema.sql',
  'packages/scheduler/src/engine.ts', 'packages/scheduler/src/stores.ts', 'packages/scheduler/src/recovery-store.ts',
  'packages/scheduler/src/metadata-sql.ts', 'packages/scheduler/src/sqlite-schema.ts', 'packages/scheduler/src/control-schema.ts',
  'packages/scheduler/src/consistency-schema.ts', 'packages/scheduler/src/checkpoint-schema.ts',
  'packages/scheduler/src/security-schema.ts', 'packages/scheduler/src/event-schema.ts',
  'apps/zhiheng/server/modules/assets/local.ts',
];
const sha = value => createHash('sha256').update(value).digest('hex');
const hashSources = async () => Object.fromEntries(await Promise.all(sourcePaths.map(async path => [path, sha(await readFile(join(workspace, path)))])));
const redact = value => String(value).replace(/\b[a-f0-9]{64}\b/gi, '[REDACTED_64_HEX]').replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function bounded(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const certProgram = String.raw`
from pathlib import Path
from datetime import datetime,timezone,timedelta
import ipaddress,sys
from cryptography import x509
from cryptography.x509.oid import NameOID,ExtendedKeyUsageOID
from cryptography.hazmat.primitives import hashes,serialization
from cryptography.hazmat.primitives.asymmetric import ec
root=Path(sys.argv[1]);now=datetime.now(timezone.utc)
ca_key=ec.generate_private_key(ec.SECP256R1());name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY HTTP lifecycle CA')])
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
async function postBytes(url, ca, body) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', agent: false, ca, rejectUnauthorized: true, minVersion: 'TLSv1.3', timeout: 7000,
      headers: { 'content-type': 'application/json', 'content-length': body.length } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.once('timeout', () => req.destroy(new Error('RELAY_UPSTREAM_TIMEOUT'))); req.once('error', reject); req.end(body);
  });
}
async function startRelay(ctx, kind) {
  const ca = await readFile(join(ctx.dir, 'test-ca.pem'));
  let armed;
  const held = new Set(), upstreamUrl = `https://127.0.0.1:${ctx.configs[kind].port}/`;
  const server = createServer({ key: await readFile(join(ctx.dir, `${kind}-tls-key.pem`)),
    cert: await readFile(join(ctx.dir, `${kind}-tls-cert.pem`)), minVersion: 'TLSv1.3' }, async (req, res) => {
    let gate;
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks), original = JSON.parse(body.toString('utf8')).value;
      if (armed && original.action === armed.action) { gate = armed; armed = undefined; held.add(gate); }
      const upstream = await postBytes(upstreamUrl, ca, body);
      if (gate) {
        const envelope = JSON.parse(upstream.body.toString('utf8'));
        const reply = checked(envelope, publicKey(ctx.keys[kind].publicKey));
        assert.equal(upstream.status, 200); assert.equal(reply.ok, true);
        assert.equal(reply.audience, original.principal); assert.equal(reply.requestNonce, original.nonce);
        assert.equal(reply.commandId, original.commandId); assert.equal(reply.requestDigest, digest(original));
        gate.arrived.resolve({ signatureVerified: true, requestBindingVerified: true, upstreamAction: original.action,
          signedResponseSha256: sha(upstream.body), upstreamStatus: upstream.status });
        await bounded(gate.released.promise, 10000, 'RELAY_RELEASE_TIMEOUT');
        held.delete(gate);
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json', 'content-length': upstream.body.length });
      res.end(upstream.body);
    } catch (error) {
      if (gate) { held.delete(gate); gate.arrived.reject(error); }
      if (!res.headersSent) res.writeHead(502); res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { endpoint: `https://127.0.0.1:${server.address().port}/`,
    arm(action) {
      if (armed) throw new Error('RELAY_ALREADY_ARMED');
      const gate = { action, arrived: deferred(), released: deferred() };
      armed = gate; return gate;
    },
    async close() {
      if (armed) { armed.released.resolve(); armed = undefined; }
      for (const gate of held) gate.released.resolve();
      await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    },
  };
}
async function setup(ctx, root, label) {
  ctx.dir = join(root, label); await mkdir(ctx.dir, { recursive: true });
  execFileSync('python', ['-c', certProgram, ctx.dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  ctx.keys = {}; ctx.services = {}; ctx.relays = {};
  for (const key of ['anchor', 'witness', 'target', 'anchorWriter', 'control', 'coordinator']) {
    const pair = generateKeyPairSync('ed25519'), path = join(ctx.dir, `${key}-signing-key.pem`);
    await writeFile(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    ctx.keys[key] = { privateKeyPath: path, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  }
  ctx.data = await newSchedulerDatabase(join(ctx.dir, 'scheduler'));
  ctx.realm = `TEST-HTTP-LIFECYCLE-${randomUUID()}`;
  ctx.scope = { authority: ctx.data.authority, owner: ctx.data.owner, device: 'device-test', recoveryEpoch: 1 };
  const config = kind => ({ kind: kind === 'witness' ? 'witness' : 'anchor', realmId: ctx.realm,
    audience: `${kind}-${randomUUID()}`, database: join(ctx.dir, `${kind}.sqlite`), recoveryArchiveDirectory: ctx.dir,
    privateKeyPath: ctx.keys[kind].privateKeyPath, tlsKeyPath: join(ctx.dir, `${kind}-tls-key.pem`),
    tlsCertPath: join(ctx.dir, `${kind}-tls-cert.pem`), newRealmInitialization: true, port: 0, bind: '127.0.0.1' });
  const peer = (id, key, roles, extra = {}) => ({ id, publicKey: ctx.keys[key].publicKey, roles, ...extra });
  ctx.configs = {};
  ctx.configs.anchor = { ...config('anchor'), identities: [peer('anchor-writer', 'anchorWriter', ['anchor-writer'])] };
  ctx.services.anchor = await startWitnessService(ctx.configs.anchor, true); ctx.configs.anchor.port = ctx.services.anchor.address.port;
  const clientConfig = (kind, principal, key, endpoint) => ({ endpoint: endpoint ?? `https://127.0.0.1:${ctx.configs[kind].port}/`,
    audience: ctx.configs[kind].audience, principal, privateKeyPath: ctx.keys[key].privateKeyPath,
    serverPublicKey: ctx.keys[kind].publicKey, caPath: join(ctx.dir, 'test-ca.pem'), timeoutMs: 5000 });
  ctx.relays.anchor = await startRelay(ctx, 'anchor');
  const coordinator = peer('coordinator', 'coordinator', ['coordinator'], { authority: ctx.scope.authority, owner: ctx.scope.owner, device: ctx.scope.device });
  ctx.configs.witness = { ...config('witness'), anchor: clientConfig('anchor', 'anchor-writer', 'anchorWriter', ctx.relays.anchor.endpoint),
    identities: [peer('control', 'control', ['control']), coordinator, peer('target', 'target', ['target'])] };
  ctx.services.witness = await startWitnessService(ctx.configs.witness, true); ctx.configs.witness.port = ctx.services.witness.address.port;
  ctx.adminConfig = clientConfig('witness', 'control', 'control');
  ctx.coordConfig = clientConfig('witness', 'coordinator', 'coordinator');
  ctx.admin = new WitnessClient(ctx.adminConfig); ctx.coord = new WitnessClient(ctx.coordConfig);
  await ctx.admin.call('bootstrap', { ...ctx.scope, mode: 'local', snapshot: ctx.data.snapshot });
  ctx.relays.witness = await startRelay(ctx, 'witness');
  ctx.targetAudience = `target-${randomUUID()}`;
  ctx.targetPath = join(ctx.dir, 'target.sqlite');
  ctx.target = await startEffectTarget({ database: ctx.targetPath, privateKeyPath: ctx.keys.target.privateKeyPath,
    tlsKeyPath: join(ctx.dir, 'target-tls-key.pem'), tlsCertPath: join(ctx.dir, 'target-tls-cert.pem'),
    port: 0, bind: '127.0.0.1', audience: ctx.targetAudience, identities: [coordinator, peer('control', 'control', ['control'])],
    witness: clientConfig('witness', 'target', 'target', ctx.relays.witness.endpoint) });
  ctx.targetEndpoint = `https://127.0.0.1:${ctx.target.address.port}/`;
  ctx.targetControlConfig = { ...ctx.adminConfig, endpoint: ctx.targetEndpoint, audience: ctx.targetAudience, serverPublicKey: ctx.keys.target.publicKey };
  ctx.targetCoordConfig = { ...ctx.coordConfig, endpoint: ctx.targetEndpoint, audience: ctx.targetAudience, serverPublicKey: ctx.keys.target.publicKey };
  ctx.targetControl = new WitnessClient(ctx.targetControlConfig); ctx.targetCoord = new WitnessClient(ctx.targetCoordConfig);
  const recoveryConfig = { ...ctx.coordConfig, ...ctx.scope, mode: 'local' };
  ctx.scheduler = recoveryCommands(new Scheduler(recoveryStore(sqliteStore(ctx.data.db), ctx.data.authority, recoveryConfig),
    { authority: ctx.data.authority, mode: 'local', leaseMs: 120000, heartbeatMs: 120000 }), 'scheduler', recoveryConfig);
}
async function prepareRealEffect(ctx) {
  const taskId = randomUUID(), workerId = randomUUID(), decisionId = randomUUID(), witnessId = randomUUID();
  const input = `TEST ONLY HTTP lifecycle ${randomUUID()}`, businessRoot = `http-${randomUUID()}`;
  const endpoint = ctx.targetEndpoint.replace(/\/$/, '');
  await ctx.scheduler.enqueue(ctx.data.owner, taskId, 'verify', input);
  await ctx.admin.call('decision.authorize', { ...ctx.scope, decisionId, businessRoot, payloadHash: sha(input), target: endpoint, budget: 1 });
  const intent = await ctx.coord.call('intent.register', { ...ctx.scope, decisionId });
  await ctx.scheduler.setPolicy(ctx.data.owner, taskId, { budget: 1, provider: endpoint, businessRoot, witnessId,
    approvalHash: intent.approvalHash, approvalUntil: Date.now() + 120000 });
  const enrollment = await ctx.scheduler.authorize(workerId, ctx.data.owner, ['verify', 'external']);
  const session = await ctx.scheduler.register(workerId, enrollment);
  const ticket = await ctx.scheduler.claim(session, randomUUID(), undefined, taskId);
  assert.ok(ticket && ticket.taskId === taskId);
  const effect = await ctx.scheduler.beginEffect(session, ticket, endpoint, witnessId);
  const body = { ...ctx.scope, taskId, executionId: ticket.executionId, epoch: ticket.epoch, token: ticket.token,
    intentId: intent.intentId, effectKey: effect.key, payloadHash: sha(input), target: endpoint };
  const prepared = await ctx.coord.call('operation.prepare', body);
  assert.equal(prepared.state, 'DISPATCHING');
  return { body, prepared };
}
function signedRequest(config, keyPath, action, body) {
  const value = { v: 1, audience: config.audience, principal: config.principal, nonce: randomUUID(),
    issuedMs: Date.now(), commandId: randomUUID(), action, body };
  return { value, bytes: Buffer.from(canonical(signed(value, privateKey(keyPath)))) };
}
async function rawSigned(ctx, config, key, action, body) {
  const req = signedRequest(config, ctx.keys[key].privateKeyPath, action, body);
  const response = await postBytes(config.endpoint, await readFile(config.caPath), req.bytes);
  const envelope = JSON.parse(response.body.toString('utf8'));
  const value = checked(envelope, publicKey(config.serverPublicKey));
  assert.equal(value.v, 1); assert.equal(value.audience, req.value.principal); assert.equal(value.requestNonce, req.value.nonce);
  assert.equal(value.commandId, req.value.commandId); assert.equal(value.requestDigest, digest(req.value));
  return { request: req.value, status: response.status, envelope, value };
}
function abortableRequest(config, bytes, ca) {
  const done = deferred();
  const req = request(config.endpoint, { method: 'POST', agent: false, ca, rejectUnauthorized: true, minVersion: 'TLSv1.3', timeout: 7000,
    headers: { 'content-type': 'application/json', 'content-length': bytes.length } }, res => {
    const chunks = []; res.on('data', chunk => chunks.push(chunk));
    res.once('end', () => done.resolve({ status: 'RESPONSE', http: res.statusCode }));
    res.once('error', error => done.resolve({ status: 'RESPONSE_ERROR', code: error.code ?? 'ERROR' }));
  });
  req.once('timeout', () => req.destroy(new Error('CLIENT_TEST_TIMEOUT')));
  req.once('error', error => done.resolve({ status: 'ERROR', code: error.code ?? error.message }));
  req.end(bytes);
  return { done: done.promise, abort() { const error = new Error('INTENTIONAL_CLIENT_ABORT'); error.code = 'INTENTIONAL_CLIENT_ABORT'; req.destroy(error); } };
}
async function closeStillWaiting(promise) {
  return Promise.race([promise.then(() => false, () => false), sleep(350).then(() => true)]);
}
async function statsCase(ctx, detail) {
  const effect = await prepareRealEffect(ctx);
  const accepted = await ctx.targetCoord.call('effect.accept', effect.body);
  assert.equal(accepted.state, 'CONFIRMED_SUCCESS'); assert.equal(accepted.operationId, effect.prepared.operationId);
  const first = await rawSigned(ctx, ctx.targetControlConfig, 'control', 'effect.stats', {});
  const second = await rawSigned(ctx, ctx.targetControlConfig, 'control', 'effect.stats', {});
  assert.equal(first.status, 200); assert.equal(first.value.ok, true);
  assert.equal(first.value.body.requests, 1); assert.equal(first.value.body.effects, 1);
  assert.equal(first.value.body.arrivals.length, 1); assert.equal(first.value.body.receipts.length, 1);
  assert.equal(first.value.body.receipts[0].operation_id, accepted.operationId);
  assert.deepEqual(second.value.body, first.value.body);
  await writeFile(join(ctx.dir, 'stats-valid-signed.json'), JSON.stringify({ request: first.request, response: first.envelope }, null, 2));
  const db = new DatabaseSync(ctx.targetPath);
  let original;
  try {
    original = db.prepare('SELECT id,at_ms FROM arrivals ORDER BY id LIMIT 1').get();
    db.prepare('UPDATE arrivals SET at_ms=? WHERE id=?').run(1.5, original.id);
    assert.equal(db.prepare('SELECT at_ms FROM arrivals WHERE id=?').get(original.id).at_ms, 1.5);
  } finally { db.close(); }
  const corrupt = await rawSigned(ctx, ctx.targetControlConfig, 'control', 'effect.stats', {});
  assert.equal(corrupt.status, 409); assert.equal(corrupt.value.ok, false); assert.equal(corrupt.value.code, 'INVALID_CANONICAL_VALUE');
  await writeFile(join(ctx.dir, 'stats-corrupt-signed.json'), JSON.stringify({ request: corrupt.request, response: corrupt.envelope }, null, 2));
  const repeatedError = await rawSigned(ctx, ctx.targetControlConfig, 'control', 'effect.stats', {});
  assert.equal(repeatedError.status, 409); assert.equal(repeatedError.value.code, 'INVALID_CANONICAL_VALUE');
  const repair = new DatabaseSync(ctx.targetPath);
  try {
    assert.equal(Number(repair.prepare('SELECT count(*) n FROM arrivals').get().n), 1);
    repair.prepare('UPDATE arrivals SET at_ms=? WHERE id=?').run(original.at_ms, original.id);
  } finally { repair.close(); }
  const recovered = await rawSigned(ctx, ctx.targetControlConfig, 'control', 'effect.stats', {});
  assert.equal(recovered.status, 200); assert.deepEqual(recovered.value.body, first.value.body);
  detail.stats = { acceptedEffects: first.value.body.effects, arrivalCount: first.value.body.arrivals.length,
    receiptCount: first.value.body.receipts.length, validSignatureAndBinding: true, repeatedStatsUnchanged: true,
    invalidFieldResponse: corrupt.value.code, invalidRepeatedResponse: repeatedError.value.code,
    originalRecordRestoredWithoutDeletion: true, serviceResponsiveAfterError: true };
}
async function witnessCloseCase(ctx, detail) {
  const gate = ctx.relays.anchor.arm('anchor.head');
  const prepared = signedRequest(ctx.adminConfig, ctx.keys.control.privateKeyPath, 'inspect', {});
  const call = abortableRequest(ctx.adminConfig, prepared.bytes, await readFile(ctx.adminConfig.caPath));
  try {
    detail.heldUpstream = await bounded(gate.arrived.promise, 6000, 'ANCHOR_HEAD_NOT_HELD');
    call.abort(); detail.clientDisconnect = await bounded(call.done, 3000, 'CLIENT_ABORT_NOT_OBSERVED');
    assert.equal(detail.clientDisconnect.code, 'INTENTIONAL_CLIENT_ABORT');
    const first = ctx.services.witness.close(), second = ctx.services.witness.close();
    detail.sameClosePromise = first === second;
    assert.equal(detail.sameClosePromise, true);
    detail.closeWaitedWhileHandlerHeld = await closeStillWaiting(first);
    assert.equal(detail.closeWaitedWhileHandlerHeld, true);
    assert.ok(ctx.services.witness.db.prepare('SELECT count(*) n FROM batches').get().n >= 1);
    gate.released.resolve();
    await bounded(first, 6000, 'WITNESS_DRAIN_TIMEOUT');
    await second;
    let closed;
    try { ctx.services.witness.db.prepare('SELECT 1').get(); } catch (error) { closed = error; }
    assert.ok(closed, 'W database must be closed after handler completes');
    const reopened = new DatabaseSync(ctx.configs.witness.database, { readOnly: true });
    try {
      const row = reopened.prepare('SELECT outcome,reason FROM security_audit WHERE command_id=? ORDER BY seq DESC LIMIT 1').get(prepared.value.commandId);
      assert.ok(row); assert.equal(row.outcome, 'ACCEPT');
      detail.postCloseAudit = { outcome: row.outcome, reason: row.reason };
    } finally { reopened.close(); }
    detail.databaseClosedAfterDrain = true; detail.repeatCloseSucceeded = true;
  } finally { gate.released.resolve(); }
}
async function targetCloseCase(ctx, detail) {
  const effect = await prepareRealEffect(ctx);
  const gate = ctx.relays.witness.arm('operation.accept');
  const prepared = signedRequest(ctx.targetCoordConfig, ctx.keys.coordinator.privateKeyPath, 'effect.accept', effect.body);
  const call = abortableRequest(ctx.targetCoordConfig, prepared.bytes, await readFile(ctx.targetCoordConfig.caPath));
  try {
    detail.heldUpstream = await bounded(gate.arrived.promise, 6000, 'WITNESS_ACCEPT_NOT_HELD');
    assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM arrivals').get().n, 1);
    assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n, 0);
    call.abort(); detail.clientDisconnect = await bounded(call.done, 3000, 'CLIENT_ABORT_NOT_OBSERVED');
    assert.equal(detail.clientDisconnect.code, 'INTENTIONAL_CLIENT_ABORT');
    const first = ctx.target.close(), second = ctx.target.close();
    detail.sameClosePromise = first === second;
    assert.equal(detail.sameClosePromise, true);
    detail.closeWaitedWhileHandlerHeld = await closeStillWaiting(first);
    assert.equal(detail.closeWaitedWhileHandlerHeld, true);
    assert.equal(ctx.target.db.prepare('SELECT count(*) n FROM effects').get().n, 0);
    gate.released.resolve();
    await bounded(first, 6000, 'TARGET_DRAIN_TIMEOUT'); await second;
    let closed;
    try { ctx.target.db.prepare('SELECT 1').get(); } catch (error) { closed = error; }
    assert.ok(closed, 'target database must be closed after handler completes');
    const reopened = new DatabaseSync(ctx.targetPath, { readOnly: true });
    try {
      const effects = Number(reopened.prepare('SELECT count(*) n FROM effects').get().n);
      const arrival = reopened.prepare('SELECT outcome FROM arrivals WHERE command_id=?').get(prepared.value.commandId);
      assert.equal(effects, 1); assert.equal(arrival?.outcome, 'CONFIRMED_SUCCESS');
      detail.postClose = { effects, arrivalOutcome: arrival.outcome };
    } finally { reopened.close(); }
    const state = await ctx.admin.call('inspect', {});
    assert.equal(state.operations[effect.prepared.operationId].state, 'CONFIRMED_SUCCESS');
    detail.databaseClosedAfterDrain = true; detail.repeatCloseSucceeded = true;
  } finally { gate.released.resolve(); }
}
async function runChild(name, runId) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(runId)) throw new Error('INVALID_TEST_RUN_ID');
  const root = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'env-r1', 'tmp', 'evidence', runId);
  const ctx = {}, detail = {};
  let failure;
  process.on('uncaughtExceptionMonitor', error => console.error(`PROCESS_FATAL:${error?.code ?? error?.name ?? 'ERROR'}`));
  try {
    await setup(ctx, root, name);
    if (name === 'stats') await statsCase(ctx, detail);
    else if (name === 'witness-close') await witnessCloseCase(ctx, detail);
    else if (name === 'target-close') await targetCloseCase(ctx, detail);
    else throw new Error('UNKNOWN_TEST_CASE');
  } catch (error) { failure = error; }
  finally {
    for (const close of [() => ctx.target?.close(), () => ctx.services?.witness?.close(),
      () => ctx.relays?.witness?.close(), () => ctx.services?.anchor?.close(), () => ctx.relays?.anchor?.close()]) {
      try { await close(); } catch (error) { failure ??= error; }
    }
    try { ctx.data?.close(); } catch (error) { failure ??= error; }
  }
  await mkdir(join(root, name), { recursive: true });
  const result = { name, status: failure ? 'FAIL' : 'PASS', detail,
    ...(failure ? { code: failure.code ?? null, error: redact(failure.stack ?? failure) } : {}) };
  await writeFile(join(root, name, 'case-result.json'), JSON.stringify(result, null, 2) + '\n');
  if (failure) { console.error(`FAIL ${name}: ${redact(failure.stack ?? failure)}`); process.exitCode = 1; }
  else console.log(`PASS ${name}`);
}
async function runParent() {
  const runId = randomUUID(), root = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'env-r1', 'tmp', 'evidence', runId);
  await mkdir(root, { recursive: true });
  const sourceStart = await hashSources(), cases = [];
  for (const name of ['stats', 'witness-close', 'target-close']) {
    const env = Object.fromEntries(['SystemRoot','WINDIR','PATH','PATHEXT','TEMP','TMP','APPDATA','LOCALAPPDATA','USERPROFILE','COMSPEC']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    const child = spawn(process.execPath, ['--import', 'tsx', self, '--child', name, runId],
      { cwd: workspace, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', b => { stdout += b.toString('utf8'); });
    child.stderr.on('data', b => { stderr += b.toString('utf8'); });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 35000);
    const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
    clearTimeout(timer);
    const stdoutSafe = redact(stdout).slice(0, 16000), stderrSafe = redact(stderr).slice(0, 16000);
    await writeFile(join(root, `${name}-stdout.txt`), stdoutSafe);
    await writeFile(join(root, `${name}-stderr.txt`), stderrSafe);
    let result;
    try { result = JSON.parse(await readFile(join(root, name, 'case-result.json'), 'utf8')); }
    catch { result = { name, status: 'FAIL', code: 'CHILD_RESULT_UNAVAILABLE' }; }
    const fatal = /HTTP_HEADERS_SENT|DB_NOT_OPEN|PROCESS_FATAL/i.test(stderrSafe);
    if (timedOut || exit.code !== 0 || fatal) result.status = 'FAIL';
    cases.push({ ...result, exit, timedOut, fatalStderr: fatal, stdoutFile: `${name}-stdout.txt`, stderrFile: `${name}-stderr.txt` });
    console.log(`${result.status} ${name}`);
  }
  const sourceEnd = await hashSources(), changedDuringRun = sourcePaths.filter(path => sourceStart[path] !== sourceEnd[path]);
  if (changedDuringRun.length) cases.push({ name: 'source version remained unchanged during run', status: 'FAIL', changedDuringRun });
  const evidencePath = join(root, 'http-lifecycle-results.json');
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 signed HTTP lifecycle and nonempty stats', runId, recordedAt: new Date().toISOString(), node: process.version,
    fixtureRoot: root, scope: 'Real TLS/SQLite W/H/E and transparent signed upstream relay on one host; no physical-disaster-recovery claim.',
    sourceStart, sourceEnd, changedDuringRun,
    passed: cases.filter(item => item.status === 'PASS').length, failed: cases.filter(item => item.status !== 'PASS').length, cases,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
  if (cases.some(item => item.status !== 'PASS')) process.exitCode = 1;
}
if (process.argv[2] === '--child') await runChild(process.argv[3], process.argv[4]);
else await runParent();
