// Controlled in-process witness model and object-stream fixtures; this is not
// a real COS, HTTPS, PostgreSQL, or cross-machine test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, open, readdir, rmdir, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { Readable } from 'node:stream';
import { MAX_RELEASE_BYTES, projectionBinding } from '../packages/recovery-witness/asset-publication.mjs';
import { verifyExactObject } from '../packages/recovery-witness/exact-object.mjs';
import { digest, signed } from '../packages/recovery-witness/protocol.mjs';
import { evolveAsset } from '../services/recovery-witness/asset-publication.mjs';
import { createPublicationGateway } from '../services/asset-publication/gateway.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const code = expected => error => error?.name === 'WitnessError' && error.code === expected && error.message === expected;

async function fixture(t, options = {}) {
  const tasks = resolve('work/tasks');
  const spool = await mkdtemp(join(tasks, 's42-gateway-test-'));
  assert.equal(resolve(spool).startsWith(tasks + '\\') || resolve(spool).startsWith(tasks + '/'), true);
  t.after(async () => {
    assert.deepEqual(await readdir(spool), [], 'gateway removed its isolated temporary files');
    await rmdir(spool);
  });
  const bytes = options.bytes ?? Buffer.from('fixture bytes for a versioned object');
  const realm = randomUUID(), owner = randomUUID(), principalId = 'fixture.gateway';
  const reference = { bucket: 'fixture-123', region: 'ap-test', key: 'private/object', versionId: 'version-1',
    sha256: hash(bytes), size: bytes.length, encryption: options.kms ? 'aws:kms' : 'AES256', keyId: options.kms ? 'fixture-key' : null };
  const metadata = () => ({ versionId: reference.versionId, contentLength: reference.size, sha256: reference.sha256,
    encryption: reference.encryption, kmsKeyId: reference.keyId ?? undefined });
  let state = { closed: false, serviceEpoch: 3 };
  const decision = { id: 'fixture.decision', owner, roles: ['asset-decision'] };
  const business = { id: 'fixture.business', owner, roles: ['asset-business'] };
  const gatewayPrincipal = { id: principalId, owner, roles: ['asset-gateway'] };
  function apply(action, body, principal, replay = false) {
    const transition = evolveAsset(state, action, body, principal, replay);
    state = transition.state;
    return transition.result;
  }
  const common = { realm, owner }, decisionId = randomUUID();
  apply('asset.authorize', { ...common, decisionId, semanticSlot: randomUUID(), requestHash: hash(Buffer.from('request')),
    contentHash: reference.sha256, size: reference.size, purpose: 'new-private-asset', publishNotAfterMs: Date.now() + 3600000,
    storage: { bucket: reference.bucket, region: reference.region, keyPrefix: 'private/' } }, decision);
  const registered = apply('asset.register', { ...common, decisionId }, business);
  const intentId = registered.intentId;
  apply('asset.bind', { ...common, intentId, reference }, business);
  const prepared = apply('asset.prepare', { ...common, intentId }, business);
  const published = apply('asset.decide', { ...common, intentId, terminal: 'COMMITTED',
    prepareId: prepared.prepareId, projectionDigest: prepared.projectionDigest }, business);
  const calls = [], streams = [], storeCalls = [];
  const setup = { head: {}, get: {}, streamBytes: bytes, intercept: null, streamFactory: null, publication: null };
  const store = {
    bucket: reference.bucket,
    async head(input) { storeCalls.push(['head', input]); return { ...metadata(), ...setup.head }; },
    async get(input) {
      storeCalls.push(['get', input]);
      const body = setup.streamFactory ? setup.streamFactory() : Readable.from([setup.streamBytes]);
      streams.push(body);
      return { ...metadata(), ...setup.get, body };
    },
  };
  const rootKey = generateKeyPairSync('ed25519'), rootTrust = { rootId: 'fixture-root', publicKey: rootKey.publicKey.export({ type: 'spki', format: 'pem' }) };
  let acceptedSequence = 0;
  const accept = (action, body, commandId) => {
    const response = apply(action, body, gatewayPrincipal);
    if (action !== 'asset.read.consume' || response.release !== true) return response;
    return { ...response, acceptance: signed({ version: 1, realm, rootId: rootTrust.rootId,
      seq: ++acceptedSequence, hash: digest(state), commandKey: digest([realm, principalId, action, commandId]),
      requestHash: digest({ action, body }), policy: 'asset-deadline-v1', acceptedAtMs: Date.now() }, rootKey.privateKey) };
  };
  const witness = { async call(action, body, commandId) {
    calls.push({ action, body, commandId });
    if (setup.intercept) {
      const intercepted = await setup.intercept(action, body, () => accept(action, body, commandId));
      if (intercepted?.handled) return intercepted.value;
    }
    return accept(action, body, commandId);
  } };
  const gateway = createPublicationGateway({ ...common, principalId, witness, store, rootTrust, region: reference.region, spoolDirectory: spool,
    publication: async () => setup.publication ? setup.publication() : structuredClone(published) });
  const gatewayNotAfterMs = Date.now() + 600000;
  const admit = (id = gateway.identity()) => apply('asset.gateway.admit', { ...id, serviceEpoch: state.serviceEpoch, gatewayNotAfterMs }, decision);
  const output = [];
  const sink = { async write(item) { output.push({ ...item, bytes: Buffer.from(item.bytes) }); } };
  return { gateway, admit, reference, bytes, spool, setup, store, streams, storeCalls, calls, output, sink, intentId,
    state: () => state, setState: value => { state = value; }, apply, decision, gatewayPrincipal };
}

async function changeStagedByte(f, offset) {
  const names = await readdir(f.spool);
  assert.equal(names.length, 1);
  const handle = await open(join(f.spool, names[0]), 'r+');
  try {
    const before = Buffer.alloc(1);
    assert.equal((await handle.read(before, 0, 1, offset)).bytesRead, 1);
    before[0] ^= 0xff;
    assert.equal((await handle.write(before, 0, 1, offset)).bytesWritten, 1);
  } finally { await handle.close(); }
}

for (const stop of ['second lookup', 'read open']) {
  test(`same-length staging tamper at ${stop} fails before consume and output`, async t => {
    const f = await fixture(t, { bytes: Buffer.alloc(MAX_RELEASE_BYTES + 19, 0x37) });
    let lookups = 0;
    f.setup.intercept = async (action, _body, apply) => {
      if ((action === 'asset.lookup' && ++lookups === 2 && stop === 'second lookup') ||
          (action === 'asset.read.open' && stop === 'read open')) {
        const value = apply();
        await changeStagedByte(f, 0);
        return { handled: true, value };
      }
      return null;
    };
    f.admit(); await f.gateway.open();
    await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_STAGING_MISMATCH'));
    assert.deepEqual(f.output, []);
    assert.equal(f.calls.filter(call => call.action === 'asset.read.consume').length, 0);
    assert.deepEqual(await readdir(f.spool), []);
  });
}

test('same-length staging tamper of a later block never consumes or releases that block', async t => {
  const f = await fixture(t, { bytes: Buffer.alloc(MAX_RELEASE_BYTES * 2 + 29, 0x38) });
  const sink = { async write(item) {
    await f.sink.write(item);
    if (item.sequence === 0) await changeStagedByte(f, MAX_RELEASE_BYTES + 5);
  } };
  f.admit(); await f.gateway.open();
  await assert.rejects(f.gateway.release(f.intentId, sink), code('ASSET_STAGING_MISMATCH'));
  assert.deepEqual(f.output.map(item => item.sequence), [0]);
  assert.deepEqual(f.output[0].bytes, f.bytes.subarray(0, MAX_RELEASE_BYTES));
  assert.deepEqual(f.calls.filter(call => call.action === 'asset.read.consume').map(call => call.body.sequence), [0]);
  assert.deepEqual(await readdir(f.spool), []);
});

test('arbitrarily segmented source releases exact full blocks and short final block', async t => {
  const bytes = Buffer.alloc(MAX_RELEASE_BYTES * 2 + 73);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 17) & 0xff;
  const f = await fixture(t, { bytes });
  const points = [0, 1, 137, MAX_RELEASE_BYTES - 2, MAX_RELEASE_BYTES + 19, MAX_RELEASE_BYTES * 2 + 40, bytes.length];
  f.setup.streamFactory = () => Readable.from(points.slice(1).map((end, i) => bytes.subarray(points[i], end)));
  f.admit(); await f.gateway.open();
  await f.gateway.release(f.intentId, f.sink);
  assert.deepEqual(f.output.map(item => item.bytes.length), [MAX_RELEASE_BYTES, MAX_RELEASE_BYTES, 73]);
  assert.deepEqual(Buffer.concat(f.output.map(item => item.bytes)), bytes);
  assert.deepEqual(await readdir(f.spool), []);
});

test('same-length staging tamper in short final block rejects only that block', async t => {
  const f = await fixture(t, { bytes: Buffer.alloc(MAX_RELEASE_BYTES + 73, 0x39) });
  f.setup.streamFactory = () => Readable.from([f.bytes.subarray(0, 17), f.bytes.subarray(17, MAX_RELEASE_BYTES + 1), f.bytes.subarray(MAX_RELEASE_BYTES + 1)]);
  f.setup.intercept = async (action, _body, apply) => {
    if (action !== 'asset.read.open') return null;
    const value = apply(); await changeStagedByte(f, MAX_RELEASE_BYTES + 72);
    return { handled: true, value };
  };
  f.admit(); await f.gateway.open();
  await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_STAGING_MISMATCH'));
  assert.deepEqual(f.output.map(item => item.sequence), [0]);
  assert.deepEqual(f.calls.filter(call => call.action === 'asset.read.consume').map(call => call.body.sequence), [0]);
  assert.deepEqual(await readdir(f.spool), []);
});

test('exact version rejects latest/null and wrong bucket or region before store calls', async t => {
  const f = await fixture(t);
  for (const versionId of ['latest', 'null', '']) {
    await assert.rejects(verifyExactObject(f.store, { ...f.reference, versionId }, { region: f.reference.region }), code('ASSET_REFERENCE_INVALID'));
  }
  await assert.rejects(verifyExactObject({ ...f.store, bucket: 'other-123' }, f.reference, { region: f.reference.region }), code('ASSET_OBJECT_SCOPE'));
  await assert.rejects(verifyExactObject(f.store, f.reference, { region: 'ap-other' }), code('ASSET_OBJECT_SCOPE'));
  assert.deepEqual(f.storeCalls, []);
});

for (const phase of ['head', 'get']) {
  for (const [field, wrong] of [['versionId', 'other-version'], ['contentLength', 999], ['sha256', 'f'.repeat(64)],
    ['encryption', 'aws:kms'], ['kmsKeyId', 'unexpected-key']]) {
    test(`${phase} ${field} mismatch releases no bytes and destroys any retrieved stream`, async t => {
      const f = await fixture(t);
      f.setup[phase][field] = wrong;
      f.admit(); await f.gateway.open();
      await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_OBJECT_MISMATCH'));
      assert.deepEqual(f.output, []);
      assert.equal(f.calls.some(call => call.action === 'asset.read.open'), false);
      for (const stream of f.streams) assert.equal(stream.destroyed, true);
    });
  }
  test(`${phase} KMS KeyID must match exactly`, async t => {
    const f = await fixture(t, { kms: true });
    f.setup[phase].kmsKeyId = 'different-key';
    f.admit(); await f.gateway.open();
    await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_OBJECT_MISMATCH'));
    assert.deepEqual(f.output, []);
    for (const stream of f.streams) assert.equal(stream.destroyed, true);
  });
}

for (const mode of ['short', 'long', 'wrong-hash']) {
  test(`actual ${mode} body fails before any release`, async t => {
    const f = await fixture(t);
    f.setup.streamBytes = mode === 'short' ? f.bytes.subarray(1) : mode === 'long' ? Buffer.concat([f.bytes, Buffer.from('x')]) : Buffer.alloc(f.bytes.length, 1);
    f.admit(); await f.gateway.open();
    await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_OBJECT_MISMATCH'));
    assert.deepEqual(f.output, []);
    assert.equal(f.streams[0].destroyed, true);
  });
}

test('separate admission and fresh lookup precede verified, ordered release chunks', async t => {
  const f = await fixture(t, { bytes: Buffer.alloc(MAX_RELEASE_BYTES * 2 + 71, 0x61) });
  await assert.rejects(f.gateway.open(), code('ASSET_GATEWAY_FENCED'));
  f.admit(); assert.equal(await f.gateway.open(), 3);
  const result = await f.gateway.release(f.intentId, f.sink);
  assert.equal(result.size, f.bytes.length);
  assert.deepEqual(f.output.map(({ sequence, offset, bytes }) => [sequence, offset, bytes.length]),
    [[0, 0, MAX_RELEASE_BYTES], [1, MAX_RELEASE_BYTES, MAX_RELEASE_BYTES], [2, MAX_RELEASE_BYTES * 2, 71]]);
  assert.deepEqual(Buffer.concat(f.output.map(item => item.bytes)), f.bytes);
  assert.ok(f.output.every(item => item.readId === result.readId));
  assert.equal(f.calls.filter(call => call.action === 'asset.lookup').length, 2);
  assert.deepEqual(f.storeCalls.map(([name, input]) => [name, input.versionId]), [['head', f.reference.versionId], ['get', f.reference.versionId]]);
  const consume = f.calls.filter(call => call.action === 'asset.read.consume');
  assert.equal(consume.length, 3);
  assert.equal(new Set(consume.map(call => call.commandId)).size, 3);
  assert.equal(f.calls.at(-1).action, 'asset.read.close');
  assert.equal(f.state().assets.reads[result.readId].state, 'CLOSED');
  await f.gateway.close();
});

test('KMS object with the exact key releases after verification', async t => {
  const f = await fixture(t, { kms: true });
  f.admit(); await f.gateway.open();
  await f.gateway.release(f.intentId, f.sink);
  assert.deepEqual(Buffer.concat(f.output.map(item => item.bytes)), f.bytes);
});

test('a lost consume response is never retried and its block is not sent', async t => {
  const f = await fixture(t, { bytes: Buffer.alloc(MAX_RELEASE_BYTES + 29, 0x62) });
  f.setup.intercept = (action, body, apply) => {
    if (action === 'asset.read.consume' && body.sequence === 1) { apply(); throw new Error('lost secret receipt'); }
    return null;
  };
  f.admit(); await f.gateway.open();
  await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_RELEASE_UNKNOWN'));
  assert.deepEqual(f.output.map(item => item.sequence), [0]);
  assert.deepEqual(f.calls.filter(call => call.action === 'asset.read.consume').map(call => call.body.sequence), [0, 1]);
  assert.equal(f.calls.filter(call => call.action === 'asset.read.open').length, 1);
});

test('ALREADY_ACCEPTED replay cannot authorize output', async t => {
  const f = await fixture(t);
  f.setup.intercept = (action, body, apply) => {
    if (action !== 'asset.read.consume') return null;
    apply();
    return { handled: true, value: f.apply(action, body, f.gatewayPrincipal, true) };
  };
  f.admit(); await f.gateway.open();
  await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_RELEASE_UNKNOWN'));
  assert.deepEqual(f.output, []);
  assert.equal(f.calls.filter(call => call.action === 'asset.read.consume').length, 1);
});

test('a release response bound to different chunk coordinates cannot authorize output', async t => {
  const f = await fixture(t);
  f.setup.intercept = (action, body, apply) => action === 'asset.read.consume'
    ? { handled: true, value: { ...apply(), offset: body.offset + 1 } } : null;
  f.admit(); await f.gateway.open();
  await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_RELEASE_UNKNOWN'));
  assert.deepEqual(f.output, []);
  assert.equal(f.calls.filter(call => call.action === 'asset.read.consume').length, 1);
});

for (const mode of ['incarnation', 'serviceEpoch']) {
  test(`new ${mode} fences all later chunks`, async t => {
    const f = await fixture(t, { bytes: Buffer.alloc(MAX_RELEASE_BYTES + 27, 0x63) });
    const sink = { async write(item) {
      await f.sink.write(item);
      if (mode === 'incarnation') f.admit({ ...f.gateway.identity(), incarnation: randomUUID() });
      else f.setState({ ...f.state(), serviceEpoch: f.state().serviceEpoch + 1 });
    } };
    f.admit(); await f.gateway.open();
    await assert.rejects(f.gateway.release(f.intentId, sink), code(mode === 'incarnation' ? 'ASSET_GATEWAY_FENCED' : 'ASSET_SERVICE_FENCED'));
    assert.deepEqual(f.output.map(item => item.sequence), [0]);
  });
}

test('fresh witness lookup rejects a changed commitment after staging', async t => {
  const f = await fixture(t);
  f.setup.streamFactory = () => Readable.from((async function* () {
    yield f.bytes;
    const state = f.state(); state.assets.intents[f.intentId].state = 'CANCELLED';
  })());
  f.admit(); await f.gateway.open();
  await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_PROJECTION_MISMATCH'));
  assert.deepEqual(f.output, []);
  assert.equal(f.calls.some(call => call.action === 'asset.read.open'), false);
});

test('projection mismatch is rejected before reading storage', async t => {
  const f = await fixture(t);
  f.setup.publication = () => {
    const altered = { ...f.state().assets.intents[f.intentId], requestHash: 'f'.repeat(64) };
    altered.projectionDigest = digest(projectionBinding(altered));
    return altered;
  };
  f.admit(); await f.gateway.open();
  await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_PROJECTION_MISMATCH'));
  assert.deepEqual(f.storeCalls, []);
  assert.deepEqual(f.output, []);
});

test('concurrent reads are refused and close aborts a stalled object stream', async t => {
  const f = await fixture(t);
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  f.setup.streamFactory = () => { ready(); return new Readable({ read() {} }); };
  f.admit(); await f.gateway.open();
  const ongoing = f.gateway.release(f.intentId, f.sink);
  const rejected = assert.rejects(ongoing, code('ASSET_OBJECT_ABORTED'));
  await started;
  const mode = (await stat(join(f.spool, (await readdir(f.spool))[0]))).mode & 0o777;
  if (process.platform !== 'win32') assert.equal(mode, 0o600);
  await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_GATEWAY_BUSY'));
  await f.gateway.close(); await rejected;
  await assert.rejects(f.gateway.release(f.intentId, f.sink), code('ASSET_GATEWAY_CLOSED'));
  assert.equal(f.streams[0].destroyed, true);
  assert.deepEqual(f.output, []);
});

test('sink failure or shutdown after invocation reports unknown delivery and never retries', async t => {
  const f = await fixture(t, { bytes: Buffer.alloc(MAX_RELEASE_BYTES + 1, 0x64) });
  let called, finish;
  const started = new Promise(resolve => { called = resolve; });
  const sink = { write() { called(); return new Promise(resolve => { finish = resolve; }); } };
  f.admit(); await f.gateway.open();
  const ongoing = f.gateway.release(f.intentId, sink);
  const rejected = assert.rejects(ongoing, code('ASSET_DELIVERY_UNKNOWN'));
  await started;
  await f.gateway.close(); await rejected; finish();
  assert.equal(f.calls.filter(call => call.action === 'asset.read.consume').length, 1);
});

test('store exceptions are sanitized and cannot expose SDK errors or paths', async t => {
  const f = await fixture(t);
  f.store.head = async () => { throw new Error('sensitive/path/sdk-error'); };
  await assert.rejects(verifyExactObject(f.store, f.reference, { region: f.reference.region }), code('ASSET_OBJECT_UNAVAILABLE'));
});

test('cancellation rejects promptly and destroys a late GET response body', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  let resolveGet, notifyStart;
  const started = new Promise(resolve => { notifyStart = resolve; });
  const originalGet = f.store.get;
  f.store.get = input => new Promise(resolve => { resolveGet = async () => resolve(await originalGet(input)); notifyStart(); });
  const operation = verifyExactObject(f.store, f.reference, { region: f.reference.region, signal: controller.signal });
  const rejected = assert.rejects(operation, code('ASSET_OBJECT_ABORTED'));
  await started; controller.abort(); await rejected;
  await resolveGet();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.streams[0].destroyed, true);
});
