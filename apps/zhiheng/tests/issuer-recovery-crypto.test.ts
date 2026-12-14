import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomUUID, scryptSync } from 'node:crypto';
import { decryptIssuerRecovery, encryptIssuerRecovery } from '../server/modules/p2/issuer-recovery-crypto';
import { issuerRecoveryEnvelopeSchema, issuerRecoveryFileLimit, issuerRecoveryPlainLimit,
  type IssuerRecoveryEnvelope, type IssuerRecoveryHeader } from '../shared/issuer-recovery';

const password = '  合成密码 long enough  ';
const header: IssuerRecoveryHeader = {
  bundleId: '80c1a9c7-f9a7-4880-9249-a6a7b3b0ad12', createdAt: '2026-11-17T00:00:00.000Z',
  mode: 'backup', issuerFingerprint: 'a'.repeat(64),
};
const payload = { issuer: '合成测试', privateKey: 'synthetic-not-a-key', entries: [1, 2] };
const errorCode = (code: string) => (error: unknown) => error instanceof Error && error.message === code;

function changedBytes(encoded: string): string {
  const bytes = Buffer.from(encoded, 'base64url');
  bytes[0] ^= 1;
  return bytes.toString('base64url');
}

// Construct a separate authenticated ciphertext to exercise the plaintext
// decoder and the fixed V1 AAD wire convention, without exporting internals.
function independentlyEncryptBytes(envelope: IssuerRecoveryEnvelope, plaintext: Buffer): IssuerRecoveryEnvelope {
  const result = structuredClone(envelope);
  const key = scryptSync(password, Buffer.from(result.kdf.salt, 'base64url'), 32,
    { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  try {
    const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(result.cipher.iv, 'base64url'));
    cipher.setAAD(Buffer.from('DULI_ISSUER_RECOVERY_V1\0' + JSON.stringify([
      result.format, result.formatVersion, result.bundleId, result.createdAt, result.mode, result.issuerFingerprint,
      result.kdf.algorithm, result.kdf.N, result.kdf.r, result.kdf.p, result.kdf.salt,
      result.cipher.algorithm, result.cipher.iv,
    ]), 'utf8'));
    result.cipher.ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('base64url');
    result.cipher.tag = cipher.getAuthTag().toString('base64url');
    return result;
  } finally { key.fill(0); plaintext.fill(0); }
}

test('recovery envelopes round-trip across calls and preserve password whitespace', async () => {
  const first = await encryptIssuerRecovery(payload, password, header);
  const second = await encryptIssuerRecovery(payload, password, header);
  assert.ok(issuerRecoveryEnvelopeSchema.safeParse(first).success);
  assert.notEqual(first.kdf.salt, second.kdf.salt);
  assert.notEqual(first.cipher.iv, second.cipher.iv);
  assert.ok(!JSON.stringify(first).includes(payload.privateKey));
  assert.deepEqual(await decryptIssuerRecovery(JSON.parse(JSON.stringify(first)), password), payload);
  await assert.rejects(decryptIssuerRecovery(first, password.trim()), errorCode('ISSUER_RECOVERY_SECRET_INVALID'));
  await assert.rejects(decryptIssuerRecovery(first, 'wrong password long enough'), errorCode('ISSUER_RECOVERY_SECRET_INVALID'));
  await assert.rejects(encryptIssuerRecovery(payload, 'short', header), errorCode('ISSUER_RECOVERY_SECRET_INVALID'));
  await assert.rejects(decryptIssuerRecovery(first, 'x'.repeat(129)), errorCode('ISSUER_RECOVERY_SECRET_INVALID'));
});

test('each mutable interpretation field and encrypted bytes are authenticated', async () => {
  const original = await encryptIssuerRecovery(payload, password, header);
  const changes: Array<(value: IssuerRecoveryEnvelope) => void> = [
    value => { value.bundleId = randomUUID(); },
    value => { value.createdAt = '2026-11-18T00:00:00.000Z'; },
    value => { value.mode = 'handover'; },
    value => { value.issuerFingerprint = 'b'.repeat(64); },
    value => { value.kdf.salt = changedBytes(value.kdf.salt); },
    value => { value.cipher.iv = changedBytes(value.cipher.iv); },
    value => { value.cipher.tag = changedBytes(value.cipher.tag); },
    value => { value.cipher.ciphertext = changedBytes(value.cipher.ciphertext); },
  ];
  for (const change of changes) {
    const modified = structuredClone(original);
    change(modified);
    await assert.rejects(decryptIssuerRecovery(modified, password), errorCode('ISSUER_RECOVERY_SECRET_INVALID'));
  }
});

test('rejects altered fixed parameters, extra fields and noncanonical base64url', async () => {
  const original = await encryptIssuerRecovery(payload, password, header);
  const maliciousKdf = { ...original, kdf: { ...original.kdf, N: 1048576 } };
  const wrongCipher = { ...original, cipher: { ...original.cipher, algorithm: 'aes-128-gcm' } };
  const noncanonicalSalt = { ...original, kdf: { ...original.kdf, salt: original.kdf.salt.slice(0, -1) + 'B' } };
  const noncanonicalTag = { ...original, cipher: { ...original.cipher, tag: original.cipher.tag.slice(0, -1) + 'B' } };
  const paddedIv = { ...original, cipher: { ...original.cipher, iv: original.cipher.iv + '=' } };
  for (const invalid of [maliciousKdf, wrongCipher, noncanonicalSalt, noncanonicalTag, paddedIv, { ...original, extra: 'x' }]) {
    await assert.rejects(decryptIssuerRecovery(invalid, password), errorCode('ISSUER_RECOVERY_FORMAT_INVALID'));
  }
  await assert.rejects(encryptIssuerRecovery(payload, password, { ...header, issuerFingerprint: 'bad' }),
    errorCode('ISSUER_RECOVERY_FORMAT_INVALID'));
  await assert.rejects(encryptIssuerRecovery({ toJSON() { throw Error('sensitive payload'); } }, password, header),
    errorCode('ISSUER_RECOVERY_FORMAT_INVALID'));
});

test('enforces plaintext, ciphertext and serialized envelope byte limits', async () => {
  const largest = 'x'.repeat(issuerRecoveryPlainLimit - 2);
  const envelope = await encryptIssuerRecovery(largest, password, header);
  assert.equal(await decryptIssuerRecovery(envelope, password), largest);
  await assert.rejects(encryptIssuerRecovery('x'.repeat(issuerRecoveryPlainLimit - 1), password, header),
    errorCode('ISSUER_RECOVERY_TOO_LARGE'));
  const oversizedCiphertext = { ...envelope, cipher: { ...envelope.cipher,
    ciphertext: 'A'.repeat(Math.ceil(issuerRecoveryPlainLimit * 4 / 3) + 2) } };
  await assert.rejects(decryptIssuerRecovery(oversizedCiphertext, password), errorCode('ISSUER_RECOVERY_TOO_LARGE'));
  await assert.rejects(decryptIssuerRecovery({ ...envelope, extra: 'x'.repeat(issuerRecoveryFileLimit) }, password),
    errorCode('ISSUER_RECOVERY_TOO_LARGE'));
});

test('accepts independently encrypted JSON and rejects authenticated invalid UTF-8 and JSON', async () => {
  const original = await encryptIssuerRecovery(payload, password, header);
  const independent = independentlyEncryptBytes(original, Buffer.from('{"source":"independent"}', 'utf8'));
  assert.deepEqual(await decryptIssuerRecovery(independent, password), { source: 'independent' });
  for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from('not JSON', 'utf8'), Buffer.from('\ufeff{}', 'utf8')]) {
    await assert.rejects(decryptIssuerRecovery(independentlyEncryptBytes(original, bytes), password),
      errorCode('ISSUER_RECOVERY_FORMAT_INVALID'));
  }
});

test('limits concurrent scrypt work and rejects malformed input before acquiring a slot', async () => {
  const first = encryptIssuerRecovery(payload, password, header);
  const second = encryptIssuerRecovery(payload, password, header);
  try {
    await assert.rejects(encryptIssuerRecovery(payload, password, header), errorCode('ISSUER_RECOVERY_BUSY'));
    await assert.rejects(decryptIssuerRecovery({ malformed: true }, password), errorCode('ISSUER_RECOVERY_FORMAT_INVALID'));
  } finally { await Promise.all([first, second]); }
  const later = await encryptIssuerRecovery(payload, password, header);
  assert.deepEqual(await decryptIssuerRecovery(later, password), payload);
});
