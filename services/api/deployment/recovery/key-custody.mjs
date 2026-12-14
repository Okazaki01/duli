import { readFile, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { newRecoveryKey, validateRecoveryKey, keyFingerprint, sameRecoveryKey,
  sealRecoveryIdentity, openRecoveryIdentity } from './portable-key.mjs';
import { privateDirectory, privateFile, safeAncestors, regular, loadSealed, saveSealed, requireThat, atomicJson } from './windows-common.mjs';

export const ENVELOPE_FILE = 'identity.portable.json';
const CACHE_FILE = 'key-custody.dpapi.json';

export async function readRecoveryKey(path) {
  await regular(path, 16384);
  let value;
  try { value = JSON.parse((await readFile(path, 'utf8')).replace(/^\ufeff/, '')); }
  catch { throw Error('RECOVERY_MASTER_KEY_INVALID'); }
  validateRecoveryKey(value);
  return value;
}
export function requireIndependentLocation(keyPath, backupRoot) {
  const relation = relative(resolve(backupRoot), resolve(keyPath));
  requireThat(relation === '..' || relation.startsWith('..' + sep) || isAbsolute(relation), 'RECOVERY_KEY_MUST_BE_OUTSIDE_BACKUPS');
}
async function exists(path) { return lstat(path).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)); }

export async function localRecoveryKey(backupRoot, expectedKeyId) {
  requireThat(await exists(join(backupRoot, CACHE_FILE)), 'RECOVERY_KEY_SETUP_REQUIRED');
  const cached = await loadSealed(join(backupRoot, CACHE_FILE));
  requireThat(cached.status === 'EXTERNAL_COPY_VERIFIED', 'RECOVERY_KEY_CUSTODY_INCOMPLETE');
  validateRecoveryKey(cached.master);
  requireThat(cached.fingerprint === keyFingerprint(cached.master) && (!expectedKeyId || cached.master.keyId === expectedKeyId), 'RECOVERY_KEY_CUSTODY_MISMATCH');
  return cached.master;
}

export async function prepareRecoveryKey(backupRoot, custodyDirectory) {
  requireIndependentLocation(custodyDirectory, backupRoot);
  await privateDirectory(backupRoot);
  const cachePath = join(backupRoot, CACHE_FILE);
  let cached;
  if (await exists(cachePath)) {
    cached = await loadSealed(cachePath);
    validateRecoveryKey(cached.master);
    requireThat(cached.fingerprint === keyFingerprint(cached.master), 'RECOVERY_KEY_CUSTODY_MISMATCH');
    if (resolve(cached.externalDirectory) !== resolve(custodyDirectory)) {
      requireThat(cached.status === 'PENDING_EXTERNAL_COPY', 'RECOVERY_KEY_CUSTODY_LOCATION_CHANGED');
      cached = { ...cached, externalDirectory: resolve(custodyDirectory),
        externalFile: join(resolve(custodyDirectory), '独砺恢复密钥-' + cached.master.keyId + '.duli-key') };
      await saveSealed(cachePath, cached);
    }
  } else {
    const master = newRecoveryKey();
    cached = { status: 'PENDING_EXTERNAL_COPY', master, fingerprint: keyFingerprint(master),
      externalDirectory: resolve(custodyDirectory), externalFile: join(resolve(custodyDirectory), '独砺恢复密钥-' + master.keyId + '.duli-key') };
    await saveSealed(cachePath, cached);
  }
  await mkdir(custodyDirectory, { recursive: true });
  await safeAncestors(custodyDirectory);
  requireIndependentLocation(cached.externalFile, backupRoot);
  requireThat(relative(resolve(custodyDirectory), resolve(cached.externalFile)) === '独砺恢复密钥-' + cached.master.keyId + '.duli-key', 'RECOVERY_KEY_CUSTODY_PATH_INVALID');
  if (await exists(cached.externalFile)) {
    const external = await readRecoveryKey(cached.externalFile);
    requireThat(sameRecoveryKey(external, cached.master), 'RECOVERY_EXTERNAL_KEY_CONFLICT');
  } else {
    const temporary = join(resolve(custodyDirectory), '.duli-key-write-' + randomUUID());
    await privateDirectory(temporary);
    try {
      const candidate = join(temporary, 'recovery-key.json');
      await atomicJson(candidate, cached.master);
      await privateFile(candidate, { administratorsRead: true });
      requireThat(!(await exists(cached.externalFile)), 'RECOVERY_EXTERNAL_KEY_CONFLICT');
      await rename(candidate, cached.externalFile);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  await privateFile(cached.externalFile, { administratorsRead: true });
  const external = await readRecoveryKey(cached.externalFile);
  requireThat(sameRecoveryKey(external, cached.master), 'RECOVERY_EXTERNAL_KEY_VERIFICATION_FAILED');
  await saveSealed(cachePath, { ...cached, status: 'EXTERNAL_COPY_VERIFIED', verifiedAtUtc: new Date().toISOString() });
  return { status: 'EXTERNAL_COPY_VERIFIED', keyId: cached.master.keyId, fingerprint: cached.fingerprint, path: cached.externalFile };
}

export async function savePortableIdentity(directory, identity, master) {
  const target = join(directory, ENVELOPE_FILE);
  if (await exists(target)) {
    await regular(target, 262144);
    const existing = JSON.parse(await readFile(target, 'utf8'));
    const restored = openRecoveryIdentity(existing, master, identity.backupId);
    requireThat(isDeepStrictEqual(restored, identity), 'PORTABLE_IDENTITY_CONFLICT');
    return { keyId: master.keyId, reused: true };
  }
  const envelope = sealRecoveryIdentity(identity, master);
  // The launcher serializes operations. Existing authenticated envelopes are reused.
  await atomicJson(target, envelope);
  const restored = openRecoveryIdentity(JSON.parse(await readFile(target, 'utf8')), master, identity.backupId);
  requireThat(isDeepStrictEqual(restored, identity), 'PORTABLE_IDENTITY_ROUNDTRIP_FAILED');
  return { keyId: master.keyId, reused: false };
}

export async function portableIdentity(directory, keyPath, backupId) {
  requireIndependentLocation(keyPath, directory);
  const master = await readRecoveryKey(keyPath);
  await regular(join(directory, ENVELOPE_FILE), 262144);
  let envelope;
  try { envelope = JSON.parse(await readFile(join(directory, ENVELOPE_FILE), 'utf8')); }
  catch { throw Error('RECOVERY_ENVELOPE_INVALID'); }
  return { identity: openRecoveryIdentity(envelope, master, backupId), keyId: master.keyId, fingerprint: keyFingerprint(master) };
}
