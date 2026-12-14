import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

// This program runs only in the isolated, read-only S4.3 test container.
// Temporary credentials stay in the process and never enter its evidence.
const require = createRequire('/app/services/api/src/hub/s3-store.js');
const { S3Client, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { createTencentAssumeRoleIssuer, createScopedCosCredentials, storageCredentialsFromEnv,
  S3ObjectStore, cosObjectSessionPolicy, sts } = require('/app/publication-runtime/services/asset-publication/sts-runtime.cjs');
const plan = JSON.parse(await readFile('/evidence/plan.json', 'utf8'));
const expectedPrefix = 'duli-tests/s43-20261110/dbe9baf9-36ee-42e1-b6d2-47884a23f667/';
if (plan.bucket !== 'duli-cos-remediation-ver-r1-1250000000' || plan.region !== 'ap-chengdu' ||
    plan.prefix !== expectedPrefix || plan.roleArn !== 'qcs::cam::uin/100000000000:roleName/DULI-COS-S43-TEST') throw Error('PROBE_PLAN_INVALID');
const probeRunId = randomUUID();
const prefix = plan.prefix + 'expiry-probe/' + probeRunId + '/';
const realm = randomUUID(), owner = randomUUID(), intentId = randomUUID();
const lookup = { realm, owner, intentId };
const payload = Buffer.from('DULI S4.3 synthetic expiry probe');
const sha256 = createHash('sha256').update(payload).digest('hex');
const key = prefix + 'object-' + randomUUID() + '.bin';
const businessNotAfterMs = Date.now() + 2_700_000;
const evidencePath = '/evidence/s43-expiry-' + probeRunId + '.json';
const evidence = { scope: 'live cloud STS and COS using synthetic local Witness response',
  bucket: plan.bucket, prefix, key, probeRunId, businessNotAfterMs, status: 'RUNNING', checks: [], samples: [], cleanup: 'PENDING' };
const persist = async () => writeFile(evidencePath, JSON.stringify(evidence, null, 2), { mode: 0o600 });
const progress = async (name, data = {}) => {
  evidence.checks.push({ name, at: new Date().toISOString(), ...data });
  await persist();
  process.stdout.write('S43_PROGRESS=' + JSON.stringify({ name, ...data }) + '\n');
};
const source = storageCredentialsFromEnv({ DULI_S3_STS_FILE: '/run/duli-sts/sts.json' });
const issue = createTencentAssumeRoleIssuer({ roleArn: plan.roleArn, region: plan.region, source,
  clientFactory: config => ({ async AssumeRole(request) {
    try { return await new sts.v20180813.Client(config).AssumeRole(request); }
    catch (error) {
      const code = error?.code;
      const name = error?.name;
      let message = String(error?.message ?? '');
      for (const secret of [config.credential?.secretId, config.credential?.secretKey, config.credential?.token]) {
        if (typeof secret === 'string' && secret.length) message = message.split(secret).join('[REDACTED]');
      }
      message = message.replace(/AKID[A-Za-z0-9_-]+/g, '[REDACTED]').replace(/[A-Za-z0-9_+\/=-]{28,}/g, '[REDACTED]').slice(0, 700);
      evidence.assumeRoleFailure = {
        code: typeof code === 'string' && /^(AuthFailure|InvalidParameter|InvalidParameterValue|UnauthorizedOperation|FailedOperation|InternalError|RequestLimitExceeded|ResourceNotFound)(\.[A-Za-z]+)?$/.test(code) ? code : 'OTHER',
        type: ['Error', 'TencentCloudSDKException', 'FetchError', 'AbortError', 'TypeError'].includes(name) ? name : 'OTHER',
        httpStatus: Number.isInteger(error?.$metadata?.httpStatusCode) ? error.$metadata.httpStatusCode : null,
        redactedMessage: message,
        categories: Object.entries({ role: /role|角色/i, trust: /trust|信任/i, policy: /policy|策略/i,
          federation: /federat|联合身份/i, temporary: /temporary|临时/i, token: /token|令牌/i,
          permission: /permission|permitted|authoriz|权限|授权/i, identity: /identity|principal|身份|主体/i,
          expired: /expir|过期/i, unsupported: /not support|unsupport|不支持/i }).filter(([, expression]) => expression.test(String(error?.message ?? ''))).map(([key]) => key),
      };
      await persist();
      process.stdout.write('S43_STS_DIAGNOSTIC=' + JSON.stringify(evidence.assumeRoleFailure) + '\n');
      throw error;
    }
  } }) });
const witness = { async call(action, body) {
  if (action !== 'asset.lookup' || body.realm !== realm || body.owner !== owner || body.intentId !== intentId) throw Error('WITNESS_SCOPE');
  return { ...lookup, purpose: 'new-private-asset', release: false, serviceEpoch: 1, state: 'REGISTERED',
    publishNotAfterMs: businessNotAfterMs, storage: { bucket: plan.bucket, region: plan.region, keyPrefix: prefix }, reference: null };
} };
const broker = createScopedCosCredentials({ witness, issue, durationSeconds: 900 });
const provider = broker.forPublication(lookup);
const storeOptions = { bucket: plan.bucket, region: plan.region, endpoint: `https://${plan.bucket}.cos.${plan.region}.myqcloud.com`,
  keyPrefix: prefix, encryption: 'AES256' };
let store, cleanupStore, oldRaw, freshRaw, versionId, mutationAttempted = false;
let lastStorageIdentity;
const rawClient = identity => {
  const credentials = { accessKeyId: identity.accessKeyId, secretAccessKey: identity.secretAccessKey, sessionToken: identity.sessionToken };
  const client = new S3Client({ endpoint: `https://cos.${plan.region}.myqcloud.com`, region: plan.region, credentials,
    forcePathStyle: false, maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
  let lastResponse = null;
  client.middlewareStack.add(next => async args => {
    const result = await next(args);
    const response = result.response;
    lastResponse = { status: response.statusCode, serverDate: response.headers?.date ?? null };
    return result;
  }, { step: 'deserialize', priority: 'low', name: 's43ResponseClock' });
  return { client, async probe() {
    lastResponse = null;
    const startedAtMs = Date.now();
    try { await client.send(new HeadObjectCommand({ Bucket: plan.bucket, Key: key, VersionId: versionId }),
      { abortSignal: AbortSignal.timeout(12000) }); }
    catch (error) { if (!lastResponse) lastResponse = { status: error?.$metadata?.httpStatusCode ?? null, serverDate: null }; }
    return { startedAtMs, receivedAtMs: Date.now(), ...lastResponse };
  } };
};

try {
  await persist();
  const old = await provider();
  const firstStatus = broker.status().scopes[0];
  assert.equal(firstStatus.businessNotAfterMs, businessNotAfterMs);
  const firstExpirationMs = old.expiration.getTime();
  await progress('OLD_ISSUED', { expiration: old.expiration.toISOString(), businessNotAfterMs });
  store = new S3ObjectStore({ ...storeOptions, credentials: async () => {
    const identity = await provider(); lastStorageIdentity = identity.accessKeyId; return identity;
  } });
  // The registered key is durable before the cloud mutation.
  evidence.registeredKeys = [key]; await persist();
  mutationAttempted = true;
  const written = await store.put({ key, body: payload, sha256, ifAbsent: false, signal: AbortSignal.timeout(15000) });
  versionId = written.versionId;
  assert.ok(versionId && versionId !== 'null');
  evidence.versionId = versionId; await persist();
  const initial = await store.head({ key, versionId, signal: AbortSignal.timeout(12000) });
  assert.equal(initial.encryption, 'AES256');
  await progress('UPLOAD_HEAD_PASS', { versionIdPresent: true, encryption: initial.encryption });
  const refreshAt = firstExpirationMs - 59_000;
  while (Date.now() < refreshAt) await sleep(Math.min(30_000, refreshAt - Date.now()));
  const fresh = await provider();
  const refreshedStatus = broker.status().scopes[0];
  assert.notEqual(fresh.accessKeyId, old.accessKeyId);
  assert.ok(fresh.expiration.getTime() > firstExpirationMs);
  assert.equal(refreshedStatus.businessNotAfterMs, businessNotAfterMs);
  await progress('PROVIDER_REFRESH_PASS', { oldExpiration: old.expiration.toISOString(), newExpiration: fresh.expiration.toISOString(),
    businessNotAfterMs, separateIdentities: true });
  const refreshedHead = await store.head({ key, versionId, signal: AbortSignal.timeout(12000) });
  assert.equal(refreshedHead.encryption, 'AES256');
  assert.equal(lastStorageIdentity, fresh.accessKeyId);
  await progress('SAME_SDK_INSTANCE_AFTER_REFRESH_PASS');
  oldRaw = rawClient(old); freshRaw = rawClient(fresh);
  const beforeExpiry = { old: await oldRaw.probe(), fresh: await freshRaw.probe() };
  assert.equal(beforeExpiry.old.status, 200); assert.equal(beforeExpiry.fresh.status, 200);
  evidence.beforeExpiry = beforeExpiry; await persist();
  await progress('OLD_AND_NEW_CONTROL_BEFORE_EXPIRY_PASS');
  for (const offsetSeconds of [0, 5, 30, 60, 120]) {
    const instant = firstExpirationMs + offsetSeconds * 1000;
    if (Date.now() < instant) await sleep(instant - Date.now());
    if (offsetSeconds === 0) {
      const localOld = new S3ObjectStore({ ...storeOptions, credentials: old });
      try {
        await assert.rejects(() => localOld.head({ key, versionId, signal: AbortSignal.timeout(12000) }), error => error.code === 'ACCESS_DENIED');
      } finally { localOld.close(); }
      await progress('LOCAL_OLD_EXPIRY_DENIED');
    }
    const oldResult = await oldRaw.probe(), newResult = await freshRaw.probe();
    const sample = { offsetSeconds, old: oldResult, fresh: newResult };
    evidence.samples.push(sample); await persist();
    process.stdout.write('S43_SAMPLE=' + JSON.stringify(sample) + '\n');
    assert.equal(newResult.status, 200);
  }
  assert.ok(evidence.samples.some(sample => sample.old.status === 403 || sample.old.status === 401));
  evidence.cloudStrictAtExpiry = [401, 403].includes(evidence.samples[0].old.status) ? 'PASS' : 'FAIL';
  evidence.cloudRejectionObserved = 'PASS';
  evidence.status = evidence.cloudStrictAtExpiry === 'PASS' ? 'PASS' : 'FAIL_STRICT_CLOUD_EXPIRY';
} catch (error) {
  const raw = error?.code ?? error?.message ?? '';
  evidence.failure = /^[A-Z0-9_]{1,80}$/.test(raw) ? raw : 'PROBE_FAILED';
  evidence.status = 'FAIL';
} finally {
  if (!mutationAttempted) evidence.cleanup = 'NO_CLOUD_MUTATION';
  else try {
    // COS authorizes inventory against the precise parent prefix in the role.
    // Only the unique probe subtree receives object mutation permissions.
    const policy = cosObjectSessionPolicy({ bucket: plan.bucket, region: plan.region, prefix: plan.prefix, versionInventory: true });
    for (const statement of policy.statement) {
      if (!statement.action.includes('name/cos:GetBucket') && !statement.action.includes('name/cos:GetBucketObjectVersions'))
        statement.resource = statement.resource.map(value => value.replace(`${plan.prefix}*`, `${prefix}*`));
    }
    const cleanup = await issue({ scope: { kind: 'cleanup' }, policy, durationSeconds: 900, sessionName: `duli-cleanup-${randomUUID()}` });
    cleanupStore = new S3ObjectStore({ ...storeOptions, keyPrefix: plan.prefix, credentials: cleanup });
    let keyMarker, versionMarker, registered = [];
    do {
      const page = await cleanupStore.inventory(keyMarker, versionMarker);
      registered.push(...page.objects.filter(item => item.key === key));
      if (!page.more) break;
      keyMarker = page.keyMarker; versionMarker = page.versionMarker;
    } while (true);
    for (const item of registered) await cleanupStore.deleteVersion({ key: item.key, versionId: item.version, signal: AbortSignal.timeout(15000) });
    let remaining = []; keyMarker = versionMarker = undefined;
    do {
      const page = await cleanupStore.inventory(keyMarker, versionMarker);
      remaining.push(...page.objects.filter(item => item.key === key));
      if (!page.more) break;
      keyMarker = page.keyMarker; versionMarker = page.versionMarker;
    } while (true);
    if (remaining.length) throw Error('CLEANUP_PENDING');
    evidence.cleanup = 'PASS';
  } catch (error) {
    evidence.cleanup = 'FAIL';
    const raw = error?.code ?? error?.message ?? '';
    evidence.cleanupError = /^[A-Z0-9_]{1,80}$/.test(raw) ? raw : 'CLEANUP_FAILED';
    evidence.status = 'FAIL';
  }
  oldRaw?.client.destroy(); freshRaw?.client.destroy(); store?.close(); cleanupStore?.close();
  await persist();
  process.stdout.write('S43_DONE=' + JSON.stringify({ status: evidence.status, failure: evidence.failure,
    cleanup: evidence.cleanup, cleanupError: evidence.cleanupError, samples: evidence.samples }) + '\n');
  if (evidence.status !== 'PASS') process.exitCode = 1;
}
