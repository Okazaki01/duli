\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA IF NOT EXISTS website_feedback;
CREATE TABLE IF NOT EXISTS website_feedback.messages (
  id uuid PRIMARY KEY,
  category text NOT NULL CHECK(category IN ('usage','idea','subject')),
  content text NOT NULL CHECK(length(content) BETWEEN 1 AND 4000),
  contact text NOT NULL DEFAULT '' CHECK(length(contact)<=200),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION website_feedback.submit(p_id uuid,p_category text,p_content text,p_contact text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,website_feedback AS $$
BEGIN
  INSERT INTO messages(id,category,content,contact) VALUES(p_id,p_category,p_content,p_contact) ON CONFLICT DO NOTHING;
  IF FOUND THEN RETURN 201; END IF;
  IF EXISTS(SELECT 1 FROM messages WHERE id=p_id AND (category,content,contact)=(p_category,p_content,p_contact)) THEN RETURN 200; END IF;
  RETURN 409;
END $$;
REVOKE ALL ON FUNCTION website_feedback.submit(uuid,text,text,text) FROM PUBLIC;
CREATE OR REPLACE VIEW website_feedback.inbox AS
  SELECT id, 'website'::text AS origin, created_at, category, content AS description, contact,
         ''::text AS title,''::text AS steps,''::text AS expected,''::text AS actual
    FROM website_feedback.messages
  UNION ALL
  SELECT id,'software',created_at,'',content->>'description','',content->>'title',
         content->>'steps',content->>'expected',content->>'actual'
    FROM feedback.tickets WHERE content IS NOT NULL AND expires_at>now()
      AND status NOT IN ('withdrawn','expired');
GRANT USAGE ON SCHEMA website_feedback TO duli_site_submit,duli_site_reader;
GRANT EXECUTE ON FUNCTION website_feedback.submit(uuid,text,text,text) TO duli_site_submit;
GRANT SELECT ON website_feedback.inbox TO duli_site_reader;
COMMIT;
