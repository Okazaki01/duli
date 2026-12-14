-- R2 additive security domain. No ordinary asset is relabelled or re-encrypted.
CREATE TABLE hub.protected_head(singleton boolean PRIMARY KEY CHECK(singleton),seq bigint NOT NULL DEFAULT 0,hash text NOT NULL DEFAULT repeat('0',64),epoch uuid NOT NULL DEFAULT gen_random_uuid(),frozen boolean NOT NULL DEFAULT false);
ALTER TABLE hub.protected_head ADD COLUMN last_ms bigint NOT NULL DEFAULT 0;
INSERT INTO hub.protected_head(singleton) VALUES(true);
CREATE TABLE hub.protected_devices(id uuid PRIMARY KEY,owner_id uuid NOT NULL REFERENCES identity.users,session_id text NOT NULL,session_revision bigint NOT NULL,public_key text NOT NULL,revision bigint NOT NULL DEFAULT 1,revoked boolean NOT NULL DEFAULT false);
CREATE TABLE hub.protected_deliveries(id uuid PRIMARY KEY,owner_id uuid NOT NULL REFERENCES identity.users,version_id uuid NOT NULL UNIQUE,key_record uuid NOT NULL UNIQUE,policy_id uuid NOT NULL,revision bigint NOT NULL DEFAULT 1,source_ids jsonb NOT NULL DEFAULT '[]',state text NOT NULL CHECK(state IN('MATERIAL_PENDING','CANDIDATE','REGISTERED','ACTIVE','REVOKED','QUARANTINED','KEY_OPERATION_UNKNOWN')),root_wrapper jsonb,manifest jsonb,manifest_digest text,asset_id uuid REFERENCES hub.assets,local_authority uuid,key_epoch bigint NOT NULL DEFAULT 1,receipt_id uuid,created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE hub.protected_deliveries ADD COLUMN local_commit text;
ALTER TABLE hub.protected_deliveries ADD COLUMN source_digest text NOT NULL DEFAULT '';
CREATE TABLE hub.protected_sources(id uuid PRIMARY KEY,owner_id uuid NOT NULL REFERENCES identity.users,asset_id uuid REFERENCES hub.assets,version_id uuid REFERENCES hub.versions,revision bigint NOT NULL DEFAULT 1,revoked boolean NOT NULL DEFAULT false,parent_ids jsonb NOT NULL DEFAULT '[]',rights text NOT NULL CHECK(rights IN('restricted','independent-reviewed')),review_receipt uuid);
ALTER TABLE hub.protected_sources ADD COLUMN source_stamp text NOT NULL DEFAULT '';
CREATE TABLE hub.protected_challenges(id uuid PRIMARY KEY,owner_id uuid NOT NULL REFERENCES identity.users,device_id uuid NOT NULL REFERENCES hub.protected_devices,delivery_id uuid NOT NULL REFERENCES hub.protected_deliveries,binding text NOT NULL,revision_digest text NOT NULL,deadline bigint NOT NULL,state text NOT NULL CHECK(state IN('ISSUED','CONSUMED_PENDING','CONSUMED','ADMITTED','DENIED')),sender_hash text,receipt_id uuid,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE hub.protected_audit(id uuid PRIMARY KEY,owner_id uuid,kind text NOT NULL,resource uuid,at_ms bigint NOT NULL,code text NOT NULL);
CREATE TABLE hub.protected_sessions(id text PRIMARY KEY,owner_id uuid NOT NULL,revision bigint NOT NULL,revoked boolean NOT NULL);
CREATE TABLE hub.protected_enrollments(id uuid PRIMARY KEY,owner_id uuid NOT NULL,session_id text NOT NULL,public_key text NOT NULL,deadline bigint NOT NULL,consumed boolean NOT NULL DEFAULT false);
CREATE TABLE hub.protected_write_slots(id uuid PRIMARY KEY,delivery_id uuid NOT NULL REFERENCES hub.protected_deliveries,state text NOT NULL CHECK(state IN('AVAILABLE','CONSUMED')));
ALTER TABLE hub.protected_write_slots ADD COLUMN receipt_id uuid;
CREATE TABLE hub.protected_intents(id uuid PRIMARY KEY,prior_seq bigint NOT NULL,prior_hash text NOT NULL,state_snapshot text NOT NULL,state text NOT NULL CHECK(state IN('PENDING','CONFIRMED')),created_ms bigint NOT NULL);
CREATE TABLE hub.protected_budgets(id uuid PRIMARY KEY,releases bigint NOT NULL DEFAULT 0,generations bigint NOT NULL DEFAULT 0);
CREATE TABLE hub.protected_invitations(id uuid PRIMARY KEY,owner_id uuid NOT NULL,session_id text NOT NULL,token_hash text NOT NULL,deadline bigint NOT NULL,consumed boolean NOT NULL DEFAULT false);
CREATE TABLE hub.protected_creation_challenges(id uuid PRIMARY KEY,owner_id uuid NOT NULL,device_id uuid NOT NULL REFERENCES hub.protected_devices,binding text NOT NULL,deadline bigint NOT NULL,consumed boolean NOT NULL DEFAULT false,delivery_id uuid);
CREATE TABLE hub.protected_reviewers(id uuid PRIMARY KEY,reviewer_id uuid NOT NULL REFERENCES identity.users,source_owner uuid NOT NULL REFERENCES identity.users,revoked boolean NOT NULL DEFAULT false,UNIQUE(reviewer_id,source_owner));
CREATE TABLE hub.protected_rights_reviews(id uuid PRIMARY KEY,source_id uuid NOT NULL REFERENCES hub.protected_sources,beneficiary uuid NOT NULL REFERENCES identity.users,evidence_id uuid NOT NULL,first_reviewer uuid NOT NULL REFERENCES identity.users,second_reviewer uuid REFERENCES identity.users,state text NOT NULL CHECK(state IN('PROPOSED','APPROVED','REVOKED')),expires_ms bigint,new_source_id uuid);
ALTER TABLE hub.protected_rights_reviews ADD COLUMN permissions jsonb NOT NULL DEFAULT '["view"]';
ALTER TABLE hub.protected_rights_reviews ADD COLUMN approval_snapshot jsonb NOT NULL;
-- Local asset versions exist only in SQLite, so version_id deliberately has no PG FK.
-- App/worker roles have no direct key-domain table access. Service calls use a dedicated role.
DO $$BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='cpa_protected') THEN CREATE ROLE cpa_protected NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS; END IF; END$$;
GRANT USAGE ON SCHEMA hub,identity TO cpa_protected;
GRANT SELECT,INSERT,UPDATE ON hub.protected_head,hub.protected_devices,hub.protected_deliveries,hub.protected_sources,hub.protected_challenges,hub.protected_audit,hub.protected_sessions TO cpa_protected;
GRANT SELECT,INSERT,UPDATE ON hub.protected_enrollments TO cpa_protected;
GRANT SELECT,INSERT,UPDATE ON hub.protected_write_slots,hub.protected_intents,hub.protected_budgets TO cpa_protected;
GRANT SELECT,INSERT,UPDATE ON hub.protected_invitations TO cpa_protected;
GRANT SELECT,INSERT,UPDATE,DELETE ON hub.protected_creation_challenges TO cpa_protected;
GRANT SELECT ON hub.protected_reviewers TO cpa_protected;
GRANT SELECT,INSERT,UPDATE ON hub.protected_rights_reviews TO cpa_protected;
GRANT DELETE ON hub.protected_challenges,hub.protected_enrollments,hub.protected_audit TO cpa_protected;
GRANT SELECT ON identity.sessions,hub.assets,hub.versions,hub.grants TO cpa_protected;
CREATE TABLE hub.protected_asset_versions(version_id uuid PRIMARY KEY REFERENCES hub.versions,delivery_id uuid NOT NULL REFERENCES hub.protected_deliveries);
GRANT SELECT,INSERT ON hub.protected_asset_versions TO cpa_protected;
GRANT SELECT ON hub.protected_asset_versions TO cpa_app,cpa_scheduler;
CREATE FUNCTION hub.protected_version_restricted(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT EXISTS(SELECT 1 FROM hub.protected_asset_versions WHERE version_id=target)
 OR EXISTS(SELECT 1 FROM hub.protected_sources WHERE version_id=target)
$$;
REVOKE ALL ON FUNCTION hub.protected_version_restricted(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.protected_version_restricted(uuid) TO cpa_app,cpa_scheduler;
CREATE FUNCTION hub.protected_session_valid(actor uuid,sid text,rev bigint) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub,identity AS $$
 SELECT EXISTS(SELECT 1 FROM identity.sessions WHERE id::text=sid AND owner_id=actor AND permission_revision=rev AND revoked_at IS NULL AND expires_at>clock_timestamp())
$$;
CREATE FUNCTION hub.protected_source_stamp(aid uuid,vid uuid,actor uuid,owned boolean DEFAULT false) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT v.sha256||':'||coalesce((SELECT max(id)::text FROM hub.audit WHERE asset_id=a.id AND action IN('trash','restore','grant_changed')),'0')
 FROM hub.assets a JOIN hub.versions v ON v.asset_id=a.id
 WHERE a.id=aid AND v.id=vid AND a.deleted_at IS NULL AND a.purge_state='retained' AND v.state='ACTIVE'
 AND (a.owner_id=actor OR (NOT owned AND (a.space='public' OR (a.rights='public-distribution' AND EXISTS(SELECT 1 FROM hub.grants g WHERE g.asset_id=a.id AND g.grantee=actor AND NOT g.revoked AND g.expires_at>clock_timestamp())))))
$$;
REVOKE ALL ON FUNCTION hub.protected_session_valid(uuid,text,bigint),hub.protected_source_stamp(uuid,uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.protected_session_valid(uuid,text,bigint),hub.protected_source_stamp(uuid,uuid,uuid,boolean) TO cpa_protected;
CREATE FUNCTION hub.protected_reviewed_content_hash(source uuid,actor uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT v.sha256 FROM hub.protected_sources s JOIN hub.protected_rights_reviews r ON r.id=s.review_receipt JOIN hub.versions v ON v.id=s.version_id
 WHERE s.id=source AND s.owner_id=actor AND s.rights='independent-reviewed' AND NOT s.revoked AND r.beneficiary=actor AND r.state='APPROVED' AND (r.expires_ms IS NULL OR r.expires_ms>floor(extract(epoch from clock_timestamp())*1000)::bigint)
$$;
REVOKE ALL ON FUNCTION hub.protected_reviewed_content_hash(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.protected_reviewed_content_hash(uuid,uuid) TO cpa_protected;
GRANT EXECUTE ON FUNCTION hub.bus_lock() TO cpa_protected;
CREATE OR REPLACE FUNCTION hub.sched_asset_stamp(aid text,vid text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT v.sha256||':'||a.revision||':'||COALESCE((SELECT max(id) FROM hub.audit WHERE asset_id=a.id AND action IN('trash','restore','grant_changed')),0)
 FROM hub.assets a JOIN hub.versions v ON v.asset_id=a.id WHERE a.id::text=aid AND v.id::text=vid AND a.deleted_at IS NULL AND a.revision=v.seq AND v.state='ACTIVE'
 AND NOT hub.protected_version_restricted(v.id)
 AND (a.space='public' OR a.owner_id::text=current_setting('duli.scheduler_scope',true) OR EXISTS(SELECT 1 FROM hub.grants g WHERE g.asset_id=a.id AND g.grantee::text=current_setting('duli.scheduler_scope',true) AND NOT g.revoked AND g.expires_at>clock_timestamp()))
$$;
