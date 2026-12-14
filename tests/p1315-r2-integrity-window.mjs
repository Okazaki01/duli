import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonical, checked, digest, publicKey, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startWitnessService } from '../services/recovery-witness/server.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runId = randomUUID();
const root = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'env-r1', 'tmp', 'evidence', runId);
const evidencePath = join(root, 'window-results.json');
const sourcePaths = [
  'tests/p1315-r2-integrity-window.mjs', 'packages/recovery-witness/protocol.mjs',
  'services/recovery-witness/server.mjs', 'services/recovery-witness/ledger.mjs',
  'services/recovery-witness/model.mjs', 'services/recovery-witness/schema.sql',
];
const hashSources = async () => Object.fromEntries(await Promise.all(sourcePaths.map(async path => [
  path, createHash('sha256').update(await readFile(join(workspace, path))).digest('hex'),
])));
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
ca_key=ec.generate_private_key(ec.SECP256R1())
name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY integrity window CA')])
ca=(x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(ca_key.public_key())
 .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
 .add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True)
 .add_extension(x509.KeyUsage(digital_signature=True,content_commitment=False,key_encipherment=False,data_encipherment=False,
  key_agreement=False,key_cert_sign=True,crl_sign=True,encipher_only=False,decipher_only=False),critical=True).sign(ca_key,hashes.SHA256()))
(root/'test-ca.pem').write_bytes(ca.public_bytes(serialization.Encoding.PEM))
for label in ('floor','anchor','witness'):
 key=ec.generate_private_key(ec.SECP256R1())
 subject=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY '+label)])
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
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk)); res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.once('timeout', () => req.destroy(new Error('RELAY_UPSTREAM_TIMEOUT')));
    req.once('error', reject); req.end(body);
  });
}
function bounded(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
async function startRelay(env, kind) {
  const ca = await readFile(join(env.dir, 'test-ca.pem'));
  let armed;
  const held = new Set();
  const upstreamUrl = `https://127.0.0.1:${env.configs[kind].port}/`;
  const server = createServer({ key: await readFile(join(env.dir, `${kind}-tls-key.pem`)),
    cert: await readFile(join(env.dir, `${kind}-tls-cert.pem`)), minVersion: 'TLSv1.3' }, async (req, res) => {
    let gate;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks), original = JSON.parse(body.toString('utf8')).value;
      if (armed && original.action === 'anchor.head') { gate = armed; armed = undefined; held.add(gate); }
      const response = await postBytes(upstreamUrl, ca, body);
      if (gate) {
        // The relay sends the original signed request to the real upstream and
        // verifies the actual upstream-signed response before delaying it. It
        // never edits or manufactures a request, response, head or signature.
        const envelope = JSON.parse(response.body.toString('utf8'));
        const reply = checked(envelope, publicKey(env.keys[kind].publicKey));
        assert.equal(response.status, 200);
        assert.equal(reply.ok, true);
        assert.equal(reply.audience, original.principal);
        assert.equal(reply.requestNonce, original.nonce);
        assert.equal(reply.commandId, original.commandId);
        assert.equal(reply.requestDigest, digest(original));
        gate.arrive({ upstream: kind, http: response.status, signedHead: reply.body,
          request: original, signedResponse: envelope, signatureVerified: true, requestBindingVerified: true });
        await bounded(gate.releasePromise, 10000, 'RELAY_RELEASE_TIMEOUT');
        held.delete(gate);
      }
      res.writeHead(response.status, { 'content-type': 'application/json', 'content-length': response.body.length });
      res.end(response.body);
    } catch (error) {
      if (gate) { held.delete(gate); gate.fail(error); }
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    endpoint: `https://127.0.0.1:${server.address().port}/`,
    arm() {
      if (armed) throw new Error('RELAY_ALREADY_ARMED');
      let arrive, fail, release;
      const ready = new Promise((resolve, reject) => { arrive = resolve; fail = reject; });
      const releasePromise = new Promise(resolve => { release = resolve; });
      const gate = { ready, arrive, fail, release, releasePromise };
      armed = gate;
      return gate;
    },
    async close() {
      if (armed) { armed.release(); armed = undefined; }
      for (const gate of held) gate.release();
      await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    },
  };
}
async function setup(ctx, label) {
  const env = ctx.env = { dir: join(root, label), realm: `TEST-WINDOW-${randomUUID()}`,
    configs: {}, services: {}, clients: {}, keys: {}, relays: {} };
  await mkdir(env.dir, { recursive: true });
  execFileSync('python', ['-c', certProgram, env.dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const name of ['floor', 'anchor', 'witness', 'floorWriter', 'anchorWriter', 'anchorControl', 'control']) {
    const pair = generateKeyPairSync('ed25519'), path = join(env.dir, `${name}-signing-key.pem`);
    await writeFile(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    env.keys[name] = { privateKeyPath: path, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  }
  const config = kind => ({ kind: kind === 'witness' ? 'witness' : 'anchor', realmId: env.realm,
    audience: `${kind}-${randomUUID()}`, database: join(env.dir, `${kind}.sqlite`), recoveryArchiveDirectory: env.dir,
    privateKeyPath: env.keys[kind].privateKeyPath, tlsKeyPath: join(env.dir, `${kind}-tls-key.pem`),
    tlsCertPath: join(env.dir, `${kind}-tls-cert.pem`), newRealmInitialization: true, port: 0, bind: '127.0.0.1' });
  const peer = (id, key, roles) => ({ id, publicKey: env.keys[key].publicKey, roles });
  env.configs.floor = { ...config('floor'), identities: [peer('floor-writer', 'floorWriter', ['anchor-writer'])] };
  env.configs.anchor = { ...config('anchor'), identities: [peer('anchor-writer', 'anchorWriter', ['anchor-writer']),
    peer('anchor-control', 'anchorControl', ['anchor-control', 'anchor-reader'])] };
  env.configs.witness = { ...config('witness'), identities: [peer('control', 'control', ['control'])] };
  const start = async (kind, initialize) => {
    const service = await startWitnessService(env.configs[kind], initialize);
    env.services[kind] = service; env.configs[kind].port = service.address.port;
  };
  const clientConfig = (kind, principal, key, endpoint) => ({ endpoint: endpoint ?? `https://127.0.0.1:${env.configs[kind].port}/`,
    audience: env.configs[kind].audience, principal, privateKeyPath: env.keys[key].privateKeyPath,
    serverPublicKey: env.keys[kind].publicKey, caPath: join(env.dir, 'test-ca.pem'), timeoutMs: 6000 });
  await start('floor', true);
  env.clients.floor = new WitnessClient(clientConfig('floor', 'floor-writer', 'floorWriter'));
  env.relays.floor = await startRelay(env, 'floor');
  env.configs.anchor.floor = clientConfig('floor', 'floor-writer', 'floorWriter', env.relays.floor.endpoint);
  await start('anchor', true);
  env.clients.anchor = new WitnessClient(clientConfig('anchor', 'anchor-writer', 'anchorWriter'));
  env.clients.anchorControl = new WitnessClient(clientConfig('anchor', 'anchor-control', 'anchorControl'));
  env.relays.anchor = await startRelay(env, 'anchor');
  env.configs.witness.anchor = clientConfig('anchor', 'anchor-writer', 'anchorWriter', env.relays.anchor.endpoint);
  await start('witness', true);
  env.clients.control = new WitnessClient(clientConfig('witness', 'control', 'control'));
  env.scope = { authority: 'authority-test', owner: 'owner-test', device: 'device-test', recoveryEpoch: 1 };
  const snapshot = { tasks: [], workers: [], executions: [], effects: [], policies: [], artifacts: [], archives: [], grants: [], roots: [] };
  await env.clients.control.call('bootstrap', { ...env.scope, mode: 'test', snapshot });
  await env.clients.control.call('decision.authorize', decision(env));
  const before = rawHeads(env);
  assert.equal(before.floor.seq, 2);
  assert.deepEqual(before.floor, before.anchor);
  assert.deepEqual(before.floor, before.witness);
  return env;
}
function decision(env) {
  return { ...env.scope, decisionId: randomUUID(), businessRoot: `window-${randomUUID()}`,
    payloadHash: digest(`payload-${randomUUID()}`), target: 'https://127.0.0.1:19001', budget: 1 };
}
function rawHead(env, kind) {
  const row = env.services[kind].db.prepare('SELECT seq,row_hash FROM batches ORDER BY seq DESC LIMIT 1').get();
  return row ? { seq: Number(row.seq), hash: row.row_hash } : { seq: 0, hash: '0'.repeat(64) };
}
function rawHeads(env) { return Object.fromEntries(['floor', 'anchor', 'witness'].map(kind => [kind, rawHead(env, kind)])); }
async function attempt(action) {
  try { return { status: 'OK', value: await action() }; }
  catch (error) { return { status: 'ERROR', code: error?.code ?? error?.message ?? String(error) }; }
}
async function heads(env) {
  return { local: rawHeads(env), floorSigned: await attempt(() => env.clients.floor.call('anchor.head', { realm: env.realm })),
    anchorSigned: await attempt(() => env.clients.anchor.call('anchor.head', { realm: env.realm })) };
}
function dataVersion(env, kind) { return Number(env.services[kind].db.prepare('PRAGMA data_version').get().data_version); }
function changeNonHead(env, kind) {
  const db = new DatabaseSync(env.configs[kind].database);
  try {
    const original = db.prepare('SELECT seq,row_hash,payload FROM batches ORDER BY seq LIMIT 1').get();
    const maximum = db.prepare('SELECT max(seq) seq FROM batches').get();
    assert.ok(Number(original.seq) < Number(maximum.seq));
    const altered = JSON.parse(original.payload);
    altered.state = { ...altered.state, version: 992 };
    db.prepare('UPDATE batches SET payload=? WHERE seq=?').run(canonical(altered), original.seq);
    const current = db.prepare('SELECT seq,row_hash,payload FROM batches WHERE seq=?').get(original.seq);
    assert.equal(current.seq, original.seq); assert.equal(current.row_hash, original.row_hash);
    assert.notEqual(current.payload, original.payload); assert.notEqual(digest(JSON.parse(current.payload)), current.row_hash);
    return { seq: Number(original.seq), originalRowHash: original.row_hash, actualPayloadHash: digest(JSON.parse(current.payload)) };
  } finally { db.close(); }
}
function installTrigger(env, kind) {
  const db = new DatabaseSync(env.configs[kind].database);
  try {
    db.exec("CREATE TRIGGER window_append_abort BEFORE INSERT ON batches BEGIN SELECT RAISE(ABORT,'WINDOW_APPEND_FAILURE'); END");
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='window_append_abort'").get());
  } finally { db.close(); }
}
function removeTrigger(env, kind) {
  const db = new DatabaseSync(env.configs[kind].database);
  try { db.exec('DROP TRIGGER window_append_abort'); } finally { db.close(); }
}
function localHistory(env, kind) {
  return env.services[kind].db.prepare('SELECT seq,previous_hash,row_hash,command_key,request_hash,payload FROM batches ORDER BY seq').all()
    .map(row => ({ seq: Number(row.seq), previousHash: row.previous_hash, hash: row.row_hash,
      commandKey: row.command_key, requestHash: row.request_hash, payload: JSON.parse(row.payload) }));
}
async function runCase(name, label, fn) {
  const ctx = { detail: {} };
  let failure;
  try { const env = await setup(ctx, label); await fn(env, ctx.detail); } catch (error) { failure = error; }
  finally {
    if (ctx.env) {
      for (const kind of ['witness', 'anchor', 'floor']) try { await ctx.env.services[kind]?.close(); } catch (error) { failure ??= error; }
      for (const kind of ['anchor', 'floor']) try { await ctx.env.relays[kind]?.close(); } catch (error) { failure ??= error; }
    }
  }
  const item = { name, status: failure ? 'FAIL' : 'PASS', fixtureRoot: ctx.env?.dir ?? null, detail: ctx.detail };
  if (failure) { item.error = String(failure.stack ?? failure); item.failureCode = failure.code ?? null; console.error(`FAIL ${name}: ${failure.stack ?? failure}`); }
  else console.log(`PASS ${name}`);
  results.push(item);
}
async function tamperWindow(env, detail, localKind, upstreamKind) {
  detail.before = await heads(env);
  detail.dataVersionBefore = dataVersion(env, localKind);
  const gate = env.relays[upstreamKind].arm();
  const inflight = attempt(() => localKind === 'witness' ? env.clients.control.call('inspect', {}) :
    env.clients.anchor.call('anchor.head', { realm: env.realm }));
  try {
    detail.heldSignedResponse = await bounded(gate.ready, 6000, 'RELAY_GATE_NOT_REACHED');
    detail.tamper = changeNonHead(env, localKind);
    detail.dataVersionAfter = dataVersion(env, localKind);
    assert.ok(detail.dataVersionAfter > detail.dataVersionBefore, 'service SQLite connection must observe external data_version change');
  } finally { gate.release(); }
  detail.inflightResult = await inflight;
  detail.nextSecurityBatch = await attempt(() => env.clients.control.call('decision.authorize', decision(env)));
  detail.after = await heads(env);
  assert.equal(detail.inflightResult.status, 'ERROR');
  assert.equal(detail.inflightResult.code, 'LEDGER_INTEGRITY');
  assert.equal(detail.nextSecurityBatch.status, 'ERROR');
  assert.equal(detail.nextSecurityBatch.code, 'LEDGER_INTEGRITY');
  assert.deepEqual(detail.after.local, detail.before.local);
  assert.equal(detail.heldSignedResponse.signatureVerified, true);
  assert.equal(detail.heldSignedResponse.requestBindingVerified, true);
}
async function appendFailure(env, detail, localKind) {
  detail.before = await heads(env);
  detail.dataVersionBeforeTrigger = dataVersion(env, localKind);
  installTrigger(env, localKind);
  detail.dataVersionAfterTrigger = dataVersion(env, localKind);
  assert.ok(detail.dataVersionAfterTrigger > detail.dataVersionBeforeTrigger);
  detail.failedBatch = await attempt(() => env.clients.control.call('decision.authorize', decision(env)));
  detail.afterFailedAppend = await heads(env);
  detail.nextWitnessRead = await attempt(() => env.clients.control.call('inspect', {}));
  detail.nextAnchorHead = await attempt(() => env.clients.anchor.call('anchor.head', { realm: env.realm }));
  assert.equal(detail.failedBatch.status, 'ERROR');
  assert.notEqual(detail.failedBatch.code, 'WITNESS_UNAVAILABLE');
  const before = detail.before.local, after = detail.afterFailedAppend.local;
  assert.equal(after.floor.seq, before.floor.seq + 1);
  if (localKind === 'witness') {
    assert.deepEqual(after.anchor, after.floor);
    assert.deepEqual(after.witness, before.witness);
    assert.equal(detail.nextWitnessRead.code, 'WITNESS_BEHIND_TRUSTED_ANCHOR');
    assert.equal(detail.nextAnchorHead.status, 'OK');
  } else {
    assert.deepEqual(after.anchor, before.anchor);
    assert.deepEqual(after.witness, before.witness);
    assert.equal(detail.nextWitnessRead.code, 'ANCHOR_BEHIND_TRUSTED_FLOOR');
    assert.equal(detail.nextAnchorHead.code, 'ANCHOR_BEHIND_TRUSTED_FLOOR');
  }
  removeTrigger(env, localKind);
  if (localKind === 'anchor') {
    const trusted = await env.clients.floor.call('anchor.history', { realm: env.realm });
    detail.anchorRecovery = await attempt(() => env.clients.anchorControl.call('anchor.recover', { realm: env.realm }));
    assert.equal(detail.anchorRecovery.status, 'OK');
    assert.equal(detail.anchorRecovery.value.recovered, true);
    assert.deepEqual(localHistory(env, 'anchor'), trusted);
    detail.afterAnchorRecovery = await heads(env);
    detail.witnessStillBehind = await attempt(() => env.clients.control.call('inspect', {}));
    assert.equal(detail.witnessStillBehind.code, 'WITNESS_BEHIND_TRUSTED_ANCHOR');
  }
  const anchorHistory = await env.clients.anchor.call('anchor.history', { realm: env.realm });
  detail.witnessRecovery = await attempt(() => env.clients.control.call('recover-witness', {}));
  assert.equal(detail.witnessRecovery.status, 'OK');
  assert.equal(detail.witnessRecovery.value.recovered, true);
  assert.equal(detail.witnessRecovery.value.requiresIndependentReadmission, true);
  const restored = localHistory(env, 'witness');
  assert.deepEqual(restored.slice(0, anchorHistory.length), anchorHistory);
  assert.equal(restored.length, anchorHistory.length + 1);
  assert.equal(restored.at(-1).payload.action, 'service.recovered');
  const state = await env.clients.control.call('inspect', {});
  assert.ok(Object.values(state.authorities).every(authority => authority.closed === true));
  detail.afterRecovery = await heads(env);
  assert.deepEqual(detail.afterRecovery.local.floor, detail.afterRecovery.local.anchor);
  assert.deepEqual(detail.afterRecovery.local.floor, detail.afterRecovery.local.witness);
  assert.equal(detail.afterRecovery.floorSigned.status, 'OK');
  assert.equal(detail.afterRecovery.anchorSigned.status, 'OK');
}

try {
  await mkdir(root, { recursive: true });
  sourceStart = await hashSources();
  await runCase('W detects non-head tampering while genuine H head response is held', 'w-head-window',
    (env, detail) => tamperWindow(env, detail, 'witness', 'anchor'));
  await runCase('H detects non-head tampering while genuine Floor head response is held', 'h-head-window',
    (env, detail) => tamperWindow(env, detail, 'anchor', 'floor'));
  await runCase('W local append rollback isolates and rebuilds from complete H history', 'w-append-rollback',
    (env, detail) => appendFailure(env, detail, 'witness'));
  await runCase('H local append rollback isolates and rebuilds from complete Floor history', 'h-append-rollback',
    (env, detail) => appendFailure(env, detail, 'anchor'));
} catch (error) {
  results.push({ name: 'runner setup failure', status: 'FAIL', error: String(error.stack ?? error), failureCode: error.code ?? null });
  console.error(`FAIL runner setup: ${error.stack ?? error}`);
} finally {
  const sourceEnd = await hashSources();
  const changedDuringRun = sourcePaths.filter(path => sourceStart?.[path] !== sourceEnd[path]);
  if (changedDuringRun.length) results.push({ name: 'source version remained unchanged during run', status: 'FAIL', error: changedDuringRun.join(', ') });
  await mkdir(root, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 integrity cache race windows, real HTTPS and SQLite', runId,
    recordedAt: new Date().toISOString(), node: process.version, fixtureRoot: root,
    isolation: 'TEST_ONLY_SAME_HOST_THREE_LOGICAL_SERVICES_NOT_PHYSICAL_INDEPENDENCE',
    relay: 'Pinned TLS endpoint; real upstream receives unmodified signed request and its verified signed response is forwarded byte-for-byte after release.',
    sourceStart, sourceEnd, changedDuringRun,
    passed: results.filter(item => item.status === 'PASS').length,
    failed: results.filter(item => item.status === 'FAIL').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(item => item.status !== 'PASS')) process.exitCode = 1;
