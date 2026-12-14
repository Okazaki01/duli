import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const build = resolve(process.env.DULI_COS_TEST_BUILD ?? 'work/tasks/p1-implementation/cache/server');
const { S3ObjectStore, S3StoreError } = require(resolve(build, 'services/api/src/hub/s3-store.js'));
const { HubUploads } = require(resolve(build, 'services/api/src/hub/uploads.js'));
const { storageCredentialsFromEnv } = require(resolve(build, 'services/api/src/hub/storage-credentials.js'));
const bucket = 'synthetic-1250000000';
const region = 'ap-chengdu';
const endpoint = `https://${bucket}.cos.${region}.myqcloud.com`;
const credentials = { accessKeyId: 'synthetic-id', secretAccessKey: 'synthetic-secret', sessionToken: 'synthetic-token' };
const sha256 = 'a'.repeat(64);
const key = 'scoped/object.txt';

function fixture(config = {}, responder) {
  const requests = [];
  const store = new S3ObjectStore({ endpoint, region, bucket, credentials, keyPrefix: 'scoped/', ...config });
  store.client.config.requestHandler = {
    handle: async (request, options) => {
      requests.push(request);
      const response = responder ? await responder(request, options) : {
        statusCode: 200,
        headers: { 'x-cos-version-id': 'native-version', 'content-length': '4', 'x-cos-meta-sha256': sha256,
          'x-cos-server-side-encryption': 'AES256' },
        body: Readable.from(['unit']),
      };
      return { response };
    },
    destroy() {},
  };
  return { store, requests };
}

test('COS native HEAD and streamed GET preserve version, digest, encryption, range and exact-version query', async () => {
  const f = fixture();
  try {
    const head = await f.store.head({ key, versionId: 'saved-version' });
    assert.equal(head.versionId, 'native-version');
    assert.equal(head.sha256, sha256);
    assert.equal(head.encryption, 'AES256');
    const object = await f.store.get({ key, versionId: 'saved-version', range: { start: 0, end: 3 } });
    assert.equal(object.versionId, 'native-version');
    assert.ok(object.body instanceof Readable);
    const parts = [];
    for await (const part of object.body) parts.push(Buffer.from(part));
    assert.equal(Buffer.concat(parts).toString(), 'unit');
    assert.equal(f.requests[0].query.versionId, 'saved-version');
    assert.equal(f.requests[1].query.versionId, 'saved-version');
    assert.equal(f.requests[1].headers.range, 'bytes=0-3');
  } finally { f.store.close(); }
});

test('COS AES256 PUT translates encryption before signing and parses native VersionId', async () => {
  const f = fixture({ encryption: 'AES256' });
  try {
    const result = await f.store.put({ key, body: 'unit', sha256, ifAbsent: false });
    assert.equal(result.versionId, 'native-version');
    const headers = f.requests[0].headers;
    assert.equal(headers['x-cos-server-side-encryption'], 'AES256');
    assert.equal(headers['x-amz-server-side-encryption'], undefined);
    assert.match(headers.authorization, /SignedHeaders=[^,]*x-cos-server-side-encryption/);
    assert.equal(headers['x-amz-security-token'], credentials.sessionToken);
    assert.equal(headers['if-none-match'], undefined);
    assert.equal(headers['x-cos-forbid-overwrite'], undefined);
  } finally { f.store.close(); }
});

test('COS multipart KMS maps the exact key and algorithm, while strong Complete stays blocked', async () => {
  const f = fixture({ encryption: 'aws:kms', kmsKeyId: 'synthetic-cmk' }, request => ({
    statusCode: 200,
    headers: { 'content-type': 'application/xml', 'x-cos-version-id': 'complete-version' },
    body: Readable.from([request.query.uploads !== undefined
      ? '<InitiateMultipartUploadResult><UploadId>synthetic-upload</UploadId></InitiateMultipartUploadResult>'
      : '<CompleteMultipartUploadResult><ETag>complete-etag</ETag></CompleteMultipartUploadResult>']),
  }));
  try {
    const upload = await f.store.createMultipart({ key, sha256 });
    assert.equal(upload.uploadId, 'synthetic-upload');
    const headers = f.requests[0].headers;
    assert.equal(headers['x-cos-server-side-encryption'], 'cos/kms');
    assert.equal(headers['x-cos-server-side-encryption-cos-kms-key-id'], 'synthetic-cmk');
    assert.equal(headers['x-amz-server-side-encryption-aws-kms-key-id'], undefined);
    assert.match(headers.authorization, /SignedHeaders=[^,]*x-cos-server-side-encryption-cos-kms-key-id/);
    const input = { key, uploadId: upload.uploadId, parts: [{ partNumber: 1, etag: 'part-etag' }] };
    await assert.rejects(f.store.complete(input), error => error.code === 'CONDITIONAL_WRITE_UNSUPPORTED');
    assert.equal(f.requests.length, 1);
    assert.equal((await f.store.complete({ ...input, ifAbsent: false })).versionId, 'complete-version');
  } finally { f.store.close(); }
});

test('COS part pagination consumes the empty terminator after a truncated final full page', async () => {
  const f = fixture({}, request => {
    const marker = request.query['part-number-marker'];
    const part = marker === undefined ? 1 : marker === '1' ? 2 : undefined;
    return { statusCode: 200, headers: { 'content-type': 'application/xml' }, body: Readable.from([
      '<ListPartsResult><IsTruncated>' + (part !== undefined ? 'true' : 'false') + '</IsTruncated>' +
      (part !== undefined ? '<NextPartNumberMarker>' + part + '</NextPartNumberMarker><Part><PartNumber>' + part +
        '</PartNumber><ETag>part-' + part + '</ETag><Size>1024</Size></Part>' : '') + '</ListPartsResult>',
    ]) };
  });
  try {
    const parts = await f.store.listAllParts({ key, uploadId: 'synthetic-upload', maxParts: 1 });
    assert.deepEqual(parts, [{ partNumber: 1, etag: 'part-1', size: 1024 }, { partNumber: 2, etag: 'part-2', size: 1024 }]);
    assert.deepEqual(f.requests.map(request => request.query['part-number-marker']), [undefined, '1', '2']);
  } finally { f.store.close(); }
});

test('COS native KMS response is normalized to the existing product contract without changing key identity', async () => {
  const f = fixture({}, () => ({ statusCode: 200, headers: {
    'x-cos-server-side-encryption': 'cos/kms',
    'x-cos-server-side-encryption-cos-kms-key-id': 'synthetic-cmk',
    'x-cos-version-id': 'native-version',
  }, body: Readable.from([]) }));
  try {
    const head = await f.store.head({ key });
    assert.equal(head.encryption, 'aws:kms');
    assert.equal(head.kmsKeyId, 'synthetic-cmk');
  } finally { f.store.close(); }
});

test('contradictory native and S3 response identities are rejected and the response stream is released', async () => {
  for (const headers of [
    { 'x-cos-version-id': 'a', 'x-amz-version-id': 'b' },
    { 'x-cos-meta-sha256': sha256, 'x-amz-meta-sha256': 'b'.repeat(64) },
    { 'x-cos-server-side-encryption': 'AES256', 'x-amz-server-side-encryption': 'aws:kms' },
    { 'x-cos-server-side-encryption-cos-kms-key-id': 'a', 'x-amz-server-side-encryption-aws-kms-key-id': 'b' },
  ]) {
    const body = Readable.from([]);
    const f = fixture({}, () => ({ statusCode: 200, headers, body }));
    try {
      await assert.rejects(f.store.head({ key }), error => error.code === 'INVALID_RESPONSE');
      assert.equal(body.destroyed, true);
    } finally { f.store.close(); }
  }
});

test('equivalent KMS aliases are accepted and exact-version DELETE keeps native response identity', async () => {
  const f = fixture({}, () => ({ statusCode: 200, headers: {
    'x-cos-server-side-encryption': 'cos/kms', 'x-amz-server-side-encryption': 'aws:kms',
    'x-cos-version-id': 'deleted-version', 'x-cos-delete-marker': 'true',
  }, body: Readable.from([]) }));
  try {
    assert.equal((await f.store.head({ key })).encryption, 'aws:kms');
    const result = await f.store.deleteVersion({ key, versionId: 'deleted-version' });
    assert.deepEqual(result, { versionId: 'deleted-version', deleteMarker: true });
    assert.equal(f.requests[1].query.versionId, 'deleted-version');
  } finally { f.store.close(); }
});

test('non-COS S3 endpoints retain their original encryption headers and response interpretation', async () => {
  const f = fixture({ endpoint: 'https://s3.synthetic.example', encryption: 'aws:kms', kmsKeyId: 's3-key' });
  try {
    const result = await f.store.put({ key, body: 'unit', sha256 });
    assert.equal(result.versionId, undefined);
    assert.equal(f.requests[0].headers['x-amz-server-side-encryption'], 'aws:kms');
    assert.equal(f.requests[0].headers['x-amz-server-side-encryption-aws-kms-key-id'], 's3-key');
    assert.equal(f.requests[0].headers['x-cos-server-side-encryption'], undefined);
    assert.equal(f.requests[0].headers['if-none-match'], '*');
  } finally { f.store.close(); }
});

test('COS configuration cannot silently fall back to another region, bucket, unsupported domain or default CMK', () => {
  for (const change of [
    { region: 'ap-beijing' }, { bucket: 'different-1250000000' },
    { endpoint: `https://${bucket}.cos.accelerate.myqcloud.com` },
    { endpoint: `https://${bucket}.cos-internal.${region}.myqcloud.com` },
    { encryption: 'aws:kms' },
  ]) assert.throws(() => new S3ObjectStore({ endpoint, bucket, region, credentials, ...change }), error => error.code === 'INVALID_REQUEST');
});

test('a long-lived SDK cached identity cannot conceal provider rotation or withdrawal', async () => {
  let token = 'synthetic-first';
  let denied = false;
  const f = fixture({ credentials: async () => {
    if (denied) throw Error('private-path-and-secret');
    return { ...credentials, sessionToken: token, expiration: new Date(Date.now() + 3600_000) };
  } });
  try {
    await f.store.head({ key });
    token = 'synthetic-replacement';
    await f.store.head({ key });
    assert.equal(f.requests[0].headers['x-amz-security-token'], 'synthetic-first');
    assert.equal(f.requests[1].headers['x-amz-security-token'], token);
    denied = true;
    await assert.rejects(f.store.head({ key }), error => error instanceof S3StoreError && !JSON.stringify(error).includes('private-path'));
    assert.equal(f.requests.length, 2);
  } finally { f.store.close(); }
});

test('an identity expiring after binding is refused before transport, including invalid dates', async () => {
  const actualNow = Date.now;
  let now = actualNow();
  Date.now = () => now;
  try {
  for (const expires of [new Date(Date.now() + 3600_000), new Date(NaN)]) {
    const f = fixture({ credentials: { ...credentials, expiration: expires } });
    f.store.client.middlewareStack.addRelativeTo(next => async args => {
      now += 3600_001;
      return next(args);
    }, { name: 'syntheticWaitBeforeSigning', relation: 'after', toMiddleware: 'duliStorageIdentity' });
    try {
      await assert.rejects(f.store.head({ key }), error => error.code === 'ACCESS_DENIED');
      assert.equal(f.requests.length, 0);
    } finally { f.store.close(); }
  }
  } finally { Date.now = actualNow; }
});

test('concurrent requests sign with their own immutable selected identity', async () => {
  let token = 'synthetic-one';
  const f = fixture({ credentials: async () => ({ accessKeyId: token + '-id', secretAccessKey: token + '-secret', sessionToken: token,
    expiration: new Date(Date.now() + 3600_000) }) });
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  let bound;
  const firstBound = new Promise(resolve => { bound = resolve; });
  f.store.client.middlewareStack.addRelativeTo(next => async args => {
    if (args.input.Key.endsWith('first')) { bound(); await barrier; }
    return next(args);
  }, { name: 'syntheticRequestBarrier', relation: 'after', toMiddleware: 'duliStorageIdentity' });
  try {
    const first = f.store.head({ key: 'scoped/first' });
    await firstBound;
    token = 'synthetic-two';
    await f.store.head({ key: 'scoped/second' });
    release();
    await first;
    const byPath = new Map(f.requests.map(request => [request.path, request.headers['x-amz-security-token']]));
    assert.equal(byPath.get('/scoped/first'), 'synthetic-one');
    assert.equal(byPath.get('/scoped/second'), 'synthetic-two');
    assert.match(f.requests.find(request => request.path.endsWith('/first')).headers.authorization, /Credential=synthetic-one-id\//);
    assert.match(f.requests.find(request => request.path.endsWith('/second')).headers.authorization, /Credential=synthetic-two-id\//);
  } finally { release(); f.store.close(); }
});

test('atomic STS file replacement and removal affect the next product request despite a one-hour SDK cache', async () => {
  const root = resolve(process.env.DULI_CREDENTIAL_TEST_TMP ?? 'work/tasks/duli-cos-remediation-r2-20261109/tmp/credentials');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'adapter-'));
  const file = join(directory, 'synthetic.json');
  const identity = token => ({ ...credentials, sessionToken: token, expiration: new Date(Date.now() + 3600_000).toISOString() });
  await writeFile(file, JSON.stringify(identity('file-first')));
  const f = fixture({ credentials: storageCredentialsFromEnv({ DULI_S3_STS_FILE: file }) });
  try {
    await f.store.head({ key });
    const replacement = join(directory, 'replacement.json');
    await writeFile(replacement, JSON.stringify(identity('file-second')));
    await rename(replacement, file);
    await f.store.head({ key });
    assert.equal(f.requests[1].headers['x-amz-security-token'], 'file-second');
    await unlink(file);
    await assert.rejects(f.store.head({ key }), error => error instanceof S3StoreError && !error.message.includes(directory));
    assert.equal(f.requests.length, 2);
  } finally {
    f.store.close();
    assert.equal(dirname(directory), root);
    await rm(directory, { recursive: true, force: true });
  }
});

test('COS inventory refuses an unconfigured prefix before any bucket-wide request', async () => {
  const f = fixture({ keyPrefix: '' });
  try {
    await assert.rejects(f.store.inventory(), error => error.code === 'INVALID_REQUEST');
    assert.equal(f.requests.length, 0);
  } finally { f.store.close(); }
});

test('COS late response stream failures remain sanitized and release the source', async () => {
  const source = new Readable({ read() {} });
  const f = fixture({}, () => ({ statusCode: 200, headers: { 'x-cos-version-id': 'native-version' }, body: source }));
  try {
    const object = await f.store.get({ key });
    const failure = assert.rejects(async () => {
      for await (const chunk of object.body) void chunk;
    }, error => error instanceof S3StoreError && !JSON.stringify(error).includes('synthetic-sensitive'));
    source.destroy(Error('synthetic-sensitive-socket-message'));
    await failure;
    assert.equal(source.destroyed, true);
  } finally { f.store.close(); }
});

test('legacy COS finish and repeated receipts cannot access database or object storage before admission', async () => {
  const f = fixture();
  let databaseCalls = 0;
  const db = { asUser: async () => { databaseCalls++; }, worker: { connect: async () => { databaseCalls++; } } };
  try {
    const uploads = new HubUploads(db, f.store);
    for (let repeat = 0; repeat < 2; repeat++) {
      await assert.rejects(uploads.finish(randomUUID(), randomUUID()), error => error.getResponse().code === 'STORAGE_CONDITIONAL_WRITE_UNSUPPORTED');
    }
    assert.equal(databaseCalls, 0);
    assert.equal(f.requests.length, 0);
  } finally { f.store.close(); }
});
