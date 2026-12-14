CREATE INDEX sched_rejected_task ON hub.sched_commands(owner_id,task_id) WHERE kind='reject-artifact';
CREATE FUNCTION hub.delivery_rejection_gate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,hub AS $$
DECLARE task_key text;
BEGIN
 IF TG_TABLE_NAME='sched_archives' THEN
   SELECT task_id INTO STRICT task_key FROM hub.sched_artifacts WHERE id=NEW.artifact_id;
 ELSE
   IF NEW.approval_id IS NULL THEN RETURN NEW; END IF;
   task_key:=NEW.task_id;
 END IF;
 IF EXISTS(SELECT 1 FROM hub.sched_commands WHERE kind='reject-artifact' AND task_id=task_key)
 THEN RAISE EXCEPTION 'ARTIFACT_REJECTED'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION hub.delivery_rejection_gate() FROM PUBLIC;
CREATE TRIGGER delivery_no_approve BEFORE UPDATE OF approval_id ON hub.sched_artifacts
FOR EACH ROW EXECUTE FUNCTION hub.delivery_rejection_gate();
CREATE TRIGGER delivery_no_archive BEFORE INSERT ON hub.sched_archives
FOR EACH ROW EXECUTE FUNCTION hub.delivery_rejection_gate();
