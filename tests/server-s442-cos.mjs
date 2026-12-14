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

const task = resolve('work/tasks/duli-server-s44-r2-20261110');
const runId = randomUUID(), testRoot = join(task, 'tmp', `real-cos-${runId}`);
const plan = JSON.parse(await readFile('work/tasks/duli-server-s43-20261110/tmp/plan.json', 'utf8'));
const require = createRequire(import.meta.url);
const { createApplication } = require(join(task, 'tmp/api-build/services/api/src/main.js'));
const { AssetPublicationPilot } = require(join(task, 'tmp/api-build/services/api/src/hub/publication-pilot.js'));
const PART = 8 * 1024 * 1024;
const payload = Buffer.alloc(PART + 65539, 0x5a);
const hash = value => createHash('sha256').update(value).digest('hex');
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const safeCode = error => {
  const value = error?.code ?? error?.message ?? '';
  return typeof value === 'string' && /^[A-Z0-9_]{1,100}$/.test(value) ? value : 'S442_TEST_FAILED';
};
const outcome = { runId, status: 'RUNNING', results: [], cleanup: 'PENDING' };
const owners = new Map(), tickets = new Map();
let database, runtime, security, callbackServer, tunnel, helperProcess, remotePort, gateway, origin, generation;
let owner, access, intentId, rootTrust, publishNotAfterMs, accessNotAfterMs, helperReady = false, lostPart = false;
let lastRpcFailure;

function command(program, args, body, timeout = 120000) {
  return new Promise((yes, no) => {
    const child = spawn(program, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', settled = false;
    const timer = setTimeout(() => { child.kill(); done(new Error('S442_COMMAND_TIMEOUT')); }, timeout);
    function done(error, value) { if (settled) return; settled = true; clearTimeout(timer); error ? no(error) : yes(value); }
    child.stdout.on('data', part => { if (output.length < 1000000) output += part.toString(); });
    child.stderr.on('data', () => {}); child.once('error', () => done(new Error('S442_COMMAND_FAILED')));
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
    headers: { 'X-S442-Token': outcomeToken, 'X-S442-Meta': metadata, 'Content-Type': 'application/octet-stream' },
    body: bytes ?? Buffer.alloc(0), signal: AbortSignal.timeout(150000) });
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    lastRpcFailure = { operation, code: failure.code ?? 'S442_RPC_UNAVAILABLE', status: failure.status ?? null };
    const error = Error(lastRpcFailure.code); error.code = lastRpcFailure.code; throw error;
  }
  if (operation === 'get') {
    const metadata = JSON.parse(Buffer.from(response.headers.get('x-s442-metadata'), 'base64url').toString('utf8'));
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
    throw Error('S442_HTTP_UNEXPECTED');
  }
  return response.data;
}

try {
  await mkdir(testRoot, { recursive: true }); await mkdir(join(task, 'evidence'), { recursive: true });
  try {
    const previous = await readFile(join(task, 'evidence/cloud-runtime-manifest.json'));
    await writeFile(join(task, `evidence/s442-prior-cloud-manifest-${runId}.json`), previous);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const auditedFiles = ['services/api/src/main.ts', 'services/api/src/hub/publication-pilot.ts',
    'services/api/src/hub/publication-upload.ts', 'services/api/migrations/043_asset_upload_journal.sql',
    'packages/recovery-witness/asset-publication.mjs', 'packages/recovery-witness/asset-acceptance.mjs',
    'services/recovery-witness/asset-publication.mjs', 'services/recovery-witness/server.mjs',
    'tests/server-s442-cos.mjs', 'tests/fixtures/asset-publication-s442-cos-helper.mjs',
    'work/tasks/duli-server-s44-r2-20261110/tmp/api-build/services/api/src/main.js',
    'work/tasks/duli-server-s44-r2-20261110/tmp/api-build/services/api/src/hub/publication-pilot.js',
    'work/tasks/duli-server-s44-r2-20261110/tmp/api-build/services/api/src/hub/publication-upload.js',
    'work/tasks/duli-server-s44-r2-20261110/tmp/s442-sts-runtime.cjs'];
  outcome.hashes = [];
  for (const file of auditedFiles) outcome.hashes.push({ file, sha256: hash(await readFile(file)) });
  database = await startDatabase({ directory: join(testRoot, 'pg') });
  const port = await freePort(); origin = `http://127.0.0.1:${port}`; generation = randomUUID();
  const generationFile = join(testRoot, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1',
    SCHEDULER_DATABASE_URL: '', DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile,
    DULI_PUBLICATION_TEST_TASK: 'work/tasks/duli-server-s44-r2-20261110' });
  runtime = await createApplication({ assetPilot: ({ db, generation: current }) =>
    new AssetPublicationPilot(db, { generation: current, forOwner: value => owners.get(value) }) });
  await runtime.app.listen(port, '127.0.0.1');
  const registration = await request('/auth/register', { method: 'POST', body: { email: `${randomUUID()}@example.test`,
    password: `Synthetic-${randomUUID()}`, displayName: 'S442 合成账号' } });
  const registered = expect(registration, 201); owner = registered.user.id;
  const sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1', [owner])).rows[0].id;
  const user = { id: owner, csrf: registered.csrfToken, cookie: registration.cookie, sessionId };
  security = await createCloudAssetEnvironment(owner, { stsDirectory: '/srv/duli/control/cos-acceptance/s43/private/sts-runtime' });
  await writeFile(join(task, `evidence/s442-cloud-manifest-${runId}.json`), await readFile(join(task, 'evidence/cloud-runtime-manifest.json')));
  const { realm, scope, cloud, assetClients: clients } = security;
  outcome.realm = realm; outcome.cloud = cloud;
  rootTrust = security.configs.anchor.rootTrust;
  access = { accountRevision: 1, generation, credentialRevision: 1, sessionId, permissionRevision: 1 };
  accessNotAfterMs = Date.now() + 1200000; publishNotAfterMs = accessNotAfterMs;
  await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation, credentialRevision: 1 });
  await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: accessNotAfterMs });
  const storage = { bucket: plan.bucket, region: plan.region, keyPrefix: `${plan.prefix}s442-${runId}/` };
  const decisionId = randomUUID(), semanticSlot = randomUUID();
  await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: hash(Buffer.from(semanticSlot)),
    contentHash: hash(payload), size: payload.length, purpose: 'new-private-asset', authorization: { accountRevision: 1, generation, credentialRevision: 1 },
    storage, publishNotAfterMs });
  const callbackToken = outcomeToken;
  let gatewayIdentity;
  callbackServer = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/witness' || request.headers['x-s442-token'] !== callbackToken) throw Error('DENIED');
      let raw = ''; for await (const chunk of request) { raw += chunk; if (raw.length > 100000) throw Error('DENIED'); }
      const value = JSON.parse(raw), body = value.body;
      if (body?.realm !== realm || body?.owner !== owner || JSON.stringify(body.access) !== JSON.stringify(access)) throw Error('DENIED');
      let result;
      if (value.action === 'asset.lookup' && body.intentId === intentId) result = await clients.business.call(value.action, body);
      else if (value.action === 'asset.upload.lookup' && body.intentId === intentId) result = await clients.business.call(value.action, body);
      else if (value.action === 'asset.gateway.open' && body.incarnation === gatewayIdentity?.incarnation) result = await clients.gateway.call(value.action, body);
      else throw Error('DENIED');
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
    } catch { response.writeHead(409); response.end('{}'); }
  });
  await new Promise((yes, no) => { callbackServer.once('error', no); callbackServer.listen(0, '127.0.0.1', yes); });
  remotePort = await freePort();
  tunnel = spawn('ssh', ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-L',
    `127.0.0.1:${remotePort}:127.0.0.1:19084`, '-R', `127.0.0.1:19083:127.0.0.1:${callbackServer.address().port}`, 'duli'],
  { windowsHide: true, stdio: 'ignore' });
  await new Promise(yes => setTimeout(yes, 1000)); if (tunnel.exitCode !== null) throw Error('S442_TUNNEL_FAILED');
  for (const [file, target] of [['tests/fixtures/asset-publication-s442-cos-helper.mjs', 's442-cos-helper.mjs'],
    ['work/tasks/duli-server-s44-r2-20261110/tmp/s442-sts-runtime.cjs', 's442-sts-runtime.cjs']]) {
    if ((await command('scp', ['-q', file, `duli:${cloud.stage}/${target}`])).code !== 0) throw Error('S442_TRANSFER_FAILED');
  }
  const stageOutput = await ssh('sudo -n python3 - ' + [cloud.name, realm, cloud.stage, cloud.root].map(quote).join(' '),
    await readFile(join(task, 'tmp/cloud-s442-stage.py')));
  const stageLine = stageOutput.output.split(/\r?\n/).find(line => line.startsWith('S442_STAGE='));
  if (stageOutput.code !== 0 || !stageLine) throw Error('S442_STAGE_FAILED'); outcome.staged = JSON.parse(stageLine.slice('S442_STAGE='.length));
  assert.equal(outcome.staged.status, 'PASS');
  const remoteCommand = `sudo -n docker exec -i ${quote(cloud.name)} node /app/publication-runtime/services/asset-publication/s442-cos-helper.mjs`;
  helperProcess = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'duli', remoteCommand],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let helperStdout = '';
  const ready = new Promise((yes, no) => {
    const timer = setTimeout(() => no(Error('S442_HELPER_TIMEOUT')), 30000);
    helperProcess.stdout.on('data', part => { helperStdout += part.toString(); if (helperStdout.includes('S442_READY')) { clearTimeout(timer); yes(); } });
    helperProcess.stderr.on('data', () => {}); helperProcess.once('error', () => { clearTimeout(timer); no(Error('S442_HELPER_FAILED')); });
    helperProcess.once('close', () => { if (!helperReady) { clearTimeout(timer); no(Error('S442_HELPER_FAILED')); } });
  });
  helperProcess.stdin.end(JSON.stringify({ realm, owner, runId, plan, token: outcomeToken, rootTrust, access, accessNotAfterMs, publishNotAfterMs }));
  await ready; helperReady = true;
  const business = { async call(action, body, commandId) {
    const result = await clients.business.call(action, body, commandId);
    if (action === 'asset.upload.dispatch' && result.send) {
      const slot = body.step === 'part' ? `part:${body.partNumber}` : body.step;
      const entry = result.upload?.slots?.[slot];
      if (!commandId || !entry?.requestHash || !result.acceptance) throw Error('S442_DISPATCH_INVALID');
      tickets.set(slot, { action, body, commandId, acceptance: result.acceptance, specHash: entry.requestHash });
    }
    return result;
  } };
  const proxy = {
    bucket: plan.bucket, keyPrefix: storage.keyPrefix, encryption: 'AES256',
    async createMultipart(input) { const ticket = tickets.get('allocate'); tickets.delete('allocate'); return rpc('createMultipart', { key: input.key, sha256: input.sha256 }, ticket); },
    async uploadPart(input) {
      const slot = `part:${input.partNumber}`, ticket = tickets.get(slot); tickets.delete(slot);
      const result = await rpc('uploadPart', { key: input.key, uploadId: input.uploadId, partNumber: input.partNumber }, ticket, input.body);
      if (input.partNumber === 1 && !lostPart) { lostPart = true; throw Error('S442_INJECTED_RESPONSE_LOSS'); }
      return result;
    },
    async complete(input) { const ticket = tickets.get('complete'); tickets.delete('complete'); return rpc('complete',
      { key: input.key, uploadId: input.uploadId, parts: input.parts, ifAbsent: input.ifAbsent }, ticket); },
    async head(input) { return rpc('head', { key: input.key, versionId: input.versionId }); },
    async get(input) { return rpc('get', { key: input.key, versionId: input.versionId }); },
    async listAllParts(input) { return rpc('listAllParts', { key: input.key, uploadId: input.uploadId }); },
    async findMultipart(key) { return rpc('findMultipart', { key }); },
    async inventory() { return rpc('inventory'); },
    async abort(input) { return rpc('abort', { key: input.key, uploadId: input.uploadId }); },
  };
  const upload = { rootTrust, businessPrincipalId: 'coordinatorRecovered',
    async forUpload(intent) { intentId = intent.intentId; await rpc('preflight', { intentId }); return proxy; },
    async forReconcile() { return proxy; }, async forCleanup() { return proxy; } };
  let publication;
  owners.set(owner, { realm, coordinator: clients.coordinator, business, store: proxy, region: plan.region, upload,
    async openGateway(requestAccess, callback) {
      if (JSON.stringify(requestAccess) !== JSON.stringify(access) || !gateway) throw Error('S442_GATEWAY_INVALID');
      publication = callback; return gateway;
    } });

  await test('real_http_allocation_and_root_dispatch', async () => {
    const opened = expect(await request('/asset-pilot/imports', { user, method: 'POST', body: { decisionId } }), 200);
    assert.equal(opened.status, 'UPLOADING'); intentId = opened.intent.intentId;
    assert.equal(opened.upload.partsTotal, 2); assert.equal(opened.upload.allocated, true);
    const snapshot = await rpc('evidence'); assert.equal(snapshot.calls.allocate, 1);
  });
  await test('lost_real_part_response_recovers_readonly_without_repeat_write', async () => {
    const first = payload.subarray(0, PART);
    const unknown = expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user, method: 'PUT', body: first, partHash: hash(first) }), 200);
    assert.equal(unknown.status, 'UNKNOWN');
    const before = await rpc('evidence'); assert.equal(before.calls.part, 1);
    const recovered = expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user, method: 'PUT', body: first, partHash: hash(first) }), 200);
    assert.equal(recovered.status, 'READY');
    const after = await rpc('evidence'); assert.equal(after.calls.part, 1); assert.ok(after.calls.listAllParts >= 1);
    outcome.lostResponse = { injectedAfterSdkSuccess: true, sendsBefore: before.calls.part, sendsAfter: after.calls.part,
      readonlyPartLists: after.calls.listAllParts };
  });
  await test('second_binary_part_real_cos', async () => {
    const second = payload.subarray(PART);
    const part = expect(await request(`/asset-pilot/imports/${intentId}/parts/2`, { user, method: 'PUT', body: second, partHash: hash(second) }), 200);
    assert.equal(part.status, 'READY');
    const fact = await clients.business.call('asset.upload.lookup', { ...scope, intentId, access });
    assert.ok(fact.upload.slots.allocate.observed && fact.upload.slots['part:1'].observed && fact.upload.slots['part:2'].observed);
  });
  const spool = join(testRoot, 'spool'); await mkdir(spool, { recursive: true });
  gateway = createPublicationGateway({ realm, owner, principalId: 'target', witness: clients.gateway, store: proxy,
    region: plan.region, spoolDirectory: spool, rootTrust, access, publication: id => publication(id) });
  gatewayIdentity = gateway.identity();
  await clients.decision.call('asset.gateway.admit', { ...gatewayIdentity, serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 600000 });
  await rpc('gateway', { incarnation: gatewayIdentity.incarnation });
  await test('real_cos_complete_sha_version_pg_projection_visible', async () => {
    const finished = expect(await request(`/asset-pilot/imports/${intentId}/finish`, { user, method: 'POST', body: {} }), 200);
    assert.equal(finished.status, 'VISIBLE'); assert.equal(finished.intent.contentHash, hash(payload));
    const again = expect(await request(`/asset-pilot/imports/${intentId}/finish`, { user, method: 'POST', body: {} }), 200);
    assert.equal(again.status, 'VISIBLE');
    const fact = await clients.business.call('asset.lookup', { ...scope, intentId, access });
    assert.equal(fact.state, 'COMMITTED'); assert.ok(fact.reference.versionId && fact.reference.versionId !== 'null');
    assert.equal(fact.reference.encryption, 'AES256'); assert.equal(fact.reference.sha256, hash(payload));
    const counts = await rpc('evidence'); assert.equal(counts.calls.complete, 1); assert.equal(counts.calls.part, 2);
    const journal = await database.admin.query('SELECT count(*)::int AS n FROM hub.publication_upload_journal WHERE intent_id=$1', [intentId]);
    assert.equal(journal.rows[0].n, 4);
    outcome.commit = { versionPresent: true, encryption: fact.reference.encryption, size: payload.length,
      sha256: hash(payload), journalSlots: journal.rows[0].n, writes: counts.calls };
  });
  await test('real_gateway_returns_exact_binary_bytes', async () => {
    const content = await request(`/asset-pilot/assets/${intentId}/content`, { user });
    assert.equal(content.status, 200); assert.equal(content.data.length, payload.length); assert.equal(hash(content.data), hash(payload));
  });
  outcome.runtime = await rpc('evidence'); outcome.status = 'PASS';
} catch (error) {
  outcome.status = 'FAIL'; outcome.failure = safeCode(error); outcome.rpcFailure = lastRpcFailure;
} finally {
  if (helperReady) {
    try { outcome.runtime = await rpc('evidence'); outcome.cleanup = (await rpc('cleanup')).cleanup; }
    catch (error) { outcome.cleanup = 'FAIL'; outcome.cleanupError = safeCode(error); outcome.status = 'FAIL'; }
    try { await rpc('stop'); } catch { outcome.helperStop = 'FAIL'; outcome.status = 'FAIL'; }
  } else outcome.cleanup = 'NO_CLOUD_MUTATION';
  await gateway?.close();
  if (helperProcess && helperProcess.exitCode === null) helperProcess.kill();
  tunnel?.kill(); if (callbackServer) { callbackServer.closeAllConnections(); await new Promise(yes => callbackServer.close(yes)); }
  try { await security?.close(); } catch { outcome.fixtureCleanup = 'FAIL'; outcome.status = 'FAIL'; }
  await runtime?.close(); await database?.stop();
  await writeFile(join(task, `evidence/s442-real-cos-${runId}.json`), JSON.stringify(outcome, null, 2));
  console.log('S442_FINAL=' + JSON.stringify({ status: outcome.status, failure: outcome.failure, cleanup: outcome.cleanup,
    rpcFailure: outcome.rpcFailure, runId, results: outcome.results.length }));
  if (outcome.status !== 'PASS' || outcome.cleanup !== 'PASS') process.exitCode = 1;
}
