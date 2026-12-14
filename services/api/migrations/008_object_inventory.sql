CREATE TABLE hub.storage_observations (
 bucket text NOT NULL, object_key text NOT NULL, object_version text NOT NULL,
 finding text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(bucket,object_key,object_version)
);
CREATE TABLE hub.inventory_cursor (
 bucket text PRIMARY KEY, key_marker text, version_marker text, sweep_bytes bigint NOT NULL DEFAULT 0,
 measured_bytes bigint, measured_at timestamptz
);
GRANT SELECT,INSERT,UPDATE,DELETE ON hub.storage_observations,hub.inventory_cursor TO cpa_worker;
GRANT SELECT(object_key,result_id,redundant_version) ON hub.uploads TO cpa_worker;
GRANT SELECT(id,storage_key,store_version,storage_bucket) ON hub.versions TO cpa_worker;
CREATE POLICY version_inventory ON hub.versions FOR SELECT TO cpa_worker USING(true);
GRANT SELECT(bucket,measured_bytes,measured_at) ON hub.inventory_cursor TO cpa_app;
