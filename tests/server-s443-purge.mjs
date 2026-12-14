import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { createAssetEnvironment } from './fixtures/asset-publication-environment.mjs';
import { createPublicationGateway } from '../services/asset-publication/gateway.mjs';
import { digest } from '../packages/recovery-witness/protocol.mjs';

const task = resolve(process.env.DULI_SERVER_TEST_TASK ?? 'work/tasks/duli-server-s44-r3-20261110');
const root = join(task, 'tmp', `upload-http-${randomUUID()}`);
const build = resolve(process.env.DULI_S443_API_BUILD ?? join(task, 'tmp/api-build'));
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
  return { id: value.user.id, csrf: value.csrfToken, cookie: response.cookie, sessionId, credentials };
}

function objectStore(owner) {
  const uploads = new Map(), versions = new Map(), counts = { allocate: 0, part: 0, complete: 0, abort: 0, deletion: 0, head: 0, get: 0 };
  const faults = { allocate: false, parts: new Set(), complete: false, holdParts: false, holdComplete: false,
    deleteReply: false, holdDelete: false, missingKind: 'VERSION', headDenied: false };
  let partStarted = 0, notifyPart, partReleased, releaseParts, notifyComplete, completeReleased, releaseComplete, notifyDelete, deleteReleased, releaseDelete;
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
      counts.head++;
      if (faults.headDenied) { const error = Error('synthetic forbidden'); error.code = 'ACCESS_DENIED'; error.status = 403; throw error; }
      const item = versions.get(input.key + '#' + input.versionId);
      if (!item) { const error = Error('synthetic missing version'); error.code = 'NOT_FOUND'; error.status = 404; error.missingKind = 'UNCLASSIFIED'; throw error; }
      return { versionId: item.versionId, sha256: item.sha256, contentLength: item.bytes.length, encryption: 'AES256' };
    },
    async get(input) {
      counts.get++;
      const item = versions.get(input.key + '#' + input.versionId);
      if (!item) { const error = Error('synthetic missing version'); error.code = 'NOT_FOUND'; error.status = 404; error.missingKind = faults.missingKind; throw error; }
      return { versionId: item.versionId, sha256: item.sha256, contentLength: item.bytes.length, encryption: 'AES256', body: Readable.from([item.bytes]) };
    },
    async deleteVersion(input) {
      counts.deletion++;
      const key = input.key + '#' + input.versionId;
      if (!versions.has(key)) throw Error('synthetic version missing');
      if (faults.holdDelete) { notifyDelete?.(); await deleteReleased; }
      versions.delete(key);
      if (faults.deleteReply) { faults.deleteReply = false; throw Error('synthetic lost delete response'); }
      return { versionId: input.versionId };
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
    pauseDeletion() {
      faults.holdDelete = true;
      deleteReleased = new Promise(resolve => { releaseDelete = resolve; });
      const started = new Promise(resolve => { notifyDelete = resolve; });
      return { started, release() { faults.holdDelete = false; releaseDelete(); } };
    },
  };
  return store;
}

async function ownerFixture(user) {
  const env = await createAssetEnvironment(user.id); environments.push(env);
  const { realm, scope, assetClients: clients } = env, store = objectStore(user.id), gateways = [];
  let loseDispatchReply = false, loseObserveReply = false, loseRegisterReply = false, loseBindReply = false;
  let losePurgeDispatchReply = false, losePurgeObserveReply = false;
  const authorization = { accountRevision: 1, generation, credentialRevision: 1 };
  const access = { ...authorization, sessionId: user.sessionId, permissionRevision: 1 };
  await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation, credentialRevision: 1 });
  await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: Date.now() + 600000 });
  const upload = { rootTrust: env.configs.anchor.rootTrust, businessPrincipalId: 'coordinatorRecovered',
    async forUpload() { return store; }, async forReconcile() { return store; }, async forCleanup() { return store; } };
  const purge = { rootTrust: env.configs.anchor.rootTrust, businessPrincipalId: 'coordinatorRecovered',
    async forPurge() { return store; }, async forReconcile() { return store; } };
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
    if (action === 'asset.purge.dispatch' && response.send && losePurgeDispatchReply) {
      losePurgeDispatchReply = false;
      const error = Error('synthetic lost purge dispatch response'); error.code = 'WITNESS_UNAVAILABLE'; throw error;
    }
    if (action === 'asset.purge.observe' && losePurgeObserveReply) {
      losePurgeObserveReply = false;
      const error = Error('synthetic lost purge observe response'); error.code = 'WITNESS_UNAVAILABLE'; throw error;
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
  owners.set(user.id, { realm, coordinator, business, store, region: 'ap-chengdu', upload, purge,
    async openGateway(requestAccess, publication) {
      const entry = gateways.shift();
      if (!entry || JSON.stringify(entry.access) !== JSON.stringify(requestAccess)) throw Error('independent admission missing');
      entry.setPublication(publication); return entry.gateway;
    } });
  async function decision(bytes, predecessor) {
    const decisionId = randomUUID(), semanticSlot = randomUUID();
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: sha(Buffer.from(semanticSlot)),
      contentHash: sha(bytes), size: bytes.length, purpose: 'new-private-asset', authorization, ...(predecessor ? { predecessor } : {}),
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
  return { env, scope, clients, store, access, authorization, decision, gateway,
    loseNextDispatch() { loseDispatchReply = true; }, loseNextObserve() { loseObserveReply = true; },
    loseNextRegister() { loseRegisterReply = true; }, loseNextBind() { loseBindReply = true; },
    loseNextPurgeDispatch() { losePurgeDispatchReply = true; }, loseNextPurgeObserve() { losePurgeObserveReply = true; } };
}

try {
  await mkdir(root, { recursive: true }); await mkdir(join(task, 'evidence'), { recursive: true });
  database = await startDatabase({ directory: join(root, 'pg') });
  const port = await freePort(); origin = 'http://127.0.0.1:' + port; generation = randomUUID();
  const generationFile = join(root, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '',
    DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile,
    DULI_PUBLICATION_TEST_TASK: 'work/tasks/duli-server-s44-r3-20261110' });
  runtime = await createApplication({ assetPilot: ({ db, generation: current }) =>
    new AssetPublicationPilot(db, { generation: current, forOwner: owner => owners.get(owner) }) });
  await runtime.app.listen(port, '127.0.0.1');
  const a = await register('合成删除账号甲'), b = await register('合成删除账号乙');
  const A = await ownerFixture(a), B = await ownerFixture(b);

  async function publish(user, owner, bytes) {
    const decisionId = await owner.decision(bytes);
    const opened = expect(await request('/asset-pilot/imports', { user, method: 'POST', body: { decisionId } }), 200);
    const id = opened.intent.intentId;
    assert.equal(expect(await request(`/asset-pilot/imports/${id}/parts/1`, { user, method: 'PUT', body: bytes, partHash: sha(bytes) }), 200).status, 'READY');
    assert.equal(expect(await request(`/asset-pilot/imports/${id}/finish`, { user, method: 'POST', body: {} }), 200).status, 'VISIBLE');
    const record = await owner.clients.business.call('asset.lookup', { ...owner.scope, intentId: id, access: owner.access });
    return { id, reference: record.reference };
  }
  async function deleted(user, id, expectedRevision = 1) {
    const response = expect(await request(`/asset-pilot/assets/${id}/delete`, { user, method: 'POST', body: { expectedRevision } }), 200);
    return response.lifecycle.revision;
  }
  async function approve(owner, record, lifecycleRevision, overrides = {}) {
    const approvalId = randomUUID();
    const result = await owner.clients.decision.call('asset.purge.approve', { ...owner.scope, intentId: record.id, approvalId,
      expectedLifecycleRevision: lifecycleRevision, referenceDigest: digest(record.reference), authorization: owner.authorization,
      notAfterMs: Date.now() + 600000, ...overrides });
    return { approvalId, approvalRevision: result.purge.approvalRevision };
  }
  const bytes = Buffer.from('S443 synthetic immutable private version '.repeat(500));
  const old = await publish(a, A, bytes);

  await check('independent approval, owner and exact version are required before physical delete', async () => {
    const before = A.store.counts.deletion, missing = { approvalId: randomUUID(), approvalRevision: 1 };
    expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a, method: 'POST', body: missing }), 409, 'ASSET_PURGE_APPROVAL_REQUIRED');
    await assert.rejects(() => approve(A, old, 1), error => error.code === 'ASSET_PURGE_APPROVAL_CONFLICT');
    const deletedRevision = await deleted(a, old.id);
    await assert.rejects(() => approve(A, old, deletedRevision, { referenceDigest: 'a'.repeat(64) }), error => error.code === 'ASSET_PURGE_APPROVAL_CONFLICT');
    await assert.rejects(() => approve(A, old, deletedRevision, { notAfterMs: Date.now() - 1000 }), error => error.code === 'ASSET_PURGE_APPROVAL_EXPIRED');
    const expiring = await approve(A, old, deletedRevision, { notAfterMs: Date.now() + 1000 });
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a }), 200).status, 'STALE');
    expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a, method: 'POST', body: expiring }), 409, 'ASSET_PURGE_APPROVAL_EXPIRED');
    const approved = await approve(A, old, deletedRevision);
    expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a, method: 'POST', body: { ...approved, key: 'foreign', versionId: 'foreign' } }), 400, 'ASSET_INPUT_INVALID');
    expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: b, method: 'POST', body: approved }), 409, 'ASSET_INTENT_NOT_FOUND');
    const provider = owners.get(a.id).purge.forPurge;
    owners.get(a.id).purge.forPurge = async () => ({ ...A.store, bucket: 'foreign-1234567890' });
    expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a, method: 'POST', body: approved }), 503, 'ASSET_PURGE_STATE_INVALID');
    owners.get(a.id).purge.forPurge = provider;
    assert.equal(A.store.counts.deletion, before);
    old.approved = approved;
    const other = await publish(b, B, Buffer.from('separate owner approval scope'));
    const otherApproval = await approve(B, other, await deleted(b, other.id));
    await B.clients.decision.call('asset.account.admit', { ...B.scope, expectedRevision: 1, revision: 2,
      generation, credentialRevision: 1 });
    const loggedIn = await request('/auth/login', { method: 'POST', body: b.credentials });
    const loginData = expect(loggedIn, 200);
    const newSession = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1', [b.id])).rows[0].id;
    b.cookie = loggedIn.cookie; b.csrf = loginData.csrfToken; b.sessionId = newSession;
    B.authorization.accountRevision = 2;
    B.access.accountRevision = 2; B.access.sessionId = newSession;
    await B.clients.decision.call('asset.session.admit', { ...B.scope, access: B.access, notAfterMs: Date.now() + 600000 });
    assert.equal(expect(await request(`/asset-pilot/assets/${other.id}/purge`, { user: b }), 200).status, 'STALE');
    expect(await request(`/asset-pilot/assets/${other.id}/purge`, { user: b, method: 'POST', body: otherApproval }), 409, 'ASSET_PURGE_AUTHORITY_CHANGED');
    assert.equal(B.store.counts.deletion, 0);
  });
  await check('soft restore invalidates the earlier approval before any delete', async () => {
    const restored = expect(await request(`/asset-pilot/assets/${old.id}/restore`, { user: a, method: 'POST', body: { expectedRevision: 2 } }), 200);
    assert.equal(restored.lifecycle.deleted, false); assert.equal(restored.lifecycle.revision, 3);
    assert.equal(expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a }), 200).status, 'STALE');
    expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a, method: 'POST', body: old.approved }), 409, 'ASSET_PURGE_APPROVAL_CONFLICT');
    assert.equal(A.store.counts.deletion, 0);
    old.approved = await approve(A, old, await deleted(a, old.id, 3));
  });
  await check('lost delete acknowledgement is reconciled only by explicit same-version HEAD and GET', async () => {
    A.store.faults.deleteReply = true;
    const first = expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a, method: 'POST', body: old.approved }), 200);
    assert.equal(first.status, 'UNKNOWN'); hidesStorage(first); assert.equal(A.store.counts.deletion, 1);
    A.store.faults.headDenied = true;
    assert.equal(expect(await request(`/asset-pilot/assets/${old.id}/purge/reconcile`, { user: a, method: 'POST', body: {} }), 200).status, 'UNKNOWN');
    A.store.faults.headDenied = false;
    for (const kind of ['BUCKET', 'UNCLASSIFIED']) {
      A.store.faults.missingKind = kind;
      assert.equal(expect(await request(`/asset-pilot/assets/${old.id}/purge/reconcile`, { user: a, method: 'POST', body: {} }), 200).status, 'UNKNOWN');
    }
    A.store.faults.missingKind = 'VERSION';
    const confirmed = expect(await request(`/asset-pilot/assets/${old.id}/purge/reconcile`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(confirmed.status, 'ABSENT'); hidesStorage(confirmed);
    await database.admin.query('DELETE FROM hub.publication_purge_journal WHERE intent_id=$1', [old.id]);
    const restoredJournal = expect(await request(`/asset-pilot/assets/${old.id}/purge/reconcile`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(restoredJournal.status, 'ABSENT');
    assert.equal((await database.admin.query('SELECT count(*)::int n FROM hub.publication_purge_journal WHERE intent_id=$1', [old.id])).rows[0].n, 1);
    assert.equal(expect(await request(`/asset-pilot/assets/${old.id}/purge`, { user: a, method: 'POST', body: old.approved }), 200).status, 'ABSENT');
    assert.equal(A.store.counts.deletion, 1);
    expect(await request(`/asset-pilot/assets/${old.id}/content`, { user: a }), 404, 'ASSET_DELETED');
  });
  await check('only one recovery decision is active, and cancellation permits a new explicit decision', async () => {
    const predecessor = { intentId: old.id, referenceDigest: digest(old.reference), purgeApprovalId: old.approved.approvalId };
    const altered = Buffer.from(bytes); altered[0] ^= 1;
    await assert.rejects(() => A.decision(altered, predecessor), error => error.code === 'ASSET_PREDECESSOR_CONFLICT');
    await assert.rejects(() => A.decision(bytes.subarray(1), predecessor), error => error.code === 'ASSET_PREDECESSOR_CONFLICT');
    await assert.rejects(() => B.decision(bytes, predecessor), error => error.code === 'ASSET_PREDECESSOR_CONFLICT');
    const choices = await Promise.allSettled([A.decision(bytes, predecessor), A.decision(bytes, predecessor)]);
    const accepted = choices.filter(value => value.status === 'fulfilled'), rejected = choices.filter(value => value.status === 'rejected');
    assert.equal(accepted.length, 1); assert.equal(rejected.length, 1); assert.equal(rejected[0].reason.code, 'ASSET_RECOVERY_RESERVED');
    const winner = accepted[0].value;
    const opened = expect(await request(`/asset-pilot/assets/${old.id}/recover`, { user: a, method: 'POST', body: { decisionId: winner } }), 200);
    const child = opened.intent.intentId;
    assert.notEqual(child, old.id); assert.deepEqual(opened.intent.predecessor, { intentId: old.id }); hidesStorage(opened);
    assert.equal(expect(await request(`/asset-pilot/imports/${child}`, { user: a, method: 'DELETE' }), 200).status, 'CANCELLED');
    const retryDecision = await A.decision(bytes, predecessor);
    const retry = expect(await request(`/asset-pilot/assets/${old.id}/recover`, { user: a, method: 'POST', body: { decisionId: retryDecision } }), 200);
    const next = retry.intent.intentId;
    assert.notEqual(next, child);
    assert.equal(expect(await request(`/asset-pilot/imports/${next}/parts/1`, { user: a, method: 'PUT', body: bytes, partHash: sha(bytes) }), 200).status, 'READY');
    assert.equal(expect(await request(`/asset-pilot/imports/${next}/finish`, { user: a, method: 'POST', body: {} }), 200).status, 'VISIBLE');
    const recovered = await A.clients.business.call('asset.lookup', { ...A.scope, intentId: next, access: A.access });
    assert.notEqual(recovered.reference.key, old.reference.key);
    await A.gateway(); const downloaded = await request(`/asset-pilot/assets/${next}/content`, { user: a });
    assert.equal(downloaded.status, 200); assert.ok(downloaded.data.equals(bytes));
    expect(await request(`/asset-pilot/assets/${old.id}/content`, { user: a }), 404, 'ASSET_DELETED');
  });
  await check('new intent remains intact when a dispatched old version delete completes late', async () => {
    const data = Buffer.from('late exact-version delete and fresh recovery '.repeat(300)), previous = await publish(a, A, data);
    const approval = await approve(A, previous, await deleted(a, previous.id));
    const gate = A.store.pauseDeletion(); releasePending = gate.release;
    const pending = request(`/asset-pilot/assets/${previous.id}/purge`, { user: a, method: 'POST', body: approval });
    await Promise.race([gate.started, new Promise((_, reject) => setTimeout(() => reject(Error('delete did not start')), 30000))]);
    assert.equal(expect(await request(`/asset-pilot/assets/${previous.id}/purge/reconcile`, { user: a, method: 'POST', body: {} }), 200).status, 'UNKNOWN');
    expect(await request(`/asset-pilot/assets/${previous.id}/restore`, { user: a, method: 'POST', body: { expectedRevision: 3 } }), 409, 'ASSET_PERMANENTLY_RETIRED');
    const predecessor = { intentId: previous.id, referenceDigest: digest(previous.reference), purgeApprovalId: approval.approvalId };
    const decision = await A.decision(data, predecessor);
    const recovery = expect(await request(`/asset-pilot/assets/${previous.id}/recover`, { user: a, method: 'POST', body: { decisionId: decision } }), 200);
    const newId = recovery.intent.intentId;
    assert.equal(expect(await request(`/asset-pilot/imports/${newId}/parts/1`, { user: a, method: 'PUT', body: data, partHash: sha(data) }), 200).status, 'READY');
    assert.equal(expect(await request(`/asset-pilot/imports/${newId}/finish`, { user: a, method: 'POST', body: {} }), 200).status, 'VISIBLE');
    const current = await A.clients.business.call('asset.lookup', { ...A.scope, intentId: newId, access: A.access });
    assert.notEqual(current.reference.key, previous.reference.key);
    gate.release(); releasePending = undefined;
    const completed = expect(await pending, 200); assert.equal(completed.status, 'ABSENT');
    assert.equal(A.store.versions.has(previous.reference.key + '#' + previous.reference.versionId), false);
    assert.equal(A.store.versions.has(current.reference.key + '#' + current.reference.versionId), true);
    await A.gateway(); const downloaded = await request(`/asset-pilot/assets/${newId}/content`, { user: a });
    assert.equal(downloaded.status, 200); assert.ok(downloaded.data.equals(data));
  });
  await check('lost Root purge dispatch reply stays UNKNOWN and never sends a delete', async () => {
    const data = Buffer.from('synthetic lost Root purge dispatch'), original = await publish(a, A, data);
    const approval = await approve(A, original, await deleted(a, original.id));
    const beforeDelete = A.store.counts.deletion, beforeHead = A.store.counts.head;
    A.loseNextPurgeDispatch();
    const first = expect(await request(`/asset-pilot/assets/${original.id}/purge`, { user: a, method: 'POST', body: approval }), 200);
    assert.equal(first.status, 'UNKNOWN'); assert.equal(A.store.counts.deletion, beforeDelete);
    const root = await A.clients.business.call('asset.purge.lookup', { ...A.scope, intentId: original.id, access: A.access });
    assert.ok(root.purge.dispatch); assert.equal(root.purge.observed, null);
    await database.admin.query('DELETE FROM hub.publication_purge_journal WHERE intent_id=$1', [original.id]);
    const reconciled = expect(await request(`/asset-pilot/assets/${original.id}/purge/reconcile`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(reconciled.status, 'UNKNOWN');
    const repeated = expect(await request(`/asset-pilot/assets/${original.id}/purge`, { user: a, method: 'POST', body: approval }), 200);
    assert.equal(repeated.status, 'UNKNOWN'); assert.equal(A.store.counts.deletion, beforeDelete);
    assert.ok(A.store.counts.head > beforeHead);
    assert.equal(A.store.versions.has(original.reference.key + '#' + original.reference.versionId), true);
  });
  await check('lost Root purge observe reply recovers ABSENT and PG journal without another delete', async () => {
    const data = Buffer.from('synthetic lost Root purge observe'), original = await publish(a, A, data);
    const approval = await approve(A, original, await deleted(a, original.id));
    const beforeDelete = A.store.counts.deletion;
    A.loseNextPurgeObserve();
    const first = expect(await request(`/asset-pilot/assets/${original.id}/purge`, { user: a, method: 'POST', body: approval }), 200);
    assert.equal(first.status, 'UNKNOWN'); assert.equal(A.store.counts.deletion, beforeDelete + 1);
    const root = await A.clients.business.call('asset.purge.lookup', { ...A.scope, intentId: original.id, access: A.access });
    assert.equal(root.purge.observed.outcome, 'ABSENT');
    await database.admin.query('DELETE FROM hub.publication_purge_journal WHERE intent_id=$1', [original.id]);
    const beforeHead = A.store.counts.head;
    const repeated = expect(await request(`/asset-pilot/assets/${original.id}/purge`, { user: a, method: 'POST', body: approval }), 200);
    assert.equal(repeated.status, 'ABSENT'); assert.equal(A.store.counts.deletion, beforeDelete + 1);
    assert.equal(A.store.counts.head, beforeHead);
    assert.equal((await database.admin.query('SELECT count(*)::int n FROM hub.publication_purge_journal WHERE intent_id=$1', [original.id])).rows[0].n, 1);
  });
} finally {
  releasePending?.(); await runtime?.close();
  for (const environment of environments) await environment.dispose();
  await database?.stop();
  await writeFile(join(task, 'evidence/purge-http-results.json'), JSON.stringify({ status: results.some(item => item.status === 'FAIL') ? 'FAIL' : 'PASS', results }, null, 2));
}
