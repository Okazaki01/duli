import { randomBytes, randomUUID, createCipheriv, createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';

const KEY_FORMAT = 'duli-recovery-master-key-v1';
const ENVELOPE_FORMAT = 'duli-recovery-envelope-v1';
const SOURCE_ID = 'DULI-SH-CORE-01';
const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX64 = /^[a-f0-9]{64}$/;

function requireValue(condition, code) { if (!condition) throw Error(code); }
function exactKeys(value, keys, code) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort()), code);
}
function decode(value, bytes, code) {
  requireValue(typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value), code);
  const decoded = Buffer.from(value, 'base64url');
  requireValue(decoded.toString('base64url') === value && (!bytes || decoded.length === bytes), code);
  return decoded;
}
export function newRecoveryKey() {
  return { format: KEY_FORMAT, keyId: randomUUID(), createdAtUtc: new Date().toISOString(), key: randomBytes(32).toString('base64url') };
}
export function validateRecoveryKey(key) {
  exactKeys(key, ['format','keyId','createdAtUtc','key'], 'RECOVERY_MASTER_KEY_INVALID');
  requireValue(key.format === KEY_FORMAT && UUID.test(key.keyId) && Number.isFinite(Date.parse(key.createdAtUtc)), 'RECOVERY_MASTER_KEY_INVALID');
  return decode(key.key, 32, 'RECOVERY_MASTER_KEY_INVALID');
}
export function keyFingerprint(key) {
  return createHash('sha256').update(validateRecoveryKey(key)).digest('hex');
}
export function sameRecoveryKey(left, right) {
  return left.keyId === right.keyId && timingSafeEqual(validateRecoveryKey(left), validateRecoveryKey(right));
}
function aad(envelope) {
  return Buffer.from(JSON.stringify([ENVELOPE_FORMAT, 'AES-256-GCM', envelope.keyId, envelope.backupId, SOURCE_ID]), 'utf8');
}
function identityShape(identity) {
  requireValue(identity && UUID.test(identity.backupId) && HEX64.test(identity.password) &&
    identity.receipt?.backupId === identity.backupId && identity.receipt?.source?.id === SOURCE_ID &&
    identity.receipt?.status === 'EXPORTED', 'PORTABLE_IDENTITY_INVALID');
}
export function sealRecoveryIdentity(identity, master) {
  const key = validateRecoveryKey(master);
  identityShape(identity);
  requireValue(!identity.portableKeyId || identity.portableKeyId === master.keyId, 'PORTABLE_KEY_ID_CHANGED');
  const envelope = { format: ENVELOPE_FORMAT, algorithm: 'AES-256-GCM', keyId: master.keyId,
    backupId: identity.backupId, sourceId: SOURCE_ID, nonce: randomBytes(12).toString('base64url') };
  const cipher = createCipheriv('aes-256-gcm', key, decode(envelope.nonce, 12, 'RECOVERY_NONCE_INVALID'));
  cipher.setAAD(aad(envelope));
  envelope.ciphertext = Buffer.concat([cipher.update(JSON.stringify(identity), 'utf8'), cipher.final()]).toString('base64url');
  envelope.tag = cipher.getAuthTag().toString('base64url');
  return envelope;
}
export function openRecoveryIdentity(envelope, master, backupId) {
  exactKeys(envelope, ['format','algorithm','keyId','backupId','sourceId','nonce','ciphertext','tag'], 'RECOVERY_ENVELOPE_INVALID');
  const key = validateRecoveryKey(master);
  requireValue(envelope.format === ENVELOPE_FORMAT && envelope.algorithm === 'AES-256-GCM' &&
    envelope.sourceId === SOURCE_ID && UUID.test(envelope.backupId) && envelope.backupId === backupId, 'RECOVERY_ENVELOPE_BINDING_INVALID');
  requireValue(envelope.keyId === master.keyId, 'RECOVERY_MASTER_KEY_MISMATCH');
  requireValue(typeof envelope.ciphertext === 'string' && envelope.ciphertext.length <= 131072, 'RECOVERY_ENVELOPE_TOO_LARGE');
  const decipher = createDecipheriv('aes-256-gcm', key, decode(envelope.nonce, 12, 'RECOVERY_NONCE_INVALID'));
  decipher.setAAD(aad(envelope));
  decipher.setAuthTag(decode(envelope.tag, 16, 'RECOVERY_TAG_INVALID'));
  let identity;
  try {
    const clear = Buffer.concat([decipher.update(decode(envelope.ciphertext, null, 'RECOVERY_CIPHERTEXT_INVALID')), decipher.final()]);
    identity = JSON.parse(clear.toString('utf8'));
  } catch { throw Error('RECOVERY_ENVELOPE_AUTHENTICATION_FAILED'); }
  identityShape(identity);
  requireValue(identity.backupId === backupId, 'RECOVERY_ENVELOPE_BINDING_INVALID');
  requireValue(!identity.portableKeyId || identity.portableKeyId === master.keyId, 'PORTABLE_KEY_ID_CHANGED');
  return identity;
}
