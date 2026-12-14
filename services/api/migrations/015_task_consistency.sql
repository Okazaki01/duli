
CREATE TABLE hub.sched_commands(owner_id TEXT NOT NULL,kind TEXT NOT NULL,command_key TEXT NOT NULL,request_hash TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),response TEXT NOT NULL,created_ms BIGINT NOT NULL,PRIMARY KEY(owner_id,kind,command_key));
CREATE TABLE hub.sched_claims(worker_id TEXT NOT NULL REFERENCES hub.sched_workers(id),session_hash TEXT NOT NULL,request_id TEXT NOT NULL,execution_id TEXT REFERENCES hub.sched_executions(id),PRIMARY KEY(worker_id,session_hash,request_id));
CREATE TABLE hub.sched_outbox(event_id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),seq BIGINT NOT NULL,kind TEXT NOT NULL,consumer_version INTEGER NOT NULL DEFAULT 1,attempts INTEGER NOT NULL DEFAULT 0,delivery_token TEXT,lease_until BIGINT NOT NULL DEFAULT 0,acked_ms BIGINT,created_ms BIGINT NOT NULL,UNIQUE(task_id,seq));
CREATE INDEX sched_outbox_pending ON hub.sched_outbox(acked_ms,lease_until,created_ms);
CREATE TABLE hub.sched_inbox(consumer TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES hub.sched_outbox(event_id),task_id TEXT NOT NULL,seq BIGINT NOT NULL,consumed_ms BIGINT NOT NULL,PRIMARY KEY(consumer,event_id),UNIQUE(consumer,task_id,seq));
CREATE TABLE hub.sched_projection(consumer TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES hub.sched_tasks(id),seq BIGINT NOT NULL,applied BIGINT NOT NULL,PRIMARY KEY(consumer,task_id));
CREATE TABLE hub.sched_artifacts(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,task_id TEXT NOT NULL UNIQUE REFERENCES hub.sched_tasks(id),execution_id TEXT NOT NULL REFERENCES hub.sched_executions(id),result_hash TEXT NOT NULL,content_hash TEXT NOT NULL,grant_rev BIGINT NOT NULL,generation TEXT NOT NULL,upload_id TEXT UNIQUE,approval_id TEXT,approval_hash TEXT,approval_until BIGINT,approval_revision BIGINT NOT NULL DEFAULT 0,created_ms BIGINT NOT NULL);
CREATE TABLE hub.sched_archives(artifact_id TEXT PRIMARY KEY REFERENCES hub.sched_artifacts(id),receipt_id TEXT NOT NULL UNIQUE,asset_id TEXT NOT NULL,version_id TEXT NOT NULL UNIQUE,created_ms BIGINT NOT NULL);
INSERT INTO hub.sched_outbox(event_id,owner_id,task_id,seq,kind,created_ms) SELECT e.task_id||':'||e.seq,t.owner_id::text,e.task_id,e.seq,e.kind,e.at_ms FROM hub.sched_events e JOIN hub.sched_tasks t ON t.id=e.task_id;
ALTER TABLE hub.sched_effects ADD COLUMN operation_id TEXT;
ALTER TABLE hub.sched_effects ADD COLUMN operation_type TEXT NOT NULL DEFAULT 'http-effect';
ALTER TABLE hub.sched_effects ADD COLUMN external_request_id TEXT;
ALTER TABLE hub.sched_effects ADD COLUMN cost_status TEXT NOT NULL DEFAULT 'UNCONFIRMED';
ALTER TABLE hub.sched_effects ADD COLUMN reconciliation_status TEXT NOT NULL DEFAULT 'PENDING';
UPDATE hub.sched_effects SET operation_id=effect_key,external_request_id=effect_key,cost_status=CASE state WHEN 'CONFIRMED_SUCCESS' THEN 'POSSIBLY_CHARGED' WHEN 'CONFIRMED_FAILURE' THEN 'PROVIDER_CONFIRMED_FAILURE' ELSE 'UNCONFIRMED' END,reconciliation_status=CASE WHEN state IN('CONFIRMED_SUCCESS','CONFIRMED_FAILURE') THEN 'VERIFIED' ELSE 'PENDING' END;
CREATE UNIQUE INDEX sched_operation_identity ON hub.sched_effects(operation_id);

ALTER TABLE hub.sched_commands ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_commands FORCE ROW LEVEL SECURITY;CREATE POLICY consistency_owner ON hub.sched_commands TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');GRANT SELECT,INSERT,UPDATE ON hub.sched_commands TO cpa_scheduler;
ALTER TABLE hub.sched_claims ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_claims FORCE ROW LEVEL SECURITY;CREATE POLICY consistency_owner ON hub.sched_claims TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_workers w WHERE w.id=worker_id AND (w.owner_id::text=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*'))) WITH CHECK(EXISTS(SELECT 1 FROM hub.sched_workers w WHERE w.id=worker_id AND (w.owner_id::text=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*')));GRANT SELECT,INSERT,UPDATE ON hub.sched_claims TO cpa_scheduler;
ALTER TABLE hub.sched_outbox ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_outbox FORCE ROW LEVEL SECURITY;CREATE POLICY consistency_owner ON hub.sched_outbox TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');GRANT SELECT,INSERT,UPDATE ON hub.sched_outbox TO cpa_scheduler;
ALTER TABLE hub.sched_inbox ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_inbox FORCE ROW LEVEL SECURITY;CREATE POLICY consistency_owner ON hub.sched_inbox TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id)) WITH CHECK(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id));GRANT SELECT,INSERT,UPDATE ON hub.sched_inbox TO cpa_scheduler;
ALTER TABLE hub.sched_projection ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_projection FORCE ROW LEVEL SECURITY;CREATE POLICY consistency_owner ON hub.sched_projection TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id)) WITH CHECK(EXISTS(SELECT 1 FROM hub.sched_tasks t WHERE t.id=task_id));GRANT SELECT,INSERT,UPDATE ON hub.sched_projection TO cpa_scheduler;
ALTER TABLE hub.sched_artifacts ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_artifacts FORCE ROW LEVEL SECURITY;CREATE POLICY consistency_owner ON hub.sched_artifacts TO cpa_scheduler USING(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*') WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) OR current_setting('duli.scheduler_scope',true)='*');GRANT SELECT,INSERT,UPDATE ON hub.sched_artifacts TO cpa_scheduler;
ALTER TABLE hub.sched_archives ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.sched_archives FORCE ROW LEVEL SECURITY;CREATE POLICY consistency_owner ON hub.sched_archives TO cpa_scheduler USING(EXISTS(SELECT 1 FROM hub.sched_artifacts a WHERE a.id=artifact_id)) WITH CHECK(EXISTS(SELECT 1 FROM hub.sched_artifacts a WHERE a.id=artifact_id));GRANT SELECT,INSERT,UPDATE ON hub.sched_archives TO cpa_scheduler;
CREATE FUNCTION hub.sched_bound_upload(uid uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT id FROM hub.sched_artifacts WHERE (upload_id=uid::text OR id=(SELECT spec->>'operationId' FROM hub.uploads WHERE id=uid)) AND owner_id=hub.actor()::text
$$;
REVOKE ALL ON FUNCTION hub.sched_bound_upload(uuid) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.sched_bound_upload(uuid) TO cpa_app;
CREATE FUNCTION hub.sched_archive_gate(aid text,uid uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE a hub.sched_artifacts;t hub.sched_tasks;r hub.sched_archives;s jsonb;g text;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 SELECT * INTO a FROM hub.sched_artifacts WHERE id=aid AND owner_id=hub.actor()::text FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ARTIFACT_NOT_FOUND';END IF;
 SELECT * INTO t FROM hub.sched_tasks WHERE id=a.task_id;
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
 IF a.generation<>g THEN RAISE EXCEPTION 'ARCHIVE_PERMISSION_CHANGED';END IF;
 IF a.approval_id IS NULL OR a.approval_until<=floor(extract(epoch from clock_timestamp())*1000)::bigint OR a.upload_id IS DISTINCT FROM uid::text THEN RAISE EXCEPTION 'ARCHIVE_APPROVAL_REQUIRED';END IF;
 SELECT spec INTO s FROM hub.uploads WHERE id=uid AND owner_id=hub.actor();
 IF s IS NULL OR s->>'operationId'<>aid OR s->>'sha256'<>a.content_hash OR s->>'filename'<>'task-result.txt' OR s->>'space'<>'private' OR s?'assetId' OR s->>'sourceRef'<>'duli-artifact:'||aid THEN RAISE EXCEPTION 'ARCHIVE_MANIFEST_CONFLICT';END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION hub.sched_archive_gate(text,uuid) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.sched_archive_gate(text,uuid) TO cpa_app;
CREATE FUNCTION hub.sched_archive_commit(aid text,uid uuid,asset uuid,version uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE prior jsonb;r text;a hub.sched_artifacts;q bigint;rev bigint;n bigint;
BEGIN
 prior:=hub.sched_archive_gate(aid,uid);IF prior IS NOT NULL THEN RETURN prior;END IF;
 SELECT * INTO a FROM hub.sched_artifacts WHERE id=aid;
 PERFORM 1 FROM hub.versions v JOIN hub.assets ast ON ast.id=v.asset_id JOIN hub.uploads u ON u.result_id=v.id WHERE u.id=uid AND ast.owner_id=hub.actor() AND ast.space='private' AND ast.id=asset AND v.id=version AND v.sha256=a.content_hash AND v.seq=1 AND ast.deleted_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'ARCHIVE_VERSION_INVALID';END IF;
 r:=gen_random_uuid()::text;n:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
 INSERT INTO hub.relations VALUES(version,'task',a.task_id);
 UPDATE hub.version_sources SET generating_task_id=a.task_id::uuid WHERE version_id=version;
 INSERT INTO hub.sched_archives VALUES(aid,r,asset::text,version::text,n);
 UPDATE hub.sched_tasks SET seq=seq+1,revision=revision+1 WHERE id=a.task_id RETURNING seq,revision INTO q,rev;
 INSERT INTO hub.sched_events VALUES(a.task_id,q,'ARTIFACT_ARCHIVED',rev,n,NULL);
 INSERT INTO hub.sched_outbox(event_id,owner_id,task_id,seq,kind,created_ms) VALUES(a.task_id||':'||q,a.owner_id,a.task_id,q,'ARTIFACT_ARCHIVED',n);
 RETURN jsonb_build_object('receiptId',r,'assetId',asset,'versionId',version);
END $$;
REVOKE ALL ON FUNCTION hub.sched_archive_commit(text,uuid,uuid,uuid) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.sched_archive_commit(text,uuid,uuid,uuid) TO cpa_app;
CREATE FUNCTION hub.sched_archive_preflight(aid text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE a hub.sched_artifacts;t hub.sched_tasks;g text;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 SELECT * INTO a FROM hub.sched_artifacts WHERE id=aid AND owner_id=hub.actor()::text;
 IF NOT FOUND THEN RETURN false;END IF;
 SELECT * INTO t FROM hub.sched_tasks WHERE id=a.task_id;SELECT generation INTO g FROM hub.sched_head WHERE singleton=1;
 IF t.enabled<>1 OR a.grant_rev<>t.grant_rev OR t.status<>'SUCCEEDED' THEN RETURN false;END IF;
 IF EXISTS(SELECT 1 FROM hub.sched_archives WHERE artifact_id=aid) THEN RETURN true;END IF;
 RETURN a.generation=g AND a.approval_id IS NOT NULL AND a.approval_until>floor(extract(epoch from clock_timestamp())*1000)::bigint;
END $$;
REVOKE ALL ON FUNCTION hub.sched_archive_preflight(text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.sched_archive_preflight(text) TO cpa_app;
