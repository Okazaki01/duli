CREATE TABLE identity.client_access (
 singleton boolean PRIMARY KEY CHECK (singleton),
 maintenance boolean NOT NULL DEFAULT false
);
INSERT INTO identity.client_access(singleton) VALUES (true);
REVOKE ALL ON identity.client_access FROM PUBLIC;
GRANT SELECT, UPDATE (maintenance) ON identity.client_access TO cpa_identity;

CREATE FUNCTION governance.web_admin_subject(account uuid, verified_hash text)
RETURNS TABLE(role_revision bigint, credential_revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.revision, coalesce(s.credential_revision, 1)
 FROM governance.role_grants r
 JOIN identity.users u ON u.id=r.owner_id
 JOIN identity.login_names n ON n.owner_id=u.id
 LEFT JOIN governance.account_security s ON s.owner_id=u.id
 WHERE r.owner_id=account AND r.active AND (verified_hash IS NULL OR u.password_hash=verified_hash)
$$;

CREATE FUNCTION governance.web_admin_client_access(account uuid, role_version bigint, credential_version bigint,
                                                   operation text, enabled boolean)
RETURNS TABLE(maintenance boolean, disconnected integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE current_mode boolean; closed_count integer := 0;
BEGIN
 SELECT c.maintenance INTO current_mode FROM identity.client_access c WHERE c.singleton FOR UPDATE;
 PERFORM governance.confirm_login_lock();
 IF NOT EXISTS (
   SELECT 1 FROM governance.web_admin_subject(account, NULL) s
   WHERE s.role_revision=role_version AND s.credential_revision=credential_version
 ) THEN
   RAISE EXCEPTION 'WEB_ADMIN_REQUIRED' USING ERRCODE='42501';
 END IF;

 IF operation='maintenance' AND enabled IS NOT NULL THEN
   UPDATE identity.client_access SET maintenance=enabled WHERE singleton;
   current_mode:=enabled;
 ELSIF operation<>'disconnect' THEN
   RAISE EXCEPTION 'WEB_ADMIN_OPERATION_INVALID';
 END IF;

 IF operation='disconnect' OR current_mode THEN
   UPDATE identity.sessions SET revoked_at=clock_timestamp()
   WHERE revoked_at IS NULL AND expires_at>now();
   GET DIAGNOSTICS closed_count = ROW_COUNT;
 END IF;

 INSERT INTO governance.audit(actor_id,action,outcome,reason)
 VALUES (account, 'WEB_CLIENT_ACCESS', 'ALLOW',
         CASE WHEN operation='disconnect' THEN 'ALL_SESSIONS_REVOKED'
              WHEN current_mode THEN 'MAINTENANCE_ENABLED' ELSE 'MAINTENANCE_DISABLED' END);
 RETURN QUERY SELECT current_mode, closed_count;
END
$$;

REVOKE ALL ON FUNCTION governance.web_admin_subject(uuid,text),
 governance.web_admin_client_access(uuid,bigint,bigint,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION governance.web_admin_subject(uuid,text),
 governance.web_admin_client_access(uuid,bigint,bigint,text,boolean) TO cpa_identity;
