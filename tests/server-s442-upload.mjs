import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { createAssetEnvironment } from './fixtures/asset-publication-environment.mjs';
import { createPublicationGateway } from '../services/asset-publication/gateway.mjs';

const task = resolve(process.env.DULI_SERVER_TEST_TASK ?? 'work/tasks/duli-server-s44-r2-20261110');
const root = join(task, 'tmp', `upload-http-${randomUUID()}`);
const build = join(task, 'tmp/api-build');
const require = createRequire(import.meta.url);
const { createApplication } = require(join(build, 'services/api/src/main.js'));
const { AssetPublicationPilot } = require(join(build, 'services/api/src/hub/publication-pilot.js'));
const PART = 8 * 1024 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const results = [], environments = [], owners = new Map();
let database, runtime, origin, generation, releasePending;

async function check(name, action) {
  try { await action(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, status: 'FAIL', detail: error.code ?? error.message }); console.error('FAIL ' + name); throw error; }
}
async function request(path, { user, method = 'GET', body, partHash, account = user?.id } = {}) {
  const binary = Buffer.isBuffer(body);
  const response = await fetch(origin + '/api/v1' + path, { method, headers: {
    Origin: origin, ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf } : {}),
    ...(account ? { 'X-Account-Id': account } : {}), 'X-Duli-Generation': generation,
    ...(body === undefined ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }),
    ...(partHash ? { 'X-Content-Sha256': partHash } : {}),
  }, body: body === undefined ? undefined : binary ? body : JSON.stringify(body), signal: AbortSignal.timeout(180000) });
  const data = response.headers.get('content-type')?.includes('application/octet-stream')
    ? Buffer.from(await response.arrayBuffer()) : await response.json().catch(() => null);
  return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
function expect(response, status, code) {
  assert.equal(response.status, status, JSON.stringify({ actual: response.status, code: response.data?.code }));
  if (code) assert.equal(response.data?.code, code);
  return response.data;
}
function hidesStorage(value) {
  assert.doesNotMatch(JSON.stringify(value), /uploadId|versionId|etag|keyPrefix|payload\.bin|synthetic-version/i);
}
async function register(label) {
  const credentials = { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  const response = await request('/auth/register', { method: 'POST', body: { ...credentials, displayName: label } });
  const value = expect(response, 201);
  const sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1', [value.user.id])).rows[0].id;
  return { id: value.user.id, csrf: value.csrfToken, cookie: response.cookie, sessionId };
}

function objectStore(owner) {
  const uploads = new Map(), versions = new Map(), counts = { allocate: 0, part: 0, complete: 0, abort: 0 };
  const faults = { allocate: false, parts: new Set(), complete: false, holdParts: false, holdComplete: false };
  let partStarted = 0, notifyPart, partReleased, releaseParts, notifyComplete, completeReleased, releaseComplete;
  const keyPrefix = owner + '/';
  const store = {
    bucket: 'synthetic-1234567890', keyPrefix, encryption: 'AES256', uploads, versions, counts, faults,
    async createMultipart(input) {
      counts.allocate++; const id = 'synthetic-upload-' + randomUUID();
      uploads.set(id, { key: input.key, sha256: input.sha256, parts: new Map() });
      if (faults.allocate) { faults.allocate = false; throw Error('synthetic lost create response'); }
      return { uploadId: id };
    },
    async findMultipart(key) { return [...uploads].filter(([, entry]) => entry.key === key).map(([id]) => id); },
    async uploadPart(input) {
      counts.part++;
      const upload = uploads.get(input.uploadId); if (!upload || upload.key !== input.key) throw Error('missing upload');
      if (faults.holdParts) {
        partStarted++; if (partStarted >= 2) notifyPart?.();
        await partReleased;
      }
      const bytes = Buffer.from(input.body), etag = 'etag-' + sha(bytes);
      upload.parts.set(input.partNumber, { partNumber: input.partNumber, etag, size: bytes.length, bytes });
      if (faults.parts.delete(input.partNumber)) throw Error('synthetic lost part response');
      return { partNumber: input.partNumber, etag, size: bytes.length };
    },
    async listAllParts(input) {
      const upload = uploads.get(input.uploadId); if (!upload || upload.key !== input.key) throw Error('missing upload');
      return [...upload.parts.values()].sort((a, b) => a.partNumber - b.partNumber).map(({ partNumber, etag, size }) => ({ partNumber, etag, size }));
    },
    async complete(input) {
      counts.complete++;
      const upload = uploads.get(input.uploadId); if (!upload || upload.key !== input.key) throw Error('missing upload');
      const selected = input.parts.map(part => upload.parts.get(part.partNumber));
      if (selected.some((part, index) => !part || part.etag !== input.parts[index].etag)) throw Error('part mismatch');
      const bytes = Buffer.concat(selected.map(part => part.bytes)), hash = upload.sha256;
      if (faults.holdComplete) { notifyComplete?.(); await completeReleased; }
      const versionId = 'synthetic-version-' + randomUUID();
      const key = input.key + '#' + versionId;
      versions.set(key, { bytes, key: input.key, versionId, sha256: hash }); uploads.delete(input.uploadId);
      if (faults.complete) { faults.complete = false; throw Error('synthetic lost complete response'); }
      return { versionId, etag: 'completed-' + sha(bytes) };
    },
    async head(input) {
      const item = versions.get(input.key + '#' + input.versionId); if (!item) throw Error('missing version');
      return { versionId: item.versionId, sha256: item.sha256, contentLength: item.bytes.length, encryption: 'AES256' };
    },
    async get(input) {
      const item = versions.get(input.key + '#' + input.versionId); if (!item) throw Error('missing version');
      return { versionId: item.versionId, sha256: item.sha256, contentLength: item.bytes.length, encryption: 'AES256', body: Readable.from([item.bytes]) };
    },
    async inventory() { return { objects: [...versions.values()].filter(item => item.key.startsWith(keyPrefix)).map(item => ({ key: item.key, version: item.versionId, size: item.bytes.length })), more: false }; },
    async abort(input) { counts.abort++; uploads.delete(input.uploadId); },
    pauseTwoParts() {
      faults.holdParts = true; partStarted = 0;
      partReleased = new Promise(resolve => { releaseParts = resolve; });
      const started = new Promise(resolve => { notifyPart = resolve; });
      return { started, release() { faults.holdParts = false; releaseParts(); } };
    },
    pauseCompletion() {
      faults.holdComplete = true;
      completeReleased = new Promise(resolve => { releaseComplete = resolve; });
      const started = new Promise(resolve => { notifyComplete = resolve; });
      return { started, release() { faults.holdComplete = false; releaseComplete(); } };
    },
  };
  return store;
}

async function ownerFixture(user) {
  const env = await createAssetEnvironment(user.id); environments.push(env);
  const { realm, scope, assetClients: clients } = env, store = objectStore(user.id), gateways = [];
  let loseDispatchReply = false, loseObserveReply = false, loseRegisterReply = false, loseBindReply = false;
  const authorization = { accountRevision: 1, generation, credentialRevision: 1 };
  const access = { ...authorization, sessionId: user.sessionId, permissionRevision: 1 };
  await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation, credentialRevision: 1 });
  await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: Date.now() + 600000 });
  const upload = { rootTrust: env.configs.anchor.rootTrust, businessPrincipalId: 'coordinatorRecovered',
    async forUpload() { return store; }, async forReconcile() { return store; }, async forCleanup() { return store; } };
  const business = { async call(action, body, commandId) {
    const response = await clients.business.call(action, body, commandId);
    if (action === 'asset.upload.dispatch' && response.send && loseDispatchReply) {
      loseDispatchReply = false;
      const error = Error('synthetic lost Root dispatch response'); error.code = 'WITNESS_UNAVAILABLE'; throw error;
    }
    if (action === 'asset.upload.observe' && loseObserveReply) {
      loseObserveReply = false;
      const error = Error('synthetic lost Root observe response'); error.code = 'WITNESS_UNAVAILABLE'; throw error;
    }
    return response;
  } };
  const coordinator = { async call(action, body, commandId) {
    const response = await clients.coordinator.call(action, body, commandId);
    if ((action === 'asset.register' && loseRegisterReply) || (action === 'asset.bind' && loseBindReply)) {
      if (action === 'asset.register') loseRegisterReply = false; else loseBindReply = false;
      const error = Error('synthetic lost Root response'); error.code = 'WITNESS_UNAVAILABLE'; throw error;
    }
    return response;
  } };
  owners.set(user.id, { realm, coordinator, business, store, region: 'ap-chengdu', upload,
    async openGateway(requestAccess, publication) {
      const entry = gateways.shift();
      if (!entry || JSON.stringify(entry.access) !== JSON.stringify(requestAccess)) throw Error('independent admission missing');
      entry.setPublication(publication); return entry.gateway;
    } });
  async function decision(bytes) {
    const decisionId = randomUUID(), semanticSlot = randomUUID();
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: sha(Buffer.from(semanticSlot)),
      contentHash: sha(bytes), size: bytes.length, purpose: 'new-private-asset', authorization,
      storage: { bucket: store.bucket, region: 'ap-chengdu', keyPrefix: store.keyPrefix }, publishNotAfterMs: Date.now() + 600000 });
    return decisionId;
  }
  async function gateway() {
    let publication;
    const spool = join(root, 'spool-' + randomUUID()); await mkdir(spool, { recursive: true });
    const gateway = createPublicationGateway({ realm, owner: user.id, principalId: 'target', witness: clients.gateway,
      store, region: 'ap-chengdu', spoolDirectory: spool, rootTrust: env.configs.anchor.rootTrust,
      access, publication: id => publication(id) });
    await clients.decision.call('asset.gateway.admit', { ...gateway.identity(), serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 600000 });
    gateways.push({ gateway, access, setPublication: fn => { publication = fn; } });
  }
  return { env, scope, clients, store, access, decision, gateway,
    loseNextDispatch() { loseDispatchReply = true; }, loseNextObserve() { loseObserveReply = true; },
    loseNextRegister() { loseRegisterReply = true; }, loseNextBind() { loseBindReply = true; } };
}

try {
  await mkdir(root, { recursive: true }); await mkdir(join(task, 'evidence'), { recursive: true });
  database = await startDatabase({ directory: join(root, 'pg') });
  const port = await freePort(); origin = 'http://127.0.0.1:' + port; generation = randomUUID();
  const generationFile = join(root, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '',
    DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile,
    DULI_PUBLICATION_TEST_TASK: 'work/tasks/duli-server-s44-r2-20261110' });
  runtime = await createApplication({ assetPilot: ({ db, generation: current }) =>
    new AssetPublicationPilot(db, { generation: current, forOwner: owner => owners.get(owner) }) });
  await runtime.app.listen(port, '127.0.0.1');
  const a = await register('合成上传账号甲'), b = await register('合成上传账号乙');
  const A = await ownerFixture(a), B = await ownerFixture(b);
  const bytes = Buffer.from('DULI synthetic multipart bytes '.repeat(7000)), decisionId = await A.decision(bytes);
  let intentId;
  await check('one Root allocation, lost acknowledgement and readonly recovery', async () => {
    A.store.faults.allocate = true;
    const first = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId } }), 200);
    assert.equal(first.status, 'UNKNOWN'); intentId = first.intent.intentId; hidesStorage(first);
    const reconciled = expect(await request(`/asset-pilot/imports/${intentId}/reconcile`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(reconciled.status, 'READY'); assert.equal(reconciled.upload.allocated, true); hidesStorage(reconciled);
    const retry = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId } }), 200);
    assert.equal(retry.intent.intentId, intentId); assert.equal(A.store.counts.allocate, 1);
  });
  await check('invalid part hash, size, forged domain and cross-account inputs fail before storage writes', async () => {
    expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user: a, method: 'PUT', body: bytes, partHash: 'a'.repeat(64) }), 400, 'ASSET_UPLOAD_PART_INVALID');
    const short = bytes.subarray(0, bytes.length - 1);
    expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user: a, method: 'PUT', body: short, partHash: sha(short) }), 400, 'ASSET_UPLOAD_PART_INVALID');
    expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId, bucket: 'foreign', key: 'foreign' } }), 400, 'ASSET_INPUT_INVALID');
    expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user: a, account: b.id, method: 'PUT', body: bytes, partHash: sha(bytes) }), 409, 'ACCOUNT_CHANGED');
    expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user: b, method: 'PUT', body: bytes, partHash: sha(bytes) }), 409, 'ASSET_INTENT_NOT_FOUND');
    assert.equal(A.store.counts.part, 0); assert.equal(B.store.counts.part, 0);
  });
  await check('unauthenticated upload is rejected before its declared body is sent', async () => {
    const code = await new Promise((resolveStatus, reject) => {
      const request = httpRequest(origin + `/api/v1/asset-pilot/imports/${intentId}/parts/1`, { method: 'PUT', headers: {
        Origin: origin, 'X-Duli-Generation': generation, 'Content-Type': 'application/octet-stream',
        'Content-Length': String(PART), 'X-Content-Sha256': 'a'.repeat(64),
      } }, response => {
        response.resume(); response.once('end', () => { request.destroy(); resolveStatus(response.statusCode); });
      });
      request.setTimeout(4000, () => { request.destroy(); reject(Error('authentication waited for body')); });
      request.once('error', reject); request.flushHeaders();
    });
    assert.equal(code, 401); assert.equal(A.store.counts.part, 0);
  });
  await check('a binary body above 8 MiB is rejected before any storage request', async () => {
    const tooLarge = Buffer.alloc(PART + 1, 51);
    const result = await request(`/asset-pilot/imports/${intentId}/parts/1`, { user: a, method: 'PUT', body: tooLarge, partHash: sha(tooLarge) });
    assert.equal(result.status, 413); assert.equal(A.store.counts.part, 0);
  });
  await check('lost part acknowledgement plus old PG journal never sends the part twice', async () => {
    A.store.faults.parts.add(1);
    const first = expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user: a, method: 'PUT', body: bytes, partHash: sha(bytes) }), 200);
    assert.equal(first.status, 'UNKNOWN'); hidesStorage(first);
    await database.admin.query('DELETE FROM hub.publication_upload_journal WHERE intent_id=$1', [intentId]);
    const repeat = expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user: a, method: 'PUT', body: bytes, partHash: sha(bytes) }), 200);
    assert.equal(repeat.status, 'READY'); assert.equal(A.store.counts.part, 1);
    assert.ok((await database.admin.query('SELECT count(*)::int n FROM hub.publication_upload_journal WHERE intent_id=$1', [intentId])).rows[0].n >= 2);
    await database.admin.query('DELETE FROM hub.publication_upload_journal WHERE intent_id=$1', [intentId]);
    const observedRetry = expect(await request(`/asset-pilot/imports/${intentId}/parts/1`, { user: a, method: 'PUT', body: bytes, partHash: sha(bytes) }), 200);
    assert.equal(observedRetry.status, 'READY'); assert.equal(A.store.counts.part, 1);
    assert.ok((await database.admin.query('SELECT count(*)::int n FROM hub.publication_upload_journal WHERE intent_id=$1', [intentId])).rows[0].n >= 2);
  });
  await check('lost completion reply is reconciled to one exact version before publication', async () => {
    A.store.faults.complete = true;
    const first = expect(await request(`/asset-pilot/imports/${intentId}/finish`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(first.status, 'UNKNOWN');
    const original = [...A.store.versions.values()][0], duplicateVersion = 'synthetic-version-' + randomUUID();
    const duplicateKey = original.key + '#' + duplicateVersion;
    A.store.versions.set(duplicateKey, { ...original, versionId: duplicateVersion });
    const ambiguous = expect(await request(`/asset-pilot/imports/${intentId}/reconcile`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(ambiguous.status, 'UNKNOWN'); assert.equal(ambiguous.upload.completed, false);
    A.store.versions.delete(duplicateKey);
    const recovered = expect(await request(`/asset-pilot/imports/${intentId}/reconcile`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(recovered.status, 'READY'); assert.equal(recovered.upload.completed, true); hidesStorage(recovered);
    const finished = expect(await request(`/asset-pilot/imports/${intentId}/finish`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(finished.status, 'VISIBLE'); assert.equal(A.store.counts.complete, 1); hidesStorage(finished);
    await A.gateway();
    const content = await request(`/asset-pilot/assets/${intentId}/content`, { user: a });
    assert.equal(content.status, 200); assert.ok(content.data.equals(bytes));
  });
  await check('lost Root dispatch and observe replies preserve UNKNOWN without a duplicate send', async () => {
    const synthetic = Buffer.from('synthetic root acknowledgement loss'), id = await A.decision(synthetic);
    const before = A.store.counts.allocate; A.loseNextDispatch();
    const unknown = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: id } }), 200);
    assert.equal(unknown.status, 'UNKNOWN'); assert.equal(A.store.counts.allocate, before);
    const again = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: id } }), 200);
    assert.equal(again.status, 'UNKNOWN'); assert.equal(A.store.counts.allocate, before);
    const cancelled = expect(await request(`/asset-pilot/imports/${unknown.intent.intentId}`, { user: a, method: 'DELETE' }), 200);
    assert.equal(cancelled.status, 'CANCELLED'); assert.equal(cancelled.cleanup, 'UNKNOWN');
    const second = await A.decision(synthetic);
    const opened = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: second } }), 200);
    const target = opened.intent.intentId, beforePart = A.store.counts.part; A.loseNextObserve();
    const pending = expect(await request(`/asset-pilot/imports/${target}/parts/1`, { user: a, method: 'PUT', body: synthetic, partHash: sha(synthetic) }), 200);
    assert.equal(pending.status, 'UNKNOWN');
    const recovered = expect(await request(`/asset-pilot/imports/${target}/parts/1`, { user: a, method: 'PUT', body: synthetic, partHash: sha(synthetic) }), 200);
    assert.equal(recovered.status, 'READY'); assert.equal(A.store.counts.part, beforePart + 1);
    assert.equal(expect(await request(`/asset-pilot/imports/${target}`, { user: a, method: 'DELETE' }), 200).status, 'CANCELLED');
  });
  await check('lost register and bind replies recover with the original decision and intent', async () => {
    const payload = Buffer.from('synthetic registration and binding loss'), decisionId = await A.decision(payload);
    A.loseNextRegister();
    const first = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId } }), 200);
    assert.equal(first.status, 'UNKNOWN'); assert.equal(first.decisionId, decisionId);
    const opened = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId } }), 200);
    const target = opened.intent.intentId;
    const root = await A.clients.decision.call('inspect', {});
    assert.equal(root.assets.decisions[decisionId].intentId, target);
    assert.equal(expect(await request(`/asset-pilot/imports/${target}/parts/1`, { user: a, method: 'PUT', body: payload, partHash: sha(payload) }), 200).status, 'READY');
    const previousCompletions = A.store.counts.complete; A.loseNextBind();
    const unknown = expect(await request(`/asset-pilot/imports/${target}/finish`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(unknown.status, 'UNKNOWN'); assert.equal(unknown.intentId, target);
    const finished = expect(await request(`/asset-pilot/imports/${target}/finish`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(finished.status, 'VISIBLE'); assert.equal(finished.intent.intentId, target);
    assert.equal(A.store.counts.complete, previousCompletions + 1);
  });
  await check('cancellation wins over a late complete response and leaves no visible candidate', async () => {
    const content = Buffer.from('late complete synthetic data'), id = await A.decision(content);
    const started = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: id } }), 200);
    const target = started.intent.intentId;
    expect(await request(`/asset-pilot/imports/${target}/parts/1`, { user: a, method: 'PUT', body: content, partHash: sha(content) }), 200);
    const gate = A.store.pauseCompletion(); releasePending = gate.release;
    const pending = request(`/asset-pilot/imports/${target}/finish`, { user: a, method: 'POST', body: {} });
    await Promise.race([gate.started, new Promise((_, reject) => setTimeout(() => reject(Error('completion not started')), 30000))]);
    const cancelled = expect(await request(`/asset-pilot/imports/${target}`, { user: a, method: 'DELETE' }), 200);
    assert.equal(cancelled.status, 'CANCELLED'); assert.equal(cancelled.cleanup, 'REQUESTED');
    gate.release(); releasePending = undefined;
    const late = await pending; assert.ok(late.status >= 400);
    const fact = await A.clients.business.call('asset.lookup', { ...A.scope, intentId: target, access: A.access });
    assert.equal(fact.state, 'CANCELLED'); assert.equal(fact.reference, null);
    assert.ok(fact.upload.slots.complete.observed.reference.versionId);
  });
  await check('two concurrent 8 MiB bodies hold capacity and a third request is rejected', async () => {
    const large = Buffer.alloc(PART * 2 + 1, 71), id = await A.decision(large);
    const opened = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: id } }), 200);
    const target = opened.intent.intentId, first = large.subarray(0, PART), second = large.subarray(PART, PART * 2), tail = large.subarray(PART * 2);
    const gate = A.store.pauseTwoParts(); releasePending = gate.release;
    const p1 = request(`/asset-pilot/imports/${target}/parts/1`, { user: a, method: 'PUT', body: first, partHash: sha(first) });
    const p2 = request(`/asset-pilot/imports/${target}/parts/2`, { user: a, method: 'PUT', body: second, partHash: sha(second) });
    await Promise.race([gate.started, new Promise((_, reject) => setTimeout(() => reject(Error('two parts not started')), 30000))]);
    expect(await request(`/asset-pilot/imports/${target}/parts/3`, { user: a, method: 'PUT', body: tail, partHash: sha(tail) }), 503, 'UPLOAD_CAPACITY_BUSY');
    gate.release(); releasePending = undefined;
    assert.equal(expect(await p1, 200).status, 'READY'); assert.equal(expect(await p2, 200).status, 'READY');
    assert.equal(expect(await request(`/asset-pilot/imports/${target}/parts/3`, { user: a, method: 'PUT', body: tail, partHash: sha(tail) }), 200).status, 'READY');
    assert.equal(expect(await request(`/asset-pilot/imports/${target}`, { user: a, method: 'DELETE' }), 200).status, 'CANCELLED');
  });
  await check('disconnected parsed bodies retain capacity while fresh authentication is blocked', async () => {
    const payload = Buffer.alloc(PART * 2 + 1, 73), decision = await A.decision(payload);
    const opened = expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: decision } }), 200);
    const target = opened.intent.intentId, previous = A.store.counts.part, pool = runtime.db.identity;
    const originalQuery = pool.query, boundQuery = originalQuery.bind(pool);
    const server = runtime.app.getHttpServer();
    let release, firstStarted, secondStarted, firstClosed, secondClosed, authFinished, selects = 0, released = false, completedAuth = 0;
    const unblock = new Promise(resolve => { release = resolve; });
    const firstWait = new Promise(resolve => { firstStarted = resolve; });
    const secondWait = new Promise(resolve => { secondStarted = resolve; });
    const firstClose = new Promise(resolve => { firstClosed = resolve; });
    const secondClose = new Promise(resolve => { secondClosed = resolve; });
    const bothAuthFinished = new Promise(resolve => { authFinished = resolve; });
    const markOne = randomUUID(), markTwo = randomUUID();
    const onRequest = (req, res) => {
      if (req.headers['x-capacity-test'] === markOne) res.once('close', firstClosed);
      if (req.headers['x-capacity-test'] === markTwo) res.once('close', secondClosed);
    };
    server.on('request', onRequest);
    pool.query = async (...args) => {
      const result = await boundQuery(...args);
      if (typeof args[0] === 'string' && args[0].includes('SELECT s.id AS session_id')) {
        selects++;
        if (selects === 2 || selects === 4) {
          if (selects === 2) firstStarted(); else secondStarted();
          await unblock;
        }
      }
      if (released && typeof args[0] === 'string' && args[0].includes('UPDATE identity.sessions SET last_seen_at')) {
        completedAuth++;
        if (completedAuth === 2) authFinished();
      }
      return result;
    };
    const start = (number, data, marker) => {
      const outgoing = httpRequest(origin + `/api/v1/asset-pilot/imports/${target}/parts/${number}`, { method: 'PUT', headers: {
        Origin: origin, Cookie: a.cookie, 'X-CSRF-Token': a.csrf, 'X-Account-Id': a.id,
        'X-Duli-Generation': generation, 'X-Content-Sha256': sha(data), 'X-Capacity-Test': marker,
        'Content-Type': 'application/octet-stream', 'Content-Length': String(data.length),
      } });
      outgoing.on('error', () => {}); outgoing.end(data);
      return outgoing;
    };
    const timeout = label => new Promise((_, reject) => setTimeout(() => reject(Error(label)), 30000));
    try {
      const first = start(1, payload.subarray(0, PART), markOne);
      await Promise.race([firstWait, timeout('first fresh authentication did not block')]);
      first.destroy(); await Promise.race([firstClose, timeout('first connection did not close')]);
      const second = start(2, payload.subarray(PART, PART * 2), markTwo);
      await Promise.race([secondWait, timeout('second fresh authentication did not block')]);
      second.destroy(); await Promise.race([secondClose, timeout('second connection did not close')]);
      const tail = payload.subarray(PART * 2);
      expect(await request(`/asset-pilot/imports/${target}/parts/3`, { user: a, method: 'PUT', body: tail, partHash: sha(tail) }), 503, 'UPLOAD_CAPACITY_BUSY');
      assert.equal(A.store.counts.part, previous);
      released = true; release();
      await Promise.race([bothAuthFinished, timeout('blocked authentication did not settle')]);
      await new Promise(resolve => setImmediate(resolve));
      pool.query = originalQuery;
      let result;
      for (let attempt = 0; attempt < 60; attempt++) {
        result = await request(`/asset-pilot/imports/${target}/parts/3`, { user: a, method: 'PUT', body: tail, partHash: sha(tail) });
        if (result.status !== 503) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(expect(result, 200).status, 'READY');
      assert.equal(A.store.counts.part, previous + 1);
      assert.equal(expect(await request(`/asset-pilot/imports/${target}`, { user: a, method: 'DELETE' }), 200).status, 'CANCELLED');
    } finally {
      release(); pool.query = originalQuery; server.off('request', onRequest);
    }
  });
} finally {
  releasePending?.(); await runtime?.close();
  for (const environment of environments) await environment.dispose();
  await database?.stop();
  await writeFile(join(task, 'evidence/upload-http-results.json'), JSON.stringify({ status: results.some(item => item.status === 'FAIL') ? 'FAIL' : 'PASS', results }, null, 2));
}
