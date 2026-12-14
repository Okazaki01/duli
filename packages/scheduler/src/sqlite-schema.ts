export const schedulerSchemaV2 = `CREATE TABLE sched_head(singleton INTEGER PRIMARY KEY CHECK(singleton=1),last_ms BIGINT NOT NULL);
INSERT INTO sched_head VALUES(1,0);
CREATE TABLE sched_workers(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,caps TEXT NOT NULL,auth_rev BIGINT NOT NULL CHECK(auth_rev>0),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),enrol_until BIGINT NOT NULL DEFAULT 0,enrol_gen TEXT,enrol_hash TEXT UNIQUE,session_hash TEXT UNIQUE,session_gen TEXT,heartbeat_until BIGINT NOT NULL DEFAULT 0,last_beat BIGINT NOT NULL DEFAULT 0);
CREATE TABLE sched_tasks(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,cap TEXT NOT NULL CHECK(cap IN ('verify','summarize')),input_text TEXT NOT NULL,priority INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL CHECK(status IN('PENDING','QUEUED','RUNNING','RETRYING','SUCCEEDED','FAILED','EXPIRED')),revision BIGINT NOT NULL DEFAULT 0,seq BIGINT NOT NULL DEFAULT 0,epoch BIGINT NOT NULL DEFAULT 0,attempt INTEGER NOT NULL DEFAULT 0,grant_rev BIGINT NOT NULL DEFAULT 1,enabled INTEGER NOT NULL DEFAULT 1,created_ms BIGINT NOT NULL,deadline_ms BIGINT NOT NULL,current_id TEXT,result_hash TEXT,request_hash TEXT NOT NULL);
CREATE TABLE sched_executions(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES sched_tasks(id),worker_id TEXT NOT NULL REFERENCES sched_workers(id),epoch BIGINT NOT NULL,attempt INTEGER NOT NULL,generation TEXT NOT NULL,auth_rev BIGINT NOT NULL,grant_rev BIGINT NOT NULL,session_hash TEXT NOT NULL,token_hash TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN('ACTIVE','FENCED','SUCCEEDED')),started_ms BIGINT NOT NULL,lease_until BIGINT NOT NULL,ended_ms BIGINT,UNIQUE(task_id,epoch),UNIQUE(task_id,attempt));
CREATE UNIQUE INDEX sched_one_active ON sched_executions(task_id) WHERE status='ACTIVE';
CREATE UNIQUE INDEX sched_one_slot ON sched_executions(worker_id) WHERE status='ACTIVE';
CREATE TABLE sched_events(task_id TEXT NOT NULL REFERENCES sched_tasks(id),seq BIGINT NOT NULL,kind TEXT NOT NULL,revision BIGINT NOT NULL,at_ms BIGINT NOT NULL,execution_id TEXT,PRIMARY KEY(task_id,seq));
CREATE INDEX sched_queue ON sched_tasks(owner_id,cap,status,priority DESC,created_ms,id);
CREATE INDEX sched_leases ON sched_executions(status,lease_until);

CREATE TABLE sched_registry_events(id TEXT PRIMARY KEY,worker_id TEXT NOT NULL REFERENCES sched_workers(id),kind TEXT NOT NULL,auth_rev BIGINT NOT NULL,generation TEXT NOT NULL,at_ms BIGINT NOT NULL);
`;
