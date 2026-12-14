-- Parent delivery restrictions survive a change of format. Only the protected
-- authority can register edges, and only while preparing an encrypted delivery.
CREATE TABLE hub.protected_delivery_edges (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 delivery_id uuid NOT NULL REFERENCES hub.protected_deliveries(id),
 parent_id uuid NOT NULL REFERENCES hub.protected_deliveries(id),
 parent_version uuid NOT NULL,
 parent_revision bigint NOT NULL CHECK(parent_revision > 0),
 parent_policy uuid NOT NULL,
 CHECK(delivery_id <> parent_id),
 UNIQUE(delivery_id,parent_id)
);
GRANT SELECT, INSERT ON hub.protected_delivery_edges TO cpa_protected;
