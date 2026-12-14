import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { localSchemaV1 } from "../apps/zhiheng/server/modules/assets/migrations.ts";
import { schedulerSchemaV2 } from "../packages/scheduler/src/sqlite-schema.ts";
import { upgradeControl } from "../packages/scheduler/src/control-schema.ts";
import {
  upgradeConsistency,
  consistencyDigest,
} from "../packages/scheduler/src/consistency-schema.ts";
import { preserveLiveScheduler } from "../scripts/preserve-live-scheduler.mjs";
const root = resolve("work/tasks/duli-p137/tmp/recovery-" + randomUUID());
await mkdir(root, { recursive: true });
const owner = randomUUID(),
  task = randomUUID(),
  exec = randomUUID(),
  worker = randomUUID(),
  key = "9".repeat(64);
const facts = [];
function seed(name) {
  const db = new DatabaseSync(join(root, name + ".db"));
  db.exec(localSchemaV1);
  db.exec(
    "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL)",
  );
  db.prepare("INSERT INTO meta VALUES(?,?)").run("owner", owner);
  db.prepare("INSERT INTO meta VALUES(?,?)").run("recoveryGeneration", owner);
  db.exec(schedulerSchemaV2);
  db.prepare("INSERT INTO schema_migrations VALUES(2,?)").run(
    createHash("sha256").update(schedulerSchemaV2).digest("hex"),
  );
  db.exec("PRAGMA user_version=2");
  db.prepare(
    "INSERT INTO sched_tasks(id,owner_id,cap,input_text,status,created_ms,deadline_ms,request_hash) VALUES(?,?,'verify','synthetic','SUCCEEDED',1,9999999999999,?)",
  ).run(task, owner, key);
  db.prepare(
    "INSERT INTO sched_workers(id,owner_id,caps,auth_rev,enabled) VALUES(?,?,'[\"verify\"]',1,0)",
  ).run(worker, owner);
  db.prepare(
    "INSERT INTO sched_executions(id,task_id,worker_id,epoch,attempt,generation,auth_rev,grant_rev,session_hash,token_hash,status,started_ms,lease_until) VALUES(?,?,?,1,1,?,1,1,?,?,'SUCCEEDED',1,1)",
  ).run(exec, task, worker, owner, key, key);
  upgradeControl(db);
  return db;
}
const live = seed("live"),
  old = seed("old");
live
  .prepare(
    "INSERT INTO sched_effects VALUES(?,?,?,?,?,?,?,?, 'UNKNOWN',NULL,1)",
  )
  .run(
    key,
    owner,
    task,
    exec,
    "http://127.0.0.1:12345",
    "stable-business",
    "internal-only",
    key,
  );
upgradeConsistency(live);
preserveLiveScheduler(live, old);
assert.equal(old.prepare("PRAGMA user_version").get().user_version, 4);
assert.equal(
  old.prepare("SELECT state FROM sched_effects").get().state,
  "UNKNOWN",
);
assert.equal(
  old.prepare("SELECT operation_id FROM sched_effects").get().operation_id,
  key,
);
facts.push("old-v3-backup-retains-live-v4-UNKNOWN-and-operation-identity");
live.prepare("UPDATE sched_workers SET auth_rev=2").run();
const rid = randomUUID();
live
  .prepare("INSERT INTO sched_commands VALUES(?,?,?,?,?,?,1)")
  .run(owner, "create", rid, key, task, JSON.stringify(task));
preserveLiveScheduler(live, old);
assert.equal(
  old.prepare("SELECT command_key FROM sched_commands").get().command_key,
  rid,
);
facts.push("newer-command-receipt-retained-after-old-backup");
live.prepare("UPDATE sched_workers SET auth_rev=3").run();
old.prepare("UPDATE sched_commands SET response='changed'").run();
assert.throws(() => preserveLiveScheduler(live, old), /CONSISTENCY_HIGH_WATER/);
facts.push("conflicting-receipt-rejects-restore");
const fail = seed("failure");
fail.exec(
  "CREATE TRIGGER reject_v4 BEFORE INSERT ON schema_migrations WHEN NEW.version=4 BEGIN SELECT RAISE(ABORT,'migration_interrupted'); END",
);
assert.throws(() => upgradeConsistency(fail), /migration_interrupted/);
assert.equal(fail.prepare("PRAGMA user_version").get().user_version, 3);
assert.equal(
  fail
    .prepare("SELECT name FROM sqlite_master WHERE name='sched_artifacts'")
    .get(),
  undefined,
);
assert.equal(fail.prepare("PRAGMA foreign_key_check").get(), undefined);
facts.push("v4-migration-write-interruption-rolls-back-entire-schema");
fail.close();
const missing = seed("old-no-archive"),
  artifact = randomUUID();
live
  .prepare(
    "INSERT INTO sched_artifacts(id,owner_id,task_id,execution_id,result_hash,content_hash,grant_rev,generation,created_ms) VALUES(?,?,?,?,?,?,1,?,1)",
  )
  .run(artifact, owner, task, exec, key, key, owner);
live
  .prepare("INSERT INTO sched_archives VALUES(?,?,?,?,1)")
  .run(artifact, randomUUID(), randomUUID(), randomUUID());
assert.throws(
  () => preserveLiveScheduler(live, missing),
  /ARCHIVED_VERSION_MISSING/,
);
facts.push("asset-backup-cannot-erase-version-protected-by-archive-receipt");
for (const db of [live, old, missing]) db.close();
await mkdir(resolve("work/tasks/duli-p137/evidence"), { recursive: true });
await writeFile(
  resolve("work/tasks/duli-p137/evidence/recovery.json"),
  JSON.stringify(
    {
      status: "passed",
      generatedAt: new Date().toISOString(),
      schemaDigest: consistencyDigest,
      facts,
    },
    null,
    2,
  ),
);
console.log("PASS", facts);
