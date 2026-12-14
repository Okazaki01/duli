import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateReceipt, validateManifest, recoverInitialKey } from './backup.mjs';
import { privateDirectory, saveSealed, loadSealed, atomicJson, regular, protocol } from './windows-common.mjs';

const root = resolve(process.env.DULI_RECOVERY_TEST_ROOT ?? 'work/tasks/duli-server-s82-20261115/tmp/windows-tests');
const id = '11111111-2222-4333-8444-555555555555';
const source = { id: protocol.sourceId, target: protocol.sourceTarget, generation: id, releaseId: 'test', apiProtocol: 'duli-account-v1', hostname: 'test' };
const receipt = { status: 'EXPORTED', protocol: protocol.protocol, backupId: id, source, repositoryId: '1'.repeat(64), snapshotId: '2'.repeat(64),
  manifestSha256: '3'.repeat(64), inventorySha256: '4'.repeat(64), rootPath: protocol.stagingRoot + '/' + id,
  spoolPath: protocol.transferRoot + '/' + id, repoBytes: 123, plaintextCleanup: 'REMOVED' };

test('receipt binds source, identity, paths and completed plaintext cleanup', () => {
  assert.doesNotThrow(() => validateReceipt(receipt, id));
  for (const key of ['backupId','repositoryId','snapshotId','manifestSha256','inventorySha256','rootPath','spoolPath','plaintextCleanup']) {
    assert.throws(() => validateReceipt({ ...receipt, [key]: 'changed' }, id));
  }
  assert.throws(() => validateReceipt({ ...receipt, source: { ...source, target: 'other' } }, id));
});
test('manifest binds fixed database and images scope', () => {
  const files = protocol.requiredDataFiles.map(path => ({ path, bytes: 10, sha256: '5'.repeat(64) }));
  const manifest = { protocol: protocol.protocol, version: 1, backupId: id, scope: protocol.controlScope, source,
    excludedDomains: protocol.excludedDomains, database: { adminCodeRequired: true, activeAdmins: 1, versionNumber: 180006,
      migrations: [...Array.from({ length: 40 }, (_, i) => i + 1), 45].map(n => ({ version: String(n).padStart(3,'0') + '_test.sql', sha256: '6'.repeat(64) })) }, files,
    images: Object.fromEntries(['api','database','edge'].map(service => [service, { imageID: 'sha256:' + '7'.repeat(64), os: 'linux', architecture: 'amd64',
      archiveTag: 'duli-recovery-s82/' + id + ':' + service, archivePath: 'images/' + service + '.tar', archiveBytes: 10, archiveSha256: '5'.repeat(64) }])) };
  assert.doesNotThrow(() => validateManifest(manifest, receipt));
  const clone = structuredClone(manifest); clone.database.migrations.push({ version: '041_experimental.sql', sha256: '6'.repeat(64) });
  assert.throws(() => validateManifest(clone, receipt), /MIGRATION_SET_INVALID/);
  const changed = structuredClone(manifest); changed.images.api.archiveTag = 'other:latest';
  assert.throws(() => validateManifest(changed, receipt), /IMAGE_MANIFEST_INVALID/);
  const disabled = structuredClone(manifest); disabled.database.adminCodeRequired = false;
  assert.throws(() => validateManifest(disabled, receipt), /DATABASE_SCOPE_INVALID/);
});
test('Windows private ACL is repeatable and DPAPI preserves Unicode', { skip: process.platform !== 'win32' }, async () => {
  const path = join(root, randomUUID());
  await privateDirectory(path); await privateDirectory(path);
  await saveSealed(join(path,'key.json'), { backupId: id, text: '独砺恢复校验', value: 42 });
  assert.deepEqual(await loadSealed(join(path,'key.json')), { backupId: id, text: '独砺恢复校验', value: 42 });
  assert.equal((await regular(join(path,'key.json'))).isFile(), true);
  await rm(path,{recursive:true});
});
test('atomic JSON can replace an earlier value despite an interrupted pending file', async () => {
  const path = join(root, randomUUID()); await mkdir(path,{recursive:true});
  await atomicJson(join(path,'index.json'),{value:1});
  await writeFile(join(path,'index.json.'+randomUUID()+'.pending'),'interrupted');
  await atomicJson(join(path,'index.json'),{value:2});
  assert.deepEqual(JSON.parse(await readFile(join(path,'index.json'),'utf8')),{value:2});
  assert.equal((await readdir(path)).length,2);
  await rm(path,{recursive:true});
});
test('an interrupted initial seal is preserved and safely reinitialized before any remote call', async () => {
  const directory = join(root,id+'.partial'); await privateDirectory(directory);
  await writeFile(join(directory,'identity.dpapi.json.'+randomUUID()+'.pending'),'{"format":');
  await recoverInitialKey(directory,id,root);
  const identity = await loadSealed(join(directory,'identity.dpapi.json'));
  assert.equal(identity.backupId,id); assert.match(identity.password,/^[a-f0-9]{64}$/);
  assert.equal((await readdir(join(root,'初始化残片'))).length,1);
  await rm(directory,{recursive:true}); await rm(join(root,'初始化残片'),{recursive:true});
});
test('initial key recovery refuses a directory that already contains received data', async () => {
  const directory = join(root,id+'.partial'); await privateDirectory(directory);
  await mkdir(join(directory,'repository'));
  await assert.rejects(recoverInitialKey(directory,id,root),/PARTIAL_INITIALIZATION_REQUIRES_REVIEW/);
  await rm(directory,{recursive:true});
});
