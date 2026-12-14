ALTER TABLE hub.uploads ADD COLUMN redundant_version text;
CREATE INDEX hub_reuse_hash ON hub.versions(sha256,size_bytes);
