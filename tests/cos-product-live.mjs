// Real COS acceptance for the compiled product adapter. This script deliberately
// accepts only the one S4.1 test plan and never prints credentials or digests.
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const BUCKET = 'duli-cos-remediation-ver-r1-1250000000';
const REGION = 'ap-chengdu';
const PARENT_PREFIX = 'duli-tests/s41-20261110/';
const PART_BYTES = 8 * 1024 * 1024;
const LARGE_BYTES = 512 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const REFRESH_SECONDS = 1800;
const CLEANUP_LEEWAY_MS = 60_000;
const INITIAL_LEEWAY_MS = 120_000;
const KEY_NAMES = ['versioned.bin', 'multipart.bin', 'aborted.bin', 'large.bin'];
const GROUPS = [
  'preflight', 'conditional_put', 'versioned_objects', 'multipart_pagination',
  'conditional_complete', 'multipart_complete', 'stream_cancel_and_abort',
  'prefix_inventory', 'cloud_authorization', 'credential_refresh', 'large_object',
];

const SAFE_CODES = new Set([
  'PLAN_INVALID', 'ENV_INVALID', 'EVIDENCE_EXISTS', 'JOURNAL_IO',
  'CREDENTIAL_INVALID', 'CREDENTIAL_EXPIRING', 'REFRESH_TIMEOUT',
  'REFRESH_INTERRUPTED', 'PREFIX_NOT_EMPTY', 'CHECK_FAILED', 'EXPECTED_403',
  'UNEXPECTED_SUCCESS', 'CLEANUP_INCOMPLETE', 'INTERRUPTED', 'UNEXPECTED',
  'INVALID_REQUEST', 'INVALID_RESPONSE', 'NOT_FOUND', 'PRECONDITION_FAILED',
  'CONFLICT', 'ACCESS_DENIED', 'INVALID_RANGE', 'CONDITIONAL_WRITE_UNSUPPORTED',
  'ABORTED', 'UNAVAILABLE',
]);

class RunnerFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function fail(code) {
  throw new RunnerFailure(code);
}

function check(condition, code = 'CHECK_FAILED') {
  if (!condition) fail(code);
}

export function safeCode(error) {
  return SAFE_CODES.has(error?.code) ? error.code : 'UNEXPECTED';
}

export function validatePlan(value) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'PLAN_INVALID');
  const fields = [
    'schemaVersion', 'runId', 'bucket', 'region', 'prefix', 'endpoint',
    'partBytes', 'largeObjectBytes', 'refreshWaitSeconds',
  ];
  check(Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)), 'PLAN_INVALID');
  check(typeof value.runId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.runId), 'PLAN_INVALID');
  check(value.schemaVersion === 1 && value.bucket === BUCKET && value.region === REGION &&
    value.prefix === `${PARENT_PREFIX}${value.runId}/` &&
    value.endpoint === `https://${BUCKET}.cos.${REGION}.myqcloud.com` &&
    value.partBytes === PART_BYTES && value.largeObjectBytes === LARGE_BYTES &&
    value.refreshWaitSeconds === REFRESH_SECONDS, 'PLAN_INVALID');
  return { ...value };
}

export function registeredKeys(plan) {
  return KEY_NAMES.map(name => `${plan.prefix}${name}`);
}

// Each independent 256 KiB block has its own pattern, so ordering and content
// mistakes are detectable without retaining the object in memory.
export function* deterministicChunks(runId, offset, length) {
  check(typeof runId === 'string' && Number.isSafeInteger(offset) && offset >= 0 &&
    Number.isSafeInteger(length) && length >= 0);
  let position = offset;
  let remaining = length;
  while (remaining > 0) {
    const block = Math.floor(position / CHUNK_BYTES);
    const inBlock = position % CHUNK_BYTES;
    const count = Math.min(remaining, CHUNK_BYTES - inBlock);
    const seed = createHash('sha256').update(`duli-s41:${runId}:${block}`).digest();
    const shift = inBlock % seed.length;
    const pattern = shift ? Buffer.concat([seed.subarray(shift), seed.subarray(0, shift)]) : seed;
    yield Buffer.alloc(count, pattern);
    position += count;
    remaining -= count;
  }
}

function generatedDigest(runId, length, metrics) {
  const hash = createHash('sha256');
  for (const chunk of deterministicChunks(runId, 0, length)) {
    hash.update(chunk);
    sampleMemory(metrics);
  }
  return hash.digest('hex');
}

function bodyFromChunks(chunks, metrics) {
  return Readable.from((async function* () {
    for (const chunk of chunks) {
      metrics.uploadBodyBytesReadBySdk += chunk.length;
      sampleMemory(metrics);
      yield chunk;
    }
  })());
}

function generatedBody(plan, offset, length, metrics) {
  return bodyFromChunks(deterministicChunks(plan.runId, offset, length), metrics);
}

function hashBytes(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sampleMemory(metrics) {
  metrics.peakRssBytesObserved = Math.max(metrics.peakRssBytesObserved, process.memoryUsage.rss());
}

async function readBody(body, metrics, retainBytes = false) {
  const hash = createHash('sha256');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    metrics.downloadBodyBytesConsumed += buffer.length;
    hash.update(buffer);
    if (retainBytes) {
      check(bytes <= 4096);
      chunks.push(buffer);
    }
    sampleMemory(metrics);
  }
  return { bytes, digest: hash.digest('hex'), data: retainBytes ? Buffer.concat(chunks) : undefined };
}

function fingerprint(identity) {
  check(identity && typeof identity.accessKeyId === 'string' &&
    typeof identity.secretAccessKey === 'string' && typeof identity.sessionToken === 'string' &&
    identity.expiration instanceof Date && Number.isFinite(identity.expiration.valueOf()), 'CREDENTIAL_INVALID');
  return createHash('sha256').update(identity.accessKeyId).update('\0')
    .update(identity.secretAccessKey).update('\0').update(identity.sessionToken).digest('hex');
}

function requireLifetime(identity, milliseconds) {
  fingerprint(identity);
  check(identity.expiration.valueOf() - Date.now() >= milliseconds, 'CREDENTIAL_EXPIRING');
}

// New journals are exclusive. Every subsequent update is flushed to a unique
// temporary file and renamed over the journal before the next mutation.
export class Journal {
  constructor(path, plan) {
    this.path = path;
    this.data = {
      schemaVersion: 1,
      runId: plan.runId,
      prefix: plan.prefix,
      keys: registeredKeys(plan).map(key => ({
        key, mutationAttempted: false, multipartAttempted: false, versions: [], uploads: [],
      })),
      cleanup: { status: 'NOT_STARTED', pending: [] },
    };
  }

  entry(key) {
    const entry = this.data.keys.find(item => item.key === key);
    check(entry);
    return entry;
  }

  async create() {
    let handle;
    try {
      handle = await open(this.path, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(this.data, null, 2)}\n`);
      await handle.sync();
    } catch (error) {
      if (error?.code === 'EEXIST') fail('EVIDENCE_EXISTS');
      fail('JOURNAL_IO');
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async save() {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(this.data, null, 2)}\n`);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, this.path);
    } catch {
      fail('JOURNAL_IO');
    } finally {
      await handle?.close().catch(() => {});
      await unlink(temporary).catch(() => {});
    }
  }

  async markMutation(key, multipart = false) {
    const entry = this.entry(key);
    entry.mutationAttempted = true;
    if (multipart) entry.multipartAttempted = true;
    await this.save();
  }

  async recordVersion(key, versionId) {
    if (typeof versionId === 'string' && versionId.length > 0) {
      const versions = this.entry(key).versions;
      if (!versions.includes(versionId)) versions.push(versionId);
      await this.save();
    }
    check(typeof versionId === 'string' && versionId.length > 0 && versionId !== 'null');
  }

  async recordUpload(key, uploadId) {
    check(typeof uploadId === 'string' && uploadId.length > 0);
    this.entry(key).uploads.push({ uploadId, status: 'OPEN' });
    await this.save();
  }

  async finishUpload(key, uploadId, status) {
    const upload = this.entry(key).uploads.find(item => item.uploadId === uploadId);
    check(upload && (status === 'COMPLETED' || status === 'ABORTED'));
    upload.status = status;
    await this.save();
  }
}

async function inventoryAll(store) {
  const objects = [];
  let keyMarker;
  let versionMarker;
  for (let pageNumber = 0; pageNumber < 32; pageNumber++) {
    const page = await store.inventory(keyMarker, versionMarker);
    objects.push(...page.objects);
    if (!page.more) return objects;
    check(page.keyMarker && (page.keyMarker !== keyMarker || page.versionMarker !== versionMarker));
    keyMarker = page.keyMarker;
    versionMarker = page.versionMarker;
  }
  fail('INVALID_RESPONSE');
}

function isMissing(error) {
  return error?.code === 'NOT_FOUND';
}

// Discovery is restricted to the exact run prefix and then to the registered
// keys. Multipart discovery itself is made separately for each exact key.
export async function cleanupOwned(store, journal) {
  const pending = [];
  let journalFailed = false;
  const save = async () => {
    journal.data.cleanup = { status: 'IN_PROGRESS', pending: [...pending] };
    try { await journal.save(); } catch { journalFailed = true; }
  };
  const attempted = journal.data.keys.filter(entry => entry.mutationAttempted);
  await save();

  for (const entry of attempted.filter(item => item.multipartAttempted)) {
    const ids = new Set(entry.uploads.filter(item => item.status === 'OPEN').map(item => item.uploadId));
    try {
      for (const id of await store.findMultipart(entry.key)) ids.add(id);
    } catch {
      pending.push({ type: 'multipart-discovery', key: entry.key });
    }
    for (const uploadId of ids) {
      try {
        await store.abort({ key: entry.key, uploadId });
      } catch (error) {
        if (!isMissing(error)) pending.push({ type: 'multipart', key: entry.key, uploadId });
      }
      await save();
    }
  }

  const versions = new Map(attempted.map(entry => [entry.key, new Set(entry.versions)]));
  try {
    for (const item of await inventoryAll(store)) {
      if (!versions.has(item.key)) continue;
      if (typeof item.version === 'string' && item.version.length) versions.get(item.key).add(item.version);
      else pending.push({ type: 'version-discovery', key: item.key });
    }
  } catch {
    for (const entry of attempted) pending.push({ type: 'version-discovery', key: entry.key });
  }
  for (const [key, ids] of versions) {
    for (const versionId of ids) {
      try {
        await store.deleteVersion({ key, versionId });
      } catch (error) {
        if (!isMissing(error)) pending.push({ type: 'version', key, versionId });
      }
      await save();
    }
  }

  // Confirm the owned identities are actually absent; an unknown sibling is
  // neither deleted nor reported as an owned resource.
  try {
    for (const item of await inventoryAll(store)) {
      if (!versions.has(item.key)) continue;
      if (typeof item.version === 'string' && item.version.length) {
        pending.push({ type: 'version', key: item.key, versionId: item.version });
      } else pending.push({ type: 'version-discovery', key: item.key });
    }
  } catch {
    for (const entry of attempted) pending.push({ type: 'version-discovery', key: entry.key });
  }
  for (const entry of attempted.filter(item => item.multipartAttempted)) {
    try {
      for (const uploadId of await store.findMultipart(entry.key)) {
        pending.push({ type: 'multipart', key: entry.key, uploadId });
      }
    } catch {
      pending.push({ type: 'multipart-discovery', key: entry.key });
    }
  }

  const unique = [...new Map(pending.map(item => [JSON.stringify(item), item])).values()];
  journal.data.cleanup = { status: unique.length || journalFailed ? 'FAIL' : 'PASS', pending: unique };
  try { await journal.save(); } catch { journalFailed = true; journal.data.cleanup.status = 'FAIL'; }
  return { ok: !unique.length && !journalFailed, pending: unique, journalFailed };
}

function installMetrics(client, metrics) {
  const handler = client.config.requestHandler;
  check(typeof handler.updateHttpClientConfig === 'function', 'ENV_INVALID');
  handler.updateHttpClientConfig('connectionTimeout', 15_000);
  handler.updateHttpClientConfig('requestTimeout', 600_000);
  handler.updateHttpClientConfig('socketTimeout', 600_000);
  client.middlewareStack.add((next, context) => async args => {
    metrics.requestAttempts += 1;
    const command = typeof context.commandName === 'string' && /^[A-Za-z]+Command$/.test(context.commandName)
      ? context.commandName : 'OtherCommand';
    metrics.requestsByCommand[command] = (metrics.requestsByCommand[command] ?? 0) + 1;
    return next(args);
  }, { step: 'finalizeRequest', priority: 'low', name: 'duliAcceptanceMetrics' });
}

async function expectLocalRejection(action, metrics) {
  const attempts = metrics.requestAttempts;
  let rejected = false;
  try { await action(); } catch (error) { rejected = error?.code === 'CONDITIONAL_WRITE_UNSUPPORTED'; }
  check(rejected && metrics.requestAttempts === attempts);
}

async function expect403(action) {
  let status;
  try {
    await action();
    fail('UNEXPECTED_SUCCESS');
  } catch (error) {
    if (error instanceof RunnerFailure) throw error;
    status = error?.$metadata?.httpStatusCode;
  }
  check(status === 403, 'EXPECTED_403');
}

function versionIs(value, expected) {
  check(typeof value === 'string' && value === expected);
}

async function waitForRefresh(source, initial, seconds, signal) {
  const previous = fingerprint(initial);
  const deadline = Date.now() + seconds * 1000;
  process.stdout.write('WAITING_FOR_REFRESH\n');
  while (Date.now() < deadline) {
    if (signal.aborted) fail('REFRESH_INTERRUPTED');
    let current;
    try { current = await source(); } catch { /* An atomic replacement may be briefly unavailable. */ }
    if (current && fingerprint(current) !== previous) {
      requireLifetime(current, INITIAL_LEEWAY_MS);
      return current;
    }
    // Preserve a real, still-valid identity for cleanup rather than fabricating
    // expiration or waiting until the old identity has already expired.
    check(initial.expiration.valueOf() - Date.now() > CLEANUP_LEEWAY_MS, 'CREDENTIAL_EXPIRING');
    try { await delay(1000, undefined, { signal }); } catch { fail('REFRESH_INTERRUPTED'); }
  }
  fail('REFRESH_TIMEOUT');
}

async function writeSummary(path, summary) {
  let handle;
  try {
    handle = await open(path, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(summary, null, 2)}\n`);
    await handle.sync();
  } catch (error) {
    if (error?.code === 'EEXIST') fail('EVIDENCE_EXISTS');
    fail('JOURNAL_IO');
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function run() {
  const started = Date.now();
  const metrics = {
    requestAttempts: 0, requestsByCommand: {}, uploadBodyBytesReadBySdk: 0,
    downloadBodyBytesConsumed: 0, peakRssBytesObserved: process.memoryUsage.rss(),
  };
  const groups = Object.fromEntries(GROUPS.map(name => [name, { status: 'NOT_RUN' }]));
  const summary = { schemaVersion: 1, status: 'FAIL', groups, metrics, cleanup: { status: 'NOT_STARTED', pending: [] } };
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let store;
  let journal;
  let summaryPath;
  let hasJournal = false;
  let failure;

  const group = async (name, action) => {
    const start = performance.now();
    try {
      if (stop.signal.aborted) fail('INTERRUPTED');
      const value = await action();
      groups[name] = { status: 'PASS', elapsedMs: Math.round(performance.now() - start) };
      process.stdout.write(`PASS ${name}\n`);
      return value;
    } catch (error) {
      const code = safeCode(error);
      groups[name] = { status: 'FAIL', code, elapsedMs: Math.round(performance.now() - start) };
      process.stdout.write(`FAIL ${name} ${code}\n`);
      throw new RunnerFailure(code);
    }
  };

  try {
    const build = process.env.DULI_COS_TEST_BUILD;
    const planPath = process.env.DULI_COS_ACCEPTANCE_PLAN;
    const credentialPath = process.env.DULI_S3_STS_FILE;
    const evidencePath = process.env.DULI_COS_ACCEPTANCE_EVIDENCE;
    check([build, planPath, credentialPath, evidencePath].every(item => typeof item === 'string' && isAbsolute(item)), 'ENV_INVALID');
    summaryPath = join(evidencePath, 'summary.json');
    let plan;
    try { plan = validatePlan(JSON.parse(await readFile(planPath, 'utf8'))); }
    catch (error) { if (error instanceof RunnerFailure) throw error; fail('PLAN_INVALID'); }
    summary.runId = plan.runId;
    journal = new Journal(join(evidencePath, 'journal.json'), plan);
    await journal.create();
    hasJournal = true;

    const storePath = resolve(build, 'services/api/src/hub/s3-store.js');
    const require = createRequire(storePath);
    const { S3ObjectStore } = require(storePath);
    const { storageCredentialsFromEnv } = require(resolve(build, 'services/api/src/hub/storage-credentials.js'));
    const { S3Client, HeadObjectCommand, ListObjectVersionsCommand } = require('@aws-sdk/client-s3');
    const source = storageCredentialsFromEnv(process.env);
    check(typeof source === 'function', 'CREDENTIAL_INVALID');
    let providerCalls = 0;
    let lastIdentity;
    const provider = async () => {
      const identity = await source();
      lastIdentity = fingerprint(identity);
      providerCalls += 1;
      return identity;
    };
    const initialIdentity = await source();
    requireLifetime(initialIdentity, INITIAL_LEEWAY_MS);
    store = new S3ObjectStore({
      endpoint: plan.endpoint, region: plan.region, bucket: plan.bucket,
      keyPrefix: plan.prefix, credentials: provider, encryption: 'AES256',
    });
    installMetrics(store.client, metrics);
    const [versionedKey, multipartKey, abortedKey, largeKey] = registeredKeys(plan);
    const signal = stop.signal;
    const first = Buffer.from(`DULI S4.1 ${plan.runId} first version\n`);
    const second = Buffer.from(`DULI S4.1 ${plan.runId} second version\n`);
    let firstVersion;
    let secondVersion;
    let multipartUpload;
    let multipartParts;
    let multipartVersion;
    const multipartLength = PART_BYTES + 1024;
    const multipartDigest = generatedDigest(plan.runId, multipartLength, metrics);

    await group('preflight', async () => {
      check((await inventoryAll(store)).length === 0, 'PREFIX_NOT_EMPTY');
      for (const key of registeredKeys(plan)) {
        check((await store.findMultipart(key)).length === 0, 'PREFIX_NOT_EMPTY');
      }
    });

    await group('conditional_put', async () => {
      await expectLocalRejection(() => store.put({ key: versionedKey, body: first, sha256: hashBytes(first) }), metrics);
    });

    await group('versioned_objects', async () => {
      await journal.markMutation(versionedKey);
      const put = async data => {
        const result = await store.put({ key: versionedKey, body: bodyFromChunks([data], metrics),
          contentLength: data.length, sha256: hashBytes(data), ifAbsent: false, signal });
        await journal.recordVersion(versionedKey, result.versionId);
        return result.versionId;
      };
      firstVersion = await put(first);
      secondVersion = await put(second);
      check(firstVersion !== secondVersion);
      for (const [versionId, data] of [[firstVersion, first], [secondVersion, second]]) {
        const head = await store.head({ key: versionedKey, versionId, signal });
        versionIs(head.versionId, versionId);
        check(head.contentLength === data.length && head.sha256 === hashBytes(data) && head.encryption === 'AES256');
        const object = await store.get({ key: versionedKey, versionId, signal });
        versionIs(object.versionId, versionId);
        const actual = await readBody(object.body, metrics, true);
        check(actual.bytes === data.length && actual.digest === hashBytes(data) && actual.data.equals(data));
      }
      const range = { start: 5, end: 21 };
      const object = await store.get({ key: versionedKey, versionId: firstVersion, range, signal });
      versionIs(object.versionId, firstVersion);
      const actual = await readBody(object.body, metrics, true);
      const expected = first.subarray(range.start, range.end + 1);
      check(actual.data.equals(expected) && actual.bytes === expected.length &&
        object.contentRange === `bytes ${range.start}-${range.end}/${first.length}`);
    });

    await group('multipart_pagination', async () => {
      await journal.markMutation(multipartKey, true);
      const created = await store.createMultipart({ key: multipartKey, sha256: multipartDigest, signal });
      multipartUpload = created.uploadId;
      await journal.recordUpload(multipartKey, multipartUpload);
      const uploaded = [];
      for (const [partNumber, offset, size] of [[1, 0, PART_BYTES], [2, PART_BYTES, 1024]]) {
        uploaded.push(await store.uploadPart({ key: multipartKey, uploadId: multipartUpload, partNumber,
          body: generatedBody(plan, offset, size, metrics), contentLength: size, signal }));
      }
      const page1 = await store.listParts({ key: multipartKey, uploadId: multipartUpload, maxParts: 1, signal });
      check(page1.isTruncated && page1.parts.length === 1 && page1.nextPartNumberMarker);
      const page2 = await store.listParts({ key: multipartKey, uploadId: multipartUpload, maxParts: 1,
        partNumberMarker: page1.nextPartNumberMarker, signal });
      await writeSummary(join(evidencePath, 'multipart-pages.json'), { page1, page2, uploaded });
      check(page2.parts.length === 1 && page2.parts[0].partNumber === 2);
      multipartParts = await store.listAllParts({ key: multipartKey, uploadId: multipartUpload, maxParts: 1, signal });
      check(multipartParts.length === 2 && multipartParts.every((item, index) =>
        item.partNumber === uploaded[index].partNumber && item.etag === uploaded[index].etag &&
        item.size === uploaded[index].size));
    });

    await group('conditional_complete', async () => {
      await expectLocalRejection(() => store.complete({ key: multipartKey, uploadId: multipartUpload, parts: multipartParts, signal }), metrics);
    });

    await group('multipart_complete', async () => {
      const result = await store.complete({ key: multipartKey, uploadId: multipartUpload, parts: multipartParts, ifAbsent: false, signal });
      await journal.recordVersion(multipartKey, result.versionId);
      multipartVersion = result.versionId;
      await journal.finishUpload(multipartKey, multipartUpload, 'COMPLETED');
      const head = await store.head({ key: multipartKey, versionId: multipartVersion, signal });
      versionIs(head.versionId, multipartVersion);
      check(head.contentLength === multipartLength && head.sha256 === multipartDigest && head.encryption === 'AES256');
      const object = await store.get({ key: multipartKey, versionId: multipartVersion, signal });
      versionIs(object.versionId, multipartVersion);
      const actual = await readBody(object.body, metrics);
      check(actual.bytes === multipartLength && actual.digest === multipartDigest);
    });

    await group('stream_cancel_and_abort', async () => {
      const object = await store.get({ key: multipartKey, versionId: multipartVersion, signal });
      const closed = new Promise(resolveClose => object.body.once('close', resolveClose));
      object.body.on('error', () => {});
      let consumed = 0;
      for await (const chunk of object.body) {
        consumed += chunk.length;
        metrics.downloadBodyBytesConsumed += chunk.length;
        break;
      }
      if (!object.body.destroyed) object.body.destroy();
      await closed;
      check(consumed > 0 && consumed < multipartLength && object.body.destroyed);

      await journal.markMutation(abortedKey, true);
      const created = await store.createMultipart({ key: abortedKey, sha256: hashBytes(first), signal });
      await journal.recordUpload(abortedKey, created.uploadId);
      await store.uploadPart({ key: abortedKey, uploadId: created.uploadId, partNumber: 1,
        body: bodyFromChunks([first], metrics), contentLength: first.length, signal });
      check((await store.findMultipart(abortedKey)).includes(created.uploadId));
      await store.abort({ key: abortedKey, uploadId: created.uploadId, signal });
      await journal.finishUpload(abortedKey, created.uploadId, 'ABORTED');
      check(!(await store.findMultipart(abortedKey)).includes(created.uploadId));
    });

    await group('prefix_inventory', async () => {
      const items = await inventoryAll(store);
      const expected = [[versionedKey, firstVersion], [versionedKey, secondVersion], [multipartKey, multipartVersion]];
      check(items.length === expected.length && expected.every(([key, version]) =>
        items.some(item => item.key === key && item.version === version)));
    });

    await group('cloud_authorization', async () => {
      // One fresh client per request makes the SDK resolve the same file-backed
      // provider again; no product prefix guard participates in these requests.
      const raw = async command => {
        const client = new S3Client({ endpoint: `https://cos.${REGION}.myqcloud.com`, region: REGION,
          credentials: provider, forcePathStyle: false, requestChecksumCalculation: 'WHEN_REQUIRED',
          responseChecksumValidation: 'WHEN_REQUIRED', maxAttempts: 1 });
        installMetrics(client, metrics);
        try { return await client.send(command, { abortSignal: signal }); }
        finally { client.destroy(); }
      };
      const siblingId = plan.runId === '00000000-0000-4000-8000-000000000000'
        ? '00000000-0000-4000-8000-000000000001' : '00000000-0000-4000-8000-000000000000';
      const sibling = `${PARENT_PREFIX}${siblingId}/`;
      await expect403(() => raw(new HeadObjectCommand({ Bucket: BUCKET, Key: `${sibling}forbidden-probe` })));
      for (const prefix of [undefined, PARENT_PREFIX, sibling]) {
        await expect403(() => raw(new ListObjectVersionsCommand({ Bucket: BUCKET, Prefix: prefix, MaxKeys: 1 })));
      }
    });

    await group('credential_refresh', async () => {
      const before = providerCalls;
      await store.head({ key: versionedKey, versionId: secondVersion, signal });
      check(providerCalls > before && lastIdentity === fingerprint(initialIdentity));
      const replacement = await waitForRefresh(source, initialIdentity, plan.refreshWaitSeconds, signal);
      const afterWait = providerCalls;
      const head = await store.head({ key: versionedKey, versionId: secondVersion, signal });
      versionIs(head.versionId, secondVersion);
      check(providerCalls > afterWait && lastIdentity === fingerprint(replacement));
    });

    // The largest transfer is intentionally last and never materializes 512 MiB.
    await group('large_object', async () => {
      const digest = generatedDigest(plan.runId, LARGE_BYTES, metrics);
      await journal.markMutation(largeKey, true);
      const created = await store.createMultipart({ key: largeKey, sha256: digest, signal });
      await journal.recordUpload(largeKey, created.uploadId);
      const parts = [];
      for (let partNumber = 1; partNumber <= 64; partNumber++) {
        requireLifetime(await source(), CLEANUP_LEEWAY_MS);
        parts.push(await store.uploadPart({ key: largeKey, uploadId: created.uploadId, partNumber,
          body: generatedBody(plan, (partNumber - 1) * PART_BYTES, PART_BYTES, metrics),
          contentLength: PART_BYTES, signal }));
      }
      check(parts.length === 64);
      const result = await store.complete({ key: largeKey, uploadId: created.uploadId, parts, ifAbsent: false, signal });
      await journal.recordVersion(largeKey, result.versionId);
      await journal.finishUpload(largeKey, created.uploadId, 'COMPLETED');
      const head = await store.head({ key: largeKey, versionId: result.versionId, signal });
      versionIs(head.versionId, result.versionId);
      check(head.contentLength === LARGE_BYTES && head.sha256 === digest && head.encryption === 'AES256');
      const object = await store.get({ key: largeKey, versionId: result.versionId, signal });
      versionIs(object.versionId, result.versionId);
      const actual = await readBody(object.body, metrics);
      check(actual.bytes === LARGE_BYTES && actual.digest === digest);
    });
  } catch (error) {
    failure = safeCode(error);
    if (!Object.values(groups).some(item => item.status === 'FAIL')) {
      process.stdout.write(`FAIL setup ${failure}\n`);
    }
  } finally {
    if (store && hasJournal && journal.data.keys.some(entry => entry.mutationAttempted)) {
      try {
        const result = await cleanupOwned(store, journal);
        summary.cleanup = { status: result.ok ? 'PASS' : 'FAIL', pending: result.pending };
        if (!result.ok) failure = 'CLEANUP_INCOMPLETE';
        process.stdout.write(`${result.ok ? 'PASS' : 'FAIL'} cleanup${result.ok ? '' : ' CLEANUP_INCOMPLETE'}\n`);
      } catch {
        failure = 'CLEANUP_INCOMPLETE';
        summary.cleanup = { status: 'FAIL', pending: journal.data.cleanup.pending };
        process.stdout.write('FAIL cleanup CLEANUP_INCOMPLETE\n');
      }
    } else {
      summary.cleanup = { status: 'NOT_REQUIRED', pending: [] };
    }
    store?.close();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    sampleMemory(metrics);
    metrics.wallTimeMs = Date.now() - started;
    if (process.platform === 'linux') metrics.peakRssBytesObserved = Math.max(metrics.peakRssBytesObserved, process.resourceUsage().maxRSS * 1024);
    summary.status = !failure && Object.values(groups).every(item => item.status === 'PASS') &&
      summary.cleanup.status === 'PASS' ? 'PASS' : 'FAIL';
    if (failure) summary.failureCode = failure;
    if (summaryPath && failure !== 'EVIDENCE_EXISTS') {
      try { await writeSummary(summaryPath, summary); }
      catch { summary.status = 'FAIL'; process.stdout.write('FAIL summary JOURNAL_IO\n'); }
    }
    process.stdout.write(`${summary.status} summary\n`);
    if (summary.status !== 'PASS') process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch(() => {
    process.stdout.write('FAIL runtime UNEXPECTED\n');
    process.exitCode = 1;
  });
}
