import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cleanupOwned, deterministicChunks, registeredKeys, safeCode, validatePlan,
} from './cos-product-live.mjs';

const runId = '12345678-1234-4234-8234-123456789abc';
const bucket = 'duli-cos-remediation-ver-r1-1250000000';
const plan = {
  schemaVersion: 1,
  runId,
  bucket,
  region: 'ap-chengdu',
  prefix: `duli-tests/s41-20261110/${runId}/`,
  endpoint: `https://${bucket}.cos.ap-chengdu.myqcloud.com`,
  partBytes: 8388608,
  largeObjectBytes: 536870912,
  refreshWaitSeconds: 1800,
};

test('plan accepts only the authorized bucket, region, prefix, capacity and schema', () => {
  assert.deepEqual(validatePlan(plan), plan);
  const bad = [
    { bucket: 'another-1250000000' }, { region: 'ap-beijing' },
    { prefix: 'duli-tests/s41-20261110/' }, { endpoint: `${plan.endpoint}/other` },
    { partBytes: 1 }, { largeObjectBytes: 1 }, { refreshWaitSeconds: 1 },
    { runId: '../another' }, { extra: true },
  ];
  for (const change of bad) assert.throws(() => validatePlan({ ...plan, ...change }), { code: 'PLAN_INVALID' });
  assert.equal(registeredKeys(plan).length, 4);
  assert.ok(registeredKeys(plan).every(key => key.startsWith(plan.prefix)));
});

test('generated data is deterministic and independent of part and chunk boundaries', () => {
  const length = 1024 * 1024 + 137;
  const all = Buffer.concat([...deterministicChunks(runId, 0, length)]);
  const first = 300_001;
  const split = Buffer.concat([
    ...deterministicChunks(runId, 0, first),
    ...deterministicChunks(runId, first, length - first),
  ]);
  assert.deepEqual(split, all);
  assert.notDeepEqual(all.subarray(0, 32), all.subarray(262144, 262144 + 32));
  assert.notEqual(createHash('sha256').update(all).digest('hex'),
    createHash('sha256').update(Buffer.concat([...deterministicChunks('another', 0, length)])).digest('hex'));
  assert.ok([...deterministicChunks(runId, 0, length)].every(chunk => chunk.length <= 262144));
});

function fixture() {
  const [key, multipart] = registeredKeys(plan);
  const outsider = `${plan.prefix}not-registered.bin`;
  const objects = [
    { key, version: 'received-version' },
    { key, version: 'lost-response-version' },
    { key: outsider, version: 'leave-alone' },
  ];
  const uploads = new Map([[multipart, new Set(['known-upload', 'lost-response-upload'])]]);
  const deleted = [];
  const aborted = [];
  const journal = {
    data: {
      keys: [
        { key, mutationAttempted: true, multipartAttempted: false, versions: ['received-version'], uploads: [] },
        { key: multipart, mutationAttempted: true, multipartAttempted: true, versions: [],
          uploads: [{ uploadId: 'known-upload', status: 'OPEN' }] },
      ],
      cleanup: { status: 'NOT_STARTED', pending: [] },
    },
    async save() {},
  };
  const store = {
    async inventory() { return { objects: [...objects], more: false }; },
    async findMultipart(target) { return [...(uploads.get(target) ?? [])]; },
    async abort({ key: target, uploadId }) {
      aborted.push([target, uploadId]);
      uploads.get(target)?.delete(uploadId);
    },
    async deleteVersion({ key: target, versionId }) {
      deleted.push([target, versionId]);
      const index = objects.findIndex(item => item.key === target && item.version === versionId);
      if (index !== -1) objects.splice(index, 1);
    },
  };
  return { key, multipart, outsider, objects, uploads, deleted, aborted, journal, store };
}

test('cleanup recovers lost responses but never deletes an unregistered key', async () => {
  const f = fixture();
  const result = await cleanupOwned(f.store, f.journal);
  assert.equal(result.ok, true);
  assert.deepEqual(f.objects, [{ key: f.outsider, version: 'leave-alone' }]);
  assert.deepEqual(f.deleted, [[f.key, 'received-version'], [f.key, 'lost-response-version']]);
  assert.deepEqual(f.aborted, [[f.multipart, 'known-upload'], [f.multipart, 'lost-response-upload']]);
  assert.equal(f.journal.data.cleanup.status, 'PASS');
});

test('cleanup fails closed and records the precise unresolved versions, uploads and discovery', async () => {
  const f = fixture();
  f.store.findMultipart = async () => { throw Error('private'); };
  f.store.deleteVersion = async () => { throw Error('private'); };
  f.store.abort = async () => { throw Error('private'); };
  const result = await cleanupOwned(f.store, f.journal);
  assert.equal(result.ok, false);
  assert.ok(result.pending.some(item => item.type === 'multipart-discovery' && item.key === f.multipart));
  assert.ok(result.pending.some(item => item.type === 'multipart' && item.key === f.multipart && item.uploadId === 'known-upload'));
  assert.ok(result.pending.some(item => item.type === 'version' && item.key === f.key && item.versionId === 'lost-response-version'));
  assert.equal(f.journal.data.cleanup.status, 'FAIL');
  assert.ok(!JSON.stringify(f.journal.data).includes('private'));
});

test('error output accepts only a fixed allowlist of codes', () => {
  assert.equal(safeCode({ code: 'ACCESS_DENIED', message: 'private' }), 'ACCESS_DENIED');
  assert.equal(safeCode({ code: 'credential value' }), 'UNEXPECTED');
  assert.equal(safeCode(new Error('private')), 'UNEXPECTED');
});
