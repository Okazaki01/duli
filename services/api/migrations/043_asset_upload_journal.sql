-- S4.4.2 isolated upload progress projection. Root remains the send authority.
CREATE TABLE hub.publication_upload_journal (
 owner_id uuid NOT NULL REFERENCES identity.users(id),
 intent_id uuid NOT NULL,
 slot text NOT NULL CHECK(slot IN ('allocate','complete') OR slot ~ '^part:([1-9]|[1-5][0-9]|6[0-4])$'),
 plan_hash text NOT NULL CHECK(plan_hash ~ '^[a-f0-9]{64}$'),
 root_hash text CHECK(root_hash IS NULL OR root_hash ~ '^[a-f0-9]{64}$'),
 observed_hash text CHECK(observed_hash IS NULL OR observed_hash ~ '^[a-f0-9]{64}$'),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(intent_id,slot),
 CHECK(observed_hash IS NULL OR root_hash IS NOT NULL)
);
ALTER TABLE hub.publication_upload_journal ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.publication_upload_journal FORCE ROW LEVEL SECURITY;
CREATE POLICY publication_upload_owner ON hub.publication_upload_journal USING(owner_id::text=current_setting('app.user_id',true));
REVOKE ALL ON hub.publication_upload_journal FROM PUBLIC,cpa_app,cpa_identity,cpa_worker,cpa_scheduler;

CREATE FUNCTION hub.publication_upload_record(actor uuid,sid uuid,session_rev bigint,gen uuid,target uuid,
 slot_name text,plan text,root text,observed text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE code text; previous hub.publication_upload_journal;
BEGIN
 PERFORM set_config('lock_timeout','1500ms',true);
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN jsonb_build_object('status','REJECTED','code',code); END IF;
 IF target IS NULL OR slot_name IS NULL OR NOT(slot_name IN ('allocate','complete') OR slot_name ~ '^part:([1-9]|[1-5][0-9]|6[0-4])$')
    OR plan IS NULL OR plan !~ '^[a-f0-9]{64}$' OR (root IS NOT NULL AND root !~ '^[a-f0-9]{64}$')
    OR (observed IS NOT NULL AND observed !~ '^[a-f0-9]{64}$') OR (observed IS NOT NULL AND root IS NULL) THEN
  RETURN jsonb_build_object('status','REJECTED','code','UPLOAD_JOURNAL_INVALID');
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(target::text||':'||slot_name,4343));
 SELECT * INTO previous FROM hub.publication_upload_journal WHERE intent_id=target AND slot=slot_name FOR UPDATE;
 IF FOUND THEN
  IF previous.owner_id<>actor OR previous.plan_hash<>plan OR
     (previous.root_hash IS NOT NULL AND root IS NOT NULL AND previous.root_hash<>root) OR
     (previous.observed_hash IS NOT NULL AND observed IS NOT NULL AND previous.observed_hash<>observed) THEN
   RETURN jsonb_build_object('status','REJECTED','code','UPLOAD_JOURNAL_CONFLICT');
  END IF;
  UPDATE hub.publication_upload_journal SET root_hash=coalesce(root_hash,root),
   observed_hash=coalesce(observed_hash,observed),updated_at=clock_timestamp()
   WHERE intent_id=target AND slot=slot_name;
 ELSE
  INSERT INTO hub.publication_upload_journal(owner_id,intent_id,slot,plan_hash,root_hash,observed_hash)
   VALUES(actor,target,slot_name,plan,root,observed);
 END IF;
 RETURN jsonb_build_object('status','RECORDED');
END $$;
REVOKE ALL ON FUNCTION hub.publication_upload_record(uuid,uuid,bigint,uuid,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.publication_upload_record(uuid,uuid,bigint,uuid,uuid,text,text,text,text) TO cpa_identity;
