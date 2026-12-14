// Reviewed fixed SQL only. Regenerate explicitly after reviewing changes to these consumers.
export const metadataCatalogSources = {
  "packages/scheduler/src/engine.ts": "93bf02f17e408b170c600dc8245e523b06fff81e783c82d9c4a4cf8ae8c22af6",
  "packages/scheduler/src/event-bus.ts": "c80542a9ae385a6d59430a9b5644a908c72a9709de2598638a777aeabd608ab3",
  "packages/scheduler/src/consistency.ts": "7440a68ccc5cee03de88f1ec27443a012f5c13703ec15d0c9d0a12c531e670a7",
  "packages/scheduler/src/event-schema.ts": "ef241c0c8336906250155e2979ac5183f68eb2bf11f2417b11f002a2b7e626c0"
} as const;
export const metadataReadSql = new Set<string>([
  "SELECT * FROM sched_controls WHERE task_id=?",
  "SELECT * FROM sched_executions WHERE id=?",
  "SELECT * FROM sched_tasks WHERE id=? AND owner_id=?",
  "SELECT * FROM sched_tasks WHERE owner_id=? AND id=?",
  "SELECT * FROM sched_workers WHERE id=?",
  "SELECT id FROM sched_executions WHERE id=? AND epoch=? AND auth_rev=? AND grant_rev=?",
  "UPDATE sched_head SET last_ms=? WHERE singleton=1 AND last_ms<=? RETURNING singleton"
]);
export const metadataDerivedSql = new Set<string>([
  "INSERT INTO sched_bus_audit VALUES(?,?,?,?,?,@now)",
  "INSERT INTO sched_bus_consumer_heads VALUES(?,?,?,?,?) ON CONFLICT(consumer,owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=excluded.seq",
  "INSERT INTO sched_bus_dead VALUES(?,?,1,'CONSUMER_LEASE_EXPIRED',@now,@now,NULL) ON CONFLICT(event_id,consumer) DO UPDATE SET failures=sched_bus_dead.failures+1,error_code='CONSUMER_LEASE_EXPIRED',last_ms=excluded.last_ms,resolved_ms=NULL",
  "INSERT INTO sched_bus_dead VALUES(?,?,1,?,@now,@now,NULL) ON CONFLICT(event_id,consumer) DO UPDATE SET failures=sched_bus_dead.failures+1,error_code=excluded.error_code,last_ms=excluded.last_ms,resolved_ms=NULL",
  "INSERT INTO sched_bus_inbox VALUES(?,?,1,?,?,?,?,@now)",
  "INSERT INTO sched_feed VALUES(?,?,?,@now)",
  "INSERT INTO sched_feed_heads(owner_id,last_seq,floor_seq) VALUES(?,1,0) ON CONFLICT(owner_id) DO UPDATE SET last_seq=sched_feed_heads.last_seq+1 RETURNING last_seq",
  "INSERT INTO sched_inbox VALUES(?,?,?,?,@now)",
  "INSERT INTO sched_notifications VALUES(?,?,?,?,?,@now,NULL) ON CONFLICT(event_id) DO NOTHING",
  "INSERT INTO sched_projection VALUES(?,?,?,1) ON CONFLICT(consumer,task_id) DO UPDATE SET seq=excluded.seq,applied=sched_projection.applied+1",
  "SELECT * FROM sched_controls WHERE task_id=?",
  "SELECT * FROM sched_executions WHERE id=?",
  "SELECT * FROM sched_outbox WHERE event_id=? AND owner_id=?",
  "SELECT * FROM sched_tasks WHERE id=? AND owner_id=?",
  "SELECT * FROM sched_tasks WHERE owner_id=? AND id=?",
  "SELECT * FROM sched_workers WHERE id=?",
  "SELECT attempts FROM sched_bus_deliveries WHERE event_id=? AND consumer=? AND lease_token=? AND state='LEASED' AND lease_until>@now AND NOT EXISTS(SELECT 1 FROM sched_bus_inbox i WHERE i.event_id=sched_bus_deliveries.event_id AND i.consumer=sched_bus_deliveries.consumer)",
  "SELECT e.*,d.attempts FROM sched_bus_deliveries d JOIN sched_bus_events e ON e.event_id=d.event_id WHERE d.consumer=? AND d.state='PENDING' AND d.available_ms<=@now AND d.lease_until<=@now AND NOT EXISTS(SELECT 1 FROM sched_bus_events p JOIN sched_bus_deliveries pd ON pd.event_id=p.event_id AND pd.consumer=d.consumer WHERE coalesce(p.owner_id,'')=coalesce(e.owner_id,'') AND p.aggregate_type=e.aggregate_type AND p.aggregate_id=e.aggregate_id AND p.seq<e.seq AND pd.state<>'DELIVERED') ORDER BY e.created_ms,e.event_id LIMIT 1",
  "SELECT e.*,d.lease_token,d.lease_until,d.state FROM sched_bus_events e JOIN sched_bus_deliveries d ON d.event_id=e.event_id WHERE e.event_id=? AND d.consumer=?",
  "SELECT e.event_id FROM sched_bus_events e WHERE e.event_id=? AND (e.owner_id=(SELECT v FROM meta WHERE k='owner') AND (e.task_id IS NULL OR EXISTS(SELECT 1 FROM sched_tasks t LEFT JOIN sched_policies p ON p.task_id=t.id WHERE t.id=e.task_id AND t.owner_id=e.owner_id AND t.enabled=1 AND (p.asset_id IS NULL OR p.asset_stamp=(SELECT v.sha256||':'||a.revision||':'||coalesce((SELECT max(id) FROM audit WHERE asset_id=a.id AND action IN('trash','restore')),0) FROM versions v JOIN assets a ON a.id=v.asset_id WHERE a.id=p.asset_id AND v.id=p.version_id AND v.seq=a.revision AND a.deleted_at IS NULL AND v.state='ACTIVE')))) AND (e.asset_id IS NULL OR EXISTS(SELECT 1 FROM assets a WHERE a.id=e.asset_id)))",
  "SELECT event_id FROM sched_bus_deliveries WHERE event_id=? AND consumer=? AND lease_token=? AND lease_until>@now AND state='LEASED'",
  "SELECT event_id FROM sched_bus_inbox WHERE event_id=? AND consumer=?",
  "SELECT event_id FROM sched_inbox WHERE consumer=? AND event_id=?",
  "SELECT event_id,attempts FROM sched_bus_deliveries WHERE consumer=? AND state='LEASED' AND lease_until<=@now ORDER BY lease_until LIMIT 64",
  "SELECT id FROM sched_executions WHERE id=? AND epoch=? AND auth_rev=? AND grant_rev=?",
  "SELECT id FROM sched_tasks WHERE id=? AND owner_id=?",
  "SELECT seq FROM sched_bus_consumer_heads WHERE consumer=? AND owner_key=? AND aggregate_type=? AND aggregate_id=?",
  "SELECT seq FROM sched_projection WHERE consumer=? AND task_id=?",
  "UPDATE sched_bus_dead SET resolved_ms=@now WHERE event_id=? AND consumer=?",
  "UPDATE sched_bus_deliveries SET state='DELIVERED',delivered_ms=coalesce(delivered_ms,@now),last_code=NULL WHERE event_id=? AND consumer=? AND lease_token=? AND lease_until>@now AND state='LEASED' AND EXISTS(SELECT 1 FROM sched_bus_inbox i WHERE i.event_id=sched_bus_deliveries.event_id AND i.consumer=sched_bus_deliveries.consumer) RETURNING event_id",
  "UPDATE sched_bus_deliveries SET state='DELIVERED',delivered_ms=coalesce(delivered_ms,@now),lease_token=NULL,lease_until=0,last_code=NULL WHERE event_id=? AND consumer=?",
  "UPDATE sched_bus_deliveries SET state='LEASED',lease_token=?,lease_until=@now+?,attempts=attempts+1 WHERE event_id=? AND consumer=?",
  "UPDATE sched_bus_deliveries SET state=?,available_ms=@now+?,lease_until=0,lease_token=NULL,last_code=? WHERE event_id=? AND consumer=?",
  "UPDATE sched_bus_deliveries SET state=?,last_code=?,available_ms=@now+?,lease_until=0,lease_token=NULL WHERE event_id=? AND consumer=? AND lease_token=? AND lease_until>@now AND state='LEASED' AND NOT EXISTS(SELECT 1 FROM sched_bus_inbox i WHERE i.event_id=sched_bus_deliveries.event_id AND i.consumer=sched_bus_deliveries.consumer) RETURNING event_id",
  "UPDATE sched_head SET last_ms=? WHERE singleton=1 AND last_ms<=? RETURNING singleton",
  "UPDATE sched_outbox SET acked_ms=coalesce(acked_ms,@now) WHERE event_id=?"
]);
export const metadataMutationTables = new Set<string>(["sched_bus_audit","sched_bus_consumer_heads","sched_bus_dead","sched_bus_deliveries","sched_bus_inbox","sched_feed","sched_feed_heads","sched_head","sched_inbox","sched_notifications","sched_outbox","sched_projection"]);
export const metadataAllowedTriggers = [
  {
    "name": "sched_bus_task",
    "table": "sched_outbox",
    "sql": "CREATE TRIGGER sched_bus_task AFTER INSERT ON sched_outbox BEGIN\nINSERT INTO sched_bus_aggregates VALUES(coalesce(NEW.owner_id,''),'task',NEW.task_id,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1;\nINSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES('task:'||NEW.event_id,NEW.owner_id,'task',NEW.task_id,(SELECT seq FROM sched_bus_aggregates WHERE owner_key=coalesce(NEW.owner_id,'') AND aggregate_type='task' AND aggregate_id=NEW.task_id),CASE WHEN NEW.kind='ARTIFACT_APPROVED' THEN 'TASK_APPROVED' WHEN EXISTS(SELECT 1 FROM sched_bus_types WHERE kind=NEW.kind AND version=1) THEN NEW.kind ELSE 'INTERNAL_TASK' END,1,NEW.task_id,NULL,'task',NEW.event_id,json_object('code',NEW.kind),NEW.created_ms);\nEND"
  }
] as const;
