CREATE TABLE learning.object_write_intents (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES identity.users(id),
 storage_key uuid NOT NULL UNIQUE, filename text NOT NULL, byte_size integer NOT NULL CHECK (byte_size BETWEEN 0 AND 500000),
 sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
 state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','ACTIVE')),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE learning.object_write_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.object_write_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY write_intent_owner ON learning.object_write_intents TO cpa_app
 USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)
 WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON learning.object_write_intents TO cpa_app;
CREATE INDEX pending_object_writes ON learning.object_write_intents(owner_id,created_at) WHERE state='PENDING';
