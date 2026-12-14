SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
DO $$ BEGIN IF EXISTS(SELECT 1 FROM hub.sched_tasks WHERE status IN('RUNNING','PAUSING','CANCELLING')) THEN RAISE EXCEPTION 'SCHEDULER_DRAIN_REQUIRED_BEFORE_UPGRADE';END IF;END $$;

CREATE TABLE hub.sched_checkpoints(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),execution_id TEXT REFERENCES hub.sched_executions(id),epoch BIGINT NOT NULL,request_id TEXT NOT NULL,seq BIGINT NOT NULL,schema_version INTEGER NOT NULL,plan_version TEXT NOT NULL,generation TEXT NOT NULL,grant_rev BIGINT NOT NULL,token_hash TEXT NOT NULL,manifest TEXT NOT NULL,payload TEXT,digest TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(state IN('ACTIVE','EXPIRED','PURGED')),created_ms BIGINT NOT NULL,expires_ms BIGINT NOT NULL,UNIQUE(task_id,seq),UNIQUE(task_id,request_id));
CREATE TABLE hub.sched_checkpoint_heads(task_id TEXT PRIMARY KEY REFERENCES hub.sched_tasks(id),checkpoint_id TEXT NOT NULL REFERENCES hub.sched_checkpoints(id));
CREATE TABLE hub.sched_checkpoint_pins(checkpoint_id TEXT NOT NULL REFERENCES hub.sched_checkpoints(id),owner_id TEXT NOT NULL,asset_id TEXT NOT NULL,version_id TEXT NOT NULL,stamp TEXT NOT NULL,released_ms BIGINT,PRIMARY KEY(checkpoint_id,version_id));
CREATE INDEX sched_checkpoint_retention ON hub.sched_checkpoint_pins(asset_id,released_ms);
CREATE TABLE hub.sched_recoveries(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),checkpoint_id TEXT NOT NULL REFERENCES hub.sched_checkpoints(id),from_epoch BIGINT NOT NULL,to_epoch BIGINT NOT NULL,request_hash TEXT NOT NULL,generation TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN('QUEUED','CLAIMED','SUCCEEDED','REJECTED')),execution_id TEXT,created_ms BIGINT NOT NULL);
CREATE UNIQUE INDEX sched_one_recovery_decision ON hub.sched_recoveries(task_id,to_epoch) WHERE status IN('QUEUED','CLAIMED');
CREATE TABLE hub.sched_runtime_hosts(execution_id TEXT PRIMARY KEY REFERENCES hub.sched_executions(id),owner_id TEXT NOT NULL,host_id TEXT NOT NULL,boot_id TEXT NOT NULL,process_birth TEXT NOT NULL);
ALTER TABLE hub.sched_checkpoints ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_checkpoints FORCE ROW LEVEL SECURITY;CREATE POLICY recovery_owner ON hub.sched_checkpoints TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');GRANT SELECT,INSERT,UPDATE ON hub.sched_checkpoints TO cpa_scheduler;
ALTER TABLE hub.sched_checkpoint_heads ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_checkpoint_heads FORCE ROW LEVEL SECURITY;CREATE POLICY recovery_owner ON hub.sched_checkpoint_heads TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id)) WITH CHECK(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id));GRANT SELECT,INSERT,UPDATE ON hub.sched_checkpoint_heads TO cpa_scheduler;
ALTER TABLE hub.sched_checkpoint_pins ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_checkpoint_pins FORCE ROW LEVEL SECURITY;CREATE POLICY recovery_owner ON hub.sched_checkpoint_pins TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');GRANT SELECT,INSERT,UPDATE ON hub.sched_checkpoint_pins TO cpa_scheduler;
ALTER TABLE hub.sched_recoveries ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_recoveries FORCE ROW LEVEL SECURITY;CREATE POLICY recovery_owner ON hub.sched_recoveries TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');GRANT SELECT,INSERT,UPDATE ON hub.sched_recoveries TO cpa_scheduler;
ALTER TABLE hub.sched_runtime_hosts ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_runtime_hosts FORCE ROW LEVEL SECURITY;CREATE POLICY recovery_owner ON hub.sched_runtime_hosts TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');GRANT SELECT,INSERT,UPDATE ON hub.sched_runtime_hosts TO cpa_scheduler;
CREATE FUNCTION hub.sched_retain_asset(aid text,vid text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE result text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(aid,12));
 PERFORM 1 FROM hub.assets WHERE id::text=aid AND purge_state='retained' AND deleted_at IS NULL FOR SHARE;
 IF NOT FOUND THEN RETURN NULL;END IF;
 PERFORM 1 FROM hub.grants WHERE asset_id::text=aid AND grantee::text=current_setting('duli.scheduler_scope',true) FOR SHARE;
 SELECT hub.sched_asset_stamp(aid,vid) INTO result;RETURN result;
END $$;
REVOKE ALL ON FUNCTION hub.sched_retain_asset(text,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.sched_retain_asset(text,text) TO cpa_scheduler;
CREATE OR REPLACE FUNCTION hub.purge_blocked(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT NOT EXISTS(SELECT 1 FROM hub.assets WHERE id=$1 AND owner_id=hub.actor() AND deleted_at IS NOT NULL)
 OR EXISTS(SELECT 1 FROM hub.refs r JOIN hub.versions v ON v.id=r.version_id WHERE v.asset_id=$1)
 OR EXISTS(SELECT 1 FROM hub.relations r JOIN hub.versions v ON r.kind='source_version' AND v.id::text=r.target WHERE v.asset_id=$1)
 OR EXISTS(SELECT 1 FROM hub.sched_checkpoint_pins p WHERE p.asset_id=$1::text AND p.released_ms IS NULL)
$$;
CREATE FUNCTION hub.sched_resource_info(aid text,vid text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT jsonb_build_object('key',v.storage_key,'version',v.store_version,'bucket',v.storage_bucket,'sha256',v.sha256,'size',v.size_bytes)
 FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE a.id::text=aid AND v.id::text=vid AND hub.sched_asset_stamp(aid,vid) IS NOT NULL
$$;
REVOKE ALL ON FUNCTION hub.sched_resource_info(text,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.sched_resource_info(text,text) TO cpa_scheduler;
