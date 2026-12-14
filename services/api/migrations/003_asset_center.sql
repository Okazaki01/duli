CREATE SCHEMA hub;
GRANT USAGE ON SCHEMA hub TO cpa_app;
CREATE FUNCTION hub.actor() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.user_id',true),'')::uuid $$;
CREATE TABLE hub.curators(id uuid PRIMARY KEY REFERENCES identity.users);
GRANT SELECT ON hub.curators TO cpa_app;
CREATE TABLE hub.assets (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES identity.users, space text NOT NULL CHECK(space IN ('private','public')),
 name text NOT NULL, category text NOT NULL, subject text, exam_year integer, tags text[] NOT NULL DEFAULT '{}',
 source_type text NOT NULL, source_ref text, rights text NOT NULL, review text NOT NULL DEFAULT 'unreviewed',
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 revision integer NOT NULL DEFAULT 0, CHECK(space='private' OR rights='public-distribution')
);
CREATE INDEX asset_list ON hub.assets(owner_id, updated_at DESC,id);
CREATE INDEX asset_public ON hub.assets(updated_at DESC,id) WHERE space='public' AND deleted_at IS NULL;
CREATE INDEX asset_tags ON hub.assets USING gin(tags);
ALTER TABLE hub.assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.assets FORCE ROW LEVEL SECURITY;
CREATE POLICY read_assets ON hub.assets FOR SELECT TO cpa_app USING((space='private' AND owner_id=hub.actor()) OR (space='public' AND (deleted_at IS NULL OR hub.actor() IN(SELECT id FROM hub.curators))));
CREATE POLICY add_assets ON hub.assets FOR INSERT TO cpa_app WITH CHECK(owner_id=hub.actor() AND (space='private' OR hub.actor() IN(SELECT id FROM hub.curators)));
CREATE POLICY change_assets ON hub.assets FOR UPDATE TO cpa_app USING((space='private' AND owner_id=hub.actor()) OR (space='public' AND hub.actor() IN(SELECT id FROM hub.curators))) WITH CHECK((space='private' AND owner_id=hub.actor()) OR (space='public' AND hub.actor() IN(SELECT id FROM hub.curators)));
CREATE TABLE hub.versions (
 id uuid PRIMARY KEY, asset_id uuid NOT NULL REFERENCES hub.assets, seq integer NOT NULL, filename text NOT NULL, mime text NOT NULL,
 size_bytes bigint NOT NULL CHECK(size_bytes>=0), sha256 text NOT NULL CHECK(length(sha256)=64), storage_key text NOT NULL,
 store_version text NOT NULL, state text NOT NULL CHECK(state IN('ACTIVE','QUARANTINED')), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(asset_id,seq)
);
ALTER TABLE hub.versions ENABLE ROW LEVEL SECURITY; ALTER TABLE hub.versions FORCE ROW LEVEL SECURITY;
CREATE POLICY read_versions ON hub.versions FOR SELECT TO cpa_app USING(EXISTS(SELECT 1 FROM hub.assets a WHERE a.id=asset_id AND a.deleted_at IS NULL));
CREATE POLICY add_versions ON hub.versions FOR INSERT TO cpa_app WITH CHECK(EXISTS(SELECT 1 FROM hub.assets a WHERE a.id=asset_id AND a.deleted_at IS NULL AND ((a.space='private' AND a.owner_id=hub.actor()) OR (a.space='public' AND hub.actor() IN(SELECT id FROM hub.curators)))));
CREATE TABLE hub.uploads(id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES identity.users, op uuid NOT NULL, request_hash text NOT NULL, spec jsonb NOT NULL,
 object_key text UNIQUE NOT NULL, backend_id text, state text NOT NULL, parts jsonb NOT NULL DEFAULT '{}', result_id uuid, expires_at timestamptz NOT NULL DEFAULT now()+interval '1 day', created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_id,op));
CREATE TABLE hub.preferences(owner_id uuid NOT NULL REFERENCES identity.users,asset_id uuid NOT NULL REFERENCES hub.assets,favorite boolean NOT NULL DEFAULT false, seen_at timestamptz,PRIMARY KEY(owner_id,asset_id));
CREATE TABLE hub.audit(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner_id uuid NOT NULL, asset_id uuid NOT NULL REFERENCES hub.assets, version_id uuid, action text NOT NULL, at timestamptz NOT NULL DEFAULT now());
DO $$ DECLARE tbl text; BEGIN FOREACH tbl IN ARRAY ARRAY['uploads','preferences','audit'] LOOP EXECUTE format('ALTER TABLE hub.%I ENABLE ROW LEVEL SECURITY',tbl);EXECUTE format('ALTER TABLE hub.%I FORCE ROW LEVEL SECURITY',tbl);EXECUTE format('CREATE POLICY own ON hub.%I TO cpa_app USING(owner_id=hub.actor()) WITH CHECK(owner_id=hub.actor())',tbl);END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON hub.assets,hub.uploads,hub.preferences TO cpa_app;
GRANT SELECT,INSERT ON hub.versions,hub.audit TO cpa_app;
ALTER TABLE hub.assets ADD UNIQUE(id,owner_id);
CREATE TABLE hub.grants(asset_id uuid NOT NULL,owner_id uuid NOT NULL,grantee uuid NOT NULL REFERENCES identity.users, expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false,PRIMARY KEY(asset_id,grantee),FOREIGN KEY(asset_id,owner_id) REFERENCES hub.assets(id,owner_id));
ALTER TABLE hub.grants ENABLE ROW LEVEL SECURITY; ALTER TABLE hub.grants FORCE ROW LEVEL SECURITY;
CREATE POLICY read_grants ON hub.grants FOR SELECT TO cpa_app USING(owner_id=hub.actor() OR grantee=hub.actor());
CREATE POLICY add_grants ON hub.grants FOR INSERT TO cpa_app WITH CHECK(owner_id=hub.actor());
CREATE POLICY update_grants ON hub.grants FOR UPDATE TO cpa_app USING(owner_id=hub.actor()) WITH CHECK(owner_id=hub.actor());
GRANT SELECT,INSERT,UPDATE ON hub.grants TO cpa_app;
CREATE POLICY shared_asset ON hub.assets FOR SELECT TO cpa_app USING(space='private' AND rights='public-distribution' AND deleted_at IS NULL AND EXISTS(SELECT 1 FROM hub.grants g WHERE g.asset_id=id AND g.grantee=hub.actor() AND NOT g.revoked AND g.expires_at>now()));
CREATE TABLE hub.refs(id uuid PRIMARY KEY,owner_id uuid NOT NULL,version_id uuid NOT NULL REFERENCES hub.versions,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(owner_id,version_id));
ALTER TABLE hub.refs ENABLE ROW LEVEL SECURITY;ALTER TABLE hub.refs FORCE ROW LEVEL SECURITY;
CREATE POLICY own_refs ON hub.refs TO cpa_app USING(owner_id=hub.actor()) WITH CHECK(owner_id=hub.actor());
GRANT SELECT,INSERT ON hub.refs TO cpa_app;
