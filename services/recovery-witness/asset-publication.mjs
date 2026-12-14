import { randomUUID } from 'node:crypto';
import { assetInput, projectionBinding, referenceDigest } from '../../packages/recovery-witness/asset-publication.mjs';
import { ASSET_ACCEPTANCE_POLICY } from '../../packages/recovery-witness/asset-acceptance.mjs';
import { cosObjectSessionPolicy } from '../../packages/recovery-witness/cos-policy.mjs';
import { digest, WitnessError } from '../../packages/recovery-witness/protocol.mjs';

const fail = code => { throw new WitnessError(code); };
function permitted(principal, owner, roles) {
  if (principal.owner !== owner || !roles.some(role => principal.roles.includes(role))) fail('ASSET_PRINCIPAL_SCOPE');
}
function view(record, state) { return { ...record, serviceEpoch: state.serviceEpoch, release: false }; }
function requiredIntent(assets, body, principal, roles) {
  permitted(principal, body.owner, roles);
  const record = assets.intents[body.intentId];
  if (!record || record.owner !== body.owner || record.realm !== body.realm) fail('ASSET_INTENT_NOT_FOUND');
  return record;
}
function gateway(assets, body, principal, state, now, activeLease = true) {
  permitted(principal, body.owner, ['asset-gateway']);
  if (body.serviceEpoch !== undefined && body.serviceEpoch !== state.serviceEpoch) fail('ASSET_SERVICE_FENCED');
  const key = digest([body.realm, body.owner, principal.id]);
  const admitted = assets.gateways[key];
  if (admitted?.incarnation !== body.incarnation || admitted.serviceEpoch !== state.serviceEpoch) fail('ASSET_GATEWAY_FENCED');
  if (activeLease && (!Number.isSafeInteger(admitted.gatewayNotAfterMs) || now >= admitted.gatewayNotAfterMs)) fail('ASSET_GATEWAY_LEASE_EXPIRED');
  return key;
}

export function evolveAsset(original, action, input, principal, replay = false, options = {}) {
  const body = assetInput(action, input);
  const state = structuredClone(original);
  if (state.closed) fail('REALM_CLOSED');
  const assets = state.assets ??= { version: 1, slots: {}, decisions: {}, intents: {}, gateways: {}, reads: {} };
  assets.references ??= {};
  const now = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) fail('ASSET_CLOCK_INVALID');
  const allocate = (kind, id) => {
    const value = options.allocateId ? options.allocateId(kind, id) : randomUUID();
    return assetInput('asset.lookup', { realm: body.realm, owner: body.owner, intentId: value }).intentId;
  };
  const publishWindow = record => {
    if (!Number.isSafeInteger(record.publishNotAfterMs)) fail('ASSET_PUBLICATION_POLICY_REQUIRED');
    if (now >= record.publishNotAfterMs) fail('ASSET_PUBLICATION_EXPIRED');
  };
  const done = (result, readOnly = false) => ({ state, result, readOnly });
  const account = () => assets.accounts?.[body.owner];
  const accountView = value => value ? { revision: value.revision, active: value.active,
    generation: value.generation, credentialRevision: value.credentialRevision, lastFence: value.lastFence ?? null } : null;
  const stampMatches = (stamp, access) => stamp.accountRevision === access.accountRevision &&
    stamp.generation === access.generation && stamp.credentialRevision === access.credentialRevision;
  const checkAccount = access => {
    const current = account();
    if (!access || !current?.active || current.revision !== access.accountRevision ||
      current.generation !== access.generation || current.credentialRevision !== access.credentialRevision)
      fail('ASSET_ACCOUNT_FENCED');
    return current;
  };
  const checkAccess = access => {
    checkAccount(access);
    const session = assets.sessions?.[access.sessionId];
    if (!session || session.owner !== body.owner || session.revoked || digest(session.access) !== digest(access))
      fail('ASSET_SESSION_REVOKED');
    if (now >= session.notAfterMs) fail('ASSET_SESSION_EXPIRED');
    return session;
  };
  const issuerKey = id => digest([body.realm, body.owner, id]);
  const requireIssuer = incarnation => {
    permitted(principal, body.owner, ['asset-business','asset-gateway']);
    const issuer = assets.issuers?.[issuerKey(principal.id)];
    if (!issuer || issuer.incarnation !== incarnation || issuer.serviceEpoch !== state.serviceEpoch) fail('ASSET_ISSUER_FENCED');
    if (now >= issuer.notAfterMs) fail('ASSET_ISSUER_EXPIRED');
    return issuer;
  };
  if (action === 'asset.issuer.admit') {
    permitted(principal, body.owner, ['asset-decision']);
    if (body.serviceEpoch !== state.serviceEpoch) fail('ASSET_SERVICE_FENCED');
    if (now >= body.notAfterMs) fail('ASSET_ISSUER_EXPIRED');
    const key = issuerKey(body.issuerId), previous = assets.issuers?.[key];
    if (previous?.incarnation === body.incarnation && previous.serviceEpoch === state.serviceEpoch) {
      if (previous.notAfterMs !== body.notAfterMs) fail('ASSET_ISSUER_LEASE_CONFLICT');
      return done({ incarnation: previous.incarnation, serviceEpoch: state.serviceEpoch, notAfterMs: previous.notAfterMs, release: false }, true);
    }
    if (replay || previous?.incarnation === body.incarnation || previous?.retired.includes(body.incarnation)) fail('ASSET_ISSUER_FENCED');
    assets.issuers ??= {};
    assets.issuers[key] = { incarnation: body.incarnation, serviceEpoch: state.serviceEpoch, notAfterMs: body.notAfterMs,
      retired: previous ? [...previous.retired, previous.incarnation] : [] };
    return done({ incarnation: body.incarnation, serviceEpoch: state.serviceEpoch, notAfterMs: body.notAfterMs, release: false });
  }
  if (action === 'asset.issuer.open') {
    const issuer = requireIssuer(body.incarnation);
    return done({ incarnation: issuer.incarnation, serviceEpoch: issuer.serviceEpoch, notAfterMs: issuer.notAfterMs, release: false }, true);
  }
  if (action === 'asset.credential.status') {
    permitted(principal, body.owner, ['asset-business','asset-gateway','asset-decision']);
    const issuer = assets.issuers?.[issuerKey(principal.id)];
    const issues = Object.values(assets.credentialIssues ?? {}).filter(issue => issue.owner === body.owner &&
      (principal.roles.includes('asset-decision') || issue.principalId === principal.id));
    return done({ issuer: issuer ? { incarnation: issuer.incarnation, serviceEpoch: issuer.serviceEpoch, notAfterMs: issuer.notAfterMs,
      active: issuer.incarnation === body.issuerIncarnation && issuer.serviceEpoch === state.serviceEpoch && now < issuer.notAfterMs } : null,
      issues, release: false }, true);
  }
  if (['asset.credential.observe','asset.credential.abandon'].includes(action)) {
    permitted(principal, body.owner, action === 'asset.credential.abandon' ? ['asset-decision'] : ['asset-business','asset-gateway']);
    const issue = assets.credentialIssues?.[body.issueId];
    if (!issue || issue.owner !== body.owner || issue.realm !== body.realm || issue.scopeHash !== body.scopeHash ||
      (action === 'asset.credential.observe' && issue.principalId !== principal.id)) fail('ASSET_CREDENTIAL_ISSUE_NOT_FOUND');
    if (action === 'asset.credential.abandon') {
      if (issue.state === 'ABANDONED') return done({ issue, release: false }, true);
      if (issue.state !== 'DISPATCHED' || replay) fail('ASSET_CREDENTIAL_ISSUE_STATE');
      issue.state = 'ABANDONED';
    } else {
      if (issue.state === 'SUCCEEDED') {
        if (issue.expiresAtMs !== body.expiresAtMs || issue.credentialHash !== body.credentialHash) fail('ASSET_CREDENTIAL_OBSERVATION_CONFLICT');
        return done({ issue, release: false }, true);
      }
      if (issue.state !== 'DISPATCHED' || replay) fail('ASSET_CREDENTIAL_ISSUE_STATE');
      if (body.expiresAtMs <= now || body.expiresAtMs > issue.requestedAtMs + issue.durationSeconds * 1000 + 120000)
        fail('ASSET_CREDENTIAL_EXPIRY_INVALID');
      issue.state = 'SUCCEEDED'; issue.expiresAtMs = body.expiresAtMs; issue.credentialHash = body.credentialHash;
    }
    return done({ issue, release: false });
  }
  if (action.startsWith('asset.account.')) {
    permitted(principal, body.owner, action === 'asset.account.admit' ? ['asset-decision'] : ['asset-decision','asset-business','asset-coordinator']);
    const current = account();
    if (action === 'asset.account.lookup') return done({ account: accountView(current), release: false }, true);
    if (action === 'asset.account.admit') {
      if (current?.active && current.revision === body.revision && current.generation === body.generation &&
        current.credentialRevision === body.credentialRevision) return done({ account: accountView(current), release: false }, true);
      if (replay || (current?.revision ?? 0) !== body.expectedRevision || body.revision !== body.expectedRevision + 1)
        fail('ASSET_ACCOUNT_REVISION_CONFLICT');
      if (current && body.credentialRevision < current.credentialRevision) fail('ASSET_CREDENTIAL_ROLLBACK');
      if (current?.retiredGenerations.includes(body.generation)) fail('ASSET_GENERATION_RETIRED');
      const retiredGenerations = [...(current?.retiredGenerations ?? [])];
      if (current && current.generation !== body.generation) retiredGenerations.push(current.generation);
      assets.accounts ??= {};
      assets.accounts[body.owner] = { revision: body.revision, active: true, generation: body.generation,
        credentialRevision: body.credentialRevision, retiredGenerations };
    } else {
      if (!current || replay) return done({ account: accountView(current), release: false }, true);
      if (body.credentialRevision !== undefined) {
        if (current.active) checkAccess(body.access);
        if (body.credentialRevision < current.credentialRevision || (current.active && body.credentialRevision === current.credentialRevision))
          fail('ASSET_CREDENTIAL_ROLLBACK');
        if (!current.active && body.credentialRevision === current.credentialRevision) {
          if (current.lastFence?.operationId !== body.operationId || current.lastFence.sessionId !== body.sessionId || current.lastFence.requestHash !== body.requestHash)
            fail('ASSET_CREDENTIAL_FENCE_CONFLICT');
          return done({ account: accountView(current), release: false }, true);
        }
        if (body.credentialRevision !== current.credentialRevision + 1) fail('ASSET_CREDENTIAL_FLOOR_CONFLICT');
      } else if (!current.active) return done({ account: accountView(current), release: false }, true);
      if (current.revision >= Number.MAX_SAFE_INTEGER || (current.active && current.credentialRevision >= Number.MAX_SAFE_INTEGER))
        fail('ASSET_REVISION_EXHAUSTED');
      current.revision++;
      current.credentialRevision++;
      current.lastFence = body.operationId ? { operationId: body.operationId, sessionId: body.sessionId,
        requestHash: body.requestHash, credentialRevision: current.credentialRevision } : null;
      current.active = false;
    }
    return done({ account: accountView(account()), release: false });
  }
  if (action === 'asset.session.admit') {
    permitted(principal, body.owner, ['asset-decision']);
    checkAccount(body.access);
    if (now >= body.notAfterMs) fail('ASSET_SESSION_EXPIRED');
    const previous = assets.sessions?.[body.access.sessionId];
    if (previous) {
      if (previous.revoked) fail('ASSET_SESSION_REVOKED');
      if (previous.owner !== body.owner || digest(previous.access) !== digest(body.access) || previous.notAfterMs !== body.notAfterMs)
        fail('ASSET_SESSION_BINDING_CONFLICT');
      return done({ sessionId: body.access.sessionId, revoked: false, release: false }, true);
    }
    assets.sessions ??= {};
    assets.sessions[body.access.sessionId] = { owner: body.owner, access: body.access, notAfterMs: body.notAfterMs, revoked: false };
    return done({ sessionId: body.access.sessionId, revoked: false, release: false });
  }
  if (action === 'asset.session.revoke') {
    permitted(principal, body.owner, ['asset-business','asset-decision']);
    const previous = assets.sessions?.[body.sessionId];
    if (previous && previous.owner !== body.owner) fail('ASSET_PRINCIPAL_SCOPE');
    if (previous?.revoked) return done({ sessionId: body.sessionId, revoked: true, release: false }, true);
    assets.sessions ??= {};
    assets.sessions[body.sessionId] = previous ? { ...previous, revoked: true } : { owner: body.owner, access: null, revoked: true };
    return done({ sessionId: body.sessionId, revoked: true, release: false });
  }
  if (action === 'asset.access.check') {
    permitted(principal, body.owner, ['asset-business','asset-coordinator','asset-gateway']);
    const session = checkAccess(body.access);
    return done({ authorized: true, accountRevision: body.access.accountRevision, notAfterMs: session.notAfterMs, release: false }, true);
  }
  if (action === 'asset.authorize') {
    permitted(principal, body.owner, ['asset-decision']);
    const slot = digest([body.realm, body.owner, body.semanticSlot]);
    const existing = assets.decisions[body.decisionId];
    if (existing) {
      if (digest(existing.binding) !== digest(body)) fail('ASSET_DECISION_CONFLICT');
      return done({ decisionId: body.decisionId, intentId: existing.intentId, release: false }, true);
    }
    if (assets.slots[slot]) fail('ASSET_SLOT_RESERVED');
    if (body.authorization) checkAccount(body.authorization);
    publishWindow(body);
    if (body.predecessor) {
      if (!body.authorization) fail('ASSET_AUTHORIZATION_REQUIRED');
      const parent = assets.intents[body.predecessor.intentId];
      if (!parent || parent.owner !== body.owner || parent.realm !== body.realm || parent.state !== 'COMMITTED' ||
        !parent.reference || !parent.purge?.dispatch || parent.purge.approval.approvalId !== body.predecessor.purgeApprovalId ||
        referenceDigest(parent.reference) !== body.predecessor.referenceDigest || parent.contentHash !== body.contentHash || parent.size !== body.size)
        fail('ASSET_PREDECESSOR_CONFLICT');
      const previous = parent.currentRecoveryDecisionId && assets.decisions[parent.currentRecoveryDecisionId];
      if (previous) {
        const child = previous.intentId && assets.intents[previous.intentId];
        if (child?.state !== 'CANCELLED') {
          if (!previous.intentId && now >= previous.binding.publishNotAfterMs) previous.retired = true;
          else fail('ASSET_RECOVERY_RESERVED');
        }
      }
      parent.currentRecoveryDecisionId = body.decisionId;
      (parent.recoveryDecisionIds ??= []).push(body.decisionId);
    }
    assets.slots[slot] = body.decisionId;
    assets.decisions[body.decisionId] = { binding: body, intentId: null };
    return done({ decisionId: body.decisionId, intentId: null, release: false });
  }
  if (action === 'asset.register') {
    permitted(principal, body.owner, ['asset-coordinator', 'asset-business']);
    const decision = assets.decisions[body.decisionId];
    if (!decision || decision.binding.owner !== body.owner || decision.binding.realm !== body.realm) fail('ASSET_INDEPENDENT_DECISION_REQUIRED');
    if (decision.retired) fail('ASSET_RECOVERY_RETIRED');
    if (body.requireAuthorization && !decision.binding.authorization) fail('ASSET_AUTHORIZATION_REQUIRED');
    if (body.requirePredecessor && decision.binding.predecessor?.intentId !== body.requirePredecessor) fail('ASSET_PREDECESSOR_CONFLICT');
    if (decision.binding.authorization) {
      checkAccess(body.access);
      const existingState = decision.intentId && assets.intents[decision.intentId]?.state;
      if (!['COMMITTED','CANCELLED'].includes(existingState) && !stampMatches(decision.binding.authorization, body.access))
        fail('ASSET_PUBLICATION_AUTHORITY_CHANGED');
    }
    if (decision.intentId) return done(view(assets.intents[decision.intentId], state), true);
    publishWindow(decision.binding);
    decision.intentId = allocate('intent', body.decisionId);
    if (assets.intents[decision.intentId]) fail('ASSET_INTENT_COLLISION');
    const record = { ...decision.binding, intentId: decision.intentId, state: 'REGISTERED', reference: null, prepareId: null, projectionDigest: null };
    if (record.authorization) record.lifecycle = { revision: 1, deleted: false };
    assets.intents[record.intentId] = record;
    return done(view(record, state));
  }
  if (action === 'asset.gateway.admit') {
    permitted(principal, body.owner, ['asset-decision']);
    if (body.serviceEpoch !== state.serviceEpoch) fail('ASSET_SERVICE_FENCED');
    const key = digest([body.realm, body.owner, body.gatewayId]);
    const previous = assets.gateways[key];
    if (now >= body.gatewayNotAfterMs) fail('ASSET_GATEWAY_LEASE_EXPIRED');
    if (previous?.incarnation === body.incarnation && previous.serviceEpoch === state.serviceEpoch) {
      if (previous.gatewayNotAfterMs !== body.gatewayNotAfterMs) fail('ASSET_GATEWAY_LEASE_CONFLICT');
      return done({ admitted: true, gatewayNotAfterMs: previous.gatewayNotAfterMs, release: false }, true);
    }
    if (replay || previous?.incarnation === body.incarnation || previous?.retired.includes(body.incarnation)) fail('ASSET_GATEWAY_FENCED');
    assets.gateways[key] = { incarnation: body.incarnation, serviceEpoch: state.serviceEpoch, gatewayNotAfterMs: body.gatewayNotAfterMs,
      retired: previous ? [...previous.retired, previous.incarnation] : [] };
    return done({ admitted: true, gatewayNotAfterMs: body.gatewayNotAfterMs, release: false });
  }
  if (action === 'asset.gateway.open') {
    if (body.access) checkAccess(body.access);
    const key = gateway(assets, body, principal, state, now);
    return done({ incarnation: body.incarnation, serviceEpoch: state.serviceEpoch, gatewayNotAfterMs: assets.gateways[key].gatewayNotAfterMs, release: false }, true);
  }
  const record = requiredIntent(assets, body, principal, action === 'asset.purge.approve' ? ['asset-decision'] : ['asset-coordinator', 'asset-business', 'asset-gateway']);
  if (record.authorization && !['asset.read.close','asset.upload.observe','asset.purge.approve','asset.purge.observe'].includes(action)) {
    checkAccess(body.access);
    if (record.state !== 'COMMITTED' && (['asset.bind','asset.prepare'].includes(action) || (action === 'asset.decide' && body.terminal === 'COMMITTED'))) {
      if (!stampMatches(record.authorization, body.access)) fail('ASSET_PUBLICATION_AUTHORITY_CHANGED');
    }
  }
  if (action === 'asset.lookup') return done(view(record, state), true);
  if (['asset.credential.lookup','asset.credential.dispatch'].includes(action)) {
    requireIssuer(body.issuerIncarnation);
    if (!record.authorization || record.lifecycle?.deleted !== false) fail('ASSET_CREDENTIAL_SCOPE_CLOSED');
    const { bucket, region, keyPrefix } = record.storage;
    const base = cosObjectSessionPolicy({ bucket, region, prefix: keyPrefix });
    let scope, policy;
    if (body.kind === 'publication') {
      permitted(principal, body.owner, ['asset-business']);
      if (!['REGISTERED','BOUND','PREPARED'].includes(record.state) || !stampMatches(record.authorization, body.access))
        fail('ASSET_CREDENTIAL_SCOPE_CLOSED');
      if (record.reference && record.reference.encryption !== 'AES256') fail('ASSET_CREDENTIAL_SCOPE_CLOSED');
      publishWindow(record);
      scope = { realm: body.realm, owner: body.owner, intentId: body.intentId, kind: body.kind, bucket, region, keyPrefix,
        businessNotAfterMs: record.publishNotAfterMs };
      policy = { version: base.version, statement: [
        { ...base.statement[0], action: base.statement[0].action.filter(action => action !== 'name/cos:DeleteObject') }, base.statement[2],
      ] };
    } else {
      if (record.state !== 'COMMITTED' || !record.reference || record.reference.encryption !== 'AES256' || /[*?]/.test(record.reference.key))
        fail('ASSET_CREDENTIAL_SCOPE_CLOSED');
      const admitted = assets.gateways[digest([body.realm, body.owner, body.gatewayId])];
      if (!admitted || admitted.incarnation !== body.gatewayIncarnation || admitted.serviceEpoch !== state.serviceEpoch || now >= admitted.gatewayNotAfterMs)
        fail('ASSET_GATEWAY_FENCED');
      scope = { realm: body.realm, owner: body.owner, intentId: body.intentId, kind: body.kind, incarnation: body.gatewayIncarnation,
        bucket, region, key: record.reference.key, businessNotAfterMs: admitted.gatewayNotAfterMs, serviceEpoch: state.serviceEpoch };
      policy = { version: base.version, statement: [{ effect: 'allow', action: ['name/cos:GetObject','name/cos:HeadObject'],
        resource: [base.statement[1].resource[0] + record.reference.key.slice(keyPrefix.length)] }] };
    }
    const scopeHash = digest({ scope, policy });
    if (scopeHash !== body.scopeHash || digest(policy) !== body.policyHash) fail('ASSET_CREDENTIAL_SCOPE_CONFLICT');
    const family = digest([body.realm, body.owner, principal.id, scopeHash]);
    const currentId = assets.credentialFamilies?.[family], currentIssue = currentId && assets.credentialIssues?.[currentId];
    if (action === 'asset.credential.lookup') return done({ scopeHash, issue: currentIssue ?? null, release: false }, true);
    if (currentIssue?.state === 'DISPATCHED') return done({ scopeHash, issue: currentIssue, send: false, release: false }, true);
    if (currentIssue?.state === 'SUCCEEDED' && now < currentIssue.expiresAtMs - 60000 &&
      !(body.replaceKnownSuccess && currentIssue.issuerIncarnation !== body.issuerIncarnation))
      return done({ scopeHash, issue: currentIssue, send: false, release: false }, true);
    if (replay || assets.credentialIssues?.[body.issueId]) fail('ASSET_CREDENTIAL_ISSUE_CONFLICT');
    if (Math.abs(now - body.requestedAtMs) > 120000) fail('ASSET_CREDENTIAL_CLOCK_SKEW');
    const issue = { realm: body.realm, owner: body.owner, issueId: body.issueId, scopeHash, policyHash: body.policyHash, kind: body.kind,
      principalId: principal.id, issuerIncarnation: body.issuerIncarnation, durationSeconds: body.durationSeconds, requestedAtMs: body.requestedAtMs,
      state: 'DISPATCHED', expiresAtMs: null, credentialHash: null };
    assets.credentialFamilies ??= {}; assets.credentialIssues ??= {};
    assets.credentialFamilies[family] = body.issueId; assets.credentialIssues[body.issueId] = issue;
    return done({ scopeHash, issue, send: true, release: true });
  }
  if (action.startsWith('asset.purge.')) {
    if (!record.authorization || record.state !== 'COMMITTED' || !record.reference || record.reference.encryption !== 'AES256')
      fail('ASSET_PURGE_PROFILE_REQUIRED');
    if (action === 'asset.purge.lookup') {
      permitted(principal, body.owner, ['asset-business','asset-coordinator']);
      return done({ purge: record.purge ?? null, release: false }, true);
    }
    if (action === 'asset.purge.approve') {
      permitted(principal, body.owner, ['asset-decision']);
      const previous = record.purge;
      if (previous?.approval.approvalId === body.approvalId) {
        if (digest(previous.approval) !== digest(body)) fail('ASSET_PURGE_APPROVAL_CONFLICT');
        return done({ purge: previous, release: false }, true);
      }
      if (previous?.dispatch) fail('ASSET_PURGE_ALREADY_DISPATCHED');
      if (previous?.previousApprovalIds.includes(body.approvalId)) fail('ASSET_PURGE_APPROVAL_RETIRED');
      checkAccount(body.authorization);
      if (!record.lifecycle.deleted || record.lifecycle.revision !== body.expectedLifecycleRevision ||
        referenceDigest(record.reference) !== body.referenceDigest) fail('ASSET_PURGE_APPROVAL_CONFLICT');
      if (now >= body.notAfterMs) fail('ASSET_PURGE_APPROVAL_EXPIRED');
      const approvalRevision = (previous?.approvalRevision ?? 0) + 1;
      if (!Number.isSafeInteger(approvalRevision)) fail('ASSET_REVISION_EXHAUSTED');
      record.purge = { approval: body, approvalRevision, previousApprovalIds: previous ? [...previous.previousApprovalIds, previous.approval.approvalId] : [],
        dispatch: null, observed: null };
      return done({ purge: record.purge, release: false });
    }
    permitted(principal, body.owner, ['asset-business']);
    const purge = record.purge;
    if (!purge || purge.approval.approvalId !== body.approvalId || purge.approvalRevision !== body.approvalRevision)
      fail('ASSET_PURGE_APPROVAL_CONFLICT');
    if (action === 'asset.purge.observe') {
      if (!purge.dispatch || purge.dispatch.requestHash !== body.dispatchHash) fail('ASSET_PURGE_DISPATCH_REQUIRED');
      if (purge.observed) return done({ purge, release: false }, true);
      if (replay) fail('ASSET_PURGE_OBSERVATION_REQUIRED');
      purge.observed = { outcome: body.outcome, evidenceHash: body.evidenceHash };
      return done({ purge, release: false });
    }
    if (purge.dispatch) return done({ purge, send: false, release: false }, true);
    if (replay || !record.lifecycle.deleted || record.lifecycle.revision !== purge.approval.expectedLifecycleRevision)
      fail('ASSET_PURGE_APPROVAL_CONFLICT');
    if (!stampMatches(purge.approval.authorization, body.access)) fail('ASSET_PURGE_AUTHORITY_CHANGED');
    if (now >= purge.approval.notAfterMs) fail('ASSET_PURGE_APPROVAL_EXPIRED');
    if (record.lifecycle.revision >= Number.MAX_SAFE_INTEGER) fail('ASSET_REVISION_EXHAUSTED');
    const spec = { bucket: record.reference.bucket, region: record.reference.region, key: record.reference.key,
      versionId: record.reference.versionId, referenceDigest: referenceDigest(record.reference) };
    purge.dispatch = { approvalId: body.approvalId, approvalRevision: body.approvalRevision, spec, requestHash: digest(spec) };
    record.lifecycle = { revision: record.lifecycle.revision + 1, deleted: true };
    return done({ purge, send: true, release: true });
  }
  if (action.startsWith('asset.upload.')) {
    permitted(principal, body.owner, action === 'asset.upload.lookup' ? ['asset-business','asset-coordinator'] : ['asset-business']);
    if (!record.authorization) fail('ASSET_AUTHORIZATION_REQUIRED');
    if (action === 'asset.upload.lookup') return done({ upload: record.upload ?? null, release: false }, true);
    const slotKey = body.step === 'part' ? 'part:' + body.partNumber : body.step;
    if (action === 'asset.upload.observe') {
      const upload = record.upload, slot = upload?.slots[slotKey];
      if (!slot || slot.requestHash !== body.dispatchHash) fail('ASSET_UPLOAD_DISPATCH_REQUIRED');
      const result = body.result;
      if ((body.step === 'allocate' && !Object.hasOwn(result, 'uploadId')) ||
        (body.step === 'part' && (!Object.hasOwn(result, 'etag') || result.size !== slot.spec.size)))
        fail('ASSET_UPLOAD_OBSERVATION_INVALID');
      if (body.step === 'complete') {
        const reference = result.reference;
        if (!reference || reference.bucket !== record.storage.bucket || reference.region !== record.storage.region ||
          reference.key !== upload.key || reference.sha256 !== record.contentHash || reference.size !== record.size ||
          reference.encryption !== 'AES256' || reference.keyId !== null) fail('ASSET_UPLOAD_OBSERVATION_INVALID');
      }
      if (slot.observed) {
        if (digest(slot.observed) !== digest(result)) fail('ASSET_UPLOAD_OBSERVATION_CONFLICT');
        return done({ upload, release: false }, true);
      }
      if (replay) fail('ASSET_UPLOAD_OBSERVATION_REQUIRED');
      slot.observed = result;
      return done({ upload, release: false });
    }
    const upload = record.upload ?? { key: record.storage.keyPrefix + record.intentId + '/payload.bin',
      partSize: 8 * 1024 * 1024, partsTotal: Math.ceil(record.size / (8 * 1024 * 1024)), slots: {} };
    let spec;
    if (body.step === 'allocate') spec = { key: upload.key };
    else {
      const allocation = upload.slots.allocate?.observed;
      if (!allocation) fail('ASSET_UPLOAD_ALLOCATION_REQUIRED');
      if (body.step === 'part') {
        if (body.partNumber > upload.partsTotal) fail('ASSET_UPLOAD_PART_INVALID');
        const size = Math.min(upload.partSize, record.size - (body.partNumber - 1) * upload.partSize);
        if (body.size !== size) fail('ASSET_UPLOAD_PART_INVALID');
        spec = { key: upload.key, uploadId: allocation.uploadId, partNumber: body.partNumber, sha256: body.sha256, size };
      } else {
        const parts = [];
        for (let number = 1; number <= upload.partsTotal; number++) {
          const part = upload.slots['part:' + number];
          if (!part?.observed) fail('ASSET_UPLOAD_PARTS_INCOMPLETE');
          parts.push({ partNumber: number, etag: part.observed.etag, size: part.observed.size });
        }
        spec = { key: upload.key, uploadId: allocation.uploadId, parts, sha256: record.contentHash, size: record.size };
      }
    }
    const requestHash = digest(spec), existing = upload.slots[slotKey];
    if (existing) {
      if (existing.requestHash !== requestHash) fail('ASSET_UPLOAD_STEP_CONFLICT');
      return done({ upload, send: false, release: false }, true);
    }
    if (replay || record.state !== 'REGISTERED') fail('ASSET_UPLOAD_CLOSED');
    if (!stampMatches(record.authorization, body.access)) fail('ASSET_PUBLICATION_AUTHORITY_CHANGED');
    publishWindow(record);
    if (body.step === 'part' && upload.slots.complete) fail('ASSET_UPLOAD_COMPLETE_DISPATCHED');
    upload.slots[slotKey] = { requestHash, spec, observed: null };
    record.upload = upload;
    return done({ upload, send: true, release: true });
  }
  if (action === 'asset.lifecycle') {
    permitted(principal, body.owner, ['asset-business']);
    if (!record.authorization || record.state !== 'COMMITTED') fail('ASSET_NOT_COMMITTED');
    if (!body.deleted && record.purge?.dispatch) fail('ASSET_PERMANENTLY_RETIRED');
    const current = record.lifecycle;
    if (replay) return done(view(record, state), true);
    if (current.revision !== body.expectedRevision) {
      if (current.revision === body.expectedRevision + 1 && current.deleted === body.deleted) return done(view(record, state), true);
      fail('ASSET_LIFECYCLE_CONFLICT');
    }
    if (current.deleted === body.deleted) return done(view(record, state), true);
    if (current.revision >= Number.MAX_SAFE_INTEGER) fail('ASSET_REVISION_EXHAUSTED');
    record.lifecycle = { revision: current.revision + 1, deleted: body.deleted };
    return done(view(record, state));
  }
  if (action === 'asset.bind') {
    permitted(principal, body.owner, ['asset-coordinator', 'asset-business']);
    if (record.state === 'CANCELLED') fail('ASSET_CANCELLED');
    if (record.upload) {
      const completed = record.upload.slots.complete?.observed?.reference;
      if (!completed) fail('ASSET_UPLOAD_COMPLETE_REQUIRED');
      if (referenceDigest(completed) !== referenceDigest(body.reference)) fail('ASSET_CANDIDATE_CONFLICT');
    }
    if (body.reference.sha256 !== record.contentHash || body.reference.size !== record.size) fail('ASSET_CONTENT_CONFLICT');
    if (body.reference.bucket !== record.storage.bucket || body.reference.region !== record.storage.region ||
        !body.reference.key.startsWith(record.storage.keyPrefix) || body.reference.key.length === record.storage.keyPrefix.length) fail('ASSET_STORAGE_SCOPE_CONFLICT');
    if (record.reference) {
      if (referenceDigest(record.reference) !== referenceDigest(body.reference)) fail('ASSET_CANDIDATE_CONFLICT');
      return done(view(record, state), true);
    }
    publishWindow(record);
    const versionKey = digest([body.reference.bucket, body.reference.region, body.reference.key, body.reference.versionId]);
    if (assets.references[versionKey] && assets.references[versionKey] !== record.intentId) fail('ASSET_VERSION_ALREADY_BOUND');
    assets.references[versionKey] = record.intentId;
    record.reference = body.reference; record.state = 'BOUND';
    return done(view(record, state));
  }
  if (action === 'asset.prepare') {
    permitted(principal, body.owner, ['asset-business']);
    if (record.state === 'CANCELLED') fail('ASSET_CANCELLED');
    if (!record.reference) fail('ASSET_REFERENCE_REQUIRED');
    if (record.prepareId) return done(view(record, state), true);
    publishWindow(record);
    record.prepareId = allocate('prepare', record.intentId);
    record.projectionDigest = digest(projectionBinding(record));
    record.state = 'PREPARED';
    return done(view(record, state));
  }
  if (action === 'asset.decide') {
    permitted(principal, body.owner, body.terminal === 'COMMITTED' ? ['asset-business'] : ['asset-coordinator', 'asset-business']);
    if (record.state === 'COMMITTED' || record.state === 'CANCELLED') {
      if (record.state !== body.terminal) fail('ASSET_TERMINAL_CONFLICT');
      if (body.terminal === 'COMMITTED' && (body.prepareId !== record.prepareId || body.projectionDigest !== record.projectionDigest)) fail('ASSET_PREPARE_CONFLICT');
      return done(view(record, state), true);
    }
    if (body.terminal === 'COMMITTED' && (record.state !== 'PREPARED' || body.prepareId !== record.prepareId || body.projectionDigest !== record.projectionDigest)) fail('ASSET_PREPARE_CONFLICT');
    if (body.terminal === 'COMMITTED') publishWindow(record);
    record.state = body.terminal;
    return done(view(record, state));
  }
  const gatewayKey = gateway(assets, body, principal, state, now, action !== 'asset.read.close');
  if (record.state !== 'COMMITTED' || !record.reference) fail('ASSET_NOT_COMMITTED');
  const existing = assets.reads[body.readId];
  if (record.authorization && action !== 'asset.read.close' &&
    (record.lifecycle.deleted || body.lifecycleRevision !== record.lifecycle.revision)) fail('ASSET_LIFECYCLE_FENCED');
  if (action === 'asset.read.open') {
    if (body.referenceDigest !== referenceDigest(record.reference)) fail('ASSET_REFERENCE_CONFLICT');
    if (existing) {
      if (existing.intentId !== record.intentId || existing.gatewayKey !== gatewayKey || existing.incarnation !== body.incarnation || existing.serviceEpoch !== state.serviceEpoch) fail('ASSET_READ_CONFLICT');
      if (record.authorization && (digest(existing.access) !== digest(body.access) || existing.lifecycleRevision !== body.lifecycleRevision)) fail('ASSET_READ_FENCED');
      return done({ readId: body.readId, state: existing.state, nextSequence: existing.nextSequence, nextOffset: existing.nextOffset, release: false }, true);
    }
    assets.reads[body.readId] = { intentId: record.intentId, gatewayKey, incarnation: body.incarnation, serviceEpoch: state.serviceEpoch,
      state: 'OPEN', nextSequence: 0, nextOffset: 0, referenceDigest: body.referenceDigest,
      ...(record.authorization ? { access: body.access, lifecycleRevision: body.lifecycleRevision } : {}) };
    return done({ readId: body.readId, state: 'OPEN', nextSequence: 0, nextOffset: 0, release: false });
  }
  if (!existing || existing.intentId !== record.intentId || existing.gatewayKey !== gatewayKey || existing.incarnation !== body.incarnation || existing.serviceEpoch !== state.serviceEpoch) fail('ASSET_READ_FENCED');
  if (record.authorization && (digest(existing.access) !== digest(body.access ?? null) ||
    existing.lifecycleRevision !== body.lifecycleRevision)) fail('ASSET_READ_FENCED');
  if (action === 'asset.read.close') {
    if (existing.state === 'CLOSED') return done({ readId: body.readId, state: 'CLOSED', release: false }, true);
    existing.state = 'CLOSED'; return done({ readId: body.readId, state: 'CLOSED', release: false });
  }
  if (body.referenceDigest !== existing.referenceDigest) fail('ASSET_REFERENCE_CONFLICT');
  if (replay || body.sequence < existing.nextSequence) return done({ readId: body.readId, status: 'ALREADY_ACCEPTED', release: false }, true);
  if (existing.state !== 'OPEN' || body.sequence !== existing.nextSequence || body.offset !== existing.nextOffset || body.length > record.size - existing.nextOffset) fail('ASSET_CHUNK_FENCED');
  existing.nextSequence++; existing.nextOffset += body.length;
  if (existing.nextOffset === record.size) existing.state = 'COMPLETE';
  return done({ readId: body.readId, sequence: body.sequence, offset: body.offset, length: body.length, status: 'ACCEPTED', release: true });
}

export function assetExtension(realm, options = {}) {
  return {
    handles: action => action.startsWith('asset.'),
    hasState: state => ['decisions','gateways','accounts','sessions','issuers','credentialIssues'].some(key => Object.keys(state.assets?.[key] ?? {}).length > 0),
    validate(action, body) { if (assetInput(action, body).realm !== realm) fail('ASSET_REALM_CONFLICT'); },
    evolve(state, action, body, principal) { return evolveAsset(state, action, body, principal, false, { nowMs: options.clock ? options.clock() : Date.now() }); },
    replay(state, action, body, principal) { return evolveAsset(state, action, body, principal, true, { nowMs: options.clock ? options.clock() : Date.now() }).result; },
    anchorPolicy: {
      ...ASSET_ACCEPTANCE_POLICY,
      ...(options.rootClock ? { clock: options.rootClock } : {}),
      validate({ beforeState, batch, acceptedAtMs }) {
        const payload = batch.payload;
        if (!payload.action.startsWith('asset.') || !payload.assetRequest || !payload.assetActor) fail('ASSET_POLICY_ACTION');
        if (payload.assetActor.id !== payload.principal || typeof payload.assetActor.owner !== 'string' ||
            !Array.isArray(payload.assetActor.roles) || !payload.assetActor.roles.every(role => typeof role === 'string')) fail('ASSET_POLICY_ACTOR');
        if (digest({ action: payload.action, body: payload.assetRequest }) !== payload.requestHash) fail('ASSET_POLICY_REQUEST');
        const body = assetInput(payload.action, payload.assetRequest);
        if (body.realm !== realm) fail('ASSET_REALM_CONFLICT');
        const next = evolveAsset(beforeState, payload.action, payload.assetRequest, payload.assetActor, false, {
          nowMs: acceptedAtMs,
          allocateId(kind, id) {
            return kind === 'intent' ? payload.state.assets?.decisions[id]?.intentId : payload.state.assets?.intents[id]?.prepareId;
          },
        });
        if (next.readOnly || digest(next.state) !== digest(payload.state) || digest(next.result) !== digest(payload.result)) fail('ASSET_POLICY_TRANSITION');
      },
    },
  };
}
