CREATE TABLE hub.previews(version_id uuid PRIMARY KEY REFERENCES hub.versions,owner_id uuid NOT NULL,ciphertext bytea NOT NULL);
ALTER TABLE hub.previews ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.previews FORCE ROW LEVEL SECURITY;
CREATE POLICY preview_read ON hub.previews FOR SELECT TO cpa_app USING(EXISTS(SELECT 1 FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE v.id=version_id AND a.deleted_at IS NULL));
CREATE POLICY preview_insert ON hub.previews FOR INSERT TO cpa_app WITH CHECK(owner_id=hub.actor() AND EXISTS(SELECT 1 FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE v.id=version_id AND a.owner_id=hub.actor()));
GRANT SELECT,INSERT ON hub.previews TO cpa_app;
