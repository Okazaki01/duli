import { Database } from "../database";
import { purgeAsset } from "./retention";
import { Objects } from "../objects";
import { HubUploads } from "./uploads";
import { S3ObjectStore, S3StoreError } from "./s3-store";
/** Scope each repair with the original owner. An uncertain write is never a reason to unlink. */
export function startAssetReconciliation(
  db: Database,
  storage: () => S3ObjectStore,
) {
  const legacy = new Objects(db);
  let closing = false,
    running: Promise<void> | undefined;
  async function pass() {
    const stale = await db.worker.query(
      "SELECT id,owner_id FROM learning.object_write_intents WHERE state='PENDING' AND created_at<now()-interval '5 minutes' ORDER BY last_checked NULLS FIRST,created_at LIMIT 8",
    );
    for (const r of stale.rows) {
      if (closing) return;
      try {
        await legacy.reconcile(r.owner_id, r.id);
      } catch {
        console.warn("LEGACY_RECONCILIATION_PENDING");
      } finally {
        await db.asUser(r.owner_id, (c) =>
          c.query(
            "UPDATE learning.object_write_intents SET last_checked=now() WHERE id=$1",
            [r.id],
          ),
        );
      }
    }
    if (!process.env.DULI_S3_ENDPOINT || closing) return;
    const store = storage(),
      uploads = new HubUploads(db, store);
    await inventoryPage(db, store);
    const expiredTrash = await db.worker.query(
      "SELECT id,owner_id FROM hub.assets WHERE purge_state='pending' OR (purge_state='retained' AND deleted_at<now()-interval '30 days') ORDER BY deleted_at LIMIT 8",
    );
    for (const a of expiredTrash.rows) {
      try {
        await purgeAsset(db, store, a.owner_id, a.id);
      } catch {
        console.warn("PURGE_DEFERRED");
      }
    }
    const candidates = await db.worker.query(
      "SELECT u.id,u.owner_id,u.state,u.expires_at<=now() expired FROM hub.uploads u LEFT JOIN hub.checks c ON c.upload_id=u.id WHERE (c.checked_at IS NULL OR c.checked_at<now()-interval '15 minutes') AND u.created_at<now()-interval '2 minutes' AND u.state NOT IN ('CANCELLED','PURGED') ORDER BY c.checked_at NULLS FIRST,u.created_at LIMIT 16",
    );
    for (const r of candidates.rows) {
      if (closing) return;
      let outcome = "OK";
      try {
        if (r.state === "METADATA_PENDING")
          await uploads.finish(r.owner_id, r.id);
        else if (
          ["ABORT_PENDING", "DELETE_PENDING"].includes(r.state) ||
          ([
            "UPLOAD_PENDING",
            "CONFLICT_STORED",
            "RECONCILIATION_REQUIRED",
          ].includes(r.state) &&
            r.expired)
        )
          await uploads.cancel(r.owner_id, r.id);
        else if (r.state === "ACTIVE") {
          const task = await db.asUser(
            r.owner_id,
            async (c) =>
              (
                await c.query(
                  "SELECT object_key,redundant_version FROM hub.uploads WHERE id=$1 AND result_id IS NOT NULL",
                  [r.id],
                )
              ).rows[0],
          );
          if (task?.redundant_version) {
            try {
              await store.deleteVersion({
                key: task.object_key,
                versionId: task.redundant_version,
              });
            } catch (e) {
              if (!(e instanceof S3StoreError && e.code === "NOT_FOUND"))
                throw e;
            }
            await db.asUser(r.owner_id, (c) =>
              c.query(
                "UPDATE hub.uploads SET redundant_version=NULL WHERE id=$1 AND redundant_version=$2",
                [r.id, task.redundant_version],
              ),
            );
          }
          const v = await db.asUser(
            r.owner_id,
            async (c) =>
              (
                await c.query(
                  "SELECT v.storage_bucket,v.storage_key,v.store_version,v.sha256,v.size_bytes FROM hub.uploads u JOIN hub.versions v ON v.id=u.result_id WHERE u.id=$1",
                  [r.id],
                )
              ).rows[0],
          );
          if (!v) outcome = "HIDDEN_OR_VERSION_MISSING";
          else if (v.storage_bucket !== store.bucket) outcome = "STORE_CHANGED";
          else {
            const h = await store.head({
              key: v.storage_key,
              versionId: v.store_version,
              signal: AbortSignal.timeout(8000),
            });
            if (
              h.sha256 !== v.sha256 ||
              h.contentLength !== Number(v.size_bytes) ||
              h.versionId !== v.store_version
            )
              outcome = "INTEGRITY";
          }
        } else if (r.state !== "UPLOAD_PENDING") outcome = "MANUAL_REVIEW";
      } catch (e) {
        outcome =
          e instanceof S3StoreError && e.code === "NOT_FOUND"
            ? "OBJECT_MISSING"
            : "RETRY_REQUIRED";
      }
      await db.asUser(r.owner_id, (c) =>
        c.query(
          "INSERT INTO hub.checks(upload_id,owner_id,checked_at,outcome) VALUES($1,$2,now(),$3) ON CONFLICT(upload_id) DO UPDATE SET checked_at=now(),outcome=excluded.outcome",
          [r.id, r.owner_id, outcome],
        ),
      );
    }
  }
  const timer = setInterval(() => {
    if (!running && !closing)
      running = pass()
        .catch(() => console.warn("ASSET_RECONCILIATION_DEFERRED"))
        .finally(() => {
          running = undefined;
        });
  }, 60000);
  timer.unref();
  return Object.assign(
    async () => {
      closing = true;
      clearInterval(timer);
      await running;
    },
    {
      checkNow: async () => {
        if (!closing) {
          if (!running)
            running = pass().finally(() => {
              running = undefined;
            });
          await running;
        }
      },
    },
  );
}

export async function inventoryPage(db: Database, store: S3ObjectStore) {
  const guard = await db.worker.connect();
  let locked = false;
  try {
    locked = (
      await guard.query(
        "SELECT pg_try_advisory_lock(hashtextextended($1,8)) ok",
        [store.inventoryScope],
      )
    ).rows[0].ok;
    if (!locked) return;
    const cursor = (
      await guard.query("SELECT * FROM hub.inventory_cursor WHERE bucket=$1", [
        store.inventoryScope,
      ])
    ).rows[0];
    const page = await store.inventory(
      cursor?.key_marker ?? undefined,
      cursor?.version_marker ?? undefined,
    );
    let bytes = Number(cursor?.sweep_bytes ?? 0);
    await guard.query("BEGIN");
    try {
      for (const x of page.objects) {
        bytes += x.size;
        if (
          !x.key ||
          !x.version ||
          !x.at ||
          Date.now() - x.at.valueOf() < 120000
        )
          continue;
        const known = await guard.query(
          "SELECT id FROM hub.versions WHERE storage_bucket=$1 AND storage_key=$2 AND store_version=$3 UNION ALL SELECT id FROM hub.uploads WHERE object_key=$2 AND (result_id IS NULL OR redundant_version=$3) LIMIT 1",
          [store.bucket, x.key, x.version],
        );
        if (!known.rowCount)
          await guard.query(
            "INSERT INTO hub.storage_observations(bucket,object_key,object_version,finding) VALUES($1,$2,$3,'ORPHAN_REVIEW') ON CONFLICT(bucket,object_key,object_version) DO UPDATE SET updated_at=now()",
            [store.bucket, x.key, x.version],
          );
        else
          await guard.query(
            "DELETE FROM hub.storage_observations WHERE bucket=$1 AND object_key=$2 AND object_version=$3",
            [store.bucket, x.key, x.version],
          );
      }
      await guard.query(
        "INSERT INTO hub.inventory_cursor(bucket,key_marker,version_marker,sweep_bytes,measured_bytes,measured_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(bucket) DO UPDATE SET key_marker=excluded.key_marker,version_marker=excluded.version_marker,sweep_bytes=excluded.sweep_bytes,measured_bytes=coalesce(excluded.measured_bytes,hub.inventory_cursor.measured_bytes),measured_at=coalesce(excluded.measured_at,hub.inventory_cursor.measured_at)",
        [
          store.inventoryScope,
          page.more ? page.keyMarker : null,
          page.more ? page.versionMarker : null,
          page.more ? bytes : 0,
          page.more ? null : bytes,
          page.more ? null : new Date(),
        ],
      );
      await guard.query("COMMIT");
    } catch (e) {
      await guard.query("ROLLBACK");
      throw e;
    }
  } finally {
    try {
      if (locked)
        await guard.query("SELECT pg_advisory_unlock(hashtextextended($1,8))", [
          store.inventoryScope,
        ]);
    } finally {
      guard.release();
    }
  }
}
