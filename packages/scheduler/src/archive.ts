import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { artifactContent } from "./consistency-schema";
export function artifactSpec(id: string, result: string, contentHash: string) {
  return {
    operationId: id,
    filename: "task-result.txt",
    size: Buffer.byteLength(artifactContent(result)),
    sha256: contentHash,
    mime: "text/plain",
    name: "任务结果",
    category: "document",
    space: "private",
    sourceType: "ai",
    sourceRef: "duli-artifact:" + id,
    rights: "private-use",
  };
}
export function localArchive(db: DatabaseSync, id: string, upload: string) {
  const a = db
    .prepare(
      "SELECT a.*,t.enabled,t.status,t.grant_rev current_grant FROM sched_artifacts a JOIN sched_tasks t ON t.id=a.task_id WHERE a.id=?",
    )
    .get(id);
  const gen = db
    .prepare("SELECT v FROM meta WHERE k='recoveryGeneration'")
    .get()?.v;
  if (
    !a ||
    !a.enabled ||
    a.grant_rev !== a.current_grant ||
    a.status !== "SUCCEEDED"
  )
    throw Error("ARCHIVE_PERMISSION_CHANGED");
  const policy = db
    .prepare("SELECT * FROM sched_policies WHERE task_id=?")
    .get(a.task_id);
  if (policy?.asset_id) {
    const v = db
      .prepare(
        "SELECT v.sha256||':'||ast.revision||':'||coalesce((SELECT max(id) FROM audit WHERE asset_id=ast.id AND action IN ('trash','restore')),0) stamp FROM versions v JOIN assets ast ON ast.id=v.asset_id WHERE v.id=? AND ast.id=? AND ast.deleted_at IS NULL AND v.seq=ast.revision AND v.state='ACTIVE' AND v.mime<>'application/vnd.duli.protected'",
      )
      .get(policy.version_id, policy.asset_id);
    if (!v || v.stamp !== policy.asset_stamp)
      throw Error("SOURCE_PERMISSION_CHANGED");
  }
  const old = db
    .prepare("SELECT * FROM sched_archives WHERE artifact_id=?")
    .get(id);
  if (old) {
    if (
      !db
        .prepare(
          "SELECT v.id FROM versions v JOIN assets a ON a.id=v.asset_id WHERE v.id=? AND a.deleted_at IS NULL",
        )
        .get(old.version_id)
    )
      throw Error("ARCHIVED_ASSET_UNAVAILABLE");
    return {
      receiptId: old.receipt_id,
      assetId: old.asset_id,
      versionId: old.version_id,
    };
  }
  if (a.generation !== gen) throw Error("ARCHIVE_PERMISSION_CHANGED");
  if (
    !a.approval_id ||
    Number(a.approval_until) <= Date.now() ||
    (upload && a.upload_id !== upload)
  )
    throw Error("ARCHIVE_APPROVAL_REQUIRED");
  if (!upload) return null;
  const u = db.prepare("SELECT spec FROM imports WHERE id=?").get(upload);
  if (!u) throw Error("UPLOAD_MISSING");
  const s = JSON.parse(String(u.spec));
  if (
    s.operationId !== id ||
    s.sha256 !== a.content_hash ||
    s.filename !== "task-result.txt" ||
    s.space !== "private" ||
    s.assetId ||
    s.sourceRef !== "duli-artifact:" + id
  )
    throw Error("ARCHIVE_MANIFEST_CONFLICT");
  return null;
}
export function commitLocalArchive(
  db: DatabaseSync,
  id: string,
  upload: string,
  asset: string,
  version: string,
) {
  const prior = localArchive(db, id, upload);
  if (prior) return prior;
  const receipt = randomUUID();
  db.prepare(
    "INSERT INTO relations VALUES(?,'task',(SELECT task_id FROM sched_artifacts WHERE id=?))",
  ).run(version, id);
  db.prepare("INSERT INTO sched_archives VALUES(?,?,?,?,?)").run(
    id,
    receipt,
    asset,
    version,
    Date.now(),
  );
  const a = db
    .prepare("SELECT task_id,owner_id FROM sched_artifacts WHERE id=?")
    .get(id)!;
  const t = db
    .prepare(
      "UPDATE sched_tasks SET seq=seq+1,revision=revision+1 WHERE id=? RETURNING seq,revision",
    )
    .get(a.task_id)!;
  db.prepare("INSERT INTO sched_events VALUES(?,?,?,?,?,NULL)").run(
    a.task_id,
    t.seq,
    "ARTIFACT_ARCHIVED",
    t.revision,
    Date.now(),
  );
  db.prepare(
    "INSERT INTO sched_outbox(event_id,owner_id,task_id,seq,kind,created_ms) VALUES(?,?,?,?,?,?)",
  ).run(
    a.task_id + ":" + t.seq,
    a.owner_id,
    a.task_id,
    t.seq,
    "ARTIFACT_ARCHIVED",
    Date.now(),
  );
  return { receiptId: receipt, assetId: asset, versionId: version };
}
