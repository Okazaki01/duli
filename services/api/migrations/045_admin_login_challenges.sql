-- The management console publishes only an HMAC; the displayed code never enters PostgreSQL.
ALTER TABLE identity.sessions ADD COLUMN admin_role_revision bigint;
CREATE TABLE governance.admin_login_policy(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), enforced boolean NOT NULL DEFAULT false);
INSERT INTO governance.admin_login_policy(singleton) VALUES(true);
CREATE TABLE governance.admin_login_settings(
 owner_id uuid PRIMARY KEY REFERENCES identity.users(id), interval_seconds integer NOT NULL DEFAULT 30 CHECK(interval_seconds BETWEEN 15 AND 300),
 revision bigint NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991)
);
CREATE TABLE governance.admin_login_challenges(
 id uuid PRIMARY KEY, issued_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 owner_id uuid NOT NULL REFERENCES identity.users(id), digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
 generation uuid NOT NULL, boot_id uuid NOT NULL, settings_revision bigint NOT NULL, role_revision bigint NOT NULL,
 credential_revision bigint NOT NULL, interval_seconds integer NOT NULL CHECK(interval_seconds BETWEEN 15 AND 300),
 issued_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 state text NOT NULL CHECK(state IN('active','reserved','consumed','locked','superseded')),
 failures integer NOT NULL DEFAULT 0 CHECK(failures BETWEEN 0 AND 5), reservation_id uuid
);
CREATE INDEX admin_login_owner ON governance.admin_login_challenges(owner_id,issued_sequence DESC);
CREATE TABLE governance.admin_login_operations(
 id uuid PRIMARY KEY, kind text NOT NULL, owner_id uuid, payload jsonb NOT NULL, receipt jsonb NOT NULL
);
REVOKE ALL ON governance.admin_login_policy,governance.admin_login_settings,governance.admin_login_challenges,governance.admin_login_operations FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;

-- An old binary still calling this signature must not turn off the new requirement.
CREATE OR REPLACE FUNCTION governance.confirm_login(actor uuid,verified_hash text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE credential bigint;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 PERFORM 1 FROM identity.users WHERE id=actor AND password_hash=verified_hash FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'LOGIN_CREDENTIAL_CHANGED'; END IF;
 IF (SELECT enforced FROM governance.admin_login_policy WHERE singleton) AND EXISTS(SELECT 1 FROM governance.role_grants WHERE owner_id=actor AND active) THEN
  RAISE EXCEPTION 'ADMIN_CODE_REQUIRED';
 END IF;
 INSERT INTO governance.account_security(owner_id) VALUES(actor) ON CONFLICT DO NOTHING;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor FOR SHARE;
 RETURN credential;
END $$;

-- This lock is acquired before the process checks its monotonic deadline.
CREATE FUNCTION governance.confirm_login_lock() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
 SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE
$$;

-- A correct code is reserved before external fences. A rejected attempt commits its counter and audit.
CREATE FUNCTION governance.confirm_login(actor uuid,verified_hash text,gen uuid,boot uuid,challenge uuid,reservation uuid,candidate text,local_valid boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE credential bigint;r governance.role_grants;c governance.admin_login_challenges;enforced boolean;reason text;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 PERFORM 1 FROM identity.users WHERE id=actor AND password_hash=verified_hash FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'LOGIN_CREDENTIAL_CHANGED';END IF;
 INSERT INTO governance.account_security(owner_id) VALUES(actor) ON CONFLICT DO NOTHING;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor FOR SHARE;
 SELECT * INTO r FROM governance.role_grants WHERE owner_id=actor FOR SHARE;
 SELECT p.enforced INTO enforced FROM governance.admin_login_policy p WHERE singleton;
 IF enforced AND coalesce(r.active,false) THEN
  SELECT * INTO c FROM governance.admin_login_challenges WHERE id=challenge AND owner_id=actor FOR UPDATE;
  IF NOT FOUND OR c.state<>'active' OR c.generation IS DISTINCT FROM gen OR c.boot_id IS DISTINCT FROM boot
    OR c.role_revision<>r.revision OR c.credential_revision<>credential
    OR c.settings_revision<>coalesce((SELECT revision FROM governance.admin_login_settings WHERE owner_id=actor),1)
    OR c.expires_at<=clock_timestamp() OR NOT coalesce(local_valid,false) THEN
   reason:='ADMIN_CODE_UNAVAILABLE';
  ELSIF candidate IS NULL OR c.digest<>candidate THEN
   UPDATE governance.admin_login_challenges SET failures=failures+1,state=CASE WHEN failures+1>=5 THEN 'locked' ELSE state END WHERE id=c.id;
   reason:='ADMIN_CODE_INVALID';
  ELSE
   UPDATE governance.admin_login_challenges SET state='reserved',reservation_id=reservation WHERE id=c.id;
  END IF;
  IF reason IS NOT NULL THEN
   INSERT INTO governance.audit(actor_id,subject_id,action,outcome,reason) VALUES(actor,actor,'ADMIN_LOGIN','DENY',reason);
   RETURN jsonb_build_object('accepted',false,'code',reason);
  END IF;
 END IF;
 RETURN jsonb_build_object('accepted',true,'credentialRevision',credential,'roleActive',coalesce(r.active,false),
  'roleRevision',coalesce(r.revision,0),'enforced',enforced,'reservationId',CASE WHEN enforced AND coalesce(r.active,false) THEN reservation ELSE NULL END);
END $$;

-- Called in the same transaction that inserts the session; no external calls while the first lock is held.
CREATE FUNCTION governance.finish_admin_login(actor uuid,verified_hash text,gen uuid,boot uuid,reservation uuid,expected_credential bigint,expected_role bigint,expected_active boolean,expected_enforced boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE credential bigint;r governance.role_grants;c governance.admin_login_challenges;enforced boolean;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 PERFORM 1 FROM identity.users WHERE id=actor AND password_hash=verified_hash FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'LOGIN_CREDENTIAL_CHANGED';END IF;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor FOR SHARE;
 SELECT * INTO r FROM governance.role_grants WHERE owner_id=actor FOR SHARE;
 SELECT p.enforced INTO enforced FROM governance.admin_login_policy p WHERE singleton;
 IF credential IS DISTINCT FROM expected_credential OR coalesce(r.revision,0)<>expected_role OR coalesce(r.active,false)<>expected_active OR enforced<>expected_enforced THEN
  RAISE EXCEPTION 'LOGIN_STATE_CHANGED';
 END IF;
 IF enforced AND coalesce(r.active,false) THEN
  SELECT * INTO c FROM governance.admin_login_challenges WHERE owner_id=actor AND reservation_id=reservation FOR UPDATE;
  IF NOT FOUND OR c.state<>'reserved' OR c.generation IS DISTINCT FROM gen OR c.boot_id IS DISTINCT FROM boot
    OR c.credential_revision<>credential OR c.role_revision<>r.revision
    OR c.settings_revision<>coalesce((SELECT revision FROM governance.admin_login_settings WHERE owner_id=actor),1) THEN
   RAISE EXCEPTION 'LOGIN_STATE_CHANGED';
  END IF;
  IF c.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'ADMIN_RESERVATION_EXPIRED';END IF;
  UPDATE governance.admin_login_challenges SET state='consumed' WHERE id=c.id;
 END IF;
 RETURN jsonb_build_object('credentialRevision',credential,'adminRoleRevision',CASE WHEN enforced AND coalesce(r.active,false) THEN r.revision ELSE NULL END);
END $$;

-- Fixed reasons only; never store a code, digest, credential, or session token in this audit.
CREATE FUNCTION governance.admin_login_post_failure(actor uuid,reservation uuid,reason text,fence_result text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
BEGIN
 IF reason NOT IN('EXPIRED','STATE_CHANGED','FENCE_UNCONFIRMED','COMMIT_UNCONFIRMED') OR
    fence_result NOT IN('NOT_ATTEMPTED','PROTECTION_UNCONFIRMED','PROTECTION_CONFIRMED','ASSET_UNCONFIRMED',
      'ASSET_UNCONFIRMED_AFTER_PROTECTION','ASSET_CONFIRMED','PROTECTION_AND_ASSET_CONFIRMED') THEN
  RAISE EXCEPTION 'ADMIN_INPUT_INVALID';
 END IF;
 IF EXISTS(SELECT 1 FROM governance.admin_login_challenges WHERE owner_id=actor AND reservation_id=reservation) THEN
  INSERT INTO governance.audit(actor_id,subject_id,action,outcome,reason)
   VALUES(actor,actor,'ADMIN_LOGIN_POST_RESERVATION','DENY',reason||':'||fence_result);
 END IF;
END $$;

CREATE FUNCTION governance.admin_login_status(gen uuid,boot uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE result jsonb;stamp timestamptz;
BEGIN
 stamp:=clock_timestamp();
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',u.id,'displayName',u.display_name,'loginName',ln.login_name,
  'intervalSeconds',coalesce(s.interval_seconds,30),'settingsRevision',coalesce(s.revision,1),
  'roleRevision',r.revision,'credentialRevision',coalesce(a.credential_revision,1),
  'challenge',CASE WHEN c.id IS NULL THEN NULL ELSE jsonb_build_object('id',c.id,'expiresAt',c.expires_at,
    'consumed',c.state='consumed','status',CASE
      WHEN c.expires_at<=stamp THEN 'EXPIRED'
      WHEN c.generation IS DISTINCT FROM gen OR c.boot_id IS DISTINCT FROM boot OR c.role_revision<>r.revision
        OR c.credential_revision<>coalesce(a.credential_revision,1) OR c.settings_revision<>coalesce(s.revision,1) THEN 'STALE'
      WHEN c.state<>'active' THEN upper(c.state)
      ELSE 'ACTIVE' END,
    'remainingMs',greatest(0,floor(extract(epoch FROM (c.expires_at-stamp))*1000)::bigint)) END) ORDER BY u.id),'[]'::jsonb)
 INTO result FROM governance.role_grants r JOIN identity.users u ON u.id=r.owner_id
 LEFT JOIN identity.login_names ln ON ln.owner_id=u.id LEFT JOIN governance.account_security a ON a.owner_id=u.id
 LEFT JOIN governance.admin_login_settings s ON s.owner_id=u.id
 LEFT JOIN LATERAL (SELECT * FROM governance.admin_login_challenges x WHERE x.owner_id=u.id ORDER BY x.issued_sequence DESC LIMIT 1)c ON true WHERE r.active;
 RETURN jsonb_build_object('generation',gen,'bootId',boot,'enforced',(SELECT enforced FROM governance.admin_login_policy WHERE singleton),'now',stamp,'admins',result);
END $$;

CREATE FUNCTION governance.admin_login_issue(actor uuid,cid uuid,digest_value text,gen uuid,boot uuid,expected_settings bigint,expected_role bigint,expected_credential bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE s governance.admin_login_settings;r governance.role_grants;c governance.admin_login_challenges;current_code governance.admin_login_challenges;credential bigint;stamp timestamptz;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 IF gen IS NULL OR boot IS NULL OR cid IS NULL OR digest_value IS NULL OR digest_value !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'ADMIN_INPUT_INVALID';END IF;
 SELECT * INTO r FROM governance.role_grants WHERE owner_id=actor FOR SHARE;
 IF NOT FOUND OR NOT r.active THEN RAISE EXCEPTION 'ADMIN_NOT_FOUND';END IF;
 INSERT INTO governance.account_security(owner_id) VALUES(actor) ON CONFLICT DO NOTHING;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor FOR SHARE;
 INSERT INTO governance.admin_login_settings(owner_id) VALUES(actor) ON CONFLICT DO NOTHING;
 SELECT * INTO s FROM governance.admin_login_settings WHERE owner_id=actor FOR UPDATE;
 IF s.revision<>expected_settings OR r.revision<>expected_role OR credential<>expected_credential THEN RAISE EXCEPTION 'ADMIN_VERSION_CONFLICT';END IF;
 SELECT * INTO c FROM governance.admin_login_challenges WHERE id=cid FOR UPDATE;
 IF FOUND THEN
  IF c.owner_id<>actor OR c.digest<>digest_value OR c.generation<>gen OR c.boot_id<>boot OR c.settings_revision<>s.revision
     OR c.role_revision<>r.revision OR c.credential_revision<>credential THEN RAISE EXCEPTION 'ADMIN_IDEMPOTENCY_CONFLICT';END IF;
 ELSE
  stamp:=clock_timestamp();
  SELECT * INTO current_code FROM governance.admin_login_challenges WHERE owner_id=actor ORDER BY issued_sequence DESC LIMIT 1 FOR UPDATE;
  IF FOUND AND current_code.state IN('reserved','locked') AND current_code.expires_at>stamp
    AND current_code.generation=gen AND current_code.boot_id=boot AND current_code.settings_revision=s.revision
    AND current_code.role_revision=r.revision AND current_code.credential_revision=credential THEN RAISE EXCEPTION 'ADMIN_CHALLENGE_BUSY';END IF;
  UPDATE governance.admin_login_challenges SET state='superseded' WHERE owner_id=actor AND state IN('active','reserved');
  INSERT INTO governance.admin_login_challenges(id,owner_id,digest,generation,boot_id,settings_revision,role_revision,credential_revision,interval_seconds,issued_at,expires_at,state)
   VALUES(cid,actor,digest_value,gen,boot,s.revision,r.revision,credential,s.interval_seconds,stamp,stamp+make_interval(secs=>s.interval_seconds),'active') RETURNING * INTO c;
 END IF;
 stamp:=clock_timestamp();
 RETURN jsonb_build_object('challengeId',c.id,'ownerId',actor,'expiresAt',c.expires_at,'remainingMs',greatest(0,floor(extract(epoch FROM(c.expires_at-stamp))*1000)::bigint),
  'intervalSeconds',s.interval_seconds,'settingsRevision',s.revision,'available',c.state='active' AND c.expires_at>stamp,'generation',gen,'bootId',boot);
END $$;

CREATE FUNCTION governance.admin_login_settings_set(actor uuid,seconds integer,expected bigint,op uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE s governance.admin_login_settings;prior governance.admin_login_operations;payload jsonb;answer jsonb;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 IF seconds NOT BETWEEN 15 AND 300 OR expected IS NULL OR op IS NULL THEN RAISE EXCEPTION 'ADMIN_INPUT_INVALID';END IF;
 payload:=jsonb_build_object('ownerId',actor,'intervalSeconds',seconds,'expectedSettingsRevision',expected);
 SELECT * INTO prior FROM governance.admin_login_operations WHERE id=op;
 IF FOUND THEN IF prior.kind<>'settings' OR prior.payload<>payload THEN RAISE EXCEPTION 'ADMIN_IDEMPOTENCY_CONFLICT';END IF;RETURN prior.receipt;END IF;
 IF NOT EXISTS(SELECT 1 FROM governance.role_grants WHERE owner_id=actor AND active) THEN RAISE EXCEPTION 'ADMIN_NOT_FOUND';END IF;
 INSERT INTO governance.admin_login_settings(owner_id) VALUES(actor) ON CONFLICT DO NOTHING;
 SELECT * INTO s FROM governance.admin_login_settings WHERE owner_id=actor FOR UPDATE;
 IF s.revision<>expected THEN RAISE EXCEPTION 'ADMIN_VERSION_CONFLICT';END IF;
 IF s.revision>=9007199254740991 THEN RAISE EXCEPTION 'ADMIN_REVISION_EXHAUSTED';END IF;
 UPDATE governance.admin_login_settings SET interval_seconds=seconds,revision=revision+1 WHERE owner_id=actor RETURNING * INTO s;
 UPDATE governance.admin_login_challenges SET state='superseded' WHERE owner_id=actor AND state IN('active','reserved');
 answer:=jsonb_build_object('intervalSeconds',s.interval_seconds,'settingsRevision',s.revision);
 INSERT INTO governance.admin_login_operations VALUES(op,'settings',actor,payload,answer);
 INSERT INTO governance.audit(actor_id,subject_id,action,outcome,reason) VALUES(NULL,actor,'ADMIN_CODE_SETTINGS','ALLOW','INTERVAL_UPDATED');
 RETURN answer;
END $$;

CREATE FUNCTION governance.admin_login_activate(gen uuid,op uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE prior governance.admin_login_operations;payload jsonb;answer jsonb:='{"enforced":true}'::jsonb;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 IF gen IS NULL OR op IS NULL THEN RAISE EXCEPTION 'ADMIN_INPUT_INVALID';END IF;
 payload:=jsonb_build_object('generation',gen);
 SELECT * INTO prior FROM governance.admin_login_operations WHERE id=op;
 IF FOUND THEN IF prior.kind<>'activate' OR prior.payload<>payload THEN RAISE EXCEPTION 'ADMIN_IDEMPOTENCY_CONFLICT';END IF;RETURN prior.receipt;END IF;
 UPDATE governance.admin_login_policy SET enforced=true WHERE singleton AND NOT enforced;
 IF FOUND THEN
  UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE scope='platform-admin' AND revoked_at IS NULL;
  INSERT INTO governance.audit(actor_id,subject_id,action,outcome,reason) VALUES(NULL,NULL,'ADMIN_CODE_ACTIVATED','ALLOW','ENFORCEMENT_ENABLED');
 END IF;
 INSERT INTO governance.admin_login_operations VALUES(op,'activate',NULL,payload,answer);RETURN answer;
END $$;

-- Base sessions minted before enforcement or before a role grant have no current MFA proof.
CREATE OR REPLACE FUNCTION governance.check_control(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,required_scope text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;g governance.control_sessions;r governance.role_grants;credential bigint;proof bigint;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);IF code IS NOT NULL THEN RETURN code;END IF;
 SELECT * INTO g FROM governance.control_sessions WHERE token_hash=token AND owner_id=actor AND session_id=sid FOR SHARE;
 IF NOT FOUND OR g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp() OR g.generation<>gen OR g.session_revision<>session_rev OR g.scope<>required_scope THEN RETURN 'CONTROL_SESSION_REQUIRED';END IF;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor;
 IF g.credential_revision<>credential THEN RETURN 'CONTROL_SESSION_REQUIRED';END IF;
 IF required_scope='platform-admin' THEN
  SELECT * INTO r FROM governance.role_grants WHERE owner_id=actor FOR SHARE;
  IF NOT FOUND OR NOT r.active OR r.revision<>g.role_revision THEN RETURN 'PLATFORM_ADMIN_REQUIRED';END IF;
  SELECT admin_role_revision INTO proof FROM identity.sessions WHERE id=sid AND owner_id=actor;
  IF (SELECT enforced FROM governance.admin_login_policy WHERE singleton) AND proof IS DISTINCT FROM r.revision THEN RETURN 'ADMIN_LOGIN_REQUIRED';END IF;
 END IF;RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION governance.issue_control(actor uuid,sid uuid,session_rev bigint,gen uuid,verified_hash text,token text,requested_scope text,gid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;r governance.role_grants;credential bigint;expiry timestamptz;proof bigint;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'REAUTH',code);END IF;
 IF requested_scope NOT IN('account-security','platform-admin') THEN RETURN governance.denied(actor,sid,actor,'REAUTH','CONTROL_SCOPE_INVALID');END IF;
 IF verified_hash IS NULL OR NOT EXISTS(SELECT 1 FROM identity.users WHERE id=actor AND password_hash=verified_hash) THEN RETURN governance.denied(actor,sid,actor,'REAUTH','INVALID_CREDENTIALS');END IF;
 SELECT * INTO r FROM governance.role_grants WHERE owner_id=actor FOR SHARE;
 IF requested_scope='platform-admin' AND (r.owner_id IS NULL OR NOT r.active) THEN RETURN governance.denied(actor,sid,actor,'REAUTH','PLATFORM_ADMIN_REQUIRED');END IF;
 IF requested_scope='platform-admin' AND (SELECT enforced FROM governance.admin_login_policy WHERE singleton) THEN
  SELECT admin_role_revision INTO proof FROM identity.sessions WHERE id=sid AND owner_id=actor;
  IF proof IS DISTINCT FROM r.revision THEN RETURN governance.denied(actor,sid,actor,'REAUTH','ADMIN_LOGIN_REQUIRED');END IF;
 END IF;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor;
 UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE owner_id=actor AND session_id=sid AND scope=requested_scope AND revoked_at IS NULL;
 expiry:=clock_timestamp()+interval '10 minutes';
 INSERT INTO governance.control_sessions VALUES(gid,actor,sid,token,requested_scope,session_rev,credential,coalesce(r.revision,0),gen,expiry,NULL);
 INSERT INTO governance.audit(actor_id,subject_id,session_id,action,outcome,reason) VALUES(actor,actor,sid,'REAUTH','ALLOW',requested_scope);
 RETURN jsonb_build_object('scope',requested_scope,'expiresAt',expiry);
END $$;

REVOKE ALL ON FUNCTION governance.confirm_login_lock(),governance.confirm_login(uuid,text,uuid,uuid,uuid,uuid,text,boolean),
 governance.finish_admin_login(uuid,text,uuid,uuid,uuid,bigint,bigint,boolean,boolean),governance.admin_login_status(uuid,uuid),
 governance.admin_login_issue(uuid,uuid,text,uuid,uuid,bigint,bigint,bigint),governance.admin_login_settings_set(uuid,integer,bigint,uuid),governance.admin_login_activate(uuid,uuid),
 governance.admin_login_post_failure(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION governance.confirm_login_lock(),governance.confirm_login(uuid,text,uuid,uuid,uuid,uuid,text,boolean),
 governance.finish_admin_login(uuid,text,uuid,uuid,uuid,bigint,bigint,boolean,boolean),governance.admin_login_status(uuid,uuid),
 governance.admin_login_issue(uuid,uuid,text,uuid,uuid,bigint,bigint,bigint),governance.admin_login_settings_set(uuid,integer,bigint,uuid),governance.admin_login_activate(uuid,uuid),
 governance.admin_login_post_failure(uuid,uuid,text,text) TO cpa_identity;
