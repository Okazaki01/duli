CREATE TABLE learning.account_history (
 owner_id uuid PRIMARY KEY REFERENCES identity.users(id),
 revision bigint NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 deleted boolean NOT NULL, document jsonb, updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((deleted AND document IS NULL) OR (NOT deleted AND document IS NOT NULL AND jsonb_typeof(document)='object'))
);
CREATE TABLE learning.account_history_operations (
 owner_id uuid NOT NULL REFERENCES identity.users(id), operation_id uuid NOT NULL,
 request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'), receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object'),
 PRIMARY KEY(owner_id,operation_id)
);
ALTER TABLE learning.account_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.account_history FORCE ROW LEVEL SECURITY;
ALTER TABLE learning.account_history_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.account_history_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY account_history_owner ON learning.account_history TO cpa_app
 USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)
 WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid);
CREATE POLICY account_history_operation_owner ON learning.account_history_operations TO cpa_app
 USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)
 WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON learning.account_history TO cpa_app;
GRANT SELECT,INSERT ON learning.account_history_operations TO cpa_app;
