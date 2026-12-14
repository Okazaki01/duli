import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
export const securitySchemaV6 = `
CREATE TABLE sched_security_head(singleton INTEGER PRIMARY KEY CHECK(singleton=1),seq BIGINT NOT NULL,last_hash TEXT NOT NULL);
INSERT INTO sched_security_head VALUES(1,0,'');
CREATE TABLE sched_security_audit(id TEXT PRIMARY KEY,seq BIGINT NOT NULL UNIQUE,owner_id TEXT,task_id TEXT,actor_kind TEXT NOT NULL,subject TEXT NOT NULL,action TEXT NOT NULL,outcome TEXT NOT NULL,reason TEXT NOT NULL,request_id TEXT NOT NULL,at_ms BIGINT NOT NULL,previous_hash TEXT NOT NULL,row_hash TEXT NOT NULL);
CREATE INDEX sched_security_owner ON sched_security_audit(owner_id,seq);
CREATE TABLE sched_approval_devices(kind TEXT NOT NULL,approval_id TEXT NOT NULL,owner_id TEXT NOT NULL,session_id TEXT NOT NULL,session_revision BIGINT NOT NULL,PRIMARY KEY(kind,approval_id));
CREATE TABLE sched_task_origins(task_id TEXT PRIMARY KEY REFERENCES sched_tasks(id),owner_id TEXT NOT NULL,session_id TEXT NOT NULL,session_revision BIGINT NOT NULL);
CREATE TABLE sched_extensions(digest TEXT PRIMARY KEY,manifest TEXT NOT NULL,registered_ms BIGINT NOT NULL);
CREATE TABLE sched_file_roots(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,path TEXT NOT NULL,identity TEXT NOT NULL,revision BIGINT NOT NULL DEFAULT 1,revoked INTEGER NOT NULL DEFAULT 0,created_ms BIGINT NOT NULL);
CREATE TABLE sched_tool_grants(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES sched_tasks(id),subject TEXT NOT NULL,tools TEXT NOT NULL,asset_id TEXT,version_id TEXT,root_id TEXT REFERENCES sched_file_roots(id),root_revision BIGINT,grant_rev BIGINT NOT NULL,generation TEXT NOT NULL,snapshot TEXT NOT NULL,snapshot_hash TEXT NOT NULL,expires_ms BIGINT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,revision BIGINT NOT NULL DEFAULT 1,decision_id TEXT NOT NULL,request_hash TEXT NOT NULL,UNIQUE(owner_id,decision_id));
`;
export const securityDigest = createHash("sha256")
  .update(securitySchemaV6)
  .digest("hex");
export function upgradeSecurity(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (Number(db.prepare("PRAGMA user_version").get()?.user_version) !== 5)
      throw Error("V5_REQUIRED");
    if (
      db
        .prepare(
          "SELECT id FROM sched_tasks WHERE status IN('RUNNING','PAUSING','CANCELLING') LIMIT 1",
        )
        .get()
    )
      throw Error("SCHEDULER_DRAIN_REQUIRED_BEFORE_UPGRADE");
    db.exec(securitySchemaV6);
    db.prepare("INSERT INTO schema_migrations VALUES(6,?)").run(securityDigest);
    db.exec("PRAGMA user_version=6;COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
