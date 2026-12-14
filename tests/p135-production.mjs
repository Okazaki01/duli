// Run from the workspace root: node --import tsx tests/p135-production.mjs
// All databases, the synthetic vault, and the API build belong to this run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { LocalCoordinator } from '../apps/zhiheng/server/modules/assets/coordinator.ts';
import { Scheduler } from '../packages/scheduler/src/engine.ts';
import { pgStore } from '../packages/scheduler/src/stores.ts';
import { freePort, startDatabase } from '../scripts/database-runtime.mjs';

const runId = `${Date.now()}-${randomUUID()}`;
const taskRoot = resolve('work/tasks/duli-p135');
const root = join(taskRoot, 'tmp', `production-${runId}`);
const evidence = join(taskRoot, 'evidence', `production-${runId}.json`);
const sourceFiles = [
  'tests/p135-production.mjs', 'scripts/duli-scheduler.mjs',
  'packages/scheduler/worker.mjs', 'packages/scheduler/src/engine.ts',
  'packages/scheduler/src/stores.ts', 'packages/scheduler/src/sqlite-schema.ts',
  'packages/scheduler/src/dispatch.ts', 'services/api/migrations/013_worker_scheduling.sql',
  'services/api/src/main.ts', 'services/api/src/hub/router.ts',
  'apps/zhiheng/server/modules/assets/local.ts',
];
const digest = (value) => createHash('sha256').update(value).digest('hex');
const summaryDigest = (input) => digest(JSON.stringify({ characters: [...input].length, bytes: Buffer.byteLength(input) }));
const cases = [];
const notes = [];
const originalEnv = { ...process.env };
const safeEnv = Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'LOCALAPPDATA']
  .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
let runtime;
let coordinator;
let application;
let cloudPool;
let local;
let cloud;
let users;
let origin;
let hashesBefore;

function sanitize(error) {
  return String(error?.stack || error)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, '[redacted database URL]')
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]');
}

async function sourceHashes() {
  return Object.fromEntries(await Promise.all(sourceFiles.map(async (path) => [path, digest(await readFile(path))])));
}

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    cases.push({ name, status: 'passed', durationMs: Date.now() - started, detail });
    console.log(`PASS ${name}`);
  } catch (error) {
    cases.push({ name, status: 'failed', durationMs: Date.now() - started, error: sanitize(error) });
    console.error(`FAIL ${name}: ${sanitize(error)}`);
  }
}

async function program(args, env, timeoutMs = 45000) {
  const child = spawn(process.execPath, args, { cwd: resolve('.'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const exit = await new Promise((yes, no) => {
    child.once('error', no);
    child.once('close', (code, signal) => yes({ code, signal }));
  }).finally(() => clearTimeout(timer));
  if (exit.code !== 0) throw new Error(`Child process exited ${exit.code ?? exit.signal}: ${sanitize(stderr).slice(-3500)}`);
  return { pid: child.pid, stdout, stderr };
}

async function cli(mode, args, extra = {}) {
  const env = mode === 'local'
    ? { ...safeEnv, DULI_SCHED_DATA: local.dataDir, CPA_VAULT_KEY: local.vault.toString('base64'), ...extra }
    : { ...safeEnv, SCHEDULER_DATABASE_URL: runtime.env.SCHEDULER_DATABASE_URL, DULI_SCHED_OWNER: cloud.owner, ...extra };
  const result = await program(['--import', 'tsx', 'scripts/duli-scheduler.mjs', mode, ...args], env);
  const lines = result.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  return { pid: result.pid, lines };
}

async function cliJob(mode, capability, input, slot = 1) {
  const id = randomUUID();
  const env = { DULI_SCHED_SLOT: String(slot) };
  const enqueued = await cli(mode, ['enqueue', id, capability, input], env);
  assert.equal(enqueued.lines[0].taskId, id);
  const run = await cli(mode, ['run', capability, '--once'], env);
  const worker = run.lines.find((line) => Number.isInteger(line.pid));
  const finished = run.lines.find((line) => Number.isInteger(line.processed));
  assert.ok(worker && finished, 'CLI must report the real Worker and its completion');
  assert.notEqual(worker.pid, run.pid, 'Worker must be a child of the CLI process');
  assert.equal(finished.processed, 1);
  const inspected = (await cli(mode, ['inspect', id], env)).lines[0];
  const expected = capability === 'verify' ? digest(input) : summaryDigest(input);
  assert.equal(inspected.taskId, id);
  assert.equal(inspected.status, 'SUCCEEDED');
  assert.equal(inspected.result, expected);
  return { taskId: id, cliPid: run.pid, workerPid: worker.pid, processed: finished.processed, sha256: inspected.result };
}

function sqliteRead(path, fn) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}

async function setupLocal() {
  const dataDir = join(root, 'local');
  const hubDir = join(dataDir, 'hub');
  await mkdir(hubDir, { recursive: true });
  const vault = randomBytes(32);
  coordinator = new LocalCoordinator(hubDir, vault);
  const call = async (method, url, json, bytes) => coordinator.call({ method, url, json, bytes });
  await call('GET', '/formats');
  const content = Buffer.from('Synthetic P1.2 local asset — untouched by scheduler upgrade');
  const imported = (await call('POST', '/imports', {
    operationId: randomUUID(), filename: 'synthetic-p135.txt', size: content.length,
    sha256: digest(content), name: 'P1.2 synthetic retained asset', category: 'document', sourceType: 'private',
  })).json;
  await call('PUT', `/imports/${imported.id}/parts/1`, undefined, content);
  const saved = (await call('POST', `/imports/${imported.id}/finish`, {})).json;
  assert.deepEqual((await call('GET', `/versions/${saved.versionId}/read?part=1`)).bytes, content);
  const dbPath = join(hubDir, 'hub.db');
  const before = sqliteRead(dbPath, (db) => ({
    userVersion: Number(db.prepare('PRAGMA user_version').get().user_version),
    schemaExists: Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sched_tasks'").get()),
    meta: db.prepare("SELECT k,v FROM meta WHERE k IN ('owner','recoveryGeneration') ORDER BY k").all(),
    version: db.prepare('SELECT * FROM versions WHERE id=?').get(saved.versionId),
    asset: db.prepare('SELECT * FROM assets WHERE id=?').get(saved.assetId),
  }));
  assert.equal(before.userVersion, 1);
  assert.equal(before.schemaExists, false);
  const identity = (await coordinator.call({ trustedScheduler: true, method: 'GET', url: '/internal-scheduler-identity' })).json;
  assert.equal(sqliteRead(dbPath, (db) => Number(db.prepare('PRAGMA user_version').get().user_version)), 1, 'identity read must not migrate');
  local = { dataDir, hubDir, dbPath, vault, content, saved, before, identity };
  return { userVersion: before.userVersion, preexistingAsset: saved.assetId, identityReadLeftSchemaAtV1: true };
}

async function localMigrationAndCli() {
  const verifyInput = 'verify local ✦ 真实旧库';
  const summaryInput = '摘要 A😀汉';
  const verify = await cliJob('local', 'verify', verifyInput);
  const summarize = await cliJob('local', 'summarize', summaryInput);
  const snapshots = (await readdir(local.hubDir)).filter((name) => /^pre-scheduler-v1-[a-f0-9-]+\.db$/.test(name));
  assert.equal(snapshots.length, 1);
  const snapshot = sqliteRead(join(local.hubDir, snapshots[0]), (db) => ({
    integrity: db.prepare('PRAGMA quick_check').get().quick_check,
    userVersion: Number(db.prepare('PRAGMA user_version').get().user_version),
    schemaExists: Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sched_tasks'").get()),
    meta: db.prepare("SELECT k,v FROM meta WHERE k IN ('owner','recoveryGeneration') ORDER BY k").all(),
    version: db.prepare('SELECT * FROM versions WHERE id=?').get(local.saved.versionId),
    asset: db.prepare('SELECT * FROM assets WHERE id=?').get(local.saved.assetId),
  }));
  assert.equal(snapshot.integrity, 'ok');
  assert.equal(snapshot.userVersion, 1);
  assert.equal(snapshot.schemaExists, false);
  assert.deepEqual(snapshot.meta, local.before.meta);
  assert.deepEqual(snapshot.version, local.before.version);
  assert.deepEqual(snapshot.asset, local.before.asset);
  const after = sqliteRead(local.dbPath, (db) => ({
    userVersion: Number(db.prepare('PRAGMA user_version').get().user_version),
    schemaVersion: Number(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version),
    version: db.prepare('SELECT * FROM versions WHERE id=?').get(local.saved.versionId),
    asset: db.prepare('SELECT * FROM assets WHERE id=?').get(local.saved.assetId),
  }));
  assert.equal(after.userVersion, 2);
  assert.equal(after.schemaVersion, 2);
  assert.deepEqual(after.version, local.before.version);
  assert.deepEqual(after.asset, local.before.asset);
  assert.deepEqual((await coordinator.call({ method: 'GET', url: `/versions/${local.saved.versionId}/read?part=1` })).bytes, local.content);
  return { verify, summarize, snapshot: snapshots[0], snapshotVersion: 1, upgradedVersion: 2, assetBytesPreserved: true };
}

async function createCloudOwner() {
  const owner = randomUUID();
  await runtime.admin.query('INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)',
    [owner, `${owner}@production-p135.invalid`, 'P135 synthetic', 'not-a-login']);
  return owner;
}

async function setupCloud() {
  const owner = await createCloudOwner();
  const authority = (await runtime.admin.query('SELECT id FROM hub.instance')).rows[0].id;
  cloud = { owner, authority };
  cloudPool = new pg.Pool({ connectionString: runtime.env.SCHEDULER_DATABASE_URL, max: 3 });
  const actualRole = (await cloudPool.query('SELECT current_user AS role')).rows[0].role;
  assert.equal(actualRole, 'cpa_scheduler');
  cloud.scheduler = new Scheduler(pgStore(cloudPool), { authority, mode: 'cloud' });
  return { schedulerRole: actualRole };
}

async function cloudCli() {
  const verify = await cliJob('cloud', 'verify', 'cloud verify 字符');
  const summarize = await cliJob('cloud', 'summarize', 'cloud 摘要😀');
  return { verify, summarize, role: 'cpa_scheduler' };
}

async function unprivilegedRoles() {
  const tables = ['sched_head', 'sched_workers', 'sched_tasks', 'sched_executions', 'sched_events'];
  const matrix = [];
  for (const [role, envKey] of [
    ['cpa_worker', 'WORKER_DATABASE_URL'], ['cpa_app', 'APP_DATABASE_URL'], ['cpa_identity', 'IDENTITY_DATABASE_URL'],
  ]) {
    const client = new pg.Client({ connectionString: runtime.env[envKey] });
    await client.connect();
    try {
      assert.equal((await client.query('SELECT current_user AS role')).rows[0].role, role);
      for (const table of tables) {
        for (const command of [
          `SELECT * FROM hub.${table} LIMIT 1`,
          `INSERT INTO hub.${table} DEFAULT VALUES`,
          `UPDATE hub.${table} SET ${table === 'sched_head' ? 'last_ms' : table === 'sched_events' ? 'kind' : table === 'sched_workers' ? 'enabled' : 'status'} = ${table === 'sched_head' ? 'last_ms' : table === 'sched_events' ? 'kind' : table === 'sched_workers' ? 'enabled' : 'status'} WHERE false`,
          `DELETE FROM hub.${table} WHERE false`,
        ]) {
          await assert.rejects(client.query(command), (error) => error.code === '42501');
        }
      }
      matrix.push({ role, tables: tables.length, deniedReadWriteStatements: tables.length * 4 });
    } finally { await client.end(); }
  }
  return { matrix, positiveControl: (await cloudPool.query('SELECT current_user AS role FROM hub.sched_tasks LIMIT 1')).rows[0]?.role ?? 'cpa_scheduler' };
}

async function registryHistory(mode) {
  if (mode === 'local') {
    const db = new DatabaseSync(local.dbPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      const put = db.prepare('INSERT INTO sched_workers(id,owner_id,caps,auth_rev,enabled) VALUES(?,?,?,?,0)');
      for (let i = 0; i < 1024; i++) put.run(randomUUID(), local.identity.authority, '["verify"]', 1);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
  } else {
    await runtime.admin.query("INSERT INTO hub.sched_workers(id,owner_id,caps,auth_rev,enabled) SELECT gen_random_uuid()::text,$1,'[\"verify\"]',1,0 FROM generate_series(1,1024)", [cloud.owner]);
  }
  const count = mode === 'local'
    ? Number(sqliteRead(local.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM sched_workers WHERE enabled=0 AND owner_id=?').get(local.identity.authority).n))
    : Number((await runtime.admin.query('SELECT count(*) AS n FROM hub.sched_workers WHERE enabled=0 AND owner_id=$1', [cloud.owner])).rows[0].n);
  assert.ok(count >= 1024);
  const job = await cliJob(mode, 'verify', `${mode} registry quota`, 7);
  return { disabledHistoryBeforeRun: count, newlyEnrolledWorkerProcessedJob: job.processed, workerPid: job.workerPid };
}

async function taskGrantFence(mode) {
  const owner = mode === 'local' ? local.identity.authority : cloud.owner;
  const invoke = mode === 'local'
    ? async (op, ...args) => (await coordinator.call({ trustedScheduler: true, generation: local.identity.generation, method: 'POST', url: '/internal-scheduler', json: { op, args } })).json
    : (op, ...args) => cloud.scheduler[op](...args);
  const id = randomUUID();
  const aId = randomUUID();
  const bId = randomUUID();
  const aKey = await invoke('authorize', aId, owner, ['verify']);
  const bKey = await invoke('authorize', bId, owner, ['verify']);
  const a = await invoke('register', aId, aKey);
  const b = await invoke('register', bId, bKey);
  await invoke('enqueue', owner, id, 'verify', 'grant fixture');
  const first = await invoke('claim', a);
  assert.equal(first?.taskId, id);
  await invoke('grantTask', owner, id, false);
  await assert.rejects(invoke('validate', a, first));
  await assert.rejects(invoke('renew', a, first));
  await assert.rejects(invoke('complete', a, first, digest('revoked task')));
  await invoke('grantTask', owner, id, true);
  await invoke('beat', a); // The worker remains authorized and online.
  assert.equal((await invoke('health', aId)).online, true);
  await assert.rejects(invoke('validate', a, first));
  await assert.rejects(invoke('complete', a, first, digest('old after task reauthorization')));
  const second = await invoke('claim', b);
  assert.equal(second?.taskId, id);
  assert.ok(second.epoch > first.epoch);
  await invoke('complete', b, second, digest(`${mode} task reauthorized`));
  assert.equal((await invoke('inspect', owner, id)).result, digest(`${mode} task reauthorized`));
  return { workerStillOnline: true, oldEpoch: first.epoch, newEpoch: second.epoch, oldTaskTicketRejectedAfterReauthorization: true };
}

async function startRealApi() {
  const build = join(root, 'server');
  await program(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.server.json', '--outDir', build], safeEnv, 90000);
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  Object.assign(process.env, runtime.env, { PUBLIC_ORIGIN: origin, DISABLE_WORKER: '1', NODE_ENV: 'test' });
  for (const key of ['DULI_S3_ENDPOINT', 'DULI_S3_BUCKET', 'DULI_S3_ACCESS_KEY_ID', 'DULI_S3_SECRET_ACCESS_KEY']) delete process.env[key];
  const require = createRequire(import.meta.url);
  const { createApplication } = require(join(build, 'services/api/src/main.js'));
  application = await createApplication();
  await application.app.listen(port, '127.0.0.1');
  async function register(label) {
    const response = await fetch(`${origin}/api/v1/auth/register`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `${randomUUID()}@p135.invalid`, displayName: label, password: `Synthetic-${randomUUID()}` }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return { body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  users = [await register('Test A'), await register('Test B')];
  assert.notEqual(users[0].body.user.id, users[1].body.user.id);
  return { endpoint: origin, accountCount: users.length, authentication: 'real registration and session cookies' };
}

async function accountApi() {
  const [a, b] = users;
  const id = randomUUID();
  const input = 'HTTP account job 😀';
  async function request(user, path, method = 'GET', body) {
    const response = await fetch(`${origin}/api/v2/hub${path}`, {
      method,
      headers: { Origin: origin, Cookie: user.cookie, 'X-CSRF-Token': user.body.csrfToken, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }
  const created = await request(a, '/scheduling/jobs', 'POST', { taskId: id, capability: 'verify', input });
  assert.equal(created.status, 200);
  assert.equal(created.body.taskId, id);
  const own = await request(a, `/scheduling/jobs/${id}`);
  assert.equal(own.status, 200);
  assert.equal(own.body.status, 'QUEUED');
  const other = await request(b, `/scheduling/jobs/${id}`);
  assert.equal(other.status, 404);
  const attemptedOverwrite = await request(b, '/scheduling/jobs', 'POST', { taskId: id, capability: 'verify', input: 'cross-account alteration' });
  assert.equal(attemptedOverwrite.status,409);
  const run = await program(['--import', 'tsx', 'scripts/duli-scheduler.mjs', 'cloud', 'run', 'verify', '--once'],
    { ...safeEnv, SCHEDULER_DATABASE_URL: runtime.env.SCHEDULER_DATABASE_URL, DULI_SCHED_OWNER: a.body.user.id });
  const lines = run.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines.find((line) => line.processed !== undefined)?.processed, 1);
  const finished = await request(a, `/scheduling/jobs/${id}`);
  assert.equal(finished.status, 200);
  assert.equal(finished.body.status, 'SUCCEEDED');
  assert.equal(finished.body.result, digest(input));
  assert.equal((await request(b, `/scheduling/jobs/${id}`)).status, 404);
  return { postStatus: created.status, ownerGetBefore: own.status, otherGet: other.status, crossOwnerPost: attemptedOverwrite.status, ownerGetAfter: finished.status, sha256: finished.body.result };
}

await mkdir(root, { recursive: true });
await mkdir(join(taskRoot, 'evidence'), { recursive: true });
try {
  hashesBefore = await sourceHashes();
  await check('LocalHub v1 fixture and synthetic vault', setupLocal);
  await check('Local CLI and real Worker: lazy v1 upgrade, snapshot, preserved data, two SHA results', localMigrationAndCli);
  runtime = await startDatabase({ directory: join(root, 'database') });
  await check('Cloud trusted scheduler role setup', setupCloud);
  await check('Cloud CLI and real Worker: verify and summarize SHA results', cloudCli);
  await check('Worker, app, and identity PostgreSQL roles cannot directly read or write scheduler tables', unprivilegedRoles);
  await check('Local 1024 disabled worker records do not block new CLI execution', () => registryHistory('local'));
  await check('Cloud 1024 disabled worker records do not block new CLI execution', () => registryHistory('cloud'));
  await check('Local task authorization revoke and regrant fence the old ticket', () => taskGrantFence('local'));
  await check('Cloud task authorization revoke and regrant fence the old ticket', () => taskGrantFence('cloud'));
  await check('Start real account application and register two users', startRealApi);
  await check('Account scheduling HTTP create and inspect deny cross-user access', accountApi);
} catch (error) {
  cases.push({ name: 'test environment setup', status: 'failed', error: sanitize(error) });
  console.error(`FAIL test environment setup: ${sanitize(error)}`);
} finally {
  if (application) await application.close().catch((error) => notes.push(`API cleanup: ${sanitize(error)}`));
  if (cloudPool) await cloudPool.end().catch((error) => notes.push(`Scheduler pool cleanup: ${sanitize(error)}`));
  if (runtime) await runtime.stop().catch((error) => notes.push(`PostgreSQL cleanup: ${sanitize(error)}`));
  if (coordinator) await coordinator.close().catch((error) => notes.push(`Local coordinator cleanup: ${sanitize(error)}`));
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  const hashesAfter = await sourceHashes().catch((error) => { notes.push(`Source hashes: ${sanitize(error)}`); return null; });
  if (hashesBefore && JSON.stringify(hashesBefore) !== JSON.stringify(hashesAfter)) notes.push('Source files changed during the run; repeat on a stable version.');
  const report = {
    date: new Date().toISOString(), runId, command: 'node --import tsx tests/p135-production.mjs',
    node: process.version, platform: process.platform,
    isolation: 'synthetic local vault and LocalHub; isolated PostgreSQL and role credentials; loopback HTTP',
    sourceSha256AtStart: hashesBefore, sourceSha256AtEnd: hashesAfter, cases, notes,
  };
  await writeFile(evidence, JSON.stringify(report, null, 2));
  const failed = cases.filter((item) => item.status === 'failed').length;
  console.log(`P1.3.5 production: ${cases.length - failed} passed, ${failed} failed; evidence ${evidence}`);
  if (failed || notes.length) process.exitCode = 1;
}
