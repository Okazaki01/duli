-- R3: ordinary task execution cannot flatten a revocable input into a normal artifact.
-- Preserve direct, explicit user downloads. A future trusted TASK_INPUT broker is separate.
CREATE OR REPLACE FUNCTION hub.sched_asset_stamp(aid text,vid text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,hub AS $$
 SELECT v.sha256||':'||a.revision||':'||COALESCE((SELECT max(id) FROM hub.audit WHERE asset_id=a.id AND action IN('trash','restore','grant_changed')),0)
 FROM hub.assets a JOIN hub.versions v ON v.asset_id=a.id
 WHERE a.id::text=aid AND v.id::text=vid AND a.deleted_at IS NULL AND a.revision=v.seq AND v.state='ACTIVE'
 AND NOT hub.protected_version_restricted(v.id)
 AND (a.owner_id::text=current_setting('duli.scheduler_scope',true) OR (a.space='public' AND a.rights='public-distribution'))
$$;
