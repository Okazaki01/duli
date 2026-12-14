import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, dirname, basename } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { spawn } from 'node:child_process';
import { createAssetEnvironment } from './fixtures/asset-publication-environment.mjs';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';
import { digest } from '../packages/recovery-witness/protocol.mjs';
import { createPublicationGateway } from '../services/asset-publication/gateway.mjs';

const task = resolve(process.env.DULI_PUBLICATION_TEST_TASK ?? 'work/tasks/duli-server-s42-20261110'), runId = randomUUID();
const require = createRequire(import.meta.url), build = join(task, 'tmp/api-build');
const { createApplication } = require(join(build, 'services/api/src/main.js'));
const { AssetPublicationCoordinator } = require(join(build, 'services/api/src/hub/publication.js'));
const results = [];
let database, runtime, security, gateway;
async function check(name, action) { try { await action(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name); } catch (error) { results.push({ name, status: 'FAIL', detail: error.code ?? error.message }); throw error; } }
const hash = value => createHash('sha256').update(value).digest('hex');
async function pgTool(name, args) {
  const parameters = database.admin.connectionParameters;
  const archivePath = args.find(value => value.endsWith('.dump'));
  const mountedArgs = args.map(value => value === archivePath ? '/evidence/' + basename(value) : value);
  await new Promise((yes, no) => {
    const child = spawn('docker', ['run', '--rm', '--label', 'cn.duli.task=duli-server-s42-20261110', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', '128m', '--cpus', '1', '--env', 'PGPASSWORD', '--mount', 'type=bind,src=' + dirname(archivePath) + ',dst=/evidence', '--entrypoint', name, 'postgres:18',
      '--host', 'host.docker.internal', '--port', String(parameters.port), '--username', parameters.user, '--dbname', parameters.database, ...mountedArgs],
      { windowsHide: true, env: { ...process.env, PGPASSWORD: parameters.password }, stdio: 'ignore' });
    child.once('error', () => no(Error('S42_POSTGRES_TOOL_UNAVAILABLE'))); child.once('exit', code => code === 0 ? yes() : no(Error('S42_POSTGRES_TOOL_FAILED')));
  });
}
try {
  const root = join(task, 'tmp/pg-' + runId); await mkdir(root, { recursive: true });
  database = await startDatabase({ directory: root });
  const port = await freePort(), origin = 'http://127.0.0.1:' + port, generation = randomUUID();
  const generationFile = join(root, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '', DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile });
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  const registration = await fetch(origin + '/api/v1/auth/register', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: randomUUID() + '@example.test', displayName: '合成发布协议用户', password: 'Synthetic-' + randomUUID() }) });
  assert.equal(registration.status, 201); const registered = await registration.json();
  const owner = registered.user.id, sessionId = (await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1', [owner])).rows[0].id;
  const user = { ...registered.user, sessionId, csrfToken: registered.csrfToken, permissionRevision: 1 };
  security = process.env.DULI_S42_CLOUD === '1'
    ? await (await import('./fixtures/asset-publication-cloud.mjs')).createCloudAssetEnvironment(owner)
    : await createAssetEnvironment(owner);
  const { realm, scope, assetClients: clients } = security;
  const payload = Buffer.from('S42 synthetic exact publication bytes '.repeat(3000));
  const objects = new Map(), storage = { bucket: 'synthetic-1234567890', region: 'ap-chengdu', keyPrefix: owner + '/' };
  const store = { bucket: storage.bucket, async head(input) { const item = objects.get(input.key + '#' + input.versionId); if (!item) throw Error('missing fixture object'); return { ...item.metadata }; },
    async get(input) { const item = objects.get(input.key + '#' + input.versionId); if (!item) throw Error('missing fixture object'); return { ...item.metadata, body: Readable.from([item.bytes]) }; } };
  let dropStage = false, dropActivate = false;
  const observedDb = { identity: { query: async (sql, values) => {
    const result = await runtime.db.identity.query(sql, values);
    if (dropStage && sql.includes('publication_stage')) { dropStage = false; throw Error('synthetic stage response loss'); }
    if (dropActivate && sql.includes('publication_activate')) { dropActivate = false; throw Error('synthetic activation response loss'); }
    return result;
  } } };
  const publication = new AssetPublicationCoordinator(observedDb, { realm, owner, generation, region: storage.region, store, coordinator: clients.coordinator, business: clients.business });
  async function fresh() {
    const decisionId = randomUUID(), semanticSlot = randomUUID();
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: hash(Buffer.from(semanticSlot)), contentHash: hash(payload), size: payload.length, purpose: 'new-private-asset', publishNotAfterMs: Date.now() + 3600000, storage });
    const intent = await publication.register(user, decisionId), reference = { bucket: storage.bucket, region: storage.region, key: storage.keyPrefix + intent.intentId,
      versionId: 'fixture-' + randomUUID(), sha256: hash(payload), size: payload.length, encryption: 'AES256', keyId: null };
    objects.set(reference.key + '#' + reference.versionId, { bytes: payload, metadata: { versionId: reference.versionId, sha256: reference.sha256, contentLength: reference.size, encryption: 'AES256' } });
    return { intent, reference, decisionId };
  }
  const main = await fresh();
  const pgSnapshot = join(root, 'prepared-projection.dump');
  await check('different clone commands share one independently authorized intent and owner scope', async () => {
    const copies = await Promise.all(Array.from({ length: 8 }, () => publication.register(user, main.decisionId)));
    assert.ok(copies.every(item => item.intentId === main.intent.intentId));
    assert.throws(() => publication.register({ ...user, id: randomUUID() }, main.decisionId), error => error.code === 'ASSET_PRINCIPAL_SCOPE');
  });
  await check('exact verified candidate and hidden PG preparation keep catalog delivery closed', async () => {
    await assert.rejects(() => publication.bind(user, main.intent.intentId, { ...main.reference, key: 'foreign/object' }), error => error.code === 'ASSET_STORAGE_SCOPE_CONFLICT');
    await publication.bind(user, main.intent.intentId, main.reference);
    const prepared = await publication.prepare(user, main.intent.intentId); assert.equal(prepared.status, 'PREPARED');
    assert.equal(prepared.observation.projection.state, 'PREPARED');
    await assert.rejects(() => publication.visible(user, main.intent.intentId), error => error.code === 'ASSET_PROJECTION_UNAVAILABLE');
    const client = new pg.Client({ connectionString: database.env.IDENTITY_DATABASE_URL }); await client.connect();
    try { await assert.rejects(() => client.query('SELECT * FROM hub.publication_projections'), error => error.code === '42501'); }
    finally { await client.end(); }
    await pgTool('pg_dump', ['--format=custom', '--data-only', '--table=hub.publication_projections', '--file', pgSnapshot]);
  });
  await check('a committed PG stage with a lost response reconciles the same prepare and business IDs', async () => {
    const item = await fresh(); await publication.bind(user, item.intent.intentId, item.reference);
    dropStage = true; const lost = await publication.prepare(user, item.intent.intentId); assert.equal(lost.status, 'UNKNOWN');
    const recovered = await publication.reconcile(user, item.intent.intentId);
    assert.equal(recovered.observation.status, 'OBSERVED'); assert.equal(recovered.observation.projection.prepareId, lost.intent.prepareId);
    assert.equal(recovered.observation.projection.intentId, item.intent.intentId);
    assert.equal((await database.admin.query('SELECT count(*)::int n FROM hub.publication_projections WHERE intent_id=$1', [item.intent.intentId])).rows[0].n, 1);
  });
  await check('NULL prepare or digest cannot activate a hidden projection through the SQL capability', async () => {
    const current = await publication.lookup(user, main.intent.intentId);
    for (const [prepare, expectedDigest] of [[null, current.projectionDigest], [current.prepareId, null]]) {
      const response = (await runtime.db.identity.query('SELECT hub.publication_activate($1,$2,$3,$4,$5,$6,$7) result', [owner, sessionId, 1, generation, current.intentId, prepare, expectedDigest])).rows[0].result;
      assert.equal(response.status, 'REJECTED');
      assert.equal((await publication.reconcile(user, current.intentId)).observation.projection.state, 'PREPARED');
    }
  });
  await check('commit and cancellation race to one external terminal with no second visible candidate', async () => {
    for (let index = 0; index < 4; index++) {
      const item = await fresh(); await publication.bind(user, item.intent.intentId, item.reference); await publication.prepare(user, item.intent.intentId);
      await Promise.allSettled([publication.commit(user, item.intent.intentId), publication.cancel(user, item.intent.intentId)]);
      const final = await publication.lookup(user, item.intent.intentId); assert.ok(['COMMITTED', 'CANCELLED'].includes(final.state));
      if (final.state === 'CANCELLED') await assert.rejects(() => publication.activate(user, item.intent.intentId), error => error.code === 'ASSET_NOT_COMMITTED');
      else assert.equal((await publication.activate(user, item.intent.intentId)).status, 'VISIBLE');
      await assert.rejects(() => publication.bind(user, item.intent.intentId, { ...item.reference, versionId: 'late-different-version' }));
      assert.equal((await publication.lookup(user, item.intent.intentId)).reference.versionId, item.reference.versionId);
    }
  });
  await check('a still-open PG transaction stays unknown while cancellation can win independently', async () => {
    const item = await fresh(); await publication.bind(user, item.intent.intentId, item.reference);
    const prepared = await clients.business.call('asset.prepare', { ...scope, intentId: item.intent.intentId });
    const { projectionBinding } = await import('../packages/recovery-witness/asset-publication.mjs');
    const connection = await runtime.db.identity.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT hub.publication_stage($1,$2,$3,$4,$5,$6,$7,$8)', [owner, sessionId, 1, generation, prepared.intentId, prepared.prepareId, prepared.projectionDigest, projectionBinding(prepared)]);
      assert.equal((await publication.commit(user, item.intent.intentId)).status, 'UNKNOWN_PROJECTION');
      assert.equal((await publication.cancel(user, item.intent.intentId)).state, 'CANCELLED');
      await connection.query('COMMIT');
    } finally { await connection.query('ROLLBACK').catch(() => {}); connection.release(); }
    const state = await publication.reconcile(user, item.intent.intentId); assert.equal(state.observation.projection.state, 'PREPARED');
    await assert.rejects(() => publication.activate(user, item.intent.intentId), error => error.code === 'ASSET_NOT_COMMITTED');
  });
  await check('activation response loss and stale PG visible flags do not substitute for the current decision', async () => {
    await publication.commit(user, main.intent.intentId); dropActivate = true;
    assert.equal((await publication.activate(user, main.intent.intentId)).status, 'UNKNOWN_PROJECTION');
    const visible = await publication.visible(user, main.intent.intentId); assert.equal(visible.state, 'COMMITTED');
    const cancelled = await fresh(); await publication.bind(user, cancelled.intent.intentId, cancelled.reference); await publication.prepare(user, cancelled.intent.intentId); await publication.cancel(user, cancelled.intent.intentId);
    await database.admin.query("UPDATE hub.publication_projections SET state='VISIBLE' WHERE intent_id=$1", [cancelled.intent.intentId]);
    await assert.rejects(() => publication.visible(user, cancelled.intent.intentId), error => error.code === 'ASSET_NOT_COMMITTED');
  });
  await check('real HTTPS chunk decisions deliver one exact object and replay returns no new release', async () => {
    const spool = join(root, 'spool'); await mkdir(spool);
    const consumed = [];
    const wire = { call(action, body, commandId) { if (action === 'asset.read.consume') consumed.push({ action, body, commandId }); return clients.gateway.call(action, body, commandId); } };
    gateway = createPublicationGateway({ realm, owner, principalId: 'target', witness: wire, store, region: storage.region, spoolDirectory: spool, rootTrust: security.configs.witness.rootTrust, publication: id => publication.visible(user, id) });
    await clients.decision.call('asset.gateway.admit', { ...gateway.identity(), serviceEpoch: (await publication.lookup(user, main.intent.intentId)).serviceEpoch, gatewayNotAfterMs: Date.now() + 600000 });
    await gateway.open(); const delivered = [];
    const output = await gateway.release(main.intent.intentId, { write: async block => delivered.push(Buffer.from(block.bytes)) });
    assert.equal(Buffer.concat(delivered).equals(payload), true); assert.equal(output.size, payload.length);
    const replay = await clients.gateway.call('asset.read.consume', { ...scope, intentId: main.intent.intentId, readId: output.readId, incarnation: gateway.identity().incarnation,
      serviceEpoch: 1, referenceDigest: digest(main.reference), sequence: 0, offset: 0, length: 65536 });
    assert.equal(replay.release, false);
    assert.equal((await clients.gateway.call(consumed[0].action, consumed[0].body, consumed[0].commandId)).release, false);
  });
  await check('restoring a real PG prepared snapshot cannot roll back the independent publication decision', async () => {
    await database.admin.query('TRUNCATE hub.publication_projections');
    await pgTool('pg_restore', ['--data-only', '--exit-on-error', '--single-transaction', pgSnapshot]);
    assert.equal((await publication.lookup(user, main.intent.intentId)).state, 'COMMITTED');
    await assert.rejects(() => publication.visible(user, main.intent.intentId), error => error.code === 'ASSET_PROJECTION_UNAVAILABLE');
    assert.equal((await publication.activate(user, main.intent.intentId)).status, 'VISIBLE');
    assert.equal((await database.admin.query('SELECT count(*)::int n FROM hub.publication_projections')).rows[0].n, 1);
  });
  await check('a restored old Witness database refuses reads and mutations until independent anchor history is recovered', async () => {
    const snapshot = join(root, 'witness-before.sqlite');
    if (security.cloud) await security.snapshot(); else await backup(security.witness.db, snapshot);
    const late = await fresh(); await publication.bind(user, late.intent.intentId, late.reference); await publication.prepare(user, late.intent.intentId); await publication.cancel(user, late.intent.intentId);
    if (security.cloud) await security.restore();
    else {
      await security.stopWitness();
      const old = new DatabaseSync(snapshot), target = new DatabaseSync(security.paths.witnessDb);
      try { target.exec('BEGIN IMMEDIATE;DELETE FROM anchor_acceptances;DELETE FROM batches;DELETE FROM nonces;'); const insert = target.prepare('INSERT INTO batches VALUES(?,?,?,?,?,?)'); for (const row of old.prepare('SELECT * FROM batches ORDER BY seq').all()) insert.run(row.seq,row.previous_hash,row.row_hash,row.command_key,row.request_hash,row.payload); const receipts = target.prepare('INSERT INTO anchor_acceptances VALUES(?,?,?,?)'); for (const row of old.prepare('SELECT * FROM anchor_acceptances ORDER BY seq').all()) receipts.run(row.seq,row.batch_hash,row.envelopeJSON,row.accepted_ms); target.exec('COMMIT'); }
      finally { target.close(); old.close(); }
      await security.startWitness();
    }
    await assert.rejects(() => publication.lookup(user, main.intent.intentId), error => error.code === 'WITNESS_BEHIND_TRUSTED_ANCHOR');
    await clients.decision.call('recover-witness', {});
    assert.equal((await publication.lookup(user, late.intent.intentId)).state, 'CANCELLED');
    await assert.rejects(() => gateway.release(main.intent.intentId, { write: async () => assert.fail('old gateway must not emit') }));
    assert.equal((await publication.lookup(user, main.intent.intentId)).state, 'COMMITTED');
  });
  await check('a missing exact payload preserves its committed root without falling back to a newer version', async () => {
    objects.delete(main.reference.key + '#' + main.reference.versionId);
    const newer = { ...main.reference, versionId: 'fixture-newer-version' };
    objects.set(newer.key + '#' + newer.versionId, { bytes: payload, metadata: { versionId: newer.versionId, sha256: newer.sha256, contentLength: newer.size, encryption: 'AES256' } });
    await assert.rejects(() => publication.activate(user, main.intent.intentId), error => error.code === 'ASSET_OBJECT_UNAVAILABLE');
    const final = await publication.lookup(user, main.intent.intentId); assert.equal(final.state, 'COMMITTED'); assert.equal(final.reference.versionId, main.reference.versionId);
  });
} finally {
  await gateway?.close(); await security?.close(); await runtime?.close(); await database?.stop();
  await writeFile(join(task, process.env.DULI_S42_CLOUD === '1' ? 'evidence/publication-cloud-postgres.json' : 'evidence/publication-postgres.json'), JSON.stringify({ status: results.some(item => item.status === 'FAIL') ? 'FAIL' : 'PASS', runId, objectSource: 'CONTROLLED_SYNTHETIC_OBJECT_STREAM', witnessTopology: process.env.DULI_S42_CLOUD === '1' ? 'Windows anchor and Ubuntu witness over pinned HTTPS' : 'same-host logical HTTPS services', results }, null, 2));
}
