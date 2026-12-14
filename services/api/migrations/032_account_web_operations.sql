CREATE TABLE learning.web_operations (
 owner_id uuid NOT NULL REFERENCES identity.users(id),operation_id uuid NOT NULL,
 request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object'),
 PRIMARY KEY(owner_id,operation_id)
);
ALTER TABLE learning.web_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.web_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY web_operation_owner ON learning.web_operations TO cpa_app
 USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid) WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid);
GRANT SELECT,INSERT ON learning.web_operations TO cpa_app;
