import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
export const eventSchemaV7 = `
CREATE TABLE sched_bus_types(kind TEXT NOT NULL,version INTEGER NOT NULL,category TEXT NOT NULL,title TEXT NOT NULL,notify INTEGER NOT NULL,expose INTEGER NOT NULL,PRIMARY KEY(kind,version));
CREATE TABLE sched_bus_aggregates(owner_key TEXT NOT NULL,aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,seq BIGINT NOT NULL,PRIMARY KEY(owner_key,aggregate_type,aggregate_id));
CREATE TABLE sched_bus_events(event_id TEXT PRIMARY KEY,owner_id TEXT,aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,seq BIGINT NOT NULL,kind TEXT NOT NULL,event_version INTEGER NOT NULL,task_id TEXT,asset_id TEXT,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,payload TEXT NOT NULL DEFAULT '{}',payload_identity TEXT NOT NULL DEFAULT '',created_ms BIGINT NOT NULL,purged_ms BIGINT,UNIQUE(source_kind,source_id),UNIQUE(owner_id,aggregate_type,aggregate_id,seq));
CREATE TABLE sched_bus_deliveries(event_id TEXT NOT NULL REFERENCES sched_bus_events(event_id),consumer TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','LEASED','DELIVERED','DEAD')),attempts INTEGER NOT NULL DEFAULT 0,available_ms BIGINT NOT NULL,lease_until BIGINT NOT NULL DEFAULT 0,lease_token TEXT,last_code TEXT,delivered_ms BIGINT,PRIMARY KEY(event_id,consumer));
CREATE INDEX sched_bus_ready ON sched_bus_deliveries(state,available_ms,lease_until);
CREATE TABLE sched_bus_inbox(event_id TEXT NOT NULL REFERENCES sched_bus_events(event_id),consumer TEXT NOT NULL,consumer_version INTEGER NOT NULL,owner_key TEXT NOT NULL,aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,seq BIGINT NOT NULL,consumed_ms BIGINT NOT NULL,PRIMARY KEY(event_id,consumer));
CREATE TABLE sched_bus_consumer_heads(consumer TEXT NOT NULL,owner_key TEXT NOT NULL,aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,seq BIGINT NOT NULL,PRIMARY KEY(consumer,owner_key,aggregate_type,aggregate_id));
CREATE TABLE sched_bus_dead(event_id TEXT NOT NULL,consumer TEXT NOT NULL,failures INTEGER NOT NULL,error_code TEXT NOT NULL,first_ms BIGINT NOT NULL,last_ms BIGINT NOT NULL,resolved_ms BIGINT,PRIMARY KEY(event_id,consumer),FOREIGN KEY(event_id,consumer) REFERENCES sched_bus_deliveries(event_id,consumer));
CREATE TABLE sched_bus_audit(id TEXT PRIMARY KEY,event_id TEXT NOT NULL,consumer TEXT NOT NULL,action TEXT NOT NULL,code TEXT NOT NULL,at_ms BIGINT NOT NULL);
CREATE TABLE sched_feed_heads(owner_id TEXT PRIMARY KEY,last_seq BIGINT NOT NULL DEFAULT 0,floor_seq BIGINT NOT NULL DEFAULT 0);
CREATE TABLE sched_feed(owner_id TEXT NOT NULL,seq BIGINT NOT NULL,event_id TEXT NOT NULL REFERENCES sched_bus_events(event_id),created_ms BIGINT NOT NULL,PRIMARY KEY(owner_id,seq),UNIQUE(owner_id,event_id));
CREATE TABLE sched_notifications(id TEXT PRIMARY KEY,event_id TEXT NOT NULL UNIQUE REFERENCES sched_bus_events(event_id),owner_id TEXT NOT NULL,category TEXT NOT NULL,title TEXT NOT NULL,created_ms BIGINT NOT NULL,read_ms BIGINT);
CREATE INDEX sched_notifications_owner ON sched_notifications(owner_id,created_ms DESC,id);
INSERT INTO sched_bus_types VALUES('NOTIFICATIONS_READ',1,'system','通知已读状态已更新',0,1);
INSERT INTO sched_bus_types VALUES('SYSTEM_NOTICE',1,'system','系统状态已更新',1,1);
INSERT INTO sched_bus_types VALUES('TASK_CREATED',1,'task','任务已创建',0,1);
INSERT INTO sched_bus_types VALUES('TASK_QUEUED',1,'task','任务已排队',0,1);
INSERT INTO sched_bus_types VALUES('TASK_STARTED',1,'task','任务开始执行',0,1);
INSERT INTO sched_bus_types VALUES('TASK_PROGRESS',1,'task','任务进度已更新',0,1);
INSERT INTO sched_bus_types VALUES('TASK_WAITING_APPROVAL',1,'approval','产物等待归档确认',1,1);
INSERT INTO sched_bus_types VALUES('TASK_APPROVED',1,'approval','产物已获批准',1,1);
INSERT INTO sched_bus_types VALUES('TASK_REJECTED',1,'approval','审批已拒绝',1,1);
INSERT INTO sched_bus_types VALUES('TASK_PAUSED',1,'task','任务已暂停',1,1);
INSERT INTO sched_bus_types VALUES('TASK_RESUMED',1,'task','任务已恢复',1,1);
INSERT INTO sched_bus_types VALUES('TASK_RETRYING',1,'task','任务正在重试',1,1);
INSERT INTO sched_bus_types VALUES('TASK_CANCELLING',1,'task','正在安全停止任务',0,1);
INSERT INTO sched_bus_types VALUES('TASK_CANCELLED',1,'task','任务已取消',1,1);
INSERT INTO sched_bus_types VALUES('TASK_SUCCEEDED',1,'task','任务执行完成',1,1);
INSERT INTO sched_bus_types VALUES('TASK_FAILED',1,'task','任务执行失败',1,1);
INSERT INTO sched_bus_types VALUES('TASK_EXPIRED',1,'task','任务已超时',1,1);
INSERT INTO sched_bus_types VALUES('TASK_ARTIFACT_CREATED',1,'asset','任务产物已生成',0,1);
INSERT INTO sched_bus_types VALUES('ASSET_CREATED',1,'asset','新资料已导入',1,1);
INSERT INTO sched_bus_types VALUES('ASSET_UPDATED',1,'asset','资料版本已更新',1,1);
INSERT INTO sched_bus_types VALUES('ASSET_DELETED',1,'asset','资料已删除或移入回收站',1,1);
INSERT INTO sched_bus_types VALUES('PERMISSION_REVOKED',1,'security','访问授权已撤销',1,1);
INSERT INTO sched_bus_types VALUES('WORKER_OFFLINE',1,'system','执行器已离线',0,1);
INSERT INTO sched_bus_types VALUES('WORKER_RECOVERED',1,'system','执行器已上线',0,1);
INSERT INTO sched_bus_types VALUES('SECURITY_ALERT',1,'security','安全操作被拒绝',1,1);
INSERT INTO sched_bus_types VALUES('INTERNAL_TASK',1,'system','内部任务记录',0,0);
CREATE TRIGGER sched_bus_deliveries_on_event AFTER INSERT ON sched_bus_events BEGIN
 UPDATE sched_bus_events SET payload_identity=lower(hex(CAST(NEW.payload AS BLOB))) WHERE event_id=NEW.event_id;
 INSERT INTO sched_bus_deliveries(event_id,consumer,available_ms) VALUES(NEW.event_id,'task-projection',NEW.created_ms);
 INSERT INTO sched_bus_deliveries(event_id,consumer,available_ms) VALUES(NEW.event_id,'notification-center',NEW.created_ms);
END;
CREATE TRIGGER sched_bus_task AFTER INSERT ON sched_outbox BEGIN
INSERT INTO sched_bus_aggregates VALUES(coalesce(NEW.owner_id,''),'task',NEW.task_id,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1;
INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES('task:'||NEW.event_id,NEW.owner_id,'task',NEW.task_id,(SELECT seq FROM sched_bus_aggregates WHERE owner_key=coalesce(NEW.owner_id,'') AND aggregate_type='task' AND aggregate_id=NEW.task_id),CASE WHEN NEW.kind='ARTIFACT_APPROVED' THEN 'TASK_APPROVED' WHEN EXISTS(SELECT 1 FROM sched_bus_types WHERE kind=NEW.kind AND version=1) THEN NEW.kind ELSE 'INTERNAL_TASK' END,1,NEW.task_id,NULL,'task',NEW.event_id,json_object('code',NEW.kind),NEW.created_ms);
END;
CREATE TRIGGER sched_bus_asset AFTER INSERT ON audit WHEN NEW.action IN('import','import_duplicate','trash','restore','purge') BEGIN
INSERT INTO sched_bus_aggregates VALUES(coalesce((SELECT v FROM meta WHERE k='owner'),''),'asset',NEW.asset_id,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1;
INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES('asset-audit:'||CAST(NEW.id AS TEXT),(SELECT v FROM meta WHERE k='owner'),'asset',NEW.asset_id,(SELECT seq FROM sched_bus_aggregates WHERE owner_key=coalesce((SELECT v FROM meta WHERE k='owner'),'') AND aggregate_type='asset' AND aggregate_id=NEW.asset_id),CASE WHEN NEW.action IN('trash','purge') THEN 'ASSET_DELETED' WHEN NEW.action='restore' THEN 'ASSET_UPDATED' WHEN coalesce((SELECT seq FROM versions WHERE id=NEW.version_id),1)=1 THEN 'ASSET_CREATED' ELSE 'ASSET_UPDATED' END,1,NULL,NEW.asset_id,'asset-audit',CAST(NEW.id AS TEXT),'{}',CAST(round((julianday('now')-2440587.5)*86400000) AS INTEGER));
END;
CREATE TRIGGER sched_bus_security AFTER INSERT ON sched_security_audit WHEN NEW.outcome='DENY' OR NEW.action LIKE '%REVOKED' BEGIN
INSERT INTO sched_bus_aggregates VALUES(coalesce(NEW.owner_id,''),'security',coalesce(NEW.owner_id,'operator'),1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1;
INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES('security-audit:'||NEW.id,NEW.owner_id,'security',coalesce(NEW.owner_id,'operator'),(SELECT seq FROM sched_bus_aggregates WHERE owner_key=coalesce(NEW.owner_id,'') AND aggregate_type='security' AND aggregate_id=coalesce(NEW.owner_id,'operator')),CASE WHEN NEW.outcome='DENY' THEN 'SECURITY_ALERT' ELSE 'PERMISSION_REVOKED' END,1,NULL,NULL,'security-audit',NEW.id,json_object('code',NEW.reason),NEW.at_ms);
END;
CREATE TRIGGER sched_bus_worker AFTER INSERT ON sched_registry_events WHEN NEW.kind IN('REGISTERED','UNREGISTERED','REVOKED','HEARTBEAT_LOST') BEGIN
INSERT INTO sched_bus_aggregates VALUES(coalesce((SELECT owner_id FROM sched_workers WHERE id=NEW.worker_id),''),'worker',NEW.worker_id,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1;
INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES('worker:'||NEW.id,(SELECT owner_id FROM sched_workers WHERE id=NEW.worker_id),'worker',NEW.worker_id,(SELECT seq FROM sched_bus_aggregates WHERE owner_key=coalesce((SELECT owner_id FROM sched_workers WHERE id=NEW.worker_id),'') AND aggregate_type='worker' AND aggregate_id=NEW.worker_id),CASE WHEN NEW.kind='REGISTERED' THEN 'WORKER_RECOVERED' ELSE 'WORKER_OFFLINE' END,1,NULL,NULL,'worker',NEW.id,'{}',NEW.at_ms);
END;
CREATE TRIGGER sched_bus_checkpoint AFTER INSERT ON sched_checkpoints BEGIN
INSERT INTO sched_bus_aggregates VALUES(coalesce(NEW.owner_id,''),'task',NEW.task_id,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1;
INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES('checkpoint:'||NEW.id,NEW.owner_id,'task',NEW.task_id,(SELECT seq FROM sched_bus_aggregates WHERE owner_key=coalesce(NEW.owner_id,'') AND aggregate_type='task' AND aggregate_id=NEW.task_id),'TASK_PROGRESS',1,NEW.task_id,NULL,'checkpoint',NEW.id,json_object('checkpointVersion',NEW.seq,'stage',json_extract(NEW.payload,'$.stage')),NEW.created_ms);
END;
CREATE TRIGGER sched_bus_artifact AFTER INSERT ON sched_artifacts BEGIN
INSERT INTO sched_bus_aggregates VALUES(coalesce(NEW.owner_id,''),'task',NEW.task_id,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1;
INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES('artifact:'||NEW.id,NEW.owner_id,'task',NEW.task_id,(SELECT seq FROM sched_bus_aggregates WHERE owner_key=coalesce(NEW.owner_id,'') AND aggregate_type='task' AND aggregate_id=NEW.task_id),'TASK_ARTIFACT_CREATED',1,NEW.task_id,NULL,'artifact',NEW.id,'{}',NEW.created_ms);
INSERT INTO sched_bus_aggregates VALUES(coalesce(NEW.owner_id,''),'task',NEW.task_id,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1;
INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES('artifact-wait:'||NEW.id,NEW.owner_id,'task',NEW.task_id,(SELECT seq FROM sched_bus_aggregates WHERE owner_key=coalesce(NEW.owner_id,'') AND aggregate_type='task' AND aggregate_id=NEW.task_id),'TASK_WAITING_APPROVAL',1,NEW.task_id,NULL,'artifact-wait',NEW.id,json_object('gate','artifact-archive'),NEW.created_ms);
END;
INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms)
 SELECT 'task:'||o.event_id,o.owner_id,'task',o.task_id,row_number() OVER(PARTITION BY o.owner_id,o.task_id ORDER BY o.seq),CASE WHEN o.kind='ARTIFACT_APPROVED' THEN 'TASK_APPROVED' WHEN EXISTS(SELECT 1 FROM sched_bus_types t WHERE t.kind=o.kind AND t.version=1) THEN o.kind ELSE 'INTERNAL_TASK' END,1,o.task_id,NULL,'task',o.event_id,json_object('code',o.kind),o.created_ms FROM sched_outbox o WHERE o.acked_ms IS NULL;
INSERT INTO sched_bus_aggregates SELECT coalesce(owner_id,''),aggregate_type,aggregate_id,max(seq) FROM sched_bus_events GROUP BY owner_id,aggregate_type,aggregate_id;
`;
export const eventDigest = createHash("sha256")
  .update(eventSchemaV7)
  .digest("hex");
export function upgradeEvents(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (Number(db.prepare("PRAGMA user_version").get()?.user_version) !== 6)
      throw Error("V6_REQUIRED");
    db.exec(eventSchemaV7);
    db.prepare("INSERT INTO schema_migrations VALUES(7,?)").run(eventDigest);
    if (db.prepare("PRAGMA foreign_key_check").get()) throw Error("BROKEN_FK");
    db.exec("PRAGMA user_version=7;COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export const eventTriggersV7 = eventSchemaV7.slice(
  eventSchemaV7.indexOf("CREATE TRIGGER"),
  eventSchemaV7.indexOf(
    "INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms)\n SELECT",
  ),
);
