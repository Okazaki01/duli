import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createAssetEnvironment } from './fixtures/asset-publication-environment.mjs';

const task = resolve('work/tasks/duli-server-s44-r4-20261110');
const build = resolve(process.env.DULI_DURABLE_TEST_BUILD ?? join(task, 'tmp/api-build'));
const require = createRequire(import.meta.url);
const { createCredentialVault } = require(join(build, 'services/api/src/hub/credential-vault.js'));
const { createDurableScopedCosCredentials } = require(join(build, 'services/api/src/hub/durable-scoped-credentials.js'));
const sha = value => createHash('sha256').update(value).digest('hex');
const code = expected => error => error instanceof Error && error.message === expected;
const tmp = join(task, 'tmp');
process.env.DULI_PUBLICATION_TEST_TASK = 'work/tasks/duli-server-s44-r4-20261110';
await mkdir(tmp, { recursive: true });

async function vault() {
  const directory = join(tmp, 'vault-' + randomUUID());
  const keyFile = join(directory, 'vault.key');
  return { directory, keyFile, cache: await createCredentialVault({ directory, keyFile, initialize: true }) };
}
function synthetic(time, n = 1) {
  return { accessKeyId: 'synthetic-id-' + n, secretAccessKey: 'synthetic-secret-' + n,
    sessionToken: 'synthetic-token-' + n, expiration: new Date(time + 900000) };
}
function identityDigest(value) {
  return sha(JSON.stringify([value.accessKeyId, value.secretAccessKey, value.sessionToken, value.expiration.getTime()]));
}

test('vault encrypts and binds scope metadata without overwriting an existing key', async () => {
  const { directory, keyFile, cache } = await vault(), credentials = synthetic(Date.now());
  const metadata = { issueId: randomUUID(), scopeHash: 'a'.repeat(64), policyHash: 'b'.repeat(64) };
  const stored = await cache.put({ ...metadata, credentials });
  const restored = await cache.get(metadata);
  assert.equal(identityDigest(restored.credentials), identityDigest(credentials));
  assert.equal(stored.credentialHash, restored.credentialHash);
  const ciphertext = await readFile(join(directory, metadata.issueId + '.enc'));
  assert.equal(ciphertext.includes(Buffer.from(credentials.secretAccessKey)), false);
  assert.equal(ciphertext.includes(Buffer.from(credentials.sessionToken)), false);
  await assert.rejects(() => createCredentialVault({ directory, keyFile, initialize: true }), code('CREDENTIAL_VAULT_ALREADY_INITIALIZED'));
  await assert.rejects(() => cache.get({ ...metadata, scopeHash: 'c'.repeat(64) }), code('CREDENTIAL_VAULT_CORRUPT'));
  await assert.rejects(() => cache.put({ ...metadata, credentials: synthetic(Date.now(), 2) }), code('CREDENTIAL_VAULT_CONFLICT'));
});

test('vault rejects altered ciphertext, wrong keys and linked cache directories', async t => {
  const original = await vault(), other = await vault(), metadata = { issueId: randomUUID(), scopeHash: 'd'.repeat(64), policyHash: 'e'.repeat(64) };
  await original.cache.put({ ...metadata, credentials: synthetic(Date.now()) });
  const source = join(original.directory, metadata.issueId + '.enc'), target = join(other.directory, metadata.issueId + '.enc');
  await copyFile(source, target); if (process.platform !== 'win32') await chmod(target, 0o400);
  await assert.rejects(() => other.cache.get(metadata), code('CREDENTIAL_VAULT_CORRUPT'));
  const payload = JSON.parse(await readFile(source, 'utf8'));
  payload.ciphertext = (payload.ciphertext[0] === 'A' ? 'B' : 'A') + payload.ciphertext.slice(1);
  if (process.platform !== 'win32') await chmod(source, 0o600);
  await writeFile(source, JSON.stringify(payload)); if (process.platform !== 'win32') await chmod(source, 0o400);
  await assert.rejects(() => original.cache.get(metadata), code('CREDENTIAL_VAULT_CORRUPT'));
  const linked = join(tmp, 'linked-' + randomUUID());
  try { await symlink(other.directory, linked, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { t.diagnostic('Directory link test unavailable: ' + (error.code ?? 'UNKNOWN')); return; }
  await assert.rejects(() => createCredentialVault({ directory: linked, keyFile: other.keyFile }), code('CREDENTIAL_VAULT_LINK_REJECTED'));
});

async function fixture({ businessDuration = 2000000, issuerDuration = 3600000, sessionDuration = 3600000 } = {}) {
  let time = Date.now(), issueCalls = 0, issueFailure = false, observeBefore = false, observeAfter = false,
    lookupFailure = false, lookupFailureAfterObserve = false, dispatchAfter = false, revokeDuringIssue = false, tamperLookup = false,
    earlyClockRead = false, accessBarrier, lastPolicy;
  const initialTime = time;
  const clientClock = () => {
    if (earlyClockRead) { earlyClockRead = false; return time - 1; }
    return time;
  };
  const owner = randomUUID(), env = await createAssetEnvironment(owner, { witnessClock: () => time, rootClock: () => time });
  const { realm, scope, assetClients: clients } = env, generation = randomUUID(), sessionId = randomUUID();
  const authorization = { accountRevision: 1, generation, credentialRevision: 1 };
  const access = { ...authorization, sessionId, permissionRevision: 1 };
  await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation, credentialRevision: 1 });
  const sessionNotAfterMs = time + sessionDuration;
  await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: sessionNotAfterMs });
  const decisionId = randomUUID(), slot = randomUUID(), storage = { bucket: 'test-1234567890', region: 'ap-chengdu', keyPrefix: owner + '/' };
  const businessNotAfterMs = time + businessDuration;
  await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot: slot, requestHash: sha(slot), contentHash: 'b'.repeat(64),
    size: 4, purpose: 'new-private-asset', storage, authorization, publishNotAfterMs: businessNotAfterMs });
  const intent = await clients.coordinator.call('asset.register', { ...scope, decisionId, access, requireAuthorization: true });
  const lookup = { ...scope, intentId: intent.intentId };
  const witness = { async call(action, body, commandId) {
    if (action === 'asset.credential.observe' && observeBefore) throw Error('synthetic observe unavailable');
    if (action === 'asset.credential.lookup' && lookupFailure) { lookupFailure = false; throw Error('synthetic lookup unavailable'); }
    const response = await clients.business.call(action, body, commandId);
    if (action === 'asset.access.check' && accessBarrier && --accessBarrier.remaining === 0) {
      const barrier = accessBarrier; accessBarrier = undefined; barrier.started(); await barrier.wait;
    }
    if (action === 'asset.lookup' && tamperLookup) return { ...response, storage: { ...response.storage, keyPrefix: owner + '/changed/' } };
    if (action === 'asset.credential.dispatch' && response.send && dispatchAfter) { dispatchAfter = false; throw Error('synthetic lost dispatch response'); }
    if (action === 'asset.credential.observe' && observeAfter) {
      observeAfter = false;
      if (lookupFailureAfterObserve) { lookupFailure = true; lookupFailureAfterObserve = false; }
      throw Error('synthetic lost observe response');
    }
    return response;
  } };
  const issue = async input => {
    issueCalls++; lastPolicy = structuredClone(input.policy);
    if (issueFailure) throw Error('synthetic issuer failure');
    if (revokeDuringIssue) await clients.business.call('asset.session.revoke', { ...scope, sessionId });
    return synthetic(time, issueCalls);
  };
  const v = await vault();
  function make(cache = v.cache, operator = clients.decision) {
    return createDurableScopedCosCredentials({ realm, owner, principalId: 'coordinatorRecovered', rootTrust: env.configs.anchor.rootTrust,
      witness, issue, access, cache, operator: operator ?? undefined, clock: clientClock, durationSeconds: 900 });
  }
  function makeRead(cache = v.cache) {
    return createDurableScopedCosCredentials({ realm, owner, principalId: 'target', gatewayId: 'target', rootTrust: env.configs.anchor.rootTrust,
      witness: clients.gateway, issue, access, cache, operator: clients.decision, clock: clientClock, durationSeconds: 900 });
  }
  async function admit(instance) {
    await clients.decision.call('asset.issuer.admit', { ...instance.identity(), serviceEpoch: 1, notAfterMs: time + issuerDuration });
    await instance.open();
  }
  async function additionalIntent(duration) {
    const decisionId = randomUUID(), semanticSlot = randomUUID();
    const deadline = time + duration;
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: sha(semanticSlot), contentHash: 'b'.repeat(64),
      size: 4, purpose: 'new-private-asset', storage, authorization, publishNotAfterMs: deadline });
    const item = await clients.coordinator.call('asset.register', { ...scope, decisionId, access, requireAuthorization: true });
    return { lookup: { ...scope, intentId: item.intentId }, deadline };
  }
  return { env, clients, scope, access, lookup, v, make, makeRead, admit, businessNotAfterMs, sessionNotAfterMs,
    issuerNotAfterMs: initialTime + issuerDuration, additionalIntent,
    advance(ms) { time += ms; }, get time() { return time; }, get calls() { return issueCalls; },
    advanceTo(value, allowOneEarlyRead = false) { time = value; earlyClockRead = allowOneEarlyRead; },
    blockAccessCheck(number) {
      let started, release;
      const began = new Promise(resolve => { started = resolve; }), wait = new Promise(resolve => { release = resolve; });
      accessBarrier = { remaining: number, started, wait };
      return { began, release };
    },
    get policy() { return lastPolicy; },
    failIssue(value) { issueFailure = value; }, failObserveBefore(value) { observeBefore = value; },
    failObserveAfter(value) { observeAfter = value; }, failNextLookup() { lookupFailure = true; }, failNextDispatchAfter() { dispatchAfter = true; },
    failLookupAfterObserve() { lookupFailureAfterObserve = true; }, revokeDuringIssue() { revokeDuringIssue = true; },
    tamperLookup(value) { tamperLookup = value; },
  };
}

test('durable cache survives a new admitted incarnation and fences the old one', async () => {
  const f = await fixture();
  try {
    const first = f.make();
    await assert.rejects(() => first.open());
    await f.admit(first);
    const provider = first.forPublication(f.lookup), original = await provider();
    assert.equal(f.calls, 1); assert.equal(identityDigest(await provider()), identityDigest(original));
    const replacement = f.make(); await f.admit(replacement);
    await assert.rejects(() => provider(), code('DURABLE_ISSUER_FENCED'));
    const reloaded = await replacement.forPublication(f.lookup)();
    assert.equal(identityDigest(reloaded), identityDigest(original)); assert.equal(f.calls, 1);
    const status = JSON.stringify(await replacement.status());
    for (const forbidden of [f.scope.owner, f.v.directory, original.secretAccessKey, original.sessionToken])
      assert.equal(status.includes(forbidden), false);
  } finally { await f.env.dispose(); }
});

test('cached identity fields are snapshotted once before hashing and returning', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); const original = await first.forPublication(f.lookup)();
    let reads = 0;
    const volatile = { put: f.v.cache.put, async get(metadata) {
      const entry = await f.v.cache.get(metadata);
      if (!entry) return null;
      const credentials = entry.credentials;
      return { ...entry, credentials: { ...credentials,
        get accessKeyId() { reads++; return reads === 1 ? credentials.accessKeyId : 'synthetic-changed-id'; } } };
    } };
    const replacement = f.make(volatile); await f.admit(replacement);
    const result = await replacement.forPublication(f.lookup)();
    assert.equal(reads, 1); assert.equal(identityDigest(result), identityDigest(original)); assert.equal(f.calls, 1);
  } finally { await f.env.dispose(); }
});

test('SDK UNKNOWN survives restart until an independent operator abandons it', async () => {
  const f = await fixture();
  try {
    f.failIssue(true);
    const first = f.make(); await f.admit(first); const provider = first.forPublication(f.lookup);
    await assert.rejects(() => provider(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
    await assert.rejects(() => provider(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
    const replacement = f.make(); await f.admit(replacement);
    const next = replacement.forPublication(f.lookup);
    await assert.rejects(() => next(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
    const state = await replacement.status(), pending = state.issues.find(issue => issue.state === 'DISPATCHED');
    assert.ok(pending?.issueId); await replacement.acknowledgeUnknown(pending.issueId);
    f.failIssue(false); await next(); assert.equal(f.calls, 2);
  } finally { await f.env.dispose(); }
});

test('lost Root dispatch reply cannot cause an SDK issuance after restart', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); f.failNextDispatchAfter();
    await assert.rejects(() => first.forPublication(f.lookup)(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 0);
    const replacement = f.make(); await f.admit(replacement); const next = replacement.forPublication(f.lookup);
    await assert.rejects(() => next(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 0);
    const pending = (await replacement.status()).issues.find(issue => issue.state === 'DISPATCHED');
    await replacement.acknowledgeUnknown(pending.issueId); await next(); assert.equal(f.calls, 1);
  } finally { await f.env.dispose(); }
});

test('a persisted credential repairs an unobserved Root issue after restart without SDK retry', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); f.failObserveBefore(true);
    await assert.rejects(() => first.forPublication(f.lookup)(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
    const unknown = (await first.status()).issues.find(issue => issue.state === 'DISPATCHED'); assert.ok(unknown);
    f.failObserveBefore(false);
    const replacement = f.make(); await f.admit(replacement);
    const identity = await replacement.forPublication(f.lookup)(); assert.equal(f.calls, 1);
    const success = (await replacement.status()).issues.find(issue => issue.issueId === unknown.issueId);
    assert.equal(success.state, 'SUCCEEDED'); assert.equal(success.expiresAtMs, identity.expiration.getTime());
  } finally { await f.env.dispose(); }
});

test('lost Root observe reply is queried and recovered without a second SDK issuance', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); f.failObserveAfter(true);
    await first.forPublication(f.lookup)(); assert.equal(f.calls, 1);
    assert.equal((await first.status()).issues.filter(issue => issue.state === 'SUCCEEDED').length, 1);
  } finally { await f.env.dispose(); }
});

test('lost observe and lookup replies recover a cached success within the same process', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); f.failObserveAfter(true); f.failLookupAfterObserve();
    const provider = first.forPublication(f.lookup);
    await assert.rejects(() => provider(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
    await provider(); assert.equal(f.calls, 1);
    assert.equal((await first.status()).issues.filter(issue => issue.state === 'SUCCEEDED').length, 1);
  } finally { await f.env.dispose(); }
});

test('cache write failure after issuance stays UNKNOWN across restart and requires an operator', async () => {
  const f = await fixture();
  try {
    const broken = { get: f.v.cache.get, async put() { throw Error('synthetic storage failure'); } };
    const first = f.make(broken); await f.admit(first);
    await assert.rejects(() => first.forPublication(f.lookup)(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
    const replacement = f.make(f.v.cache, null); await f.admit(replacement);
    const provider = replacement.forPublication(f.lookup);
    await assert.rejects(() => provider(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
    const issue = (await replacement.status()).issues.find(item => item.state === 'DISPATCHED');
    await assert.rejects(() => replacement.acknowledgeUnknown(issue.issueId), code('DURABLE_OPERATOR_REQUIRED'));
    await assert.rejects(() => provider(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
  } finally { await f.env.dispose(); }
});

test('scope or policy differing from Root cannot trigger issuance', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); f.tamperLookup(true);
    await assert.rejects(() => first.forPublication(f.lookup)(), code('SCOPED_CREDENTIALS_UNKNOWN'));
    assert.equal(f.calls, 0);
  } finally { await f.env.dispose(); }
});

test('missing known-success cache can be replaced only after a new independent admission', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); await first.forPublication(f.lookup)();
    const issue = (await first.status()).issues.find(item => item.state === 'SUCCEEDED');
    const path = join(f.v.directory, issue.issueId + '.enc'); await rename(path, path + '.held');
    const replacement = f.make(); await f.admit(replacement);
    await replacement.forPublication(f.lookup)(); assert.equal(f.calls, 2);
    const issues = (await replacement.status()).issues;
    assert.equal(issues.filter(item => item.state === 'SUCCEEDED').length, 2);
  } finally { await f.env.dispose(); }
});

test('wrong-key or altered successful cache cannot cause replacement issuance', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); await first.forPublication(f.lookup)();
    const issue = (await first.status()).issues.find(item => item.state === 'SUCCEEDED'), wrong = await vault();
    const source = join(f.v.directory, issue.issueId + '.enc'), target = join(wrong.directory, issue.issueId + '.enc');
    await copyFile(source, target); if (process.platform !== 'win32') await chmod(target, 0o400);
    const replacement = f.make(wrong.cache); await f.admit(replacement);
    await assert.rejects(() => replacement.forPublication(f.lookup)(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
    const payload = JSON.parse(await readFile(source, 'utf8'));
    payload.tag = (payload.tag[0] === 'A' ? 'B' : 'A') + payload.tag.slice(1);
    if (process.platform !== 'win32') await chmod(source, 0o600);
    await writeFile(source, JSON.stringify(payload)); if (process.platform !== 'win32') await chmod(source, 0o400);
    const third = f.make(); await f.admit(third);
    await assert.rejects(() => third.forPublication(f.lookup)(), code('SCOPED_CREDENTIALS_UNKNOWN')); assert.equal(f.calls, 1);
  } finally { await f.env.dispose(); }
});

test('refresh with real Root and fake clock never extends the business cutoff', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); const provider = first.forPublication(f.lookup), original = await provider();
    f.advance(840001); const refreshed = await provider();
    assert.notEqual(identityDigest(original), identityDigest(refreshed)); assert.equal(f.calls, 2);
    f.advance(f.businessNotAfterMs - f.time);
    await assert.rejects(() => provider(), code('SCOPED_CREDENTIALS_SCOPE_EXPIRED')); assert.equal(f.calls, 2);
  } finally { await f.env.dispose(); }
});

test('a revoked Root session cannot obtain cached credentials', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); const provider = first.forPublication(f.lookup); await provider();
    await f.clients.business.call('asset.session.revoke', { ...f.scope, sessionId: f.access.sessionId });
    await assert.rejects(() => provider(), code('DURABLE_ACCESS_DENIED')); assert.equal(f.calls, 1);
  } finally { await f.env.dispose(); }
});

test('a late identity is recorded but not returned after the session is revoked during issuance', async () => {
  const f = await fixture();
  try {
    const first = f.make(); await f.admit(first); f.revokeDuringIssue();
    await assert.rejects(() => first.forPublication(f.lookup)()); assert.equal(f.calls, 1);
    assert.equal((await first.status()).issues.filter(issue => issue.state === 'SUCCEEDED').length, 1);
    await assert.rejects(() => first.forPublication(f.lookup)(), code('DURABLE_ACCESS_DENIED')); assert.equal(f.calls, 1);
  } finally { await f.env.dispose(); }
});

test('read credentials use a current gateway issuer and an exact object policy', async () => {
  const f = await fixture();
  try {
    const reference = { bucket: 'test-1234567890', region: 'ap-chengdu', key: f.scope.owner + '/content.bin',
      versionId: 'test-version', sha256: 'b'.repeat(64), size: 4, encryption: 'AES256', keyId: null };
    await f.clients.coordinator.call('asset.bind', { ...f.lookup, access: f.access, reference });
    const prepared = await f.clients.business.call('asset.prepare', { ...f.lookup, access: f.access });
    await f.clients.business.call('asset.decide', { ...f.lookup, access: f.access, terminal: 'COMMITTED',
      prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest });
    const gateway = randomUUID();
    await f.clients.decision.call('asset.gateway.admit', { ...f.scope, gatewayId: 'target', incarnation: gateway,
      serviceEpoch: 1, gatewayNotAfterMs: f.time + 1000000 });
    const reader = f.makeRead(); await f.admit(reader);
    const provider = reader.forRead({ ...f.lookup, incarnation: gateway }); await provider();
    assert.deepEqual(f.policy.statement.map(value => value.action), [['name/cos:GetObject','name/cos:HeadObject']]);
    assert.ok(f.policy.statement[0].resource[0].endsWith('/' + reference.key));
    assert.equal(f.policy.statement[0].resource[0].includes('*'), false);
    await f.clients.decision.call('asset.gateway.admit', { ...f.scope, gatewayId: 'target', incarnation: randomUUID(),
      serviceEpoch: 1, gatewayNotAfterMs: f.time + 1000000 });
    await assert.rejects(() => provider()); assert.equal(f.calls, 1);
  } finally { await f.env.dispose(); }
});

test('cached credentials are not returned after any deadline crosses during the final RPC', async () => {
  for (const kind of ['business', 'issuer', 'session', 'identity']) {
    const options = kind === 'business' ? { businessDuration: 120000 } :
      kind === 'issuer' ? { issuerDuration: 120000 } : kind === 'session' ? { sessionDuration: 120000 } : {};
    const f = await fixture(options);
    let barrier;
    try {
      const instance = f.make(); await f.admit(instance);
      const provider = instance.forPublication(f.lookup), identity = await provider();
      const deadline = kind === 'business' ? f.businessNotAfterMs : kind === 'issuer' ? f.issuerNotAfterMs :
        kind === 'session' ? f.sessionNotAfterMs : identity.expiration.getTime();
      barrier = f.blockAccessCheck(2);
      const requested = provider();
      await barrier.began;
      f.advanceTo(deadline, kind === 'session');
      barrier.release(); barrier = undefined;
      await assert.rejects(() => requested, code('DURABLE_RETURN_DEADLINE_EXPIRED'));
      assert.equal(f.calls, 1);
    } finally { barrier?.release(); await f.env.dispose(); }
  }
});

test('final deadline material is isolated between concurrent publication scopes', async () => {
  const f = await fixture();
  let barrier;
  try {
    const short = await f.additionalIntent(120000), instance = f.make(); await f.admit(instance);
    const longProvider = instance.forPublication(f.lookup), shortProvider = instance.forPublication(short.lookup);
    await longProvider(); await shortProvider(); assert.equal(f.calls, 2);
    barrier = f.blockAccessCheck(2);
    const requested = shortProvider(); await barrier.began;
    f.advanceTo(short.deadline); barrier.release(); barrier = undefined;
    await assert.rejects(() => requested, code('DURABLE_RETURN_DEADLINE_EXPIRED'));
    await longProvider(); assert.equal(f.calls, 2);
  } finally { barrier?.release(); await f.env.dispose(); }
});
