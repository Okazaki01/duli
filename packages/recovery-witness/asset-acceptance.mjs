import { canonical, checked, digest, publicKey, WitnessError } from './protocol.mjs';

export const ASSET_ACCEPTANCE_POLICY = Object.freeze({ name: 'asset-deadline-v1', version: 1 });

// Missing and explicitly null asset state have the same meaning in legacy ledgers.
export function requiresAssetAcceptance(beforeState, batch) {
  return (typeof batch?.payload?.action === 'string' && batch.payload.action.startsWith('asset.')) ||
    canonical(beforeState?.assets ?? null) !== canonical(batch?.payload?.state?.assets ?? null);
}

const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function checkedAcceptance(envelope, trust) {
  if (!trust || typeof trust.rootId !== 'string' || !trust.rootId || typeof trust.publicKey !== 'string') throw Error();
  if (!envelope || Object.getPrototypeOf(envelope) !== Object.prototype ||
      canonical(Object.keys(envelope).sort()) !== canonical(['signature','value'])) throw Error();
  const key = publicKey(trust.publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw Error();
  const value = checked(envelope, key);
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      canonical(Object.keys(value).sort()) !== canonical(['acceptedAtMs','commandKey','hash','policy','realm','requestHash','rootId','seq','version']) ||
      value.version !== 1 || typeof value.realm !== 'string' || !value.realm || value.rootId !== trust.rootId ||
      !Number.isSafeInteger(value.seq) || value.seq < 1 || !isHash(value.hash) || !isHash(value.commandKey) || !isHash(value.requestHash) ||
      value.policy !== ASSET_ACCEPTANCE_POLICY.name || !Number.isSafeInteger(value.acceptedAtMs) || value.acceptedAtMs < 0) throw Error();
  return value;
}

// Always map malformed envelopes, keys and failed bindings to one public error.
export function verifyAssetAcceptance(envelope, batch, trust) {
  try {
    if (!batch || !batch.payload || batch.hash !== digest(batch.payload) || batch.payload.requestHash !== batch.requestHash ||
        canonical(batch.payload.acceptancePolicy ?? null) !== canonical(ASSET_ACCEPTANCE_POLICY)) throw Error();
    const value = checkedAcceptance(envelope, trust);
    if (value.realm !== batch.payload.realm || value.seq !== batch.seq || value.hash !== batch.hash ||
        value.commandKey !== batch.commandKey || value.requestHash !== batch.requestHash) throw Error();
    return value;
  } catch { throw new WitnessError('ASSET_ACCEPTANCE_INVALID'); }
}

// Verify a Root decision against the caller's original request and its lease deadline.
export function verifyAssetRequestAcceptance(envelope, expected, trust) {
  try {
    const value = checkedAcceptance(envelope, trust);
    if (!expected || typeof expected.realm !== 'string' || !expected.realm || !isHash(expected.commandKey) || !isHash(expected.requestHash) ||
        !Number.isSafeInteger(expected.notAfterMs) || expected.notAfterMs < 0 ||
        value.realm !== expected.realm || value.commandKey !== expected.commandKey || value.requestHash !== expected.requestHash ||
        value.acceptedAtMs >= expected.notAfterMs) throw Error();
    return value;
  } catch { throw new WitnessError('ASSET_ACCEPTANCE_INVALID'); }
}
