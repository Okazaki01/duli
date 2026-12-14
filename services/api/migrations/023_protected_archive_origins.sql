-- The authority that created a delivery must also prove its local commit.
-- An approver on a second device cannot become that authority.
CREATE TABLE hub.protected_archive_origins (
  id uuid PRIMARY KEY REFERENCES hub.protected_deliveries(id),
  local_authority uuid NOT NULL,
  device_id uuid NOT NULL REFERENCES hub.protected_devices(id),
  key_digest text NOT NULL CHECK(key_digest ~ '^[a-f0-9]{64}$')
);
GRANT SELECT, INSERT ON hub.protected_archive_origins TO cpa_protected;
