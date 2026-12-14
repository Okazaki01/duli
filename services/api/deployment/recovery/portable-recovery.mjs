import { randomUUID } from 'node:crypto';
import { mkdir, cp, copyFile, rename, rm, lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { verifyPackage, validateReceipt, latestBackup } from './backup.mjs';
import { localRecoveryKey, savePortableIdentity, portableIdentity, ENVELOPE_FILE } from './key-custody.mjs';
import { privateDirectory, safeAncestors, loadSealed, saveSealed, atomicJson, fileSha, requireThat, uuidPattern } from './windows-common.mjs';

async function exists(path) { return lstat(path).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)); }
function inside(parent, child) {
  const value = relative(resolve(parent), resolve(child));
  return value === '' || (value !== '..' && !value.startsWith('..' + sep) && !isAbsolute(value));
}
function binding(identity, keyId) {
  const receipt = identity.receipt;
  return { backupId: identity.backupId, keyId, repositoryId: receipt.repositoryId, snapshotId: receipt.snapshotId,
    manifestSha256: receipt.manifestSha256, inventorySha256: receipt.inventorySha256 };
}
async function markPortable(directory, identity, master) {
  await atomicJson(join(directory, 'portable-status.json'), { ...binding(identity, master.keyId), status: 'PORTABLE_READY',
    envelopeSha256: await fileSha(join(directory, ENVELOPE_FILE)), verifiedAtUtc: new Date().toISOString() });
}
async function prepareImportRoot(root) {
  const parent = dirname(root);
  let existing = parent;
  while (!(await exists(existing))) existing = dirname(existing);
  await safeAncestors(existing);
  await mkdir(parent, { recursive: true });
  await safeAncestors(parent);
  const marker = join(root, '.import-root.dpapi.json');
  const expected = { format: 'duli-portable-import-root-v1', directory: root };
  if (await exists(root)) {
    await safeAncestors(root);
    if (await exists(marker)) {
      let owned;
      try { owned = await loadSealed(marker); } catch { throw Error('IMPORT_DIRECTORY_NOT_OWNED'); }
      requireThat(isDeepStrictEqual(owned, expected), 'IMPORT_DIRECTORY_NOT_OWNED');
    } else {
      requireThat((await readdir(root)).length === 0, 'IMPORT_DIRECTORY_NOT_OWNED');
    }
  }
  await privateDirectory(root);
  if (!(await exists(marker))) await saveSealed(marker, expected);
}

export async function upgradePortableBackup(directory, backupRoot, progress = console.log) {
  const { sealed: identity, manifest } = await verifyPackage(directory, { progress });
  const master = await localRecoveryKey(backupRoot);
  requireThat(!identity.portableKeyId || identity.portableKeyId === master.keyId, 'PORTABLE_KEY_ID_CHANGED');
  const pinFile = join(directory, 'portable-binding.dpapi.json');
  const expected = binding(identity, master.keyId);
  if (await exists(pinFile)) requireThat(isDeepStrictEqual(await loadSealed(pinFile), expected), 'PORTABLE_BINDING_CONFLICT');
  else await saveSealed(pinFile, expected);
  await savePortableIdentity(directory, identity, master);
  await markPortable(directory, identity, master);
  return { status: 'PORTABLE_READY', ...expected, backupDateUtc: manifest.createdAtUtc, releaseId: manifest.source.releaseId };
}

export async function importPortableBackup(sourceDirectory, keyPath, destinationRoot, progress = console.log) {
  const source = resolve(sourceDirectory), root = join(resolve(destinationRoot), '独砺导入备份'), backupId = basename(source);
  requireThat(uuidPattern.test(backupId), 'SELECT_COMPLETE_BACKUP_DIRECTORY');
  requireThat(!inside(source, root) && !inside(root, source), 'IMPORT_SOURCE_DESTINATION_OVERLAP');
  const opened = await portableIdentity(source, keyPath, backupId);
  validateReceipt(opened.identity.receipt, backupId);
  progress('正在用独立恢复密钥验证所选备份。');
  const original = await verifyPackage(source, { identity: opened.identity, progress });
  progress('所选备份日期 ' + original.manifest.createdAtUtc + '，服务版本 ' + original.manifest.source.releaseId + '。');
  await prepareImportRoot(root);
  const final = join(root, backupId);
  if (await exists(final)) {
    let current;
    try { current = await verifyPackage(final, { progress }); } catch { throw Error('IMPORT_DESTINATION_CONFLICT'); }
    requireThat(isDeepStrictEqual(binding(current.sealed, opened.keyId), binding(opened.identity, opened.keyId)), 'IMPORT_DESTINATION_CONFLICT');
    requireThat(isDeepStrictEqual(current.sealed, opened.identity), 'IMPORT_DESTINATION_IDENTITY_CONFLICT');
    const id = await latestBackup(root, progress);
    return { status: 'PORTABLE_IMPORTED', backupId, directory: final, keyId: opened.keyId, reused: true, latestBackupId: id };
  }
  const session = randomUUID(), sessionsRoot = join(root, '.imports'), work = join(sessionsRoot, session);
  const partial = join(work, backupId + '.partial');
  await privateDirectory(partial);
  try {
    await cp(join(source, 'repository'), join(partial, 'repository'), { recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true });
    await copyFile(join(source, 'inventory.json'), join(partial, 'inventory.json'));
    await copyFile(join(source, ENVELOPE_FILE), join(partial, ENVELOPE_FILE));
    // Reopen the copied envelope with the selected independent key, closing a source-change window.
    const copied = await portableIdentity(partial, keyPath, backupId);
    requireThat(isDeepStrictEqual(copied.identity, opened.identity), 'IMPORT_ENVELOPE_CHANGED');
    await verifyPackage(partial, { identity: copied.identity, progress });
    await saveSealed(join(partial, 'identity.dpapi.json'), copied.identity);
    const rebound = await loadSealed(join(partial, 'identity.dpapi.json'));
    requireThat(isDeepStrictEqual(rebound, copied.identity), 'IMPORTED_DPAPI_BINDING_FAILED');
    await atomicJson(join(partial, 'portable-status.json'), { ...binding(copied.identity, copied.keyId), status: 'PORTABLE_READY',
      envelopeSha256: await fileSha(join(partial, ENVELOPE_FILE)), verifiedAtUtc: new Date().toISOString() });
    await atomicJson(join(partial, 'completed.json'), { backupId, status: 'OFF_HOST_VERIFIED',
      atUtc: original.manifest.createdAtUtc, importedAtUtc: new Date().toISOString(), importedFromPortable: true,
      cipherBytes: original.cipherBytes, portableStatus: 'PORTABLE_READY', portableKeyId: copied.keyId });
    requireThat(!(await exists(final)), 'IMPORT_DESTINATION_CONFLICT');
    await rename(partial, final);
    await latestBackup(root, progress);
    return { status: 'PORTABLE_IMPORTED', backupId, directory: final, keyId: copied.keyId, reused: false,
      backupDateUtc: original.manifest.createdAtUtc, releaseId: original.manifest.source.releaseId };
  } finally {
    requireThat(uuidPattern.test(session) && dirname(work) === sessionsRoot, 'IMPORT_CLEANUP_PATH_INVALID');
    await rm(work, { recursive: true, force: true });
  }
}
