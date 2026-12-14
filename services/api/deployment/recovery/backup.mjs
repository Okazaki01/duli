import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, mkdir, rename, stat, readdir } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { join, basename } from 'node:path';
import { protocol, uuidPattern, shaPattern, requireThat, sha, fileSha, regular, treeFiles, privateDirectory,
  saveSealed, loadSealed, atomicJson, run, restic } from './windows-common.mjs';
import { localRecoveryKey, savePortableIdentity } from './key-custody.mjs';

export function validateReceipt(receipt, backupId) {
  requireThat(receipt.status === 'EXPORTED' && receipt.protocol === protocol.protocol && receipt.backupId === backupId &&
    receipt.source?.id === protocol.sourceId && receipt.source?.target === protocol.sourceTarget &&
    uuidPattern.test(receipt.source?.generation) && /^[a-zA-Z0-9_.-]{1,100}$/.test(receipt.source?.releaseId) &&
    shaPattern.test(receipt.repositoryId) && shaPattern.test(receipt.snapshotId) && shaPattern.test(receipt.manifestSha256) &&
    shaPattern.test(receipt.inventorySha256) && receipt.rootPath === protocol.stagingRoot + '/' + backupId &&
    receipt.spoolPath === protocol.transferRoot + '/' + backupId && receipt.repoBytes > 0 &&
    receipt.plaintextCleanup === 'REMOVED', 'EXPORT_RECEIPT_INVALID');
}
export function validateManifest(manifest, receipt) {
  requireThat(manifest.protocol === protocol.protocol && manifest.version === 1 && manifest.backupId === receipt.backupId &&
    manifest.scope === protocol.controlScope && JSON.stringify(manifest.source) === JSON.stringify(receipt.source) &&
    JSON.stringify(manifest.excludedDomains) === JSON.stringify(protocol.excludedDomains), 'MANIFEST_IDENTITY_INVALID');
  requireThat(manifest.database?.adminCodeRequired === true && manifest.database.activeAdmins > 0 &&
    manifest.database.versionNumber >= 180000 && manifest.database.versionNumber < 190000, 'DATABASE_SCOPE_INVALID');
  const migrations = manifest.database.migrations;
  const numbers = migrations?.map(row => Number(/^(\d{3})_.+\.sql$/.exec(row.version)?.[1])).sort((a, b) => a - b);
  requireThat(JSON.stringify(numbers) === JSON.stringify([...Array.from({ length: 40 }, (_, i) => i + 1), 45]) &&
    migrations.every(row => shaPattern.test(row.sha256)), 'MIGRATION_SET_INVALID');
  requireThat(Array.isArray(manifest.files) && manifest.files.length === 4 &&
    JSON.stringify(manifest.files.map(row => row.path).sort()) === JSON.stringify([...protocol.requiredDataFiles].sort()) &&
    manifest.files.every(row => Number.isSafeInteger(row.bytes) && row.bytes > 0 && shaPattern.test(row.sha256)), 'MANIFEST_FILES_INVALID');
  for (const service of ['api', 'database', 'edge']) {
    const image = manifest.images?.[service], file = manifest.files.find(row => row.path === 'images/' + service + '.tar');
    requireThat(image && /^sha256:[a-f0-9]{64}$/.test(image.imageID) && image.os === 'linux' && image.architecture === 'amd64' &&
      image.archiveTag === 'duli-recovery-s82/' + manifest.backupId + ':' + service && image.archivePath === file.path &&
      image.archiveBytes === file.bytes && image.archiveSha256 === file.sha256, 'IMAGE_MANIFEST_INVALID');
  }
}
export async function verifyPackage(directory, { outputDirectory, progress = () => {}, identity } = {}) {
  // The portable import path supplies an identity only after authenticated decryption.
  // User-facing commands accept file paths and never accept a clear identity document.
  const sealed = identity ?? await loadSealed(join(directory, 'identity.dpapi.json'));
  requireThat(uuidPattern.test(sealed.backupId) && shaPattern.test(sealed.password), 'SEALED_IDENTITY_INVALID');
  const { receipt, password, backupId } = sealed;
  requireThat([backupId, backupId + '.partial'].includes(basename(directory)), 'PACKAGE_DIRECTORY_BINDING_INVALID');
  validateReceipt(receipt, backupId);
  await regular(join(directory, 'inventory.json'), 4 * 1024 * 1024);
  const raw = await readFile(join(directory, 'inventory.json'));
  requireThat(sha(raw) === receipt.inventorySha256, 'INVENTORY_HASH_MISMATCH');
  const inventory = JSON.parse(raw);
  requireThat(inventory.backupId === backupId && Array.isArray(inventory.files), 'INVENTORY_INVALID');
  const actual = await treeFiles(join(directory, 'repository'));
  requireThat(JSON.stringify(actual) === JSON.stringify(inventory.files.map(row => row.path)), 'REPOSITORY_FILE_SET_MISMATCH');
  let total = 0;
  for (const item of inventory.files) {
    requireThat(/^(config|keys\/[a-f0-9]+|snapshots\/[a-f0-9]+|index\/[a-f0-9]+|data\/[a-f0-9]{2}\/[a-f0-9]+)$/.test(item.path) &&
      shaPattern.test(item.sha256) && Number.isSafeInteger(item.bytes) && item.bytes > 0, 'INVENTORY_PATH_INVALID');
    const path = join(directory, 'repository', item.path);
    requireThat((await regular(path)).size === item.bytes && await fileSha(path) === item.sha256, 'CIPHERTEXT_HASH_MISMATCH');
    total += item.bytes;
  }
  requireThat(total === receipt.repoBytes, 'REPOSITORY_SIZE_MISMATCH');
  const repo = join(directory, 'repository');
  const command = async args => JSON.parse((await restic(repo, password, ['--no-lock', ...args])).toString('utf8'));
  requireThat((await command(['cat', 'config'])).id === receipt.repositoryId, 'REPOSITORY_ID_MISMATCH');
  const snapshots = await command(['snapshots', '--json']);
  requireThat(snapshots.length === 1 && snapshots[0].id === receipt.snapshotId &&
    JSON.stringify(snapshots[0].paths) === JSON.stringify([receipt.rootPath]), 'SNAPSHOT_ID_MISMATCH');
  const listing = (await restic(repo, password, ['--no-lock', 'ls', '--json', receipt.snapshotId])).toString('utf8').trim().split(/\r?\n/).map(JSON.parse);
  const allowedFiles = ['recovery-manifest.json', ...protocol.requiredDataFiles].map(name => receipt.rootPath + '/' + name).sort();
  const found = [];
  for (const node of listing) {
    if (node.struct_type === 'snapshot') continue;
    const path = node.path;
    if (node.type === 'file') { requireThat(allowedFiles.includes(path), 'SNAPSHOT_EXTRA_FILE'); found.push(path); }
    else requireThat(node.type === 'dir' && (receipt.rootPath === path || receipt.rootPath.startsWith(path + '/') || path === receipt.rootPath + '/images'), 'SNAPSHOT_LINK_OR_PATH_INVALID');
  }
  requireThat(JSON.stringify(found.sort()) === JSON.stringify(allowedFiles), 'SNAPSHOT_FILE_SET_MISMATCH');
  const manifestRaw = await restic(repo, password, ['--no-lock', 'dump', receipt.snapshotId, receipt.rootPath + '/recovery-manifest.json'], { maxBytes: protocol.maxManifestBytes });
  requireThat(sha(manifestRaw) === receipt.manifestSha256, 'MANIFEST_HASH_MISMATCH');
  const manifest = JSON.parse(manifestRaw);
  validateManifest(manifest, receipt);
  progress('正在验证全部加密数据。');
  await restic(repo, password, ['--no-lock', 'check', '--read-data']);
  if (outputDirectory) await privateDirectory(outputDirectory);
  for (const file of manifest.files) {
    const digest = createHash('sha256'); let bytes = 0;
    const stream = new Writable({ write(chunk, encoding, done) { digest.update(chunk); bytes += chunk.length; done(); } });
    if (outputDirectory) {
      const { createWriteStream } = await import('node:fs');
      const path = join(outputDirectory, file.path);
      await mkdir(join(path, '..'), { recursive: true });
      const target = createWriteStream(path, { flags: 'wx' });
      stream._write = (chunk, encoding, done) => { digest.update(chunk); bytes += chunk.length; target.write(chunk, done); };
      stream._final = done => target.end(done);
      target.on('error', error => stream.destroy(error));
    }
    await restic(repo, password, ['--no-lock', 'dump', receipt.snapshotId, receipt.rootPath + '/' + file.path], { output: stream });
    await new Promise((accept, reject) => { stream.on('error', reject); stream.end(accept); });
    requireThat(bytes === file.bytes && digest.digest('hex') === file.sha256, 'PLAINTEXT_HASH_MISMATCH');
  }
  return { sealed, manifest, cipherBytes: total };
}
export async function recoverInitialKey(directory, backupId, root) {
  requireThat(uuidPattern.test(backupId) && basename(directory) === backupId + '.partial', 'INITIAL_KEY_PATH_INVALID');
  const key = join(directory, 'identity.dpapi.json');
  if (await stat(key).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) return;
  const names = await readdir(directory);
  const candidates = names.filter(name => /^identity\.dpapi\.json\.[a-f0-9-]{36}\.pending$/.test(name));
  requireThat(names.length === candidates.length && candidates.length <= 1, 'PARTIAL_INITIALIZATION_REQUIRES_REVIEW');
  if (!candidates.length) {
    await saveSealed(key, { backupId, password: randomBytes(32).toString('hex') });
    return;
  }
  let candidate;
  try { candidate = await loadSealed(join(directory, candidates[0])); } catch {
    // This exact state precedes the first remote call. Preserve the partial
    // initialization record before generating a fresh, locally sealed key.
    const fragments = join(root, '初始化残片');
    await privateDirectory(fragments);
    await rename(join(directory, candidates[0]), join(fragments, backupId + '-' + randomUUID() + '.json'));
    await saveSealed(key, { backupId, password: randomBytes(32).toString('hex') });
    return;
  }
  requireThat(candidate.backupId === backupId && shaPattern.test(candidate.password) && !candidate.receipt, 'PARTIAL_KEY_BINDING_INVALID');
  await rename(join(directory, candidates[0]), key);
}

export async function createBackup(root, progress = console.log, resumeId) {
  await privateDirectory(root);
  requireThat(!resumeId || uuidPattern.test(resumeId), 'RESUME_ID_INVALID');
  const backupId = resumeId ?? randomUUID();
  const directory = join(root, backupId + '.partial');
  let password;
  let master;
  if (resumeId) {
    const key = join(directory, 'identity.dpapi.json');
    await recoverInitialKey(directory, backupId, root);
    const previous = await loadSealed(key);
    requireThat(previous.backupId === backupId && shaPattern.test(previous.password), 'RESUME_IDENTITY_INVALID');
    password = previous.password;
    master = await localRecoveryKey(root, previous.portableKeyId);
    if (!previous.portableKeyId) await saveSealed(key, { ...previous, portableKeyId: master.keyId });
  } else {
    master = await localRecoveryKey(root);
    password = randomBytes(32).toString('hex');
    await privateDirectory(directory);
    await saveSealed(join(directory, 'identity.dpapi.json'), { backupId, password, portableKeyId: master.keyId });
  }
  progress('正在服务器生成加密恢复包，请保持窗口打开。');
  const result = await run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15',
    'duli', 'sudo -n /usr/bin/systemd-run --quiet --wait --pipe --collect --unit=duli-recovery-' + backupId +
    ' --property=MemoryMax=512M --property=CPUQuota=50% --property=LimitCORE=0 /usr/bin/python3 /opt/duli-recovery/export_snapshot.py --backup-id ' + backupId],
    { input: JSON.stringify({ backupId, password }) + '\n', timeout: 7200000, allowFailure: true });
  const lines = result.toString('utf8').split(/\r?\n/).filter(line => line.startsWith('DULI_RESULT='));
  requireThat(lines.length === 1, 'EXPORT_RESULT_MISSING');
  const receipt = JSON.parse(lines[0].slice(12));
  if (receipt.status === 'FAIL') throw Error(/^[A-Z0-9_]+$/.test(receipt.code) ? receipt.code : 'REMOTE_EXPORT_FAILED');
  validateReceipt(receipt, backupId);
  const identity = { backupId, password, receipt, portableKeyId: master.keyId };
  await saveSealed(join(directory, 'identity.dpapi.json'), identity);
  await savePortableIdentity(directory, identity, master);
  progress('正在把加密副本下载到这台电脑。');
  await run('scp', ['-q', '-r', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    'duli:' + receipt.spoolPath + '/repository', 'duli:' + receipt.spoolPath + '/inventory.json', directory], { timeout: 7200000 });
  await verifyPackage(directory, { progress });
  await atomicJson(join(directory, 'portable-status.json'), { backupId, keyId: master.keyId, status: 'PORTABLE_READY',
    envelopeSha256: await fileSha(join(directory, 'identity.portable.json')), verifiedAtUtc: new Date().toISOString() });
  await atomicJson(join(directory, 'completed.json'), { backupId, status: 'OFF_HOST_VERIFIED', atUtc: new Date().toISOString(), cipherBytes: receipt.repoBytes,
    portableStatus: 'PORTABLE_READY', portableKeyId: master.keyId });
  const final = join(root, backupId);
  await rename(directory, final);
  await atomicJson(join(root, 'latest.json'), { backupId });
  return { backupId, status: 'OFF_HOST_VERIFIED', directory: final, cipherBytes: receipt.repoBytes };
}

export async function latestBackup(root, progress = console.log) {
  const names = (await readdir(root).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))).filter(name => uuidPattern.test(name));
  const candidates = [];
  for (const backupId of names) {
    const completed = JSON.parse(await readFile(join(root, backupId, 'completed.json'), 'utf8').catch(error => error.code === 'ENOENT' ? 'null' : Promise.reject(error)));
    if (completed?.status === 'OFF_HOST_VERIFIED' && completed.backupId === backupId && Number.isFinite(Date.parse(completed.atUtc))) candidates.push(completed);
  }
  candidates.sort((a, b) => Date.parse(b.atUtc) - Date.parse(a.atUtc));
  if (!candidates.length) return null;
  const chosen = candidates[0];
  const index = JSON.parse(await readFile(join(root, 'latest.json'), 'utf8').catch(error => error.code === 'ENOENT' ? 'null' : Promise.reject(error)));
  if (index?.backupId !== chosen.backupId) {
    await verifyPackage(join(root, chosen.backupId), { progress });
    await atomicJson(join(root, 'latest.json'), { backupId: chosen.backupId });
  }
  return chosen.backupId;
}
