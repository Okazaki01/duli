CREATE TABLE learning.account_exams (
 owner_id uuid NOT NULL REFERENCES identity.users(id), exam_id uuid NOT NULL, creation_operation_id uuid NOT NULL,
 revision bigint NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991), document jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,exam_id), UNIQUE(owner_id,creation_operation_id)
);
CREATE TABLE learning.account_exam_operations (
 owner_id uuid NOT NULL REFERENCES identity.users(id),operation_id uuid NOT NULL,request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),receipt jsonb NOT NULL,
 PRIMARY KEY(owner_id,operation_id)
);
ALTER TABLE learning.account_exams ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.account_exams FORCE ROW LEVEL SECURITY;
ALTER TABLE learning.account_exam_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE learning.account_exam_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY account_exam_owner ON learning.account_exams TO cpa_app
 USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid) WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid);
CREATE POLICY account_exam_operation_owner ON learning.account_exam_operations TO cpa_app
 USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid) WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON learning.account_exams TO cpa_app;
GRANT SELECT,INSERT ON learning.account_exam_operations TO cpa_app;
