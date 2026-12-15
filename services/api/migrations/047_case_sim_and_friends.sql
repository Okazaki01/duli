CREATE SCHEMA social;
CREATE SCHEMA casesim;

REVOKE ALL ON SCHEMA social, casesim FROM PUBLIC;
GRANT USAGE ON SCHEMA social, casesim TO cpa_identity;

-- =========================================================
-- #18 好友系统、公开独砺 ID、隐身/屏蔽与举报留存
-- =========================================================

CREATE TABLE social.profiles (
  owner_id uuid PRIMARY KEY REFERENCES identity.users(id) ON DELETE CASCADE,
  public_id text NOT NULL UNIQUE CHECK (public_id ~ '^DULI-[A-Z0-9]{6,12}$'),
  avatar_seed text NOT NULL,
  visibility text NOT NULL DEFAULT 'online' CHECK (visibility IN ('online', 'invisible')),
  discoverable_by_id boolean NOT NULL DEFAULT true,
  allow_room_invites boolean NOT NULL DEFAULT true,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE social.friendships (
  user_low uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  user_high uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (user_low < user_high),
  PRIMARY KEY (user_low, user_high)
);
CREATE INDEX social_friendships_high_idx ON social.friendships(user_high, user_low);

CREATE TABLE social.friend_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL UNIQUE,
  from_user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  to_user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 120),
  status text NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected', 'withdrawn')),
  cooldown_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_user_id <> to_user_id)
);
CREATE UNIQUE INDEX social_friend_requests_pending_pair_idx
  ON social.friend_requests(from_user_id, to_user_id)
  WHERE status = 'pending';
CREATE INDEX social_friend_requests_to_idx ON social.friend_requests(to_user_id, status, created_at DESC);
CREATE INDEX social_friend_requests_from_idx ON social.friend_requests(from_user_id, status, created_at DESC);

CREATE TABLE social.blocks (
  blocker_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  blocked_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (blocker_id <> blocked_id),
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX social_blocks_blocked_idx ON social.blocks(blocked_id, blocker_id);

CREATE TABLE social.reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL UNIQUE,
  reporter_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  target_user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  room_id uuid,
  match_id uuid,
  message_id text,
  category text NOT NULL CHECK (category IN ('harassment', 'cheating', 'griefing')),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  evidence_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'reviewing', 'closed')),
  retention_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CHECK (reporter_id <> target_user_id)
);
CREATE INDEX social_reports_reporter_idx ON social.reports(reporter_id, created_at DESC);
CREATE INDEX social_reports_retention_idx ON social.reports(retention_until) WHERE status = 'closed' AND retention_until IS NOT NULL;

-- =========================================================
-- #17 联机房间、席位、邀请、快速匹配、权威对局与结算流水
-- =========================================================

CREATE TABLE casesim.rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  template_id text NOT NULL,
  capacity integer NOT NULL CHECK (capacity IN (2, 4)),
  subjects text[] NOT NULL CHECK (cardinality(subjects) BETWEEN 1 AND 6),
  risk_level text NOT NULL CHECK (risk_level IN ('basic', 'standard', 'comprehensive')),
  stage text NOT NULL CHECK (stage IN ('lobby', 'backfilling', 'in_match', 'ended', 'aborted', 'closed')),
  config_version integer NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  match_id uuid,
  kicked_users uuid[] NOT NULL DEFAULT '{}',
  backfill_started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX casesim_rooms_stage_idx ON casesim.rooms(stage, updated_at DESC);

CREATE TABLE casesim.room_seats (
  room_id uuid NOT NULL REFERENCES casesim.rooms(id) ON DELETE CASCADE,
  seat_index integer NOT NULL CHECK (seat_index BETWEEN 0 AND 5),
  role_id text NOT NULL,
  user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  state text NOT NULL CHECK (state IN ('empty', 'reserved', 'ready', 'active', 'disconnected', 'left')),
  ready boolean NOT NULL DEFAULT false,
  origin_kind text NOT NULL DEFAULT 'lobby' CHECK (origin_kind IN ('lobby', 'queue')),
  learned_knowledge text[] NOT NULL DEFAULT '{}',
  reserved_until timestamptz,
  hold_until timestamptz,
  queue_enqueued_at timestamptz,
  joined_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, seat_index)
);
-- 数据库级硬约束：任一账号在同一时刻最多占据一个活跃/预留席位（S02 / T07 / T20）
CREATE UNIQUE INDEX casesim_room_seats_one_active_per_user_idx
  ON casesim.room_seats(user_id)
  WHERE user_id IS NOT NULL AND state IN ('reserved', 'ready', 'active', 'disconnected');
CREATE INDEX casesim_room_seats_user_idx ON casesim.room_seats(user_id) WHERE user_id IS NOT NULL;

CREATE TABLE casesim.room_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL UNIQUE,
  room_id uuid NOT NULL REFERENCES casesim.rooms(id) ON DELETE CASCADE,
  config_version integer NOT NULL CHECK (config_version >= 1),
  inviter_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  invitee_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected', 'expired', 'revoked', 'room_full', 'invalidated')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (inviter_id <> invitee_id)
);
CREATE UNIQUE INDEX casesim_room_invitations_pending_idx
  ON casesim.room_invitations(room_id, invitee_id)
  WHERE status = 'pending';
CREATE INDEX casesim_room_invitations_invitee_idx ON casesim.room_invitations(invitee_id, status, created_at DESC);

CREATE TABLE casesim.match_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL UNIQUE,
  user_id uuid NOT NULL UNIQUE REFERENCES identity.users(id) ON DELETE CASCADE,
  capacity integer NOT NULL CHECK (capacity IN (2, 4)),
  subjects text[] NOT NULL CHECK (cardinality(subjects) BETWEEN 1 AND 6),
  template_id text,
  risk_level text NOT NULL CHECK (risk_level IN ('basic', 'standard', 'comprehensive')),
  learned_knowledge text[] NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('waiting', 'matched')),
  matched_room_id uuid REFERENCES casesim.rooms(id) ON DELETE SET NULL,
  matched_seat_index integer,
  reserved_until timestamptz,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX casesim_match_queue_fifo_idx ON casesim.match_queue(status, enqueued_at ASC, id ASC);

CREATE TABLE casesim.matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL UNIQUE REFERENCES casesim.rooms(id) ON DELETE CASCADE,
  template_id text NOT NULL,
  rule_version text NOT NULL,
  config_version integer NOT NULL,
  subjects text[] NOT NULL,
  risk_level text NOT NULL CHECK (risk_level IN ('basic', 'standard', 'comprehensive')),
  stage text NOT NULL CHECK (stage IN ('active', 'ended', 'aborted')),
  business_day integer NOT NULL DEFAULT 1 CHECK (business_day >= 1),
  initial_balance integer NOT NULL DEFAULT 24,
  balance integer NOT NULL DEFAULT 24,
  target_tasks integer NOT NULL DEFAULT 1,
  completed_tasks integer NOT NULL DEFAULT 0,
  event_seq integer NOT NULL DEFAULT 0,
  state_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ending_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE casesim.match_events (
  match_id uuid NOT NULL REFERENCES casesim.matches(id) ON DELETE CASCADE,
  seq integer NOT NULL CHECK (seq >= 1),
  channel_id text NOT NULL,
  sender_kind text NOT NULL CHECK (sender_kind IN ('npc', 'human', 'system')),
  sender_id text NOT NULL,
  sender_name text NOT NULL,
  visible_roles text[],
  visible_users uuid[],
  payload jsonb NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq)
);
CREATE INDEX casesim_match_events_expiry_idx ON casesim.match_events(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE casesim.match_settlements (
  match_id uuid NOT NULL REFERENCES casesim.matches(id) ON DELETE CASCADE,
  task_no integer NOT NULL CHECK (task_no >= 1),
  operation_id uuid NOT NULL UNIQUE,
  task_id text NOT NULL,
  actor_user_id uuid NOT NULL REFERENCES identity.users(id),
  score_points integer NOT NULL CHECK (score_points BETWEEN 0 AND 4),
  risk_amount integer NOT NULL CHECK (risk_amount IN (4, 8, 12)),
  delta integer NOT NULL,
  balance_before integer NOT NULL,
  balance_after integer NOT NULL,
  status text NOT NULL CHECK (status IN ('settled', 'pending_review')),
  receipt_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, task_no)
);

CREATE TABLE casesim.match_mutes (
  match_id uuid NOT NULL REFERENCES casesim.matches(id) ON DELETE CASCADE,
  muter_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  muted_user_id uuid NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (muter_id <> muted_user_id),
  PRIMARY KEY (match_id, muter_id, muted_user_id)
);

REVOKE ALL ON ALL TABLES IN SCHEMA social, casesim FROM PUBLIC, cpa_app, cpa_worker, cpa_scheduler;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA social, casesim TO cpa_identity;
