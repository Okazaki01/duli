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

const task = resolve(process.env.DULI_SERVER_TEST_TASK ?? 'work/tasks/duli-server-s44-20261110');
const root = join(task, 'tmp', `http-${randomUUID()}`);
const require = createRequire(import.meta.url);
const build = join(task, 'tmp/api-build');
const { createApplication } = require(join(build, 'services/api/src/main.js'));
const { AssetPublicationPilot } = require(join(build, 'services/api/src/hub/publication-pilot.js'));
const sha = value => createHash('sha256').update(value).digest('hex');
const results = [];
const servicesByOwner = new Map(), environments = [];
let database, runtime, defaultRuntime, recoveredRuntime, origin, generation, loseStage = false;

async function check(name, work) {
  try { await work(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, status: 'FAIL', code: error.code ?? error.message }); console.error('FAIL ' + name); throw error; }
}
async function request(path, { user, body, method = 'GET', accountId = user?.id, token, server = origin } = {}) {
  const headers = { Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf } : {}),
    ...(accountId ? { 'X-Account-Id': accountId } : {}), 'X-Duli-Generation': generation,
    ...(token ? { 'X-Duli-Control-Token': token } : {}) };
  const response = await fetch(server + '/api/v1' + path, { method, headers,
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const data = response.headers.get('content-type')?.includes('application/octet-stream')
    ? Buffer.from(await response.arrayBuffer()) : await response.json().catch(() => null);
  return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
function expect(result, status, code) {
  assert.equal(result.status, status, JSON.stringify({ actual: result.status, code: result.data?.code }));
  if (code) assert.equal(result.data?.code, code);
  return result.data;
}
async function register(label) {
  const credentials = { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  const response = await request('/auth/register', { method: 'POST', body: { ...credentials, displayName: label } });
  const data = expect(response, 201);
  const sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1', [data.user.id])).rows[0].id;
  return { id: data.user.id, cookie: response.cookie, csrf: data.csrfToken, credentials, sessionId };
}
async function login(user, oldCookie) {
  const response = await request('/auth/login', { method: 'POST', user: oldCookie ? user : undefined, body: user.credentials });
  const data = expect(response, 200);
  const sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1', [user.id])).rows[0].id;
  return { ...user, cookie: response.cookie, csrf: data.csrfToken, sessionId };
}
async function ownerFixture(user) {
  const env = await createAssetEnvironment(user.id);
  environments.push(env);
  const { realm, scope, assetClients: clients } = env;
  const contents = new Map(), candidates = new Map(), gateways = [];
  const store = { bucket: 'synthetic-1234567890',
    async head(input) { const item = contents.get(input.key + '#' + input.versionId); if (!item) throw Error('missing synthetic version'); return { ...item.metadata }; },
    async get(input) { const item = contents.get(input.key + '#' + input.versionId); if (!item) throw Error('missing synthetic version'); return { ...item.metadata, body: Readable.from([item.bytes]) }; },
  };
  let fenceCalls = 0, fenceBeforePassword, loseFenceReply = false, revokeBeforeFence = false;
  const fenceHistory = [];
  const business = { async call(action, body, commandId) {
    if (action === 'asset.account.fence' && revokeBeforeFence) {
      revokeBeforeFence = false;
      await clients.business.call('asset.session.revoke', { ...scope, sessionId: body.sessionId });
    }
    const result = await clients.business.call(action, body, commandId);
    if (action === 'asset.account.fence') {
      fenceCalls++;
      fenceBeforePassword = Number((await database.admin.query('SELECT credential_revision FROM governance.account_security WHERE owner_id=$1', [user.id])).rows[0].credential_revision);
      fenceHistory.push(fenceBeforePassword);
      if (loseFenceReply) { loseFenceReply = false; throw Error('synthetic loss after Root fence'); }
    }
    return result;
  } };
  const ownerServices = { realm, coordinator: clients.coordinator, business, store, region: 'ap-chengdu',
    async findCandidate(intent) { const reference = candidates.get(intent.intentId); if (!reference) throw Error('CANDIDATE_UNAVAILABLE'); return reference; },
    async openGateway(access, publication) {
      const reserved = gateways.shift();
      if (!reserved || digest(reserved.access) !== digest(access)) throw Error('INDEPENDENT_GATEWAY_ADMISSION_REQUIRED');
      reserved.setPublication(publication);
      return reserved.gateway;
    },
  };
  servicesByOwner.set(user.id, ownerServices);
  const stamp = { accountRevision: 1, generation, credentialRevision: 1 };
  const access = sessionId => ({ ...stamp, sessionId, permissionRevision: 1 });
  await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation, credentialRevision: 1 });
  async function admitSession(sessionId) {
    await clients.decision.call('asset.session.admit', { ...scope, access: access(sessionId), notAfterMs: Date.now() + 600000 });
  }
  await admitSession(user.sessionId);
  async function decision(bytes, legacy = false) {
    const decisionId = randomUUID(), semanticSlot = randomUUID();
    const storage = { bucket: store.bucket, region: 'ap-chengdu', keyPrefix: user.id + '/' };
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: sha(Buffer.from(semanticSlot)),
      contentHash: sha(bytes), size: bytes.length, purpose: 'new-private-asset', storage,
      ...(legacy ? {} : { authorization: stamp }), publishNotAfterMs: Date.now() + 600000 });
    return { decisionId, storage };
  }
  function stage(intentId, bytes, storage) {
    const reference = { bucket: storage.bucket, region: storage.region, key: storage.keyPrefix + intentId + '/payload',
      versionId: 'synthetic-' + randomUUID(), sha256: sha(bytes), size: bytes.length, encryption: 'AES256', keyId: null };
    const item = { bytes, metadata: { versionId: reference.versionId, sha256: reference.sha256,
      contentLength: bytes.length, encryption: 'AES256' } };
    contents.set(reference.key + '#' + reference.versionId, item); candidates.set(intentId, reference);
    return { reference, item };
  }
  async function prepareGateway(sessionId, { reserve = true } = {}) {
    let publication;
    const grant = access(sessionId), spoolPath = join(root, 'gateway-' + randomUUID());
    await mkdir(spoolPath, { recursive: true });
    const gateway = createPublicationGateway({ realm, owner: user.id, principalId: 'target', witness: clients.gateway,
      store, region: 'ap-chengdu', spoolDirectory: spoolPath, rootTrust: env.configs.anchor.rootTrust, access: grant,
      publication: id => publication(id) });
    await clients.decision.call('asset.gateway.admit', { ...gateway.identity(), serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 600000 });
    const reserved = { gateway, access: grant, setPublication: value => { publication = value; } };
    if (reserve) gateways.push(reserved);
    return reserved;
  }
  return { env, clients, scope, stamp, access, admitSession, decision, stage, contents, prepareGateway,
    loseFenceResponse() { loseFenceReply = true; },
    revokeSessionBeforeFence() { revokeBeforeFence = true; },
    get fenceCalls() { return fenceCalls; }, get fenceBeforePassword() { return fenceBeforePassword; }, fenceHistory };
}

try {
  await mkdir(root, { recursive: true });
  database = await startDatabase({ directory: join(root, 'pg') });
  const port = await freePort(); origin = 'http://127.0.0.1:' + port; generation = randomUUID();
  const generationFile = join(root, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1',
    SCHEDULER_DATABASE_URL: '', DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile,
    DULI_PUBLICATION_TEST_TASK: 'work/tasks/duli-server-s44-20261110' });
  runtime = await createApplication({ assetPilot: ({ db, generation: current }) =>
    new AssetPublicationPilot(db, { generation: current, forOwner: owner => servicesByOwner.get(owner) }) });
  await runtime.app.listen(port, '127.0.0.1');
  const originalQuery = runtime.db.identity.query.bind(runtime.db.identity);
  runtime.db.identity.query = async (...args) => {
    const result = await originalQuery(...args);
    if (loseStage && typeof args[0] === 'string' && args[0].includes('hub.publication_stage')) {
      loseStage = false; throw Error('synthetic response lost after committed PG stage');
    }
    return result;
  };
  const a = await register('合成资料账号甲'), b = await register('合成资料账号乙');
  const A = await ownerFixture(a), B = await ownerFixture(b);
  await check('pilot is closed by default and absent from health capabilities', async () => {
    defaultRuntime = await createApplication(); const second = await freePort(); await defaultRuntime.app.listen(second, '127.0.0.1');
    expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: randomUUID() }, server: 'http://127.0.0.1:' + second }), 503, 'CONTROL_SCOPE_CLOSED');
    const health = expect(await request('/health'), 200); assert.equal(health.capabilities.some(value => value.includes('asset-pilot')), false);
    await defaultRuntime.close(); defaultRuntime = null;
  });
  const bytes = Buffer.from('S44 synthetic owner-only asset bytes '.repeat(3000));
  const legacy = await A.decision(bytes, true);
  await check('a legacy decision cannot create an unguarded pilot intent', async () => {
    expect(await request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: legacy.decisionId } }), 409, 'ASSET_AUTHORIZATION_REQUIRED');
    const state = await A.clients.decision.call('inspect', {}); assert.equal(state.assets.decisions[legacy.decisionId].intentId, null);
  });
  const source = await A.decision(bytes); let id, reference;
  await check('independent decision gives one intent across concurrent real HTTP requests', async () => {
    const responses = await Promise.all(Array.from({ length: 4 }, () => request('/asset-pilot/imports', { user: a, method: 'POST', body: { decisionId: source.decisionId } })));
    const intents = responses.map(result => expect(result, 200).intent); id = intents[0].intentId;
    assert.ok(intents.every(item => item.intentId === id && item.state === 'REGISTERED'));
    ({ reference } = A.stage(id, bytes, source.storage));
  });
  await check('a committed PG stage with lost reply reconciles the same intent and exact version', async () => {
    loseStage = true;
    const first = expect(await request(`/asset-pilot/imports/${id}/finish`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(first.status, 'UNKNOWN');
    const second = expect(await request(`/asset-pilot/imports/${id}/finish`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(second.status, 'VISIBLE'); assert.equal(second.intent.intentId, id);
    assert.equal((await database.admin.query('SELECT count(*)::int n FROM hub.publication_projections WHERE intent_id=$1', [id])).rows[0].n, 1);
    assert.equal((await A.clients.business.call('asset.lookup', { ...A.scope, intentId: id, access: A.access(a.sessionId) })).reference.versionId, reference.versionId);
  });
  await check('owner and account-header isolation prevent access to another owner', async () => {
    expect(await request(`/asset-pilot/imports/${id}`, { user: a, accountId: b.id }), 409, 'ACCOUNT_CHANGED');
    const response = await request(`/asset-pilot/imports/${id}`, { user: b });
    expect(response, 409, 'ASSET_INTENT_NOT_FOUND');
  });
  await check('the real gateway releases the authorized exact bytes over HTTP', async () => {
    await A.prepareGateway(a.sessionId);
    const response = await request(`/asset-pilot/assets/${id}/content`, { user: a });
    assert.equal(response.status, 200); assert.ok(response.data.equals(bytes));
  });
  await check('delete and same-version restore fence a read opened before deletion', async () => {
    const old = await A.prepareGateway(a.sessionId, { reserve: false }), oldRead = randomUUID();
    const base = { ...A.scope, intentId: id, readId: oldRead, incarnation: old.gateway.identity().incarnation,
      serviceEpoch: 1, referenceDigest: digest(reference), access: old.access, lifecycleRevision: 1 };
    await A.clients.gateway.call('asset.read.open', base);
    const removed = expect(await request(`/asset-pilot/assets/${id}/delete`, { user: a, method: 'POST', body: { expectedRevision: 1 } }), 200);
    assert.deepEqual(removed.lifecycle, { revision: 2, deleted: true });
    expect(await request(`/asset-pilot/assets/${id}/content`, { user: a }), 404, 'ASSET_DELETED');
    const key = reference.key + '#' + reference.versionId, saved = A.contents.get(key); A.contents.delete(key);
    const missing = await request(`/asset-pilot/assets/${id}/restore`, { user: a, method: 'POST', body: { expectedRevision: 2 } });
    assert.ok(missing.status >= 400);
    A.contents.set(key, saved);
    const restored = expect(await request(`/asset-pilot/assets/${id}/restore`, { user: a, method: 'POST', body: { expectedRevision: 2 } }), 200);
    assert.deepEqual(restored.lifecycle, { revision: 3, deleted: false });
    await assert.rejects(() => A.clients.gateway.call('asset.read.consume', { ...base, sequence: 0, offset: 0, length: 32 }), error => error.code === 'ASSET_LIFECYCLE_FENCED');
    await old.gateway.close();
  });
  await check('PG projection loss rebuilds the original committed Root fact', async () => {
    await database.admin.query('DELETE FROM hub.publication_projections WHERE intent_id=$1', [id]);
    const restored = expect(await request(`/asset-pilot/imports/${id}/finish`, { user: a, method: 'POST', body: {} }), 200);
    assert.equal(restored.status, 'VISIBLE'); assert.equal(restored.intent.intentId, id);
    assert.equal((await A.clients.business.call('asset.lookup', { ...A.scope, intentId: id, access: A.access(a.sessionId) })).reference.versionId, reference.versionId);
  });
  await check('session revocation survives restoring the older PG session row', async () => {
    const other = await login(a); await A.admitSession(other.sessionId);
    expect(await request(`/auth/sessions/${a.sessionId}`, { user: other, method: 'DELETE' }), 204);
    await database.admin.query('UPDATE identity.sessions SET revoked_at=NULL WHERE id=$1', [a.sessionId]);
    expect(await request(`/asset-pilot/imports/${id}`, { user: a }), 409, 'ASSET_SESSION_REVOKED');
    expect(await request(`/asset-pilot/imports/${id}`, { user: other }), 200);
  });
  await check('replacing a browser session fences the previous Root session', async () => {
    const next = await login(b, true);
    await B.admitSession(next.sessionId);
    await database.admin.query('UPDATE identity.sessions SET revoked_at=NULL WHERE id=$1', [b.sessionId]);
    await assert.rejects(() => B.clients.business.call('asset.access.check', { ...B.scope, access: B.access(b.sessionId) }), error => error.code === 'ASSET_SESSION_REVOKED');
    b.cookie = next.cookie; b.csrf = next.csrf; b.sessionId = next.sessionId;
  });
  await check('password change fences Root before PG write, surviving a PG rollback of credentials', async () => {
    const previous = (await database.admin.query('SELECT password_hash FROM identity.users WHERE id=$1', [b.id])).rows[0].password_hash;
    const input = { operationId: randomUUID(), newPassword: 'Synthetic-New-' + randomUUID() };
    expect(await request('/governance/password', { user: b, token: 'bad', method: 'POST', body: input }), 403, 'CONTROL_SESSION_REQUIRED');
    assert.equal(B.fenceCalls, 0);
    const control = expect(await request('/governance/reauth', { user: b, method: 'POST', body: { password: b.credentials.password, scope: 'account-security' } }), 200).token;
    B.loseFenceResponse();
    const unknown = await request('/governance/password', { user: b, token: control, method: 'POST', body: input });
    assert.ok(unknown.status >= 500);
    assert.equal((await database.admin.query('SELECT password_hash FROM identity.users WHERE id=$1', [b.id])).rows[0].password_hash, previous);
    assert.equal((await B.clients.business.call('asset.account.lookup', B.scope)).account.active, false);
    const changedRequest = { ...input, newPassword: 'Synthetic-Changed-' + randomUUID() };
    expect(await request('/governance/password', { user: b, token: control, method: 'POST', body: changedRequest }), 409, 'ASSET_FENCE_CONFLICT');
    const changedOperation = { ...input, operationId: randomUUID() };
    expect(await request('/governance/password', { user: b, token: control, method: 'POST', body: changedOperation }), 409, 'ASSET_FENCE_CONFLICT');
    const replacementControl = expect(await request('/governance/reauth', { user: b, method: 'POST',
      body: { password: b.credentials.password, scope: 'account-security' } }), 200).token;
    assert.notEqual(replacementControl, control);
    expect(await request('/governance/password', { user: b, token: control, method: 'POST', body: input }), 403, 'CONTROL_SESSION_REQUIRED');
    assert.equal((await database.admin.query('SELECT password_hash FROM identity.users WHERE id=$1', [b.id])).rows[0].password_hash, previous);
    const changed = expect(await request('/governance/password', { user: b, token: replacementControl, method: 'POST', body: input }), 200);
    assert.equal(changed.status, 'APPLIED'); assert.equal(B.fenceCalls, 1); assert.equal(B.fenceBeforePassword, 1);
    assert.equal(Number((await database.admin.query('SELECT credential_revision FROM governance.account_security WHERE owner_id=$1', [b.id])).rows[0].credential_revision), 2);
    const afterFirst = { ...b, credentials: { ...b.credentials, password: input.newPassword } };
    const secondSession = await login(afterFirst);
    const secondControl = expect(await request('/governance/reauth', { user: secondSession, method: 'POST',
      body: { password: input.newPassword, scope: 'account-security' } }), 200).token;
    const second = { operationId: randomUUID(), newPassword: 'Synthetic-Second-' + randomUUID() };
    const changedAgain = expect(await request('/governance/password', { user: secondSession, token: secondControl, method: 'POST', body: second }), 200);
    assert.equal(changedAgain.status, 'APPLIED'); assert.deepEqual(B.fenceHistory, [1, 2]);
    const latest = await B.clients.business.call('asset.account.lookup', B.scope);
    assert.equal(latest.account.credentialRevision, 3); assert.equal(latest.account.active, false);
    await assert.rejects(() => B.clients.decision.call('asset.account.admit', { ...B.scope, expectedRevision: latest.account.revision,
      revision: latest.account.revision + 1, generation, credentialRevision: 2 }), error => error.code === 'ASSET_CREDENTIAL_ROLLBACK');
    await database.admin.query('UPDATE identity.users SET password_hash=$2 WHERE id=$1', [b.id, previous]);
    await database.admin.query('UPDATE governance.account_security SET credential_revision=1 WHERE owner_id=$1', [b.id]);
    await database.admin.query('UPDATE identity.sessions SET revoked_at=NULL,credential_revision=1,permission_revision=1 WHERE id=$1', [b.sessionId]);
    await database.admin.query('UPDATE governance.control_sessions SET revoked_at=NULL WHERE owner_id=$1 AND session_id=$2', [b.id, b.sessionId]);
    const denied = await request('/asset-pilot/imports/' + randomUUID(), { user: b });
    expect(denied, 403, 'ASSET_ACCOUNT_NOT_ADMITTED');
    const rejectedPassword = await request('/governance/password', { user: b, token: replacementControl, method: 'POST',
      body: { operationId: randomUUID(), newPassword: 'Synthetic-Rollback-' + randomUUID() } });
    expect(rejectedPassword, 409, 'ASSET_CREDENTIAL_ROLLBACK');
    assert.equal((await database.admin.query('SELECT password_hash FROM identity.users WHERE id=$1', [b.id])).rows[0].password_hash, previous);
  });
  await check('a Root session revoked after PG preflight cannot fence or change the password', async () => {
    const c = await register('合成资料账号丙'), C = await ownerFixture(c);
    const previous = (await database.admin.query('SELECT password_hash FROM identity.users WHERE id=$1', [c.id])).rows[0].password_hash;
    const token = expect(await request('/governance/reauth', { user: c, method: 'POST',
      body: { password: c.credentials.password, scope: 'account-security' } }), 200).token;
    C.revokeSessionBeforeFence();
    const response = await request('/governance/password', { user: c, token, method: 'POST',
      body: { operationId: randomUUID(), newPassword: 'Synthetic-New-' + randomUUID() } });
    assert.ok(response.status >= 400);
    assert.equal((await database.admin.query('SELECT password_hash FROM identity.users WHERE id=$1', [c.id])).rows[0].password_hash, previous);
    assert.equal((await C.clients.business.call('asset.account.lookup', C.scope)).account.active, true);
    await assert.rejects(() => C.clients.business.call('asset.access.check', { ...C.scope, access: C.access(c.sessionId) }),
      error => error.code === 'ASSET_SESSION_REVOKED');
  });
  await check('old PG generation is fenced and committed projection is rebuilt by a newly admitted session', async () => {
    const nextGeneration = randomUUID();
    await A.clients.decision.call('asset.account.admit', { ...A.scope, expectedRevision: 1, revision: 2,
      generation: nextGeneration, credentialRevision: 1 });
    const denied = await request(`/asset-pilot/imports/${id}`, { user: a });
    expect(denied, 409, 'ASSET_ACCOUNT_FENCED');
    await writeFile(generationFile, nextGeneration);
    generation = nextGeneration;
    const port = await freePort();
    recoveredRuntime = await createApplication({ assetPilot: ({ db, generation: current }) =>
      new AssetPublicationPilot(db, { generation: current, forOwner: owner => servicesByOwner.get(owner) }) });
    await recoveredRuntime.app.listen(port, '127.0.0.1');
    const recoveredOrigin = 'http://127.0.0.1:' + port;
    const loggedIn = await request('/auth/login', { method: 'POST', body: a.credentials, server: recoveredOrigin });
    const loginData = expect(loggedIn, 200);
    const sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1 AND sync_generation=$2 AND revoked_at IS NULL', [a.id, nextGeneration])).rows[0].id;
    const current = { ...a, cookie: loggedIn.cookie, csrf: loginData.csrfToken, sessionId };
    A.stamp.accountRevision = 2; A.stamp.generation = nextGeneration;
    await A.admitSession(sessionId);
    await database.admin.query('DELETE FROM hub.publication_projections WHERE intent_id=$1', [id]);
    const restored = expect(await request(`/asset-pilot/imports/${id}/finish`, { user: current, method: 'POST', body: {}, server: recoveredOrigin }), 200);
    assert.equal(restored.status, 'VISIBLE'); assert.equal(restored.intent.intentId, id);
    const exact = await A.clients.business.call('asset.lookup', { ...A.scope, intentId: id, access: A.access(sessionId) });
    assert.equal(exact.reference.versionId, reference.versionId);
    await A.prepareGateway(sessionId);
    const received = await request(`/asset-pilot/assets/${id}/content`, { user: current, server: recoveredOrigin });
    assert.equal(received.status, 200); assert.ok(received.data.equals(bytes));
  });
} finally {
  await defaultRuntime?.close();
  await recoveredRuntime?.close();
  await runtime?.close();
  for (const env of environments) await env.dispose();
  await database?.stop();
  await writeFile(join(task, 'tmp/pilot-http-results.json'), JSON.stringify({ status: results.some(item => item.status === 'FAIL') ? 'FAIL' : 'PASS', results }, null, 2));
}
