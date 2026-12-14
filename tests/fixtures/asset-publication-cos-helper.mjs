import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFile, open, rename, mkdir, readdir, stat } from 'node:fs/promises';
import { createPublicationGateway } from '/app/publication-runtime/services/asset-publication/gateway.mjs';
import { WitnessClient } from '/app/publication-runtime/packages/recovery-witness/protocol.mjs';

const require = createRequire('/app/services/api/src/hub/s3-store.js');
const { S3ObjectStore } = require('/app/services/api/src/hub/s3-store.js');
const { storageCredentialsFromEnv } = require('/app/services/api/src/hub/storage-credentials.js');
const input = JSON.parse(await new Promise(resolve => { let text = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', value => { text += value; }); process.stdin.on('end', () => resolve(text)); }));
const config = JSON.parse(await readFile('/run/config.json', 'utf8'));
const owner = config.identities.find(peer => peer.id === 'target').owner;
const bucket = 'duli-cos-remediation-ver-r1-1250000000', region = 'ap-chengdu';
const parent = 'duli-tests/s41-20261110/e23a8a77-5c71-4e00-bc0c-2eb0d2d5144a/';
const prefix = parent + 's42/' + config.realmId + '/';
const ledgerPath = '/evidence/cos-ledger.json';
let ledger;
try { ledger = JSON.parse(await readFile(ledgerPath, 'utf8')); }
catch { ledger = { prefix, keys: [] }; }
if (ledger.prefix !== prefix) throw Error('COS_LEDGER_SCOPE');
const save = async () => {
  const handle = await open(ledgerPath + '.tmp', 'w', 0o600);
  try { await handle.writeFile(JSON.stringify(ledger)); await handle.sync(); } finally { await handle.close(); }
  await rename(ledgerPath + '.tmp', ledgerPath);
  const directory = await open('/evidence', 'r');
  try { await directory.sync(); } finally { await directory.close(); }
};
const key = () => {
  if (typeof input.key !== 'string' || !input.key.startsWith(prefix) || !/^[a-zA-Z0-9./_-]+$/.test(input.key) || input.key.split('/').some(part => part === '..' || part === '.')) throw Error('COS_KEY_SCOPE');
  return input.key;
};
const find = value => ledger.keys.find(item => item.key === value);
async function register(value) { if (!find(value)) { ledger.keys.push({ key: value, versions: [], uploads: [] }); await save(); } return find(value); }
const credentials = storageCredentialsFromEnv({ DULI_S3_STS_FILE: '/run/duli-sts/sts.json' });
const store = new S3ObjectStore({ bucket, region, endpoint: 'https://' + bucket + '.cos.' + region + '.myqcloud.com',
  keyPrefix: parent, credentials, encryption: 'AES256' });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const reference = (value, versionId, bytes) => ({ bucket, region, key: value, versionId, sha256: sha(bytes), size: bytes.length, encryption: 'AES256', keyId: null });
let gateway, result;
try {
  if (input.operation === 'put') {
    const value = key(), entry = await register(value), bytes = Buffer.from(input.bytes, 'base64');
    if (!bytes.length || bytes.length > 1024 * 1024) throw Error('COS_SYNTHETIC_SIZE');
    const written = await store.put({ key: value, body: bytes, sha256: sha(bytes), ifAbsent: false, signal: AbortSignal.timeout(15000) });
    if (!written.versionId || written.versionId === 'null') throw Error('COS_EXACT_VERSION_REQUIRED');
    entry.versions.push(written.versionId); await save();
    result = { status: 'PASS', reference: reference(value, written.versionId, bytes) };
  } else if (input.operation === 'multipartStart') {
    const value = key(), entry = await register(value), bytes = Buffer.from(input.bytes, 'base64');
    if (!bytes.length || bytes.length > 1024 * 1024) throw Error('COS_SYNTHETIC_SIZE');
    const upload = await store.createMultipart({ key: value, sha256: sha(bytes), signal: AbortSignal.timeout(15000) });
    const record = { uploadId: upload.uploadId, open: true }; entry.uploads.push(record); await save();
    const part = await store.uploadPart({ key: value, uploadId: upload.uploadId, partNumber: 1, body: bytes, signal: AbortSignal.timeout(15000) });
    record.parts = [part]; record.reference = reference(value, '', bytes); await save();
    result = { status: 'PASS', uploadId: upload.uploadId };
  } else if (input.operation === 'multipartComplete') {
    const value = key(), entry = find(value), record = entry?.uploads.find(item => item.uploadId === input.uploadId);
    if (!record?.open || !record.parts) throw Error('COS_REGISTERED_UPLOAD_REQUIRED');
    const completed = await store.complete({ key: value, uploadId: record.uploadId, parts: record.parts, ifAbsent: false, signal: AbortSignal.timeout(15000) });
    if (!completed.versionId || completed.versionId === 'null') throw Error('COS_EXACT_VERSION_REQUIRED');
    entry.versions.push(completed.versionId); record.open = false; await save();
    result = { status: 'PASS', reference: { ...record.reference, versionId: completed.versionId } };
  } else if (input.operation === 'head' || input.operation === 'get' || input.operation === 'delete') {
    const value = key(), entry = find(value);
    if (!entry || !entry.versions.includes(input.versionId)) throw Error('COS_REGISTERED_VERSION_REQUIRED');
    if (input.operation === 'delete') {
      await store.deleteVersion({ key: value, versionId: input.versionId, signal: AbortSignal.timeout(15000) }); result = { status: 'PASS' };
    } else if (input.operation === 'head') {
      result = { status: 'PASS', metadata: await store.head({ key: value, versionId: input.versionId, signal: AbortSignal.timeout(15000) }) };
    } else {
      const object = await store.get({ key: value, versionId: input.versionId, signal: AbortSignal.timeout(15000) }), chunks = [];
      let size = 0;
      for await (const chunk of object.body) { size += chunk.length; if (size > 1024 * 1024) { object.body.destroy(); throw Error('COS_SYNTHETIC_SIZE'); } chunks.push(Buffer.from(chunk)); }
      const { body, ...metadata } = object; result = { status: 'PASS', metadata, bytes: Buffer.concat(chunks).toString('base64') };
    }
  } else if (input.operation === 'gateway') {
    if (input.owner !== owner || input.realm !== config.realmId || !/^[a-f0-9]{64}$/.test(input.token)) throw Error('COS_GATEWAY_SCOPE');
    const witness = new WitnessClient({ endpoint: 'https://127.0.0.1:19082/', audience: config.audience, principal: 'target',
      privateKeyPath: '/run/keys/target-signing-key.pem', serverPublicKey: input.serverPublicKey, caPath: '/run/keys/witness-ca.pem' });
    let lose = input.mode === 'lostConsume', tamperInjected = false, openedReadId;
    const wire = { async call(action, body, commandId) {
      const response = await witness.call(action, body, commandId);
      if (action === 'asset.read.open') {
        openedReadId = body.readId;
        if (input.mode === 'tamperBeforeFirst') {
          const files = await readdir('/evidence/spool');
          if (files.length !== 1) throw Error('COS_STAGING_TARGET_NOT_UNIQUE');
          const file = await open('/evidence/spool/' + files[0], 'r+');
          try {
            const byte = Buffer.alloc(1); await file.read(byte, 0, 1, 0); byte[0] ^= 255; await file.write(byte, 0, 1, 0); await file.sync();
            tamperInjected = true;
          } finally { await file.close(); }
        }
      }
      if (lose && action === 'asset.read.consume') { lose = false; const error = Error('synthetic lost acknowledgement'); error.code = 'WITNESS_UNAVAILABLE'; throw error; }
      return response;
    } };
    const endpoint = 'http://127.0.0.1:19083';
    const request = async (path, body, binary = false) => {
      const response = await fetch(endpoint + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-S42-Token': input.token, 'Content-Type': binary ? 'application/octet-stream' : 'application/json' },
        body: body === undefined ? undefined : binary ? body : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw Error('COS_GATEWAY_CALLBACK_DENIED'); return response.json();
    };
    await mkdir('/evidence/spool', { recursive: true, mode: 0o700 });
    gateway = createPublicationGateway({ realm: input.realm, owner, principalId: 'target', witness: wire, store, rootTrust: config.rootTrust, region, spoolDirectory: '/evidence/spool',
      publication: id => request('/publication/' + id) });
    await request('/admit', gateway.identity()); await gateway.open();
    let output, failure; const quarantineModes = [];
    try {
      output = await gateway.release(input.intentId, { write: async block => {
        for (const file of await readdir('/evidence/spool')) quarantineModes.push((await stat('/evidence/spool/' + file)).mode & 0o777);
        return request('/chunk/' + block.readId + '/' + block.sequence + '/' + block.offset, block.bytes, true);
      } });
    } catch (error) { failure = /^[A-Z0-9_]+$/.test(error.code ?? '') ? error.code : 'COS_GATEWAY_FAILED'; }
    const remaining = await readdir('/evidence/spool'), modes = [];
    for (const file of remaining) modes.push((await stat('/evidence/spool/' + file)).mode & 0o777);
    result = { status: 'PASS', gatewayOutcome: failure ? 'DENIED_OR_UNKNOWN' : 'DELIVERED', failure, output, spoolRemaining: remaining.length, modes, quarantineModes, tamperInjected, openedReadId,
      gatewaySourceSha256: sha(await readFile('/app/publication-runtime/services/asset-publication/gateway.mjs')) };
  } else if (input.operation === 'cleanup') {
    for (const entry of ledger.keys) {
      for (const uploadId of await store.findMultipart(entry.key)) {
        try { await store.abort({ key: entry.key, uploadId, signal: AbortSignal.timeout(15000) }); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
      }
    }
    let keyMarker, versionMarker; const versions = [];
    do {
      const page = await store.inventory(keyMarker, versionMarker);
      for (const object of page.objects) if (find(object.key)) versions.push(object);
      if (!page.more) break; keyMarker = page.keyMarker; versionMarker = page.versionMarker;
    } while (true);
    for (const item of versions) await store.deleteVersion({ key: item.key, versionId: item.version, signal: AbortSignal.timeout(15000) });
    const remaining = [];
    keyMarker = versionMarker = undefined;
    do {
      const page = await store.inventory(keyMarker, versionMarker);
      remaining.push(...page.objects.filter(item => find(item.key)));
      if (!page.more) break; keyMarker = page.keyMarker; versionMarker = page.versionMarker;
    } while (true);
    for (const entry of ledger.keys) if ((await store.findMultipart(entry.key)).length) throw Error('COS_MULTIPART_CLEANUP_PENDING');
    if (remaining.length) throw Error('COS_VERSION_CLEANUP_PENDING');
    ledger.cleanup = { status: 'PASS', remaining: [] }; await save(); result = { status: 'PASS', cleanup: ledger.cleanup, registeredKeys: ledger.keys.length };
  } else throw Error('COS_OPERATION_INVALID');
} catch (error) {
  result = { status: 'FAIL', code: /^[A-Z0-9_]+$/.test(error.code ?? error.message ?? '') ? (error.code ?? error.message) : 'COS_TEST_UNAVAILABLE' };
} finally {
  await gateway?.close(); store.close();
  process.stdout.write('S42_COS_RESULT=' + JSON.stringify(result) + '\n');
  if (result.status !== 'PASS') process.exitCode = 1;
}
