import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { projectionBinding, referenceDigest } from '../packages/recovery-witness/asset-publication.mjs';
import { digest } from '../packages/recovery-witness/protocol.mjs';
import { verifyAssetRequestAcceptance } from '../packages/recovery-witness/asset-acceptance.mjs';
import { createAssetEnvironment } from './fixtures/asset-publication-environment.mjs';

const code = expected => error => error.code === expected;
function fixture() {
  let state = emptyState(), now = Date.now();
  const scope = { realm: randomUUID(), owner: randomUUID() };
  const authorization = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1 };
  const access = { ...authorization, sessionId: randomUUID(), permissionRevision: 1 };
  const act = (action, body, decision = false) => {
    const next = evolveAsset(state, action, { ...scope, ...body }, { id: decision ? 'decision' : 'business',
      owner: scope.owner, roles: [decision ? 'asset-decision' : 'asset-business'] }, false, { nowMs: now });
    state = next.state; return next.result;
  };
  act('asset.account.admit', { expectedRevision: 0, revision: 1, generation: authorization.generation, credentialRevision: 1 }, true);
  act('asset.session.admit', { access, notAfterMs: now + 100000 }, true);
  const authorize = (extra = {}) => {
    const body = { decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64), size: 8,
      storage: { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: scope.owner + '/' },
      purpose: 'new-private-asset', authorization, publishNotAfterMs: now + 60000, ...extra };
    act('asset.authorize', body, true); return body;
  };
  const grant = authorize();
  const parent = act('asset.register', { decisionId: grant.decisionId, access, requireAuthorization: true });
  const lookup = { intentId: parent.intentId, access };
  const reference = { bucket: grant.storage.bucket, region: grant.storage.region, key: grant.storage.keyPrefix + parent.intentId,
    versionId: 'immutable-old-version', sha256: grant.contentHash, size: grant.size, encryption: 'AES256', keyId: null };
  act('asset.bind', { ...lookup, reference });
  const prepared = act('asset.prepare', lookup);
  act('asset.decide', { ...lookup, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest });
  act('asset.lifecycle', { ...lookup, expectedRevision: 1, deleted: true });
  const approve = (extra = {}) => {
    const current = state.assets.intents[parent.intentId];
    const body = { intentId: parent.intentId, approvalId: randomUUID(), expectedLifecycleRevision: current.lifecycle.revision,
      referenceDigest: referenceDigest(reference), authorization, notAfterMs: now + 60000, ...extra };
    return act('asset.purge.approve', body, true).purge;
  };
  const dispatch = approval => act('asset.purge.dispatch', { ...lookup, approvalId: approval.approval.approvalId, approvalRevision: approval.approvalRevision });
  const predecessor = approval => ({ intentId: parent.intentId, referenceDigest: referenceDigest(reference), purgeApprovalId: approval.approval.approvalId });
  return { act, authorize, approve, dispatch, predecessor, parent, reference, grant, lookup, access, authorization, scope,
    state: () => state, advance: value => { now += value; }, current: () => now };
}

test('soft restore invalidates an unconsumed purge approval and dispatched purge permanently retires the old version', () => {
  const f = fixture(), first = f.approve();
  f.act('asset.lifecycle', { ...f.lookup, expectedRevision: 2, deleted: false });
  assert.throws(() => f.dispatch(first), code('ASSET_PURGE_APPROVAL_CONFLICT'));
  f.act('asset.lifecycle', { ...f.lookup, expectedRevision: 3, deleted: true });
  const second = f.approve();
  assert.equal(second.approvalRevision, 2);
  assert.deepEqual(second.previousApprovalIds, [first.approval.approvalId]);
  assert.throws(() => f.approve({ approvalId: first.approval.approvalId }), code('ASSET_PURGE_APPROVAL_RETIRED'));
  const accepted = f.dispatch(second); assert.equal(accepted.send, true);
  assert.equal(accepted.purge.dispatch.spec.versionId, f.reference.versionId);
  assert.equal(f.dispatch(second).send, false);
  const current = f.act('asset.lookup', f.lookup);
  assert.throws(() => f.act('asset.lifecycle', { ...f.lookup, expectedRevision: current.lifecycle.revision, deleted: false }), code('ASSET_PERMANENTLY_RETIRED'));
  assert.equal(current.state, 'COMMITTED'); assert.deepEqual(current.reference, f.reference);
});

test('purge approvals reject wrong references, expired authority and client-controlled deletion specifications', () => {
  const f = fixture();
  assert.throws(() => f.approve({ referenceDigest: 'f'.repeat(64) }), code('ASSET_PURGE_APPROVAL_CONFLICT'));
  assert.throws(() => f.approve({ notAfterMs: f.current() - 1 }), code('ASSET_PURGE_APPROVAL_EXPIRED'));
  const approval = f.approve();
  assert.throws(() => f.act('asset.purge.dispatch', { ...f.lookup, approvalId: approval.approval.approvalId,
    approvalRevision: approval.approvalRevision, versionId: 'client-version' }), code('ASSET_INPUT_INVALID'));
  f.advance(60001);
  assert.throws(() => f.dispatch(approval), code('ASSET_PURGE_APPROVAL_EXPIRED'));
});

test('trusted absence observations may arrive after account fencing without resurrecting the original publication', () => {
  const f = fixture(), approval = f.approve(), sent = f.dispatch(approval);
  f.act('asset.account.fence', {}); f.advance(120000);
  const body = { ...f.lookup, approvalId: approval.approval.approvalId, approvalRevision: approval.approvalRevision,
    dispatchHash: sent.purge.dispatch.requestHash, outcome: 'ABSENT', evidenceHash: 'c'.repeat(64) };
  assert.throws(() => f.act('asset.purge.observe', { ...body, dispatchHash: 'd'.repeat(64) }), code('ASSET_PURGE_DISPATCH_REQUIRED'));
  assert.equal(f.act('asset.purge.observe', body).purge.observed.outcome, 'ABSENT');
  const parent = f.state().assets.intents[f.parent.intentId];
  assert.equal(parent.lifecycle.deleted, true); assert.equal(parent.state, 'COMMITTED');
});

test('recovery reserves one successor and a cancelled attempt cannot publish after a replacement decision', () => {
  const f = fixture(), approval = f.approve(); f.dispatch(approval);
  const predecessor = f.predecessor(approval);
  assert.throws(() => f.authorize({ predecessor, size: 9 }), code('ASSET_PREDECESSOR_CONFLICT'));
  assert.throws(() => f.authorize({ predecessor: { ...predecessor, referenceDigest: 'e'.repeat(64) } }), code('ASSET_PREDECESSOR_CONFLICT'));
  const first = f.authorize({ predecessor });
  assert.throws(() => f.authorize({ predecessor }), code('ASSET_RECOVERY_RESERVED'));
  const child = f.act('asset.register', { decisionId: first.decisionId, access: f.access, requireAuthorization: true, requirePredecessor: f.parent.intentId });
  assert.notEqual(child.intentId, f.parent.intentId);
  const childScope = { intentId: child.intentId, access: f.access };
  f.act('asset.decide', { ...childScope, terminal: 'CANCELLED', prepareId: null, projectionDigest: null });
  const replacement = f.authorize({ predecessor });
  assert.notEqual(replacement.decisionId, first.decisionId);
  assert.throws(() => f.act('asset.bind', { ...childScope, reference: { ...f.reference, key: child.storage.keyPrefix + child.intentId } }), code('ASSET_CANCELLED'));
});

test('expired recovery decisions without an allocated intent can be retired without reopening their grant', () => {
  const f = fixture(), approval = f.approve(); f.dispatch(approval);
  const predecessor = f.predecessor(approval), expired = f.authorize({ predecessor });
  f.advance(60001);
  const fresh = f.authorize({ predecessor });
  assert.ok(fresh.decisionId);
  assert.throws(() => f.act('asset.register', { decisionId: expired.decisionId, access: f.access, requirePredecessor: f.parent.intentId }), code('ASSET_RECOVERY_RETIRED'));
});

test('new recovery publication keeps the immutable predecessor in v4 projection and a distinct key', () => {
  const f = fixture(), approval = f.approve(); f.dispatch(approval);
  const predecessor = f.predecessor(approval), grant = f.authorize({ predecessor });
  const child = f.act('asset.register', { decisionId: grant.decisionId, access: f.access, requireAuthorization: true, requirePredecessor: f.parent.intentId });
  const lookup = { intentId: child.intentId, access: f.access };
  const reference = { ...f.reference, key: child.storage.keyPrefix + child.intentId + '/payload.bin', versionId: 'new-exact-version' };
  f.act('asset.bind', { ...lookup, reference });
  const prepared = f.act('asset.prepare', lookup);
  const committed = f.act('asset.decide', { ...lookup, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest });
  assert.equal(projectionBinding(committed).version, 4);
  assert.deepEqual(projectionBinding(committed).predecessor, predecessor);
  assert.notEqual(committed.reference.key, f.reference.key);
  const ordinary = f.authorize();
  assert.throws(() => f.act('asset.register', { decisionId: ordinary.decisionId, access: f.access, requirePredecessor: f.parent.intentId }), code('ASSET_PREDECESSOR_CONFLICT'));
  assert.equal(f.state().assets.decisions[ordinary.decisionId].intentId, null);
});

test('actual Root serializes purge and soft restore and signs only the fixed original VersionId', async () => {
  const env = await createAssetEnvironment();
  try {
    const { scope, assetClients: clients } = env;
    const authorization = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1 };
    const access = { ...authorization, sessionId: randomUUID(), permissionRevision: 1 };
    await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation: authorization.generation, credentialRevision: 1 });
    await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: Date.now() + 60000 });
    const decisionId = randomUUID(), storage = { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: scope.owner + '/' };
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64),
      size: 8, purpose: 'new-private-asset', storage, authorization, publishNotAfterMs: Date.now() + 60000 });
    const registered = await clients.business.call('asset.register', { ...scope, decisionId, access, requireAuthorization: true });
    const lookup = { ...scope, access, intentId: registered.intentId };
    const reference = { bucket: storage.bucket, region: storage.region, key: storage.keyPrefix + registered.intentId,
      versionId: 'fixed-version', sha256: 'b'.repeat(64), size: 8, encryption: 'AES256', keyId: null };
    await clients.business.call('asset.bind', { ...lookup, reference });
    const prepared = await clients.business.call('asset.prepare', lookup);
    await clients.business.call('asset.decide', { ...lookup, terminal: 'COMMITTED', prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest });
    await clients.business.call('asset.lifecycle', { ...lookup, expectedRevision: 1, deleted: true });
    const approvalId = randomUUID(), notAfterMs = Date.now() + 60000;
    const approved = await clients.decision.call('asset.purge.approve', { ...scope, intentId: registered.intentId, approvalId,
      expectedLifecycleRevision: 2, referenceDigest: referenceDigest(reference), authorization, notAfterMs });
    const body = { ...lookup, approvalId, approvalRevision: approved.purge.approvalRevision }, commandId = randomUUID();
    const sent = await clients.business.call('asset.purge.dispatch', body, commandId);
    assert.equal(sent.send, true); assert.equal(sent.purge.dispatch.spec.versionId, 'fixed-version');
    verifyAssetRequestAcceptance(sent.acceptance, { realm: scope.realm,
      commandKey: digest([scope.realm, env.configs.recoveredClient.principal, 'asset.purge.dispatch', commandId]),
      requestHash: digest({ action: 'asset.purge.dispatch', body }), notAfterMs }, env.configs.witness.rootTrust);
    assert.equal((await clients.business.call('asset.purge.dispatch', body, commandId)).send, false);
    await assert.rejects(() => clients.business.call('asset.lifecycle', { ...lookup, expectedRevision: 3, deleted: false }), code('ASSET_PERMANENTLY_RETIRED'));
  } finally { await env.dispose(); }
});
