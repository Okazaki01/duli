import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { newRecoveryKey, sealRecoveryIdentity, openRecoveryIdentity, validateRecoveryKey, keyFingerprint } from './portable-key.mjs';
import { prepareRecoveryKey, localRecoveryKey, savePortableIdentity, portableIdentity } from './key-custody.mjs';
import { privateDirectory, saveSealed, loadSealed } from './windows-common.mjs';

const id = '11111111-2222-4333-8444-555555555555';
const identity = { backupId: id, password: 'a'.repeat(64), receipt: { backupId: id, status: 'EXPORTED',
  source: { id: 'DULI-SH-CORE-01' }, manifestSha256: 'b'.repeat(64) } };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const root = resolve('work/tasks/duli-server-s83-20261115/tmp/portable-tests');

test('portable identity round trip preserves the complete authenticated receipt', () => {
  const master = newRecoveryKey(), envelope = sealRecoveryIdentity(identity, master);
  assert.equal(digest(openRecoveryIdentity(envelope, master, id)), digest(identity));
  assert.notEqual(envelope.nonce, sealRecoveryIdentity(identity, master).nonce);
  assert.equal(envelope.ciphertext.includes(identity.password), false);
});
test('wrong key material with the same key id fails authentication', () => {
  const master = newRecoveryKey(), other = { ...newRecoveryKey(), keyId: master.keyId };
  assert.throws(() => openRecoveryIdentity(sealRecoveryIdentity(identity, master), other, id), /AUTHENTICATION_FAILED/);
});
test('key id, backup id, source and algorithm are bound before decryption', () => {
  const master = newRecoveryKey(), envelope = sealRecoveryIdentity(identity, master);
  assert.throws(() => openRecoveryIdentity(envelope, newRecoveryKey(), id), /KEY_MISMATCH/);
  for (const [field, value] of [['backupId',randomUUID()],['sourceId','other'],['algorithm','AES-128-GCM']]) {
    assert.throws(() => openRecoveryIdentity({ ...envelope, [field]: value }, master, id), /BINDING_INVALID/);
  }
  assert.throws(() => openRecoveryIdentity({ ...envelope, extra: 1 }, master, id), /ENVELOPE_INVALID/);
});
test('modified ciphertext, nonce and authentication tag fail closed', () => {
  const master = newRecoveryKey(), envelope = sealRecoveryIdentity(identity, master);
  for (const field of ['ciphertext','nonce','tag']) {
    const bytes = Buffer.from(envelope[field],'base64url'); bytes[0] ^= 1;
    assert.throws(() => openRecoveryIdentity({ ...envelope, [field]: bytes.toString('base64url') }, master, id), /AUTHENTICATION_FAILED/);
  }
});
test('bounded exact encodings reject malformed keys, envelopes and key substitution', () => {
  const master = newRecoveryKey(), envelope = sealRecoveryIdentity(identity, master);
  assert.throws(() => validateRecoveryKey({ ...master, key: 'AA' }), /MASTER_KEY_INVALID/);
  assert.throws(() => validateRecoveryKey({ ...master, key: master.key + '=' }), /MASTER_KEY_INVALID/);
  assert.throws(() => openRecoveryIdentity({ ...envelope, ciphertext: 'A'.repeat(131073) }, master, id), /TOO_LARGE/);
  assert.throws(() => sealRecoveryIdentity({ ...identity, portableKeyId: randomUUID() }, master), /KEY_ID_CHANGED/);
  assert.match(keyFingerprint(master), /^[a-f0-9]{64}$/);
});
test('custody verifies the external file before daily-use cache becomes ready', async () => {
  const session = join(root,randomUUID()), backups = join(session,'backups'), custody = join(session,'keys');
  const first = await prepareRecoveryKey(backups,custody), second = await prepareRecoveryKey(backups,custody);
  assert.equal(first.keyId,second.keyId);
  const key = await localRecoveryKey(backups,first.keyId);
  assert.equal(first.fingerprint,keyFingerprint(key));
  await assert.rejects(localRecoveryKey(backups,randomUUID()),/CUSTODY_MISMATCH/);
  await assert.rejects(prepareRecoveryKey(backups,join(backups,'keys')),/OUTSIDE_BACKUPS/);
  await rm(session,{recursive:true});
});
test('pending custody is not ready and can finish using the pinned key', async () => {
  const session = join(root,randomUUID()), backups = join(session,'backups'), custody = join(session,'keys');
  await privateDirectory(backups); await privateDirectory(custody);
  const master = newRecoveryKey();
  await saveSealed(join(backups,'key-custody.dpapi.json'), { status:'PENDING_EXTERNAL_COPY', master, fingerprint:keyFingerprint(master),
    externalDirectory:custody, externalFile:join(custody,'独砺恢复密钥-'+master.keyId+'.duli-key') });
  await assert.rejects(localRecoveryKey(backups),/CUSTODY_INCOMPLETE/);
  const ready = await prepareRecoveryKey(backups,custody);
  assert.equal(ready.keyId,master.keyId);
  await rm(session,{recursive:true});
});
test('an existing envelope is reused and a different identity cannot overwrite it', async () => {
  const session = join(root,randomUUID()), directory = join(session,id), custody = join(session,'keys');
  await privateDirectory(directory); await privateDirectory(custody);
  const master = newRecoveryKey(), keyPath = join(custody,'test.duli-key');
  await writeFile(keyPath,JSON.stringify(master));
  await savePortableIdentity(directory,identity,master);
  const before = await readFile(join(directory,'identity.portable.json'));
  assert.equal((await savePortableIdentity(directory,identity,master)).reused,true);
  await assert.rejects(savePortableIdentity(directory,{...identity,password:'f'.repeat(64)},master),/IDENTITY_CONFLICT/);
  assert.equal((await readFile(join(directory,'identity.portable.json'))).equals(before),true);
  assert.equal(digest((await portableIdentity(directory,keyPath,id)).identity),digest(identity));
  await assert.rejects(portableIdentity(directory,join(directory,'fake.duli-key'),id),/OUTSIDE_BACKUPS/);
  await rm(session,{recursive:true});
});
test('a failed first custody destination can be retried elsewhere without changing its key', async () => {
  const session=join(root,randomUUID()),backups=join(session,'backups'),blocked=join(session,'blocked');
  await mkdir(session,{recursive:true});await writeFile(blocked,'existing user file');
  await assert.rejects(prepareRecoveryKey(backups,blocked));
  const pending=await loadSealed(join(backups,'key-custody.dpapi.json'));
  assert.equal(pending.status,'PENDING_EXTERNAL_COPY');
  await assert.rejects(localRecoveryKey(backups),/CUSTODY_INCOMPLETE/);
  const ready=await prepareRecoveryKey(backups,join(session,'usable-keys'));
  assert.equal(ready.keyId,pending.master.keyId);
  assert.equal(await readFile(blocked,'utf8'),'existing user file');
  await rm(session,{recursive:true});
});
