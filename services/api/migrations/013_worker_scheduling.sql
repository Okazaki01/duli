CREATE TABLE hub.sched_head(singleton INTEGER PRIMARY KEY CHECK(singleton=1),last_ms BIGINT NOT NULL,generation uuid NOT NULL DEFAULT gen_random_uuid());
INSERT INTO hub.sched_head(singleton,last_ms) VALUES(1,0);
CREATE TABLE hub.sched_workers(id TEXT PRIMARY KEY,owner_id uuid NOT NULL REFERENCES identity.users(id),caps TEXT NOT NULL,auth_rev BIGINT NOT NULL CHECK(auth_rev>0),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),enrol_until BIGINT NOT NULL DEFAULT 0,enrol_gen TEXT,enrol_hash TEXT UNIQUE,session_hash TEXT UNIQUE,session_gen TEXT,heartbeat_until BIGINT NOT NULL DEFAULT 0,last_beat BIGINT NOT NULL DEFAULT 0);
CREATE TABLE hub.sched_tasks(id TEXT PRIMARY KEY,owner_id uuid NOT NULL REFERENCES identity.users(id),cap TEXT NOT NULL CHECK(cap IN ('verify','summarize')),input_text TEXT NOT NULL,priority INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL CHECK(status IN('PENDING','QUEUED','RUNNING','RETRYING','SUCCEEDED','FAILED','EXPIRED')),revision BIGINT NOT NULL DEFAULT 0,seq BIGINT NOT NULL DEFAULT 0,epoch BIGINT NOT NULL DEFAULT 0,attempt INTEGER NOT NULL DEFAULT 0,grant_rev BIGINT NOT NULL DEFAULT 1,enabled INTEGER NOT NULL DEFAULT 1,created_ms BIGINT NOT NULL,deadline_ms BIGINT NOT NULL,current_id TEXT,result_hash TEXT,request_hash TEXT NOT NULL);
CREATE TABLE hub.sched_executions(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),worker_id TEXT NOT NULL REFERENCES hub.sched_workers(id),epoch BIGINT NOT NULL,attempt INTEGER NOT NULL,generation TEXT NOT NULL,auth_rev BIGINT NOT NULL,grant_rev BIGINT NOT NULL,session_hash TEXT NOT NULL,token_hash TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN('ACTIVE','FENCED','SUCCEEDED')),started_ms BIGINT NOT NULL,lease_until BIGINT NOT NULL,ended_ms BIGINT,UNIQUE(task_id,epoch),UNIQUE(task_id,attempt));
CREATE UNIQUE INDEX sched_one_active ON hub.sched_executions(task_id) WHERE status='ACTIVE';
CREATE UNIQUE INDEX sched_one_slot ON hub.sched_executions(worker_id) WHERE status='ACTIVE';
CREATE TABLE hub.sched_events(task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),seq BIGINT NOT NULL,kind TEXT NOT NULL,revision BIGINT NOT NULL,at_ms BIGINT NOT NULL,execution_id TEXT,PRIMARY KEY(task_id,seq));
CREATE INDEX sched_queue ON hub.sched_tasks(owner_id,cap,status,priority DESC,created_ms,id);
CREATE INDEX sched_leases ON hub.sched_executions(status,lease_until);

REVOKE ALL ON hub.sched_head,hub.sched_workers,hub.sched_tasks,hub.sched_executions,hub.sched_events FROM PUBLIC,cpa_app,cpa_identity,cpa_worker;
GRANT SELECT, INSERT, UPDATE ON hub.sched_workers,hub.sched_tasks,hub.sched_executions TO cpa_scheduler;
GRANT SELECT,UPDATE(last_ms) ON hub.sched_head TO cpa_scheduler;
GRANT SELECT,INSERT ON hub.sched_events TO cpa_scheduler;
GRANT SELECT(id) ON hub.instance TO cpa_scheduler;

GRANT USAGE ON SCHEMA hub TO cpa_scheduler;

ALTER TABLE hub.sched_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.sched_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY sched_owner ON hub.sched_tasks TO cpa_scheduler
 USING(current_setting('duli.scheduler_scope',true)='*' OR owner_id::text=current_setting('duli.scheduler_scope',true))
 WITH CHECK(current_setting('duli.scheduler_scope',true)='*' OR owner_id::text=current_setting('duli.scheduler_scope',true));
ALTER TABLE hub.sched_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.sched_events FORCE ROW LEVEL SECURITY;
CREATE POLICY sched_visible_task ON hub.sched_events TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id)) WITH CHECK(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id));

CREATE TABLE hub.sched_registry_events(id TEXT PRIMARY KEY,worker_id TEXT NOT NULL REFERENCES hub.sched_workers(id),kind TEXT NOT NULL,auth_rev BIGINT NOT NULL,generation TEXT NOT NULL,at_ms BIGINT NOT NULL);
GRANT SELECT,INSERT ON hub.sched_registry_events TO cpa_scheduler;
