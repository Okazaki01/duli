ALTER TABLE feedback.tickets ADD COLUMN content_revision bigint NOT NULL DEFAULT 1 CHECK(content_revision BETWEEN 1 AND 9007199254740991);
CREATE TABLE feedback.projections (
 ticket_id uuid PRIMARY KEY REFERENCES feedback.tickets(id),revision bigint NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 status text NOT NULL CHECK(status IN('reported','projection-withdrawn','scope-changed')),snapshot jsonb,
 basis_content_revision bigint NOT NULL,seen_revision bigint NOT NULL DEFAULT 0 CHECK(seen_revision>=0 AND seen_revision<=revision),
 reported_at timestamptz, CHECK((status='reported' AND snapshot IS NOT NULL) OR (status<>'reported' AND snapshot IS NULL))
);
CREATE TABLE feedback.projection_versions (
 ticket_id uuid NOT NULL REFERENCES feedback.tickets(id),kind text NOT NULL CHECK(kind IN('ticket','proposal','delivery')),
 source_id uuid NOT NULL,revision bigint NOT NULL,state_hash text NOT NULL,immutable_hash text NOT NULL,PRIMARY KEY(ticket_id,kind,source_id)
);
CREATE TABLE feedback.projection_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,ticket_id uuid NOT NULL REFERENCES feedback.tickets(id),revision bigint NOT NULL,
 kind text NOT NULL,actor_id uuid,operation_id uuid,at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX projection_event_ticket ON feedback.projection_events(ticket_id,id DESC);
REVOKE ALL ON feedback.projections,feedback.projection_versions,feedback.projection_events FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;
REVOKE ALL ON SEQUENCE feedback.projection_events_id_seq FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;

CREATE FUNCTION feedback.projection_version_rows(payload jsonb) RETURNS TABLE(kind text,id uuid,revision bigint,state_hash text,immutable_hash text)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT kind,(value->>'id')::uuid,(value->>'revision')::bigint,
 encode(sha256(convert_to((value-'evidenceStatus')::text,'UTF8')),'hex'),encode(sha256(convert_to(immutable_value::text,'UTF8')),'hex')
 FROM (SELECT 'ticket' AS kind,payload->'localTicket' AS value,jsonb_build_object('id',payload->'localTicket'->'id') AS immutable_value
 UNION ALL SELECT 'proposal',payload->'approval',jsonb_build_object('id',payload->'approval'->'id','ticketRevision',payload->'approval'->'ticketRevision','contentHash',payload->'approval'->'contentHash')
 UNION ALL SELECT 'delivery',payload->'delivery',(payload->'delivery')-ARRAY['revision','status','adoption','evidenceStatus'] WHERE jsonb_typeof(payload->'delivery')='object') entries
$$;

CREATE FUNCTION feedback.projection_scope_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
DECLARE version bigint;
BEGIN
 IF NEW.content IS DISTINCT FROM OLD.content OR NEW.source IS DISTINCT FROM OLD.source OR
  (NEW.status='open' AND OLD.status IN('resolved','withdrawn','expired')) THEN
  NEW.content_revision:=OLD.content_revision+1;
  UPDATE feedback.projections SET snapshot=NULL,status='scope-changed',revision=revision+1,basis_content_revision=NEW.content_revision
   WHERE ticket_id=NEW.id RETURNING revision INTO version;
  IF FOUND THEN INSERT INTO feedback.projection_events(ticket_id,revision,kind) VALUES(NEW.id,version,'FEEDBACK_SCOPE_CHANGED');END IF;
 ELSE NEW.content_revision:=OLD.content_revision;END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER feedback_projection_scope BEFORE UPDATE ON feedback.tickets FOR EACH ROW EXECUTE FUNCTION feedback.projection_scope_change();

CREATE FUNCTION feedback.projection_state(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,target uuid,before_event bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
DECLARE code text;ticket feedback.tickets;projection feedback.projections;history jsonb;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'PROJECTION_READ',code);END IF;
 SELECT * INTO ticket FROM feedback.tickets WHERE id=target FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','REJECTED','code','NOT_FOUND');END IF;
 IF ticket.owner_id<>actor AND governance.check_control(actor,sid,session_rev,gen,token,'platform-admin') IS NOT NULL THEN
  RETURN jsonb_build_object('status','REJECTED','code','NOT_FOUND');END IF;
 PERFORM feedback.expire_one(target);SELECT * INTO ticket FROM feedback.tickets WHERE id=target;
 SELECT * INTO projection FROM feedback.projections WHERE ticket_id=target;
 WITH page AS (SELECT id,revision,kind,actor_id AS "actorId",operation_id AS "operationId",at FROM feedback.projection_events
  WHERE ticket_id=target AND (before_event IS NULL OR id<before_event) ORDER BY id DESC LIMIT 51),
 visible AS (SELECT * FROM page ORDER BY id DESC LIMIT 50)
 SELECT jsonb_build_object('events',coalesce((SELECT jsonb_agg(to_jsonb(v)||jsonb_build_object('id',v.id::text) ORDER BY id DESC) FROM visible v),'[]'::jsonb),
 'nextCursor',CASE WHEN (SELECT count(*) FROM page)>50 THEN (SELECT min(id)::text FROM visible) ELSE NULL END) INTO history;
 RETURN history||jsonb_build_object('ticketId',target,'ownerId',ticket.owner_id,'feedbackRevision',ticket.revision,'contentRevision',ticket.content_revision,
 'source',ticket.source,'canPublish',ticket.owner_id=actor AND ticket.source IS NOT NULL AND ticket.status IN('open','processing','resolved'),
 'revision',coalesce(projection.revision,0),'status',coalesce(projection.status,'empty'),
 'snapshot',CASE WHEN projection.basis_content_revision=ticket.content_revision AND projection.status='reported' THEN projection.snapshot ELSE NULL END,
 'seenRevision',coalesce(projection.seen_revision,0),'reportedAt',projection.reported_at,'reporter','owner-reported');
END $$;

CREATE FUNCTION feedback.projection_command(actor uuid,sid uuid,session_rev bigint,gen uuid,action text,target uuid,expected_rev bigint,expected_content bigint,payload jsonb,op uuid,digest text,consent boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
DECLARE code text;ticket feedback.tickets;projection feedback.projections;previous feedback.operations;receipt jsonb;version bigint;entry record;prior_version feedback.projection_versions;phase text;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'PROJECTION_COMMAND',code,op);END IF;
 SELECT * INTO previous FROM feedback.operations WHERE actor_id=actor AND operation_id=op;
 IF FOUND THEN
  IF previous.request_hash<>digest THEN RETURN governance.denied(actor,sid,actor,'PROJECTION_COMMAND','IDEMPOTENCY_CONFLICT',op);END IF;
  RETURN previous.receipt;
 END IF;
 SELECT * INTO ticket FROM feedback.tickets WHERE id=target FOR UPDATE;
 IF NOT FOUND OR ticket.owner_id<>actor THEN code:='NOT_FOUND';
 ELSE
  PERFORM feedback.expire_one(target);SELECT * INTO ticket FROM feedback.tickets WHERE id=target;
  SELECT * INTO projection FROM feedback.projections WHERE ticket_id=target FOR UPDATE;
  IF coalesce(projection.revision,0)<>expected_rev THEN code:='VERSION_CONFLICT';
  ELSIF action='publish-projection' THEN
   IF NOT coalesce(consent,false) OR payload IS NULL THEN code:='PROJECTION_CONSENT_REQUIRED';
   ELSIF ticket.status NOT IN('open','processing','resolved') OR ticket.source IS NULL OR ticket.content_revision<>expected_content OR ticket.source IS DISTINCT FROM payload->'source' THEN code:='PROJECTION_SCOPE_CHANGED';
   ELSE
    FOR entry IN SELECT * FROM feedback.projection_version_rows(payload) LOOP
     SELECT * INTO prior_version FROM feedback.projection_versions WHERE ticket_id=target AND kind=entry.kind AND source_id=entry.id;
     IF FOUND THEN
      IF entry.revision<prior_version.revision THEN code:='PROJECTION_SOURCE_REGRESSION';
      ELSIF entry.immutable_hash<>prior_version.immutable_hash THEN code:='PROJECTION_SOURCE_CONFLICT';
      ELSIF entry.revision=prior_version.revision AND entry.state_hash<>prior_version.state_hash THEN code:='PROJECTION_SOURCE_CONFLICT';END IF;
      IF code IS NOT NULL THEN EXIT;END IF;
     END IF;
    END LOOP;
   END IF;
  ELSIF action NOT IN('withdraw-projection','acknowledge-projection') OR projection.ticket_id IS NULL THEN code:='PROJECTION_NOT_FOUND';END IF;
  IF code IS NULL THEN
   IF action='acknowledge-projection' THEN
    UPDATE feedback.projections SET seen_revision=revision WHERE ticket_id=target;version:=projection.revision;phase:=projection.status;
   ELSE
    version:=coalesce(projection.revision,0)+1;
    IF version>9007199254740991 THEN code:='REVISION_EXHAUSTED';
    ELSE
     phase:=CASE WHEN action='publish-projection' THEN 'reported' ELSE 'projection-withdrawn' END;
     INSERT INTO feedback.projections(ticket_id,revision,status,snapshot,basis_content_revision,seen_revision,reported_at)
     VALUES(target,version,phase,CASE WHEN action='publish-projection' THEN payload ELSE NULL END,ticket.content_revision,coalesce(projection.seen_revision,0),clock_timestamp())
     ON CONFLICT(ticket_id) DO UPDATE SET revision=excluded.revision,status=excluded.status,snapshot=excluded.snapshot,basis_content_revision=excluded.basis_content_revision,reported_at=excluded.reported_at;
     IF action='publish-projection' THEN
      FOR entry IN SELECT * FROM feedback.projection_version_rows(payload) LOOP
       INSERT INTO feedback.projection_versions VALUES(target,entry.kind,entry.id,entry.revision,entry.state_hash,entry.immutable_hash)
       ON CONFLICT(ticket_id,kind,source_id) DO UPDATE SET revision=excluded.revision,state_hash=excluded.state_hash,immutable_hash=excluded.immutable_hash;
      END LOOP;
     END IF;
    END IF;
   END IF;
  END IF;
 END IF;
 IF code IS NULL THEN
  INSERT INTO feedback.projection_events(ticket_id,revision,kind,actor_id,operation_id) VALUES(target,version,upper(replace(action,'-','_')),actor,op);
  receipt:=jsonb_build_object('operationId',op,'requestHash',digest,'ticketId',target,'status','APPLIED','revision',version,'phase',phase);
 ELSE
  PERFORM governance.denied(actor,sid,actor,'PROJECTION_COMMAND',code,op);
  receipt:=jsonb_build_object('operationId',op,'requestHash',digest,'ticketId',target,'status','REJECTED','code',code);
 END IF;
 INSERT INTO feedback.operations VALUES(actor,op,digest,receipt);RETURN receipt;
END $$;
REVOKE ALL ON FUNCTION feedback.projection_version_rows(jsonb),feedback.projection_scope_change(),feedback.projection_state(uuid,uuid,bigint,uuid,text,uuid,bigint),
 feedback.projection_command(uuid,uuid,bigint,uuid,text,uuid,bigint,bigint,jsonb,uuid,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feedback.projection_state(uuid,uuid,bigint,uuid,text,uuid,bigint),
 feedback.projection_command(uuid,uuid,bigint,uuid,text,uuid,bigint,bigint,jsonb,uuid,text,boolean) TO cpa_identity;
