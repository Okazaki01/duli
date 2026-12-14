import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';
import { projectionBinding, referenceDigest } from '../packages/recovery-witness/asset-publication.mjs';
import { createAssetEnvironment } from './fixtures/asset-publication-environment.mjs';
import { createPublicationGateway } from '../services/asset-publication/gateway.mjs';

const code = expected => error => error.code === expected;
const sha = value => createHash('sha256').update(value).digest('hex');
function fixture() {
  let state = emptyState();
  const scope = { realm: randomUUID(), owner: randomUUID() };
  const now = Date.now();
  const access = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1,
    sessionId: randomUUID(), permissionRevision: 1 };
  const roles = { decision: ['asset-decision'], business: ['asset-business'], gateway: ['asset-gateway'] };
  const act = (action, body, role = 'business') => {
    const next = evolveAsset(state, action, { ...scope, ...body }, { id: role, owner: scope.owner, roles: roles[role] }, false, { nowMs: now });
    state = next.state; return next.result;
  };
  const admit = value => {
    act('asset.account.admit', { expectedRevision: value.accountRevision - 1, revision: value.accountRevision,
      generation: value.generation, credentialRevision: value.credentialRevision }, 'decision');
    act('asset.session.admit', { access: value, notAfterMs: now + 60000 }, 'decision');
  };
  admit(access);
  const stamp = value => ({ accountRevision: value.accountRevision, generation: value.generation, credentialRevision: value.credentialRevision });
  const authorize = (value = access, guarded = true) => {
    const grant = { decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64),
      size: 8, purpose: 'new-private-asset', storage: { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: scope.owner + '/' },
      publishNotAfterMs: now + 60000, ...(guarded ? { authorization: stamp(value) } : {}) };
    act('asset.authorize', grant, 'decision'); return grant;
  };
  const register = (grant, value = access) => act('asset.register', { decisionId: grant.decisionId, access: value, requireAuthorization: true });
  const commit = () => {
    const grant = authorize(), intent = register(grant);
    const ref = { bucket: grant.storage.bucket, region: grant.storage.region, key: grant.storage.keyPrefix + intent.intentId,
      versionId: 'exact-version', size: grant.size, sha256: grant.contentHash, encryption: 'AES256', keyId: null };
    const lookup = { intentId: intent.intentId, access };
    act('asset.bind', { ...lookup, reference: ref });
    const prepared = act('asset.prepare', lookup);
    const record = act('asset.decide', { ...lookup, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest });
    return { grant, record, lookup, ref };
  };
  return { act, admit, access, scope, now, authorize, register, commit, state: () => state };
}

test('independent account admissions, immutable sessions and permanent revocation are enforced', () => {
  const f = fixture();
  assert.throws(() => f.act('asset.account.admit', { expectedRevision: 1, revision: 2,
    generation: f.access.generation, credentialRevision: 1 }), code('ASSET_PRINCIPAL_SCOPE'));
  assert.equal(f.act('asset.access.check', { access: f.access }).authorized, true);
  f.act('asset.session.revoke', { sessionId: f.access.sessionId });
  assert.throws(() => f.act('asset.access.check', { access: f.access }), code('ASSET_SESSION_REVOKED'));
  assert.throws(() => f.act('asset.session.admit', { access: f.access, notAfterMs: f.now + 60000 }, 'decision'), code('ASSET_SESSION_REVOKED'));
  const unknown = randomUUID(); f.act('asset.session.revoke', { sessionId: unknown });
  assert.throws(() => f.act('asset.session.admit', { access: { ...f.access, sessionId: unknown }, notAfterMs: f.now + 60000 }, 'decision'), code('ASSET_SESSION_REVOKED'));
  const next = { ...f.access, accountRevision: 2, generation: randomUUID(), sessionId: randomUUID() };
  f.admit(next);
  assert.throws(() => f.act('asset.access.check', { access: f.access }), code('ASSET_ACCOUNT_FENCED'));
  assert.throws(() => f.act('asset.account.admit', { expectedRevision: 2, revision: 3,
    generation: f.access.generation, credentialRevision: 1 }, 'decision'), code('ASSET_GENERATION_RETIRED'));
  f.act('asset.account.fence', {});
  assert.throws(() => f.act('asset.access.check', { access: next }), code('ASSET_ACCOUNT_FENCED'));
  assert.throws(() => f.act('asset.account.admit', { expectedRevision: 3, revision: 4,
    generation: next.generation, credentialRevision: 1 }, 'decision'), code('ASSET_CREDENTIAL_ROLLBACK'));
  const fenceRequest = { credentialRevision: 3, operationId: randomUUID(), sessionId: next.sessionId, requestHash: 'c'.repeat(64) };
  const fenced = f.act('asset.account.fence', fenceRequest).account;
  assert.equal(fenced.revision, 4); assert.equal(fenced.credentialRevision, 3);
  assert.deepEqual(f.act('asset.account.fence', fenceRequest).account, fenced);
  assert.throws(() => f.act('asset.account.fence', { ...fenceRequest, operationId: randomUUID() }), code('ASSET_CREDENTIAL_FENCE_CONFLICT'));
  assert.throws(() => f.act('asset.account.fence', { ...fenceRequest, requestHash: 'd'.repeat(64) }), code('ASSET_CREDENTIAL_FENCE_CONFLICT'));
  assert.throws(() => f.act('asset.account.admit', { expectedRevision: 4, revision: 5,
    generation: next.generation, credentialRevision: 2 }, 'decision'), code('ASSET_CREDENTIAL_ROLLBACK'));
});

test('guarded begin rejects a legacy decision before allocating an intent', () => {
  const f = fixture(), grant = f.authorize(f.access, false);
  assert.throws(() => f.register(grant), code('ASSET_AUTHORIZATION_REQUIRED'));
  assert.equal(f.state().assets.decisions[grant.decisionId].intentId, null);
});

test('new current sessions can reconstruct committed facts but old pending uploads cannot publish', () => {
  const f = fixture(), main = f.commit(), pending = f.register(f.authorize());
  const before = projectionBinding(main.record);
  const next = { ...f.access, accountRevision: 2, generation: randomUUID(), sessionId: randomUUID() };
  f.admit(next);
  assert.equal(f.register(main.grant, next).intentId, main.record.intentId);
  const lookup = { intentId: main.record.intentId, access: next };
  assert.equal(f.act('asset.prepare', lookup).prepareId, main.record.prepareId);
  assert.deepEqual(projectionBinding(f.act('asset.lookup', lookup)), before);
  assert.equal(before.version, 3);
  assert.throws(() => f.act('asset.bind', { intentId: pending.intentId, access: next,
    reference: { ...main.ref, key: pending.storage.keyPrefix + pending.intentId } }), code('ASSET_PUBLICATION_AUTHORITY_CHANGED'));
  assert.equal(f.act('asset.decide', { intentId: pending.intentId, access: next, terminal: 'CANCELLED', prepareId: null, projectionDigest: null }).state, 'CANCELLED');
});

test('delete and exact restore fence an already open read even after the asset is active again', () => {
  const f = fixture(), main = f.commit(), incarnation = randomUUID();
  f.act('asset.gateway.admit', { gatewayId: 'gateway', incarnation, serviceEpoch: 1, gatewayNotAfterMs: f.now + 60000 }, 'decision');
  const read = { ...main.lookup, incarnation, serviceEpoch: 1, readId: randomUUID(), lifecycleRevision: 1, referenceDigest: referenceDigest(main.ref) };
  f.act('asset.read.open', read, 'gateway');
  f.act('asset.read.consume', { ...read, sequence: 0, offset: 0, length: 4 }, 'gateway');
  f.act('asset.lifecycle', { ...main.lookup, expectedRevision: 1, deleted: true });
  f.act('asset.lifecycle', { ...main.lookup, expectedRevision: 2, deleted: false });
  assert.throws(() => f.act('asset.read.consume', { ...read, sequence: 1, offset: 4, length: 4 }, 'gateway'), code('ASSET_LIFECYCLE_FENCED'));
  const { referenceDigest: ignored, ...close } = read;
  f.act('asset.session.revoke', { sessionId: f.access.sessionId });
  assert.equal(f.act('asset.read.close', close, 'gateway').state, 'CLOSED');
});

test('real pinned HTTPS Root checks session cutoff despite stale Witness time', async () => {
  const frozen = Date.now(), env = await createAssetEnvironment(randomUUID(), { witnessClock: () => frozen });
  try {
    const { scope, assetClients: clients } = env;
    const stamp = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1 };
    const access = { ...stamp, sessionId: randomUUID(), permissionRevision: 1 };
    const until = Date.now() + 700;
    await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation: stamp.generation, credentialRevision: 1 });
    await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: until });
    const grant = { ...scope, decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64),
      size: 8, purpose: 'new-private-asset', storage: { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: scope.owner + '/' },
      publishNotAfterMs: Date.now() + 60000, authorization: stamp };
    await clients.decision.call('asset.authorize', grant);
    const registered = await clients.business.call('asset.register', { ...scope, decisionId: grant.decisionId, access, requireAuthorization: true });
    await sleep(Math.max(0, until - Date.now() + 20));
    await assert.rejects(() => clients.business.call('asset.bind', { ...scope, access, intentId: registered.intentId,
      reference: { bucket: grant.storage.bucket, region: grant.storage.region, key: grant.storage.keyPrefix + registered.intentId,
        versionId: 'exact-version', size: 8, sha256: grant.contentHash, encryption: 'AES256', keyId: null } }), code('ASSET_SESSION_EXPIRED'));
  } finally { await env.dispose(); }
});

test('real gateway stops after one accepted block when delete and restore occur inside the receiving callback', async () => {
  const env = process.env.DULI_S44_CLOUD === '1'
    ? await (await import('./fixtures/asset-publication-cloud.mjs')).createCloudAssetEnvironment(randomUUID(), {
      stsDirectory: '/srv/duli/control/cos-acceptance/s43/private/sts-runtime' })
    : await createAssetEnvironment();
  let gateway;
  try {
    const { scope, assetClients: clients } = env;
    const stamp = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1 };
    const access = { ...stamp, sessionId: randomUUID(), permissionRevision: 1 };
    await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation: stamp.generation, credentialRevision: 1 });
    await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: Date.now() + 60000 });
    const payload = Buffer.alloc(100000, 23), contentHash = sha(payload);
    const grant = { ...scope, decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash,
      size: payload.length, purpose: 'new-private-asset', storage: { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: scope.owner + '/' },
      publishNotAfterMs: Date.now() + 60000, authorization: stamp };
    await clients.decision.call('asset.authorize', grant);
    const registered = await clients.business.call('asset.register', { ...scope, decisionId: grant.decisionId, access, requireAuthorization: true });
    const lookup = { ...scope, intentId: registered.intentId, access };
    const reference = { bucket: grant.storage.bucket, region: grant.storage.region, key: grant.storage.keyPrefix + registered.intentId,
      versionId: 'exact-version', sha256: contentHash, size: payload.length, encryption: 'AES256', keyId: null };
    await clients.business.call('asset.bind', { ...lookup, reference });
    const prepared = await clients.business.call('asset.prepare', lookup);
    await clients.business.call('asset.decide', { ...lookup, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest });
    const metadata = { versionId: reference.versionId, sha256: contentHash, contentLength: payload.length, encryption: 'AES256', keyId: null };
    const store = { bucket: grant.storage.bucket, head: async () => metadata, get: async () => ({ ...metadata, body: Readable.from([payload]) }) };
    const spool = join(env.root, 'access-spool'); await mkdir(spool);
    gateway = createPublicationGateway({ ...scope, access, principalId: 'target', witness: clients.gateway, store,
      rootTrust: env.configs.witness.rootTrust, region: grant.storage.region, spoolDirectory: spool,
      publication: () => clients.business.call('asset.lookup', lookup) });
    await clients.decision.call('asset.gateway.admit', { ...gateway.identity(), serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 60000 });
    await gateway.open(); let received = 0;
    await assert.rejects(() => gateway.release(registered.intentId, { write: async block => {
      received += block.bytes.length;
      await clients.business.call('asset.lifecycle', { ...lookup, expectedRevision: 1, deleted: true });
      await clients.business.call('asset.lifecycle', { ...lookup, expectedRevision: 2, deleted: false });
    } }), code('ASSET_LIFECYCLE_FENCED'));
    assert.equal(received, 65536);
    await gateway.close(); gateway = undefined;
  } finally { await gateway?.close(); await env.dispose(); }
});
