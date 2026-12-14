-- Preserve 037's executed history. Guard JSON scalar deletion before PostgreSQL can fold an unused UNION arm.
CREATE OR REPLACE FUNCTION feedback.projection_version_rows(payload jsonb) RETURNS TABLE(kind text,id uuid,revision bigint,state_hash text,immutable_hash text)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT kind,(value->>'id')::uuid,(value->>'revision')::bigint,
 encode(sha256(convert_to((CASE WHEN jsonb_typeof(value)='object' THEN value-'evidenceStatus' ELSE '{}'::jsonb END)::text,'UTF8')),'hex'),
 encode(sha256(convert_to(immutable_value::text,'UTF8')),'hex')
 FROM (SELECT 'ticket' AS kind,payload->'localTicket' AS value,jsonb_build_object('id',payload->'localTicket'->'id') AS immutable_value
 UNION ALL SELECT 'proposal',payload->'approval',jsonb_build_object('id',payload->'approval'->'id','ticketRevision',payload->'approval'->'ticketRevision','contentHash',payload->'approval'->'contentHash')
 UNION ALL SELECT 'delivery',payload->'delivery',
 CASE WHEN jsonb_typeof(payload->'delivery')='object' THEN (payload->'delivery')-ARRAY['revision','status','adoption','evidenceStatus'] ELSE '{}'::jsonb END
 WHERE jsonb_typeof(payload->'delivery')='object') entries
$$;
REVOKE ALL ON FUNCTION feedback.projection_version_rows(jsonb) FROM PUBLIC;
