import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
export const consistencySchemaV4 = `
CREATE TABLE sched_commands(owner_id TEXT NOT NULL,kind TEXT NOT NULL,command_key TEXT NOT NULL,request_hash TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES sched_tasks(id),response TEXT NOT NULL,created_ms BIGINT NOT NULL,PRIMARY KEY(owner_id,kind,command_key));
CREATE TABLE sched_claims(worker_id TEXT NOT NULL REFERENCES sched_workers(id),session_hash TEXT NOT NULL,request_id TEXT NOT NULL,execution_id TEXT REFERENCES sched_executions(id),PRIMARY KEY(worker_id,session_hash,request_id));
CREATE TABLE sched_outbox(event_id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES sched_tasks(id),seq BIGINT NOT NULL,kind TEXT NOT NULL,consumer_version INTEGER NOT NULL DEFAULT 1,attempts INTEGER NOT NULL DEFAULT 0,delivery_token TEXT,lease_until BIGINT NOT NULL DEFAULT 0,acked_ms BIGINT,created_ms BIGINT NOT NULL,UNIQUE(task_id,seq));
CREATE INDEX sched_outbox_pending ON sched_outbox(acked_ms,lease_until,created_ms);
CREATE TABLE sched_inbox(consumer TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES sched_outbox(event_id),task_id TEXT NOT NULL,seq BIGINT NOT NULL,consumed_ms BIGINT NOT NULL,PRIMARY KEY(consumer,event_id),UNIQUE(consumer,task_id,seq));
CREATE TABLE sched_projection(consumer TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES sched_tasks(id),seq BIGINT NOT NULL,applied BIGINT NOT NULL,PRIMARY KEY(consumer,task_id));
CREATE TABLE sched_artifacts(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL UNIQUE REFERENCES sched_tasks(id),execution_id TEXT NOT NULL REFERENCES sched_executions(id),result_hash TEXT NOT NULL,content_hash TEXT NOT NULL,grant_rev BIGINT NOT NULL,generation TEXT NOT NULL,upload_id TEXT UNIQUE,approval_id TEXT,approval_hash TEXT,approval_until BIGINT,approval_revision BIGINT NOT NULL DEFAULT 0,created_ms BIGINT NOT NULL);
CREATE TABLE sched_archives(artifact_id TEXT PRIMARY KEY REFERENCES sched_artifacts(id),receipt_id TEXT NOT NULL UNIQUE,asset_id TEXT NOT NULL,version_id TEXT NOT NULL UNIQUE,created_ms BIGINT NOT NULL);
INSERT INTO sched_outbox(event_id,owner_id,task_id,seq,kind,created_ms) SELECT e.task_id||':'||e.seq,t.owner_id,e.task_id,e.seq,e.kind,e.at_ms FROM sched_events e JOIN sched_tasks t ON t.id=e.task_id;
ALTER TABLE sched_effects ADD COLUMN operation_id TEXT;
ALTER TABLE sched_effects ADD COLUMN operation_type TEXT NOT NULL DEFAULT 'http-effect';
ALTER TABLE sched_effects ADD COLUMN external_request_id TEXT;
ALTER TABLE sched_effects ADD COLUMN cost_status TEXT NOT NULL DEFAULT 'UNCONFIRMED';
ALTER TABLE sched_effects ADD COLUMN reconciliation_status TEXT NOT NULL DEFAULT 'PENDING';
UPDATE sched_effects SET operation_id=effect_key,external_request_id=effect_key,cost_status=CASE state WHEN 'CONFIRMED_SUCCESS' THEN 'POSSIBLY_CHARGED' WHEN 'CONFIRMED_FAILURE' THEN 'PROVIDER_CONFIRMED_FAILURE' ELSE 'UNCONFIRMED' END,reconciliation_status=CASE WHEN state IN('CONFIRMED_SUCCESS','CONFIRMED_FAILURE') THEN 'VERIFIED' ELSE 'PENDING' END;
CREATE UNIQUE INDEX sched_operation_identity ON sched_effects(operation_id);
`;
export const consistencyDigest = createHash("sha256")
  .update(consistencySchemaV4)
  .digest("hex");
export function upgradeConsistency(db: DatabaseSync) {
  if (Number(db.prepare("PRAGMA user_version").get()?.user_version) !== 3)
    throw Error("V3_REQUIRED");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(consistencySchemaV4);
    db.prepare("INSERT INTO schema_migrations VALUES(4,?)").run(
      consistencyDigest,
    );
    if (db.prepare("PRAGMA foreign_key_check").get()) throw Error("BROKEN_FK");
    db.exec("PRAGMA user_version=4;COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export function artifactContent(hash: string) {
  return "DULI task result\n" + hash + "\n";
}
