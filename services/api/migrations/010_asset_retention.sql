ALTER TABLE hub.assets ADD COLUMN purge_state text NOT NULL DEFAULT 'retained' CHECK(purge_state IN('retained','pending','purged'));
CREATE TABLE hub.purge_parts(asset_id uuid NOT NULL REFERENCES hub.assets,id uuid PRIMARY KEY REFERENCES hub.versions,owner_id uuid NOT NULL,object_key text NOT NULL,object_version text NOT NULL,bucket text NOT NULL,sha256 text NOT NULL,state text NOT NULL DEFAULT 'PENDING');
ALTER TABLE hub.purge_parts ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.purge_parts FORCE ROW LEVEL SECURITY;
CREATE POLICY purge_owner ON hub.purge_parts TO cpa_app USING(owner_id=hub.actor()) WITH CHECK(owner_id=hub.actor());
GRANT SELECT,INSERT,UPDATE ON hub.purge_parts TO cpa_app;
-- Owners need their own tombstoned versions for retention checks, never for download.
CREATE POLICY retained_owner_versions ON hub.versions FOR SELECT TO cpa_app USING(EXISTS(SELECT 1 FROM hub.assets a WHERE a.id=asset_id AND a.owner_id=hub.actor()));
-- Only the authenticated service may ask whether any private/bookmarked derivative prevents destruction.
CREATE FUNCTION hub.purge_blocked(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT NOT EXISTS(SELECT 1 FROM hub.assets WHERE id=$1 AND owner_id=hub.actor() AND deleted_at IS NOT NULL)
 OR EXISTS(SELECT 1 FROM hub.refs r JOIN hub.versions v ON v.id=r.version_id WHERE v.asset_id=$1)
 OR EXISTS(SELECT 1 FROM hub.relations r JOIN hub.versions v ON r.kind='source_version' AND v.id::text=r.target WHERE v.asset_id=$1)
$$;
REVOKE ALL ON FUNCTION hub.purge_blocked(uuid) FROM PUBLIC;GRANT EXECUTE ON FUNCTION hub.purge_blocked(uuid) TO cpa_app;
GRANT SELECT(id,owner_id,purge_state,deleted_at) ON hub.assets TO cpa_worker;
CREATE POLICY purge_scanner ON hub.assets FOR SELECT TO cpa_worker USING(true);
