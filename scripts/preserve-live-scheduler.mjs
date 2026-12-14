import {protectedDigest,upgradeProtected} from "../packages/revocable/local-store.ts";
import {bundleDigest,upgradeBundle} from '../packages/revocable/bundle.ts';
import {decisionDigest,installDecisionGuards} from "../packages/scheduler/src/delivery-schema.ts";
import {
  eventSchemaV7,
  eventDigest,
  eventTriggersV7,
} from "../packages/scheduler/src/event-schema.ts";
import {
  securitySchemaV6,
  securityDigest,
} from "../packages/scheduler/src/security-schema.ts";
import {
  checkpointSchemaV5,
  checkpointDigest,
} from "../packages/scheduler/src/checkpoint-schema.ts";
import {
  consistencySchemaV4,
  consistencyDigest,
} from "../packages/scheduler/src/consistency-schema.ts";
import {
  controlSchemaV3,
  controlDigest,
} from "../packages/scheduler/src/control-schema.ts";
import { createHash } from "node:crypto";
import { schedulerSchemaV2 } from "../packages/scheduler/src/sqlite-schema.ts";
// Offline asset recovery only: never resume work or treat an archived task as the current authority.
export function preserveLiveScheduler(live, staged) {
  staged.exec("SAVEPOINT scheduler_recovery");
  try {
    copyLiveScheduler(live, staged);
    staged.exec("RELEASE scheduler_recovery");
  } catch (e) {
    staged.exec("ROLLBACK TO scheduler_recovery;RELEASE scheduler_recovery");
    throw e;
  }
}
function copyLiveScheduler(live, staged) {
  const tables = [
    "sched_head",
    "sched_workers",
    "sched_tasks",
    "sched_executions",
    "sched_events",
    "sched_registry_events",
  ];
  const has = (c) =>
    Boolean(
      c
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='sched_head'",
        )
        .get(),
    );
  const check = (c) => {
    const v = c.prepare("PRAGMA user_version").get().user_version;
    const digest = createHash("sha256").update(schedulerSchemaV2).digest("hex");
    if (
      ![2, 3, 4, 5, 6, 7, 8, 9,10].includes(Number(v)) ||
      (Number(v) >= 3 &&
        c.prepare("SELECT sha256 FROM schema_migrations WHERE version=3").get()
          ?.sha256 !== controlDigest) ||
      c.prepare("SELECT sha256 FROM schema_migrations WHERE version=2").get()
        ?.sha256 !== digest
    )
      throw Error("UNKNOWN_SCHEDULER_SCHEMA");
    if (
      Number(v) >= 4 &&
      c.prepare("SELECT sha256 FROM schema_migrations WHERE version=4").get()
        ?.sha256 !== consistencyDigest
    )
      throw Error("UNKNOWN_CONSISTENCY_SCHEMA");
    if (
      Number(v) >= 5 &&
      c.prepare("SELECT sha256 FROM schema_migrations WHERE version=5").get()
        ?.sha256 !== checkpointDigest
    )
      throw Error("UNKNOWN_CHECKPOINT_SCHEMA");
    if (
      Number(v) >= 6 &&
      c.prepare("SELECT sha256 FROM schema_migrations WHERE version=6").get()
        ?.sha256 !== securityDigest
    )
      throw Error("UNKNOWN_SECURITY_SCHEMA");
    if (
      Number(v) >= 7 &&
      c.prepare("SELECT sha256 FROM schema_migrations WHERE version=7").get()
        ?.sha256 !== eventDigest
    )
      throw Error("UNKNOWN_EVENT_SCHEMA");
    if(Number(v)>=8 && c.prepare("SELECT sha256 FROM schema_migrations WHERE version=8").get()?.sha256!==decisionDigest)
      throw Error("UNKNOWN_DELIVERY_SCHEMA");
    if(Number(v)>=9 && c.prepare("SELECT sha256 FROM schema_migrations WHERE version=9").get()?.sha256!==protectedDigest)throw Error("UNKNOWN_PROTECTED_SCHEMA");
    if(Number(v)>=10 && c.prepare("SELECT sha256 FROM schema_migrations WHERE version=10").get()?.sha256!==bundleDigest)throw Error('UNKNOWN_BUNDLE_SCHEMA');
    return digest;
  };
  if (!has(live)) {
    if (has(staged)) throw Error("SCHEDULER_HIGH_WATER_UNAVAILABLE");
    return;
  }
  const digest = check(live);
  if (
    live
      .prepare(
        "SELECT id FROM sched_tasks WHERE status NOT IN ('SUCCEEDED','EXPIRED','FAILED','CANCELLED') LIMIT 1",
      )
      .get()
  )
    throw Error("SCHEDULER_DRAIN_REQUIRED");
  if (has(staged)) {
    check(staged);
    for (const old of staged
      .prepare("SELECT id,revision,status,result_hash FROM sched_tasks")
      .iterate()) {
      const row = live
        .prepare(
          "SELECT revision,status,result_hash FROM sched_tasks WHERE id=?",
        )
        .get(old.id);
      if (
        !row ||
        row.revision < old.revision ||
        (row.revision === old.revision &&
          (row.status !== old.status || row.result_hash !== old.result_hash))
      )
        throw Error("SCHEDULER_HIGH_WATER_UNAVAILABLE");
    }
    for (const old of staged
      .prepare("SELECT id,auth_rev FROM sched_workers")
      .iterate()) {
      const row = live
        .prepare("SELECT auth_rev FROM sched_workers WHERE id=?")
        .get(old.id);
      if (!row || row.auth_rev < old.auth_rev)
        throw Error("SCHEDULER_HIGH_WATER_UNAVAILABLE");
    }
  } else {
    staged.exec(schedulerSchemaV2);
    staged
      .prepare("INSERT INTO schema_migrations(version,sha256) VALUES(2,?)")
      .run(digest);
    staged.exec("PRAGMA user_version=2");
  }
  const lv = Number(live.prepare("PRAGMA user_version").get().user_version),
    sv = Number(staged.prepare("PRAGMA user_version").get().user_version);
  if (sv > lv) throw Error("MISSING_CONTROL_AUTHORITY");
  if (lv >= 3) {
    if (sv >= 3) {
      for (const e of staged.prepare("SELECT * FROM sched_effects").iterate()) {
        const n = live
          .prepare("SELECT * FROM sched_effects WHERE effect_key=?")
          .get(e.effect_key);
        if (
          !n ||
          [
            "provider",
            "business_root",
            "owner_id",
            "task_id",
            "payload_hash",
            "witness_id",
          ].some((k) => e[k] !== n[k]) ||
          [
            "UNSENT",
            "DISPATCHING",
            "SENT",
            "UNKNOWN",
            "CONFIRMED_SUCCESS",
            "CONFIRMED_FAILURE",
          ].indexOf(n.state) <
            [
              "UNSENT",
              "DISPATCHING",
              "SENT",
              "UNKNOWN",
              "CONFIRMED_SUCCESS",
              "CONFIRMED_FAILURE",
            ].indexOf(e.state) ||
          (e.state.startsWith("CONFIRMED_") &&
            (n.state !== e.state || n.receipt !== e.receipt))
        )
          throw Error("MISSING_EFFECT_HIGH_WATER");
      }
    } else {
      for (const t of [...tables].reverse()) staged.exec("DELETE FROM " + t);
      staged.exec(controlSchemaV3);
      staged
        .prepare("INSERT INTO schema_migrations VALUES(3,?)")
        .run(controlDigest);
      staged.exec("PRAGMA user_version=3");
    }
    tables.push(
      "sched_controls",
      "sched_effects",
      "sched_policies",
      "sched_runtime",
    );
  }

  if (lv >= 4) {
    if (
      lv === 5 &&
      live
        .prepare(
          "SELECT a.id FROM sched_artifacts a LEFT JOIN sched_archives r ON r.artifact_id=a.id WHERE r.artifact_id IS NULL LIMIT 1",
        )
        .get()
    )
      throw Error("CANDIDATE_DECISION_REQUIRED_BEFORE_RESTORE");
    if (sv >= 4) {
      for (const row of staged
        .prepare(
          "SELECT event_id,acked_ms FROM sched_outbox WHERE acked_ms IS NOT NULL",
        )
        .iterate()) {
        const n = live
          .prepare("SELECT acked_ms FROM sched_outbox WHERE event_id=?")
          .get(row.event_id);
        if (!n || n.acked_ms === null)
          throw Error("OUTBOX_HIGH_WATER_UNAVAILABLE");
      }
      for (const row of staged
        .prepare("SELECT * FROM sched_projection")
        .iterate()) {
        const n = live
          .prepare(
            "SELECT * FROM sched_projection WHERE consumer=? AND task_id=?",
          )
          .get(row.consumer, row.task_id);
        if (!n || n.seq < row.seq || n.applied < row.applied)
          throw Error("PROJECTION_HIGH_WATER_UNAVAILABLE");
      }
      for (const table of [
        "sched_commands",
        "sched_claims",
        "sched_inbox",
        "sched_archives",
      ]) {
        const columns = staged
          .prepare("PRAGMA table_info(" + table + ")")
          .all()
          .map((c) => c.name);
        const keys = staged
          .prepare("PRAGMA table_info(" + table + ")")
          .all()
          .filter((c) => c.pk)
          .map((c) => c.name);
        for (const row of staged.prepare("SELECT * FROM " + table).iterate()) {
          const liveRow = live
            .prepare(
              "SELECT * FROM " +
                table +
                " WHERE " +
                keys.map((c) => c + " IS ?").join(" AND "),
            )
            .get(...keys.map((c) => row[c]));
          if (!liveRow || columns.some((c) => row[c] !== liveRow[c]))
            throw Error("CONSISTENCY_HIGH_WATER_UNAVAILABLE");
        }
      }
    } else {
      staged.exec(consistencySchemaV4);
      staged
        .prepare("INSERT INTO schema_migrations VALUES(4,?)")
        .run(consistencyDigest);
      staged.exec("PRAGMA user_version=4");
    }
    // Asset-only snapshots may not erase versions protected by durable archive receipts.
    for (const r of live.prepare("SELECT * FROM sched_archives").iterate()) {
      const v = staged
        .prepare("SELECT id FROM versions WHERE id=? AND asset_id=?")
        .get(r.version_id, r.asset_id);
      if (!v) throw Error("ARCHIVED_VERSION_MISSING_FROM_BACKUP");
    }
    tables.push(
      "sched_commands",
      "sched_claims",
      "sched_outbox",
      "sched_inbox",
      "sched_projection",
      "sched_artifacts",
      "sched_archives",
    );
  }

  if (lv >= 5) {
    if (sv >= 5) {
      for (const old of staged
        .prepare("SELECT * FROM sched_checkpoints")
        .iterate()) {
        const liveRow = live
          .prepare("SELECT * FROM sched_checkpoints WHERE id=?")
          .get(old.id);
        if (
          !liveRow ||
          liveRow.digest !== old.digest ||
          liveRow.seq !== old.seq ||
          (old.state === "PURGED" && liveRow.state !== "PURGED") ||
          (old.state === "EXPIRED" && liveRow.state === "ACTIVE")
        )
          throw Error("CHECKPOINT_HIGH_WATER_UNAVAILABLE");
      }
      for (const r of staged
        .prepare("SELECT * FROM sched_recoveries")
        .iterate()) {
        const n = live
          .prepare("SELECT * FROM sched_recoveries WHERE id=?")
          .get(r.id);
        if (
          !n ||
          n.request_hash !== r.request_hash ||
          n.to_epoch !== r.to_epoch ||
          !(
            {
              QUEUED: ["QUEUED", "CLAIMED", "SUCCEEDED", "REJECTED"],
              CLAIMED: ["CLAIMED", "SUCCEEDED"],
              SUCCEEDED: ["SUCCEEDED"],
              REJECTED: ["REJECTED"],
            }[r.status] ?? []
          ).includes(n.status)
        )
          throw Error("RECOVERY_HIGH_WATER_UNAVAILABLE");
      }
      for (const p of staged
        .prepare(
          "SELECT * FROM sched_checkpoint_pins WHERE released_ms IS NOT NULL",
        )
        .iterate()) {
        const n = live
          .prepare(
            "SELECT released_ms FROM sched_checkpoint_pins WHERE checkpoint_id=? AND version_id=?",
          )
          .get(p.checkpoint_id, p.version_id);
        if (!n || n.released_ms === null)
          throw Error("PIN_HIGH_WATER_UNAVAILABLE");
      }
    } else {
      staged.exec(checkpointSchemaV5);
      staged
        .prepare("INSERT INTO schema_migrations VALUES(5,?)")
        .run(checkpointDigest);
      staged.exec("PRAGMA user_version=5");
    }
    for (const p of live
      .prepare(
        "SELECT version_id,asset_id FROM sched_checkpoint_pins WHERE released_ms IS NULL",
      )
      .iterate())
      if (
        !staged
          .prepare("SELECT id FROM versions WHERE id=? AND asset_id=?")
          .get(p.version_id, p.asset_id)
      )
        throw Error("CHECKPOINT_RESOURCE_MISSING_FROM_BACKUP");
    tables.push(
      "sched_checkpoints",
      "sched_checkpoint_heads",
      "sched_checkpoint_pins",
      "sched_recoveries",
      "sched_runtime_hosts",
    );
  }

  if (lv >= 6) {
    if (sv >= 6) {
      const oldHead = staged
          .prepare("SELECT * FROM sched_security_head WHERE singleton=1")
          .get(),
        newHead = live
          .prepare("SELECT * FROM sched_security_head WHERE singleton=1")
          .get();
      if (
        oldHead.seq > newHead.seq ||
        (oldHead.seq === newHead.seq && oldHead.last_hash !== newHead.last_hash)
      )
        throw Error("SECURITY_AUDIT_HIGH_WATER_UNAVAILABLE");
      for (const e of staged
        .prepare("SELECT * FROM sched_security_audit")
        .iterate()) {
        const n = live
          .prepare("SELECT row_hash FROM sched_security_audit WHERE id=?")
          .get(e.id);
        if (!n || n.row_hash !== e.row_hash)
          throw Error("SECURITY_AUDIT_HIGH_WATER_UNAVAILABLE");
      }
      for (const name of ["sched_file_roots", "sched_tool_grants"])
        for (const e of staged.prepare("SELECT * FROM " + name).iterate()) {
          const n = live
            .prepare("SELECT * FROM " + name + " WHERE id=?")
            .get(e.id);
          if (
            !n ||
            n.revision < e.revision ||
            (e.revoked && !n.revoked) ||
            (name === "sched_tool_grants" &&
              n.snapshot_hash !== e.snapshot_hash) ||
            (name === "sched_file_roots" &&
              (n.path !== e.path || n.identity !== e.identity))
          )
            throw Error("SECURITY_GRANT_HIGH_WATER_UNAVAILABLE");
        }
      for (const e of staged
        .prepare("SELECT * FROM sched_extensions")
        .iterate()) {
        const n = live
          .prepare("SELECT manifest FROM sched_extensions WHERE digest=?")
          .get(e.digest);
        if (!n || n.manifest !== e.manifest)
          throw Error("EXTENSION_HIGH_WATER_UNAVAILABLE");
      }
    } else {
      staged.exec(securitySchemaV6);
      staged
        .prepare("INSERT INTO schema_migrations VALUES(6,?)")
        .run(securityDigest);
      staged.exec("PRAGMA user_version=6");
    }
    tables.push(
      "sched_security_head",
      "sched_security_audit",
      "sched_task_origins",
      "sched_approval_devices",
      "sched_extensions",
      "sched_file_roots",
      "sched_tool_grants",
    );
  }

  if (lv >= 7) {
    if (sv >= 7) {
      for (const e of staged
        .prepare("SELECT * FROM sched_bus_events")
        .iterate()) {
        const n = live
          .prepare("SELECT * FROM sched_bus_events WHERE event_id=?")
          .get(e.event_id);
        if (
          !n ||
          [
            "owner_id",
            "aggregate_type",
            "aggregate_id",
            "seq",
            "kind",
            "event_version",
            "task_id",
            "asset_id",
            "source_kind",
            "source_id",
            "created_ms",
            "payload_identity",
          ].some((k) => n[k] !== e[k]) ||
          (e.purged_ms !== null && n.purged_ms === null) ||
          (n.purged_ms === null && n.payload !== e.payload)
        )
          throw Error("EVENT_HIGH_WATER_UNAVAILABLE");
      }
      for (const r of staged
        .prepare("SELECT * FROM sched_bus_inbox")
        .iterate()) {
        const n = live
          .prepare(
            "SELECT * FROM sched_bus_inbox WHERE event_id=? AND consumer=?",
          )
          .get(r.event_id, r.consumer);
        if (
          !n ||
          [
            "consumer_version",
            "owner_key",
            "aggregate_type",
            "aggregate_id",
            "seq",
          ].some((k) => n[k] !== r[k])
        )
          throw Error("EVENT_INBOX_HIGH_WATER_UNAVAILABLE");
      }
      for (const r of staged
        .prepare("SELECT * FROM sched_bus_deliveries WHERE state='DELIVERED'")
        .iterate()) {
        const n = live
          .prepare(
            "SELECT state FROM sched_bus_deliveries WHERE event_id=? AND consumer=?",
          )
          .get(r.event_id, r.consumer);
        if (!n || n.state !== "DELIVERED")
          throw Error("EVENT_DELIVERY_HIGH_WATER_UNAVAILABLE");
      }
      for (const r of staged
        .prepare("SELECT * FROM sched_bus_audit")
        .iterate()) {
        const n = live
          .prepare("SELECT * FROM sched_bus_audit WHERE id=?")
          .get(r.id);
        if (!n || Object.keys(r).some((k) => n[k] !== r[k]))
          throw Error("EVENT_AUDIT_HIGH_WATER_UNAVAILABLE");
      }
      for (const old of staged
        .prepare("SELECT * FROM sched_bus_consumer_heads")
        .iterate()) {
        const current = live
          .prepare(
            "SELECT seq FROM sched_bus_consumer_heads WHERE consumer=? AND owner_key=? AND aggregate_type=? AND aggregate_id=?",
          )
          .get(
            old.consumer,
            old.owner_key,
            old.aggregate_type,
            old.aggregate_id,
          );
        if (!current || current.seq < old.seq)
          throw Error("EVENT_CONSUMER_HIGH_WATER_UNAVAILABLE");
      }
      for (const old of staged
        .prepare("SELECT * FROM sched_bus_aggregates")
        .iterate()) {
        const current = live
          .prepare(
            "SELECT seq FROM sched_bus_aggregates WHERE owner_key=? AND aggregate_type=? AND aggregate_id=?",
          )
          .get(old.owner_key, old.aggregate_type, old.aggregate_id);
        if (!current || current.seq < old.seq)
          throw Error("EVENT_AGGREGATE_HIGH_WATER_UNAVAILABLE");
      }
      for (const h of staged
        .prepare("SELECT * FROM sched_feed_heads")
        .iterate()) {
        const n = live
          .prepare("SELECT * FROM sched_feed_heads WHERE owner_id=?")
          .get(h.owner_id);
        if (!n || n.last_seq < h.last_seq || n.floor_seq < h.floor_seq)
          throw Error("EVENT_CURSOR_HIGH_WATER_UNAVAILABLE");
      }
      for (const n of staged
        .prepare("SELECT * FROM sched_notifications")
        .iterate()) {
        const current = live
          .prepare("SELECT * FROM sched_notifications WHERE id=?")
          .get(n.id);
        if (current) {
          if (
            ["event_id", "owner_id", "category", "title", "created_ms"].some(
              (k) => n[k] !== current[k],
            ) ||
            (n.read_ms !== null && n.read_ms !== current.read_ms)
          )
            throw Error("NOTIFICATION_HIGH_WATER_UNAVAILABLE");
        } else {
          const old = staged
              .prepare(
                "SELECT seq FROM sched_feed WHERE owner_id=? AND event_id=?",
              )
              .get(n.owner_id, n.event_id),
            head = live
              .prepare(
                "SELECT floor_seq FROM sched_feed_heads WHERE owner_id=?",
              )
              .get(n.owner_id);
          if (!old || !head || old.seq > head.floor_seq)
            throw Error("NOTIFICATION_HIGH_WATER_UNAVAILABLE");
        }
      }
    } else {
      staged.exec(eventSchemaV7);
      staged
        .prepare("INSERT INTO schema_migrations VALUES(7,?)")
        .run(eventDigest);
      staged.exec("PRAGMA user_version=7");
    }
    for (const name of [
      "sched_bus_deliveries_on_event",
      "sched_bus_task",
      "sched_bus_asset",
      "sched_bus_security",
      "sched_bus_worker",
      "sched_bus_checkpoint",
      "sched_bus_artifact",
    ])
      staged.exec("DROP TRIGGER " + name);
    tables.push(
      "sched_bus_types",
      "sched_bus_aggregates",
      "sched_bus_events",
      "sched_bus_deliveries",
      "sched_bus_inbox",
      "sched_bus_consumer_heads",
      "sched_bus_dead",
      "sched_bus_audit",
      "sched_feed_heads",
      "sched_feed",
      "sched_notifications",
    );
  }
  if(lv >= 8 && sv < 8) installDecisionGuards(staged);
  if(lv>=9){
    if(sv<9)upgradeProtected(staged);
    if(lv>=10&&sv<10)upgradeBundle(staged);
    for(const row of live.prepare("SELECT * FROM protected_objects").iterate()){
      if(!staged.prepare("SELECT id FROM versions WHERE id=?").get(row.version_id))throw Error("PROTECTED_VERSION_MISSING_FROM_BACKUP");
      const old=staged.prepare("SELECT * FROM protected_objects WHERE version_id=?").get(row.version_id);
      if(old && (old.delivery_id!==row.delivery_id||old.container_hash!==row.container_hash||old.receipt_id!==row.receipt_id||lv>=10&&(old.package_layout!==row.package_layout||old.bundle_parts!==row.bundle_parts)))throw Error("PROTECTED_BACKUP_FORK");
    }
    staged.exec("DELETE FROM protected_objects");
    const columns=live.prepare('PRAGMA table_info(protected_objects)').all().map(column=>column.name);const insert=staged.prepare('INSERT INTO protected_objects('+columns.join(',')+') VALUES('+columns.map(()=>'?').join(',')+')');
    for(const row of live.prepare("SELECT * FROM protected_objects").iterate())insert.run(...columns.map(column=>row[column]));
  }
  for (const t of [...tables].reverse()) staged.exec("DELETE FROM " + t);
  for (const t of tables) {
    const cols = live
      .prepare("PRAGMA table_info(" + t + ")")
      .all()
      .map((c) => c.name);
    if (cols.some((n) => !/^\w+$/.test(n))) throw Error("INVALID_SCHEMA");
    const insert = staged.prepare(
      "INSERT INTO " +
        t +
        "(" +
        cols.join(",") +
        ") VALUES(" +
        cols.map(() => "?").join(",") +
        ")",
    );
    for (const row of live.prepare("SELECT * FROM " + t).iterate())
      insert.run(...cols.map((k) => row[k]));
  }
  if (lv >= 7) staged.exec(eventTriggersV7);
  staged.exec(
    "UPDATE sched_workers SET enabled=0,enrol_hash=NULL,session_hash=NULL,session_gen=NULL,enrol_gen=NULL,auth_rev=auth_rev+1,heartbeat_until=0",
  );
}
