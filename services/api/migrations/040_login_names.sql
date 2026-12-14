-- Login aliases are assigned only by a host operator. Registration remains email based.
CREATE TABLE identity.login_names (
 login_name text PRIMARY KEY CHECK(login_name ~ '^[a-z][a-z0-9_-]{2,39}$'),
 owner_id uuid NOT NULL UNIQUE REFERENCES identity.users(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON identity.login_names FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;
GRANT SELECT ON identity.login_names TO cpa_identity;
