// Run npm run build:api first, or point DULI_CREDENTIAL_TEST_BUILD at an isolated server build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const build = resolve(process.env.DULI_CREDENTIAL_TEST_BUILD ?? 'work/tasks/p1-implementation/cache/server');
const { storageCredentialsFromEnv } = require(resolve(build, 'services/api/src/hub/storage-credentials.js'));
const temporaryRoot = resolve(process.env.DULI_CREDENTIAL_TEST_TMP ?? 'work/tasks/duli-cos-default-20261109/tmp/credential-tests');

async function withFile(action) {
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, 'case-'));
  try {
    return await action(join(directory, 'credentials.json'), directory);
  } finally {
    assert.equal(dirname(resolve(directory)), temporaryRoot);
    assert.ok(basename(directory).startsWith('case-'));
    await rm(directory, { recursive: true, force: true });
  }
}

function canonical(expiration = new Date(Date.now() + 3600_000).toISOString()) {
  return {
    accessKeyId: 'synthetic-id',
    secretAccessKey: 'synthetic-secret',
    sessionToken: 'synthetic-token',
    expiration,
  };
}

function assertSyntheticCredentials(actual, expected) {
  assert.equal(actual.accessKeyId === expected.accessKeyId, true);
  assert.equal(actual.secretAccessKey === expected.secretAccessKey, true);
  assert.equal(actual.sessionToken === expected.sessionToken, true);
  if (expected.expiration !== undefined) assert.ok(actual.expiration instanceof Date);
}

test('static settings preserve permanent credentials and require expiry for session tokens', async () => {
  assert.equal(storageCredentialsFromEnv({}), undefined);
  const legacy = storageCredentialsFromEnv({
    DULI_S3_ACCESS_KEY_ID: 'synthetic-id',
    DULI_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
  });
  assert.equal(typeof legacy, 'object');
  assertSyntheticCredentials(legacy, { accessKeyId: 'synthetic-id', secretAccessKey: 'synthetic-secret' });
  const temporary = storageCredentialsFromEnv({
    DULI_S3_ACCESS_KEY_ID: 'synthetic-id',
    DULI_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
    DULI_S3_SESSION_TOKEN: 'synthetic-token',
    DULI_S3_CREDENTIAL_EXPIRATION: Math.floor(Date.now() / 1000) + 3600,
  });
  assertSyntheticCredentials(await temporary(), { accessKeyId: 'synthetic-id', secretAccessKey: 'synthetic-secret', sessionToken: 'synthetic-token' });
  for (const bad of [
    { DULI_S3_ACCESS_KEY_ID: 'synthetic-id' },
    { DULI_S3_SECRET_ACCESS_KEY: 'synthetic-secret' },
    { DULI_S3_SESSION_TOKEN: 'synthetic-token' },
    { DULI_S3_ACCESS_KEY_ID: 'synthetic-id', DULI_S3_SECRET_ACCESS_KEY: 'synthetic-secret', DULI_S3_SESSION_TOKEN: 'synthetic-token' },
    { DULI_S3_ACCESS_KEY_ID: 'synthetic-id', DULI_S3_SECRET_ACCESS_KEY: 'synthetic-secret', DULI_S3_SESSION_TOKEN: ' ' },
  ]) {
    assert.throws(() => storageCredentialsFromEnv(bad), /STORAGE_CREDENTIALS_INVALID/);
  }
});

test('static expiration is checked again when the provider refreshes', async () => {
  const before = Date.now;
  let now = 2200000000000;
  Date.now = () => now;
  try {
    const expires = Math.floor((now + 60_000) / 1000).toString();
    const provider = storageCredentialsFromEnv({
      DULI_S3_ACCESS_KEY_ID: 'synthetic-id',
      DULI_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
      DULI_S3_SESSION_TOKEN: 'synthetic-token',
      DULI_S3_CREDENTIAL_EXPIRATION: expires,
    });
    assert.equal(typeof provider, 'function');
    assertSyntheticCredentials(await provider(), canonical(expires));
    now += 60_001;
    await assert.rejects(provider(), /STORAGE_CREDENTIALS_EXPIRED/);
  } finally {
    Date.now = before;
  }
});

test('STS file supports canonical and both Tencent response formats', async () => {
  await withFile(async file => {
    const provider = storageCredentialsFromEnv({ DULI_S3_STS_FILE: file });
    assert.equal(typeof provider, 'function');
    const expected = canonical();
    const expires = Math.floor((Date.now() + 3600_000) / 1000);
    for (const value of [
      expected,
      { credentials: { tmpSecretId: expected.accessKeyId, tmpSecretKey: expected.secretAccessKey, sessionToken: expected.sessionToken }, expiredTime: expires },
      { Response: { Credentials: { TmpSecretId: expected.accessKeyId, TmpSecretKey: expected.secretAccessKey, Token: expected.sessionToken }, ExpiredTime: expires } },
    ]) {
      await writeFile(file, JSON.stringify(value));
      assertSyntheticCredentials(await provider(), expected);
    }
  });
});

test('file provider obtains the new identity after an atomic replacement', async () => {
  await withFile(async (file, directory) => {
    const first = canonical();
    await writeFile(file, JSON.stringify(first));
    const provider = storageCredentialsFromEnv({ DULI_S3_STS_FILE: file });
    assertSyntheticCredentials(await provider(), first);
    const second = { ...first, accessKeyId: 'synthetic-id-two', secretAccessKey: 'synthetic-secret-two', sessionToken: 'synthetic-token-two' };
    const replacement = join(directory, 'replacement.json');
    await writeFile(replacement, JSON.stringify(second));
    await rename(replacement, file);
    assertSyntheticCredentials(await provider(), second);
  });
});

test('an expired file fails closed and a refreshed file can recover', async () => {
  await withFile(async file => {
    const provider = storageCredentialsFromEnv({ DULI_S3_STS_FILE: file });
    await writeFile(file, JSON.stringify(canonical(new Date(Date.now() - 60_000).toISOString())));
    await assert.rejects(provider(), /STORAGE_CREDENTIALS_EXPIRED/);
    const fresh = canonical();
    await writeFile(file, JSON.stringify(fresh));
    assertSyntheticCredentials(await provider(), fresh);
  });
});

test('malformed, incomplete, oversized, non-file and conflicting credentials are rejected without values or paths', async () => {
  await withFile(async (file, directory) => {
    const provider = storageCredentialsFromEnv({ DULI_S3_STS_FILE: file });
    const secretMarker = 'synthetic-sensitive-marker';
    async function rejected(promise, pattern) {
      let failure;
      try { await promise; } catch (error) { failure = error; }
      assert.ok(failure instanceof Error);
      assert.match(failure.message, pattern);
      assert.equal(failure.message.includes(secretMarker), false);
      assert.equal(failure.message.includes(directory), false);
      assert.equal(String(failure.stack).includes(secretMarker), false);
      assert.equal(String(failure.stack).includes(directory), false);
    }
    await rejected(provider(), /STORAGE_CREDENTIALS_UNAVAILABLE/);
    await writeFile(file, `{"sessionToken":"${secretMarker}"`);
    await rejected(provider(), /STORAGE_CREDENTIALS_INVALID/);
    const missingToken = canonical();
    delete missingToken.sessionToken;
    await writeFile(file, JSON.stringify(missingToken));
    await rejected(provider(), /STORAGE_CREDENTIALS_INVALID/);
    await writeFile(file, JSON.stringify(canonical('invalid-expiration')));
    await rejected(provider(), /STORAGE_CREDENTIALS_INVALID/);
    await writeFile(file, 'x'.repeat(64 * 1024 + 1));
    await rejected(provider(), /STORAGE_CREDENTIALS_UNAVAILABLE/);
    const directoryProvider = storageCredentialsFromEnv({ DULI_S3_STS_FILE: directory });
    await rejected(directoryProvider(), /STORAGE_CREDENTIALS_UNAVAILABLE/);
    assert.throws(() => storageCredentialsFromEnv({ DULI_S3_STS_FILE: file, DULI_S3_ACCESS_KEY_ID: secretMarker }), error => {
      assert.equal(error.message, 'STORAGE_CREDENTIALS_INVALID');
      assert.equal(error.message.includes(secretMarker), false);
      return true;
    });
  });
});
