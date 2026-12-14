-- S4.4.1 internal preflight only. Does not enable formal asset routes.
CREATE FUNCTION hub.publication_password_check(actor uuid,sid uuid,session_rev bigint,gen uuid,token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
DECLARE code text;
BEGIN
 PERFORM set_config('lock_timeout','1500ms',true);
 code:=governance.check_control(actor,sid,session_rev,gen,token,'account-security');
 IF code IS NOT NULL THEN
  RETURN jsonb_build_object('status','REJECTED','code',code);
 END IF;
 RETURN jsonb_build_object('status','OBSERVED');
END $$;
REVOKE ALL ON FUNCTION hub.publication_password_check(uuid,uuid,bigint,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hub.publication_password_check(uuid,uuid,bigint,uuid,text) TO cpa_identity;
