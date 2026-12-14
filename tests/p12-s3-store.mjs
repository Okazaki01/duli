import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { GetBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3';
import { S3ObjectStore, S3StoreError } from '../services/api/src/hub/s3-store.ts';

// Do not let the SDK discover a user's shared AWS credentials/configuration.
const absentConfig = join(tmpdir(), `p12-s3-no-config-${randomUUID()}`);
process.env.AWS_CONFIG_FILE = absentConfig;
process.env.AWS_SHARED_CREDENTIALS_FILE = absentConfig;
delete process.env.AWS_PROFILE;
delete process.env.AWS_DEFAULT_PROFILE;

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const read = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};
const isError = (code) => (error) => error instanceof S3StoreError && error.code === code;
const test = async (name, fn) => { await fn(); console.log(`PASS ${name}`); };

// A local protocol stub exercises real SDK HTTP, signing, XML and streams. It is
// deliberately reported separately from an actual S3-compatible provider.
async function startStub() {
  const objects = new Map(), uploads = new Map();
  const state = { badPagination: false, requests: [] };
  let seq = 0;
  const xml = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/xml' });
    res.end(body);
  };
  const error = (res, status, code, message = 'request failed') => xml(res, status,
    `<Error><Code>${code}</Code><Message>${message}</Message></Error>`);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
      const query = url.searchParams;
      state.requests.push({ method: req.method, key, query: url.search, headers: req.headers });
      if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) return error(res, 403, 'AccessDenied');
      if (key === 'sensitive-error') return error(res, 403, 'AccessDenied', 'secret-in-response-must-not-leak');
      if (key === 'broken-stream') {
        res.writeHead(200, { 'content-length': '100' });
        res.write('partial');
        setTimeout(() => res.destroy(), 10);
        return;
      }
      const body = await read(req);
      const uploadId = query.get('uploadId');
      const versions = objects.get(key) ?? [];
      if (req.method === 'POST' && query.has('uploads')) {
        const id = `upload-${++seq}`;
        uploads.set(id, { key, parts: new Map(), hash: req.headers['x-amz-meta-sha256'] });
        return xml(res, 200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (uploadId) {
        const upload = uploads.get(uploadId);
        if (!upload || upload.key !== key) return error(res, 404, 'NoSuchUpload');
        if (req.method === 'PUT') {
          const partNumber = Number(query.get('partNumber'));
          const etag = `"part-${partNumber}-${++seq}"`;
          upload.parts.set(partNumber, { partNumber, etag, body });
          res.writeHead(200, { ETag: etag }); res.end(); return;
        }
        if (req.method === 'GET') {
          const marker = Number(query.get('part-number-marker') || 0);
          const max = Number(query.get('max-parts') || 1000);
          const eligible = [...upload.parts.values()].filter(p => p.partNumber > marker).sort((a, b) => a.partNumber - b.partNumber);
          const page = eligible.slice(0, max);
          const truncated = state.badPagination || eligible.length > page.length;
          const next = state.badPagination ? '1' : String(page.at(-1)?.partNumber ?? '');
          const items = page.map(p => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag><Size>${p.body.length}</Size></Part>`).join('');
          return xml(res, 200, `<ListPartsResult><IsTruncated>${truncated}</IsTruncated><NextPartNumberMarker>${next}</NextPartNumberMarker>${items}</ListPartsResult>`);
        }
        if (req.method === 'DELETE') { uploads.delete(uploadId); res.writeHead(204); res.end(); return; }
        if (req.method === 'POST') {
          if (req.headers['if-none-match'] === '*' && versions.length) return error(res, 412, 'PreconditionFailed');
          const bytes = Buffer.concat([...upload.parts.values()].sort((a, b) => a.partNumber - b.partNumber).map(p => p.body));
          const version = { id: `version-${++seq}`, etag: '"multipart-etag"', body: bytes, hash: upload.hash };
          versions.push(version); objects.set(key, versions); uploads.delete(uploadId);
          res.writeHead(200, { 'content-type': 'application/xml', 'x-amz-version-id': version.id });
          res.end(`<CompleteMultipartUploadResult><ETag>${version.etag}</ETag></CompleteMultipartUploadResult>`); return;
        }
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && versions.length) return error(res, 412, 'PreconditionFailed');
        const version = { id: `version-${++seq}`, etag: `"etag-${seq}"`, body, hash: req.headers['x-amz-meta-sha256'] };
        versions.push(version); objects.set(key, versions);
        res.writeHead(200, { ETag: version.etag, 'x-amz-version-id': version.id }); res.end(); return;
      }
      if (req.method === 'DELETE') {
        const index = versions.findIndex(v => v.id === query.get('versionId'));
        if (index >= 0) versions.splice(index, 1);
        res.writeHead(204, { 'x-amz-version-id': query.get('versionId') ?? '' }); res.end(); return;
      }
      const version = query.has('versionId') ? versions.find(v => v.id === query.get('versionId')) : versions.at(-1);
      if (!version) return error(res, 404, 'NoSuchKey');
      const headers = { ETag: version.etag, 'x-amz-version-id': version.id, 'x-amz-meta-sha256': version.hash };
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...headers, 'content-length': version.body.length }); res.end(); return;
      }
      if (req.method === 'GET') {
        let bytes = version.body, status = 200;
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
        if (range) {
          const start = Number(range[1]), end = range[2] ? Number(range[2]) : bytes.length - 1;
          if (start >= bytes.length) return error(res, 416, 'InvalidRange');
          headers['content-range'] = `bytes ${start}-${Math.min(end, bytes.length - 1)}/${bytes.length}`;
          bytes = bytes.subarray(start, end + 1); status = 206;
        }
        res.writeHead(status, { ...headers, 'content-length': bytes.length }); res.end(bytes); return;
      }
      error(res, 400, 'UnsupportedOperation');
    } catch { if (!res.headersSent) error(res, 500, 'InternalError'); else res.destroy(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    state,
    endpoint: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

async function runProtocolTests() {
  const stub = await startStub();
  const config = {
    endpoint: stub.endpoint, region: 'us-east-1', bucket: 'isolated-test',
    credentials: { accessKeyId: randomUUID(), secretAccessKey: randomBytes(32).toString('hex') },
  };
  const store = new S3ObjectStore(config);
  try {
    await test('protocol stub: signed stream put, metadata, Range and explicit versions', async () => {
      const first = Buffer.from('streamed-original');
      const v1 = await store.put({ key: 'object', body: Readable.from([first]), contentLength: first.length, sha256: sha(first) });
      assert.ok(v1.versionId);
      const head = await store.head({ key: 'object', versionId: v1.versionId });
      assert.equal(head.sha256, sha(first)); assert.equal(head.contentLength, first.length);
      assert.equal((await read((await store.get({ key: 'object', versionId: v1.versionId, range: { start: 2, end: 6 } })).body)).toString(), 'reame');
      await assert.rejects(store.put({ key: 'object', body: first, sha256: sha(first) }), isError('PRECONDITION_FAILED'));
      const second = Buffer.from('new-version');
      const v2 = await store.put({ key: 'object', body: second, sha256: sha(second), ifAbsent: false });
      assert.notEqual(v1.versionId, v2.versionId);
      assert.deepEqual(await read((await store.get({ key: 'object', versionId: v1.versionId })).body), first);
      await store.deleteVersion({ key: 'object', versionId: v2.versionId });
      assert.deepEqual(await read((await store.get({ key: 'object' })).body), first);
      await store.deleteVersion({ key: 'object', versionId: v1.versionId });
      await assert.rejects(store.head({ key: 'object' }), isError('NOT_FOUND'));
      await assert.rejects(store.deleteVersion({ key: 'object' }), isError('INVALID_REQUEST'));
      await assert.rejects(store.put({ key: 'bad-length', body: Readable.from(['x']), sha256: sha('x') }), isError('INVALID_REQUEST'));
      assert.equal(stub.state.requests.find(r => r.method === 'PUT' && r.key === 'object').headers['if-none-match'], '*');
    });
    await test('protocol stub: multipart pagination, resumed parts and abort', async () => {
      const data = [Buffer.from('aaa'), Buffer.from('bbb'), Buffer.from('ccc')];
      const { uploadId } = await store.createMultipart({ key: 'multi', sha256: sha(Buffer.concat(data)) });
      for (const [index, body] of data.entries()) await store.uploadPart({ key: 'multi', uploadId, partNumber: index + 1, body: Readable.from([body]), contentLength: body.length });
      const page = await store.listParts({ key: 'multi', uploadId, maxParts: 1 });
      assert.equal(page.parts.length, 1); assert.equal(page.isTruncated, true); assert.equal(page.nextPartNumberMarker, '1');
      const parts = await store.listAllParts({ key: 'multi', uploadId, maxParts: 1 });
      assert.deepEqual(parts.map(p => p.partNumber), [1, 2, 3]);
      stub.state.badPagination = true;
      await assert.rejects(store.listAllParts({ key: 'multi', uploadId, maxParts: 1 }), isError('INVALID_RESPONSE'));
      stub.state.badPagination = false;
      const result = await store.complete({ key: 'multi', uploadId, parts });
      assert.ok(result.versionId);
      assert.deepEqual(await read((await store.get({ key: 'multi', versionId: result.versionId })).body), Buffer.concat(data));
      assert.equal((await store.head({ key: 'multi', versionId: result.versionId })).sha256, sha(Buffer.concat(data)));
      await store.deleteVersion({ key: 'multi', versionId: result.versionId });
      const cancelled = await store.createMultipart({ key: 'cancelled', sha256: sha('x') });
      await store.abort({ key: 'cancelled', uploadId: cancelled.uploadId });
      await assert.rejects(store.listParts({ key: 'cancelled', uploadId: cancelled.uploadId }), isError('NOT_FOUND'));
      await assert.rejects(store.complete({ key: 'cancelled', uploadId: cancelled.uploadId, parts: [{ partNumber: 1, etag: '"x"' }] }), isError('NOT_FOUND'));
    });
    await test('protocol stub: error and late stream failure do not expose request details', async () => {
      await assert.rejects(store.get({ key: 'sensitive-error' }), error => {
        const rendered = `${error.stack} ${JSON.stringify(error)}`;
        return isError('ACCESS_DENIED')(error) && !rendered.includes('secret-in-response') && !rendered.includes(config.credentials.secretAccessKey) && !rendered.includes(stub.endpoint);
      });
      const result = await store.get({ key: 'broken-stream' });
      await assert.rejects(read(result.body), error => isError('UNAVAILABLE')(error) && !String(error.stack).includes(stub.endpoint));
    });
  } finally { store.close(); await stub.close(); }
}

async function runRealProviderTest(config) {
  // Never write before confirming that version-specific cleanup is possible.
  const probe = new S3Client({ ...config, forcePathStyle: true, maxAttempts: 1 });
  try {
    let versioning;
    try { versioning = await probe.send(new GetBucketVersioningCommand({ Bucket: config.bucket })); }
    catch { throw new Error('Real provider preflight failed: cannot inspect test bucket versioning.'); }
    assert.equal(versioning.Status, 'Enabled', 'The explicitly provided test bucket must have versioning enabled.');
  } finally { probe.destroy(); }

  const key = `p12-test/${randomUUID()}`;
  const multiKey = `p12-test/${randomUUID()}`;
  const abortKey = `p12-test/${randomUUID()}`;
  const knownVersions = [], openUploads = [];
  let store = new S3ObjectStore(config);
  const remember = (objectKey, version) => {
    assert.ok(version, 'The test bucket must return a version ID.');
    knownVersions.push({ key: objectKey, versionId: version });
  };
  try {
    await test('real provider: stream put, metadata, conditional create, versioned read/delete and Range', async () => {
      const original = Buffer.from(`isolated-${randomUUID()}`), replacement = Buffer.from('replacement');
      const first = await store.put({ key, body: Readable.from([original]), contentLength: original.length, sha256: sha(original) });
      remember(key, first.versionId);
      const before = await store.head({ key, versionId: first.versionId });
      assert.equal(before.sha256, sha(original)); assert.equal(before.contentLength, original.length);
      let duplicateFailure;
      try {
        const unexpected = await store.put({ key, body: original, sha256: sha(original) });
        remember(key, unexpected.versionId);
      } catch (error) { duplicateFailure = error; }
      assert.ok(isError('PRECONDITION_FAILED')(duplicateFailure), 'Conditional create must reject an existing key.');
      const second = await store.put({ key, body: replacement, sha256: sha(replacement), ifAbsent: false });
      remember(key, second.versionId);
      assert.notEqual(first.versionId, second.versionId);
      assert.deepEqual(await read((await store.get({ key, versionId: first.versionId })).body), original);
      const range = await store.get({ key, versionId: first.versionId, range: { start: 1, end: 5 } });
      assert.equal(range.contentRange, `bytes 1-5/${original.length}`);
      assert.deepEqual(await read(range.body), original.subarray(1, 6));
      await store.deleteVersion({ key, versionId: second.versionId }); knownVersions.pop();
      assert.equal((await store.head({ key })).versionId, first.versionId);
    });
    await test('real provider: resume multipart with paginated ListParts and stream SHA-256', async () => {
      const partsData = [Buffer.alloc(5 * 1024 * 1024, 31), Buffer.alloc(5 * 1024 * 1024, 47), Buffer.from('last-part')];
      const expected = createHash('sha256'); for (const part of partsData) expected.update(part);
      const hash = expected.digest('hex');
      const started = await store.createMultipart({ key: multiKey, sha256: hash });
      openUploads.push({ key: multiKey, uploadId: started.uploadId });
      for (let i = 0; i < 2; i++) {
        const body = partsData[i];
        await store.uploadPart({ key: multiKey, uploadId: started.uploadId, partNumber: i + 1, body: Readable.from([body]), contentLength: body.length });
      }
      store.close(); store = new S3ObjectStore(config);
      const page = await store.listParts({ key: multiKey, uploadId: started.uploadId, maxParts: 1 });
      assert.equal(page.parts.length, 1); assert.equal(page.isTruncated, true); assert.ok(page.nextPartNumberMarker);
      const resumed = await store.listAllParts({ key: multiKey, uploadId: started.uploadId, maxParts: 1 });
      assert.deepEqual(resumed.map(p => p.partNumber), [1, 2]);
      const last = partsData[2];
      resumed.push(await store.uploadPart({ key: multiKey, uploadId: started.uploadId, partNumber: 3, body: Readable.from([last]), contentLength: last.length }));
      const result = await store.complete({ key: multiKey, uploadId: started.uploadId, parts: resumed });
      openUploads.pop(); remember(multiKey, result.versionId);
      const output = await store.get({ key: multiKey, versionId: result.versionId });
      const actual = createHash('sha256'); let size = 0;
      for await (const chunk of output.body) { actual.update(chunk); size += chunk.length; }
      assert.equal(size, partsData.reduce((sum, part) => sum + part.length, 0));
      assert.equal(actual.digest('hex'), hash);
      assert.equal((await store.head({ key: multiKey, versionId: result.versionId })).sha256, hash);
    });
    await test('real provider: abort rejects listing and completion', async () => {
      const started = await store.createMultipart({ key: abortKey, sha256: sha('abort') });
      openUploads.push({ key: abortKey, uploadId: started.uploadId });
      const part = await store.uploadPart({ key: abortKey, uploadId: started.uploadId, partNumber: 1, body: 'abort' });
      await store.abort({ key: abortKey, uploadId: started.uploadId }); openUploads.pop();
      await assert.rejects(store.listParts({ key: abortKey, uploadId: started.uploadId }), isError('NOT_FOUND'));
      await assert.rejects(store.complete({ key: abortKey, uploadId: started.uploadId, parts: [part] }), isError('NOT_FOUND'));
    });
  } finally {
    let cleanupError = false;
    for (const upload of openUploads) { try { await store.abort(upload); } catch { cleanupError = true; } }
    for (const object of knownVersions) { try { await store.deleteVersion(object); } catch { cleanupError = true; } }
    store.close();
    if (cleanupError) throw new Error('Real provider test cleanup failed for a known test upload or object version.');
  }
}

await runProtocolTests();
const names = ['P12_S3_ENDPOINT', 'P12_S3_REGION', 'P12_S3_BUCKET', 'P12_S3_ACCESS_KEY_ID', 'P12_S3_SECRET_ACCESS_KEY'];
const present = names.filter(name => process.env[name]);
if (present.length === 0) {
  console.log('SKIP real provider: no P12_S3_* endpoint/credential configuration supplied');
} else {
  assert.equal(present.length, names.length, 'Real provider requires all five P12_S3_* endpoint, region, bucket and credential variables.');
  await runRealProviderTest({
    endpoint: process.env.P12_S3_ENDPOINT, region: process.env.P12_S3_REGION, bucket: process.env.P12_S3_BUCKET,
    credentials: {
      accessKeyId: process.env.P12_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.P12_S3_SECRET_ACCESS_KEY,
      ...(process.env.P12_S3_SESSION_TOKEN ? { sessionToken: process.env.P12_S3_SESSION_TOKEN } : {}),
    },
  });
}
