import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';
import { projectionBinding } from '../packages/recovery-witness/asset-publication.mjs';
import { digest } from '../packages/recovery-witness/protocol.mjs';
import { verifyAssetRequestAcceptance } from '../packages/recovery-witness/asset-acceptance.mjs';
import { createAssetEnvironment } from './fixtures/asset-publication-environment.mjs';

const rejects = code => error => error.code === code;
function fixture() {
  let state = emptyState(), now = 1800000000000;
  const realm = randomUUID(), owner = randomUUID(), scope = { realm, owner };
  const roles = Object.fromEntries(['asset-decision', 'asset-business', 'asset-gateway'].map(role => [role, { id: role, owner, roles: [role] }]));
  const grant = { ...scope, decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64),
    size: 4, purpose: 'new-private-asset', storage: { bucket: 'test-1234567890', region: 'ap-chengdu', keyPrefix: 'private/' }, publishNotAfterMs: now + 1000 };
  function call(action, body, role = 'asset-business') {
    const next = evolveAsset(state, action, body, roles[role], false, { nowMs: now }); state = next.state; return next.result;
  }
  call('asset.authorize', grant, 'asset-decision');
  const intent = call('asset.register', { ...scope, decisionId: grant.decisionId });
  const reference = { bucket: grant.storage.bucket, region: grant.storage.region, key: 'private/object', versionId: 'version-one', sha256: grant.contentHash, size: 4, encryption: 'AES256', keyId: null };
  const prepare = () => { call('asset.bind', { ...scope, intentId: intent.intentId, reference }); return call('asset.prepare', { ...scope, intentId: intent.intentId }); };
  return { scope, grant, intent, reference, call, prepare, state: () => state, now: value => { now = value; }, current: () => now };
}

test('publication cutoff is strict while immutable commit facts survive it', () => {
  const f = fixture(), prepared = f.prepare();
  f.now(f.grant.publishNotAfterMs);
  assert.throws(() => f.call('asset.decide', { ...f.scope, intentId: f.intent.intentId, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest }), rejects('ASSET_PUBLICATION_EXPIRED'));
  assert.equal(f.call('asset.decide', { ...f.scope, intentId: f.intent.intentId, terminal: 'CANCELLED', prepareId: null, projectionDigest: null }).state, 'CANCELLED');
  const g = fixture(), bound = g.prepare(), command = { ...g.scope, intentId: g.intent.intentId, terminal: 'COMMITTED', prepareId: bound.prepareId, projectionDigest: bound.projectionDigest };
  const committed = g.call('asset.decide', command); g.now(g.grant.publishNotAfterMs + 1);
  assert.equal(g.call('asset.decide', command).state, 'COMMITTED');
  assert.deepEqual(projectionBinding(committed), projectionBinding(g.call('asset.lookup', { ...g.scope, intentId: g.intent.intentId })));
  assert.equal(projectionBinding(committed).version, 2);
});

test('upload expiry and gateway read lease are independent and the same incarnation cannot extend its lease', () => {
  const f = fixture(), prepared = f.prepare();
  f.call('asset.decide', { ...f.scope, intentId: f.intent.intentId, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest });
  f.now(f.grant.publishNotAfterMs + 1);
  const incarnation = randomUUID(), lease = { ...f.scope, gatewayId: 'asset-gateway', incarnation, serviceEpoch: 1, gatewayNotAfterMs: f.current() + 1000 };
  f.call('asset.gateway.admit', lease, 'asset-decision');
  assert.throws(() => f.call('asset.gateway.admit', { ...lease, gatewayNotAfterMs: lease.gatewayNotAfterMs + 1 }, 'asset-decision'), rejects('ASSET_GATEWAY_LEASE_CONFLICT'));
  const base = { ...f.scope, intentId: f.intent.intentId, incarnation, serviceEpoch: 1, readId: randomUUID(), referenceDigest: digest(f.reference) };
  f.call('asset.read.open', base, 'asset-gateway'); f.now(lease.gatewayNotAfterMs);
  assert.throws(() => f.call('asset.read.consume', { ...base, sequence: 0, offset: 0, length: 4 }, 'asset-gateway'), rejects('ASSET_GATEWAY_LEASE_EXPIRED'));
  const { referenceDigest, ...close } = base;
  assert.equal(f.call('asset.read.close', close, 'asset-gateway').state, 'CLOSED');
});

test('legacy pending roots cannot acquire an implicit deadline and legacy committed binding stays version one', () => {
  const f = fixture(), record = f.state().assets.intents[f.intent.intentId];
  delete record.publishNotAfterMs; delete f.state().assets.decisions[f.grant.decisionId].binding.publishNotAfterMs;
  assert.throws(() => f.call('asset.bind', { ...f.scope, intentId: f.intent.intentId, reference: f.reference }), rejects('ASSET_PUBLICATION_POLICY_REQUIRED'));
  assert.equal(f.call('asset.lookup', { ...f.scope, intentId: f.intent.intentId }).state, 'REGISTERED');
  assert.equal(f.call('asset.decide', { ...f.scope, intentId: f.intent.intentId, terminal: 'CANCELLED', prepareId: null, projectionDigest: null }).state, 'CANCELLED');
  const old = { ...record, reference: f.reference, prepareId: randomUUID(), state: 'COMMITTED' };
  const binding = projectionBinding(old);
  assert.equal(binding.version, 1); assert.equal(Object.hasOwn(binding, 'publishNotAfterMs'), false);
});

test('the actual Root rejects late publication despite a stale Witness clock and retains the original commit receipt', async () => {
  const now = Date.now();
  const env = await createAssetEnvironment(randomUUID(), { witnessClock: () => now });
  try {
    const { scope, assetClients: clients } = env;
    const deadline = Date.now() + 500;
    const grant = { ...scope, decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64), size: 4,
      purpose: 'new-private-asset', storage: { bucket: 'test-1234567890', region: 'ap-chengdu', keyPrefix: 'private/' }, publishNotAfterMs: deadline };
    await clients.decision.call('asset.authorize', grant);
    const record = await clients.business.call('asset.register', { ...scope, decisionId: grant.decisionId });
    await clients.business.call('asset.bind', { ...scope, intentId: record.intentId, reference: { bucket: grant.storage.bucket, region: grant.storage.region,
      key: 'private/object', versionId: 'version-one', sha256: grant.contentHash, size: 4, encryption: 'AES256', keyId: null } });
    const prepared = await clients.business.call('asset.prepare', { ...scope, intentId: record.intentId });
    const head = await env.clients.anchor.call('anchor.head', { realm: env.realm });
    await sleep(Math.max(0, deadline - Date.now()) + 25);
    await assert.rejects(() => clients.business.call('asset.decide', { ...scope, intentId: record.intentId, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest }), rejects('ASSET_PUBLICATION_EXPIRED'));
    assert.deepEqual(await env.clients.anchor.call('anchor.head', { realm: env.realm }), head);
    assert.equal((await clients.business.call('asset.lookup', { ...scope, intentId: record.intentId })).state, 'PREPARED');
    assert.equal((await clients.business.call('asset.decide', { ...scope, intentId: record.intentId, terminal: 'CANCELLED', prepareId: null, projectionDigest: null })).state, 'CANCELLED');
  } finally { await env.close(); }
});

test('a Root accepted commit remains a fact after publication cutoff and read lease cutoff is enforced by Root', async () => {
  const frozen = Date.now();
  const env = await createAssetEnvironment(randomUUID(), { witnessClock: () => frozen });
  try {
    const { scope, assetClients: clients } = env;
    const publishNotAfterMs = Date.now() + 500;
    await clients.decision.call('asset.authorize', { ...scope, decisionId: '11111111-1111-4111-8111-111111111111', semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64),
      size: 4, purpose: 'new-private-asset', storage: { bucket: 'test-1234567890', region: 'ap-chengdu', keyPrefix: 'private/' }, publishNotAfterMs });
    const registered = await clients.business.call('asset.register', { ...scope, decisionId: '11111111-1111-4111-8111-111111111111' });
    const reference = { bucket: 'test-1234567890', region: 'ap-chengdu', key: 'private/object', versionId: 'version-one', sha256: 'b'.repeat(64), size: 4, encryption: 'AES256', keyId: null };
    await clients.business.call('asset.bind', { ...scope, intentId: registered.intentId, reference });
    const prepared = await clients.business.call('asset.prepare', { ...scope, intentId: registered.intentId }), commandId = randomUUID();
    const commit = { ...scope, intentId: registered.intentId, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest };
    const accepted = await clients.business.call('asset.decide', commit, commandId);
    assert.ok(accepted.acceptance.value.acceptedAtMs < publishNotAfterMs);
    await sleep(Math.max(0, publishNotAfterMs - Date.now()) + 10);
    const replay = await clients.business.call('asset.decide', commit, commandId);
    assert.deepEqual(replay.acceptance, accepted.acceptance);
    const incarnation = randomUUID(), gatewayNotAfterMs = Date.now() + 500;
    await clients.decision.call('asset.gateway.admit', { ...scope, gatewayId: 'target', incarnation, serviceEpoch: 1, gatewayNotAfterMs });
    const base = { ...scope, intentId: registered.intentId, readId: randomUUID(), incarnation, serviceEpoch: 1, referenceDigest: digest(reference) };
    await clients.gateway.call('asset.read.open', base);
    const command = { ...base, sequence: 0, offset: 0, length: 2 }, consumedId = randomUUID();
    const consumed = await clients.gateway.call('asset.read.consume', command, consumedId);
    assert.equal(consumed.release, true);
    verifyAssetRequestAcceptance(consumed.acceptance, { realm: env.realm, commandKey: digest([env.realm, 'target', 'asset.read.consume', consumedId]),
      requestHash: digest({ action: 'asset.read.consume', body: command }), notAfterMs: gatewayNotAfterMs }, env.configs.witness.rootTrust);
    const head = await env.clients.anchor.call('anchor.head', { realm: env.realm });
    await sleep(Math.max(0, gatewayNotAfterMs - Date.now()) + 10);
    await assert.rejects(() => clients.gateway.call('asset.read.consume', { ...base, sequence: 1, offset: 2, length: 2 }), rejects('ASSET_GATEWAY_LEASE_EXPIRED'));
    assert.deepEqual(await env.clients.anchor.call('anchor.head', { realm: env.realm }), head);
    const { referenceDigest, ...close } = base;
    assert.equal((await clients.gateway.call('asset.read.close', close)).state, 'CLOSED');
  } finally { await env.close(); }
});
