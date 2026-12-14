import { randomUUID } from 'node:crypto';
import { assetInput, assetAccessContext, exactReference, type AssetIntent, type AssetAccessContext } from '../../../../packages/recovery-witness/asset-publication.mjs';
import { digest } from '../../../../packages/recovery-witness/protocol.mjs';
import { cosObjectSessionPolicy } from './cos-policy';
import type { StorageCredentialProvider, StorageCredentials } from './storage-credentials';

type Lookup = { realm: string; owner: string; intentId: string };
type ReadLookup = Lookup & { incarnation: string };
type Policy = ReturnType<typeof cosObjectSessionPolicy>;
type PublicationScope = Lookup & { kind: 'publication'; bucket: string; region: string; keyPrefix: string; businessNotAfterMs: number };
type ReadScope = ReadLookup & { kind: 'read'; bucket: string; region: string; key: string; businessNotAfterMs: number; serviceEpoch: number };
export type ScopedCosScope = PublicationScope | ReadScope;
export type ScopedCosIssuer = (input: { scope: ScopedCosScope; policy: Policy; durationSeconds: number; sessionName: string }) => Promise<StorageCredentials>;
type Options = { witness: { call(action: string, body: unknown): Promise<unknown> }; issue: ScopedCosIssuer; clock?: () => number; durationSeconds?: number; access?: AssetAccessContext };
type ValidatedScope = { scope: ScopedCosScope; policy: Policy; fingerprint: string };
type StoredIdentity = { credentials: StorageCredentials; fingerprint: string; expirationMs: number };
type Entry = {
  scopeId: string; kind: 'publication' | 'read'; businessNotAfterMs: number | null;
  identity?: StoredIdentity; unknownIssueId?: string; inflight?: Promise<void>;
};
type GatewayOpen = { incarnation?: unknown; serviceEpoch?: unknown; gatewayNotAfterMs?: unknown; release?: unknown };

const fail = (code: string): never => { throw new Error(code); };
const validDeadline = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const validString = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
function requireKeys(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  try {
    if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
        Object.keys(value).sort().join('\0') !== [...keys].sort().join('\0')) throw Error();
  } catch { fail('SCOPED_CREDENTIALS_INPUT_INVALID'); }
}
function input(action: string, body: unknown): any {
  try { return assetInput(action, body); } catch { return fail('SCOPED_CREDENTIALS_INPUT_INVALID'); }
}
function identityCopy(identity: StorageCredentials): StorageCredentials {
  return { accessKeyId: identity.accessKeyId, secretAccessKey: identity.secretAccessKey,
    sessionToken: identity.sessionToken, expiration: new Date(identity.expiration!.getTime()) };
}

/** In-memory experiment only. Root remains the publication and byte-release authority. */
export function createScopedCosCredentials(options: Options) {
  const durationSeconds = options?.durationSeconds ?? 900;
  if (!options || !options.witness || typeof options.witness.call !== 'function' || typeof options.issue !== 'function' ||
      (options.clock !== undefined && typeof options.clock !== 'function') || !Number.isInteger(durationSeconds) ||
      durationSeconds < 900 || durationSeconds > 3600) fail('SCOPED_CREDENTIALS_CONFIG_INVALID');
  let lastClock = 0;
  const now = () => {
    let value: number;
    try { value = options.clock ? options.clock() : Date.now(); } catch { return fail('SCOPED_CREDENTIALS_CLOCK_INVALID'); }
    if (!Number.isSafeInteger(value) || value <= 0 || value < lastClock) fail('SCOPED_CREDENTIALS_CLOCK_INVALID');
    lastClock = value; return value;
  };
  const entries = new Map<string, Entry>();
  const access = options.access === undefined ? undefined : Object.freeze(assetAccessContext(options.access));
  async function call(action: string, body: unknown): Promise<unknown> {
    try { return await options.witness.call(action, access ? { ...(body as Record<string, unknown>), access } : body); }
    catch { return fail('SCOPED_CREDENTIALS_SCOPE_UNAVAILABLE'); }
  }
  async function freshUnchecked(kind: 'publication' | 'read', lookup: Lookup, incarnation?: string): Promise<ValidatedScope> {
    const raw = await call('asset.lookup', lookup);
    if (!raw || typeof raw !== 'object') fail('SCOPED_CREDENTIALS_SCOPE_INVALID');
    const record = structuredClone(raw) as AssetIntent & { release?: boolean };
    if (record.realm !== lookup.realm || record.owner !== lookup.owner || record.intentId !== lookup.intentId ||
        record.purpose !== 'new-private-asset' || record.release !== false || !validDeadline(record.serviceEpoch) || !record.storage)
      fail('SCOPED_CREDENTIALS_SCOPE_INVALID');
    if (record.authorization && record.lifecycle?.deleted !== false) fail('SCOPED_CREDENTIALS_SCOPE_DENIED');
    if (Boolean(record.authorization) !== Boolean(access)) fail('SCOPED_CREDENTIALS_SCOPE_DENIED');
    const { bucket, region, keyPrefix } = record.storage;
    if (typeof bucket !== 'string' || bucket.length > 100 || typeof region !== 'string' || region.length > 80 ||
        typeof keyPrefix !== 'string' || keyPrefix.length > 900) fail('SCOPED_CREDENTIALS_SCOPE_INVALID');
    let base: Policy;
    try { base = cosObjectSessionPolicy({ bucket, region, prefix: keyPrefix }); }
    catch { return fail('SCOPED_CREDENTIALS_SCOPE_INVALID'); }
    let scope: ScopedCosScope, policy: Policy;
    if (kind === 'publication') {
      if (record.authorization && (record.authorization.accountRevision !== access!.accountRevision ||
        record.authorization.generation !== access!.generation || record.authorization.credentialRevision !== access!.credentialRevision))
        fail('SCOPED_CREDENTIALS_SCOPE_DENIED');
      const publishNotAfterMs = record.publishNotAfterMs;
      if (!['REGISTERED', 'BOUND', 'PREPARED'].includes(record.state) || !validDeadline(publishNotAfterMs))
        return fail('SCOPED_CREDENTIALS_SCOPE_DENIED');
      if (record.reference && record.reference.encryption !== 'AES256') fail('SCOPED_CREDENTIALS_SCOPE_DENIED');
      if (now() >= publishNotAfterMs) fail('SCOPED_CREDENTIALS_SCOPE_EXPIRED');
      scope = { ...lookup, kind, bucket, region, keyPrefix, businessNotAfterMs: publishNotAfterMs };
      policy = { version: base.version, statement: [
        { ...base.statement[0], action: base.statement[0].action.filter(action => action !== 'name/cos:DeleteObject') },
        base.statement[2],
      ] };
    } else {
      if (record.state !== 'COMMITTED' || !record.reference || !incarnation) return fail('SCOPED_CREDENTIALS_SCOPE_DENIED');
      let reference;
      try { reference = exactReference(record.reference); } catch { return fail('SCOPED_CREDENTIALS_SCOPE_INVALID'); }
      if (reference.encryption !== 'AES256' || reference.bucket !== bucket || reference.region !== region ||
          reference.sha256 !== record.contentHash || reference.size !== record.size || !reference.key.startsWith(keyPrefix) ||
          reference.key.length === keyPrefix.length || /[*?]/.test(reference.key)) fail('SCOPED_CREDENTIALS_SCOPE_INVALID');
      const opened = await call('asset.gateway.open', { realm: lookup.realm, owner: lookup.owner, incarnation }) as GatewayOpen;
      const gatewayNotAfterMs = opened?.gatewayNotAfterMs;
      if (!opened || opened.incarnation !== incarnation || opened.release !== false || opened.serviceEpoch !== record.serviceEpoch ||
          !validDeadline(gatewayNotAfterMs)) return fail('SCOPED_CREDENTIALS_SCOPE_DENIED');
      if (now() >= gatewayNotAfterMs) fail('SCOPED_CREDENTIALS_SCOPE_EXPIRED');
      scope = { ...lookup, kind, incarnation, bucket, region, key: reference.key,
        businessNotAfterMs: gatewayNotAfterMs, serviceEpoch: record.serviceEpoch };
      policy = { version: base.version, statement: [{ effect: 'allow', action: ['name/cos:GetObject', 'name/cos:HeadObject'],
        resource: [base.statement[1].resource[0] + reference.key.slice(keyPrefix.length)] }] };
    }
    return { scope, policy, fingerprint: digest({ scope, policy }) };
  }
  async function fresh(kind: 'publication' | 'read', lookup: Lookup, incarnation?: string): Promise<ValidatedScope> {
    try { return await freshUnchecked(kind, lookup, incarnation); }
    catch (error) {
      if (error instanceof Error && ['SCOPED_CREDENTIALS_SCOPE_UNAVAILABLE','SCOPED_CREDENTIALS_SCOPE_INVALID',
        'SCOPED_CREDENTIALS_SCOPE_DENIED','SCOPED_CREDENTIALS_SCOPE_EXPIRED','SCOPED_CREDENTIALS_CLOCK_INVALID'].includes(error.message)) throw error;
      return fail('SCOPED_CREDENTIALS_SCOPE_INVALID');
    }
  }
  function register(kind: 'publication' | 'read', lookup: Lookup, incarnation?: string): StorageCredentialProvider {
    const key = JSON.stringify([kind, lookup.realm, lookup.owner, lookup.intentId, incarnation ?? null]);
    let entry = entries.get(key);
    if (!entry) { entry = { scopeId: randomUUID(), kind, businessNotAfterMs: null }; entries.set(key, entry); }
    const current = entry;
    return async () => {
      const authorized = await fresh(kind, lookup, incarnation);
      current.businessNotAfterMs = authorized.scope.businessNotAfterMs;
      if (current.unknownIssueId) fail('SCOPED_CREDENTIALS_UNKNOWN');
      const instant = now();
      if (instant >= authorized.scope.businessNotAfterMs) fail('SCOPED_CREDENTIALS_SCOPE_EXPIRED');
      if (current.identity?.fingerprint === authorized.fingerprint && instant < current.identity.expirationMs - 60_000)
        return identityCopy(current.identity.credentials);
      if (!current.inflight) {
        const issueId = randomUUID(), started = now();
        if (started >= authorized.scope.businessNotAfterMs) fail('SCOPED_CREDENTIALS_SCOPE_EXPIRED');
        if (!Number.isSafeInteger(started + durationSeconds * 1000 + 120_000)) fail('SCOPED_CREDENTIALS_CLOCK_INVALID');
        const scope = Object.freeze({ ...authorized.scope });
        const policy = Object.freeze({ ...authorized.policy, statement: Object.freeze(authorized.policy.statement.map(statement =>
          Object.freeze({ ...statement, action: Object.freeze([...statement.action]), resource: Object.freeze([...statement.resource]) }))) }) as unknown as Policy;
        const task = (async () => {
          try {
            const result = await options.issue({ scope, policy, durationSeconds, sessionName: `duli-${issueId}` });
            const finished = now();
            const accessKeyId = result?.accessKeyId, secretAccessKey = result?.secretAccessKey,
              sessionToken = result?.sessionToken, expiration = result?.expiration;
            if (!validString(accessKeyId) || !validString(secretAccessKey) || !validString(sessionToken) ||
                !(expiration instanceof Date)) return fail('SCOPED_CREDENTIALS_ISSUE_INVALID');
            const expirationMs = expiration.getTime();
            if (!Number.isSafeInteger(expirationMs) || expirationMs <= finished + 60_000 ||
                expirationMs > started + durationSeconds * 1000 + 120_000) fail('SCOPED_CREDENTIALS_ISSUE_INVALID');
            current.identity = { credentials: { accessKeyId, secretAccessKey,
              sessionToken, expiration: new Date(expirationMs) }, fingerprint: authorized.fingerprint, expirationMs };
          } catch {
            current.unknownIssueId = issueId;
            fail('SCOPED_CREDENTIALS_UNKNOWN');
          }
        })();
        current.inflight = task;
        void task.finally(() => { if (current.inflight === task) current.inflight = undefined; }).catch(() => {});
      }
      await current.inflight;
      const rechecked = await fresh(kind, lookup, incarnation);
      current.businessNotAfterMs = rechecked.scope.businessNotAfterMs;
      if (current.unknownIssueId) fail('SCOPED_CREDENTIALS_UNKNOWN');
      const identity = current.identity;
      if (!identity || identity.fingerprint !== rechecked.fingerprint || identity.fingerprint !== authorized.fingerprint)
        return fail('SCOPED_CREDENTIALS_SCOPE_CHANGED');
      const returnedAt = now();
      if (returnedAt >= rechecked.scope.businessNotAfterMs) fail('SCOPED_CREDENTIALS_SCOPE_EXPIRED');
      if (returnedAt >= identity.expirationMs - 60_000) fail('SCOPED_CREDENTIALS_EXPIRED');
      return identityCopy(identity.credentials);
    };
  }
  return {
    forPublication(value: Lookup): StorageCredentialProvider {
      requireKeys(value, ['realm', 'owner', 'intentId']);
      return register('publication', input('asset.lookup', value));
    },
    forRead(value: ReadLookup): StorageCredentialProvider {
      requireKeys(value, ['realm', 'owner', 'intentId', 'incarnation']);
      try {
        const lookup = input('asset.lookup', { realm: value.realm, owner: value.owner, intentId: value.intentId });
        const gateway = input('asset.gateway.open', { realm: value.realm, owner: value.owner, incarnation: value.incarnation });
        return register('read', lookup, gateway.incarnation);
      } catch { return fail('SCOPED_CREDENTIALS_INPUT_INVALID'); }
    },
    status() {
      const instant = now();
      return { volatile: true, durationSeconds, scopes: [...entries.values()].map(entry => ({
        scopeId: entry.scopeId, kind: entry.kind, state: entry.unknownIssueId ? 'UNKNOWN' : entry.inflight ? 'ISSUING' :
          entry.businessNotAfterMs !== null && instant >= entry.businessNotAfterMs ? 'BUSINESS_EXPIRED' :
          !entry.identity ? 'EMPTY' : instant >= entry.identity.expirationMs ? 'EXPIRED' :
          instant >= entry.identity.expirationMs - 60_000 ? 'REFRESH_DUE' : 'CACHED',
        businessNotAfterMs: entry.businessNotAfterMs, stsExpirationMs: entry.identity?.expirationMs ?? null,
        ...(entry.unknownIssueId ? { issueId: entry.unknownIssueId } : {}),
      })) };
    },
    acknowledgeUnknown(id: string) {
      if (typeof id !== 'string' || !id) fail('SCOPED_CREDENTIALS_ACK_INVALID');
      const entry = [...entries.values()].find(item => item.unknownIssueId && (item.scopeId === id || item.unknownIssueId === id));
      if (!entry || entry.inflight) return fail('SCOPED_CREDENTIALS_ACK_INVALID');
      entry.unknownIssueId = undefined;
    },
  };
}
