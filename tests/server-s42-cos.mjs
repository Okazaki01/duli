import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { createCloudAssetEnvironment } from './fixtures/asset-publication-cloud.mjs';

const task = resolve(process.env.DULI_PUBLICATION_TEST_TASK ?? 'work/tasks/duli-server-s42-20261110'), runId = randomUUID(), root = join(task, 'tmp/cos-' + runId);
const require = createRequire(import.meta.url), build = join(task, 'tmp/api-build');
const { createApplication } = require(join(build, 'services/api/src/main.js'));
const { AssetPublicationCoordinator } = require(join(build, 'services/api/src/hub/publication.js'));
let database, runtime, security, target, tunnel, cleanup;
const results = [], operations = [], deliveries = [];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function run(command, args, input) {
  return new Promise((yes, no) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', () => {});
    child.once('error', no); child.once('exit', code => yes({ code, stdout })); child.stdin.end(input);
  });
}
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const ssh = (command, input) => run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'duli', command], input);
async function check(name, action) {
  try { await action(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, status: 'FAIL', code: error.code ?? error.message }); throw error; }
}
try {
  await mkdir(root, { recursive: true }); database = await startDatabase({ directory: join(root, 'pg') });
  const port = await freePort(), origin = 'http://127.0.0.1:' + port, generation = randomUUID();
  const generationFile = join(root, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '', DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile });
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  const response = await fetch(origin + '/api/v1/auth/register', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID(), displayName: '合成COS发布用户' }) });
  assert.equal(response.status, 201); const registered = await response.json(), owner = registered.user.id;
  const sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1', [owner])).rows[0].id;
  const user = { ...registered.user, sessionId, csrfToken: registered.csrfToken, permissionRevision: 1 };
  security = await createCloudAssetEnvironment(owner);
  const { realm, cloud, scope, assetClients: clients } = security;
  const stage = cloud.stage;
  for (const [source, targetName] of [['tests/fixtures/asset-publication-cos-helper.mjs', 'cos-helper.mjs'],
    ['work/tasks/duli-server-s42-20261110/tmp/cloud-cos-stage.py', 'cloud-cos-stage.py'],
    ['work/tasks/duli-server-s42-20261110/tmp/cloud-cos-run.py', 'cloud-cos-run.py'],
    ['work/tasks/duli-server-s42-20261110/tmp/cloud-cos-clean.py', 'cloud-cos-clean.py']]) {
    assert.equal((await run('scp', ['-q', source, 'duli:' + stage + '/' + targetName])).code, 0);
  }
  const staged = await ssh('sudo -n python3 ' + quote(stage + '/cloud-cos-stage.py') + ' ' + [cloud.name, realm, stage, cloud.root].map(quote).join(' '));
  const stageLine = staged.stdout.split(/\r?\n/).find(line => line.startsWith('S42_STAGE='));
  assert.ok(stageLine); assert.equal(JSON.parse(stageLine.slice(10)).status, 'PASS');
  async function cos(input) {
    const response = await ssh('sudo -n python3 ' + quote(stage + '/cloud-cos-run.py') + ' ' + [cloud.name, realm].map(quote).join(' '), JSON.stringify(input));
    const line = response.stdout.split(/\r?\n/).find(value => value.startsWith('S42_COS_RESULT='));
    if (!line) throw Error('COS_RESULT_MISSING');
    const result = JSON.parse(line.slice(15));
    operations.push({ operation: input.operation, status: result.status, code: result.code, at: new Date().toISOString() });
    if (result.status !== 'PASS') { const error = Error(result.code); error.code = result.code; throw error; }
    return result;
  }
  const payload = Buffer.from('S42 actual COS and online release synthetic bytes.'.repeat(4500));
  const storage = { bucket: 'duli-cos-remediation-ver-r1-1250000000', region: 'ap-chengdu',
    keyPrefix: 'duli-tests/s41-20261110/e23a8a77-5c71-4e00-bc0c-2eb0d2d5144a/s42/' + realm + '/' };
  const remoteStore = { bucket: storage.bucket,
    async head(input) { return (await cos({ operation: 'head', key: input.key, versionId: input.versionId })).metadata; },
    async get(input) { const data = await cos({ operation: 'get', key: input.key, versionId: input.versionId }); return { ...data.metadata, body: Readable.from([Buffer.from(data.bytes, 'base64')]) }; } };
  const publication = new AssetPublicationCoordinator(runtime.db, { realm, owner, generation, region: storage.region, store: remoteStore, coordinator: clients.coordinator, business: clients.business });
  async function fresh() {
    const decisionId = randomUUID(), semanticSlot = randomUUID();
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: hash(Buffer.from(semanticSlot)), contentHash: hash(payload), size: payload.length, purpose: 'new-private-asset', publishNotAfterMs: Date.now() + 3600000, storage });
    const intent = await publication.register(user, decisionId);
    return { intent, key: storage.keyPrefix + intent.intentId + '/payload.bin' };
  }
  let activeCase, received = [];
  target = createServer(async (request, response) => {
    try {
      const current = activeCase;
      if (!current || request.headers['x-s42-token'] !== current.token) { response.writeHead(403); response.end(); return; }
      const chunks = []; let bytes = 0;
      for await (const part of request) { bytes += part.length; if (bytes > 65536) throw Error('BLOCK_TOO_LARGE'); chunks.push(part); }
      const body = Buffer.concat(chunks), path = request.url;
      let result;
      if (path === '/admit') {
        if (current.admitted) throw Error('ADMISSION_ALREADY_USED');
        const identity = JSON.parse(body.toString('utf8'));
        if (identity.realm !== realm || identity.owner !== owner || identity.gatewayId !== 'target') throw Error('ADMISSION_SCOPE');
        current.admitted = true;
        await clients.decision.call('asset.gateway.admit', { ...identity, serviceEpoch: (await publication.lookup(user, current.intentId)).serviceEpoch, gatewayNotAfterMs: Date.now() + 600000 });
        result = { admitted: true };
      } else if (path === '/publication/' + current.intentId) result = await publication.visible(user, current.intentId);
      else {
        const match = /^\/chunk\/([a-f0-9-]{36})\/([0-9]+)\/([0-9]+)$/.exec(path);
        if (!match || Number(match[2]) !== received.length || Number(match[3]) !== received.reduce((sum, item) => sum + item.length, 0)) throw Error('BLOCK_SEQUENCE');
        received.push(body);
        if (current.mode === 'fenceAfterFirst' && received.length === 1) await clients.decision.call('asset.gateway.admit', {
          ...scope, gatewayId: 'target', incarnation: randomUUID(), serviceEpoch: (await publication.lookup(user, current.intentId)).serviceEpoch, gatewayNotAfterMs: Date.now() + 600000 });
        result = { received: true };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
    } catch { response.writeHead(409); response.end('{}'); }
  });
  await new Promise(done => target.listen(0, '127.0.0.1', done));
  tunnel = spawn('ssh', ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-R', '127.0.0.1:19083:127.0.0.1:' + target.address().port, 'duli'], { windowsHide: true, stdio: 'ignore' });
  await new Promise(done => setTimeout(done, 700));
  async function deliver(intentId, mode = 'normal') {
    received = []; activeCase = { intentId, mode, token: randomBytes(32).toString('hex'), admitted: false };
    const result = await cos({ operation: 'gateway', realm, owner, intentId, mode, token: activeCase.token, serverPublicKey: security.keys.witness.publicKey });
    assert.equal(result.spoolRemaining, 0);
    assert.ok(result.quarantineModes.every(value => value === 0o600));
    const actual = Buffer.concat(received);
    deliveries.push({ mode, outcome: result.gatewayOutcome, failure: result.failure, deliveredBytes: actual.length, deliveredSha256: hash(actual),
      spoolRemaining: result.spoolRemaining, quarantineModes: result.quarantineModes, tamperInjected: result.tamperInjected, openedReadId: result.openedReadId, gatewaySourceSha256: result.gatewaySourceSha256 });
    activeCase = undefined;
    return { ...result, deliveredBytes: actual.length, digest: hash(actual), actual };
  }
  const main = await fresh(); let reference;
  await check('real COS payload is bound, staged and published once through the PG and cross-host decision protocol', async () => {
    reference = (await cos({ operation: 'put', key: main.key, bytes: payload.toString('base64') })).reference;
    await publication.bind(user, main.intent.intentId, reference);
    assert.equal((await publication.prepare(user, main.intent.intentId)).status, 'PREPARED');
    assert.equal((await publication.commit(user, main.intent.intentId)).status, 'COMMITTED');
    assert.equal((await publication.activate(user, main.intent.intentId)).status, 'VISIBLE');
    const delivered = await deliver(main.intent.intentId);
    assert.equal(delivered.gatewayOutcome, 'DELIVERED'); assert.equal(delivered.actual.equals(payload), true);
  });
  await check('a later COS version cannot replace the immutable committed version at the actual receiving endpoint', async () => {
    const other = Buffer.from(payload); other[0] ^= 1;
    const latest = (await cos({ operation: 'put', key: main.key, bytes: other.toString('base64') })).reference;
    assert.notEqual(latest.versionId, reference.versionId);
    const delivered = await deliver(main.intent.intentId); assert.equal(delivered.actual.equals(payload), true);
    assert.equal((await publication.lookup(user, main.intent.intentId)).reference.versionId, reference.versionId);
  });
  await check('losing a real consume acknowledgement releases no block and does not replay an accepted receipt', async () => {
    const delivered = await deliver(main.intent.intentId, 'lostConsume');
    assert.equal(delivered.failure, 'ASSET_RELEASE_UNKNOWN'); assert.equal(delivered.deliveredBytes, 0);
  });
  await check('same-length Linux staging tampering after real COS verification consumes and releases zero bytes', async () => {
    const delivered = await deliver(main.intent.intentId, 'tamperBeforeFirst');
    assert.equal(delivered.failure, 'ASSET_STAGING_MISMATCH'); assert.equal(delivered.tamperInjected, true); assert.equal(delivered.deliveredBytes, 0);
    const state = await clients.decision.call('inspect', {});
    assert.equal(state.assets.reads[delivered.openedReadId].nextOffset, 0);
  });
  await check('a fresh gateway incarnation fences the previous process before its next network block', async () => {
    const delivered = await deliver(main.intent.intentId, 'fenceAfterFirst');
    assert.equal(delivered.failure, 'ASSET_GATEWAY_FENCED'); assert.equal(delivered.deliveredBytes, 65536);
  });
  await check('a cancelled root rejects a COS multipart completion that arrives after cancellation', async () => {
    const late = await fresh();
    const uploaded = await cos({ operation: 'multipartStart', key: late.key, bytes: payload.toString('base64') });
    await publication.cancel(user, late.intent.intentId);
    const completed = await cos({ operation: 'multipartComplete', key: late.key, uploadId: uploaded.uploadId });
    await assert.rejects(() => publication.bind(user, late.intent.intentId, completed.reference), error => error.code === 'ASSET_CANCELLED');
    const state = await publication.lookup(user, late.intent.intentId); assert.equal(state.state, 'CANCELLED'); assert.equal(state.reference, null);
  });
  await check('deleting the committed COS version makes delivery unavailable while a newer version remains ineligible', async () => {
    await cos({ operation: 'delete', key: main.key, versionId: reference.versionId });
    const delivered = await deliver(main.intent.intentId);
    assert.equal(delivered.failure, 'ASSET_OBJECT_UNAVAILABLE'); assert.equal(delivered.deliveredBytes, 0);
    const current = await publication.lookup(user, main.intent.intentId); assert.equal(current.state, 'COMMITTED'); assert.equal(current.reference.versionId, reference.versionId);
  });
  cleanup = await cos({ operation: 'cleanup' }); assert.equal(cleanup.cleanup.status, 'PASS');
  const exported = await ssh('sudo -n python3 ' + quote(stage + '/cloud-cos-clean.py') + ' ' + [cloud.name, realm, cloud.root, stage].map(quote).join(' '));
  const cleanLine = exported.stdout.split(/\r?\n/).find(value => value.startsWith('S42_CLEAN='));
  assert.ok(cleanLine); assert.equal(JSON.parse(cleanLine.slice(10)).status, 'PASS');
  assert.equal((await run('scp', ['-q', 'duli:' + stage + '/cos-ledger.json', join(task, 'evidence/real-cos-ledger.json')])).code, 0);
} finally {
  // A failed case is still followed by exact cleanup before the private runtime is stopped.
  if (security && !cleanup) {
    try {
      const exported = await ssh('sudo -n python3 ' + quote(security.cloud.stage + '/cloud-cos-run.py') + ' ' + [security.cloud.name, security.realm].map(quote).join(' '), JSON.stringify({ operation: 'cleanup' }));
      const line = exported.stdout.split(/\r?\n/).find(value => value.startsWith('S42_COS_RESULT='));
      if (line) cleanup = JSON.parse(line.slice(15));
    } catch { cleanup = { status: 'FAIL', code: 'CLEANUP_PENDING' }; }
  }
  tunnel?.kill(); if (target) { target.closeAllConnections(); await new Promise(done => target.close(done)); }
  await security?.close(); await runtime?.close(); await database?.stop();
  await writeFile(join(task, 'evidence/publication-real-cos.json'), JSON.stringify({ status: results.length === 7 && results.every(item => item.status === 'PASS') && cleanup?.status === 'PASS' ? 'PASS' : 'FAIL',
    runId, realm: security?.realm, cloud: security?.cloud, scope: 'real COS plus PG, Windows anchor, Ubuntu witness and gateway, authenticated loopback HTTP receiver', results, cleanup, operations, deliveries }, null, 2));
}
