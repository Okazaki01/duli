CREATE SCHEMA identity;
CREATE SCHEMA learning;
CREATE SCHEMA infrastructure;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE TABLE identity.users (
 id uuid PRIMARY KEY, email text NOT NULL UNIQUE, display_name text NOT NULL,
 password_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(length(display_name) BETWEEN 1 AND 40)
);
CREATE TABLE identity.sessions (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES identity.users(id),
 token_hash text NOT NULL UNIQUE, csrf_token text NOT NULL, device_label text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE INDEX sessions_owner ON identity.sessions(owner_id, expires_at);

CREATE TABLE learning.notes (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES identity.users(id),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 120), body text NOT NULL CHECK(length(body)<=20000),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 operation_id uuid NOT NULL, request_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 deleted_at timestamptz, UNIQUE(owner_id,operation_id)
);
CREATE INDEX notes_owner_updated ON learning.notes(owner_id,updated_at DESC,id) WHERE deleted_at IS NULL;
CREATE TABLE learning.objects (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES identity.users(id),
 filename text NOT NULL, storage_key uuid NOT NULL UNIQUE, byte_size integer NOT NULL CHECK(byte_size BETWEEN 0 AND 500000),
 sha256 text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX objects_owner ON learning.objects(owner_id,created_at);

CREATE TABLE infrastructure.outbox (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES identity.users(id),
 event_type text NOT NULL, aggregate_id uuid NOT NULL, revision integer NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','done','dead')),
 attempts integer NOT NULL DEFAULT 0, lease_token uuid, lease_until timestamptz,
 available_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
 completed_at timestamptz
);
CREATE INDEX outbox_available ON infrastructure.outbox(state,available_at,lease_until);
CREATE TABLE infrastructure.consumer_receipts (
 consumer text NOT NULL, event_id uuid NOT NULL REFERENCES infrastructure.outbox(id),
 processed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(consumer,event_id)
);

GRANT USAGE ON SCHEMA identity TO cpa_identity;
GRANT SELECT,INSERT ON identity.users TO cpa_identity;
GRANT SELECT,INSERT,UPDATE ON identity.sessions TO cpa_identity;
GRANT USAGE ON SCHEMA learning,infrastructure TO cpa_app;
GRANT SELECT,INSERT,UPDATE ON learning.notes TO cpa_app;
GRANT SELECT,INSERT,DELETE ON learning.objects TO cpa_app;
GRANT INSERT ON infrastructure.outbox TO cpa_app;
GRANT USAGE ON SCHEMA infrastructure TO cpa_worker;
GRANT SELECT,UPDATE ON infrastructure.outbox TO cpa_worker;
GRANT SELECT,INSERT ON infrastructure.consumer_receipts TO cpa_worker;

ALTER TABLE learning.notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.notes FORCE ROW LEVEL SECURITY;
CREATE POLICY notes_owner ON learning.notes TO cpa_app
 USING (owner_id = nullif(current_setting('app.user_id',true),'')::uuid)
 WITH CHECK (owner_id = nullif(current_setting('app.user_id',true),'')::uuid);
ALTER TABLE learning.objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.objects FORCE ROW LEVEL SECURITY;
CREATE POLICY objects_owner ON learning.objects TO cpa_app
 USING (owner_id = nullif(current_setting('app.user_id',true),'')::uuid)
 WITH CHECK (owner_id = nullif(current_setting('app.user_id',true),'')::uuid);
ALTER TABLE infrastructure.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE infrastructure.outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_insert ON infrastructure.outbox FOR INSERT TO cpa_app
 WITH CHECK (owner_id = nullif(current_setting('app.user_id',true),'')::uuid);
CREATE POLICY outbox_worker ON infrastructure.outbox TO cpa_worker USING(true) WITH CHECK(true);
