CREATE SCHEMA governance;
REVOKE ALL ON SCHEMA governance FROM PUBLIC;
GRANT USAGE ON SCHEMA governance TO cpa_identity;

CREATE TABLE governance.account_security (
 owner_id uuid PRIMARY KEY REFERENCES identity.users(id),
 credential_revision bigint NOT NULL DEFAULT 1 CHECK(credential_revision BETWEEN 1 AND 9007199254740991)
);
INSERT INTO governance.account_security(owner_id) SELECT id FROM identity.users;
ALTER TABLE identity.sessions ADD COLUMN credential_revision bigint NOT NULL DEFAULT 1;
CREATE TABLE governance.settings (singleton boolean PRIMARY KEY CHECK(singleton),initialized boolean NOT NULL);
INSERT INTO governance.settings VALUES(true,false);
CREATE TABLE governance.role_grants (
 owner_id uuid PRIMARY KEY REFERENCES identity.users(id),active boolean NOT NULL,
 revision bigint NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE governance.control_sessions (
 id uuid PRIMARY KEY,owner_id uuid NOT NULL REFERENCES identity.users(id),session_id uuid NOT NULL REFERENCES identity.sessions(id),
 token_hash text NOT NULL UNIQUE CHECK(token_hash ~ '^[a-f0-9]{64}$'),scope text NOT NULL CHECK(scope IN('account-security','platform-admin')),
 session_revision bigint NOT NULL,credential_revision bigint NOT NULL,role_revision bigint NOT NULL,
 generation uuid NOT NULL,expires_at timestamptz NOT NULL,revoked_at timestamptz
);
CREATE INDEX control_session_owner ON governance.control_sessions(owner_id,session_id,expires_at);
CREATE TABLE governance.operations (
 actor_id uuid NOT NULL REFERENCES identity.users(id),operation_id uuid NOT NULL,request_hash text NOT NULL,
 receipt jsonb NOT NULL,PRIMARY KEY(actor_id,operation_id)
);
CREATE TABLE governance.audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,actor_id uuid,subject_id uuid,session_id uuid,
 action text NOT NULL,outcome text NOT NULL CHECK(outcome IN('ALLOW','DENY')),reason text NOT NULL,
 operation_id uuid,request_hash text,at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX governance_audit_actor ON governance.audit(actor_id,id DESC);
CREATE INDEX governance_audit_subject ON governance.audit(subject_id,id DESC);
CREATE UNIQUE INDEX governance_operator_operation ON governance.audit(operation_id) WHERE actor_id IS NULL AND operation_id IS NOT NULL;
-- Runtime roles receive function capabilities only. There are no direct table or sequence grants.
REVOKE ALL ON ALL TABLES IN SCHEMA governance FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA governance FROM PUBLIC,cpa_identity,cpa_app,cpa_worker,cpa_scheduler;

CREATE FUNCTION governance.denied(actor uuid,sid uuid,subject uuid,action text,code text,op uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
BEGIN
 INSERT INTO governance.audit(actor_id,subject_id,session_id,action,outcome,reason,operation_id) VALUES(actor,subject,sid,action,'DENY',code,op);
 RETURN jsonb_build_object('status','REJECTED','code',code);
END $$;

CREATE FUNCTION governance.check_actor(actor uuid,sid uuid,session_rev bigint,gen uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE s identity.sessions; credential bigint;
BEGIN
 -- Existing learning transactions and session revocation take this same first lock.
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 IF gen IS NULL THEN RETURN 'GOVERNANCE_GENERATION_REQUIRED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM identity.users WHERE id=actor) THEN RETURN 'SESSION_EXPIRED'; END IF;
 INSERT INTO governance.account_security(owner_id) VALUES(actor) ON CONFLICT DO NOTHING;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor FOR SHARE;
 SELECT * INTO s FROM identity.sessions WHERE id=sid AND owner_id=actor FOR SHARE;
 IF NOT FOUND OR s.revoked_at IS NOT NULL OR s.expires_at<=clock_timestamp() OR s.permission_revision<>session_rev
    OR s.sync_generation IS DISTINCT FROM gen OR s.credential_revision<>credential THEN RETURN 'SESSION_EXPIRED'; END IF;
 RETURN NULL;
END $$;

CREATE FUNCTION governance.check_control(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,required_scope text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;g governance.control_sessions;r governance.role_grants;credential bigint;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);IF code IS NOT NULL THEN RETURN code;END IF;
 SELECT * INTO g FROM governance.control_sessions WHERE token_hash=token AND owner_id=actor AND session_id=sid FOR SHARE;
 IF NOT FOUND OR g.revoked_at IS NOT NULL OR g.expires_at<=clock_timestamp() OR g.generation<>gen OR g.session_revision<>session_rev
    OR g.scope<>required_scope THEN RETURN 'CONTROL_SESSION_REQUIRED';END IF;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor;
 IF g.credential_revision<>credential THEN RETURN 'CONTROL_SESSION_REQUIRED';END IF;
 IF required_scope='platform-admin' THEN
  SELECT * INTO r FROM governance.role_grants WHERE owner_id=actor FOR SHARE;
  IF NOT FOUND OR NOT r.active OR r.revision<>g.role_revision THEN RETURN 'PLATFORM_ADMIN_REQUIRED';END IF;
 END IF;
 RETURN NULL;
END $$;

CREATE FUNCTION governance.confirm_login(actor uuid,verified_hash text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE credential bigint;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 PERFORM 1 FROM identity.users WHERE id=actor AND password_hash=verified_hash FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'LOGIN_CREDENTIAL_CHANGED'; END IF;
 INSERT INTO governance.account_security(owner_id) VALUES(actor) ON CONFLICT DO NOTHING;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor FOR SHARE;
 RETURN credential;
END $$;

CREATE FUNCTION governance.security_state(actor uuid,sid uuid,session_rev bigint,gen uuid,token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;r governance.role_grants;g governance.control_sessions;credential bigint;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'SECURITY_READ',code);END IF;
 SELECT * INTO r FROM governance.role_grants WHERE owner_id=actor;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor;
 SELECT * INTO g FROM governance.control_sessions WHERE token_hash=token AND owner_id=actor AND session_id=sid;
 IF FOUND AND governance.check_control(actor,sid,session_rev,gen,token,g.scope) IS NOT NULL THEN g:=NULL;END IF;
 RETURN jsonb_build_object('accountId',actor,'credentialRevision',credential,'initialized',(SELECT initialized FROM governance.settings),
  'role',jsonb_build_object('name','platform_admin','active',coalesce(r.active,false),'revision',coalesce(r.revision,0)),
  'controlSession',CASE WHEN g.id IS NULL THEN NULL ELSE jsonb_build_object('scope',g.scope,'expiresAt',g.expires_at) END);
END $$;

CREATE FUNCTION governance.issue_control(actor uuid,sid uuid,session_rev bigint,gen uuid,verified_hash text,token text,requested_scope text,gid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;r governance.role_grants;credential bigint;expiry timestamptz;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'REAUTH',code);END IF;
 IF requested_scope NOT IN('account-security','platform-admin') THEN RETURN governance.denied(actor,sid,actor,'REAUTH','CONTROL_SCOPE_INVALID');END IF;
 IF verified_hash IS NULL OR NOT EXISTS(SELECT 1 FROM identity.users WHERE id=actor AND password_hash=verified_hash) THEN
  RETURN governance.denied(actor,sid,actor,'REAUTH','INVALID_CREDENTIALS');END IF;
 SELECT * INTO r FROM governance.role_grants WHERE owner_id=actor FOR SHARE;
 IF requested_scope='platform-admin' AND (r.owner_id IS NULL OR NOT r.active) THEN RETURN governance.denied(actor,sid,actor,'REAUTH','PLATFORM_ADMIN_REQUIRED');END IF;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor;
 UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE owner_id=actor AND session_id=sid AND scope=requested_scope AND revoked_at IS NULL;
 expiry:=clock_timestamp()+interval '10 minutes';
 INSERT INTO governance.control_sessions VALUES(gid,actor,sid,token,requested_scope,session_rev,credential,coalesce(r.revision,0),gen,expiry,NULL);
 INSERT INTO governance.audit(actor_id,subject_id,session_id,action,outcome,reason) VALUES(actor,actor,sid,'REAUTH','ALLOW',requested_scope);
 RETURN jsonb_build_object('scope',requested_scope,'expiresAt',expiry);
END $$;

CREATE FUNCTION governance.close_control(actor uuid,sid uuid,session_rev bigint,gen uuid,token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'CONTROL_CLOSE',code);END IF;
 UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE token_hash=token AND owner_id=actor AND session_id=sid AND revoked_at IS NULL;
 IF FOUND THEN INSERT INTO governance.audit(actor_id,subject_id,session_id,action,outcome,reason) VALUES(actor,actor,sid,'CONTROL_CLOSE','ALLOW','USER_CLOSED');END IF;
 RETURN jsonb_build_object('closed',true);
END $$;

CREATE FUNCTION governance.account_view(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;answer jsonb;
BEGIN
 code:=governance.check_control(actor,sid,session_rev,gen,token,'platform-admin');
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,target,'ACCOUNT_LOOKUP',code);END IF;
 SELECT jsonb_build_object('id',u.id,'email',u.email,'displayName',u.display_name,'active',coalesce(r.active,false),'revision',coalesce(r.revision,0)) INTO answer
 FROM identity.users u LEFT JOIN governance.role_grants r ON r.owner_id=u.id WHERE u.id=target;
 IF answer IS NULL THEN RETURN governance.denied(actor,sid,target,'ACCOUNT_LOOKUP','NOT_FOUND');END IF;
 INSERT INTO governance.audit(actor_id,subject_id,session_id,action,outcome,reason) VALUES(actor,target,sid,'ACCOUNT_LOOKUP','ALLOW','MINIMAL_ACCOUNT_METADATA');
 RETURN answer;
END $$;

CREATE FUNCTION governance.role_command(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,target uuid,enabled boolean,expected_rev bigint,why text,op uuid,digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;r governance.role_grants;previous governance.operations;receipt jsonb;next_rev bigint;
BEGIN
 code:=governance.check_control(actor,sid,session_rev,gen,token,'platform-admin');
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,target,'ROLE_COMMAND',code,op);END IF;
 SELECT * INTO previous FROM governance.operations WHERE actor_id=actor AND operation_id=op;
 IF FOUND THEN
  IF previous.request_hash<>digest THEN RETURN governance.denied(actor,sid,target,'ROLE_COMMAND','IDEMPOTENCY_CONFLICT',op);END IF;
  RETURN previous.receipt;
 END IF;
 IF why IS NULL OR length(why) NOT BETWEEN 1 AND 200 THEN code:='INVALID_INPUT';
 ELSIF NOT EXISTS(SELECT 1 FROM identity.users WHERE id=target) THEN code:='NOT_FOUND';
 ELSE
  SELECT * INTO r FROM governance.role_grants WHERE owner_id=target FOR UPDATE;
  IF coalesce(r.revision,0)<>expected_rev THEN code:='VERSION_CONFLICT';
  ELSIF NOT enabled AND coalesce(r.active,false) AND (SELECT count(*) FROM governance.role_grants WHERE active)<=1 THEN code:='LAST_ADMIN_REQUIRED';
  ELSIF coalesce(r.revision,0)>=9007199254740991 THEN code:='REVISION_EXHAUSTED';END IF;
 END IF;
 IF code IS NULL THEN
  next_rev:=CASE WHEN r.owner_id IS NOT NULL AND r.active=enabled THEN r.revision ELSE coalesce(r.revision,0)+1 END;
  INSERT INTO governance.role_grants(owner_id,active,revision) VALUES(target,enabled,next_rev)
  ON CONFLICT(owner_id) DO UPDATE SET active=excluded.active,revision=excluded.revision,updated_at=clock_timestamp();
  IF r.revision IS DISTINCT FROM next_rev THEN UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE owner_id=target AND scope='platform-admin' AND revoked_at IS NULL;END IF;
  receipt:=jsonb_build_object('operationId',op,'requestHash',digest,'status','APPLIED','targetId',target,'active',enabled,'revision',next_rev,'kind','role');
  INSERT INTO governance.audit(actor_id,subject_id,session_id,action,outcome,reason,operation_id) VALUES(actor,target,sid,CASE WHEN enabled THEN 'ROLE_GRANTED' ELSE 'ROLE_REVOKED' END,'ALLOW',why,op);
 ELSE
  PERFORM governance.denied(actor,sid,target,'ROLE_COMMAND',code,op);
  receipt:=jsonb_build_object('operationId',op,'requestHash',digest,'status','REJECTED','targetId',target,'code',code,'kind','role');
 END IF;
 INSERT INTO governance.operations VALUES(actor,op,digest,receipt);RETURN receipt;
END $$;

CREATE FUNCTION governance.operation_receipt(actor uuid,sid uuid,session_rev bigint,gen uuid,op uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;receipt jsonb;
BEGIN
 code:=governance.check_actor(actor,sid,session_rev,gen);
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'RECEIPT_READ',code,op);END IF;
 -- A former administrator can read only their own historical receipt, never current target information.
 SELECT o.receipt INTO receipt FROM governance.operations o WHERE actor_id=actor AND operation_id=op;
 IF receipt IS NULL THEN RETURN jsonb_build_object('status','REJECTED','code','OPERATION_NOT_FOUND');END IF;
 RETURN receipt;
END $$;

CREATE FUNCTION governance.change_password(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,new_hash text,op uuid,digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;session_record record;credential bigint;receipt jsonb;
BEGIN
 code:=governance.check_control(actor,sid,session_rev,gen,token,'account-security');
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'PASSWORD_CHANGE',code,op);END IF;
 IF new_hash IS NULL OR new_hash !~ '^[a-f0-9]{32}:[a-f0-9]{128}$' THEN RETURN governance.denied(actor,sid,actor,'PASSWORD_CHANGE','INVALID_INPUT',op);END IF;
 SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=actor FOR UPDATE;
 IF credential>=9007199254740991 THEN RETURN governance.denied(actor,sid,actor,'PASSWORD_CHANGE','REVISION_EXHAUSTED',op);END IF;
 UPDATE identity.users SET password_hash=new_hash WHERE id=actor;
 UPDATE governance.account_security SET credential_revision=credential+1 WHERE owner_id=actor;
 FOR session_record IN SELECT id FROM identity.sessions WHERE owner_id=actor AND revoked_at IS NULL ORDER BY id LOOP
  PERFORM hub.security_revoke_session(actor::text,session_record.id::text);
 END LOOP;
 UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE owner_id=actor AND revoked_at IS NULL;
 receipt:=jsonb_build_object('operationId',op,'requestHash',digest,'status','APPLIED','targetId',actor,'revision',credential+1,'kind','password');
 INSERT INTO governance.operations VALUES(actor,op,digest,receipt);
 INSERT INTO governance.audit(actor_id,subject_id,session_id,action,outcome,reason,operation_id) VALUES(actor,actor,sid,'PASSWORD_CHANGED','ALLOW','USER_PASSWORD_CHANGE',op);
 RETURN receipt;
END $$;

CREATE FUNCTION governance.audit_page(actor uuid,sid uuid,session_rev bigint,gen uuid,token text,all_accounts boolean,before_id bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE code text;answer jsonb;
BEGIN
 IF all_accounts THEN code:=governance.check_control(actor,sid,session_rev,gen,token,'platform-admin');
 ELSE code:=governance.check_actor(actor,sid,session_rev,gen);END IF;
 IF code IS NOT NULL THEN RETURN governance.denied(actor,sid,actor,'AUDIT_READ',code);END IF;
 WITH page AS (SELECT id,actor_id AS "actorId",subject_id AS "subjectId",action,outcome,reason,operation_id AS "operationId",at
 FROM governance.audit WHERE (all_accounts OR actor_id=actor OR subject_id=actor) AND (before_id IS NULL OR id<before_id) ORDER BY id DESC LIMIT 51),
 visible AS (SELECT * FROM page ORDER BY id DESC LIMIT 50)
 SELECT jsonb_build_object('items',coalesce((SELECT jsonb_agg(to_jsonb(v)||jsonb_build_object('id',v.id::text) ORDER BY v.id DESC) FROM visible v),'[]'::jsonb),
 'nextCursor',CASE WHEN (SELECT count(*) FROM page)>50 THEN (SELECT min(id)::text FROM visible) ELSE NULL END) INTO answer;
 RETURN answer;
END $$;

CREATE FUNCTION governance.operator_command(target uuid,command text,new_hash text,why text,op uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,governance AS $$
DECLARE r governance.role_grants;credential bigint;session_record record;next_rev bigint;receipt jsonb;previous governance.audit;digest text;
BEGIN
 PERFORM 1 FROM hub.sched_head WHERE singleton=1 FOR UPDATE;
 digest:=encode(sha256(convert_to(jsonb_build_object('target',target,'command',command,'hash',new_hash,'reason',why)::text,'UTF8')),'hex');
 SELECT * INTO previous FROM governance.audit WHERE actor_id IS NULL AND operation_id=op;
 IF FOUND THEN
  IF previous.request_hash IS DISTINCT FROM digest THEN RAISE EXCEPTION 'OPERATOR_IDEMPOTENCY_CONFLICT';END IF;
  RETURN jsonb_build_object('status','APPLIED','operationId',op,'targetId',target,'command',command,'reused',true);
 END IF;
 IF NOT EXISTS(SELECT 1 FROM identity.users WHERE id=target) THEN RAISE EXCEPTION 'OPERATOR_TARGET_NOT_FOUND';END IF;
 IF why IS NULL OR length(why) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'OPERATOR_REASON_REQUIRED';END IF;
 INSERT INTO governance.account_security(owner_id) VALUES(target) ON CONFLICT DO NOTHING;
 IF command IN('bootstrap-admin','recover-admin') THEN
  IF command='bootstrap-admin' THEN
   IF (SELECT initialized FROM governance.settings) OR EXISTS(SELECT 1 FROM governance.role_grants WHERE active) THEN RAISE EXCEPTION 'ADMIN_BOOTSTRAP_ALREADY_USED';END IF;
   UPDATE governance.settings SET initialized=true;
  ELSIF NOT (SELECT initialized FROM governance.settings) THEN RAISE EXCEPTION 'ADMIN_BOOTSTRAP_REQUIRED';END IF;
  SELECT * INTO r FROM governance.role_grants WHERE owner_id=target FOR UPDATE;
  next_rev:=coalesce(r.revision,0)+1;
  INSERT INTO governance.role_grants(owner_id,active,revision) VALUES(target,true,next_rev) ON CONFLICT(owner_id) DO UPDATE SET active=true,revision=excluded.revision,updated_at=clock_timestamp();
 ELSIF command='reset-password' THEN
  IF new_hash IS NULL OR new_hash !~ '^[a-f0-9]{32}:[a-f0-9]{128}$' THEN RAISE EXCEPTION 'OPERATOR_PASSWORD_HASH_INVALID';END IF;
  SELECT credential_revision INTO credential FROM governance.account_security WHERE owner_id=target FOR UPDATE;
  IF credential>=9007199254740991 THEN RAISE EXCEPTION 'CREDENTIAL_REVISION_EXHAUSTED';END IF;
  UPDATE identity.users SET password_hash=new_hash WHERE id=target;
  UPDATE governance.account_security SET credential_revision=credential+1 WHERE owner_id=target;
 ELSE RAISE EXCEPTION 'OPERATOR_COMMAND_INVALID';END IF;
 IF command<>'bootstrap-admin' THEN
  FOR session_record IN SELECT id FROM identity.sessions WHERE owner_id=target AND revoked_at IS NULL ORDER BY id LOOP
   PERFORM hub.security_revoke_session(target::text,session_record.id::text);
  END LOOP;
 END IF;
 UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE owner_id=target AND revoked_at IS NULL;
 INSERT INTO governance.audit(actor_id,subject_id,action,outcome,reason,operation_id,request_hash) VALUES(NULL,target,upper(replace(command,'-','_')),'ALLOW',why,op,digest);
 receipt:=jsonb_build_object('status','APPLIED','operationId',op,'targetId',target,'command',command);
 RETURN receipt;
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA governance FROM PUBLIC;
GRANT EXECUTE ON FUNCTION governance.confirm_login(uuid,text),
 governance.security_state(uuid,uuid,bigint,uuid,text),
 governance.issue_control(uuid,uuid,bigint,uuid,text,text,text,uuid),
 governance.close_control(uuid,uuid,bigint,uuid,text),
 governance.account_view(uuid,uuid,bigint,uuid,text,uuid),
 governance.role_command(uuid,uuid,bigint,uuid,text,uuid,boolean,bigint,text,uuid,text),
 governance.operation_receipt(uuid,uuid,bigint,uuid,uuid),
 governance.change_password(uuid,uuid,bigint,uuid,text,text,uuid,text),
 governance.audit_page(uuid,uuid,bigint,uuid,text,boolean,bigint)
 TO cpa_identity;
-- operator_command and internal authorization/audit helpers remain migration-owner only.
