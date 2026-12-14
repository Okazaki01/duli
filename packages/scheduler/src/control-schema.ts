import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
export const controlSchemaV3 = `CREATE TABLE sched_tasks_new(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,cap TEXT NOT NULL CHECK(cap IN ('verify','summarize')),input_text TEXT NOT NULL,priority INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL CHECK(status IN('PENDING','QUEUED','RUNNING','RETRYING','SUCCEEDED','FAILED','EXPIRED','PAUSING','PAUSED','CANCELLING','CANCELLED')),revision BIGINT NOT NULL DEFAULT 0,seq BIGINT NOT NULL DEFAULT 0,epoch BIGINT NOT NULL DEFAULT 0,attempt INTEGER NOT NULL DEFAULT 0,grant_rev BIGINT NOT NULL DEFAULT 1,enabled INTEGER NOT NULL DEFAULT 1,created_ms BIGINT NOT NULL,deadline_ms BIGINT NOT NULL,current_id TEXT,result_hash TEXT,request_hash TEXT NOT NULL);
INSERT INTO sched_tasks_new SELECT * FROM sched_tasks;
DROP TABLE sched_tasks;
ALTER TABLE sched_tasks_new RENAME TO sched_tasks;
CREATE INDEX sched_queue ON sched_tasks(owner_id,cap,status,priority DESC,created_ms,id);
CREATE TABLE sched_controls(task_id TEXT PRIMARY KEY REFERENCES sched_tasks(id),execution_id TEXT,epoch BIGINT NOT NULL,request_id TEXT NOT NULL,kind TEXT NOT NULL,requested_ms BIGINT NOT NULL,notice_ms BIGINT,timeout_ms BIGINT,cleanup_due BIGINT NOT NULL,cleanup_ms BIGINT,evidence TEXT,checkpoint TEXT,checkpoint_hash TEXT,grant_rev BIGINT NOT NULL,generation TEXT NOT NULL);
CREATE TABLE sched_effects(effect_key TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES sched_tasks(id),execution_id TEXT NOT NULL,provider TEXT NOT NULL,business_root TEXT NOT NULL,witness_id TEXT NOT NULL,payload_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN('UNSENT','DISPATCHING','SENT','UNKNOWN','CONFIRMED_SUCCESS','CONFIRMED_FAILURE')),receipt TEXT,updated_ms BIGINT NOT NULL);
CREATE TABLE sched_runtime(execution_id TEXT PRIMARY KEY REFERENCES sched_executions(id),task_id TEXT NOT NULL REFERENCES sched_tasks(id),pid BIGINT NOT NULL,handle_nonce TEXT NOT NULL,container_id TEXT,container_name TEXT);
CREATE TABLE sched_policies(task_id TEXT PRIMARY KEY REFERENCES sched_tasks(id),asset_id TEXT,version_id TEXT,business_root TEXT,provider TEXT,witness_id TEXT NOT NULL,asset_stamp TEXT NOT NULL,approval_grant BIGINT NOT NULL,approval_generation TEXT NOT NULL,approval_hash TEXT NOT NULL,approval_until BIGINT NOT NULL,budget BIGINT NOT NULL,revision BIGINT NOT NULL);
CREATE INDEX sched_effect_by_task ON sched_effects(task_id,state);
`;
export const controlDigest = createHash("sha256")
  .update(controlSchemaV3)
  .digest("hex");
export function upgradeControl(db: DatabaseSync) {
  if (Number(db.prepare("PRAGMA user_version").get()?.user_version) !== 2)
    throw Error("V2_REQUIRED");
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(controlSchemaV3);
      if (db.prepare("PRAGMA foreign_key_check").get())
        throw Error("BROKEN_FK");
      db.prepare("INSERT INTO schema_migrations VALUES(3,?)").run(
        controlDigest,
      );
      db.exec("PRAGMA user_version=3;COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}
