import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { join, resolve } from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const safeCode = error => {
  const code = error?.code ?? error?.message ?? '';
  return typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'TEST_FAILED';
};

async function remoteTest() {
  const require = createRequire('/app/services/api/src/hub/s3-store.js');
  const { createTencentAssumeRoleIssuer, createScopedCosCredentials, storageCredentialsFromEnv,
    S3ObjectStore, cosObjectSessionPolicy } = require('/app/publication-runtime/services/asset-publication/sts-runtime.cjs');
  const { createPublicationGateway } = await import('/app/publication-runtime/services/asset-publication/gateway.mjs');
  const { WitnessClient } = await import('/app/publication-runtime/packages/recovery-witness/protocol.mjs');
  const { referenceDigest } = await import('/app/publication-runtime/packages/recovery-witness/asset-publication.mjs');
  const input = JSON.parse(await new Promise(resolveInput => {
    let value = ''; process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { value += chunk; }); process.stdin.on('end', () => resolveInput(value));
  }));
  const config = JSON.parse(await readFile('/run/config.json', 'utf8'));
  const { realm, owner, intentId, token, plan, keyPrefix, key, outsideKey, payloadBase64 } = input;
  if (config.realmId !== realm || config.identities.find(peer => peer.id === 'target')?.owner !== owner ||
      !/^[a-f0-9]{64}$/.test(token) || plan.bucket !== 'duli-cos-remediation-ver-r1-1250000000' ||
      plan.region !== 'ap-chengdu' || plan.roleArn !== 'qcs::cam::uin/100000000000:roleName/DULI-COS-S43-TEST' ||
      plan.prefix !== 'duli-tests/s43-20261110/dbe9baf9-36ee-42e1-b6d2-47884a23f667/' ||
      keyPrefix !== `${plan.prefix}integration-${realm}/allowed/` || !key.startsWith(keyPrefix) ||
      outsideKey !== `${plan.prefix}integration-${realm}/outside.bin`) throw Error('S43_INPUT_INVALID');
  const base = { bucket: plan.bucket, region: plan.region, endpoint: `https://${plan.bucket}.cos.${plan.region}.myqcloud.com`,
    keyPrefix, encryption: 'AES256' };
  const objectScope = `${plan.prefix}integration-${realm}/`;
  const payload = Buffer.from(payloadBase64, 'base64');
  if (!payload.length || payload.length > 100000) throw Error('S43_PAYLOAD_INVALID');
  const evidence = { status: 'RUNNING', tests: [], cleanup: 'PENDING', registeredKeys: [key, outsideKey] };
  const ledgerPath = '/evidence/s43-integration.json';
  const persist = () => writeFile(ledgerPath, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  const call = async (path, body) => {
    const response = await fetch('http://127.0.0.1:19083' + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-S43-Token': token }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw Error('S43_CALLBACK_FAILED');
    return response.json();
  };
  const pass = async (name, metadata = {}) => {
    evidence.tests.push({ name, status: 'PASS', ...metadata }); await persist();
    await call('/progress', { name });
  };
  const assertDenied = async (name, action) => {
    try {
      await action();
      evidence.denialFailure = { name, unexpectedSuccess: true };
      throw Error('S43_UNEXPECTED_ALLOW');
    } catch (error) {
      if (error.code !== 'ACCESS_DENIED' || error.status !== 403) {
        evidence.denialFailure = { name, code: safeCode(error), status: error.status ?? null };
        throw error;
      }
    }
    await pass(name);
  };
  const source = storageCredentialsFromEnv({ DULI_S3_STS_FILE: '/run/duli-sts/sts.json' });
  const issue = createTencentAssumeRoleIssuer({ roleArn: plan.roleArn, region: plan.region, source });
  const broker = createScopedCosCredentials({ issue, durationSeconds: 900,
    witness: { call: (action, body) => call('/witness', { action, body }) } });
  const lookup = { realm, owner, intentId };
  const publicationProvider = broker.forPublication(lookup);
  let currentProvider = publicationProvider, gateway, reference, cleanupStore, server, publicationStore;
  try {
    await persist();
    // Verify that cleanup can be signed before any test object is created.
    const cleanupPolicy = cosObjectSessionPolicy({ bucket: plan.bucket, region: plan.region, prefix: plan.prefix, versionInventory: true });
    for (const statement of cleanupPolicy.statement) {
      if (!statement.action.includes('name/cos:GetBucket') && !statement.action.includes('name/cos:GetBucketObjectVersions'))
        statement.resource = statement.resource.map(value => value.replace(`${plan.prefix}*`, `${objectScope}*`));
    }
    const cleanupIdentity = await issue({ scope: { kind: 'cleanup' }, policy: cleanupPolicy,
      durationSeconds: 900, sessionName: `duli-cleanup-${randomUUID()}` });
    cleanupStore = new S3ObjectStore({ ...base, keyPrefix: plan.prefix, credentials: cleanupIdentity });
    publicationStore = new S3ObjectStore({ ...base, credentials: publicationProvider });
    const publicationIdentity = await publicationProvider();
    const sourceStatus = broker.status().scopes.find(item => item.kind === 'publication');
    await pass('real_scoped_publication_identity', { expiresAt: publicationIdentity.expiration.toISOString(),
      businessNotAfterMs: sourceStatus.businessNotAfterMs });
    server = createServer(async (request, response) => {
      let store;
      try {
        if (request.headers['x-s43-token'] !== token || request.method !== 'POST' || request.url !== '/object') throw Error('DENIED');
        let body = ''; for await (const chunk of request) { body += chunk; if (body.length > 4096) throw Error('DENIED'); }
        const value = JSON.parse(body);
        if (!reference || value.key !== reference.key || value.versionId !== reference.versionId || !['head', 'get'].includes(value.operation)) throw Error('DENIED');
        store = new S3ObjectStore({ ...base, credentials: currentProvider });
        let result;
        if (value.operation === 'head') result = { metadata: await store.head({ key: value.key, versionId: value.versionId }) };
        else {
          const found = await store.get({ key: value.key, versionId: value.versionId });
          const chunks = []; let size = 0;
          for await (const chunk of found.body) { size += chunk.length; if (size > 100000) throw Error('DENIED'); chunks.push(chunk); }
          const { body: ignored, ...metadata } = found;
          result = { metadata, bytes: Buffer.concat(chunks).toString('base64') };
        }
        response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
      } catch { response.writeHead(403); response.end('{}'); } finally { store?.close(); }
    });
    await new Promise((yes, no) => { server.once('error', no); server.listen(19084, '127.0.0.1', yes); });
    const written = await publicationStore.put({ key, body: payload, sha256: hash(payload), ifAbsent: false,
      signal: AbortSignal.timeout(15000) });
    if (!written.versionId || written.versionId === 'null') throw Error('S43_VERSION_REQUIRED');
    reference = { bucket: plan.bucket, region: plan.region, key, versionId: written.versionId,
      sha256: hash(payload), size: payload.length, encryption: 'AES256', keyId: null };
    evidence.reference = reference; await persist();
    const publicationHead = await publicationStore.head({ key, versionId: reference.versionId });
    assert.equal(publicationHead.encryption, 'AES256');
    await pass('real_versioned_aes256_upload');
    const broaderStore = new S3ObjectStore({ ...base, keyPrefix: plan.prefix, credentials: publicationProvider });
    try {
      await assertDenied('publication_cross_prefix_put_denied', () => broaderStore.put({ key: outsideKey, body: payload, sha256: hash(payload), ifAbsent: false }));
      await assertDenied('publication_cross_prefix_get_denied', () => broaderStore.get({ key: outsideKey }));
      await assertDenied('publication_delete_denied', () => broaderStore.deleteVersion({ key, versionId: reference.versionId }));
      await assertDenied('publication_inventory_denied', () => broaderStore.inventory());
    } finally { broaderStore.close(); }
    await call('/publish', { reference });
    await pass('cross_host_pg_publication_committed');
    const witness = new WitnessClient({ endpoint: 'https://127.0.0.1:19082/', audience: config.audience, principal: 'target',
      privateKeyPath: '/run/keys/target-signing-key.pem', serverPublicKey: input.witnessPublicKey, caPath: '/run/keys/witness-ca.pem' });
    await mkdir('/evidence/spool', { recursive: true, mode: 0o700 });
    const gatewayConfig = { realm, owner, principalId: 'target', witness, store: {
      bucket: plan.bucket,
      async head(params) { const store = new S3ObjectStore({ ...base, credentials: currentProvider }); try { return await store.head(params); } finally { store.close(); } },
      async get(params) { const store = new S3ObjectStore({ ...base, credentials: currentProvider }); const result = await store.get(params); result.body.once('close', () => store.close()); return result; },
    }, rootTrust: config.rootTrust, region: plan.region, spoolDirectory: '/evidence/spool', publication: id => call('/visible', { id }) };
    gateway = createPublicationGateway(gatewayConfig);
    const identity = gateway.identity();
    await call('/admit', { identity }); await gateway.open();
    currentProvider = broker.forRead({ ...lookup, incarnation: identity.incarnation });
    const readIdentity = await currentProvider();
    assert.notEqual(readIdentity.accessKeyId, publicationIdentity.accessKeyId);
    await pass('real_exact_key_read_identity', { expiresAt: readIdentity.expiration.toISOString(), distinct: true });
    const readStore = new S3ObjectStore({ ...base, keyPrefix: plan.prefix, credentials: currentProvider });
    try {
      await assertDenied('read_sibling_get_denied', () => readStore.get({ key: keyPrefix + 'other.bin' }));
      await assertDenied('read_put_denied', () => readStore.put({ key, body: payload, sha256: hash(payload), ifAbsent: false }));
      await assertDenied('read_delete_denied', () => readStore.deleteVersion({ key, versionId: reference.versionId }));
      await assertDenied('read_inventory_denied', () => readStore.inventory());
    } finally { readStore.close(); }
    await call('/activate', {});
    const released = [];
    const output = await gateway.release(intentId, { write: async block => {
      released.push(Buffer.from(block.bytes));
      return call('/chunk', { readId: block.readId, sequence: block.sequence, offset: block.offset,
        bytes: Buffer.from(block.bytes).toString('base64') });
    } });
    assert.deepEqual(Buffer.concat(released), payload);
    await pass('real_gateway_exact_version_release', { bytes: payload.length, sha256: hash(payload), output });
    await gateway.close(); gateway = createPublicationGateway(gatewayConfig);
    const shortIdentity = gateway.identity();
    const admitted = await call('/admit', { identity: shortIdentity, leaseMs: 15000 });
    const epoch = await gateway.open();
    currentProvider = broker.forRead({ ...lookup, incarnation: shortIdentity.incarnation });
    await currentProvider();
    let releasedBeforeCutoff = 0, lateWitnessDenied = false, lateRequestAtMs;
    await assert.rejects(() => gateway.release(intentId, { write: async block => {
      assert.equal(block.sequence, 0); releasedBeforeCutoff += block.bytes.length;
      await call('/deadline-block', { sequence: block.sequence, bytes: Buffer.from(block.bytes).toString('base64') });
      const remaining = admitted.gatewayNotAfterMs - Date.now() + 25;
      if (remaining > 0) await new Promise(yes => setTimeout(yes, remaining));
      lateRequestAtMs = Date.now();
      await assert.rejects(() => witness.call('asset.read.consume', { ...lookup, readId: block.readId,
        incarnation: shortIdentity.incarnation, serviceEpoch: epoch, referenceDigest: referenceDigest(reference),
        sequence: 1, offset: block.bytes.length, length: payload.length - block.bytes.length }),
      error => error.code === 'ASSET_GATEWAY_LEASE_EXPIRED');
      lateWitnessDenied = true;
      return { received: true };
    } }), error => error.code === 'ASSET_GATEWAY_LEASE_EXPIRED');
    assert.equal(releasedBeforeCutoff, 65536); assert.equal(lateWitnessDenied, true);
    await pass('gateway_and_witness_stop_new_blocks_after_lease', { firstBlockBytes: releasedBeforeCutoff,
      leaseNotAfterMs: admitted.gatewayNotAfterMs, lateRequestAtMs, gatewayStopped: true, witnessDenied: true });
    evidence.status = 'PASS';
  } catch (error) {
    evidence.status = 'FAIL'; evidence.failure = safeCode(error);
  } finally {
    try {
      if (cleanupStore) {
        const versions = []; let keyMarker, versionMarker;
        do {
          const page = await cleanupStore.inventory(keyMarker, versionMarker);
          versions.push(...page.objects.filter(item => evidence.registeredKeys.includes(item.key)));
          if (!page.more) break; keyMarker = page.keyMarker; versionMarker = page.versionMarker;
        } while (true);
        for (const item of versions) await cleanupStore.deleteVersion({ key: item.key, versionId: item.version });
        for (const registered of evidence.registeredKeys) {
          if ((await cleanupStore.findMultipart(registered)).length) throw Error('S43_MULTIPART_REMAINS');
        }
        let remaining = []; keyMarker = versionMarker = undefined;
        do {
          const page = await cleanupStore.inventory(keyMarker, versionMarker);
          remaining.push(...page.objects.filter(item => evidence.registeredKeys.includes(item.key)));
          if (!page.more) break; keyMarker = page.keyMarker; versionMarker = page.versionMarker;
        } while (true);
        if (remaining.length) throw Error('S43_VERSION_REMAINS');
        evidence.cleanup = 'PASS';
      } else evidence.cleanup = 'NO_CLOUD_MUTATION';
    } catch (error) { evidence.cleanup = 'FAIL'; evidence.cleanupError = safeCode(error); evidence.status = 'FAIL'; }
    await gateway?.close(); publicationStore?.close(); cleanupStore?.close();
    if (server) { server.closeAllConnections(); await new Promise(yes => server.close(yes)); }
    await persist();
    process.stdout.write('S43_RESULT=' + JSON.stringify(evidence) + '\n');
    if (evidence.status !== 'PASS') process.exitCode = 1;
  }
}

async function localTest() {
  const { startDatabase, freePort } = await import('../scripts/database-runtime.mjs');
  const { createCloudAssetEnvironment } = await import('./fixtures/asset-publication-cloud.mjs');
  const task = resolve('work/tasks/duli-server-s43-20261110');
  const require = createRequire(import.meta.url);
  const { createApplication } = require(join(task, 'tmp/api-build/services/api/src/main.js'));
  const { AssetPublicationCoordinator } = require(join(task, 'tmp/api-build/services/api/src/hub/publication.js'));
  const plan = JSON.parse(await readFile(join(task, 'tmp/plan.json'), 'utf8'));
  const runId = randomUUID(), testRoot = join(task, 'tmp/integration-' + runId);
  const payload = Buffer.from('S4.3 independent scoped COS publication and release.'.repeat(1800));
  const outcome = { runId, status: 'RUNNING', test: null, cleanup: null };
  let database, app, security, callbackServer, tunnel, remoteResult;
  const command = (program, args, body, timeout = 120000) => new Promise((yes, no) => {
    const process = spawn(program, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', finished = false;
    const timer = setTimeout(() => { process.kill(); finish(new Error('S43_COMMAND_TIMEOUT')); }, timeout);
    const finish = (error, value) => { if (finished) return; finished = true; clearTimeout(timer); error ? no(error) : yes(value); };
    process.stdout.on('data', part => { if (stdout.length < 1_000_000) stdout += part.toString(); });
    process.stderr.on('data', () => {}); process.once('error', () => finish(new Error('S43_COMMAND_FAILED')));
    process.once('close', code => finish(null, { code, stdout }));
    process.stdin.on('error', () => {}); process.stdin.end(body);
  });
  const ssh = (line, body, timeout) => command('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'duli', line], body, timeout);
  const marker = (output, name) => { const line = output.split(/\r?\n/).find(item => item.startsWith(name));
    if (!line) throw Error('S43_RESPONSE_INVALID'); return JSON.parse(line.slice(name.length)); };
  try {
    await mkdir(testRoot, { recursive: true });
    try {
      const previousManifest = await readFile(join(task, 'evidence/cloud-runtime-manifest.json'));
      await writeFile(join(task, `evidence/cloud-runtime-manifest-before-${runId}.json`), previousManifest);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    database = await startDatabase({ directory: join(testRoot, 'pg') });
    const apiPort = await freePort(), origin = `http://127.0.0.1:${apiPort}`, generation = randomUUID();
    const generationFile = join(testRoot, 'generation'); await writeFile(generationFile, generation);
    Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1',
      SCHEDULER_DATABASE_URL: '', DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile });
    app = await createApplication(); await app.app.listen(apiPort, '127.0.0.1');
    const response = await fetch(origin + '/api/v1/auth/register', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `${randomUUID()}@example.test`, password: `Synthetic-${randomUUID()}`, displayName: 'S43 合成账号' }) });
    assert.equal(response.status, 201);
    const registered = await response.json(), owner = registered.user.id;
    const sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1', [owner])).rows[0].id;
    const user = { ...registered.user, sessionId, csrfToken: registered.csrfToken, permissionRevision: 1 };
    security = await createCloudAssetEnvironment(owner, { stsDirectory: '/srv/duli/control/cos-acceptance/s43/private/sts-runtime' });
    await writeFile(join(task, `evidence/cloud-runtime-manifest-integration-${runId}.json`),
      await readFile(join(task, 'evidence/cloud-runtime-manifest.json')));
    const { realm, scope, assetClients: clients, cloud } = security;
    const keyPrefix = `${plan.prefix}integration-${realm}/allowed/`;
    const storage = { bucket: plan.bucket, region: plan.region, keyPrefix };
    const decisionId = randomUUID(), semanticSlot = randomUUID(), publishNotAfterMs = Date.now() + 1_800_000;
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: hash(Buffer.from(semanticSlot)),
      contentHash: hash(payload), size: payload.length, purpose: 'new-private-asset', publishNotAfterMs, storage });
    const token = randomBytes(32).toString('hex'), remotePort = await freePort();
    const remoteCall = async (operation, input) => {
      const response = await fetch(`http://127.0.0.1:${remotePort}/object`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-S43-Token': token }, body: JSON.stringify({ operation, ...input }),
        signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw Error('S43_REMOTE_OBJECT_FAILED');
      return response.json();
    };
    const remoteStore = { bucket: plan.bucket,
      async head(input) { return (await remoteCall('head', input)).metadata; },
      async get(input) { const result = await remoteCall('get', input); return { ...result.metadata, body: Readable.from([Buffer.from(result.bytes, 'base64')]) }; } };
    const publication = new AssetPublicationCoordinator(app.db, { realm, owner, generation, region: plan.region, store: remoteStore,
      coordinator: clients.coordinator, business: clients.business });
    const intent = await publication.register(user, decisionId);
    const key = `${keyPrefix}${intent.intentId}/payload.bin`, outsideKey = `${plan.prefix}integration-${realm}/outside.bin`;
    let gatewayIncarnation, received = [], expectedSequence = 0, deadlineReceived = [];
    callbackServer = createServer(async (request, response) => {
      try {
        if (request.headers['x-s43-token'] !== token || request.method !== 'POST') throw Error('DENIED');
        let raw = ''; for await (const part of request) { raw += part; if (raw.length > 200000) throw Error('DENIED'); }
        const value = JSON.parse(raw); let result;
        if (request.url === '/progress') { console.log('S43 ' + value.name); result = { ok: true }; }
        else if (request.url === '/witness') {
          if (value.body?.realm !== realm || value.body?.owner !== owner) throw Error('DENIED');
          if (value.action === 'asset.lookup' && value.body.intentId === intent.intentId) result = await clients.business.call(value.action, value.body);
          else if (value.action === 'asset.gateway.open' && value.body.incarnation === gatewayIncarnation) result = await clients.gateway.call(value.action, value.body);
          else throw Error('DENIED');
        } else if (request.url === '/publish') {
          if (value.reference.key !== key || value.reference.sha256 !== hash(payload)) throw Error('DENIED');
          await publication.bind(user, intent.intentId, value.reference);
          assert.equal((await publication.prepare(user, intent.intentId)).status, 'PREPARED');
          assert.equal((await publication.commit(user, intent.intentId)).status, 'COMMITTED'); result = { ok: true };
        } else if (request.url === '/admit') {
          const identity = value.identity;
          if (identity.realm !== realm || identity.owner !== owner || identity.gatewayId !== 'target') throw Error('DENIED');
          gatewayIncarnation = identity.incarnation;
          if (value.leaseMs !== undefined && value.leaseMs !== 15000) throw Error('DENIED');
          result = await clients.decision.call('asset.gateway.admit', { ...identity,
            serviceEpoch: (await publication.lookup(user, intent.intentId)).serviceEpoch, gatewayNotAfterMs: Date.now() + (value.leaseMs ?? 900000) });
        } else if (request.url === '/activate') result = await publication.activate(user, intent.intentId);
        else if (request.url === '/visible' && value.id === intent.intentId) result = await publication.visible(user, intent.intentId);
        else if (request.url === '/chunk') {
          const bytes = Buffer.from(value.bytes, 'base64');
          if (value.sequence !== expectedSequence++ || value.offset !== received.reduce((total, chunk) => total + chunk.length, 0) || bytes.length > 65536) throw Error('DENIED');
          received.push(bytes); result = { received: true };
        } else if (request.url === '/deadline-block') {
          const bytes = Buffer.from(value.bytes, 'base64');
          if (value.sequence !== 0 || deadlineReceived.length || bytes.length !== 65536 || !bytes.equals(payload.subarray(0, bytes.length))) throw Error('DENIED');
          deadlineReceived.push(bytes); result = { received: true };
        } else throw Error('DENIED');
        response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
      } catch { response.writeHead(409); response.end('{}'); }
    });
    await new Promise((yes, no) => { callbackServer.once('error', no); callbackServer.listen(0, '127.0.0.1', yes); });
    tunnel = spawn('ssh', ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-L',
      `127.0.0.1:${remotePort}:127.0.0.1:19084`, '-R', `127.0.0.1:19083:127.0.0.1:${callbackServer.address().port}`, 'duli'],
    { windowsHide: true, stdio: 'ignore' });
    await new Promise(yes => setTimeout(yes, 1000)); if (tunnel.exitCode !== null) throw Error('S43_TUNNEL_FAILED');
    for (const [file, target] of [['tests/server-s43-cos.mjs', 'server-s43-cos.mjs'],
      ['work/tasks/duli-server-s43-20261110/tmp/sts-runtime.cjs', 'sts-runtime.cjs'],
      ['work/tasks/duli-server-s43-20261110/tmp/cloud-s43-stage.py', 'cloud-s43-stage.py']]) {
      const sent = await command('scp', ['-q', file, `duli:${cloud.stage}/${target}`]);
      if (sent.code !== 0) throw Error('S43_TRANSFER_FAILED');
    }
    const staged = await ssh('sudo -n python3 ' + quote(cloud.stage + '/cloud-s43-stage.py') + ' ' +
      [cloud.name, realm, cloud.stage, cloud.root].map(quote).join(' '));
    const stagedResult = marker(staged.stdout, 'S43_STAGE=');
    if (staged.code !== 0 || stagedResult.status !== 'PASS') throw Error('S43_STAGE_FAILED');
    const commandLine = `sudo -n docker exec -i -e DULI_S43_REMOTE=1 ${quote(cloud.name)} node /app/publication-runtime/services/asset-publication/server-s43-cos.mjs`;
    const executed = await ssh(commandLine, JSON.stringify({ realm, owner, intentId: intent.intentId, token, plan, keyPrefix, key,
      outsideKey, payloadBase64: payload.toString('base64'), witnessPublicKey: security.keys.witness.publicKey }), 180000);
    remoteResult = marker(executed.stdout, 'S43_RESULT=');
    outcome.test = remoteResult; outcome.cleanup = remoteResult.cleanup;
    if (executed.code !== 0 || remoteResult.status !== 'PASS' || remoteResult.cleanup !== 'PASS') throw Error('S43_REMOTE_TEST_FAILED');
    assert.deepEqual(Buffer.concat(received), payload);
    assert.equal(deadlineReceived.length, 1);
    outcome.status = 'PASS';
  } catch (error) { outcome.status = 'FAIL'; outcome.failure = safeCode(error); }
  finally {
    tunnel?.kill(); if (callbackServer) { callbackServer.closeAllConnections(); await new Promise(yes => callbackServer.close(yes)); }
    try { await security?.close(); } catch { outcome.cleanup = 'CLOUD_CLEANUP_FAILED'; outcome.status = 'FAIL'; }
    await app?.close(); await database?.stop();
    await writeFile(join(task, `evidence/s43-real-integration-${runId}.json`), JSON.stringify(outcome, null, 2));
    console.log('S43_FINAL=' + JSON.stringify({ status: outcome.status, failure: outcome.failure, cleanup: outcome.cleanup,
      runId, cases: outcome.test?.tests?.length ?? 0 }));
    if (outcome.status !== 'PASS') process.exitCode = 1;
  }
}

async function diagnoseSource() {
  const require = createRequire('/app/services/api/src/hub/s3-store.js');
  const { sts, createTencentAssumeRoleIssuer, storageCredentialsFromEnv, cosObjectSessionPolicy } =
    require('/app/publication-runtime/services/asset-publication/sts-runtime.cjs');
  const plan = JSON.parse(await readFile('/evidence/plan.json', 'utf8'));
  const source = storageCredentialsFromEnv({ DULI_S3_STS_FILE: '/run/duli-sts/sts.json' });
  const credentials = await source();
  const sdkConfig = { credential: { secretId: credentials.accessKeyId, secretKey: credentials.secretAccessKey, token: credentials.sessionToken },
    region: plan.region, profile: { signMethod: 'TC3-HMAC-SHA256', httpProfile: { endpoint: 'sts.tencentcloudapi.com', protocol: 'https://', reqTimeout: 15 } } };
  const result = { identity: null, roleId: null };
  const allowedCode = error => typeof error?.code === 'string' &&
    /^(AuthFailure|InvalidParameter|InvalidParameterValue|UnauthorizedOperation|FailedOperation|InternalError|RequestLimitExceeded|ResourceNotFound)(\.[A-Za-z]+)?$/.test(error.code) ? error.code : 'OTHER';
  try {
    const identity = await new sts.v20180813.Client(sdkConfig).GetCallerIdentity({});
    result.identity = { status: 'PASS', type: identity.Type, accountId: identity.AccountId, userId: identity.UserId,
      principalId: identity.PrincipalId, arn: identity.Arn };
  } catch (error) { result.identity = { status: 'FAIL', code: allowedCode(error) }; }
  let cause;
  const issue = createTencentAssumeRoleIssuer({ roleArn: 'qcs::cam::uin/100000000000:role/4611686018400000000', region: plan.region, source,
    clientFactory: config => ({ async AssumeRole(request) {
      try { return await new sts.v20180813.Client(config).AssumeRole(request); }
      catch (error) { cause = allowedCode(error); throw error; }
    } }) });
  try {
    const issued = await issue({ scope: { kind: 'diagnostic' }, policy: cosObjectSessionPolicy({ bucket: plan.bucket, region: plan.region,
      prefix: `${plan.prefix}diagnostic/` }), durationSeconds: 900, sessionName: `duli-diag-${randomUUID()}` });
    result.roleId = { status: 'PASS', expiresAt: issued.expiration.toISOString() };
  } catch { result.roleId = { status: 'FAIL', code: cause ?? 'LOCAL_ERROR' }; }
  const path = `/evidence/s43-source-diagnostic-${randomUUID()}.json`;
  await writeFile(path, JSON.stringify(result, null, 2), { mode: 0o600 });
  process.stdout.write('S43_SOURCE_DIAGNOSTIC=' + JSON.stringify(result) + '\n');
}

async function sourceCosDenial() {
  const probeId = process.env.DULI_S43_PROBE_ID;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(probeId ?? '')) throw Error('S43_PROBE_ID_INVALID');
  const require = createRequire('/app/services/api/src/hub/s3-store.js');
  const { storageCredentialsFromEnv, S3ObjectStore } = require('/app/publication-runtime/services/asset-publication/sts-runtime.cjs');
  const plan = JSON.parse(await readFile('/evidence/plan.json', 'utf8'));
  const probe = JSON.parse(await readFile(`/evidence/s43-expiry-${probeId}.json`, 'utf8'));
  if (plan.bucket !== 'duli-cos-remediation-ver-r1-1250000000' || plan.region !== 'ap-chengdu' ||
      plan.prefix !== 'duli-tests/s43-20261110/dbe9baf9-36ee-42e1-b6d2-47884a23f667/' ||
      probe.probeRunId !== probeId || !probe.key.startsWith(`${plan.prefix}expiry-probe/${probeId}/`) ||
      !probe.versionId || !probe.registeredKeys.includes(probe.key)) throw Error('S43_PROBE_SCOPE_INVALID');
  const source = storageCredentialsFromEnv({ DULI_S3_STS_FILE: '/run/duli-sts/sts.json' });
  const store = new S3ObjectStore({ bucket: plan.bucket, region: plan.region,
    endpoint: `https://${plan.bucket}.cos.${plan.region}.myqcloud.com`, keyPrefix: plan.prefix, credentials: source });
  const result = { probeId, status: 'FAIL', credentialScope: 'parent issuer source', operation: 'HEAD registered synthetic version' };
  try {
    await store.head({ key: probe.key, versionId: probe.versionId, signal: AbortSignal.timeout(12000) });
    result.failure = 'UNEXPECTED_ACCESS';
  } catch (error) {
    result.code = safeCode(error); result.httpStatus = error.status ?? null;
    if (error.code === 'ACCESS_DENIED' && error.status === 403) result.status = 'PASS';
    else result.failure = 'WRONG_DENIAL';
  } finally { store.close(); }
  await writeFile(`/evidence/s43-source-cos-denial-${probeId}.json`, JSON.stringify(result, null, 2), { mode: 0o600 });
  process.stdout.write('S43_SOURCE_COS_DENIAL=' + JSON.stringify(result) + '\n');
  if (result.status !== 'PASS') process.exitCode = 1;
}

if (process.env.DULI_S43_PARENT_NEGATIVE === '1') await sourceCosDenial();
else if (process.env.DULI_S43_DIAG === '1') await diagnoseSource();
else if (process.env.DULI_S43_REMOTE === '1') await remoteTest();
else await localTest();
