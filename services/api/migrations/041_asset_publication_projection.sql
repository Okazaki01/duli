-- S4.2 private publication coordination. This migration does not enable asset routes.
CREATE TABLE hub.publication_projections (
 intent_id uuid PRIMARY KEY,
 owner_id uuid NOT NULL REFERENCES identity.users(id),
 prepare_id uuid NOT NULL UNIQUE,
 projection_digest text NOT NULL CHECK(projection_digest ~ '^[a-f0-9]{64}$'),
 binding jsonb NOT NULL CHECK(jsonb_typeof(binding)='object'),
 state text NOT NULL DEFAULT 'PREPARED' CHECK(state IN ('PREPARED','VISIBLE')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 activated_at timestamptz,
 CHECK(binding->>'intentId'=intent_id::text AND binding->>'assetId'=intent_id::text AND binding->>'owner'=owner_id::text AND binding->>'prepareId'=prepare_id::text),
 CHECK(binding->>'purpose'='new-private-asset')
);
ALTER TABLE hub.publication_projections ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.publication_projections FORCE ROW LEVEL SECURITY;
CREATE POLICY publication_owner ON hub.publication_projections USING(owner_id::text=current_setting('app.user_id',true));
REVOKE ALL ON hub.publication_projections FROM PUBLIC,cpa_app,cpa_identity,cpa_worker,cpa_scheduler;

CREATE FUNCTION hub.publication_projection(actor uuid,sid uuid,session_rev bigint,gen uuid,target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE code text; result jsonb;
BEGIN
 PERFORM set_config('lock_timeout','1500ms',true);
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'PUBLICATION_PROJECTION_READ',code); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(target::text,4242));
 SELECT jsonb_build_object('intentId',intent_id,'prepareId',prepare_id,'owner',owner_id,'projectionDigest',projection_digest,'binding',binding,'state',state)
 INTO result FROM hub.publication_projections WHERE intent_id=target AND owner_id=actor;
 RETURN jsonb_build_object('status','OBSERVED','projection',result);
END $$;

CREATE FUNCTION hub.publication_stage(actor uuid,sid uuid,session_rev bigint,gen uuid,target uuid,prepare uuid,expected_digest text,body jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE code text; row_record hub.publication_projections;
BEGIN
 PERFORM set_config('lock_timeout','1500ms',true);
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'PUBLICATION_PROJECTION_PREPARE',code); END IF;
 IF target IS NULL OR prepare IS NULL OR expected_digest IS NULL OR expected_digest !~ '^[a-f0-9]{64}$' OR jsonb_typeof(body) IS DISTINCT FROM 'object'
  OR body->>'owner' IS DISTINCT FROM actor::text OR body->>'intentId' IS DISTINCT FROM target::text
  OR body->>'assetId' IS DISTINCT FROM target::text OR body->>'prepareId' IS DISTINCT FROM prepare::text
  OR body->>'purpose' IS DISTINCT FROM 'new-private-asset' THEN
  RETURN jsonb_build_object('status','REJECTED','code','PUBLICATION_BINDING_INVALID');
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(target::text,4242));
 SELECT * INTO row_record FROM hub.publication_projections WHERE intent_id=target FOR UPDATE;
 IF FOUND THEN
  IF row_record.owner_id<>actor OR row_record.prepare_id<>prepare OR row_record.projection_digest<>expected_digest OR row_record.binding<>body THEN
   RETURN jsonb_build_object('status','REJECTED','code','PUBLICATION_BINDING_CONFLICT');
  END IF;
 ELSE
  INSERT INTO hub.publication_projections(intent_id,owner_id,prepare_id,projection_digest,binding) VALUES(target,actor,prepare,expected_digest,body);
 END IF;
 RETURN hub.publication_projection(actor,sid,session_rev,gen,target);
END $$;

CREATE FUNCTION hub.publication_activate(actor uuid,sid uuid,session_rev bigint,gen uuid,target uuid,prepare uuid,expected_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE code text; row_record hub.publication_projections;
BEGIN
 PERFORM set_config('lock_timeout','1500ms',true);
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'PUBLICATION_PROJECTION_ACTIVATE',code); END IF;
 IF target IS NULL OR prepare IS NULL OR expected_digest IS NULL OR expected_digest !~ '^[a-f0-9]{64}$' THEN
  RETURN jsonb_build_object('status','REJECTED','code','PUBLICATION_BINDING_INVALID');
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(target::text,4242));
 SELECT * INTO row_record FROM hub.publication_projections WHERE intent_id=target AND owner_id=actor FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','REJECTED','code','PUBLICATION_PROJECTION_MISSING'); END IF;
 IF row_record.prepare_id IS DISTINCT FROM prepare OR row_record.projection_digest IS DISTINCT FROM expected_digest THEN RETURN jsonb_build_object('status','REJECTED','code','PUBLICATION_BINDING_CONFLICT'); END IF;
 UPDATE hub.publication_projections SET state='VISIBLE',activated_at=coalesce(activated_at,clock_timestamp()) WHERE intent_id=target AND owner_id=actor;
 RETURN hub.publication_projection(actor,sid,session_rev,gen,target);
END $$;
REVOKE ALL ON FUNCTION hub.publication_projection(uuid,uuid,bigint,uuid,uuid),hub.publication_stage(uuid,uuid,bigint,uuid,uuid,uuid,text,jsonb),hub.publication_activate(uuid,uuid,bigint,uuid,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.publication_projection(uuid,uuid,bigint,uuid,uuid),hub.publication_stage(uuid,uuid,bigint,uuid,uuid,uuid,text,jsonb),hub.publication_activate(uuid,uuid,bigint,uuid,uuid,uuid,text) TO cpa_identity;
