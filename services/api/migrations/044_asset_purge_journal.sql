-- S4.4.3 non-production purge progress. Root remains the delete authority.
CREATE TABLE hub.publication_purge_journal (
 owner_id uuid NOT NULL REFERENCES identity.users(id),
 intent_id uuid NOT NULL,
 approval_id uuid NOT NULL,
 approval_revision bigint NOT NULL CHECK(approval_revision BETWEEN 1 AND 9007199254740991),
 plan_hash text NOT NULL CHECK(plan_hash ~ '^[a-f0-9]{64}$'),
 dispatch_hash text CHECK(dispatch_hash IS NULL OR dispatch_hash ~ '^[a-f0-9]{64}$'),
 evidence_hash text CHECK(evidence_hash IS NULL OR evidence_hash ~ '^[a-f0-9]{64}$'),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(intent_id,approval_revision),
 UNIQUE(intent_id,approval_id),
 CHECK(evidence_hash IS NULL OR dispatch_hash IS NOT NULL)
);
ALTER TABLE hub.publication_purge_journal ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.publication_purge_journal FORCE ROW LEVEL SECURITY;
CREATE POLICY publication_purge_owner ON hub.publication_purge_journal USING(owner_id::text=current_setting('app.user_id',true));
REVOKE ALL ON hub.publication_purge_journal FROM PUBLIC,cpa_app,cpa_identity,cpa_worker,cpa_scheduler;

CREATE FUNCTION hub.publication_purge_record(actor uuid,sid uuid,session_rev bigint,gen uuid,target uuid,
 approval uuid,approval_rev bigint,plan text,dispatch text,evidence text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE code text; previous hub.publication_purge_journal;
BEGIN
 PERFORM set_config('lock_timeout','1500ms',true);
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN jsonb_build_object('status','REJECTED','code',code); END IF;
 IF target IS NULL OR approval IS NULL OR approval_rev IS NULL OR approval_rev<1 OR approval_rev>9007199254740991 OR
    plan IS NULL OR plan !~ '^[a-f0-9]{64}$' OR (dispatch IS NOT NULL AND dispatch !~ '^[a-f0-9]{64}$') OR
    (evidence IS NOT NULL AND evidence !~ '^[a-f0-9]{64}$') OR (evidence IS NOT NULL AND dispatch IS NULL) THEN
  RETURN jsonb_build_object('status','REJECTED','code','PURGE_JOURNAL_INVALID');
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(target::text||':'||approval_rev::text,4444));
 SELECT * INTO previous FROM hub.publication_purge_journal WHERE intent_id=target AND approval_revision=approval_rev FOR UPDATE;
 IF FOUND THEN
  IF previous.owner_id<>actor OR previous.approval_id<>approval OR previous.plan_hash<>plan OR
     (previous.dispatch_hash IS NOT NULL AND dispatch IS NOT NULL AND previous.dispatch_hash<>dispatch) OR
     (previous.evidence_hash IS NOT NULL AND evidence IS NOT NULL AND previous.evidence_hash<>evidence) THEN
   RETURN jsonb_build_object('status','REJECTED','code','PURGE_JOURNAL_CONFLICT');
  END IF;
  UPDATE hub.publication_purge_journal SET dispatch_hash=coalesce(dispatch_hash,dispatch),
   evidence_hash=coalesce(evidence_hash,evidence),updated_at=clock_timestamp()
   WHERE intent_id=target AND approval_revision=approval_rev;
 ELSE
  INSERT INTO hub.publication_purge_journal(owner_id,intent_id,approval_id,approval_revision,plan_hash,dispatch_hash,evidence_hash)
   VALUES(actor,target,approval,approval_rev,plan,dispatch,evidence);
 END IF;
 RETURN jsonb_build_object('status','RECORDED');
END $$;
REVOKE ALL ON FUNCTION hub.publication_purge_record(uuid,uuid,bigint,uuid,uuid,uuid,bigint,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.publication_purge_record(uuid,uuid,bigint,uuid,uuid,uuid,bigint,text,text,text) TO cpa_identity;
