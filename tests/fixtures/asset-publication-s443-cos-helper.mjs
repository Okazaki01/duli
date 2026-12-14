import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';

// Test-only service inside the isolated CVM Witness container. It holds all
// temporary identities and accepts Root-bound, single-use synthetic operations.
const require = createRequire('/app/services/api/src/hub/s3-store.js');
const { createScopedCosCredentials, createTencentAssumeRoleIssuer, storageCredentialsFromEnv,
  S3ObjectStore, cosObjectSessionPolicy } = require('/app/publication-runtime/services/asset-publication/s443-sts-runtime.cjs');
const { digest } = await import('/app/publication-runtime/packages/recovery-witness/protocol.mjs');
const { verifyAssetRequestAcceptance } = await import('/app/publication-runtime/packages/recovery-witness/asset-acceptance.mjs');
const input = JSON.parse(await new Promise(yes => {
  let data = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', value => { data += value; });
  process.stdin.on('end', () => yes(data));
}));
const { realm, owner, runId, plan, token, rootTrust, access, accessNotAfterMs, publishNotAfterMs } = input;
const expectedPlanPrefix = 'duli-tests/s43-20261110/dbe9baf9-36ee-42e1-b6d2-47884a23f667/';
if (plan.bucket !== 'duli-cos-remediation-ver-r1-1250000000' || plan.region !== 'ap-chengdu' ||
    plan.prefix !== expectedPlanPrefix || plan.roleArn !== 'qcs::cam::uin/100000000000:roleName/DULI-COS-S43-TEST' ||
    !/^[a-f0-9]{64}$/.test(token) || !rootTrust?.rootId || !rootTrust?.publicKey ||
    !Number.isSafeInteger(accessNotAfterMs) || !Number.isSafeInteger(publishNotAfterMs)) throw Error('S443_CONFIG_INVALID');
const prefix = `${plan.prefix}s443-${runId}/`;
const safeCode = error => typeof (error?.code ?? error?.message) === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code ?? error.message)
  ? (error.code ?? error.message) : 'S443_OPERATION_FAILED';
const source = storageCredentialsFromEnv({ DULI_S3_STS_FILE: '/run/duli-sts/sts.json' });
const issue = createTencentAssumeRoleIssuer({ roleArn: plan.roleArn, region: plan.region, source });
const options = { bucket: plan.bucket, region: plan.region, endpoint: `https://${plan.bucket}.cos.${plan.region}.myqcloud.com`,
  keyPrefix: prefix, encryption: 'AES256' };
const evidence = { runId, realm, owner, prefix, status: 'RUNNING', steps: [], calls: {}, cleanup: 'PENDING' };
const path = '/evidence/s443-cos-runtime.json';
const persist = () => writeFile(path, JSON.stringify(evidence, null, 2), { mode: 0o600 });
const call = async (action, body) => {
  const response = await fetch('http://127.0.0.1:19083/witness', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-S443-Token': token },
    body: JSON.stringify({ action, body }), signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Error('S443_WITNESS_UNAVAILABLE');
  return response.json();
};
const broker = createScopedCosCredentials({ issue, access, durationSeconds: 900, witness: { call } });
let cleanupStore, reconcileStore;
const sessions = new Map();
const usedTickets = new Set();
const makePolicy = () => {
  const policy = cosObjectSessionPolicy({ bucket: plan.bucket, region: plan.region, prefix: plan.prefix, versionInventory: true });
  for (const statement of policy.statement) {
    if (!statement.action.includes('name/cos:GetBucket') && !statement.action.includes('name/cos:GetBucketObjectVersions'))
      statement.resource = statement.resource.map(value => value.replace(`${plan.prefix}*`, `${prefix}*`));
  }
  return policy;
};
const scopedIssuer = (policy, suffix) => issue({ scope: { kind: suffix }, policy, durationSeconds: 900, sessionName: `duli-s443-${suffix}-${randomUUID()}` });
const boundedInventory = async (store, expectedKey) => {
  const selected = []; let keyMarker, versionMarker;
  for (let pageNo = 0; pageNo < 100; pageNo++) {
    const page = await store.inventory(keyMarker, versionMarker);
    selected.push(...page.objects.filter(item => item.key === expectedKey));
    if (!page.more) return selected;
    if (!page.keyMarker || (page.keyMarker === keyMarker && page.versionMarker === versionMarker)) throw Error('S443_INVENTORY_STALLED');
    keyMarker = page.keyMarker; versionMarker = page.versionMarker;
  }
  throw Error('S443_INVENTORY_LIMIT');
};
const checkIntent = async intentId => {
  const record = await call('asset.lookup', { realm, owner, intentId, access });
  if (record.realm !== realm || record.owner !== owner || record.intentId !== intentId || record.storage.bucket !== plan.bucket ||
      record.storage.region !== plan.region || record.storage.keyPrefix !== prefix || record.release !== false) throw Error('S443_INTENT_INVALID');
  return record;
};
const validateTicket = async (operation, intentId, args, body, ticket) => {
  const session = sessions.get(intentId), expectedKey = session?.expectedKey;
  if (!intentId || !ticket || ticket.action !== 'asset.upload.dispatch' || ticket.body?.realm !== realm || ticket.body?.owner !== owner ||
      ticket.body?.intentId !== intentId || digest(ticket.body.access) !== digest(access) || typeof ticket.commandId !== 'string') throw Error('S443_TICKET_INVALID');
  const step = operation === 'createMultipart' ? 'allocate' : operation === 'uploadPart' ? 'part' : operation === 'complete' ? 'complete' : '';
  if (!step || ticket.body.step !== step) throw Error('S443_TICKET_INVALID');
  const commandKey = digest([realm, 'coordinatorRecovered', ticket.action, ticket.commandId]);
  verifyAssetRequestAcceptance(ticket.acceptance, { realm, commandKey, requestHash: digest({ action: ticket.action, body: ticket.body }),
    notAfterMs: Math.min(accessNotAfterMs, publishNotAfterMs) }, rootTrust);
  if (Date.now() >= Math.min(accessNotAfterMs, publishNotAfterMs) || usedTickets.has(commandKey)) throw Error('S443_TICKET_EXPIRED_OR_USED');
  const lookup = await call('asset.upload.lookup', { realm, owner, intentId, access });
  const name = step === 'part' ? `part:${ticket.body.partNumber}` : step;
  const slot = lookup?.upload?.slots?.[name], spec = slot?.spec;
  if (!slot || slot.observed !== null || digest(spec) !== slot.requestHash || digest(spec) !== ticket.specHash || spec.key !== expectedKey || args.key !== expectedKey)
    throw Error('S443_TICKET_SPEC_INVALID');
  if (step === 'allocate' && args.sha256 !== (await checkIntent(intentId)).contentHash) throw Error('S443_TICKET_SPEC_INVALID');
  if (step === 'part' && (args.uploadId !== spec.uploadId || args.partNumber !== spec.partNumber || body.length !== spec.size ||
      createHash('sha256').update(body).digest('hex') !== spec.sha256 || ticket.body.sha256 !== spec.sha256 || ticket.body.size !== spec.size))
    throw Error('S443_TICKET_SPEC_INVALID');
  if (step === 'complete' && (args.uploadId !== spec.uploadId || digest(args.parts) !== digest(spec.parts) || args.ifAbsent !== false))
    throw Error('S443_TICKET_SPEC_INVALID');
  // One process consumes each signed dispatch before handing it to the SDK.
  usedTickets.add(commandKey);
  evidence.steps.push({ step, partNumber: ticket.body.partNumber ?? null, commandKey, specHash: slot.requestHash, acceptedAtMs: ticket.acceptance.value.acceptedAtMs });
  evidence.calls[step] = (evidence.calls[step] ?? 0) + 1; await persist();
};
const exactPolicy = (key, actions) => {
  const base = cosObjectSessionPolicy({ bucket: plan.bucket, region: plan.region, prefix: plan.prefix });
  return { version: base.version, statement: [{ effect: 'allow', action: actions,
    resource: [base.statement[1].resource[0] + key.slice(plan.prefix.length)] }] };
};
const validatePurge = async (intentId, args, ticket) => {
  const session = sessions.get(intentId);
  if (!session || !ticket || ticket.action !== 'asset.purge.dispatch' || ticket.body?.realm !== realm || ticket.body?.owner !== owner ||
      ticket.body?.intentId !== intentId || digest(ticket.body.access) !== digest(access) || typeof ticket.commandId !== 'string') throw Error('S443_PURGE_TICKET_INVALID');
  const lookup = await call('asset.purge.lookup', { realm, owner, intentId, access });
  const purge = lookup?.purge, spec = purge?.dispatch?.spec;
  if (!spec || purge.observed || digest(spec) !== purge.dispatch.requestHash || digest(spec) !== ticket.specHash ||
      spec.key !== session.expectedKey || args.key !== spec.key || args.versionId !== spec.versionId ||
      ticket.body.approvalId !== purge.approval.approvalId || ticket.body.approvalRevision !== purge.approvalRevision)
    throw Error('S443_PURGE_SPEC_INVALID');
  const commandKey = digest([realm, 'coordinatorRecovered', ticket.action, ticket.commandId]);
  const deadline = Math.min(accessNotAfterMs, purge.approval.notAfterMs);
  verifyAssetRequestAcceptance(ticket.acceptance, { realm, commandKey, requestHash: digest({ action: ticket.action, body: ticket.body }),
    notAfterMs: deadline }, rootTrust);
  if (Date.now() >= deadline || usedTickets.has(commandKey)) throw Error('S443_PURGE_TICKET_EXPIRED_OR_USED');
  usedTickets.add(commandKey);
  evidence.steps.push({ step: 'purge', intentId, commandKey, specHash: purge.dispatch.requestHash, acceptedAtMs: ticket.acceptance.value.acceptedAtMs });
  evidence.calls.purge = (evidence.calls.purge ?? 0) + 1; await persist();
};
let server;
server = createServer(async (request, response) => {
  let store;
  try {
    if (request.method !== 'POST' || request.url !== '/rpc' || request.headers['x-s443-token'] !== token) throw Error('S443_RPC_DENIED');
    const metadata = JSON.parse(Buffer.from(String(request.headers['x-s443-meta'] ?? ''), 'base64url').toString('utf8'));
    const { operation, args = {}, ticket } = metadata;
    const intentId = args.intentId;
    const { intentId: ignoredIntent, maintenance, ...sdkArgs } = args;
    const chunks = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > 8 * 1024 * 1024) throw Error('S443_BODY_TOO_LARGE'); chunks.push(chunk); }
    const bytes = Buffer.concat(chunks);
    let result;
    if (operation === 'preflight') {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(args.intentId ?? '')) throw Error('S443_SCOPE_INVALID');
      const record = await checkIntent(intentId), expectedKey = `${prefix}${intentId}/payload.bin`;
      if (record.state !== 'REGISTERED' || Date.now() >= Math.min(accessNotAfterMs, publishNotAfterMs)) throw Error('S443_SCOPE_EXPIRED');
      if (!cleanupStore) {
        const cleanupPolicy = makePolicy(), readPolicy = structuredClone(cleanupPolicy);
        readPolicy.statement[0].action = readPolicy.statement[0].action.filter(action => ['name/cos:GetObject', 'name/cos:HeadObject', 'name/cos:ListParts'].includes(action));
        const cleanupCredentials = await scopedIssuer(cleanupPolicy, 'cleanup');
        const reconcileCredentials = await scopedIssuer(readPolicy, 'reconcile');
        cleanupStore = new S3ObjectStore({ ...options, keyPrefix: plan.prefix, credentials: cleanupCredentials });
        reconcileStore = new S3ObjectStore({ ...options, keyPrefix: plan.prefix, credentials: reconcileCredentials });
      }
      if (!sessions.has(intentId)) {
        const uploadProvider = broker.forPublication({ realm, owner, intentId });
        const publicationStore = new S3ObjectStore({ ...options, credentials: uploadProvider });
        sessions.set(intentId, { expectedKey, uploadProvider, publicationStore });
        (evidence.registeredKeys ??= []).push(expectedKey); await persist();
      }
      await sessions.get(intentId).uploadProvider(); result = { preflight: true };
    } else if (operation === 'gateway') {
      const session = sessions.get(intentId);
      if (!session || !/^[0-9a-f-]{36}$/.test(args.incarnation ?? '')) throw Error('S443_GATEWAY_INVALID');
      session.readProvider = broker.forRead({ realm, owner, intentId, incarnation: args.incarnation });
      result = { gateway: true };
    } else if (operation === 'purgePreflight') {
      const session = sessions.get(intentId), record = await checkIntent(intentId);
      if (!session || !record.reference || record.reference.key !== session.expectedKey || !record.purge?.approval) throw Error('S443_PURGE_SCOPE_INVALID');
      if (!session.purgeWriter) {
        const write = await scopedIssuer(exactPolicy(session.expectedKey, ['name/cos:DeleteObject']), 'purge');
        const read = await scopedIssuer(exactPolicy(session.expectedKey, ['name/cos:GetObject', 'name/cos:HeadObject']), 'purge-read');
        session.purgeWriter = new S3ObjectStore({ ...options, credentials: write });
        session.purgeReader = new S3ObjectStore({ ...options, credentials: read });
      }
      result = { preflight: true };
    } else if (operation === 'deleteVersion') {
      const session = sessions.get(intentId);
      await validatePurge(intentId, sdkArgs, ticket);
      result = await session.purgeWriter.deleteVersion({ ...sdkArgs, signal: AbortSignal.timeout(30000) });
      evidence.lastDelete = { intentId, key: sdkArgs.key, versionId: sdkArgs.versionId }; await persist();
    } else if (['createMultipart', 'uploadPart', 'complete'].includes(operation)) {
      const session = sessions.get(intentId);
      await validateTicket(operation, intentId, sdkArgs, bytes, ticket);
      if (operation === 'createMultipart') {
        result = await session.publicationStore.createMultipart({ ...sdkArgs, signal: AbortSignal.timeout(60000) });
        session.uploadId = result.uploadId;
      } else if (operation === 'uploadPart') {
        result = await session.publicationStore.uploadPart({ ...sdkArgs, body: bytes, signal: AbortSignal.timeout(120000) });
      } else {
        result = await session.publicationStore.complete({ ...sdkArgs, signal: AbortSignal.timeout(120000) });
        session.versionId = result.versionId;
      }
      await persist();
    } else if (operation === 'head' || operation === 'get') {
      const session = sessions.get(intentId);
      if (!session || args.key !== session.expectedKey) throw Error('S443_KEY_SCOPE_INVALID');
      const current = await checkIntent(intentId);
      if (maintenance) store = session.purgeReader;
      else {
        const credentials = current.state === 'COMMITTED' ? session.readProvider : session.uploadProvider;
        if (!credentials) throw Error('S443_READ_PROVIDER_MISSING');
        store = new S3ObjectStore({ ...options, credentials });
      }
      if (!store) throw Error('S443_READ_PROVIDER_MISSING');
      const selectedStore = store;
      if (maintenance) store = null;
      if (operation === 'head') result = await selectedStore.head({ ...sdkArgs, signal: AbortSignal.timeout(30000) });
      else {
        const found = await selectedStore.get({ ...sdkArgs, signal: AbortSignal.timeout(120000) });
        const { body, ...metadata } = found;
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-S443-Metadata': Buffer.from(JSON.stringify(metadata)).toString('base64url') });
        body.once('error', () => response.destroy()); if (!maintenance) body.once('close', () => selectedStore.close()); store = null; body.pipe(response); return;
      }
    } else if (operation === 'listAllParts') {
      if (args.key !== sessions.get(intentId)?.expectedKey) throw Error('S443_KEY_SCOPE_INVALID');
      await checkIntent(intentId); result = await reconcileStore.listAllParts({ ...sdkArgs, signal: AbortSignal.timeout(30000) });
      evidence.calls.listAllParts = (evidence.calls.listAllParts ?? 0) + 1; await persist();
    } else if (operation === 'findMultipart') {
      if (args.key !== sessions.get(intentId)?.expectedKey) throw Error('S443_KEY_SCOPE_INVALID');
      await checkIntent(intentId); result = await reconcileStore.findMultipart(args.key);
    } else if (operation === 'inventory') {
      await checkIntent(intentId); result = { objects: await boundedInventory(reconcileStore, sessions.get(intentId).expectedKey), more: false };
    } else if (operation === 'abort') {
      if (args.key !== sessions.get(intentId)?.expectedKey) throw Error('S443_KEY_SCOPE_INVALID');
      result = await cleanupStore.abort({ ...sdkArgs, signal: AbortSignal.timeout(30000) });
    } else if (operation === 'cleanup') {
      if (!cleanupStore && evidence.steps.length === 0) { evidence.cleanup = 'NO_CLOUD_MUTATION'; await persist(); result = { cleanup: 'NO_CLOUD_MUTATION' }; }
      else {
        for (const { expectedKey } of sessions.values()) {
          for (const uploadId of await cleanupStore.findMultipart(expectedKey)) await cleanupStore.abort({ key: expectedKey, uploadId });
          for (const item of await boundedInventory(cleanupStore, expectedKey)) await cleanupStore.deleteVersion({ key: expectedKey, versionId: item.version });
          if ((await cleanupStore.findMultipart(expectedKey)).length || (await boundedInventory(cleanupStore, expectedKey)).length) throw Error('S443_CLEANUP_PENDING');
        }
        evidence.cleanup = 'PASS'; await persist(); result = { cleanup: 'PASS' };
      }
    } else if (operation === 'evidence') result = evidence;
    else if (operation === 'stop') {
      result = { stopped: true }; setImmediate(() => server.close(() => { for (const session of sessions.values()) { session.publicationStore?.close(); session.purgeWriter?.close(); session.purgeReader?.close(); } cleanupStore?.close(); reconcileStore?.close(); }));
    } else throw Error('S443_OPERATION_INVALID');
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result ?? null));
  } catch (error) {
    const code = safeCode(error);
    const missingKind = ['VERSION', 'KEY', 'BUCKET', 'UNCLASSIFIED'].includes(error?.missingKind) ? error.missingKind : undefined;
    evidence.lastFailure = { code, status: error?.status ?? null, ...(missingKind ? { missingKind } : {}) }; await persist();
    response.writeHead(409, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ code, status: error?.status ?? null, ...(missingKind ? { missingKind } : {}) }));
  } finally { store?.close(); }
});
await persist();
await new Promise((yes, no) => { server.once('error', no); server.listen(19084, '127.0.0.1', yes); });
process.stdout.write('S443_READY\n');
