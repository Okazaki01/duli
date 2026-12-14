import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';
import { digest } from '../packages/recovery-witness/protocol.mjs';

function fixture() {
  let state = emptyState();
  const realm = randomUUID(), owner = randomUUID(), semanticSlot = randomUUID();
  const scope = { realm, owner }, storage = { bucket: 'test-1234567890', region: 'ap-chengdu', keyPrefix: owner + '/' };
  const principals = Object.fromEntries(['asset-decision', 'asset-coordinator', 'asset-business', 'asset-gateway'].map(role => [role, { id: role, owner, roles: [role] }]));
  const authorize = { ...scope, decisionId: randomUUID(), semanticSlot, requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64), size: 4, purpose: 'new-private-asset', publishNotAfterMs: Date.now() + 3600000, storage };
  const ref = { bucket: storage.bucket, region: storage.region, key: storage.keyPrefix + 'one', versionId: 'version-one', sha256: authorize.contentHash, size: 4, encryption: 'AES256', keyId: null };
  function call(action, body, role = 'asset-coordinator', replay = false) {
    const next = evolveAsset(state, action, body, principals[role], replay); state = next.state; return next.result;
  }
  function create(binding = authorize) {
    call('asset.authorize', binding, 'asset-decision'); return call('asset.register', { ...scope, decisionId: binding.decisionId });
  }
  function prepare(record) {
    call('asset.bind', { ...scope, intentId: record.intentId, reference: ref });
    return call('asset.prepare', { ...scope, intentId: record.intentId }, 'asset-business');
  }
  function decide(record, terminal = 'COMMITTED') {
    return call('asset.decide', { ...scope, intentId: record.intentId, terminal, prepareId: terminal === 'COMMITTED' ? record.prepareId : null,
      projectionDigest: terminal === 'COMMITTED' ? record.projectionDigest : null }, terminal === 'COMMITTED' ? 'asset-business' : 'asset-coordinator');
  }
  return { scope, storage, principals, authorize, ref, call, create, prepare, decide, state: () => state,
    fence() { state.serviceEpoch++; } };
}
const rejected = (action, code) => assert.throws(action, error => error.code === code);

test('an independently registered semantic slot yields one intent before either clone chooses its command ID', () => {
  const f = fixture(), first = f.create();
  const second = f.call('asset.register', { ...f.scope, decisionId: f.authorize.decisionId });
  assert.equal(first.intentId, second.intentId);
  rejected(() => f.call('asset.authorize', { ...f.authorize, decisionId: randomUUID() }, 'asset-decision'), 'ASSET_SLOT_RESERVED');
  rejected(() => f.call('asset.authorize', { ...f.authorize, decisionId: randomUUID(), semanticSlot: randomUUID() }), 'ASSET_PRINCIPAL_SCOPE');
  assert.equal(Object.keys(f.state().assets.intents).length, 1);
});

test('candidate binding fixes exact storage identity and rejects other-owner scope and mutable aliases', () => {
  const f = fixture(), intent = f.create();
  for (const versionId of ['', 'null', 'latest']) rejected(() => f.call('asset.bind', { ...f.scope, intentId: intent.intentId, reference: { ...f.ref, versionId } }), 'ASSET_INPUT_INVALID');
  rejected(() => f.call('asset.bind', { ...f.scope, intentId: intent.intentId, reference: { ...f.ref, key: 'another/object' } }), 'ASSET_STORAGE_SCOPE_CONFLICT');
  f.call('asset.bind', { ...f.scope, intentId: intent.intentId, reference: f.ref });
  rejected(() => f.call('asset.bind', { ...f.scope, intentId: intent.intentId, reference: { ...f.ref, versionId: 'another' } }), 'ASSET_CANDIDATE_CONFLICT');
});

test('one exact version cannot be rebound through a different authorized root, even after cancellation', () => {
  const f = fixture(), intent = f.prepare(f.create()); f.decide(intent, 'CANCELLED');
  const next = f.create({ ...f.authorize, decisionId: randomUUID(), semanticSlot: randomUUID() });
  rejected(() => f.call('asset.bind', { ...f.scope, intentId: next.intentId, reference: f.ref }), 'ASSET_VERSION_ALREADY_BOUND');
});

test('prepare IDs and projected asset IDs are allocated once and remain identical for cloned business callers', () => {
  const f = fixture(), prepared = f.prepare(f.create());
  const next = f.call('asset.prepare', { ...f.scope, intentId: prepared.intentId }, 'asset-business');
  assert.equal(next.prepareId, prepared.prepareId); assert.equal(next.projectionDigest, prepared.projectionDigest);
  rejected(() => f.call('asset.prepare', { ...f.scope, intentId: prepared.intentId }), 'ASSET_PRINCIPAL_SCOPE');
  rejected(() => f.call('asset.decide', { ...f.scope, intentId: prepared.intentId, terminal: 'COMMITTED', prepareId: randomUUID(), projectionDigest: prepared.projectionDigest }, 'asset-business'), 'ASSET_PREPARE_CONFLICT');
});

test('commit and cancellation have exactly one irreversible terminal decision in either order', () => {
  for (const winner of ['COMMITTED', 'CANCELLED']) {
    const f = fixture(), prepared = f.prepare(f.create());
    assert.equal(f.decide(prepared, winner).state, winner);
    rejected(() => f.decide(prepared, winner === 'COMMITTED' ? 'CANCELLED' : 'COMMITTED'), 'ASSET_TERMINAL_CONFLICT');
    assert.equal(f.decide(prepared, winner).state, winner);
  }
});

test('cancellation before a payload exists preserves a terminal root and denies late binding', () => {
  const f = fixture(), intent = f.create(); f.decide(intent, 'CANCELLED');
  rejected(() => f.prepare(intent), 'ASSET_CANCELLED');
  assert.equal(f.call('asset.register', { ...f.scope, decisionId: f.authorize.decisionId }).state, 'CANCELLED');
});

test('chunk consumption releases once while replay and a different command cannot release the accepted block again', () => {
  const f = fixture(), committed = f.decide(f.prepare(f.create()));
  const incarnation = randomUUID(), readId = randomUUID(), base = { ...f.scope, intentId: committed.intentId, readId, incarnation, serviceEpoch: 1, referenceDigest: digest(f.ref) };
  f.call('asset.gateway.admit', { ...f.scope, gatewayId: 'asset-gateway', incarnation, serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 600000 }, 'asset-decision');
  f.call('asset.gateway.open', { ...f.scope, incarnation }, 'asset-gateway');
  f.call('asset.read.open', base, 'asset-gateway');
  const chunk = { ...base, sequence: 0, offset: 0, length: 2 };
  assert.equal(f.call('asset.read.consume', chunk, 'asset-gateway').release, true);
  assert.equal(f.call('asset.read.consume', chunk, 'asset-gateway', true).release, false);
  assert.equal(f.call('asset.read.consume', chunk, 'asset-gateway').release, false);
  assert.equal(f.call('asset.read.consume', { ...base, sequence: 1, offset: 2, length: 2 }, 'asset-gateway').release, true);
  rejected(() => f.call('asset.read.consume', { ...base, sequence: 2, offset: 4, length: 1 }, 'asset-gateway'), 'ASSET_CHUNK_FENCED');
});

test('a fresh gateway fences its predecessor and control cannot re-admit a retired incarnation', () => {
  const f = fixture(); f.create();
  const old = randomUUID(), next = randomUUID();
  const admit = incarnation => ({ ...f.scope, gatewayId: 'asset-gateway', incarnation, serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 600000 });
  f.call('asset.gateway.admit', admit(old), 'asset-decision'); f.call('asset.gateway.admit', admit(next), 'asset-decision');
  rejected(() => f.call('asset.gateway.open', { ...f.scope, incarnation: old }, 'asset-gateway'), 'ASSET_GATEWAY_FENCED');
  rejected(() => f.call('asset.gateway.admit', admit(old), 'asset-decision'), 'ASSET_GATEWAY_FENCED');
  rejected(() => f.call('asset.gateway.admit', admit(next), 'asset-gateway'), 'ASSET_PRINCIPAL_SCOPE');
});

test('a witness boot epoch fences old gateway permission and requires a new independent admission', () => {
  const f = fixture(); f.create(); const incarnation = randomUUID();
  f.call('asset.gateway.admit', { ...f.scope, gatewayId: 'asset-gateway', incarnation, serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 600000 }, 'asset-decision');
  f.fence();
  rejected(() => f.call('asset.gateway.open', { ...f.scope, incarnation }, 'asset-gateway'), 'ASSET_GATEWAY_FENCED');
  rejected(() => f.call('asset.gateway.admit', { ...f.scope, gatewayId: 'asset-gateway', incarnation, serviceEpoch: 1, gatewayNotAfterMs: Date.now() + 600000 }, 'asset-decision'), 'ASSET_SERVICE_FENCED');
  rejected(() => f.call('asset.gateway.admit', { ...f.scope, gatewayId: 'asset-gateway', incarnation, serviceEpoch: 2, gatewayNotAfterMs: Date.now() + 600000 }, 'asset-decision'), 'ASSET_GATEWAY_FENCED');
});
