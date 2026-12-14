import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonical, digest, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startWitnessService } from '../services/recovery-witness/server.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const taskDir = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'env-r1');
const tmpDir = join(taskDir, 'tmp');
const evidenceDir = join(taskDir, 'evidence');
const evidencePath = join(evidenceDir, `integrity-${randomUUID()}.json`);
const sources = [
  'tests/p1315-r2-integrity.mjs', 'packages/recovery-witness/protocol.mjs',
  'services/recovery-witness/server.mjs', 'services/recovery-witness/ledger.mjs', 'services/recovery-witness/model.mjs',
  'services/recovery-witness/schema.sql',
];
const hashSources = async () => Object.fromEntries(await Promise.all(sources.map(async path => [
  path, createHash('sha256').update(await readFile(join(workspace, path))).digest('hex'),
])));
const results = [];
let sourceStart;

// Dedicated, short-lived test CA: explicit caPath only, never in OS trust.
// The three identities and SQLite files run in one process on one host; they
// demonstrate protocol behavior, not a physically independent production root.
const makeCertificates = String.raw`
from pathlib import Path
from datetime import datetime, timezone, timedelta
import ipaddress, sys
from cryptography import x509
from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
root = Path(sys.argv[1]); now = datetime.now(timezone.utc)
ca_key = ec.generate_private_key(ec.SECP256R1())
ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'TEST ONLY integrity CA')])
ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name).public_key(ca_key.public_key())
      .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
      .add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True)
      .add_extension(x509.KeyUsage(digital_signature=True,content_commitment=False,key_encipherment=False,
          data_encipherment=False,key_agreement=False,key_cert_sign=True,crl_sign=True,encipher_only=False,decipher_only=False),critical=True)
      .sign(ca_key,hashes.SHA256()))
(root/'test-ca.pem').write_bytes(ca.public_bytes(serialization.Encoding.PEM))
for label in ('floor', 'anchor', 'witness', 'fork'):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'TEST ONLY '+label)])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(ca_name).public_key(key.public_key())
        .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True)
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]),critical=False)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),critical=False).sign(ca_key,hashes.SHA256()))
    (root/(label+'-tls-cert.pem')).write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (root/(label+'-tls-key.pem')).write_bytes(key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
`;

async function fixture(ctx) {
  await mkdir(tmpDir, { recursive: true });
  const root = await mkdtemp(join(tmpDir, 'integrity-'));
  const env = ctx.env = { root, services: {}, configs: {}, clients: {}, keys: {}, realm: `TEST-INTEGRITY-${randomUUID()}` };
  execFileSync('python', ['-c', makeCertificates, root], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const name of ['floor', 'anchor', 'witness', 'fork', 'floorWriter', 'floorControl', 'anchorWriter', 'anchorControl', 'control', 'coordinator']) {
    const pair = generateKeyPairSync('ed25519'), privateKeyPath = join(root, `${name}-signing-key.pem`);
    await writeFile(privateKeyPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    env.keys[name] = { privateKeyPath, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  }
  env.paths = { ca: join(root, 'test-ca.pem'), floor: join(root, 'floor.sqlite'),
    anchor: join(root, 'anchor.sqlite'), witness: join(root, 'witness.sqlite'), fork: join(root, 'fork.sqlite') };
  const aud = { floor: `floor-${randomUUID()}`, anchor: `anchor-${randomUUID()}`, witness: `witness-${randomUUID()}` };
  const common = kind => ({ kind: kind === 'witness' ? 'witness' : 'anchor', realmId: env.realm,
    audience: aud[kind] ?? `fork-${randomUUID()}`, database: env.paths[kind],
    privateKeyPath: env.keys[kind].privateKeyPath, tlsKeyPath: join(root, `${kind}-tls-key.pem`),
    tlsCertPath: join(root, `${kind}-tls-cert.pem`), newRealmInitialization: true, port: 0, bind: '127.0.0.1' });
  const peer = (id, key, roles, extra = {}) => ({ id, publicKey: env.keys[key].publicKey, roles, ...extra });
  env.configs.floor = { ...common('floor'), identities: [
    peer('floor-writer', 'floorWriter', ['anchor-writer']), peer('floor-control', 'floorControl', ['anchor-writer', 'anchor-control']),
  ] };
  env.configs.anchor = { ...common('anchor'), identities: [
    peer('anchor-writer', 'anchorWriter', ['anchor-writer']), peer('anchor-control', 'anchorControl', ['anchor-writer', 'anchor-control']),
  ] };
  env.configs.witness = { ...common('witness'), identities: [
    peer('control', 'control', ['control']),
    peer('coordinator', 'coordinator', ['coordinator'], { authority: 'authority-test', owner: 'owner-test', device: 'device-test' }),
  ] };
  env.configs.fork = { ...common('fork'), identities: env.configs.floor.identities };
  const start = async (kind, initialize = false) => {
    if (env.services[kind]) return env.services[kind];
    const service = await startWitnessService(env.configs[kind], initialize);
    env.services[kind] = service;
    env.configs[kind].port = service.address.port;
    return service;
  };
  const stop = async kind => {
    if (env.services[kind]) { const service = env.services[kind]; delete env.services[kind]; await service.close(); }
  };
  env.start = start; env.stop = stop;
  env.close = async () => {
    let failure;
    for (const kind of ['witness', 'anchor', 'floor', 'fork']) try { await stop(kind); } catch (error) { failure ??= error; }
    if (failure) throw failure;
  };
  const clientConfig = (kind, name, key) => ({ endpoint: `https://127.0.0.1:${env.configs[kind].port}/`,
    audience: env.configs[kind].audience, principal: name, privateKeyPath: env.keys[key].privateKeyPath,
    serverPublicKey: env.keys[kind].publicKey, caPath: env.paths.ca, timeoutMs: 1500 });
  await start('floor', true);
  env.configs.floorClient = clientConfig('floor', 'floor-writer', 'floorWriter');
  env.clients.floor = new WitnessClient(env.configs.floorClient);
  env.clients.floorControl = new WitnessClient(clientConfig('floor', 'floor-control', 'floorControl'));
  env.configs.anchor.floor = env.configs.floorClient;
  await start('anchor', true);
  env.configs.anchorClient = clientConfig('anchor', 'anchor-writer', 'anchorWriter');
  env.clients.anchor = new WitnessClient(env.configs.anchorClient);
  env.clients.anchorControl = new WitnessClient(clientConfig('anchor', 'anchor-control', 'anchorControl'));
  env.configs.witness.anchor = env.configs.anchorClient;
  await start('witness', true);
  env.clients.control = new WitnessClient(clientConfig('witness', 'control', 'control'));
  env.clients.coordinator = new WitnessClient(clientConfig('witness', 'coordinator', 'coordinator'));
  env.forkClient = () => new WitnessClient(clientConfig('fork', 'floor-writer', 'floorWriter'));
  env.scope = { authority: 'authority-test', owner: 'owner-test', device: 'device-test', recoveryEpoch: 1 };
  const snapshot = { tasks: [], workers: [], executions: [], effects: [], policies: [], artifacts: [], archives: [], grants: [], roots: [] };
  await env.clients.control.call('bootstrap', { ...env.scope, mode: 'test', snapshot });
  assert.equal((await env.clients.control.call('inspect', {})).serviceEpoch, 1);
  const floorHead = await env.clients.floor.call('anchor.head', { realm: env.realm });
  const anchorHead = await env.clients.anchor.call('anchor.head', { realm: env.realm });
  assert.deepEqual(anchorHead, floorHead);
  assert.equal(floorHead.seq, 1);
  return env;
}
async function runCase(name, fn) {
  const ctx = {};
  let detail, failure;
  try { await fixture(ctx); detail = await fn(ctx.env); } catch (error) { failure = error; }
  finally { try { await ctx.env?.close(); } catch (error) { failure ??= error; } }
  const entry = { name, fixtureRoot: ctx.env?.root ?? null,
    isolation: 'TEST_ONLY_SAME_HOST_THREE_LOGICAL_SERVICES_NOT_PHYSICAL_INDEPENDENCE' };
  if (failure) {
    results.push({ ...entry, status: 'FAIL', error: String(failure.stack ?? failure) });
    console.error(`FAIL ${name}: ${failure.stack ?? failure}`);
  } else {
    results.push({ ...entry, status: 'PASS', detail: detail ?? null });
    console.log(`PASS ${name}`);
  }
}
async function advance(env, count = 2) {
  for (let i = 0; i < count; i++) {
    await env.clients.control.call('decision.authorize', { ...env.scope, decisionId: randomUUID(),
      businessRoot: `integrity-${randomUUID()}`, payloadHash: digest(`input-${randomUUID()}`),
      target: 'https://127.0.0.1:19001', budget: 1 });
  }
  return env.clients.floor.call('anchor.head', { realm: env.realm });
}
async function oldCopies(env, both = false) {
  const h = join(env.root, 'anchor-old.sqlite'), w = join(env.root, 'witness-old.sqlite');
  await backup(env.services.anchor.db, h);
  if (both) await backup(env.services.witness.db, w);
  const newHead = await advance(env, 2);
  if (both) await env.stop('witness');
  await env.stop('anchor');
  env.configs.anchor.database = h;
  await env.start('anchor');
  if (both) { env.configs.witness.database = w; await env.start('witness'); }
  return { oldAnchor: h, oldWitness: both ? w : null, newHead };
}
function tamperPayload(path) {
  const db = new DatabaseSync(path);
  try {
    const original = db.prepare('SELECT seq,row_hash,payload FROM batches ORDER BY seq LIMIT 1').get();
    assert.ok(original);
    const changed = JSON.parse(original.payload);
    changed.state = { ...changed.state, version: 991 };
    db.prepare('UPDATE batches SET payload=? WHERE seq=?').run(canonical(changed), original.seq);
    const after = db.prepare('SELECT seq,row_hash,payload FROM batches WHERE seq=?').get(original.seq);
    assert.equal(after.seq, original.seq);
    assert.equal(after.row_hash, original.row_hash);
    assert.notEqual(after.payload, original.payload);
    assert.notEqual(digest(JSON.parse(after.payload)), after.row_hash);
    return { seq: Number(after.seq), rowHashUnchanged: true };
  } finally { db.close(); }
}
function looksLikeIntegrityError(error) {
  return /(?:LEDGER|INTEGRITY|CORRUPT|HASH|BATCH|CHAIN|SEQUENCE|PREVIOUS)/i.test(String(error?.code ?? error?.message ?? error));
}
async function rejectCorruptedStartOrRequest(env, kind, request) {
  let startError;
  try { await env.start(kind); } catch (error) { startError = error; }
  if (startError) {
    assert.ok(looksLikeIntegrityError(startError), `unexpected startup error: ${startError.code ?? startError.message}`);
    return { rejectedAt: 'startup', code: startError.code ?? startError.message };
  }
  let denial;
  try { await request(); } catch (error) { denial = error; }
  assert.ok(denial, 'corrupted ledger returned a signed success');
  assert.ok(looksLikeIntegrityError(denial), `unexpected request error: ${denial.code ?? denial.message}`);
  return { rejectedAt: 'request', code: denial.code ?? denial.message };
}

try {
  sourceStart = await hashSources();

  await runCase('W rejects altered payload despite identical seq and row_hash', async env => {
    await advance(env, 1);
    const modified = tamperPayload(env.configs.witness.database);
    let liveDenial;
    try { await env.clients.control.call('inspect', {}); } catch (error) { liveDenial = error; }
    await env.stop('witness');
    const rejection = await rejectCorruptedStartOrRequest(env, 'witness', () => env.clients.control.call('inspect', {}));
    assert.ok(liveDenial, 'live W returned signed success after a non-head batch payload was altered');
    assert.ok(looksLikeIntegrityError(liveDenial), `unexpected live error: ${liveDenial.code ?? liveDenial.message}`);
    return { ...modified, ...rejection, liveCode: liveDenial.code };
  });

  await runCase('H rejects altered payload despite identical seq and row_hash', async env => {
    await advance(env, 1);
    const modified = tamperPayload(env.configs.anchor.database);
    let liveDenial;
    try { await env.clients.anchor.call('anchor.head', { realm: env.realm }); } catch (error) { liveDenial = error; }
    await env.stop('anchor');
    const rejection = await rejectCorruptedStartOrRequest(env, 'anchor', () => env.clients.anchor.call('anchor.head', { realm: env.realm }));
    assert.ok(liveDenial, 'live H signed a head after a non-head batch payload was altered');
    assert.ok(looksLikeIntegrityError(liveDenial), `unexpected live error: ${liveDenial.code ?? liveDenial.message}`);
    return { ...modified, ...rejection, liveCode: liveDenial.code };
  });

  await runCase('old H cannot sign head while RootFloor remains newer', async env => {
    const copies = await oldCopies(env);
    await assert.rejects(() => env.clients.anchor.call('anchor.head', { realm: env.realm }), { code: 'ANCHOR_BEHIND_TRUSTED_FLOOR' });
    assert.deepEqual(await env.clients.floor.call('anchor.head', { realm: env.realm }), copies.newHead);
    return { anchorCopy: copies.oldAnchor, floorHead: copies.newHead };
  });

  await runCase('simultaneously old W and H cannot sign an old head', async env => {
    const copies = await oldCopies(env, true);
    await assert.rejects(() => env.clients.anchor.call('anchor.head', { realm: env.realm }), { code: 'ANCHOR_BEHIND_TRUSTED_FLOOR' });
    await assert.rejects(() => env.clients.control.call('inspect', {}), { code: 'ANCHOR_BEHIND_TRUSTED_FLOOR' });
    assert.deepEqual(await env.clients.floor.call('anchor.head', { realm: env.realm }), copies.newHead);
    return copies;
  });

  await runCase('only H control recovers complete floor history; W remains fenced until independent recovery', async env => {
    const copies = await oldCopies(env, true);
    await assert.rejects(() => env.clients.anchor.call('anchor.recover', { realm: env.realm }), { code: 'ANCHOR_CONTROL_REQUIRED' });
    await assert.rejects(() => env.clients.floorControl.call('anchor.recover', { realm: env.realm }),
      { code: 'ROOT_FLOOR_RECOVERY_REQUIRES_INDEPENDENT_PROOF' });
    await env.clients.anchorControl.call('anchor.recover', { realm: env.realm });
    assert.deepEqual(await env.clients.anchor.call('anchor.head', { realm: env.realm }), copies.newHead);
    assert.deepEqual(await env.clients.floor.call('anchor.head', { realm: env.realm }), copies.newHead);
    await assert.rejects(() => env.clients.control.call('inspect', {}), { code: 'WITNESS_BEHIND_TRUSTED_ANCHOR' });
    const recovered = await env.clients.control.call('recover-witness', {});
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.requiresIndependentReadmission, true);
    const state = await env.clients.control.call('inspect', {});
    assert.ok(Object.values(state.authorities).every(item => item.closed === true));
    assert.deepEqual(await env.clients.anchor.call('anchor.head', { realm: env.realm }), await env.clients.floor.call('anchor.head', { realm: env.realm }));
    return { oldWitnessIsolatedUntilRecovery: true, allAuthoritiesClosed: true };
  });

  await runCase('unavailable or gapped RootFloor fails closed', async env => {
    await advance(env, 2);
    await env.stop('floor');
    await assert.rejects(() => env.clients.anchor.call('anchor.head', { realm: env.realm }), { code: 'WITNESS_UNAVAILABLE' });
    await env.start('floor');
    const db = new DatabaseSync(env.configs.floor.database);
    try {
      const head = db.prepare('SELECT seq,row_hash FROM batches ORDER BY seq DESC LIMIT 1').get();
      assert.ok(Number(head.seq) >= 3);
      const deleted = db.prepare('DELETE FROM batches WHERE seq=?').run(2);
      assert.equal(Number(deleted.changes), 1);
      const after = db.prepare('SELECT seq,row_hash FROM batches ORDER BY seq DESC LIMIT 1').get();
      assert.deepEqual(after, head);
    } finally { db.close(); }
    let headDenial, historyDenial;
    try { await env.clients.floor.call('anchor.head', { realm: env.realm }); } catch (error) { headDenial = error; }
    try { await env.clients.floor.call('anchor.history', { realm: env.realm }); } catch (error) { historyDenial = error; }
    await env.stop('floor');
    const rejection = await rejectCorruptedStartOrRequest(env, 'floor', () => env.clients.floor.call('anchor.history', { realm: env.realm }));
    assert.ok(headDenial, 'live RootFloor signed a head despite a deleted middle history record');
    assert.ok(historyDenial, 'live RootFloor signed history despite a deleted middle record');
    assert.ok(looksLikeIntegrityError(headDenial) && looksLikeIntegrityError(historyDenial));
    return { floorOfflineRejected: true, floorMissingMiddleRecord: true, ...rejection };
  });

  await runCase('out-of-order and same-sequence different-hash appends are rejected', async env => {
    await advance(env, 2);
    const history = await env.clients.floor.call('anchor.history', { realm: env.realm });
    assert.ok(Array.isArray(history) && history.length >= 3);
    await env.start('fork', true);
    const fork = env.forkClient();
    await assert.rejects(() => fork.call('anchor.commit', { realm: env.realm, batch: history[1] }), { code: 'LEDGER_ORDER_OR_HASH' });
    await fork.call('anchor.commit', { realm: env.realm, batch: history[0] });
    const before = await fork.call('anchor.head', { realm: env.realm });
    const forged = structuredClone(history[0]);
    forged.payload.state.version = 990;
    forged.hash = digest(forged.payload);
    assert.notEqual(forged.hash, history[0].hash);
    assert.equal(forged.seq, history[0].seq);
    await assert.rejects(() => fork.call('anchor.commit', { realm: env.realm, batch: forged }), { code: 'ANCHOR_COMMAND_CONFLICT' });
    assert.deepEqual(await fork.call('anchor.head', { realm: env.realm }), before);
    return { afterValidBatch: before, outOfOrderRejected: true, conflictingSameSequenceRejected: true };
  });

  await runCase('paged H and RootFloor histories are complete, linked and match legacy history', async env => {
    await advance(env, 7);
    const legacy = await env.clients.floor.call('anchor.history', { realm: env.realm });
    assert.ok(Array.isArray(legacy) && legacy.length > 2);
    const expectedHead = await env.clients.floor.call('anchor.head', { realm: env.realm });
    async function pages(client) {
      let cursor = 0;
      const all = [];
      while (cursor < expectedHead.seq) {
        const page = await client.call('anchor.history', { realm: env.realm, afterSeq: cursor, limit: 2 });
        assert.ok(page && Array.isArray(page.batches));
        assert.deepEqual(page.head, expectedHead);
        assert.ok(page.batches.length > 0 && page.batches.length <= 2);
        all.push(...page.batches);
        const last = page.batches.at(-1).seq;
        assert.ok(last > cursor);
        assert.ok(Object.hasOwn(page, 'nextAfter'));
        if (last < expectedHead.seq) assert.equal(page.nextAfter, last);
        else assert.equal(page.nextAfter, null);
        cursor = last;
      }
      let previous = '0'.repeat(64);
      for (let i = 0; i < all.length; i++) {
        const batch = all[i];
        assert.equal(batch.seq, i + 1);
        assert.equal(batch.previousHash, previous);
        assert.equal(batch.hash, digest(batch.payload));
        assert.equal(batch.payload.realm, env.realm);
        assert.equal(batch.payload.sequence, batch.seq);
        assert.equal(batch.payload.previousHash, batch.previousHash);
        previous = batch.hash;
      }
      assert.equal(all.length, expectedHead.seq);
      assert.equal(previous, expectedHead.hash);
      return all;
    }
    const anchor = await pages(env.clients.anchor), floor = await pages(env.clients.floor);
    assert.deepEqual(anchor, legacy);
    assert.deepEqual(floor, legacy);
    return { batches: legacy.length, pageSize: 2 };
  });
} catch (error) {
  results.push({ name: 'runner setup failure', status: 'FAIL', error: String(error.stack ?? error) });
  console.error(error.stack ?? error);
} finally {
  const sourceEnd = await hashSources();
  const changedDuringRun = sources.filter(path => sourceStart?.[path] !== sourceEnd[path]);
  if (changedDuringRun.length) results.push({ name: 'source version remained unchanged during run', status: 'FAIL', error: changedDuringRun.join(', ') });
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 integrity and three-level anchor, real HTTPS/SQLite',
    recordedAt: new Date().toISOString(), node: process.version, sourceStart, sourceEnd, changedDuringRun,
    passed: results.filter(row => row.status === 'PASS').length,
    failed: results.filter(row => row.status === 'FAIL').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(row => row.status === 'FAIL')) process.exitCode = 1;
