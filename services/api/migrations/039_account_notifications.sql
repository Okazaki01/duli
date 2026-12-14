CREATE SCHEMA notifications;
REVOKE ALL ON SCHEMA notifications FROM PUBLIC;
GRANT USAGE ON SCHEMA notifications TO cpa_identity;

CREATE TABLE notifications.inbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 owner_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
 ticket_id uuid NOT NULL REFERENCES feedback.tickets(id) ON DELETE CASCADE,
 source text NOT NULL CHECK(source IN ('feedback','projection')), source_event bigint NOT NULL,
 source_revision bigint NOT NULL CHECK(source_revision BETWEEN 1 AND 9007199254740991),
 kind text NOT NULL CHECK(kind IN ('PROCESSING','RESOLVED','TEXT_EXPIRED','FEEDBACK_SCOPE_CHANGED')),
 created_at timestamptz NOT NULL, read_at timestamptz,
 UNIQUE(source,source_event)
);
CREATE INDEX notification_owner_order ON notifications.inbox(owner_id,seq DESC);
CREATE INDEX notification_unread ON notifications.inbox(owner_id,seq DESC) WHERE read_at IS NULL;
CREATE INDEX notification_expiry ON notifications.inbox(created_at);
REVOKE ALL ON ALL TABLES IN SCHEMA notifications FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA notifications FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;

-- Metadata only. The source transaction also commits or rolls back its notification.
CREATE FUNCTION notifications.capture_feedback() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,notifications AS $$
BEGIN
 IF NEW.kind IN ('PROCESSING','RESOLVED','TEXT_EXPIRED') THEN
  INSERT INTO notifications.inbox(owner_id,ticket_id,source,source_event,source_revision,kind,created_at)
  SELECT owner_id,NEW.ticket_id,'feedback',NEW.id,NEW.revision,NEW.kind,NEW.at FROM feedback.tickets WHERE id=NEW.ticket_id
  ON CONFLICT(source,source_event) DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER notification_feedback AFTER INSERT ON feedback.events FOR EACH ROW EXECUTE FUNCTION notifications.capture_feedback();

CREATE FUNCTION notifications.capture_projection() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,notifications AS $$
BEGIN
 IF NEW.kind='FEEDBACK_SCOPE_CHANGED' THEN
  INSERT INTO notifications.inbox(owner_id,ticket_id,source,source_event,source_revision,kind,created_at)
  SELECT owner_id,NEW.ticket_id,'projection',NEW.id,NEW.revision,NEW.kind,NEW.at FROM feedback.tickets WHERE id=NEW.ticket_id
  ON CONFLICT(source,source_event) DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER notification_projection AFTER INSERT ON feedback.projection_events FOR EACH ROW EXECUTE FUNCTION notifications.capture_projection();

INSERT INTO notifications.inbox(owner_id,ticket_id,source,source_event,source_revision,kind,created_at)
SELECT t.owner_id,e.ticket_id,'feedback',e.id,e.revision,e.kind,e.at FROM feedback.events e JOIN feedback.tickets t ON t.id=e.ticket_id
WHERE e.kind IN ('PROCESSING','RESOLVED','TEXT_EXPIRED') AND e.at>clock_timestamp()-interval '90 days';
INSERT INTO notifications.inbox(owner_id,ticket_id,source,source_event,source_revision,kind,created_at)
SELECT t.owner_id,e.ticket_id,'projection',e.id,e.revision,e.kind,e.at FROM feedback.projection_events e JOIN feedback.tickets t ON t.id=e.ticket_id
WHERE e.kind='FEEDBACK_SCOPE_CHANGED' AND e.at>clock_timestamp()-interval '90 days';

CREATE FUNCTION notifications.list_inbox(actor uuid,sid uuid,session_rev bigint,gen uuid,before_seq bigint,only_unread boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,notifications AS $$
DECLARE code text; answer jsonb;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'NOTIFICATION_LIST',code); END IF;
 WITH page AS (
  SELECT n.*,CASE WHEN t.content IS NOT NULL AND t.expires_at<=clock_timestamp() THEN 'expired' ELSE t.status END AS current_status
  FROM notifications.inbox n JOIN feedback.tickets t ON t.id=n.ticket_id
  WHERE n.owner_id=actor AND n.created_at>clock_timestamp()-interval '90 days'
   AND (before_seq IS NULL OR n.seq<before_seq) AND (NOT only_unread OR n.read_at IS NULL)
  ORDER BY n.seq DESC LIMIT 51
 ), visible AS (SELECT * FROM page ORDER BY seq DESC LIMIT 50)
 SELECT jsonb_build_object('items',coalesce((SELECT jsonb_agg(jsonb_build_object(
  'id',id,'ticketId',ticket_id,'source',source,'sourceRevision',source_revision,'kind',kind,
  'createdAt',created_at,'readAt',read_at,'currentStatus',current_status) ORDER BY seq DESC) FROM visible),'[]'::jsonb),
  'nextCursor',CASE WHEN (SELECT count(*) FROM page)>50 THEN (SELECT min(seq)::text FROM visible) ELSE NULL END,
  'unreadCount',(SELECT count(*) FROM notifications.inbox WHERE owner_id=actor AND read_at IS NULL AND created_at>clock_timestamp()-interval '90 days')) INTO answer;
 RETURN answer;
END $$;

CREATE FUNCTION notifications.mark_read(actor uuid,sid uuid,session_rev bigint,gen uuid,target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,notifications AS $$
DECLARE code text; item notifications.inbox;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'NOTIFICATION_READ',code); END IF;
 SELECT * INTO item FROM notifications.inbox WHERE id=target AND owner_id=actor AND created_at>clock_timestamp()-interval '90 days' FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','REJECTED','code','NOT_FOUND'); END IF;
 IF item.read_at IS NULL THEN
  UPDATE notifications.inbox SET read_at=clock_timestamp() WHERE id=target RETURNING * INTO item;
  INSERT INTO governance.audit(actor_id,subject_id,session_id,action,outcome,reason)
  VALUES(actor,actor,sid,'NOTIFICATION_READ','ALLOW',item.id::text);
 END IF;
 RETURN jsonb_build_object('id',item.id,'read',true,'readAt',item.read_at,'sourceRevision',item.source_revision);
END $$;

CREATE FUNCTION notifications.prune(batch_size integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,notifications AS $$
DECLARE changed integer;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 DELETE FROM notifications.inbox WHERE id IN (SELECT id FROM notifications.inbox WHERE created_at<=clock_timestamp()-interval '90 days' ORDER BY created_at LIMIT least(greatest(batch_size,1),100));
 GET DIAGNOSTICS changed=ROW_COUNT;
 RETURN changed;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA notifications FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notifications.list_inbox(uuid,uuid,bigint,uuid,bigint,boolean),notifications.mark_read(uuid,uuid,bigint,uuid,uuid),notifications.prune(integer) TO cpa_identity;
