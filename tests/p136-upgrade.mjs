// Run with: node --import tsx tests/p136-upgrade.mjs
// Exercises the v2->v3 upgrade and restore high-water rules in private test stores.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { schedulerSchemaV2 } from '../packages/scheduler/src/sqlite-schema.ts';
import { controlDigest, upgradeControl } from '../packages/scheduler/src/control-schema.ts';
import { preserveLiveScheduler } from '../scripts/preserve-live-scheduler.mjs';
import { startDatabase } from '../scripts/database-runtime.mjs';

const root = resolve('work/tasks/duli-p136');
const runRoot = join(root, 'tmp', `upgrade-${randomUUID()}`);
const evidenceDir = join(root, 'evidence');
await mkdir(runRoot, { recursive: true });
await mkdir(evidenceDir, { recursive: true });
const facts = [];
const pgRuntimeDir = join(runRoot, 'postgres');
const v2Digest = createHash('sha256').update(schedulerSchemaV2).digest('hex');
const now = Date.now();

function seedSQLiteV2(path, ids = {}) {
  const authority = ids.authority ?? randomUUID();
  const workerId = ids.workerId ?? randomUUID();
  const taskId = ids.taskId ?? randomUUID();
  const executionId = ids.executionId ?? randomUUID();
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)');
  const meta = db.prepare('INSERT INTO meta(k,v) VALUES(?,?)');
  meta.run('owner', authority); meta.run('recoveryGeneration', randomUUID());
  db.exec(schedulerSchemaV2);
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL)');
  db.prepare('INSERT INTO schema_migrations(version,sha256) VALUES(2,?)').run(v2Digest);
  db.exec('PRAGMA user_version=2');
  db.prepare(`INSERT INTO sched_workers(id,owner_id,caps,auth_rev,enabled,enrol_until,enrol_gen,enrol_hash,session_hash,session_gen,heartbeat_until,last_beat)
    VALUES(?,?,?,2,1,0,NULL,NULL,?,(SELECT v FROM meta WHERE k='recoveryGeneration'),?,?)`)
    .run(workerId, authority, JSON.stringify(['verify']), 'a'.repeat(64), now + 60000, now);
  db.prepare(`INSERT INTO sched_tasks(id,owner_id,cap,input_text,priority,status,revision,seq,epoch,attempt,grant_rev,enabled,created_ms,deadline_ms,current_id,result_hash,request_hash)
    VALUES(?,?,'verify','preserved v2 input',3,'RUNNING',7,4,1,1,1,1,?,?,?,NULL,?)`)
    .run(taskId, authority, now - 1000, now + 3600000, executionId, 'b'.repeat(64));
  db.prepare(`INSERT INTO sched_executions(id,task_id,worker_id,epoch,attempt,generation,auth_rev,grant_rev,session_hash,token_hash,status,started_ms,lease_until,ended_ms)
    VALUES(?,?,?,?,1,(SELECT v FROM meta WHERE k='recoveryGeneration'),2,1,?,?,'ACTIVE',?,?,NULL)`)
    .run(executionId, taskId, workerId, 1, 'a'.repeat(64), 'c'.repeat(64), now - 500, now + 30000);
  db.prepare('INSERT INTO sched_events(task_id,seq,kind,revision,at_ms,execution_id) VALUES(?,4,\'TASK_STARTED\',7,?,?)').run(taskId, now - 500, executionId);
  db.prepare('INSERT INTO sched_registry_events(id,worker_id,kind,auth_rev,generation,at_ms) VALUES(?,?,\'AUTHORIZED\',2,(SELECT v FROM meta WHERE k=\'recoveryGeneration\'),?)').run(randomUUID(), workerId, now - 1000);
  return { db, authority, workerId, taskId, executionId };
}

function seedSQLiteTerminalV2(path, ids) {
  const seeded = seedSQLiteV2(path, ids);
  const { db, taskId, executionId } = seeded;
  db.prepare("UPDATE sched_executions SET status='SUCCEEDED',ended_ms=? WHERE id=?").run(now, executionId);
  db.prepare("UPDATE sched_tasks SET status='SUCCEEDED',current_id=?,result_hash=?,revision=8,seq=5 WHERE id=?").run(executionId, 'd'.repeat(64), taskId);
  db.prepare("INSERT INTO sched_events(task_id,seq,kind,revision,at_ms,execution_id) VALUES(?,5,'TASK_SUCCEEDED',8,?,?)").run(taskId, now, executionId);
  return seeded;
}

function inspectV2(db, taskId, execId) {
  const taskSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sched_tasks'").get().sql;
  assert.doesNotMatch(taskSql, /'PAUSED'/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(db.prepare('SELECT sha256 FROM schema_migrations WHERE version=2').get().sha256, v2Digest);
  assert.equal(db.prepare('SELECT id,status,revision,seq,current_id FROM sched_tasks WHERE id=?').get(taskId).status, 'RUNNING');
  assert.equal(db.prepare('SELECT status FROM sched_executions WHERE id=?').get(execId).status, 'ACTIVE');
  assert.equal(db.prepare('SELECT kind,revision,execution_id FROM sched_events WHERE task_id=? ORDER BY seq DESC LIMIT 1').get(taskId).kind, 'TASK_STARTED');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

function verifySQLiteUpgrade() {
  const path = join(runRoot, 'sqlite-v2-to-v3.sqlite');
  const seed = seedSQLiteV2(path);
  const before = {
    task: seed.db.prepare('SELECT * FROM sched_tasks WHERE id=?').get(seed.taskId),
    execution: seed.db.prepare('SELECT * FROM sched_executions WHERE id=?').get(seed.executionId),
    events: seed.db.prepare('SELECT * FROM sched_events WHERE task_id=? ORDER BY seq').all(seed.taskId),
    registry: seed.db.prepare('SELECT * FROM sched_registry_events WHERE worker_id=?').all(seed.workerId),
  };
  upgradeControl(seed.db);
  assert.equal(Number(seed.db.prepare('PRAGMA user_version').get().user_version), 3);
  assert.equal(seed.db.prepare('SELECT sha256 FROM schema_migrations WHERE version=3').get().sha256, controlDigest);
  assert.deepEqual(seed.db.prepare('SELECT * FROM sched_tasks WHERE id=?').get(seed.taskId), before.task);
  assert.deepEqual(seed.db.prepare('SELECT * FROM sched_executions WHERE id=?').get(seed.executionId), before.execution);
  assert.deepEqual(seed.db.prepare('SELECT * FROM sched_events WHERE task_id=? ORDER BY seq').all(seed.taskId), before.events);
  assert.deepEqual(seed.db.prepare('SELECT * FROM sched_registry_events WHERE worker_id=?').all(seed.workerId), before.registry);
  const fk = seed.db.prepare('PRAGMA foreign_key_check').all(); assert.deepEqual(fk, []);
  for (const table of ['sched_controls', 'sched_effects', 'sched_runtime', 'sched_policies']) assert.ok(seed.db.prepare(`PRAGMA foreign_key_list(${table})`).all().length > 0, `${table} foreign key exists`);
  const result = { userVersion: 3, summaryMatches: true, preserved: { task: true, execution: true, events: before.events.length, registryEvents: before.registry.length }, foreignKeyViolations: fk.length };
  seed.db.close();
  facts.push({ case: 'sqlite-v2-to-v3-preserves-history-and-foreign-keys', status: 'passed', result });
}

function verifySQLiteFaultRollback(kind) {
  const path = join(runRoot, `sqlite-${kind}-fault.sqlite`);
  const seed = seedSQLiteV2(path);
  if (kind === 'ddl') {
    // Collide at the third new table after the task-table rewrite and first v3 tables.
    seed.db.exec('CREATE TABLE sched_runtime(fault_marker INTEGER)');
  } else {
    seed.db.exec(`CREATE TRIGGER p136_abort_v3_summary BEFORE INSERT ON schema_migrations WHEN NEW.version=3 BEGIN SELECT RAISE(ABORT,'P136_DIGEST_INSERT_INTERRUPTED'); END`);
  }
  assert.throws(() => upgradeControl(seed.db), kind === 'ddl' ? /already exists/i : /P136_DIGEST_INSERT_INTERRUPTED/);
  inspectV2(seed.db, seed.taskId, seed.executionId);
  for (const table of ['sched_tasks_new', 'sched_controls', 'sched_effects', 'sched_policies']) assert.equal(seed.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table), undefined);
  if (kind === 'ddl') seed.db.exec('DROP TABLE sched_runtime'); else seed.db.exec('DROP TRIGGER p136_abort_v3_summary');
  assert.deepEqual(seed.db.prepare('PRAGMA foreign_key_check').all(), []);
  const evidence = { case: `sqlite-${kind}-failure-rolls-back-v2`, status: 'passed', failurePoint: kind === 'ddl' ? 'sched_runtime CREATE after sched_tasks rewrite and controls/effects DDL' : 'schema_migrations v3 digest insert after all v3 DDL', after: { userVersion: 2, v2ChecksumIntact: true, v3TablesRolledBack: true, taskAndExecutionPreserved: true, foreignKeyViolations: 0 } };
  facts.push(evidence); seed.db.close();
}

async function applyMigrationsThrough013(client) {
  await client.query('SELECT pg_advisory_lock(20261102)');
  try {
    await client.query('CREATE TABLE IF NOT EXISTS public.schema_migrations(version text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    const dir = resolve('services/api/migrations');
    const names = (await readdir(dir)).filter((name) => /^0(?:0[1-9]|1[0-3])_.*\.sql$/.test(name)).sort();
    assert.equal(names.length, 13, 'exactly 001-013 are selected');
    for (const name of names) {
      const sql = await readFile(join(dir, name), 'utf8');
      const digest = createHash('sha256').update(sql).digest('hex');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations(version,sha256) VALUES($1,$2)', [name, digest]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
    }
    return names;
  } finally { await client.query('SELECT pg_advisory_unlock(20261102)'); }
}

async function verifyPostgresUpgrade() {
  const runtime = await startDatabase({ directory: pgRuntimeDir });
  const dbName = `p136_upgrade_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let target, roleClients = [];
  try {
    await runtime.admin.query(`CREATE DATABASE ${dbName}`);
    const adminParams = runtime.admin.connectionParameters;
    target = new pg.Client({ host: adminParams.host, port: adminParams.port, user: adminParams.user, password: adminParams.password, database: dbName }); await target.connect();
    const applied = await applyMigrationsThrough013(target);
    const pre = await target.query("SELECT count(*)::int n FROM public.schema_migrations WHERE version='014_task_control.sql'");
    assert.equal(pre.rows[0].n, 0);
    const migration14 = await readFile('services/api/migrations/014_task_control.sql', 'utf8');
    const migration14Digest = createHash('sha256').update(migration14).digest('hex');

    const authority = (await target.query('SELECT id FROM hub.instance WHERE singleton=true')).rows[0].id;
    const owner = randomUUID(), worker = randomUUID(), task = randomUUID(), execution = randomUUID();
    await target.query('INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)', [owner, `${owner}@p136-upgrade.invalid`, 'P136 migration fixture', 'test-only-not-a-password']);
    const generation = (await target.query('SELECT generation FROM hub.sched_head WHERE singleton=1')).rows[0].generation;
    const startMs = Date.now();
    await target.query(`INSERT INTO hub.sched_workers(id,owner_id,caps,auth_rev,enabled,enrol_until,session_hash,session_gen,heartbeat_until,last_beat)
      VALUES($1,$2,'["verify"]',4,1,0,$3,$4,$5,$6)`, [worker, owner, 'a'.repeat(64), generation, startMs + 60000, startMs]);
    await target.query(`INSERT INTO hub.sched_tasks(id,owner_id,cap,input_text,priority,status,revision,seq,epoch,attempt,grant_rev,enabled,created_ms,deadline_ms,current_id,result_hash,request_hash)
      VALUES($1,$2,'verify','keep pre-upgrade work',5,'RUNNING',9,6,1,1,1,1,$3,$4,$5,NULL,$6)`, [task, owner, startMs, startMs + 3600000, execution, 'b'.repeat(64)]);
    await target.query(`INSERT INTO hub.sched_executions(id,task_id,worker_id,epoch,attempt,generation,auth_rev,grant_rev,session_hash,token_hash,status,started_ms,lease_until)
      VALUES($1,$2,$3,1,1,$4,4,1,$5,$6,'ACTIVE',$7,$8)`, [execution, task, worker, generation, 'a'.repeat(64), 'c'.repeat(64), startMs, startMs + 30000]);
    await target.query(`INSERT INTO hub.sched_events(task_id,seq,kind,revision,at_ms,execution_id) VALUES($1,6,'TASK_STARTED',9,$2,$3)`, [task, startMs, execution]);
    await target.query(`INSERT INTO hub.sched_registry_events(id,worker_id,kind,auth_rev,generation,at_ms) VALUES($1,$2,'AUTHORIZED',4,$3,$4)`, [randomUUID(), worker, generation, startMs]);
    const oldData = {
      task: (await target.query('SELECT id,status,revision,seq,epoch,attempt,current_id FROM hub.sched_tasks WHERE id=$1', [task])).rows[0],
      execution: (await target.query('SELECT id,task_id,worker_id,epoch,attempt,status,started_ms FROM hub.sched_executions WHERE id=$1', [execution])).rows[0],
      events: (await target.query('SELECT task_id,seq,kind,revision,execution_id FROM hub.sched_events WHERE task_id=$1 ORDER BY seq', [task])).rows,
      registry: (await target.query('SELECT worker_id,kind,auth_rev FROM hub.sched_registry_events WHERE worker_id=$1', [worker])).rows,
    };

    await target.query('BEGIN');
    try {
      await target.query(migration14);
      await target.query('INSERT INTO public.schema_migrations(version,sha256) VALUES($1,$2)', ['014_task_control.sql', migration14Digest]);
      await target.query('COMMIT');
    } catch (error) { await target.query('ROLLBACK'); throw error; }
    const newData = {
      task: (await target.query('SELECT id,status,revision,seq,epoch,attempt,current_id FROM hub.sched_tasks WHERE id=$1', [task])).rows[0],
      execution: (await target.query('SELECT id,task_id,worker_id,epoch,attempt,status,started_ms FROM hub.sched_executions WHERE id=$1', [execution])).rows[0],
      events: (await target.query('SELECT task_id,seq,kind,revision,execution_id FROM hub.sched_events WHERE task_id=$1 ORDER BY seq', [task])).rows,
      registry: (await target.query('SELECT worker_id,kind,auth_rev FROM hub.sched_registry_events WHERE worker_id=$1', [worker])).rows,
    };
    assert.deepEqual(newData, oldData, 'pre-014 tasks, execution and event history are unchanged');
    const fkCount = Number((await target.query(`SELECT count(*) n FROM pg_constraint WHERE contype='f' AND conrelid IN ('hub.sched_controls'::regclass,'hub.sched_effects'::regclass,'hub.sched_runtime'::regclass,'hub.sched_policies'::regclass)`)).rows[0].n);
    assert.ok(fkCount >= 5, 'v3 relation and task foreign keys are installed');
    const integrity = await target.query(`SELECT
      (SELECT count(*) FROM hub.sched_executions x LEFT JOIN hub.sched_tasks t ON t.id=x.task_id LEFT JOIN hub.sched_workers w ON w.id=x.worker_id WHERE t.id IS NULL OR w.id IS NULL) AS old_orphans,
      (SELECT count(*) FROM hub.sched_controls c LEFT JOIN hub.sched_tasks t ON t.id=c.task_id WHERE t.id IS NULL) AS control_orphans,
      (SELECT count(*) FROM hub.sched_effects e LEFT JOIN hub.sched_tasks t ON t.id=e.task_id WHERE t.id IS NULL) AS effect_orphans`);
    assert.deepEqual(Object.values(integrity.rows[0]).map(Number), [0, 0, 0]);

    for (const role of ['APP', 'IDENTITY', 'WORKER']) {
      const roleUrl = new URL(runtime.env[`${role}_DATABASE_URL`]); roleUrl.pathname = `/${dbName}`;
      const client = new pg.Client({ connectionString: roleUrl.href }); roleClients.push(client); await client.connect();
      await assert.rejects(() => client.query('SELECT * FROM hub.sched_controls LIMIT 1'), /permission denied|does not exist/i, `cpa_${role.toLowerCase()} cannot read v3 control data`);
      await assert.rejects(() => client.query(`INSERT INTO hub.sched_effects(effect_key,owner_id,task_id,execution_id,provider,business_root,payload_hash,state,updated_ms) VALUES($1,$2,$3,$4,'http://127.0.0.1:19001','fixture',$5,'UNKNOWN',$6)`, ['e'.repeat(64), owner, task, execution, 'f'.repeat(64), startMs]), /permission denied|does not exist/i, `cpa_${role.toLowerCase()} cannot write v3 effects`);
      await client.end(); roleClients = roleClients.filter((c) => c !== client);
    }
    const schedulerUrl = new URL(runtime.env.SCHEDULER_DATABASE_URL); schedulerUrl.pathname = `/${dbName}`;
    const scheduler = new pg.Client({ connectionString: schedulerUrl.href });
    await scheduler.connect(); await scheduler.query("SELECT set_config('duli.scheduler_scope','*',false)");
    await scheduler.query('SELECT * FROM hub.sched_controls LIMIT 0'); await scheduler.end();
    facts.push({ case: 'postgres-001-through-014-preserves-history-and-rejects-legacy-roles', status: 'passed', appliedMigrations: [...applied, '014_task_control.sql'], existing: { taskStatus: newData.task.status, revision: Number(newData.task.revision), executions: 1, events: newData.events.length, registryEvents: newData.registry.length }, foreignKeys: fkCount, orphanCounts: [0, 0, 0], rejectedRoles: ['cpa_app', 'cpa_identity', 'cpa_worker'] });
    await target.end(); target = null;
    await runtime.admin.query(`DROP DATABASE ${dbName}`);
  } finally {
    for (const c of roleClients) await c.end().catch(() => {});
    if (target) await target.end().catch(() => {});
    await runtime.admin.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
    await runtime.stop();
  }
}

function insertEffect(db, taskId, ownerId, executionId, key, state) {
  db.prepare(`INSERT INTO sched_effects(effect_key,owner_id,task_id,execution_id,provider,witness_id,business_root,payload_hash,state,receipt,updated_ms)
    VALUES(?,?,? ,?,'http://127.0.0.1:19001','internal-only','fixed-business-root',? ,?,NULL,?)`).run(key, ownerId, taskId, executionId, 'e'.repeat(64), state, now);
}

function verifyRestoreHighWater() {
  const ids = { authority: randomUUID(), workerId: randomUUID(), taskId: randomUUID(), executionId: randomUUID() };
  const livePath = join(runRoot, 'restore-live-unknown.sqlite');
  const oldBackupPath = join(runRoot, 'restore-old-v2.sqlite');
  const live = seedSQLiteTerminalV2(livePath, ids);
  const backup = seedSQLiteTerminalV2(oldBackupPath, ids);
  upgradeControl(live.db);
  const effectKey = '9'.repeat(64);
  insertEffect(live.db, ids.taskId, ids.authority, ids.executionId, effectKey, 'UNKNOWN');
  preserveLiveScheduler(live.db, backup.db);
  assert.equal(Number(backup.db.prepare('PRAGMA user_version').get().user_version), 3);
  assert.equal(backup.db.prepare('SELECT state FROM sched_effects WHERE effect_key=?').get(effectKey).state, 'UNKNOWN', 'old backup is advanced to the live UNKNOWN high-water');
  facts.push({ case: 'old-v2-backup-inherits-live-unknown-effect', status: 'passed', restoredSchemaVersion: 3, effectKey, restoredSnapshotState: 'UNKNOWN' });
  live.db.close(); backup.db.close();

  const unsentLive = seedSQLiteTerminalV2(join(runRoot, 'restore-live-unsent.sqlite'), ids);
  const unknownSnapshot = seedSQLiteTerminalV2(join(runRoot, 'restore-snapshot-unknown.sqlite'), ids);
  upgradeControl(unsentLive.db); upgradeControl(unknownSnapshot.db);
  insertEffect(unsentLive.db, ids.taskId, ids.authority, ids.executionId, effectKey, 'UNSENT');
  insertEffect(unknownSnapshot.db, ids.taskId, ids.authority, ids.executionId, effectKey, 'UNKNOWN');
  assert.throws(() => preserveLiveScheduler(unsentLive.db, unknownSnapshot.db), /MISSING_EFFECT_HIGH_WATER/);
  assert.equal(unsentLive.db.prepare('SELECT state FROM sched_effects WHERE effect_key=?').get(effectKey).state, 'UNSENT');
  assert.equal(unknownSnapshot.db.prepare('SELECT state FROM sched_effects WHERE effect_key=?').get(effectKey).state, 'UNKNOWN');
  facts.push({ case: 'restore-snapshot-unknown-cannot-overwrite-live-unsent', status: 'passed', effectKey, liveState: 'UNSENT', snapshotState: 'UNKNOWN', refusal: 'MISSING_EFFECT_HIGH_WATER' });
  unsentLive.db.close(); unknownSnapshot.db.close();
}

try {
  verifySQLiteUpgrade();
  verifySQLiteFaultRollback('ddl');
  verifySQLiteFaultRollback('digest');
  await verifyPostgresUpgrade();
  verifyRestoreHighWater();
} catch (error) {
  facts.push({ case: 'suite', status: 'failed', error: String(error?.stack || error).replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, '[redacted database URL]') });
  console.error(`FAIL P1.3.6 upgrade: ${String(error?.stack || error)}`);
}

const failed = facts.filter((f) => f.status === 'failed');
const report = { suite: 'P1.3.6 upgrade', generatedAt: new Date().toISOString(), status: failed.length ? 'failed' : 'passed', facts };
await writeFile(join(evidenceDir, 'upgrade.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
