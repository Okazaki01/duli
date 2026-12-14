CREATE INDEX notes_owner_created_page ON learning.notes(owner_id,created_at DESC,id DESC) WHERE deleted_at IS NULL;
