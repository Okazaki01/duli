ALTER TABLE hub.sched_tasks DROP CONSTRAINT sched_tasks_status_check;
ALTER TABLE hub.sched_tasks ADD CONSTRAINT sched_tasks_status_check CHECK(status IN('PENDING','QUEUED','RUNNING','RETRYING','SUCCEEDED','FAILED','EXPIRED','PAUSING','PAUSED','CANCELLING','CANCELLED'));
CREATE TABLE hub.sched_controls(task_id TEXT PRIMARY KEY REFERENCES hub.sched_tasks(id),execution_id TEXT,epoch BIGINT NOT NULL,request_id TEXT NOT NULL,kind TEXT NOT NULL,requested_ms BIGINT NOT NULL,notice_ms BIGINT,timeout_ms BIGINT,cleanup_due BIGINT NOT NULL,cleanup_ms BIGINT,evidence TEXT,checkpoint TEXT,checkpoint_hash TEXT,grant_rev BIGINT NOT NULL,generation TEXT NOT NULL);
CREATE TABLE hub.sched_effects(effect_key TEXT PRIMARY KEY,owner_id uuid NOT NULL,task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),execution_id TEXT NOT NULL,provider TEXT NOT NULL,business_root TEXT NOT NULL,witness_id TEXT NOT NULL,payload_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN('UNSENT','DISPATCHING','SENT','UNKNOWN','CONFIRMED_SUCCESS','CONFIRMED_FAILURE')),receipt TEXT,updated_ms BIGINT NOT NULL);
CREATE INDEX sched_effect_by_task ON hub.sched_effects(task_id,state);

ALTER TABLE hub.sched_controls ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.sched_controls FORCE ROW LEVEL SECURITY;
CREATE POLICY task_control_owner ON hub.sched_controls TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id));
ALTER TABLE hub.sched_effects ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.sched_effects FORCE ROW LEVEL SECURITY;
CREATE POLICY task_effect_owner ON hub.sched_effects TO cpa_scheduler USING(owner_id::text=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
GRANT SELECT,INSERT,UPDATE ON hub.sched_controls,hub.sched_effects TO cpa_scheduler;
CREATE TABLE hub.sched_policies(task_id TEXT PRIMARY KEY REFERENCES hub.sched_tasks(id),asset_id TEXT,version_id TEXT,business_root TEXT,provider TEXT,witness_id TEXT NOT NULL,asset_stamp TEXT NOT NULL,approval_grant BIGINT NOT NULL,approval_generation TEXT NOT NULL,approval_hash TEXT NOT NULL,approval_until BIGINT NOT NULL,budget BIGINT NOT NULL,revision BIGINT NOT NULL);

ALTER TABLE hub.sched_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.sched_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_owner ON hub.sched_policies TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id));
GRANT SELECT,INSERT,UPDATE ON hub.sched_policies TO cpa_scheduler;
CREATE FUNCTION hub.sched_asset_stamp(aid text,vid text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT v.sha256||':'||a.revision||':'||COALESCE((SELECT max(id) FROM hub.audit WHERE asset_id=a.id AND action IN('trash','restore','grant_changed')),0)
 FROM hub.assets a JOIN hub.versions v ON v.asset_id=a.id WHERE a.id::text=aid AND v.id::text=vid AND a.deleted_at IS NULL AND a.revision=v.seq AND v.state='ACTIVE'
 AND (a.space='public' OR a.owner_id::text=current_setting('duli.scheduler_scope',true) OR EXISTS(SELECT 1 FROM hub.grants g WHERE g.asset_id=a.id AND g.grantee::text=current_setting('duli.scheduler_scope',true) AND NOT g.revoked AND g.expires_at>clock_timestamp()))
$$;
REVOKE ALL ON FUNCTION hub.sched_asset_stamp(text,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.sched_asset_stamp(text,text) TO cpa_scheduler;
CREATE TABLE hub.sched_runtime(execution_id TEXT PRIMARY KEY REFERENCES hub.sched_executions(id),task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),pid BIGINT NOT NULL,handle_nonce TEXT NOT NULL,container_id TEXT,container_name TEXT);
ALTER TABLE hub.sched_runtime ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_runtime FORCE ROW LEVEL SECURITY;CREATE POLICY runtime_owner ON hub.sched_runtime TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id));GRANT SELECT,INSERT,UPDATE(container_id) ON hub.sched_runtime TO cpa_scheduler;
