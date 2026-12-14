import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { digest } from '../packages/recovery-witness/protocol.mjs';
import { verifyAssetRequestAcceptance } from '../packages/recovery-witness/asset-acceptance.mjs';
import { createAssetEnvironment } from './fixtures/asset-publication-environment.mjs';

const PART = 8 * 1024 * 1024;
const code = expected => error => error.code === expected;
function fixture(size = PART + 3) {
  let state = emptyState(), now = Date.now();
  const scope = { realm: randomUUID(), owner: randomUUID() };
  const stamp = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1 };
  const access = { ...stamp, sessionId: randomUUID(), permissionRevision: 1 };
  const actor = { id: 'business', owner: scope.owner, roles: ['asset-business'] };
  const act = (action, input, decision = false, replay = false) => {
    const next = evolveAsset(state, action, { ...scope, ...input }, decision ? { ...actor, id: 'decision', roles: ['asset-decision'] } : actor,
      replay, { nowMs: now });
    state = next.state; return next.result;
  };
  act('asset.account.admit', { expectedRevision: 0, revision: 1, generation: stamp.generation, credentialRevision: 1 }, true);
  act('asset.session.admit', { access, notAfterMs: now + 100000 }, true);
  const grant = { decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64),
    size, purpose: 'new-private-asset', storage: { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: scope.owner + '/' },
    publishNotAfterMs: now + 60000, authorization: stamp };
  act('asset.authorize', grant, true);
  const record = act('asset.register', { decisionId: grant.decisionId, access, requireAuthorization: true });
  const lookup = { intentId: record.intentId, access };
  const dispatch = input => act('asset.upload.dispatch', { ...lookup, ...input });
  const observe = (step, result, partNumber) => {
    const key = step === 'part' ? 'part:' + partNumber : step;
    const slot = state.assets.intents[record.intentId].upload.slots[key];
    return act('asset.upload.observe', { ...lookup, step, ...(partNumber ? { partNumber } : {}), dispatchHash: slot.requestHash, result });
  };
  return { scope, stamp, access, grant, record, lookup, act, dispatch, observe, state: () => state, advance: value => { now += value; } };
}

test('semantic upload steps cannot reacquire a send permit with a new command identity', () => {
  const f = fixture();
  const first = f.dispatch({ step: 'allocate' });
  assert.equal(first.send, true); assert.equal(first.release, true);
  assert.equal(first.upload.key, f.grant.storage.keyPrefix + f.record.intentId + '/payload.bin');
  assert.equal(f.dispatch({ step: 'allocate' }).send, false);
  f.observe('allocate', { uploadId: 'synthetic-upload' });
  const part = { step: 'part', partNumber: 1, size: PART, sha256: 'c'.repeat(64) };
  assert.equal(f.dispatch(part).send, true);
  assert.equal(f.dispatch(part).send, false);
  assert.throws(() => f.dispatch({ ...part, sha256: 'd'.repeat(64) }), code('ASSET_UPLOAD_STEP_CONFLICT'));
  assert.throws(() => f.dispatch({ step: 'part', partNumber: 2, size: 4, sha256: 'd'.repeat(64) }), code('ASSET_UPLOAD_PART_INVALID'));
  assert.throws(() => f.dispatch({ step: 'part', partNumber: 3, size: 3, sha256: 'd'.repeat(64) }), code('ASSET_UPLOAD_PART_INVALID'));
});

test('complete uses only the Root observed ordered parts and fixes the candidate version', () => {
  const f = fixture(); f.dispatch({ step: 'allocate' }); f.observe('allocate', { uploadId: 'synthetic-upload' });
  assert.throws(() => f.dispatch({ step: 'complete' }), code('ASSET_UPLOAD_PARTS_INCOMPLETE'));
  for (const [partNumber, size, etag] of [[1, PART, 'etag-one'], [2, 3, 'etag-two']]) {
    f.dispatch({ step: 'part', partNumber, size, sha256: 'c'.repeat(64) });
    f.observe('part', { etag, size }, partNumber);
  }
  const completed = f.dispatch({ step: 'complete' });
  assert.equal(completed.send, true);
  assert.deepEqual(completed.upload.slots.complete.spec.parts, [
    { partNumber: 1, size: PART, etag: 'etag-one' }, { partNumber: 2, size: 3, etag: 'etag-two' },
  ]);
  assert.equal(f.dispatch({ step: 'complete' }).send, false);
  const reference = { bucket: f.grant.storage.bucket, region: f.grant.storage.region, key: completed.upload.key,
    versionId: 'exact-version', size: f.grant.size, sha256: f.grant.contentHash, encryption: 'AES256', keyId: null };
  assert.throws(() => f.act('asset.bind', { ...f.lookup, reference }), code('ASSET_UPLOAD_COMPLETE_REQUIRED'));
  assert.throws(() => f.observe('complete', { reference: { ...reference, key: f.grant.storage.keyPrefix + 'other' } }), code('ASSET_UPLOAD_OBSERVATION_INVALID'));
  f.observe('complete', { reference });
  assert.throws(() => f.observe('complete', { reference: { ...reference, versionId: 'another-version' } }), code('ASSET_UPLOAD_OBSERVATION_CONFLICT'));
  assert.throws(() => f.act('asset.bind', { ...f.lookup, reference: { ...reference, versionId: 'another-version' } }), code('ASSET_CANDIDATE_CONFLICT'));
  assert.equal(f.act('asset.bind', { ...f.lookup, reference }).reference.versionId, reference.versionId);
});

test('late trusted observations survive cancellation, deadline and session revocation without reopening dispatch', () => {
  const f = fixture(); f.dispatch({ step: 'allocate' });
  f.act('asset.decide', { ...f.lookup, terminal: 'CANCELLED', prepareId: null, projectionDigest: null });
  f.act('asset.session.revoke', { sessionId: f.access.sessionId }); f.advance(120000);
  const result = f.observe('allocate', { uploadId: 'late-upload' });
  assert.equal(result.upload.slots.allocate.observed.uploadId, 'late-upload');
  assert.equal(f.state().assets.intents[f.record.intentId].state, 'CANCELLED');
  assert.throws(() => f.dispatch({ step: 'part', partNumber: 1, size: PART, sha256: 'c'.repeat(64) }), code('ASSET_SESSION_REVOKED'));
});

test('old pending authorization and expired grants cannot dispatch, while allocation metadata remains inspectable', () => {
  const f = fixture(); f.dispatch({ step: 'allocate' }); f.observe('allocate', { uploadId: 'synthetic-upload' });
  const access = { ...f.access, accountRevision: 2, generation: randomUUID(), sessionId: randomUUID() };
  f.act('asset.account.admit', { expectedRevision: 1, revision: 2, generation: access.generation, credentialRevision: 1 }, true);
  f.act('asset.session.admit', { access, notAfterMs: Date.now() + 100000 }, true);
  assert.throws(() => f.act('asset.upload.dispatch', { ...f.lookup, access, step: 'part', partNumber: 1, size: PART, sha256: 'c'.repeat(64) }), code('ASSET_PUBLICATION_AUTHORITY_CHANGED'));
  assert.equal(f.act('asset.upload.lookup', { ...f.lookup, access }).upload.slots.allocate.observed.uploadId, 'synthetic-upload');
  const expired = fixture(); expired.advance(60001);
  assert.throws(() => expired.dispatch({ step: 'allocate' }), code('ASSET_PUBLICATION_EXPIRED'));
});

test('an observation must reference the original dispatched material hash', () => {
  const f = fixture(512 * 1024 * 1024);
  const allocated = f.dispatch({ step: 'allocate' }); assert.equal(allocated.upload.partsTotal, 64);
  assert.throws(() => f.act('asset.upload.observe', { ...f.lookup, step: 'allocate', dispatchHash: 'f'.repeat(64), result: { uploadId: 'wrong-slot' } }), code('ASSET_UPLOAD_DISPATCH_REQUIRED'));
  assert.throws(() => f.dispatch({ step: 'allocate', key: 'client-supplied-key' }), code('ASSET_INPUT_INVALID'));
});

test('real Root signs a fresh permit and replay never grants another send', async () => {
  const env = await createAssetEnvironment();
  try {
    const { scope, assetClients: clients } = env;
    const stamp = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1 };
    const access = { ...stamp, sessionId: randomUUID(), permissionRevision: 1 };
    await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation: stamp.generation, credentialRevision: 1 });
    await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: Date.now() + 60000 });
    const grant = { ...scope, decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64),
      size: 8, purpose: 'new-private-asset', storage: { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: scope.owner + '/' },
      publishNotAfterMs: Date.now() + 60000, authorization: stamp };
    await clients.decision.call('asset.authorize', grant);
    const record = await clients.business.call('asset.register', { ...scope, decisionId: grant.decisionId, access, requireAuthorization: true });
    const body = { ...scope, intentId: record.intentId, access, step: 'allocate' }, commandId = randomUUID();
    const first = await clients.business.call('asset.upload.dispatch', body, commandId);
    assert.equal(first.send, true);
    const verified = verifyAssetRequestAcceptance(first.acceptance, { realm: scope.realm,
      commandKey: digest([scope.realm, env.configs.recoveredClient.principal, 'asset.upload.dispatch', commandId]),
      requestHash: digest({ action: 'asset.upload.dispatch', body }), notAfterMs: grant.publishNotAfterMs }, env.configs.witness.rootTrust);
    assert.ok(verified.acceptedAtMs < grant.publishNotAfterMs);
    const replay = await clients.business.call('asset.upload.dispatch', body, commandId);
    assert.equal(replay.send, false); assert.equal(replay.release, false);
    assert.equal((await clients.business.call('asset.upload.dispatch', body)).send, false);
  } finally { await env.dispose(); }
});
