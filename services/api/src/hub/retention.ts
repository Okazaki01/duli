import { Database } from "../database";
import { fail } from "../identity";
import { S3ObjectStore, S3StoreError } from "./s3-store";
/** Soft-delete is the immediate user operation; physical expiry is a separate, resumable operation. */
export async function purgeAsset(
  db: Database,
  storage: S3ObjectStore,
  owner: string,
  id: string,
) {
  const state = await db.asUser(owner, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,12))", [
      id,
    ]);
    const a = (
      await c.query(
        "SELECT id,space,purge_state,deleted_at FROM hub.assets WHERE id=$1 AND owner_id=hub.actor() FOR UPDATE",
        [id],
      )
    ).rows[0];
    if (!a || !a.deleted_at) fail(409, "NOT_IN_TRASH", "须先移入回收站。");
    if (a.purge_state !== "retained") return a.purge_state;
    if (
      (await c.query("SELECT hub.purge_blocked($1) AS blocked", [id])).rows[0]
        .blocked
    )
      fail(409, "IN_USE", "该资料仍被引用，保留历史版本。");
    await c.query("UPDATE hub.assets SET purge_state='pending' WHERE id=$1", [
      id,
    ]);
    await c.query(
      "INSERT INTO hub.purge_parts(asset_id,id,owner_id,object_key,object_version,bucket,sha256) SELECT asset_id,id,hub.actor(),storage_key,store_version,storage_bucket,sha256 FROM hub.versions WHERE asset_id=$1 ON CONFLICT DO NOTHING",
      [id],
    );
    return "pending";
  });
  if (state === "purged") return;
  const rows = await db.asUser(
    owner,
    async (c) =>
      (
        await c.query(
          "SELECT * FROM hub.purge_parts WHERE asset_id=$1 AND state='PENDING'",
          [id],
        )
      ).rows,
  );
  for (const p of rows) {
    if (p.bucket !== storage.bucket)
      fail(503, "STORE_CHANGED", "请恢复原存储配置。");
    // A version is reused only from a non-deleted asset in the same owner/space.
    const retained = await db.asUser(owner, async (c) => {
      const space = (
        await c.query("SELECT space FROM hub.assets WHERE id=$1", [id])
      ).rows[0]?.space;
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,2))", [
        owner + space + p.sha256,
      ]);
      return (
        await c.query(
          "SELECT 1 FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE v.storage_key=$1 AND v.store_version=$2 AND a.owner_id=$3 AND a.id<>$4 AND a.purge_state='retained' LIMIT 1",
          [p.object_key, p.object_version, owner, id],
        )
      ).rowCount;
    });
    if (!retained)
      try {
        await storage.deleteVersion({
          key: p.object_key,
          versionId: p.object_version,
          signal: AbortSignal.timeout(10000),
        });
      } catch (e) {
        if (!(e instanceof S3StoreError && e.code === "NOT_FOUND")) throw e;
      }
    await db.asUser(owner, (c) =>
      c.query("UPDATE hub.purge_parts SET state='DONE' WHERE id=$1", [p.id]),
    );
  }
  await db.asUser(owner, async (c) => {
    const r = await c.query(
      "UPDATE hub.assets SET purge_state='purged' WHERE id=$1 AND purge_state='pending' AND NOT EXISTS(SELECT 1 FROM hub.purge_parts WHERE asset_id=$1 AND state='PENDING') RETURNING id",
      [id],
    );
    if (r.rowCount) {
      await c.query(
        "UPDATE hub.uploads SET state='PURGED' WHERE result_id IN(SELECT id FROM hub.purge_parts WHERE asset_id=$1)",
        [id],
      );
      await c.query(
        "INSERT INTO hub.audit(owner_id,asset_id,action) VALUES(hub.actor(),$1,'purge')",
        [id],
      );
    }
  });
}
