SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE;

CREATE TABLE hub.sched_bus_types(kind TEXT NOT NULL,version INTEGER NOT NULL,category TEXT NOT NULL,title TEXT NOT NULL,notify INTEGER NOT NULL,expose INTEGER NOT NULL,PRIMARY KEY(kind,version));
CREATE TABLE hub.sched_bus_aggregates(owner_key TEXT NOT NULL,aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,seq BIGINT NOT NULL,PRIMARY KEY(owner_key,aggregate_type,aggregate_id));
CREATE TABLE hub.sched_bus_events(event_id TEXT PRIMARY KEY,owner_id TEXT,aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,seq BIGINT NOT NULL,kind TEXT NOT NULL,event_version INTEGER NOT NULL,task_id TEXT,asset_id TEXT,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,payload TEXT NOT NULL DEFAULT '{}',payload_identity TEXT NOT NULL DEFAULT '',created_ms BIGINT NOT NULL,purged_ms BIGINT,UNIQUE(source_kind,source_id),UNIQUE(owner_id,aggregate_type,aggregate_id,seq));
CREATE TABLE hub.sched_bus_deliveries(event_id TEXT NOT NULL REFERENCES hub.sched_bus_events(event_id),consumer TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','LEASED','DELIVERED','DEAD')),attempts INTEGER NOT NULL DEFAULT 0,available_ms BIGINT NOT NULL,lease_until BIGINT NOT NULL DEFAULT 0,lease_token TEXT,last_code TEXT,delivered_ms BIGINT,PRIMARY KEY(event_id,consumer));
CREATE INDEX sched_bus_ready ON hub.sched_bus_deliveries(state,available_ms,lease_until);
CREATE TABLE hub.sched_bus_inbox(event_id TEXT NOT NULL REFERENCES hub.sched_bus_events(event_id),consumer TEXT NOT NULL,consumer_version INTEGER NOT NULL,owner_key TEXT NOT NULL,aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,seq BIGINT NOT NULL,consumed_ms BIGINT NOT NULL,PRIMARY KEY(event_id,consumer));
CREATE TABLE hub.sched_bus_consumer_heads(consumer TEXT NOT NULL,owner_key TEXT NOT NULL,aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,seq BIGINT NOT NULL,PRIMARY KEY(consumer,owner_key,aggregate_type,aggregate_id));
CREATE TABLE hub.sched_bus_dead(event_id TEXT NOT NULL,consumer TEXT NOT NULL,failures INTEGER NOT NULL,error_code TEXT NOT NULL,first_ms BIGINT NOT NULL,last_ms BIGINT NOT NULL,resolved_ms BIGINT,PRIMARY KEY(event_id,consumer),FOREIGN KEY(event_id,consumer) REFERENCES hub.sched_bus_deliveries(event_id,consumer));
CREATE TABLE hub.sched_bus_audit(id TEXT PRIMARY KEY,event_id TEXT NOT NULL,consumer TEXT NOT NULL,action TEXT NOT NULL,code TEXT NOT NULL,at_ms BIGINT NOT NULL);
CREATE TABLE hub.sched_feed_heads(owner_id TEXT PRIMARY KEY,last_seq BIGINT NOT NULL DEFAULT 0,floor_seq BIGINT NOT NULL DEFAULT 0);
CREATE TABLE hub.sched_feed(owner_id TEXT NOT NULL,seq BIGINT NOT NULL,event_id TEXT NOT NULL REFERENCES hub.sched_bus_events(event_id),created_ms BIGINT NOT NULL,PRIMARY KEY(owner_id,seq),UNIQUE(owner_id,event_id));
CREATE TABLE hub.sched_notifications(id TEXT PRIMARY KEY,event_id TEXT NOT NULL UNIQUE REFERENCES hub.sched_bus_events(event_id),owner_id TEXT NOT NULL,category TEXT NOT NULL,title TEXT NOT NULL,created_ms BIGINT NOT NULL,read_ms BIGINT);
CREATE INDEX sched_notifications_owner ON hub.sched_notifications(owner_id,created_ms DESC,id);
INSERT INTO hub.sched_bus_types VALUES('NOTIFICATIONS_READ',1,'system','通知已读状态已更新',0,1);
INSERT INTO hub.sched_bus_types VALUES('SYSTEM_NOTICE',1,'system','系统状态已更新',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_CREATED',1,'task','任务已创建',0,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_QUEUED',1,'task','任务已排队',0,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_STARTED',1,'task','任务开始执行',0,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_PROGRESS',1,'task','任务进度已更新',0,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_WAITING_APPROVAL',1,'approval','产物等待归档确认',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_APPROVED',1,'approval','产物已获批准',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_REJECTED',1,'approval','审批已拒绝',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_PAUSED',1,'task','任务已暂停',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_RESUMED',1,'task','任务已恢复',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_RETRYING',1,'task','任务正在重试',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_CANCELLING',1,'task','正在安全停止任务',0,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_CANCELLED',1,'task','任务已取消',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_SUCCEEDED',1,'task','任务执行完成',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_FAILED',1,'task','任务执行失败',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_EXPIRED',1,'task','任务已超时',1,1);
INSERT INTO hub.sched_bus_types VALUES('TASK_ARTIFACT_CREATED',1,'asset','任务产物已生成',0,1);
INSERT INTO hub.sched_bus_types VALUES('ASSET_CREATED',1,'asset','新资料已导入',1,1);
INSERT INTO hub.sched_bus_types VALUES('ASSET_UPDATED',1,'asset','资料版本已更新',1,1);
INSERT INTO hub.sched_bus_types VALUES('ASSET_DELETED',1,'asset','资料已删除或移入回收站',1,1);
INSERT INTO hub.sched_bus_types VALUES('PERMISSION_REVOKED',1,'security','访问授权已撤销',1,1);
INSERT INTO hub.sched_bus_types VALUES('WORKER_OFFLINE',1,'system','执行器已离线',0,1);
INSERT INTO hub.sched_bus_types VALUES('WORKER_RECOVERED',1,'system','执行器已上线',0,1);
INSERT INTO hub.sched_bus_types VALUES('SECURITY_ALERT',1,'security','安全操作被拒绝',1,1);
INSERT INTO hub.sched_bus_types VALUES('INTERNAL_TASK',1,'system','内部任务记录',0,0);
GRANT SELECT,INSERT,UPDATE ON hub.sched_bus_events TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_bus_deliveries TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_bus_inbox TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_bus_consumer_heads TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_bus_dead TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_bus_audit TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_feed_heads TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_feed TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_notifications TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_bus_types TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_bus_aggregates TO cpa_scheduler;
ALTER TABLE hub.sched_bus_events ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_bus_events FORCE ROW LEVEL SECURITY;CREATE POLICY bus_owner ON hub.sched_bus_events TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
ALTER TABLE hub.sched_feed ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_feed FORCE ROW LEVEL SECURITY;CREATE POLICY bus_owner ON hub.sched_feed TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
ALTER TABLE hub.sched_feed_heads ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_feed_heads FORCE ROW LEVEL SECURITY;CREATE POLICY bus_owner ON hub.sched_feed_heads TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
ALTER TABLE hub.sched_notifications ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_notifications FORCE ROW LEVEL SECURITY;CREATE POLICY bus_owner ON hub.sched_notifications TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
CREATE FUNCTION hub.bus_lock() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE$$;
REVOKE ALL ON FUNCTION hub.bus_lock() FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.bus_lock() TO cpa_app;
CREATE FUNCTION hub.bus_emit(o text,t text,a text,k text,source text,sid text,task text,asset text,ms BIGINT,body text DEFAULT '{}') RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE n BIGINT;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 IF EXISTS(SELECT 1 FROM hub.sched_bus_events WHERE source_kind=source AND source_id=sid) THEN RETURN;END IF;
 INSERT INTO hub.sched_bus_aggregates VALUES(coalesce(o,''),t,a,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=hub.sched_bus_aggregates.seq+1 RETURNING seq INTO n;
 INSERT INTO hub.sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES(source||':'||sid,o,t,a,n,k,1,task,asset,source,sid,body,ms);
END $$;
REVOKE ALL ON FUNCTION hub.bus_emit(text,text,text,text,text,text,text,text,BIGINT,text) FROM PUBLIC;
CREATE FUNCTION hub.bus_deliveries_trigger() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$BEGIN
 UPDATE hub.sched_bus_events SET payload_identity=encode(convert_to(NEW.payload,'UTF8'),'hex') WHERE event_id=NEW.event_id;
 INSERT INTO hub.sched_bus_deliveries(event_id,consumer,available_ms) VALUES(NEW.event_id,'task-projection',NEW.created_ms),(NEW.event_id,'notification-center',NEW.created_ms);RETURN NEW;END$$;
CREATE TRIGGER bus_deliveries AFTER INSERT ON hub.sched_bus_events FOR EACH ROW EXECUTE FUNCTION hub.bus_deliveries_trigger();
CREATE FUNCTION hub.bus_source_trigger() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE o text;k text;ms BIGINT;BEGIN
 ms:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 IF TG_TABLE_NAME='sched_outbox' THEN
  k:=CASE WHEN NEW.kind='ARTIFACT_APPROVED' THEN 'TASK_APPROVED' WHEN EXISTS(SELECT 1 FROM hub.sched_bus_types WHERE kind=NEW.kind AND version=1) THEN NEW.kind ELSE 'INTERNAL_TASK' END;
  PERFORM hub.bus_emit(NEW.owner_id, 'task',NEW.task_id,k,'task',NEW.event_id,NEW.task_id,NULL,NEW.created_ms,json_build_object('code',NEW.kind)::text);
 ELSIF TG_TABLE_NAME='audit' THEN
  IF NEW.action IN('import','import_duplicate','trash','restore','purge') THEN
   SELECT owner_id::text INTO o FROM hub.assets WHERE id=NEW.asset_id;
   k:=CASE WHEN NEW.action IN('trash','purge') THEN 'ASSET_DELETED' WHEN NEW.action='restore' THEN 'ASSET_UPDATED' WHEN coalesce((SELECT seq FROM hub.versions WHERE id=NEW.version_id),1)=1 THEN 'ASSET_CREATED' ELSE 'ASSET_UPDATED' END;
   PERFORM hub.bus_emit(o,'asset',NEW.asset_id::text,k,'asset-audit',NEW.id::text,NULL,NEW.asset_id::text,ms);
  END IF;
 ELSIF TG_TABLE_NAME='sched_security_audit' THEN
  IF NEW.outcome='DENY' OR NEW.action LIKE '%REVOKED' THEN PERFORM hub.bus_emit(NEW.owner_id,'security',coalesce(NEW.owner_id,'operator'),CASE WHEN NEW.outcome='DENY' THEN 'SECURITY_ALERT' ELSE 'PERMISSION_REVOKED' END,'security-audit',NEW.id,NULL,NULL,NEW.at_ms,json_build_object('code',NEW.reason)::text);END IF;
 ELSIF TG_TABLE_NAME='sched_registry_events' THEN
  IF NEW.kind IN('REGISTERED','UNREGISTERED','REVOKED','HEARTBEAT_LOST') THEN SELECT owner_id::text INTO o FROM hub.sched_workers WHERE id=NEW.worker_id;PERFORM hub.bus_emit(o,'worker',NEW.worker_id,CASE WHEN NEW.kind='REGISTERED' THEN 'WORKER_RECOVERED' ELSE 'WORKER_OFFLINE' END,'worker',NEW.id,NULL,NULL,NEW.at_ms);END IF;
 ELSIF TG_TABLE_NAME='sched_checkpoints' THEN PERFORM hub.bus_emit(NEW.owner_id,'task',NEW.task_id,'TASK_PROGRESS','checkpoint',NEW.id,NEW.task_id,NULL,NEW.created_ms,json_build_object('checkpointVersion',NEW.seq,'stage',NEW.payload::jsonb->>'stage')::text);
 ELSIF TG_TABLE_NAME='sched_artifacts' THEN PERFORM hub.bus_emit(NEW.owner_id,'task',NEW.task_id,'TASK_ARTIFACT_CREATED','artifact',NEW.id,NEW.task_id,NULL,NEW.created_ms);PERFORM hub.bus_emit(NEW.owner_id,'task',NEW.task_id,'TASK_WAITING_APPROVAL','artifact-wait',NEW.id,NEW.task_id,NULL,NEW.created_ms,json_build_object('gate','artifact-archive')::text);
 END IF;RETURN NEW;END $$;
CREATE TRIGGER bus_source AFTER INSERT ON hub.sched_outbox FOR EACH ROW EXECUTE FUNCTION hub.bus_source_trigger();
CREATE TRIGGER bus_source AFTER INSERT ON hub.audit FOR EACH ROW EXECUTE FUNCTION hub.bus_source_trigger();
CREATE TRIGGER bus_source AFTER INSERT ON hub.sched_security_audit FOR EACH ROW EXECUTE FUNCTION hub.bus_source_trigger();
CREATE TRIGGER bus_source AFTER INSERT ON hub.sched_registry_events FOR EACH ROW EXECUTE FUNCTION hub.bus_source_trigger();
CREATE TRIGGER bus_source AFTER INSERT ON hub.sched_checkpoints FOR EACH ROW EXECUTE FUNCTION hub.bus_source_trigger();
CREATE TRIGGER bus_source AFTER INSERT ON hub.sched_artifacts FOR EACH ROW EXECUTE FUNCTION hub.bus_source_trigger();
DO $$ DECLARE r RECORD;k text;BEGIN FOR r IN SELECT * FROM hub.sched_outbox WHERE acked_ms IS NULL ORDER BY owner_id,task_id,seq LOOP
 k:=CASE WHEN r.kind='ARTIFACT_APPROVED' THEN 'TASK_APPROVED' WHEN EXISTS(SELECT 1 FROM hub.sched_bus_types WHERE kind=r.kind AND version=1) THEN r.kind ELSE 'INTERNAL_TASK' END;
 PERFORM hub.bus_emit(r.owner_id,'task',r.task_id,k,'task',r.event_id,r.task_id,NULL,r.created_ms,json_build_object('code',r.kind)::text);END LOOP;END$$;
CREATE FUNCTION hub.bus_asset_visible(aid text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE a hub.assets;o text;BEGIN
 o:=current_setting('duli.scheduler_scope',true);
 SELECT * INTO a FROM hub.assets WHERE id::text=aid FOR SHARE;
 IF NOT FOUND THEN RETURN false;END IF;
 IF a.owner_id::text=o THEN RETURN true;END IF;
 IF a.deleted_at IS NOT NULL OR a.purge_state<>'retained' THEN RETURN false;END IF;
 IF a.space='public' THEN RETURN true;END IF;
 IF a.rights<>'public-distribution' THEN RETURN false;END IF;
 PERFORM 1 FROM hub.grants g WHERE g.asset_id=a.id AND g.grantee::text=o AND NOT g.revoked AND g.expires_at>clock_timestamp() FOR SHARE;
 RETURN FOUND;
END$$;
REVOKE ALL ON FUNCTION hub.bus_asset_visible(text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.bus_asset_visible(text) TO cpa_scheduler;
CREATE FUNCTION hub.bus_visible(eid text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE e hub.sched_bus_events;t hub.sched_tasks;p hub.sched_policies;o text;
BEGIN
 o:=current_setting('duli.scheduler_scope',true);SELECT * INTO e FROM hub.sched_bus_events WHERE event_id=eid AND owner_id=o;
 IF NOT FOUND THEN RETURN false;END IF;
 IF e.task_id IS NOT NULL THEN
  SELECT * INTO t FROM hub.sched_tasks WHERE id=e.task_id AND owner_id::text=o AND enabled=1 FOR SHARE;
  IF NOT FOUND OR NOT hub.security_origin_valid(e.task_id) THEN RETURN false;END IF;
  SELECT * INTO p FROM hub.sched_policies WHERE task_id=e.task_id;
  IF p.asset_id IS NOT NULL AND hub.sched_retain_asset(p.asset_id,p.version_id) IS DISTINCT FROM p.asset_stamp THEN RETURN false;END IF;
 END IF;
 IF e.asset_id IS NOT NULL AND NOT hub.bus_asset_visible(e.asset_id) THEN RETURN false;END IF;
 RETURN true;
END$$;
REVOKE ALL ON FUNCTION hub.bus_visible(text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.bus_visible(text) TO cpa_scheduler;
GRANT DELETE ON hub.sched_notifications,hub.sched_feed TO cpa_scheduler;
CREATE FUNCTION hub.bus_grant_trigger() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
BEGIN
 IF NEW.revoked AND NOT OLD.revoked THEN
  PERFORM hub.bus_emit(NEW.grantee::text,'security',NEW.grantee::text,'PERMISSION_REVOKED','asset-permission',gen_random_uuid()::text,NULL,NULL,floor(extract(epoch from clock_timestamp())*1000)::bigint,json_build_object('code','ASSET_GRANT_REVOKED')::text);
 END IF;RETURN NEW;
END$$;
CREATE TRIGGER bus_grant_revocation AFTER UPDATE ON hub.grants FOR EACH ROW EXECUTE FUNCTION hub.bus_grant_trigger();
