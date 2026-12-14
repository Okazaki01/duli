-- Maintenance roles can locate candidate work, never download personal contents.
GRANT USAGE ON SCHEMA hub,learning TO cpa_worker;
GRANT SELECT(id,owner_id,state,created_at,expires_at) ON hub.uploads TO cpa_worker;
CREATE POLICY maintenance_ids ON hub.uploads FOR SELECT TO cpa_worker USING(true);
GRANT SELECT(id,owner_id,state,created_at) ON learning.object_write_intents TO cpa_worker;
CREATE POLICY legacy_pending_ids ON learning.object_write_intents FOR SELECT TO cpa_worker USING(true);
CREATE TABLE hub.checks(upload_id uuid PRIMARY KEY REFERENCES hub.uploads, owner_id uuid NOT NULL, checked_at timestamptz NOT NULL, outcome text NOT NULL,diagnostic text);
ALTER TABLE hub.checks ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.checks FORCE ROW LEVEL SECURITY;
CREATE POLICY own_checks ON hub.checks TO cpa_app USING(owner_id=hub.actor()) WITH CHECK(owner_id=hub.actor());
GRANT SELECT,INSERT,UPDATE ON hub.checks TO cpa_app;
GRANT SELECT(upload_id,checked_at,outcome) ON hub.checks TO cpa_worker;
CREATE POLICY maintenance_checks ON hub.checks FOR SELECT TO cpa_worker USING(true);
