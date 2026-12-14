import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { emptyState } from '../services/recovery-witness/model.mjs';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';
import { cosObjectSessionPolicy } from '../packages/recovery-witness/cos-policy.mjs';
import { digest } from '../packages/recovery-witness/protocol.mjs';

const code = expected => error => error.code === expected;
function fixture() {
  let state = emptyState(), now = Date.now();
  const scope = { realm: randomUUID(), owner: randomUUID() };
  const authorization = { accountRevision: 1, generation: randomUUID(), credentialRevision: 1 };
  const access = { ...authorization, sessionId: randomUUID(), permissionRevision: 1 };
  const roles = { business: ['asset-business'], gateway: ['asset-gateway'], decision: ['asset-decision'] };
  const act = (action, body, actor = 'business') => {
    const next = evolveAsset(state, action, { ...scope, ...body }, { id: actor, owner: scope.owner, roles: roles[actor] }, false, { nowMs: now });
    state = next.state; return next.result;
  };
  act('asset.account.admit', { expectedRevision: 0, revision: 1, generation: authorization.generation, credentialRevision: 1 }, 'decision');
  act('asset.session.admit', { access, notAfterMs: now + 3000000 }, 'decision');
  const grant = { decisionId: randomUUID(), semanticSlot: randomUUID(), requestHash: 'a'.repeat(64), contentHash: 'b'.repeat(64), size: 8,
    purpose: 'new-private-asset', storage: { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: scope.owner + '/' },
    authorization, publishNotAfterMs: now + 2500000 };
  act('asset.authorize', grant, 'decision');
  const record = act('asset.register', { decisionId: grant.decisionId, access, requireAuthorization: true });
  const base = cosObjectSessionPolicy({ bucket: grant.storage.bucket, region: grant.storage.region, prefix: grant.storage.keyPrefix });
  const policy = { version: base.version, statement: [
    { ...base.statement[0], action: base.statement[0].action.filter(action => action !== 'name/cos:DeleteObject') }, base.statement[2],
  ] };
  const credentialScope = { ...scope, intentId: record.intentId, kind: 'publication', ...grant.storage,
    businessNotAfterMs: grant.publishNotAfterMs };
  const material = { intentId: record.intentId, access, kind: 'publication',
    scopeHash: digest({ scope: credentialScope, policy }), policyHash: digest(policy) };
  const admitIssuer = (incarnation = randomUUID(), actor = 'business') => {
    act('asset.issuer.admit', { issuerId: actor, incarnation, serviceEpoch: 1, notAfterMs: now + 3000000 }, 'decision');
    return incarnation;
  };
  const incarnation = admitIssuer();
  const dispatch = (extra = {}) => act('asset.credential.dispatch', { ...material, issuerIncarnation: incarnation,
    issueId: randomUUID(), requestedAtMs: now, durationSeconds: 900, ...extra });
  const observe = issue => act('asset.credential.observe', { issueId: issue.issueId, scopeHash: issue.scopeHash,
    expiresAtMs: now + 900000, credentialHash: 'c'.repeat(64) });
  return { act, access, grant, record, material, incarnation, admitIssuer, dispatch, observe, policy, scope,
    now: () => now, advance: value => { now += value; } };
}

test('unresolved issuance is durable and only an explicit independent abandonment permits a new issue', () => {
  const f = fixture(), first = f.dispatch();
  assert.equal(first.send, true); assert.equal(first.issue.state, 'DISPATCHED');
  const retry = f.dispatch();
  assert.equal(retry.send, false); assert.equal(retry.issue.issueId, first.issue.issueId);
  const body = { issueId: first.issue.issueId, scopeHash: first.issue.scopeHash, reason: 'EXPLICIT_RECONCILIATION' };
  assert.throws(() => f.act('asset.credential.abandon', body), code('ASSET_PRINCIPAL_SCOPE'));
  assert.equal(f.act('asset.credential.abandon', body, 'decision').issue.state, 'ABANDONED');
  assert.throws(() => f.observe(first.issue), code('ASSET_CREDENTIAL_ISSUE_STATE'));
  const next = f.dispatch(); assert.equal(next.send, true); assert.notEqual(next.issue.issueId, first.issue.issueId);
});

test('success metadata is immutable and refresh preserves the original business cutoff', () => {
  const f = fixture(), first = f.dispatch(), observed = f.observe(first.issue);
  assert.equal(observed.issue.state, 'SUCCEEDED');
  assert.equal(f.dispatch().send, false);
  assert.throws(() => f.act('asset.credential.observe', { issueId: first.issue.issueId, scopeHash: first.issue.scopeHash,
    expiresAtMs: f.now() + 900000, credentialHash: 'd'.repeat(64) }), code('ASSET_CREDENTIAL_OBSERVATION_CONFLICT'));
  f.advance(840000);
  const refreshed = f.dispatch(); assert.equal(refreshed.send, true);
  assert.equal(refreshed.issue.scopeHash, first.issue.scopeHash);
  assert.equal(f.act('asset.lookup', { intentId: f.record.intentId, access: f.access }).publishNotAfterMs, f.grant.publishNotAfterMs);
});

test('new issuer incarnations fence old processes and cannot automatically clear an unresolved issue', () => {
  const f = fixture(), first = f.dispatch(), nextIncarnation = f.admitIssuer();
  assert.throws(() => f.act('asset.issuer.open', { incarnation: f.incarnation }), code('ASSET_ISSUER_FENCED'));
  const retry = f.dispatch({ issuerIncarnation: nextIncarnation, replaceKnownSuccess: true });
  assert.equal(retry.send, false); assert.equal(retry.issue.issueId, first.issue.issueId);
  assert.throws(() => f.admitIssuer(f.incarnation), code('ASSET_ISSUER_FENCED'));
});

test('cache-loss replacement requires a newly admitted issuer and a known successful predecessor', () => {
  const f = fixture(), first = f.dispatch(); f.observe(first.issue);
  assert.equal(f.dispatch({ replaceKnownSuccess: true }).send, false);
  const incarnation = f.admitIssuer();
  const replaced = f.dispatch({ issuerIncarnation: incarnation, replaceKnownSuccess: true });
  assert.equal(replaced.send, true); assert.notEqual(replaced.issue.issueId, first.issue.issueId);
  const status = f.act('asset.credential.status', { issuerIncarnation: incarnation });
  assert.equal(status.issues.length, 2); assert.equal(status.issuer.active, true);
});

test('Root derives the allowed policy and rejects changed scope, clock and expiry claims', () => {
  const f = fixture();
  assert.throws(() => f.dispatch({ policyHash: 'f'.repeat(64) }), code('ASSET_CREDENTIAL_SCOPE_CONFLICT'));
  assert.throws(() => f.dispatch({ scopeHash: 'f'.repeat(64) }), code('ASSET_CREDENTIAL_SCOPE_CONFLICT'));
  assert.throws(() => f.dispatch({ requestedAtMs: f.now() + 120001 }), code('ASSET_CREDENTIAL_CLOCK_SKEW'));
  const issue = f.dispatch().issue;
  assert.throws(() => f.act('asset.credential.observe', { issueId: issue.issueId, scopeHash: issue.scopeHash,
    expiresAtMs: f.now() + 1020001, credentialHash: 'c'.repeat(64) }), code('ASSET_CREDENTIAL_EXPIRY_INVALID'));
  f.act('asset.session.revoke', { sessionId: f.access.sessionId });
  assert.throws(() => f.dispatch(), code('ASSET_SESSION_REVOKED'));
});
