CREATE TABLE learning.web_entity_versions (
 owner_id uuid NOT NULL REFERENCES identity.users(id),domain text NOT NULL CHECK(domain IN ('history','reading')),
 entity_key text NOT NULL CHECK(length(entity_key) BETWEEN 1 AND 350),revision bigint NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
 PRIMARY KEY(owner_id,domain,entity_key)
);
ALTER TABLE learning.web_entity_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.web_entity_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY web_entity_version_owner ON learning.web_entity_versions TO cpa_app
 USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid) WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON learning.web_entity_versions TO cpa_app;
