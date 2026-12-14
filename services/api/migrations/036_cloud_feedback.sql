CREATE SCHEMA feedback;
REVOKE ALL ON SCHEMA feedback FROM PUBLIC;
GRANT USAGE ON SCHEMA feedback TO cpa_identity;
CREATE TABLE feedback.tickets (
 id uuid PRIMARY KEY,seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,owner_id uuid NOT NULL REFERENCES identity.users(id),
 revision bigint NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 status text NOT NULL CHECK(status IN('open','processing','resolved','withdrawn','expired')),
 content jsonb,source jsonb,reply text,seen_revision bigint NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),expires_at timestamptz NOT NULL,
 CHECK(content IS NULL OR jsonb_typeof(content)='object'),
 CHECK((status IN('withdrawn','expired') AND content IS NULL AND source IS NULL AND reply IS NULL) OR (status IN('open','processing','resolved') AND content IS NOT NULL)),
 CHECK(seen_revision BETWEEN 0 AND revision)
);
CREATE INDEX feedback_owner_order ON feedback.tickets(owner_id,seq DESC);
CREATE INDEX feedback_expiry ON feedback.tickets(expires_at) WHERE content IS NOT NULL;
CREATE TABLE feedback.operations (
 actor_id uuid NOT NULL REFERENCES identity.users(id),operation_id uuid NOT NULL,request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 receipt jsonb NOT NULL,PRIMARY KEY(actor_id,operation_id)
);
CREATE TABLE feedback.events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,ticket_id uuid NOT NULL REFERENCES feedback.tickets(id),actor_id uuid,
 kind text NOT NULL,revision bigint NOT NULL,status text NOT NULL,operation_id uuid,at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX feedback_event_ticket ON feedback.events(ticket_id,id DESC);
REVOKE ALL ON ALL TABLES IN SCHEMA feedback FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA feedback FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;

CREATE FUNCTION feedback.expire_text(batch_size integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
DECLARE row_record record;changed integer:=0;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 FOR row_record IN SELECT id FROM feedback.tickets WHERE content IS NOT NULL AND expires_at<=clock_timestamp() ORDER BY expires_at,id LIMIT least(greatest(batch_size,1),100) FOR UPDATE LOOP
  UPDATE feedback.tickets SET content=NULL,source=NULL,reply=NULL,status='expired',revision=revision+1,updated_at=clock_timestamp() WHERE id=row_record.id;
  INSERT INTO feedback.events(ticket_id,kind,revision,status) SELECT id,'TEXT_EXPIRED',revision,status FROM feedback.tickets WHERE id=row_record.id;
  changed:=changed+1;
 END LOOP;
 RETURN changed;
END $$;

CREATE FUNCTION feedback.expire_one(target uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
BEGIN
 UPDATE feedback.tickets SET content=NULL,source=NULL,reply=NULL,status='expired',revision=revision+1,updated_at=clock_timestamp()
 WHERE id=target AND content IS NOT NULL AND expires_at<=clock_timestamp();
 IF FOUND THEN INSERT INTO feedback.events(ticket_id,kind,revision,status) SELECT id,'TEXT_EXPIRED',revision,status FROM feedback.tickets WHERE id=target;END IF;
END $$;

CREATE FUNCTION feedback.list_tickets(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,all_accounts boolean,before_seq bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
DECLARE code text;answer jsonb;
BEGIN
 IF all_accounts THEN code:=governance.check_control(actor,sid,session_rev,gen,token,'platform-admin');ELSE code:=governance.check_actor(actor,sid,session_rev,gen);END IF;
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'FEEDBACK_LIST',code);END IF;
 PERFORM feedback.expire_text(100);
 WITH page AS (SELECT * FROM feedback.tickets WHERE (all_accounts OR owner_id=actor) AND (before_seq IS NULL OR seq<before_seq) ORDER BY seq DESC LIMIT 51),
 visible AS (SELECT seq,id,owner_id AS "ownerId",revision,CASE WHEN expires_at<=clock_timestamp() AND content IS NOT NULL THEN 'expired' ELSE status END AS status,
 CASE WHEN expires_at>clock_timestamp() THEN content->>'title' ELSE NULL END AS title,seen_revision AS "seenRevision",created_at AS "createdAt",updated_at AS "updatedAt",expires_at AS "expiresAt" FROM page ORDER BY seq DESC LIMIT 50)
 SELECT jsonb_build_object('items',coalesce((SELECT jsonb_agg(to_jsonb(v)-'seq' ORDER BY seq DESC) FROM visible v),'[]'::jsonb),
 'nextCursor',CASE WHEN (SELECT count(*) FROM page)>50 THEN (SELECT min(seq)::text FROM visible) ELSE NULL END) INTO answer;
 RETURN answer;
END $$;

CREATE FUNCTION feedback.detail(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,target uuid,before_event bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
DECLARE code text;ticket feedback.tickets;history jsonb;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'FEEDBACK_READ',code);END IF;
 SELECT * INTO ticket FROM feedback.tickets WHERE id=target FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','REJECTED','code','NOT_FOUND');END IF;
 IF ticket.owner_id<>actor THEN
  code:=governance.check_control(actor,sid,session_rev,gen,token,'platform-admin');
  IF code IS NOT NULL THEN RETURN jsonb_build_object('status','REJECTED','code','NOT_FOUND');END IF;
 END IF;
 PERFORM feedback.expire_one(target);SELECT * INTO ticket FROM feedback.tickets WHERE id=target;
 WITH page AS (SELECT id,actor_id AS "actorId",kind,revision,status,operation_id AS "operationId",at FROM feedback.events
 WHERE ticket_id=target AND (before_event IS NULL OR id<before_event) ORDER BY id DESC LIMIT 51),
 visible AS (SELECT * FROM page ORDER BY id DESC LIMIT 50)
 SELECT jsonb_build_object('events',coalesce((SELECT jsonb_agg(to_jsonb(v)||jsonb_build_object('id',v.id::text) ORDER BY id DESC) FROM visible v),'[]'::jsonb),
 'nextCursor',CASE WHEN (SELECT count(*) FROM page)>50 THEN (SELECT min(id)::text FROM visible) ELSE NULL END) INTO history;
 RETURN history||jsonb_build_object('ticket',jsonb_build_object('id',ticket.id,'ownerId',ticket.owner_id,'revision',ticket.revision,'status',ticket.status,
 'content',ticket.content,'source',ticket.source,'reply',ticket.reply,'seenRevision',ticket.seen_revision,'createdAt',ticket.created_at,'updatedAt',ticket.updated_at,'expiresAt',ticket.expires_at));
END $$;

CREATE FUNCTION feedback.command(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,action text,target uuid,expected_rev bigint,body jsonb,source_ref jsonb,response_text text,next_status text,op uuid,digest text,consent boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
DECLARE code text;ticket feedback.tickets;previous feedback.operations;receipt jsonb;event_kind text;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'FEEDBACK_COMMAND',code,op);END IF;
 SELECT * INTO previous FROM feedback.operations WHERE actor_id=actor AND operation_id=op;
 IF FOUND THEN
  IF previous.request_hash<>digest THEN RETURN governance.denied(actor,sid,actor,'FEEDBACK_COMMAND','IDEMPOTENCY_CONFLICT',op);END IF;
  RETURN previous.receipt;
 END IF;
 IF action='process' THEN
  code:=governance.check_control(actor,sid,session_rev,gen,token,'platform-admin');
  IF code IS NOT NULL THEN
   PERFORM governance.denied(actor,sid,actor,'FEEDBACK_COMMAND',code,op);
   receipt:=jsonb_build_object('operationId',op,'requestHash',digest,'ticketId',target,'status','REJECTED','code',code);
   INSERT INTO feedback.operations VALUES(actor,op,digest,receipt);RETURN receipt;
  END IF;
 END IF;
 SELECT * INTO ticket FROM feedback.tickets WHERE id=target FOR UPDATE;
 IF action='create' THEN
  IF ticket.id IS NOT NULL THEN code:='TICKET_EXISTS';
  ELSIF NOT coalesce(consent,false) OR body IS NULL THEN code:='FEEDBACK_CONSENT_REQUIRED';
  ELSE
   INSERT INTO feedback.tickets(id,owner_id,revision,status,content,source,seen_revision,expires_at)
   VALUES(target,actor,1,'open',body,source_ref,1,clock_timestamp()+interval '90 days');event_kind:='CREATED';
  END IF;
 ELSIF ticket.id IS NULL OR (action<>'process' AND ticket.owner_id<>actor) THEN code:='NOT_FOUND';
 ELSE
  PERFORM feedback.expire_one(target);SELECT * INTO ticket FROM feedback.tickets WHERE id=target;
  IF ticket.revision<>expected_rev THEN code:='VERSION_CONFLICT';
  ELSIF action='acknowledge' THEN
   UPDATE feedback.tickets SET seen_revision=revision WHERE id=target;event_kind:='ACKNOWLEDGED';
  ELSIF ticket.revision>=9007199254740991 THEN code:='REVISION_EXHAUSTED';
  ELSIF action='withdraw' THEN
   IF ticket.status IN('withdrawn','expired') THEN code:='TICKET_TERMINAL';
   ELSE UPDATE feedback.tickets SET content=NULL,source=NULL,reply=NULL,status='withdrawn',revision=revision+1,seen_revision=revision+1,updated_at=clock_timestamp() WHERE id=target;event_kind:='WITHDRAWN';END IF;
  ELSIF action='reopen' THEN
   IF ticket.status NOT IN('resolved','withdrawn','expired') THEN code:='TICKET_NOT_CLOSED';
   ELSIF NOT coalesce(consent,false) OR body IS NULL THEN code:='FEEDBACK_CONSENT_REQUIRED';
   ELSE UPDATE feedback.tickets SET content=body,source=source_ref,reply=NULL,status='open',revision=revision+1,seen_revision=revision+1,updated_at=clock_timestamp(),expires_at=clock_timestamp()+interval '90 days' WHERE id=target;event_kind:='REOPENED';END IF;
  ELSIF action='process' THEN
   IF ticket.status NOT IN('open','processing') THEN code:='TICKET_TERMINAL';
   ELSIF next_status NOT IN('processing','resolved') OR response_text IS NULL OR length(response_text) NOT BETWEEN 1 AND 4000 THEN code:='INVALID_INPUT';
   ELSE UPDATE feedback.tickets SET reply=response_text,status=next_status,revision=revision+1,updated_at=clock_timestamp() WHERE id=target;event_kind:=upper(next_status);END IF;
  ELSE code:='INVALID_INPUT';END IF;
 END IF;
 IF code IS NULL THEN
  SELECT * INTO ticket FROM feedback.tickets WHERE id=target;
  INSERT INTO feedback.events(ticket_id,actor_id,kind,revision,status,operation_id) VALUES(target,actor,event_kind,ticket.revision,ticket.status,op);
  receipt:=jsonb_build_object('operationId',op,'requestHash',digest,'ticketId',target,'status','APPLIED','revision',ticket.revision,'phase',ticket.status);
 ELSE
  PERFORM governance.denied(actor,sid,actor,'FEEDBACK_COMMAND',code,op);
  receipt:=jsonb_build_object('operationId',op,'requestHash',digest,'ticketId',target,'status','REJECTED','code',code);
 END IF;
 INSERT INTO feedback.operations VALUES(actor,op,digest,receipt);RETURN receipt;
END $$;

CREATE FUNCTION feedback.receipt(actor uuid,sid uuid,session_rev bigint,gen uuid,op uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,feedback AS $$
DECLARE code text;result jsonb;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'FEEDBACK_RECEIPT',code,op);END IF;
 SELECT receipt INTO result FROM feedback.operations WHERE actor_id=actor AND operation_id=op;
 RETURN coalesce(result,jsonb_build_object('status','REJECTED','code','OPERATION_NOT_FOUND'));
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA feedback FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feedback.list_tickets(uuid,uuid,bigint,uuid,text,boolean,bigint),
 feedback.detail(uuid,uuid,bigint,uuid,text,uuid,bigint),
 feedback.command(uuid,uuid,bigint,uuid,text,text,uuid,bigint,jsonb,jsonb,text,text,uuid,text,boolean),
 feedback.receipt(uuid,uuid,bigint,uuid,uuid),feedback.expire_text(integer) TO cpa_identity;
