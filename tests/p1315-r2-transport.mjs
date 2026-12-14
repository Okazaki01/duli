import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, checked, privateKey, publicKey, signed, WitnessClient } from '../packages/recovery-witness/protocol.mjs';
import { createR2Environment } from './fixtures/p1315-r2-environment.mjs';

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const evidenceDir = join(workspace, 'work', 'tasks', 'duli-p1315-r2', 'evidence');
const evidencePath = join(evidenceDir, `transport-${randomUUID()}.json`);
const results = [];
const sourcePaths = [
  'packages/recovery-witness/protocol.mjs', 'services/recovery-witness/server.mjs',
  'services/recovery-witness/model.mjs', 'services/recovery-witness/schema.sql',
  'tests/fixtures/p1315-r2-environment.mjs', 'tests/p1315-r2-transport.mjs',
];
async function sourceDigests() {
  return Object.fromEntries(await Promise.all(sourcePaths.map(async path => [
    path, createHash('sha256').update(await readFile(join(workspace, path))).digest('hex'),
  ])));
}
let env;
let sourcesAtStart;

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, result: 'PASS' });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, result: 'FAIL', error: String(error?.stack ?? error) });
    console.error(`FAIL ${name}: ${error?.stack ?? error}`);
  }
}
function makeRequest(e, overrides = {}) {
  return {
    v: 1, audience: e.audience.witness, principal: 'control', nonce: randomUUID(),
    issuedMs: Date.now(), commandId: randomUUID(), action: 'inspect', body: {}, ...overrides,
  };
}
async function postBytes(url, caPath, data) {
  const ca = await readFile(caPath);
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return await new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', ca, rejectUnauthorized: true, minVersion: 'TLSv1.3', timeout: 4000,
      headers: { 'content-type': 'application/json', 'content-length': bytes.length },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
    });
    req.once('timeout', () => req.destroy(new Error('TEST_HTTP_TIMEOUT')));
    req.once('error', reject);
    req.end(bytes);
  });
}
async function postEnvelope(e, envelope) {
  const response = await postBytes(e.configs.adminClient.endpoint, e.paths.witnessCa, canonical(envelope));
  return { ...response, value: checked(JSON.parse(response.bytes.toString('utf8')), publicKey(e.keys.witness.publicKey)) };
}
const signedRequest = (req, keyPath) => signed(req, privateKey(keyPath));

try {
  sourcesAtStart = await sourceDigests();
  env = await createR2Environment();
  await test('real signed HTTPS request and independent logical SQLite services', async () => {
    assert.equal(env.isolation, 'TEST_ONLY_SAME_HOST_LOGICAL_SERVICES_NOT_PHYSICAL_INDEPENDENCE');
    assert.notEqual(env.paths.anchorDb, env.paths.witnessDb);
    assert.notEqual(env.anchor.address.port, env.witness.address.port);
    assert.equal((await env.clients.anchor.call('anchor.head', { realm: env.realmId })).seq, 0);
    const state = await env.admin.call('inspect', {});
    assert.deepEqual(state.authorities, {});
    assert.equal(env.anchor.db.prepare('SELECT count(*) AS n FROM batches').get().n, 0);
    assert.equal(env.witness.db.prepare('SELECT count(*) AS n FROM batches').get().n, 0);
  });

  await test('tampered signed request is rejected by real witness', async () => {
    const original = makeRequest(env);
    const envelope = signedRequest(original, env.keys.control.privateKeyPath);
    envelope.value = { ...original, body: { modified: true } };
    const response = await postEnvelope(env, envelope);
    assert.equal(response.status, 409);
    assert.equal(response.value.code, 'INVALID_SIGNATURE');
  });

  await test('unknown and mismatched signing identities are rejected', async () => {
    const unknown = makeRequest(env, { principal: 'not-enrolled' });
    const unknownResponse = await postEnvelope(env, signedRequest(unknown, env.keys.unknown.privateKeyPath));
    assert.equal(unknownResponse.status, 409);
    assert.equal(unknownResponse.value.code, 'UNKNOWN_SIGNING_IDENTITY');
    const mismatch = makeRequest(env);
    const mismatchedResponse = await postEnvelope(env, signedRequest(mismatch, env.keys.unknown.privateKeyPath));
    assert.equal(mismatchedResponse.status, 409);
    assert.equal(mismatchedResponse.value.code, 'INVALID_SIGNATURE');
  });

  await test('wrong audience and stale signed request are rejected', async () => {
    const wrongAudience = makeRequest(env, { audience: env.audience.anchor });
    const stale = makeRequest(env, { issuedMs: Date.now() - 120000 });
    for (const req of [wrongAudience, stale]) {
      const response = await postEnvelope(env, signedRequest(req, env.keys.control.privateKeyPath));
      assert.equal(response.status, 409);
      assert.equal(response.value.code, 'REQUEST_BINDING_OR_FRESHNESS');
    }
  });

  await test('wrong pinned CA and wrong signed-response key fail closed', async () => {
    const before = env.witness.db.prepare('SELECT count(*) AS n FROM security_audit').get().n;
    const wrongCa = new WitnessClient({ ...env.configs.adminClient, caPath: env.paths.anchorCa });
    await assert.rejects(() => wrongCa.call('inspect', {}), { code: 'WITNESS_UNAVAILABLE' });
    assert.equal(env.witness.db.prepare('SELECT count(*) AS n FROM security_audit').get().n, before);
    const wrongKey = new WitnessClient({ ...env.configs.adminClient, serverPublicKey: env.keys.anchor.publicKey });
    await assert.rejects(() => wrongKey.call('inspect', {}), { code: 'INVALID_SIGNATURE' });
  });

  await test('exact signed request replay is rejected despite a valid signature', async () => {
    const req = makeRequest(env);
    const envelope = signedRequest(req, env.keys.control.privateKeyPath);
    const first = await postEnvelope(env, envelope);
    assert.equal(first.status, 200);
    assert.equal(first.value.ok, true);
    const second = await postEnvelope(env, envelope);
    assert.equal(second.status, 409);
    assert.equal(second.value.code, 'REQUEST_REPLAY');
    assert.equal(second.value.requestNonce, req.nonce);
  });

  await test('signed response replay and each request-binding field are rejected', async () => {
    // This is an active adversarial TLS transport shim, not a replacement for W:
    // every request is sent to the real witness and every original response is
    // verified. The first attack replays a genuinely signed earlier response;
    // additional cases re-sign altered fields with this fixture's test-only key.
    const commandId = randomUUID();
    const previous = makeRequest(env, { commandId });
    const prior = await postEnvelope(env, signedRequest(previous, env.keys.control.privateKeyPath));
    assert.equal(prior.status, 200);
    let attack = 'replay';
    let forwardCount = 0;
    let proxyError;
    const proxy = createServer({
      key: await readFile(env.paths.witnessTlsKey), cert: await readFile(env.paths.witnessTlsCert), minVersion: 'TLSv1.3',
    }, async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const forwarded = await postBytes(env.configs.adminClient.endpoint, env.paths.witnessCa, Buffer.concat(chunks));
        assert.equal(forwarded.status, 200);
        const legitimate = checked(JSON.parse(forwarded.bytes.toString('utf8')), publicKey(env.keys.witness.publicKey));
        assert.equal(legitimate.ok, true);
        forwardCount++;
        let bytes;
        if (attack === 'replay') {
          assert.notEqual(legitimate.requestNonce, prior.value.requestNonce);
          assert.equal(legitimate.commandId, prior.value.commandId);
          bytes = prior.bytes;
        } else {
          const altered = { ...legitimate, [attack]: ({
            v: 2, audience: 'different-audience', requestNonce: randomUUID(),
            commandId: randomUUID(), requestDigest: '0'.repeat(64),
          })[attack] };
          bytes = Buffer.from(canonical(signed(altered, privateKey(env.keys.witness.privateKeyPath))));
          checked(JSON.parse(bytes.toString('utf8')), publicKey(env.keys.witness.publicKey));
        }
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': bytes.length });
        res.end(bytes);
      } catch (error) {
        proxyError = error;
        res.writeHead(500);
        res.end('transport test failed');
      }
    });
    await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
    try {
      const client = new WitnessClient({ ...env.configs.adminClient, endpoint: `https://127.0.0.1:${proxy.address().port}/` });
      for (const field of ['replay', 'v', 'audience', 'requestNonce', 'commandId', 'requestDigest']) {
        attack = field;
        let caught;
        try { await client.call('inspect', {}, commandId); } catch (error) { caught = error; }
        if (proxyError) throw proxyError;
        assert.equal(caught?.code, 'WITNESS_RESPONSE_BINDING', field);
      }
      assert.equal(forwardCount, 6);
    } finally {
      await new Promise(resolve => { proxy.close(resolve); proxy.closeIdleConnections(); });
    }
  });

  await test('same command is idempotent; changed body conflicts without another batch', async () => {
    const commandId = randomUUID();
    const body = {
      authority: 'authority-test', owner: 'owner-test', device: 'device-test', mode: 'test',
      snapshot: { tasks: [], effects: [], executions: [], policies: [], archives: [], grants: [], roots: [] },
    };
    const first = await env.admin.call('bootstrap', body, commandId);
    const second = await env.admin.call('bootstrap', body, commandId);
    assert.deepEqual(second, first);
    assert.equal(first.recoveryEpoch, 1);
    await assert.rejects(() => env.admin.call('bootstrap', { ...body, device: 'changed-device' }, commandId), { code: 'COMMAND_CONFLICT' });
    assert.equal(env.witness.db.prepare('SELECT count(*) AS n FROM batches').get().n, 1);
    assert.equal(env.anchor.db.prepare('SELECT count(*) AS n FROM batches').get().n, 1);
  });

  await test('unavailable H prevents W success and additional commits', async () => {
    const before = env.witness.db.prepare('SELECT count(*) AS n FROM batches').get().n;
    await env.stopAnchor();
    await assert.rejects(() => env.clients.anchor.call('anchor.head', { realm: env.realmId }), { code: 'WITNESS_UNAVAILABLE' });
    await assert.rejects(() => env.admin.call('inspect', {}), { code: 'WITNESS_UNAVAILABLE' });
    assert.equal(env.witness.db.prepare('SELECT count(*) AS n FROM batches').get().n, before);
  });

  await test('unavailable W is reported to the client', async () => {
    await env.stopWitness();
    await assert.rejects(() => env.admin.call('inspect', {}), { code: 'WITNESS_UNAVAILABLE' });
  });
} catch (error) {
  results.push({ name: 'fixture startup or unexpected runner failure', result: 'FAIL', error: String(error?.stack ?? error) });
  console.error(error?.stack ?? error);
} finally {
  if (env) {
    try { await env.close(); } catch (error) {
      results.push({ name: 'close fixture services', result: 'FAIL', error: String(error?.stack ?? error) });
      console.error(error?.stack ?? error);
    }
  }
  const sourcesAtEnd = await sourceDigests();
  const changedDuringRun = sourcePaths.filter(path => sourcesAtStart?.[path] !== sourcesAtEnd[path]);
  if (changedDuringRun.length) {
    results.push({ name: 'source version remained unchanged during run', result: 'FAIL', error: changedDuringRun.join(', ') });
  }
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(evidencePath, JSON.stringify({
    test: 'P1.3.15-R2 transport security, real HTTPS and real SQLite',
    recordedAt: new Date().toISOString(), node: process.version,
    isolation: env?.isolation ?? 'startup failed', fixtureRoot: env?.root ?? null,
    sourcesAtStart, sourcesAtEnd, changedDuringRun,
    passed: results.filter(item => item.result === 'PASS').length,
    failed: results.filter(item => item.result === 'FAIL').length, results,
  }, null, 2) + '\n');
  console.log(`Evidence: ${evidencePath}`);
}
if (results.some(item => item.result === 'FAIL')) process.exitCode = 1;
