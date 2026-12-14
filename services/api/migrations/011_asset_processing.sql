ALTER TABLE hub.version_sources ADD COLUMN generating_task_id uuid;
CREATE TABLE hub.processing_records(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,version_id uuid NOT NULL REFERENCES hub.versions, owner_id uuid NOT NULL,operation text NOT NULL,state text NOT NULL,reason text NOT NULL,at timestamptz NOT NULL DEFAULT now());
ALTER TABLE hub.processing_records ENABLE ROW LEVEL SECURITY; ALTER TABLE hub.processing_records FORCE ROW LEVEL SECURITY;
CREATE POLICY processing_read ON hub.processing_records FOR SELECT TO cpa_app USING(EXISTS(SELECT 1 FROM hub.versions v WHERE v.id=version_id));
CREATE POLICY processing_append ON hub.processing_records FOR INSERT TO cpa_app WITH CHECK(owner_id=hub.actor() AND EXISTS(SELECT 1 FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE v.id=version_id AND a.owner_id=hub.actor()));
GRANT SELECT,INSERT ON hub.processing_records TO cpa_app;
