import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assetAccessContext, type AssetAccessContext } from '../../../../packages/recovery-witness/asset-publication.mjs';
import { verifyAssetRequestAcceptance, type RootTrust } from '../../../../packages/recovery-witness/asset-acceptance.mjs';
import { digest } from '../../../../packages/recovery-witness/protocol.mjs';
import { createScopedCosCredentials, type ScopedCosIssuer, type ScopedCosScope } from './scoped-credentials';
import type { CredentialVault, CachedCredential } from './credential-vault';
import type { StorageCredentialProvider, StorageCredentials } from './storage-credentials';

type WitnessPort = { call<T = unknown>(action: string, body: unknown, commandId?: string): Promise<T> };
type Lookup = { realm: string; owner: string; intentId: string };
type ReadLookup = Lookup & { incarnation: string };
type Issue = { issueId: string; scopeHash: string; policyHash: string; kind: 'publication' | 'read';
  principalId: string; issuerIncarnation: string; durationSeconds: number; requestedAtMs: number;
  state: 'DISPATCHED' | 'SUCCEEDED' | 'ABANDONED'; expiresAtMs: number | null; credentialHash: string | null };
type Issuer = { incarnation: string; serviceEpoch: number; notAfterMs: number; release: false };
type CredentialKey = { realm: string; owner: string; intentId: string; access: AssetAccessContext;
  issuerIncarnation: string; kind: 'publication' | 'read'; scopeHash: string; policyHash: string;
  gatewayId?: string; gatewayIncarnation?: string };
type Pending = { key: CredentialKey; localIssueId: string; rootIssueId: string };
type Options = {
  realm: string; owner: string; principalId: string; rootTrust: RootTrust; witness: WitnessPort;
  issue: ScopedCosIssuer; access: AssetAccessContext; cache: CredentialVault; gatewayId?: string;
  clock?: () => number; durationSeconds?: number; operator?: WitnessPort;
};
const uuid = z.string().uuid().transform(value => value.toLowerCase());
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const principal = z.string().regex(/^[a-zA-Z0-9._:-]{1,160}$/);
const fail = (code: string): never => { throw Error(code); };
const timestamp = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
function localKey(scope: { realm: string; owner: string; intentId: string; kind: string; incarnation?: string }) {
  return JSON.stringify([scope.kind, scope.realm, scope.owner, scope.intentId, scope.incarnation ?? null]);
}
function identityCopy(identity: StorageCredentials): StorageCredentials {
  const accessKeyId = identity?.accessKeyId, secretAccessKey = identity?.secretAccessKey,
    sessionToken = identity?.sessionToken, expiration = identity?.expiration;
  if (typeof accessKeyId !== 'string' || !accessKeyId.trim() || typeof secretAccessKey !== 'string' || !secretAccessKey.trim() ||
      typeof sessionToken !== 'string' || !sessionToken.trim() || !(expiration instanceof Date)) return fail('DURABLE_CREDENTIAL_INVALID');
  const expirationMs = expiration.getTime();
  if (!timestamp(expirationMs)) return fail('DURABLE_CREDENTIAL_INVALID');
  return { accessKeyId, secretAccessKey, sessionToken, expiration: new Date(expirationMs) };
}
function identityHash(identity: StorageCredentials) {
  return digest({ accessKeyId: identity.accessKeyId, secretAccessKey: identity.secretAccessKey,
    sessionToken: identity.sessionToken, expirationMs: identity.expiration!.getTime() });
}

/** Root coordinates issuance. The injected vault is private to this service. */
export function createDurableScopedCosCredentials(options: Options) {
  if (!options || typeof options.issue !== 'function' || typeof options.witness?.call !== 'function' ||
      typeof options.cache?.get !== 'function' || typeof options.cache?.put !== 'function' ||
      !options.rootTrust || typeof options.rootTrust.rootId !== 'string' || !options.rootTrust.rootId ||
      typeof options.rootTrust.publicKey !== 'string' || !options.rootTrust.publicKey ||
      (options.operator !== undefined && typeof options.operator.call !== 'function') ||
      (options.clock !== undefined && typeof options.clock !== 'function')) fail('DURABLE_CONFIG_INVALID');
  const realm = uuid.parse(options.realm), owner = uuid.parse(options.owner), principalId = principal.parse(options.principalId);
  const gatewayId = principal.parse(options.gatewayId ?? principalId), access = Object.freeze(assetAccessContext(options.access));
  const incarnation = randomUUID(), durationSeconds = options.durationSeconds ?? 900;
  if (!Number.isInteger(durationSeconds) || durationSeconds < 900 || durationSeconds > 3600) fail('DURABLE_CONFIG_INVALID');
  const trust = { rootId: options.rootTrust.rootId, publicKey: options.rootTrust.publicKey };
  let opened: { serviceEpoch: number; notAfterMs: number } | undefined, lastClock = 0;
  const pending = new Map<string, Pending>();
  const scopeDeadlines = new Map<string, Map<string, number>>();
  const now = () => {
    let value: number;
    try { value = options.clock ? options.clock() : Date.now(); } catch { return fail('DURABLE_CLOCK_INVALID'); }
    if (!timestamp(value) || value < lastClock) fail('DURABLE_CLOCK_INVALID');
    lastClock = value; return value;
  };
  const call = <T>(action: string, body: unknown, commandId?: string) => options.witness.call<T>(action, body, commandId);
  function remember(scope: ScopedCosScope, identity: StorageCredentials) {
    const snapshot = identityCopy(identity), key = localKey(scope), fingerprint = identityHash(snapshot);
    let material = scopeDeadlines.get(key);
    if (!material) { material = new Map(); scopeDeadlines.set(key, material); }
    const previous = material.get(fingerprint);
    if (previous !== undefined && previous !== scope.businessNotAfterMs) fail('DURABLE_SCOPE_CHANGED');
    material.set(fingerprint, scope.businessNotAfterMs);
    return snapshot;
  }
  async function issuer(): Promise<Issuer> {
    if (!opened) return fail('DURABLE_ISSUER_NOT_OPEN');
    let value: Issuer;
    try { value = await call('asset.issuer.open', { realm, owner, incarnation }); }
    catch { return fail('DURABLE_ISSUER_FENCED'); }
    if (!value || value.incarnation !== incarnation || value.release !== false ||
        value.serviceEpoch !== opened.serviceEpoch || value.notAfterMs !== opened.notAfterMs || now() >= value.notAfterMs)
      return fail('DURABLE_ISSUER_FENCED');
    return value;
  }
  async function sessionDeadline(): Promise<number> {
    let current: { authorized: boolean; notAfterMs: number; release: boolean };
    try { current = await call('asset.access.check', { realm, owner, access }); }
    catch { return fail('DURABLE_ACCESS_DENIED'); }
    if (!current || current.authorized !== true || current.release !== false || !timestamp(current.notAfterMs) || now() >= current.notAfterMs)
      return fail('DURABLE_ACCESS_DENIED');
    return current.notAfterMs;
  }
  function keyFor(input: Parameters<ScopedCosIssuer>[0]): CredentialKey {
    const scope = input.scope;
    if (!scope || scope.realm !== realm || scope.owner !== owner || !uuid.safeParse(scope.intentId).success ||
        !['publication','read'].includes(scope.kind) || !timestamp(scope.businessNotAfterMs)) fail('DURABLE_SCOPE_INVALID');
    const key: CredentialKey = { realm, owner, intentId: scope.intentId, access, issuerIncarnation: incarnation,
      kind: scope.kind, scopeHash: digest({ scope, policy: input.policy }), policyHash: digest(input.policy) };
    if (scope.kind === 'read') { key.gatewayId = gatewayId; key.gatewayIncarnation = uuid.parse(scope.incarnation); }
    return key;
  }
  function issueValid(issue: Issue, key: CredentialKey) {
    if (!issue || !uuid.safeParse(issue.issueId).success || issue.scopeHash !== key.scopeHash || issue.policyHash !== key.policyHash ||
        issue.kind !== key.kind || issue.principalId !== principalId || !uuid.safeParse(issue.issuerIncarnation).success ||
        !Number.isInteger(issue.durationSeconds) || issue.durationSeconds < 900 || issue.durationSeconds > 3600 ||
        !timestamp(issue.requestedAtMs) || !['DISPATCHED','SUCCEEDED','ABANDONED'].includes(issue.state)) fail('DURABLE_ROOT_STATE_INVALID');
    if (issue.state === 'SUCCEEDED') {
      if (!timestamp(issue.expiresAtMs) || !hash.safeParse(issue.credentialHash).success ||
          issue.expiresAtMs <= issue.requestedAtMs || issue.expiresAtMs > issue.requestedAtMs + issue.durationSeconds * 1000 + 120000)
        fail('DURABLE_ROOT_STATE_INVALID');
    } else if (issue.expiresAtMs !== null || issue.credentialHash !== null) fail('DURABLE_ROOT_STATE_INVALID');
  }
  async function lookup(key: CredentialKey): Promise<Issue | null> {
    const result = await call<{ scopeHash: string; issue: Issue | null; release: boolean }>('asset.credential.lookup', key);
    if (!result || result.scopeHash !== key.scopeHash || result.release !== false || !Object.hasOwn(result, 'issue'))
      return fail('DURABLE_ROOT_STATE_INVALID');
    if (result.issue) issueValid(result.issue, key);
    return result.issue;
  }
  async function cacheGet(issue: Issue, key: CredentialKey): Promise<CachedCredential | null> {
    const value = await options.cache.get({ issueId: issue.issueId, scopeHash: key.scopeHash, policyHash: key.policyHash });
    if (!value) return null;
    const identity = identityCopy(value.credentials);
    if (value.issueId !== issue.issueId || value.scopeHash !== key.scopeHash || value.policyHash !== key.policyHash ||
        !hash.safeParse(value.credentialHash).success || identityHash(identity) !== value.credentialHash)
      return fail('DURABLE_CACHE_INVALID');
    const expiresAtMs = identity.expiration!.getTime();
    if (expiresAtMs <= issue.requestedAtMs || expiresAtMs > issue.requestedAtMs + issue.durationSeconds * 1000 + 120000)
      return fail('DURABLE_CACHE_INVALID');
    if (issue.state === 'SUCCEEDED' && (issue.expiresAtMs !== expiresAtMs || issue.credentialHash !== value.credentialHash))
      return fail('DURABLE_CACHE_INVALID');
    return { issueId: value.issueId, scopeHash: value.scopeHash, policyHash: value.policyHash,
      credentialHash: value.credentialHash, credentials: identity };
  }
  async function observe(issue: Issue, key: CredentialKey, cached: CachedCredential): Promise<Issue> {
    const body = { realm, owner, issueId: issue.issueId, scopeHash: key.scopeHash,
      expiresAtMs: cached.credentials.expiration!.getTime(), credentialHash: cached.credentialHash };
    const result = await call<{ issue: Issue; release: boolean }>('asset.credential.observe', body);
    if (!result || result.release !== false || !result.issue) return fail('DURABLE_ROOT_STATE_INVALID');
    issueValid(result.issue, key);
    if (result.issue.issueId !== issue.issueId || result.issue.state !== 'SUCCEEDED' ||
        result.issue.credentialHash !== cached.credentialHash || result.issue.expiresAtMs !== body.expiresAtMs)
      return fail('DURABLE_ROOT_STATE_INVALID');
    return result.issue;
  }
  async function restore(issue: Issue, key: CredentialKey): Promise<StorageCredentials | null> {
    if (issue.state === 'ABANDONED') return null;
    const stored = await cacheGet(issue, key);
    if (!stored) return null;
    if (issue.state === 'DISPATCHED') {
      if (stored.credentials.expiration!.getTime() <= now()) return null;
      try { await observe(issue, key, stored); }
      catch {
        const current = await lookup(key);
        if (!current || current.issueId !== issue.issueId) return fail('DURABLE_CREDENTIAL_UNKNOWN');
        if (current.state === 'DISPATCHED') await observe(current, key, stored);
        else if (current.state !== 'SUCCEEDED' || current.expiresAtMs !== stored.credentials.expiration!.getTime() ||
          current.credentialHash !== stored.credentialHash) return fail('DURABLE_CREDENTIAL_UNKNOWN');
      }
    }
    return identityCopy(stored.credentials);
  }
  async function issueWithRoot(input: Parameters<ScopedCosIssuer>[0]): Promise<StorageCredentials> {
    const issuerLease = await issuer(), sessionNotAfterMs = await sessionDeadline(), key = keyFor(input);
    const localIssueId = uuid.parse(input.sessionName.replace(/^duli-/, ''));
    const pendingKey = localKey(input.scope);
    let current = await lookup(key), replaceKnownSuccess = false;
    if (current) {
      const item = { key, localIssueId, rootIssueId: current.issueId };
      pending.set(pendingKey, item);
      if (current.state === 'DISPATCHED') {
        const recovered = await restore(current, key);
        if (!recovered) return fail('DURABLE_CREDENTIAL_UNKNOWN');
        if (recovered.expiration!.getTime() > now() + 60000) { pending.delete(pendingKey); return remember(input.scope, recovered); }
        current = await lookup(key);
        if (!current || current.state !== 'SUCCEEDED') return fail('DURABLE_CREDENTIAL_UNKNOWN');
      }
      if (current.state === 'SUCCEEDED') {
        const recovered = await restore(current, key);
        if (recovered && recovered.expiration!.getTime() > now() + 60000) { pending.delete(pendingKey); return remember(input.scope, recovered); }
        if (!recovered && current.expiresAtMs! > now() + 60000) {
          if (current.issuerIncarnation === incarnation) return fail('DURABLE_CACHE_MISSING');
          replaceKnownSuccess = true;
        }
      }
    }
    const requestedAtMs = now(), action = 'asset.credential.dispatch', commandId = randomUUID();
    if (requestedAtMs >= input.scope.businessNotAfterMs || requestedAtMs >= issuerLease.notAfterMs || requestedAtMs >= sessionNotAfterMs)
      fail('DURABLE_SCOPE_EXPIRED');
    const body = { ...key, issueId: localIssueId, requestedAtMs, durationSeconds,
      ...(replaceKnownSuccess ? { replaceKnownSuccess: true } : {}) };
    pending.set(pendingKey, { key, localIssueId, rootIssueId: localIssueId });
    const reply = await call<{ scopeHash: string; issue: Issue; send: boolean; release: boolean; acceptance?: unknown }>(action, body, commandId);
    if (!reply || reply.scopeHash !== key.scopeHash || !reply.issue || typeof reply.send !== 'boolean' || reply.release !== reply.send)
      return fail('DURABLE_ROOT_STATE_INVALID');
    issueValid(reply.issue, key); current = reply.issue;
    pending.set(pendingKey, { key, localIssueId, rootIssueId: current.issueId });
    if (!reply.send) {
      const recovered = await restore(current, key);
      if (!recovered || recovered.expiration!.getTime() <= now() + 60000) return fail('DURABLE_CREDENTIAL_UNKNOWN');
      pending.delete(pendingKey); return remember(input.scope, recovered);
    }
    if (current.issueId !== localIssueId || current.issuerIncarnation !== incarnation || current.state !== 'DISPATCHED' ||
        current.requestedAtMs !== requestedAtMs || current.durationSeconds !== durationSeconds) fail('DURABLE_ROOT_STATE_INVALID');
    verifyAssetRequestAcceptance(reply.acceptance, { realm, commandKey: digest([realm, principalId, action, commandId]),
      requestHash: digest({ action, body }), notAfterMs: Math.min(input.scope.businessNotAfterMs, issuerLease.notAfterMs, sessionNotAfterMs) }, trust);
    const issued = identityCopy(await options.issue({ ...input, sessionName: `duli-${current.issueId}` }));
    const credentialHash = identityHash(issued), expiresAtMs = issued.expiration!.getTime(), finished = now();
    if (expiresAtMs <= finished + 60000 || expiresAtMs > requestedAtMs + durationSeconds * 1000 + 120000)
      fail('DURABLE_CREDENTIAL_INVALID');
    const metadata = { issueId: current.issueId, scopeHash: key.scopeHash, policyHash: key.policyHash };
    const stored = await options.cache.put({ ...metadata, credentials: issued });
    if (!stored || stored.credentialHash !== credentialHash || identityHash(identityCopy(stored.credentials)) !== credentialHash)
      return fail('DURABLE_CACHE_INVALID');
    const readback = await cacheGet(current, key);
    if (!readback || readback.credentialHash !== credentialHash) return fail('DURABLE_CACHE_INVALID');
    try { await observe(current, key, readback); }
    catch {
      const after = await lookup(key);
      if (!after || after.issueId !== current.issueId) return fail('DURABLE_CREDENTIAL_UNKNOWN');
      if (after.state === 'DISPATCHED') await observe(after, key, readback);
      else if (after.state !== 'SUCCEEDED' || after.credentialHash !== credentialHash || after.expiresAtMs !== expiresAtMs)
        return fail('DURABLE_CREDENTIAL_UNKNOWN');
    }
    pending.delete(pendingKey);
    return remember(input.scope, readback.credentials);
  }
  const broker = createScopedCosCredentials({ witness: options.witness, access, durationSeconds, clock: options.clock, issue: issueWithRoot });
  async function recoverPending(key: string) {
    const item = pending.get(key);
    if (!item) return;
    try {
      await issuer(); await sessionDeadline();
      const current = await lookup(item.key);
      if (current?.state === 'ABANDONED') {
        broker.acknowledgeUnknown(item.localIssueId); pending.delete(key); return;
      }
      if (!current || current.issueId !== item.rootIssueId) return;
      const recovered = await restore(current, item.key);
      if (!recovered) return;
      broker.acknowledgeUnknown(item.localIssueId); pending.delete(key);
    } catch { /* Keep UNKNOWN until a confirmed Root state or explicit operator decision. */ }
  }
  function guarded(provider: StorageCredentialProvider, key: string): StorageCredentialProvider {
    return async () => {
      await issuer(); await sessionDeadline(); await recoverPending(key);
      const result = await provider();
      const issuerLease = await issuer(), sessionNotAfterMs = await sessionDeadline();
      const snapshot = identityCopy(result), businessNotAfterMs = scopeDeadlines.get(key)?.get(identityHash(snapshot));
      if (!timestamp(businessNotAfterMs)) return fail('DURABLE_SCOPE_INVALID');
      const returnedAt = now();
      if (returnedAt >= Math.min(businessNotAfterMs, issuerLease.notAfterMs, sessionNotAfterMs, snapshot.expiration!.getTime()))
        return fail('DURABLE_RETURN_DEADLINE_EXPIRED');
      return snapshot;
    };
  }
  return {
    identity: () => ({ realm, owner, issuerId: principalId, incarnation }),
    async open() {
      const value = await call<Issuer>('asset.issuer.open', { realm, owner, incarnation });
      if (!value || value.incarnation !== incarnation || value.release !== false || !timestamp(value.notAfterMs) ||
          !timestamp(value.serviceEpoch) || now() >= value.notAfterMs) return fail('DURABLE_ISSUER_FENCED');
      opened = { serviceEpoch: value.serviceEpoch, notAfterMs: value.notAfterMs };
      return { opened: true, serviceEpoch: value.serviceEpoch, notAfterMs: value.notAfterMs };
    },
    forPublication(value: Lookup) {
      return guarded(broker.forPublication(value), localKey({ ...value, kind: 'publication' }));
    },
    forRead(value: ReadLookup) {
      return guarded(broker.forRead(value), localKey({ ...value, kind: 'read' }));
    },
    async status() {
      const result = await call<{ issuer: { incarnation: string; serviceEpoch: number; notAfterMs: number; active: boolean } | null;
        issues: Issue[]; release: boolean }>('asset.credential.status', { realm, owner, issuerIncarnation: incarnation });
      if (!result || result.release !== false || !Array.isArray(result.issues)) return fail('DURABLE_ROOT_STATE_INVALID');
      const state = result.issuer;
      if (state && (!uuid.safeParse(state.incarnation).success || !timestamp(state.serviceEpoch) ||
          !timestamp(state.notAfterMs) || typeof state.active !== 'boolean')) return fail('DURABLE_ROOT_STATE_INVALID');
      const issues = result.issues.map(issue => {
        if (!issue || !uuid.safeParse(issue.issueId).success || !['publication','read'].includes(issue.kind) ||
            !['DISPATCHED','SUCCEEDED','ABANDONED'].includes(issue.state) ||
            (issue.expiresAtMs !== null && !timestamp(issue.expiresAtMs))) return fail('DURABLE_ROOT_STATE_INVALID');
        return { issueId: issue.issueId, kind: issue.kind, state: issue.state, expiresAtMs: issue.expiresAtMs };
      });
      return { issuer: state ? { incarnation: state.incarnation, serviceEpoch: state.serviceEpoch,
        notAfterMs: state.notAfterMs, active: state.active } : null, issues };
    },
    async acknowledgeUnknown(issueId: string) {
      issueId = uuid.parse(issueId);
      if (!options.operator) return fail('DURABLE_OPERATOR_REQUIRED');
      const raw = await call<{ issues: Issue[]; release: boolean }>('asset.credential.status', { realm, owner, issuerIncarnation: incarnation });
      if (!raw || raw.release !== false || !Array.isArray(raw.issues)) return fail('DURABLE_ROOT_STATE_INVALID');
      const issue = raw.issues.find(item => item.issueId === issueId);
      if (!issue || issue.state !== 'DISPATCHED' || !hash.safeParse(issue.scopeHash).success) return fail('DURABLE_ACK_INVALID');
      const abandoned = await options.operator.call<{ issue: Issue; release: boolean }>('asset.credential.abandon',
        { realm, owner, issueId, scopeHash: issue.scopeHash, reason: 'EXPLICIT_RECONCILIATION' });
      if (!abandoned || abandoned.release !== false || abandoned.issue?.issueId !== issueId ||
          abandoned.issue.scopeHash !== issue.scopeHash || abandoned.issue.state !== 'ABANDONED') return fail('DURABLE_ROOT_STATE_INVALID');
      for (const [key, item] of pending) {
        if (item.rootIssueId !== issueId) continue;
        broker.acknowledgeUnknown(item.localIssueId); pending.delete(key);
      }
      return { acknowledged: true, issueId };
    },
  };
}
