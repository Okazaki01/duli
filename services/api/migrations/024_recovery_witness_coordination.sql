-- P1.3.15-R2: coordination metadata only, existing account-space task authority remains PostgreSQL.
CREATE TABLE hub.sched_recovery_commits (
  prepare_id text PRIMARY KEY, command_id text NOT NULL UNIQUE,
  before_hash text NOT NULL CHECK(before_hash ~ '^[a-f0-9]{64}$'),
  after_hash text NOT NULL CHECK(after_hash ~ '^[a-f0-9]{64}$'),
  authority_id uuid NOT NULL,
  owner_id text NOT NULL DEFAULT current_setting('duli.scheduler_scope',true),
  committed_ms bigint NOT NULL
);
-- hub.instance is keyed by singleton, not by id. Bind the current authority without changing that frozen entity.
ALTER TABLE hub.sched_recovery_commits ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub.sched_recovery_commits FORCE ROW LEVEL SECURITY;
CREATE POLICY recovery_coordination_owner ON hub.sched_recovery_commits TO cpa_scheduler
  USING(owner_id=current_setting('duli.scheduler_scope',true) AND authority_id=(SELECT id FROM hub.instance))
  WITH CHECK(owner_id=current_setting('duli.scheduler_scope',true) AND authority_id=(SELECT id FROM hub.instance));
GRANT SELECT, INSERT ON hub.sched_recovery_commits TO cpa_scheduler;
