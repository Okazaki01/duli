import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newSchedulerDatabase } from './fixtures/p1315-r2-scheduler.mjs';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { sqliteStore } from '../packages/scheduler/src/stores.ts';
import { recoveryStore, recoveryCommands } from '../packages/scheduler/src/recovery-store.ts';
import { canonical, checked, digest, privateKey, publicKey, signed, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { startWitnessService } from '../services/recovery-witness/server.mjs';
import { startEffectTarget } from '../services/recovery-witness/effect-target.mjs';

// The existing two-level fixture hard-codes a different task directory, and
// the three-level integrity fixture is not exported. Recreate only its service
// setup here so every generated file stays inside this test's unique directory.
const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runId = randomUUID();
const root = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'env-r1', 'tmp', 'evidence', runId);
const evidencePath = join(root, 'results.json');
const sourcePaths = [
  'tests/p1315-r2-identity-epoch.mjs', 'tests/fixtures/p1315-r2-scheduler.mjs',
  'packages/recovery-witness/protocol.mjs', 'packages/recovery-witness/before-acceptance.mjs',
  'services/recovery-witness/server.mjs', 'services/recovery-witness/ledger.mjs', 'services/recovery-witness/model.mjs',
  'services/recovery-witness/schema.sql', 'services/recovery-witness/effect-target.mjs',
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
const plan = [
  'dynamic identities require control and target can discover the exact public key',
  'target verifies original signature and binds callerPrincipal before accepting',
  'witness restart anchors service lock and fences previously valid authority',
  'readmission rejects old execution ticket in prepare and target accept',
  'new identity and freshly claimed recovery epoch can accept a new effect',
  'revoked identity cannot replay old signed request or cached success',
  'restart without anchor stays fenced and recovery cannot replay a cached success',
];
const results = [];
let sourceStart;
const ctx = { root, services: {}, targets: [], keys: {}, configs: {}, clients: {} };

const makeCertificates = String.raw`
from pathlib import Path
from datetime import datetime, timezone, timedelta
import ipaddress, sys
from cryptography import x509
from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
root=Path(sys.argv[1]); now=datetime.now(timezone.utc)
ca_key=ec.generate_private_key(ec.SECP256R1())
ca_name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY identity epoch CA')])
ca=(x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name).public_key(ca_key.public_key())
 .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
 .add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True)
 .add_extension(x509.KeyUsage(digital_signature=True,content_commitment=False,key_encipherment=False,data_encipherment=False,
  key_agreement=False,key_cert_sign=True,crl_sign=True,encipher_only=False,decipher_only=False),critical=True).sign(ca_key,hashes.SHA256()))
(root/'test-ca.pem').write_bytes(ca.public_bytes(serialization.Encoding.PEM))
for label in ('floor','anchor','witness','target'):
 key=ec.generate_private_key(ec.SECP256R1())
 name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'TEST ONLY '+label)])
 cert=(x509.CertificateBuilder().subject_name(name).issuer_name(ca_name).public_key(key.public_key())
  .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1))
  .add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True)
  .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]),critical=False)
  .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),critical=False).sign(ca_key,hashes.SHA256()))
 (root/(label+'-tls-cert.pem')).write_bytes(cert.public_bytes(serialization.Encoding.PEM))
 (root/(label+'-tls-key.pem')).write_bytes(key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
`;

async function step(name, action) {
  try {
    const detail = await action();
    results.push({ name, status: 'PASS', detail: detail ?? null });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, status: 'FAIL', code: error?.code ?? null, error: String(error?.stack ?? error) });
    console.error(`FAIL ${name}: ${error?.stack ?? error}`);
    throw error;
  }
}
async function start(kind, initialize = false) {
  if (ctx.services[kind]) return ctx.services[kind];
  const service = await startWitnessService(ctx.configs[kind], initialize);
  ctx.services[kind] = service;
  ctx.configs[kind].port = service.address.port;
  return service;
}
async function stop(kind) {
  const service = ctx.services[kind];
  if (service) { delete ctx.services[kind]; await service.close(); }
}
function clientConfig(kind, principal, key) {
  return { endpoint: `https://127.0.0.1:${ctx.configs[kind].port}/`, audience: ctx.configs[kind].audience,
    principal, privateKeyPath: ctx.keys[key].privateKeyPath, serverPublicKey: ctx.keys[kind].publicKey,
    caPath: join(root, 'test-ca.pem'), timeoutMs: 2000 };
}
function dynamicW(name) { return new WitnessClient({ ...ctx.configs.dynamicW, principal: ctx.ids[name], privateKeyPath: ctx.keys[name].privateKeyPath }); }
function dynamicTarget(target, name) {
  return new WitnessClient({ ...ctx.configs.dynamicW, endpoint: `${target.endpoint}/`, audience: target.audience,
    serverPublicKey: ctx.keys.target.publicKey, principal: ctx.ids[name], privateKeyPath: ctx.keys[name].privateKeyPath });
}
function newEngine(name, scope) {
  const config = { ...ctx.configs.dynamicW, ...scope, principal: ctx.ids[name], privateKeyPath: ctx.keys[name].privateKeyPath, mode: 'local' };
  return recoveryCommands(new Scheduler(recoveryStore(sqliteStore(ctx.data.db), ctx.data.authority, config), {
    authority: ctx.data.authority, mode: 'local', leaseMs: 120000, heartbeatMs: 120000,
  }), 'scheduler', config);
}
async function setup() {
  await mkdir(root, { recursive: true });
  execFileSync('python', ['-c', makeCertificates, root], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const name of ['floor', 'anchor', 'witness', 'target', 'floorWriter', 'anchorWriter', 'control', 'old', 'fresh', 'outsider', 'wrong']) {
    const pair = generateKeyPairSync('ed25519'), privateKeyPath = join(root, `${name}-signing-key.pem`);
    await writeFile(privateKeyPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    ctx.keys[name] = { privateKeyPath, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  }
  ctx.data = await newSchedulerDatabase(join(root, 'scheduler'));
  ctx.realm = `TEST-IDENTITY-EPOCH-${randomUUID()}`;
  ctx.ids = { old: `old-${randomUUID()}`, fresh: `fresh-${randomUUID()}`, outsider: `outsider-${randomUUID()}` };
  ctx.scope = { authority: ctx.data.authority, owner: ctx.data.owner, device: 'old-device', recoveryEpoch: 1 };
  ctx.freshScope = { ...ctx.scope, device: 'fresh-device', recoveryEpoch: 2 };
  const common = kind => ({ kind: kind === 'witness' ? 'witness' : 'anchor', realmId: ctx.realm,
    audience: `${kind}-${randomUUID()}`, database: join(root, `${kind}.sqlite`), recoveryArchiveDirectory: root,
    privateKeyPath: ctx.keys[kind].privateKeyPath, tlsKeyPath: join(root, `${kind}-tls-key.pem`),
    tlsCertPath: join(root, `${kind}-tls-cert.pem`), newRealmInitialization: true, port: 0, bind: '127.0.0.1' });
  const peer = (id, key, roles) => ({ id, publicKey: ctx.keys[key].publicKey, roles });
  ctx.configs.floor = { ...common('floor'), identities: [peer('floor-writer', 'floorWriter', ['anchor-writer'])] };
  ctx.configs.anchor = { ...common('anchor'), identities: [peer('anchor-writer', 'anchorWriter', ['anchor-writer'])] };
  ctx.configs.witness = { ...common('witness'), identities: [peer('control', 'control', ['control']), peer('target', 'target', ['target'])] };
  await start('floor', true);
  ctx.configs.floorClient = clientConfig('floor', 'floor-writer', 'floorWriter');
  ctx.clients.floor = new WitnessClient(ctx.configs.floorClient);
  ctx.configs.anchor.floor = ctx.configs.floorClient;
  await start('anchor', true);
  ctx.configs.anchorClient = clientConfig('anchor', 'anchor-writer', 'anchorWriter');
  ctx.clients.anchor = new WitnessClient(ctx.configs.anchorClient);
  ctx.configs.witness.anchor = ctx.configs.anchorClient;
  await start('witness', true);
  ctx.configs.dynamicW = clientConfig('witness', 'placeholder', 'old');
  ctx.clients.admin = new WitnessClient(clientConfig('witness', 'control', 'control'));
  ctx.clients.targetW = new WitnessClient(clientConfig('witness', 'target', 'target'));
  await ctx.clients.admin.call('bootstrap', { ...ctx.scope, mode: 'local', snapshot: ctx.data.snapshot });
}
async function registerIdentity(name, scope) {
  return ctx.clients.admin.call('identity.register', { id: ctx.ids[name], authority: scope.authority,
    owner: scope.owner, device: scope.device, publicKey: ctx.keys[name].publicKey });
}
async function createTarget() {
  const audience = `target-${randomUUID()}`;
  const service = await startEffectTarget({ database: join(root, `target-${randomUUID()}.sqlite`),
    privateKeyPath: ctx.keys.target.privateKeyPath, tlsKeyPath: join(root, 'target-tls-key.pem'),
    tlsCertPath: join(root, 'target-tls-cert.pem'), port: 0, bind: '127.0.0.1', audience,
    // Dynamic coordinators must be discovered and verified; none is a static target peer.
    identities: [{ id: 'control', publicKey: ctx.keys.control.publicKey, roles: ['control'] }],
    witness: clientConfig('witness', 'target', 'target') });
  const target = { service, audience, endpoint: `https://127.0.0.1:${service.address.port}` };
  ctx.targets.push(target);
  return target;
}
async function preparedEffect(engine, client, scope, target) {
  const taskId = randomUUID(), workerId = randomUUID(), decisionId = randomUUID(), witnessId = randomUUID();
  const input = `TEST ONLY identity epoch ${randomUUID()}`, businessRoot = `epoch-${randomUUID()}`;
  await engine.enqueue(ctx.data.owner, taskId, 'verify', input);
  await ctx.clients.admin.call('decision.authorize', { ...scope, decisionId, businessRoot,
    payloadHash: sha(input), target: target.endpoint, budget: 1 });
  const intent = await client.call('intent.register', { ...scope, decisionId });
  assert.ok(intent.intentId && intent.approvalHash);
  await engine.setPolicy(ctx.data.owner, taskId, { budget: 1, provider: target.endpoint, businessRoot,
    witnessId, approvalHash: intent.approvalHash, approvalUntil: Date.now() + 120000 });
  const enrollment = await engine.authorize(workerId, ctx.data.owner, ['verify', 'external']);
  const session = await engine.register(workerId, enrollment);
  const ticket = await engine.claim(session);
  assert.ok(ticket && ticket.taskId === taskId && ticket.workerId === workerId);
  assert.match(ticket.token, /^[a-f0-9]{64}$/);
  await engine.validate(session, ticket);
  const effect = await engine.beginEffect(session, ticket, target.endpoint, witnessId);
  const body = { ...scope, taskId, executionId: ticket.executionId, epoch: ticket.epoch, token: ticket.token,
    intentId: intent.intentId, effectKey: effect.key, payloadHash: sha(input), target: target.endpoint };
  const prepared = await client.call('operation.prepare', body);
  assert.equal(prepared.state, 'DISPATCHING');
  assert.ok(prepared.operationId);
  return { taskId, workerId, ticket, session, effectKey: effect.key, body, prepared };
}
function targetRequest(target, name, body, commandId = randomUUID()) {
  return { v: 1, audience: target.audience, principal: ctx.ids[name], nonce: randomUUID(), issuedMs: Date.now(),
    commandId, action: 'effect.accept', body };
}
async function rawPost(url, caPath, raw) {
  const bytes = Buffer.from(raw), ca = await readFile(caPath);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', agent: false, ca, rejectUnauthorized: true, minVersion: 'TLSv1.3', timeout: 4000,
      headers: { 'content-type': 'application/json', 'content-length': bytes.length } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk)); res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('timeout', () => req.destroy(new Error('TEST_HTTP_TIMEOUT')));
    req.once('error', reject); req.end(bytes);
  });
}
async function rawTarget(target, req, key) {
  const raw = canonical(signed(req, privateKey(ctx.keys[key].privateKeyPath)));
  const response = await rawPost(`${target.endpoint}/`, join(root, 'test-ca.pem'), raw);
  const value = checked(JSON.parse(response.text), publicKey(ctx.keys.target.publicKey));
  return { raw, response, value };
}
async function replayTarget(target, raw) {
  const response = await rawPost(`${target.endpoint}/`, join(root, 'test-ca.pem'), raw);
  return { response, value: checked(JSON.parse(response.text), publicKey(ctx.keys.target.publicKey)) };
}
const effects = target => Number(target.service.db.prepare('SELECT count(*) n FROM effects').get().n);
const arrivals = target => Number(target.service.db.prepare('SELECT count(*) n FROM arrivals').get().n);

try {
  await mkdir(root, { recursive: true });
  sourceStart = await hashSources();
  await setup();

  await step(plan[0], async () => {
    assert.equal((await registerIdentity('old', ctx.scope)).registered, true);
    const outsiderScope = { ...ctx.scope, authority: randomUUID(), owner: randomUUID(), device: 'outsider-device' };
    assert.equal((await registerIdentity('outsider', outsiderScope)).registered, true);
    const discovered = await ctx.clients.targetW.call('identity.public', { id: ctx.ids.old });
    assert.equal(discovered.id, ctx.ids.old);
    assert.equal(discovered.publicKey, ctx.keys.old.publicKey);
    assert.deepEqual(discovered.roles, ['coordinator']);
    ctx.oldW = dynamicW('old');
    await assert.rejects(() => ctx.oldW.call('identity.register', { id: `forbidden-${randomUUID()}`,
      ...ctx.scope, publicKey: ctx.keys.old.publicKey }), { code: 'CONTROL_IDENTITY_REQUIRED' });
    await assert.rejects(() => ctx.oldW.call('identity.public', { id: ctx.ids.old }), { code: 'IDENTITY_DISCOVERY_DENIED' });
    ctx.oldEngine = newEngine('old', ctx.scope);
  });

  await step(plan[1], async () => {
    ctx.baselineTarget = await createTarget();
    ctx.baseline = await preparedEffect(ctx.oldEngine, ctx.oldW, ctx.scope, ctx.baselineTarget);
    const bad = targetRequest(ctx.baselineTarget, 'old', ctx.baseline.body);
    const badResult = await rawTarget(ctx.baselineTarget, bad, 'wrong');
    assert.equal(badResult.response.status, 409);
    assert.equal(badResult.value.code, 'INVALID_SIGNATURE');
    assert.equal(effects(ctx.baselineTarget), 0);
    assert.equal(arrivals(ctx.baselineTarget), 0);
    await assert.rejects(() => dynamicTarget(ctx.baselineTarget, 'outsider').call('effect.accept', {
      ...ctx.baseline.body, callerPrincipal: 'control' }), { code: 'TARGET_CALLER_SCOPE' });
    assert.equal(effects(ctx.baselineTarget), 0);
    // Attacker-controlled body.callerPrincipal is overwritten with the actual
    // verified signer. The valid coordinator may proceed as itself, never as control.
    ctx.baselineRequest = targetRequest(ctx.baselineTarget, 'old', { ...ctx.baseline.body, callerPrincipal: 'control' });
    const accepted = await rawTarget(ctx.baselineTarget, ctx.baselineRequest, 'old');
    assert.equal(accepted.response.status, 200);
    assert.equal(accepted.value.ok, true);
    assert.equal(accepted.value.requestDigest, digest(ctx.baselineRequest));
    assert.equal(accepted.value.commandId, ctx.baselineRequest.commandId);
    assert.equal(accepted.value.body.state, 'CONFIRMED_SUCCESS');
    assert.equal(accepted.value.body.operationId, ctx.baseline.prepared.operationId);
    ctx.baselineRaw = accepted.raw;
    assert.equal(effects(ctx.baselineTarget), 1);
    await ctx.oldEngine.markSent(ctx.data.owner, ctx.baseline.effectKey);
    await ctx.oldEngine.settleEffect(ctx.data.owner, ctx.baseline.effectKey, 'CONFIRMED_SUCCESS', sha(accepted.value.body.receipt));
    ctx.baselineArrivals = arrivals(ctx.baselineTarget);
    return { forgedSignatureRejected: true, foreignCallerRejected: 'TARGET_CALLER_SCOPE', validEffects: 1 };
  });

  await step(plan[2], async () => {
    ctx.oldTarget = await createTarget();
    ctx.oldTicket = await preparedEffect(ctx.oldEngine, ctx.oldW, ctx.scope, ctx.oldTarget);
    const stateBefore = await ctx.clients.admin.call('inspect', {});
    const a = Object.values(stateBefore.authorities).find(item => item.owner === ctx.data.owner);
    assert.equal(a.executionEpochs[ctx.oldTicket.ticket.executionId], 1);
    assert.equal(stateBefore.operations[ctx.oldTicket.prepared.operationId].state, 'DISPATCHING');
    const beforeHead = await ctx.clients.anchor.call('anchor.head', { realm: ctx.realm });
    await stop('witness');
    await start('witness');
    const after = await ctx.clients.admin.call('inspect', {});
    const fenced = Object.values(after.authorities).find(item => item.owner === ctx.data.owner);
    assert.equal(after.serviceEpoch, stateBefore.serviceEpoch + 1);
    assert.equal(fenced.closed, true);
    await assert.rejects(() => ctx.oldW.call('operation.prepare', ctx.oldTicket.body), { code: 'RECOVERY_FENCED' });
    const afterHead = await ctx.clients.anchor.call('anchor.head', { realm: ctx.realm });
    assert.equal(afterHead.seq, beforeHead.seq + 1);
    assert.deepEqual(afterHead, await ctx.clients.floor.call('anchor.head', { realm: ctx.realm }));
    assert.equal(effects(ctx.oldTarget), 0);
    return { serviceEpoch: after.serviceEpoch, oldAuthorityClosed: true, anchoredLock: true };
  });

  await step(plan[3], async () => {
    const recovered = await ctx.clients.admin.call('authority.recover', { authority: ctx.scope.authority,
      owner: ctx.scope.owner, expectedEpoch: 1, device: ctx.freshScope.device });
    assert.equal(recovered.recoveryEpoch, 2);
    assert.equal((await registerIdentity('fresh', ctx.freshScope)).registered, true);
    ctx.freshW = dynamicW('fresh');
    const spoofed = { ...ctx.oldTicket.body, ...ctx.freshScope };
    await assert.rejects(() => ctx.oldW.call('operation.prepare', spoofed), { code: 'RECOVERY_FENCED' });
    await assert.rejects(() => dynamicTarget(ctx.oldTarget, 'old').call('effect.accept', spoofed), { code: 'RECOVERY_FENCED' });
    await assert.rejects(() => ctx.freshW.call('operation.prepare', spoofed), { code: 'EXECUTION_FENCED' });
    await assert.rejects(() => dynamicTarget(ctx.oldTarget, 'fresh').call('effect.accept', spoofed), { code: 'EXECUTION_FENCED' });
    // Same successful command ID but a fresh transport nonce cannot recover a
    // cached success after the original caller was fenced by the new device.
    await assert.rejects(() => dynamicTarget(ctx.baselineTarget, 'old').call('effect.accept', ctx.baselineRequest.body,
      ctx.baselineRequest.commandId), { code: 'RECOVERY_FENCED' });
    assert.equal(effects(ctx.oldTarget), 0);
    assert.equal(effects(ctx.baselineTarget), 1);
    const state = await ctx.clients.admin.call('inspect', {});
    assert.equal(state.operations[ctx.oldTicket.prepared.operationId].state, 'DISPATCHING');
    assert.equal(state.operations[ctx.oldTicket.prepared.operationId].receipt, null);
    return { oldKeyForgedScope: 'RECOVERY_FENCED', oldTicketWithFreshKey: 'EXECUTION_FENCED', newEffects: 0 };
  });

  await step(plan[4], async () => {
    ctx.freshEngine = newEngine('fresh', ctx.freshScope);
    ctx.freshTarget = await createTarget();
    const fresh = await preparedEffect(ctx.freshEngine, ctx.freshW, ctx.freshScope, ctx.freshTarget);
    assert.notEqual(fresh.ticket.executionId, ctx.oldTicket.ticket.executionId);
    ctx.freshEffect = fresh;
    ctx.freshCommandId = randomUUID();
    const accepted = await dynamicTarget(ctx.freshTarget, 'fresh').call('effect.accept', fresh.body, ctx.freshCommandId);
    assert.equal(accepted.state, 'CONFIRMED_SUCCESS');
    assert.equal(accepted.operationId, fresh.prepared.operationId);
    assert.ok(accepted.receipt);
    assert.equal(effects(ctx.freshTarget), 1);
    const state = await ctx.clients.admin.call('inspect', {});
    const authority = Object.values(state.authorities).find(item => item.owner === ctx.data.owner);
    assert.equal(authority.recoveryEpoch, 2);
    assert.equal(authority.executionEpochs[ctx.oldTicket.ticket.executionId], 1);
    assert.equal(authority.executionEpochs[fresh.ticket.executionId], 2);
    return { newlyClaimedEpoch: 2, targetEffects: 1 };
  });

  await step(plan[5], async () => {
    assert.equal((await ctx.clients.admin.call('identity.revoke', { id: ctx.ids.old })).revoked, true);
    await assert.rejects(() => ctx.clients.targetW.call('identity.public', { id: ctx.ids.old }), { code: 'UNKNOWN_SIGNING_IDENTITY' });
    const before = arrivals(ctx.baselineTarget);
    const exact = await replayTarget(ctx.baselineTarget, ctx.baselineRaw);
    assert.equal(exact.response.status, 409);
    assert.equal(exact.value.code, 'UNKNOWN_SIGNING_IDENTITY');
    const again = targetRequest(ctx.baselineTarget, 'old', ctx.baselineRequest.body, ctx.baselineRequest.commandId);
    const freshNonce = await rawTarget(ctx.baselineTarget, again, 'old');
    assert.equal(freshNonce.response.status, 409);
    assert.equal(freshNonce.value.code, 'UNKNOWN_SIGNING_IDENTITY');
    assert.equal(arrivals(ctx.baselineTarget), before);
    assert.equal(effects(ctx.baselineTarget), 1);
    const liveFresh = await ctx.clients.targetW.call('identity.public', { id: ctx.ids.fresh });
    assert.equal(liveFresh.publicKey, ctx.keys.fresh.publicKey);
    return { exactReplay: 'UNKNOWN_SIGNING_IDENTITY', sameCommandFreshNonce: 'UNKNOWN_SIGNING_IDENTITY', targetEffects: 1 };
  });

  await step(plan[6], async () => {
    await stop('anchor');
    await stop('witness');
    await start('witness');
    await assert.rejects(() => ctx.clients.admin.call('inspect', {}), { code: 'WITNESS_UNAVAILABLE' });
    await start('anchor');
    await assert.rejects(() => ctx.freshW.call('inspect', { authority: ctx.scope.authority, owner: ctx.scope.owner }),
      { code: 'SERVICE_BOOT_FENCE_REQUIRED' });
    const recovered = await ctx.clients.admin.call('recover-witness', {});
    assert.equal(recovered.requiresIndependentReadmission, true);
    const state = await ctx.clients.admin.call('inspect', {});
    assert.equal(state.serviceEpoch, 3);
    assert.equal(Object.values(state.authorities).find(item => item.owner === ctx.data.owner).closed, true);
    // The identity is still enrolled and the original command had succeeded;
    // neither the cached target receipt nor command id grants authority now.
    await assert.rejects(() => dynamicTarget(ctx.freshTarget, 'fresh').call('effect.accept',
      ctx.freshEffect.body, ctx.freshCommandId), { code: 'RECOVERY_FENCED' });
    assert.equal(effects(ctx.freshTarget), 1);
    return { duringOutage: 'WITNESS_UNAVAILABLE', afterLinkRestored: 'SERVICE_BOOT_FENCE_REQUIRED',
      cachedSuccessAfterRecovery: 'RECOVERY_FENCED', targetEffects: 1 };
  });
} catch (error) {
  if (!results.some(item => item.status === 'FAIL')) {
    results.push({ name: 'fixture setup', status: 'FAIL', code: error?.code ?? null, error: String(error?.stack ?? error) });
    console.error(`FAIL fixture setup: ${error?.stack ?? error}`);
  }
} finally {
  for (const target of ctx.targets) try { await target.service.close(); } catch (error) {
    results.push({ name: 'close target', status: 'FAIL', code: error?.code ?? null, error: String(error?.stack ?? error) });
  }
  try { ctx.data?.close(); } catch (error) { results.push({ name: 'close scheduler database', status: 'FAIL', error: String(error) }); }
  for (const kind of ['witness', 'anchor', 'floor']) try { await stop(kind); } catch (error) {
    results.push({ name: `close ${kind}`, status: 'FAIL', code: error?.code ?? null, error: String(error?.stack ?? error) });
  }
  for (const name of plan) if (!results.some(item => item.name === name)) results.push({ name, status: 'BLOCKED', reason: 'prior setup or test failed' });
  const sourceEnd = await hashSources();
  const changedDuringRun = sourcePaths.filter(path => sourceStart?.[path] !== sourceEnd[path]);
  if (changedDuringRun.length) results.push({ name: 'source version remained unchanged during run', status: 'FAIL', error: changedDuringRun.join(', ') });
  await mkdir(root, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 identity and recovery epochs, real HTTPS and SQLite', runId,
    recordedAt: new Date().toISOString(), node: process.version, fixtureRoot: root,
    isolation: 'TEST_ONLY_SAME_HOST_THREE_LOGICAL_SERVICES_NOT_PHYSICAL_INDEPENDENCE',
    sourceStart, sourceEnd, changedDuringRun,
    passed: results.filter(item => item.status === 'PASS').length,
    failed: results.filter(item => item.status === 'FAIL').length,
    blocked: results.filter(item => item.status === 'BLOCKED').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(item => item.status !== 'PASS')) process.exitCode = 1;
