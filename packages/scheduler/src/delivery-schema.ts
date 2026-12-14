import {createHash} from "node:crypto";
import type {DatabaseSync} from "node:sqlite";

export const decisionSchema = `
CREATE INDEX sched_rejected_task ON sched_commands(owner_id,task_id) WHERE kind='reject-artifact';
CREATE TRIGGER sched_no_approve_after_reject BEFORE UPDATE OF approval_id ON sched_artifacts
WHEN NEW.approval_id IS NOT NULL AND EXISTS(
 SELECT 1 FROM sched_commands WHERE kind='reject-artifact' AND task_id=NEW.task_id AND owner_id=NEW.owner_id)
BEGIN SELECT RAISE(ABORT,'ARTIFACT_REJECTED'); END;
CREATE TRIGGER sched_no_archive_after_reject BEFORE INSERT ON sched_archives
WHEN EXISTS(SELECT 1 FROM sched_artifacts a JOIN sched_commands d ON d.task_id=a.task_id
 AND d.owner_id=a.owner_id WHERE a.id=NEW.artifact_id AND d.kind='reject-artifact')
BEGIN SELECT RAISE(ABORT,'ARTIFACT_REJECTED'); END;
`;
export const decisionDigest=createHash("sha256").update(decisionSchema).digest("hex");
export function installDecisionGuards(db:DatabaseSync){
  if(db.prepare("PRAGMA user_version").get()?.user_version!==7)throw Error("EVENTS_MIGRATION_REQUIRED");
  db.exec(decisionSchema);
  db.prepare("INSERT INTO schema_migrations VALUES(8,?)").run(decisionDigest);
  db.exec("PRAGMA user_version=8");
}
