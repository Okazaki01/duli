import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { createCloudAssetEnvironment } from './fixtures/asset-publication-cloud.mjs';
import { createPublicationGateway } from '../services/asset-publication/gateway.mjs';
import { digest } from '../packages/recovery-witness/protocol.mjs';

const task = resolve('work/tasks/duli-server-s44-r3-20261110');
const runId = randomUUID(), testRoot = join(task, 'tmp', `real-cos-${runId}`);
const plan = JSON.parse(await readFile('work/tasks/duli-server-s43-20261110/tmp/plan.json', 'utf8'));
const require = createRequire(import.meta.url);
const { createApplication } = require(join(task, 'tmp/api-build/services/api/src/main.js'));
const { AssetPublicationPilot } = require(join(task, 'tmp/api-build/services/api/src/hub/publication-pilot.js'));
const payload = Buffer.from('S443 synthetic protected exact-version recovery '.repeat(1000));
const hash = value => createHash('sha256').update(value).digest('hex');
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const safeCode = error => {
  const value = error?.code ?? error?.message ?? '';
  return typeof value === 'string' && /^[A-Z0-9_]{1,100}$/.test(value) ? value : 'S443_TEST_FAILED';
};
const outcome = { runId, status: 'RUNNING', results: [], cleanup: 'PENDING' };
const owners = new Map(), tickets = new Map();
let database, runtime, security, callbackServer, tunnel, helperProcess, remotePort, gateway, origin, generation;
let owner, access, rootTrust, publishNotAfterMs, accessNotAfterMs, helperReady = false, loseDeleteReply = true;
const intentIds = new Set(), gateways = new Map();
let releaseDelete, notifyDelete, pendingPurge;
const deleteReady = new Promise(yes => { notifyDelete = yes; });
const deleteGate = new Promise(yes => { releaseDelete = yes; });
let lastRpcFailure;

function command(program, args, body, timeout = 120000) {
  return new Promise((yes, no) => {
    const child = spawn(program, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', settled = false;
    const timer = setTimeout(() => { child.kill(); done(new Error('S443_COMMAND_TIMEOUT')); }, timeout);
    function done(error, value) { if (settled) return; settled = true; clearTimeout(timer); error ? no(error) : yes(value); }
    child.stdout.on('data', part => { if (output.length < 1000000) output += part.toString(); });
    child.stderr.on('data', () => {}); child.once('error', () => done(new Error('S443_COMMAND_FAILED')));
    child.once('close', code => done(null, { code, output })); child.stdin.on('error', () => {}); child.stdin.end(body);
  });
}
const ssh = (line, body, timeout) => command('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'duli', line], body, timeout);
async function test(name, action) {
  try { await action(); outcome.results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
  catch (error) { outcome.results.push({ name, status: 'FAIL', code: safeCode(error), rpcFailure: lastRpcFailure }); throw error; }
}
async function rpc(operation, args = {}, ticket, bytes) {
  const metadata = Buffer.from(JSON.stringify({ operation, args, ticket })).toString('base64url');
  const response = await fetch(`http://127.0.0.1:${remotePort}/rpc`, { method: 'POST',
    headers: { 'X-S443-Token': outcomeToken, 'X-S443-Meta': metadata, 'Content-Type': 'application/octet-stream' },
    body: bytes ?? Buffer.alloc(0), signal: AbortSignal.timeout(150000) });
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    lastRpcFailure = { operation, code: failure.code ?? 'S443_RPC_UNAVAILABLE', status: failure.status ?? null };
    if (args.maintenance && ['head','get'].includes(operation)) {
      (outcome.maintenanceReads ??= []).push({ operation, code: lastRpcFailure.code, status: lastRpcFailure.status,
        missingKind: failure.missingKind ?? null });
    }
    const error = Error(lastRpcFailure.code); error.code = lastRpcFailure.code; error.status = failure.status ?? undefined;
    if (['VERSION','KEY','BUCKET','UNCLASSIFIED'].includes(failure.missingKind)) error.missingKind = failure.missingKind;
    throw error;
  }
  if (operation === 'get') {
    const metadata = JSON.parse(Buffer.from(response.headers.get('x-s443-metadata'), 'base64url').toString('utf8'));
    return { ...metadata, body: Readable.fromWeb(response.body) };
  }
  return response.json();
}
const outcomeToken = randomBytes(32).toString('hex');

async function request(path, { user, method = 'GET', body, partHash } = {}) {
  const binary = Buffer.isBuffer(body);
  const response = await fetch(origin + '/api/v1' + path, { method, headers: { Origin: origin,
    ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf, 'X-Account-Id': user.id } : {}), 'X-Duli-Generation': generation,
    ...(body === undefined ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }),
    ...(partHash ? { 'X-Content-Sha256': partHash } : {}) },
    body: body === undefined ? undefined : binary ? body : JSON.stringify(body), signal: AbortSignal.timeout(180000) });
  const data = response.headers.get('content-type')?.includes('application/octet-stream') ? Buffer.from(await response.arrayBuffer()) : await response.json().catch(() => null);
  return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
function expect(response, status) {
  if (response.status !== status) {
    outcome.lastHttpFailure = { actual: response.status, expected: status, code: response.data?.code ?? null };
    throw Error('S443_HTTP_UNEXPECTED');
  }
  return response.data;
}

try {
  await mkdir(testRoot, { recursive: true }); await mkdir(join(task, 'evidence'), { recursive: true });
  try {
    const previous = await readFile(join(task, 'evidence/cloud-runtime-manifest.json'));
    await writeFile(join(task, `evidence/s443-prior-cloud-manifest-${runId}.json`), previous);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const auditedFiles = ['services/api/src/main.ts', 'services/api/src/hub/publication-pilot.ts',
    'services/api/src/hub/publication-upload.ts', 'services/api/src/hub/publication-purge.ts', 'services/api/src/hub/s3-store.ts',
    'services/api/migrations/043_asset_upload_journal.sql', 'services/api/migrations/044_asset_purge_journal.sql',
    'packages/recovery-witness/asset-publication.mjs', 'packages/recovery-witness/asset-acceptance.mjs',
    'services/recovery-witness/asset-publication.mjs', 'services/recovery-witness/server.mjs',
    'tests/server-s443-cos.mjs', 'tests/fixtures/asset-publication-s443-cos-helper.mjs',
    'work/tasks/duli-server-s44-r3-20261110/tmp/api-build/services/api/src/main.js',
    'work/tasks/duli-server-s44-r3-20261110/tmp/api-build/services/api/src/hub/publication-pilot.js',
    'work/tasks/duli-server-s44-r3-20261110/tmp/api-build/services/api/src/hub/publication-upload.js',
    'work/tasks/duli-server-s44-r3-20261110/tmp/api-build/services/api/src/hub/publication-purge.js',
    'work/tasks/duli-server-s44-r3-20261110/tmp/api-build/services/api/src/hub/s3-store.js',
    'work/tasks/duli-server-s44-r3-20261110/tmp/s443-sts-runtime.cjs'];
  outcome.hashes = [];
  for (const file of auditedFiles) outcome.hashes.push({ file, sha256: hash(await readFile(file)) });
  database = await startDatabase({ directory: join(testRoot, 'pg') });
  const port = await freePort(); origin = `http://127.0.0.1:${port}`; generation = randomUUID();
  const generationFile = join(testRoot, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1',
    SCHEDULER_DATABASE_URL: '', DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile,
    DULI_PUBLICATION_TEST_TASK: 'work/tasks/duli-server-s44-r3-20261110' });
  runtime = await createApplication({ assetPilot: ({ db, generation: current }) =>
    new AssetPublicationPilot(db, { generation: current, forOwner: value => owners.get(value) }) });
  await runtime.app.listen(port, '127.0.0.1');
  const registration = await request('/auth/register', { method: 'POST', body: { email: `${randomUUID()}@example.test`,
    password: `Synthetic-${randomUUID()}`, displayName: 'S443 合成账号' } });
  const registered = expect(registration, 201); owner = registered.user.id;
  const sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1', [owner])).rows[0].id;
  const user = { id: owner, csrf: registered.csrfToken, cookie: registration.cookie, sessionId };
  security = await createCloudAssetEnvironment(owner, { stsDirectory: '/srv/duli/control/cos-acceptance/s43/private/sts-runtime' });
  await writeFile(join(task, `evidence/s443-cloud-manifest-${runId}.json`), await readFile(join(task, 'evidence/cloud-runtime-manifest.json')));
  const { realm, scope, cloud, assetClients: clients } = security;
  outcome.realm = realm; outcome.cloud = cloud;
  rootTrust = security.configs.anchor.rootTrust;
  access = { accountRevision: 1, generation, credentialRevision: 1, sessionId, permissionRevision: 1 };
  accessNotAfterMs = Date.now() + 1200000; publishNotAfterMs = accessNotAfterMs;
  await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation, credentialRevision: 1 });
  await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: accessNotAfterMs });
  const storage = { bucket: plan.bucket, region: plan.region, keyPrefix: `${plan.prefix}s443-${runId}/` };
  const decisionId = randomUUID(), semanticSlot = randomUUID();
  await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: hash(Buffer.from(semanticSlot)),
    contentHash: hash(payload), size: payload.length, purpose: 'new-private-asset', authorization: { accountRevision: 1, generation, credentialRevision: 1 },
    storage, publishNotAfterMs });
  const callbackToken = outcomeToken;
  callbackServer = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/witness' || request.headers['x-s443-token'] !== callbackToken) throw Error('DENIED');
      let raw = ''; for await (const chunk of request) { raw += chunk; if (raw.length > 100000) throw Error('DENIED'); }
      const value = JSON.parse(raw), body = value.body;
      if (body?.realm !== realm || body?.owner !== owner || JSON.stringify(body.access) !== JSON.stringify(access)) throw Error('DENIED');
      let result;
      if (['asset.lookup', 'asset.upload.lookup', 'asset.purge.lookup'].includes(value.action) && intentIds.has(body.intentId)) result = await clients.business.call(value.action, body);
      else if (value.action === 'asset.gateway.open' && [...gateways.values()].some(item => item.identity.incarnation === body.incarnation)) result = await clients.gateway.call(value.action, body);
      else throw Error('DENIED');
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
    } catch { response.writeHead(409); response.end('{}'); }
  });
  await new Promise((yes, no) => { callbackServer.once('error', no); callbackServer.listen(0, '127.0.0.1', yes); });
  remotePort = await freePort();
  tunnel = spawn('ssh', ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-L',
    `127.0.0.1:${remotePort}:127.0.0.1:19084`, '-R', `127.0.0.1:19083:127.0.0.1:${callbackServer.address().port}`, 'duli'],
  { windowsHide: true, stdio: 'ignore' });
  await new Promise(yes => setTimeout(yes, 1000)); if (tunnel.exitCode !== null) throw Error('S443_TUNNEL_FAILED');
  for (const [file, target] of [['tests/fixtures/asset-publication-s443-cos-helper.mjs', 's443-cos-helper.mjs'],
    ['work/tasks/duli-server-s44-r3-20261110/tmp/s443-sts-runtime.cjs', 's443-sts-runtime.cjs']]) {
    if ((await command('scp', ['-q', file, `duli:${cloud.stage}/${target}`])).code !== 0) throw Error('S443_TRANSFER_FAILED');
  }
  const stageOutput = await ssh('sudo -n python3 - ' + [cloud.name, realm, cloud.stage, cloud.root].map(quote).join(' '),
    await readFile(join(task, 'tmp/cloud-s443-stage.py')));
  const stageLine = stageOutput.output.split(/\r?\n/).find(line => line.startsWith('S443_STAGE='));
  if (stageOutput.code !== 0 || !stageLine) throw Error('S443_STAGE_FAILED'); outcome.staged = JSON.parse(stageLine.slice('S443_STAGE='.length));
  assert.equal(outcome.staged.status, 'PASS');
  const remoteCommand = `sudo -n docker exec -i ${quote(cloud.name)} node /app/publication-runtime/services/asset-publication/s443-cos-helper.mjs`;
  helperProcess = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'duli', remoteCommand],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let helperStdout = '';
  const ready = new Promise((yes, no) => {
    const timer = setTimeout(() => no(Error('S443_HELPER_TIMEOUT')), 30000);
    helperProcess.stdout.on('data', part => { helperStdout += part.toString(); if (helperStdout.includes('S443_READY')) { clearTimeout(timer); yes(); } });
    helperProcess.stderr.on('data', () => {}); helperProcess.once('error', () => { clearTimeout(timer); no(Error('S443_HELPER_FAILED')); });
    helperProcess.once('close', () => { if (!helperReady) { clearTimeout(timer); no(Error('S443_HELPER_FAILED')); } });
  });
  helperProcess.stdin.end(JSON.stringify({ realm, owner, runId, plan, token: outcomeToken, rootTrust, access, accessNotAfterMs, publishNotAfterMs }));
  await ready; helperReady = true;
  const business = { async call(action, body, commandId) {
    const result = await clients.business.call(action, body, commandId);
    if (action === 'asset.upload.dispatch' && result.send) {
      const slot = body.step === 'part' ? `part:${body.partNumber}` : body.step;
      const entry = result.upload?.slots?.[slot];
      if (!commandId || !entry?.requestHash || !result.acceptance) throw Error('S443_DISPATCH_INVALID');
      tickets.set(`${body.intentId}:${slot}`, { action, body, commandId, acceptance: result.acceptance, specHash: entry.requestHash });
    } else if (action === 'asset.purge.dispatch' && result.send) {
      if (!commandId || !result.purge?.dispatch?.requestHash || !result.acceptance) throw Error('S443_DISPATCH_INVALID');
      tickets.set(`${body.intentId}:purge`, { action, body, commandId, acceptance: result.acceptance, specHash: result.purge.dispatch.requestHash });
    }
    return result;
  } };
  const take = (id, slot) => { const key = `${id}:${slot}`, ticket = tickets.get(key); tickets.delete(key); return ticket; };
  const idFromKey = key => {
    if (typeof key !== 'string' || !key.startsWith(storage.keyPrefix)) throw Error('S443_KEY_INVALID');
    const id = key.slice(storage.keyPrefix.length).split('/')[0];
    if (!intentIds.has(id)) throw Error('S443_KEY_INVALID');
    return id;
  };
  const storeFor = (id, maintenance = false) => ({
    bucket: plan.bucket, keyPrefix: storage.keyPrefix, encryption: 'AES256',
    async createMultipart(input) { return rpc('createMultipart', { intentId: id, key: input.key, sha256: input.sha256 }, take(id, 'allocate')); },
    async uploadPart(input) { return rpc('uploadPart', { intentId: id, key: input.key, uploadId: input.uploadId,
      partNumber: input.partNumber }, take(id, `part:${input.partNumber}`), input.body); },
    async complete(input) { return rpc('complete', { intentId: id, key: input.key, uploadId: input.uploadId,
      parts: input.parts, ifAbsent: input.ifAbsent }, take(id, 'complete')); },
    async head(input) { return rpc('head', { intentId: id ?? idFromKey(input.key), key: input.key, versionId: input.versionId, maintenance }); },
    async get(input) { return rpc('get', { intentId: id ?? idFromKey(input.key), key: input.key, versionId: input.versionId, maintenance }); },
    async listAllParts(input) { return rpc('listAllParts', { intentId: id, key: input.key, uploadId: input.uploadId }); },
    async findMultipart(key) { return rpc('findMultipart', { intentId: id, key }); },
    async inventory() { return rpc('inventory', { intentId: id }); },
    async abort(input) { return rpc('abort', { intentId: id, key: input.key, uploadId: input.uploadId }); },
    async deleteVersion(input) {
      const ticket = take(id, 'purge');
      notifyDelete(); await deleteGate;
      const result = await rpc('deleteVersion', { intentId: id, key: input.key, versionId: input.versionId }, ticket);
      if (loseDeleteReply) { loseDeleteReply = false; throw Error('S443_INJECTED_RESPONSE_LOSS'); }
      return result;
    },
  });
  const proxy = storeFor();
  const upload = { rootTrust, businessPrincipalId: 'coordinatorRecovered',
    async forUpload(intent) { intentIds.add(intent.intentId); await rpc('preflight', { intentId: intent.intentId }); return storeFor(intent.intentId); },
    async forReconcile(intent) { return storeFor(intent.intentId); }, async forCleanup(intent) { return storeFor(intent.intentId); } };
  const purge = { rootTrust, businessPrincipalId: 'coordinatorRecovered',
    async forPurge(intent) { await rpc('purgePreflight', { intentId: intent.intentId }); return storeFor(intent.intentId, true); },
    async forReconcile(intent) { await rpc('purgePreflight', { intentId: intent.intentId }); return storeFor(intent.intentId, true); } };
  let activeGateway;
  owners.set(owner, { realm, coordinator: clients.coordinator, business, store: proxy, region: plan.region, upload, purge,
    async openGateway(requestAccess, callback) {
      if (JSON.stringify(requestAccess) !== JSON.stringify(access) || !activeGateway) throw Error('S443_GATEWAY_INVALID');
      activeGateway.setPublication(callback); return activeGateway.gateway;
    } });
  async function newGateway(id) {
    let publication;
    const spool = join(testRoot, `spool-${randomUUID()}`); await mkdir(spool, { recursive: true });
    const current = createPublicationGateway({ realm, owner, principalId: 'target', witness: clients.gateway, store: proxy,
      region: plan.region, spoolDirectory: spool, rootTrust, access, publication: target => publication(target) });
    const identity = current.identity(), entry = { gateway: current, identity, setPublication: value => { publication = value; } };
    gateways.set(id, entry); activeGateway = entry; gateway = current;
    await clients.decision.call('asset.gateway.admit', { ...identity, serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 600000 });
    await rpc('gateway', { intentId: id, incarnation: identity.incarnation });
  }
  async function finishUpload(id) {
    const part = expect(await request(`/asset-pilot/imports/${id}/parts/1`, { user, method: 'PUT', body: payload, partHash: hash(payload) }), 200);
    assert.equal(part.status, 'READY'); await newGateway(id);
    const finished = expect(await request(`/asset-pilot/imports/${id}/finish`, { user, method: 'POST', body: {} }), 200);
    assert.equal(finished.status, 'VISIBLE');
    return clients.business.call('asset.lookup', { ...scope, intentId: id, access });
  }
  let oldId, oldReference, approval, newId, newReference;
  await test('real_initial_version_and_independent_purge_approval', async () => {
    const opened = expect(await request('/asset-pilot/imports', { user, method: 'POST', body: { decisionId } }), 200);
    assert.equal(opened.status, 'UPLOADING'); oldId = opened.intent.intentId;
    const record = await finishUpload(oldId); oldReference = record.reference;
    assert.ok(oldReference.versionId && oldReference.versionId !== 'null');
    const deleted = expect(await request(`/asset-pilot/assets/${oldId}/delete`, { user, method: 'POST', body: { expectedRevision: 1 } }), 200);
    const approvalId = randomUUID();
    const approved = await clients.decision.call('asset.purge.approve', { ...scope, intentId: oldId, approvalId,
      expectedLifecycleRevision: deleted.lifecycle.revision, referenceDigest: digest(oldReference),
      authorization: { accountRevision: 1, generation, credentialRevision: 1 }, notAfterMs: Date.now() + 600000 });
    approval = { approvalId, approvalRevision: approved.purge.approvalRevision };
  });
  await test('late_delete_is_dispatched_and_held_before_sdk', async () => {
    pendingPurge = request(`/asset-pilot/assets/${oldId}/purge`, { user, method: 'POST', body: approval });
    await Promise.race([deleteReady, new Promise((_, no) => setTimeout(() => no(Error('S443_DELETE_TIMEOUT')), 30000))]);
    const fact = await clients.business.call('asset.purge.lookup', { ...scope, intentId: oldId, access });
    assert.equal(fact.purge.dispatch.spec.versionId, oldReference.versionId);
    const stillPresent = await storeFor(oldId, true).head({ key: oldReference.key, versionId: oldReference.versionId });
    assert.equal(stillPresent.versionId, oldReference.versionId);
  });
  await test('authorized_successor_publishes_before_old_delete', async () => {
    const recoveryDecision = randomUUID(), slot = randomUUID();
    await clients.decision.call('asset.authorize', { ...scope, decisionId: recoveryDecision, semanticSlot: slot, requestHash: hash(Buffer.from(slot)),
      contentHash: hash(payload), size: payload.length, purpose: 'new-private-asset', authorization: { accountRevision: 1, generation, credentialRevision: 1 },
      predecessor: { intentId: oldId, referenceDigest: digest(oldReference), purgeApprovalId: approval.approvalId }, storage, publishNotAfterMs });
    const competingDecision = randomUUID(), competingSlot = randomUUID();
    await assert.rejects(() => clients.decision.call('asset.authorize', { ...scope, decisionId: competingDecision,
      semanticSlot: competingSlot, requestHash: hash(Buffer.from(competingSlot)), contentHash: hash(payload), size: payload.length,
      purpose: 'new-private-asset', authorization: { accountRevision: 1, generation, credentialRevision: 1 },
      predecessor: { intentId: oldId, referenceDigest: digest(oldReference), purgeApprovalId: approval.approvalId }, storage, publishNotAfterMs }),
    error => error.code === 'ASSET_RECOVERY_RESERVED');
    outcome.competingSuccessor = 'ASSET_RECOVERY_RESERVED';
    const recovery = expect(await request(`/asset-pilot/assets/${oldId}/recover`, { user, method: 'POST', body: { decisionId: recoveryDecision } }), 200);
    assert.equal(recovery.status, 'UPLOADING'); newId = recovery.intent.intentId; assert.notEqual(newId, oldId);
    const record = await finishUpload(newId); newReference = record.reference;
    assert.notEqual(newReference.key, oldReference.key); assert.equal(newReference.sha256, oldReference.sha256);
    const current = await storeFor(newId).head({ key: newReference.key, versionId: newReference.versionId });
    assert.equal(current.sha256, hash(payload));
  });
  await test('lost_late_delete_response_readonly_reconciliation', async () => {
    releaseDelete();
    const first = expect(await pendingPurge, 200); pendingPurge = null; assert.equal(first.status, 'UNKNOWN');
    const before = await rpc('evidence'); assert.equal(before.calls.purge, 1);
    const reconciled = expect(await request(`/asset-pilot/assets/${oldId}/purge/reconcile`, { user, method: 'POST', body: {} }), 200);
    assert.equal(reconciled.status, 'ABSENT');
    const retry = expect(await request(`/asset-pilot/assets/${oldId}/purge`, { user, method: 'POST', body: approval }), 200);
    assert.equal(retry.status, 'ABSENT');
    const after = await rpc('evidence'); assert.equal(after.calls.purge, 1);
    const missing = outcome.maintenanceReads ?? [];
    assert.ok(missing.some(item => item.operation === 'head' && item.code === 'NOT_FOUND' && item.status === 404));
    assert.ok(missing.some(item => item.operation === 'get' && item.code === 'NOT_FOUND' && item.status === 404 && ['KEY','VERSION'].includes(item.missingKind)));
    const rootFact = await clients.business.call('asset.purge.lookup', { ...scope, intentId: oldId, access });
    assert.equal(rootFact.purge.observed.outcome, 'ABSENT');
    const journal = await database.admin.query('SELECT count(*)::int n FROM hub.publication_purge_journal WHERE intent_id=$1 AND evidence_hash IS NOT NULL', [oldId]);
    assert.equal(journal.rows[0].n, 1);
    outcome.purge = { injectedAfterSdkSuccess: true, sdkDeletesBefore: before.calls.purge, sdkDeletesAfter: after.calls.purge,
      oldVersionId: oldReference.versionId, oldKey: oldReference.key, newVersionId: newReference.versionId, newKey: newReference.key,
      journalTombstones: journal.rows[0].n };
  });
  await test('successor_survives_late_delete_and_gateway_reads_exact_bytes', async () => {
    const head = await storeFor(newId).head({ key: newReference.key, versionId: newReference.versionId });
    assert.equal(head.versionId, newReference.versionId); assert.equal(head.sha256, hash(payload));
    const content = await request(`/asset-pilot/assets/${newId}/content`, { user });
    assert.equal(content.status, 200); assert.equal(content.data.length, payload.length); assert.equal(hash(content.data), hash(payload));
  });
  outcome.runtime = await rpc('evidence'); outcome.status = 'PASS';
} catch (error) {
  outcome.status = 'FAIL'; outcome.failure = safeCode(error); outcome.rpcFailure = lastRpcFailure;
} finally {
  releaseDelete?.();
  let pendingSettled = true;
  if (pendingPurge) {
    try { await Promise.race([pendingPurge.catch(() => {}), new Promise((_, no) => setTimeout(() => no(Error('S443_PENDING_DELETE')), 45000))]); }
    catch { pendingSettled = false; outcome.status = 'FAIL'; outcome.cleanup = 'PENDING_DELETE'; }
  }
  if (helperReady && pendingSettled) {
    try { outcome.runtime = await rpc('evidence'); outcome.cleanup = (await rpc('cleanup')).cleanup; }
    catch (error) { outcome.cleanup = 'FAIL'; outcome.cleanupError = safeCode(error); outcome.status = 'FAIL'; }
    try { await rpc('stop'); } catch { outcome.helperStop = 'FAIL'; outcome.status = 'FAIL'; }
  } else if (!helperReady) outcome.cleanup = 'NO_CLOUD_MUTATION';
  for (const entry of gateways.values()) await entry.gateway.close();
  if (helperProcess && helperProcess.exitCode === null) helperProcess.kill();
  tunnel?.kill(); if (callbackServer) { callbackServer.closeAllConnections(); await new Promise(yes => callbackServer.close(yes)); }
  try { await security?.close(); } catch { outcome.fixtureCleanup = 'FAIL'; outcome.status = 'FAIL'; }
  await runtime?.close(); await database?.stop();
  await writeFile(join(task, `evidence/s443-real-cos-${runId}.json`), JSON.stringify(outcome, null, 2));
  console.log('S443_FINAL=' + JSON.stringify({ status: outcome.status, failure: outcome.failure, cleanup: outcome.cleanup,
    rpcFailure: outcome.rpcFailure, runId, results: outcome.results.length }));
  if (outcome.status !== 'PASS' || outcome.cleanup !== 'PASS') process.exitCode = 1;
}
