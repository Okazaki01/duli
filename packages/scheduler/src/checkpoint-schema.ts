import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
export const checkpointSchemaV5 = `
CREATE TABLE sched_checkpoints(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES sched_tasks(id),execution_id TEXT REFERENCES sched_executions(id),epoch BIGINT NOT NULL,request_id TEXT NOT NULL,seq BIGINT NOT NULL,schema_version INTEGER NOT NULL,plan_version TEXT NOT NULL,generation TEXT NOT NULL,grant_rev BIGINT NOT NULL,token_hash TEXT NOT NULL,manifest TEXT NOT NULL,payload TEXT,digest TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(state IN('ACTIVE','EXPIRED','PURGED')),created_ms BIGINT NOT NULL,expires_ms BIGINT NOT NULL,UNIQUE(task_id,seq),UNIQUE(task_id,request_id));
CREATE TABLE sched_checkpoint_heads(task_id TEXT PRIMARY KEY REFERENCES sched_tasks(id),checkpoint_id TEXT NOT NULL REFERENCES sched_checkpoints(id));
CREATE TABLE sched_checkpoint_pins(checkpoint_id TEXT NOT NULL REFERENCES sched_checkpoints(id),owner_id TEXT NOT NULL,asset_id TEXT NOT NULL,version_id TEXT NOT NULL,stamp TEXT NOT NULL,released_ms BIGINT,PRIMARY KEY(checkpoint_id,version_id));
CREATE INDEX sched_checkpoint_retention ON sched_checkpoint_pins(asset_id,released_ms);
CREATE TABLE sched_recoveries(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES sched_tasks(id),checkpoint_id TEXT NOT NULL REFERENCES sched_checkpoints(id),from_epoch BIGINT NOT NULL,to_epoch BIGINT NOT NULL,request_hash TEXT NOT NULL,generation TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN('QUEUED','CLAIMED','SUCCEEDED','REJECTED')),execution_id TEXT,created_ms BIGINT NOT NULL);
CREATE UNIQUE INDEX sched_one_recovery_decision ON sched_recoveries(task_id,to_epoch) WHERE status IN('QUEUED','CLAIMED');
CREATE TABLE sched_runtime_hosts(execution_id TEXT PRIMARY KEY REFERENCES sched_executions(id),owner_id TEXT NOT NULL,host_id TEXT NOT NULL,boot_id TEXT NOT NULL,process_birth TEXT NOT NULL);
`;
export const checkpointDigest = createHash("sha256")
  .update(checkpointSchemaV5)
  .digest("hex");
export function upgradeCheckpoints(db: DatabaseSync) {
  if (Number(db.prepare("PRAGMA user_version").get()?.user_version) !== 4)
    throw Error("V4_REQUIRED");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (
      db
        .prepare(
          "SELECT id FROM sched_tasks WHERE status IN('RUNNING','PAUSING','CANCELLING') LIMIT 1",
        )
        .get()
    )
      throw Error("SCHEDULER_DRAIN_REQUIRED_BEFORE_UPGRADE");

    db.exec(checkpointSchemaV5);
    db.prepare("INSERT INTO schema_migrations VALUES(5,?)").run(
      checkpointDigest,
    );
    if (db.prepare("PRAGMA foreign_key_check").get()) throw Error("BROKEN_FK");
    db.exec("PRAGMA user_version=5;COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
