SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
DO $$ BEGIN IF EXISTS(SELECT 1 FROM hub.sched_tasks WHERE status IN('RUNNING','PAUSING','CANCELLING')) THEN RAISE EXCEPTION 'SCHEDULER_DRAIN_REQUIRED_BEFORE_UPGRADE';END IF;END $$;
ALTER TABLE identity.sessions ADD COLUMN permission_revision BIGINT NOT NULL DEFAULT 1;

CREATE TABLE hub.sched_security_head(singleton INTEGER PRIMARY KEY CHECK(singleton=1),seq BIGINT NOT NULL,last_hash TEXT NOT NULL);
INSERT INTO hub.sched_security_head VALUES(1,0,'');
CREATE TABLE hub.sched_security_audit(id TEXT PRIMARY KEY,seq BIGINT NOT NULL UNIQUE,owner_id TEXT,task_id TEXT,actor_kind TEXT NOT NULL,subject TEXT NOT NULL,action TEXT NOT NULL,outcome TEXT NOT NULL,reason TEXT NOT NULL,request_id TEXT NOT NULL,at_ms BIGINT NOT NULL,previous_hash TEXT NOT NULL,row_hash TEXT NOT NULL);
CREATE INDEX sched_security_owner ON hub.sched_security_audit(owner_id,seq);
CREATE TABLE hub.sched_approval_devices(kind TEXT NOT NULL,approval_id TEXT NOT NULL,owner_id TEXT NOT NULL,session_id TEXT NOT NULL,session_revision BIGINT NOT NULL,PRIMARY KEY(kind,approval_id));
CREATE TABLE hub.sched_task_origins(task_id TEXT PRIMARY KEY REFERENCES hub.sched_tasks(id),owner_id TEXT NOT NULL,session_id TEXT NOT NULL,session_revision BIGINT NOT NULL);
CREATE TABLE hub.sched_extensions(digest TEXT PRIMARY KEY,manifest TEXT NOT NULL,registered_ms BIGINT NOT NULL);
CREATE TABLE hub.sched_file_roots(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,path TEXT NOT NULL,identity TEXT NOT NULL,revision BIGINT NOT NULL DEFAULT 1,revoked INTEGER NOT NULL DEFAULT 0,created_ms BIGINT NOT NULL);
CREATE TABLE hub.sched_tool_grants(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),subject TEXT NOT NULL,tools TEXT NOT NULL,asset_id TEXT,version_id TEXT,root_id TEXT REFERENCES hub.sched_file_roots(id),root_revision BIGINT,grant_rev BIGINT NOT NULL,generation TEXT NOT NULL,snapshot TEXT NOT NULL,snapshot_hash TEXT NOT NULL,expires_ms BIGINT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,revision BIGINT NOT NULL DEFAULT 1,decision_id TEXT NOT NULL,request_hash TEXT NOT NULL,UNIQUE(owner_id,decision_id));
ALTER TABLE hub.sched_security_audit ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_security_audit FORCE ROW LEVEL SECURITY;CREATE POLICY security_owner ON hub.sched_security_audit TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
ALTER TABLE hub.sched_task_origins ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_task_origins FORCE ROW LEVEL SECURITY;CREATE POLICY security_owner ON hub.sched_task_origins TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
ALTER TABLE hub.sched_file_roots ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_file_roots FORCE ROW LEVEL SECURITY;CREATE POLICY security_owner ON hub.sched_file_roots TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
ALTER TABLE hub.sched_tool_grants ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_tool_grants FORCE ROW LEVEL SECURITY;CREATE POLICY security_owner ON hub.sched_tool_grants TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');
GRANT SELECT,INSERT ON hub.sched_security_audit,hub.sched_task_origins,hub.sched_extensions TO cpa_scheduler;
GRANT UPDATE ON hub.sched_task_origins TO cpa_scheduler;
GRANT SELECT,INSERT,UPDATE ON hub.sched_file_roots,hub.sched_tool_grants TO cpa_scheduler;
GRANT SELECT,UPDATE(seq,last_hash) ON hub.sched_security_head TO cpa_scheduler;
DO $$ BEGIN IF EXISTS(SELECT 1 FROM hub.sched_artifacts a LEFT JOIN hub.sched_archives r ON r.artifact_id=a.id WHERE r.artifact_id IS NULL) THEN RAISE EXCEPTION 'CANDIDATE_DECISION_REQUIRED_BEFORE_SECURITY_UPGRADE';END IF;END $$;
INSERT INTO hub.sched_task_origins SELECT id,owner_id::text,CASE WHEN status IN('SUCCEEDED','FAILED','CANCELLED','EXPIRED') THEN 'legacy-terminal-facts' ELSE 'unverified-legacy' END,0 FROM hub.sched_tasks;
UPDATE hub.sched_tasks SET enabled=0,grant_rev=grant_rev+1 WHERE status NOT IN('SUCCEEDED','FAILED','CANCELLED','EXPIRED');
UPDATE hub.sched_workers SET enabled=0,auth_rev=auth_rev+1,enrol_hash=NULL,session_hash=NULL,session_gen=NULL,heartbeat_until=0;
CREATE FUNCTION hub.security_require_session(sid text,owner text,revision BIGINT DEFAULT NULL) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
BEGIN
 PERFORM 1 FROM identity.sessions s WHERE s.id::text=sid AND s.owner_id::text=owner AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND (revision IS NULL OR s.permission_revision=revision) FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'DEVICE_SESSION_REVOKED';END IF;
END $$;
REVOKE ALL ON FUNCTION hub.security_require_session(text,text,BIGINT) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.security_require_session(text,text,BIGINT) TO cpa_app,cpa_scheduler;
CREATE FUNCTION hub.security_assert_task(tid text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE o hub.sched_task_origins;
BEGIN
 SELECT * INTO o FROM hub.sched_task_origins WHERE task_id=tid;
 IF FOUND THEN PERFORM hub.security_require_session(o.session_id,o.owner_id,o.session_revision);END IF;
END $$;
REVOKE ALL ON FUNCTION hub.security_assert_task(text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.security_assert_task(text) TO cpa_app,cpa_scheduler;
CREATE FUNCTION hub.security_revoke_session(actor text,sid text,caller text DEFAULT NULL) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE t RECORD;q BIGINT;r BIGINT;n BIGINT;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 IF caller IS NOT NULL THEN PERFORM hub.security_require_session(caller,actor,NULL);END IF;
 UPDATE identity.sessions SET revoked_at=clock_timestamp(),permission_revision=permission_revision+1 WHERE id::text=sid AND owner_id::text=actor AND revoked_at IS NULL;
 IF NOT FOUND THEN RETURN false;END IF;
 n:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 FOR t IN SELECT st.id FROM hub.sched_tasks st JOIN hub.sched_task_origins o ON o.task_id=st.id WHERE o.session_id=sid AND st.enabled=1 LOOP
  UPDATE hub.sched_tasks SET enabled=0,grant_rev=grant_rev+1,revision=revision+1,seq=seq+1 WHERE id=t.id RETURNING seq,revision INTO q,r;
  INSERT INTO hub.sched_events VALUES(t.id,q,'TASK_DEVICE_REVOKED',r,n,NULL);
  INSERT INTO hub.sched_outbox(event_id,owner_id,task_id,seq,kind,created_ms) VALUES(t.id||':'||q,actor,t.id,q,'TASK_DEVICE_REVOKED',n);
 END LOOP;
 PERFORM hub.security_identity_audit(actor,sid,'DEVICE_REVOKED','ALLOW','SESSION_REVOKED');
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION hub.security_revoke_session(text,text,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.security_revoke_session(text,text,text) TO cpa_identity;
CREATE FUNCTION hub.security_origin_valid(tid text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE o hub.sched_task_origins;
BEGIN
 SELECT * INTO o FROM hub.sched_task_origins WHERE task_id=tid;
 IF NOT FOUND THEN RETURN false;END IF;
 IF o.session_id IN('trusted-machine','legacy-terminal-facts') THEN RETURN true;END IF;
 IF o.session_id='unverified-legacy' THEN RETURN false;END IF;
 PERFORM 1 FROM identity.sessions s WHERE s.id::text=o.session_id AND s.owner_id::text=o.owner_id AND s.permission_revision=o.session_revision AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() FOR SHARE;
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION hub.security_origin_valid(text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.security_origin_valid(text) TO cpa_app,cpa_scheduler;
GRANT USAGE ON SCHEMA hub TO cpa_identity;
CREATE FUNCTION hub.security_lock_request(sid text,owner text,revision BIGINT) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 PERFORM hub.security_require_session(sid,owner,revision);
END $$;
REVOKE ALL ON FUNCTION hub.security_lock_request(text,text,BIGINT) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.security_lock_request(text,text,BIGINT) TO cpa_app;
CREATE FUNCTION hub.security_identity_audit(owner text,subject text,action text,outcome text,reason text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE q BIGINT;prev text;rid text;req text;n BIGINT;digest text;
BEGIN
 IF action NOT IN('DEVICE_AUTH_DENIED','DEVICE_LOGIN','DEVICE_REVOKED','DEVICE_LOGOUT') OR outcome NOT IN('ALLOW','DENY') OR reason !~ '^[A-Z_]{1,80}$' OR subject !~ '^[a-zA-Z0-9-]{0,80}$' THEN RAISE EXCEPTION 'AUDIT_INPUT_REJECTED';END IF;
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 SELECT seq+1,last_hash INTO q,prev FROM hub.sched_security_head WHERE singleton=1 FOR UPDATE;
 rid:=gen_random_uuid()::text;req:=gen_random_uuid()::text;n:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 digest:=encode(sha256(convert_to(concat_ws('|',prev,rid,q,coalesce(owner,''),'','device',subject,action,outcome,reason,req,n),'UTF8')),'hex');
 INSERT INTO hub.sched_security_audit VALUES(rid,q,owner,NULL,'device',subject,action,outcome,reason,req,n,prev,digest);
 UPDATE hub.sched_security_head SET seq=q,last_hash=digest WHERE singleton=1;
END $$;
REVOKE ALL ON FUNCTION hub.security_identity_audit(text,text,text,text,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.security_identity_audit(text,text,text,text,text) TO cpa_identity;

CREATE OR REPLACE FUNCTION hub.sched_archive_gate(aid text,uid uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE a hub.sched_artifacts;t hub.sched_tasks;r hub.sched_archives;s jsonb;g text;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 SELECT * INTO a FROM hub.sched_artifacts WHERE id=aid AND owner_id=hub.actor()::text FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ARTIFACT_NOT_FOUND';END IF;
 SELECT * INTO t FROM hub.sched_tasks WHERE id=a.task_id;
 IF NOT hub.security_origin_valid(t.id) THEN RAISE EXCEPTION 'DEVICE_SESSION_REVOKED';END IF;
 PERFORM set_config('duli.scheduler_scope',hub.actor()::text,true);
 IF EXISTS(SELECT 1 FROM hub.sched_policies p WHERE p.task_id=t.id AND p.asset_id IS NOT NULL) THEN
  PERFORM 1 FROM hub.assets ast WHERE ast.id::text=(SELECT asset_id FROM hub.sched_policies WHERE task_id=t.id) FOR SHARE;
  PERFORM 1 FROM hub.grants gr WHERE gr.asset_id::text=(SELECT asset_id FROM hub.sched_policies WHERE task_id=t.id) AND gr.grantee=hub.actor() FOR SHARE;
  IF EXISTS(SELECT 1 FROM hub.sched_policies p WHERE p.task_id=t.id AND p.asset_id IS NOT NULL AND hub.sched_asset_stamp(p.asset_id,p.version_id) IS DISTINCT FROM p.asset_stamp) THEN RAISE EXCEPTION 'SOURCE_PERMISSION_CHANGED';END IF;
 END IF;
 SELECT generation INTO g FROM hub.sched_head WHERE singleton=1;
 IF t.enabled<>1 OR a.grant_rev<>t.grant_rev OR t.status<>'SUCCEEDED' THEN RAISE EXCEPTION 'ARCHIVE_PERMISSION_CHANGED';END IF;
 SELECT * INTO r FROM hub.sched_archives WHERE artifact_id=aid;
 IF FOUND THEN
  PERFORM 1 FROM hub.assets ast JOIN hub.versions v ON v.asset_id=ast.id WHERE ast.owner_id=hub.actor() AND ast.deleted_at IS NULL AND v.id=r.version_id::uuid;
  IF NOT FOUND THEN RAISE EXCEPTION 'ARCHIVED_ASSET_UNAVAILABLE';END IF;
  RETURN jsonb_build_object('receiptId',r.receipt_id,'assetId',r.asset_id,'versionId',r.version_id);
 END IF;
 IF NOT hub.security_approval_valid('artifact',aid) THEN RAISE EXCEPTION 'APPROVAL_DEVICE_REVOKED';END IF;
 IF a.generation<>g THEN RAISE EXCEPTION 'ARCHIVE_PERMISSION_CHANGED';END IF;
 IF a.approval_id IS NULL OR a.approval_until<=floor(extract(epoch from clock_timestamp())*1000)::bigint OR a.upload_id IS DISTINCT FROM uid::text THEN RAISE EXCEPTION 'ARCHIVE_APPROVAL_REQUIRED';END IF;
 SELECT spec INTO s FROM hub.uploads WHERE id=uid AND owner_id=hub.actor();
 IF s IS NULL OR s->>'operationId'<>aid OR s->>'sha256'<>a.content_hash OR s->>'filename'<>'task-result.txt' OR s->>'space'<>'private' OR s?'assetId' OR s->>'sourceRef'<>'duli-artifact:'||aid THEN RAISE EXCEPTION 'ARCHIVE_MANIFEST_CONFLICT';END IF;
 RETURN NULL;
END $$;

ALTER TABLE hub.sched_approval_devices ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_approval_devices FORCE ROW LEVEL SECURITY;CREATE POLICY security_owner ON hub.sched_approval_devices TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');GRANT SELECT,INSERT,UPDATE ON hub.sched_approval_devices TO cpa_scheduler;
CREATE FUNCTION hub.security_approval_valid(k text,aid text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE a hub.sched_approval_devices;
BEGIN
 SELECT * INTO a FROM hub.sched_approval_devices WHERE kind=k AND approval_id=aid;
 IF NOT FOUND THEN RETURN true;END IF;
 PERFORM 1 FROM identity.sessions s WHERE s.id::text=a.session_id AND s.owner_id::text=a.owner_id AND s.permission_revision=a.session_revision AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() FOR SHARE;
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION hub.security_approval_valid(text,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.security_approval_valid(text,text) TO cpa_app,cpa_scheduler;
