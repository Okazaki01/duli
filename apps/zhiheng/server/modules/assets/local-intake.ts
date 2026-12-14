import { inspectOffice } from "../../../../../packages/asset-inspection/src/office";
import { sealPreview } from "../../../../../packages/asset-inspection/src/preview";
import { validateDeliveryFile } from "../../../../../packages/scheduler/src/delivery-formats";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  bad,
  sha,
  uid,
  type LocalCall,
  type LocalResponse,
  type Import,
  type Asset,
  type Version,
} from "./local-protocol.js";
import {
  PART,
  importSpec,
  categories,
} from "../../../../../packages/hub-contracts/src/imports";
import {
  expectedPartSize,
  canFinalize,
} from "../../../../../packages/hub-core/src/intake";
import { statfs, open, lstat, unlink, rename } from "node:fs/promises";
import { createHash, randomBytes, createCipheriv } from "node:crypto";
import { inspectAssetFile } from "../../../shared/asset-formats";
import { assertTaskArchiveOpen } from '../../../../../packages/scheduler/src/convergence-policy';
interface IntakePorts {
  db: DatabaseSync;
  archive?: {
    begin(): unknown;
    commit(asset: string, version: string): unknown;
  };
  busy: Set<string>;
  objects: string;
  key: Buffer;
  plain(id: string, n: number): Promise<Buffer>;
  object(id: string, n: number): string;
  row(id: string): Asset;
  record(id: string, action: string, vid?: string): void;
  tx<T>(f: () => T): T;
}
export async function handleIntake(
  ctx: IntakePorts,
  req: LocalCall,
  id: string,
  action: string,
  num: string,
): Promise<LocalResponse> {
  if(ctx.archive)assertTaskArchiveOpen();
  const route = "imports",
    m = req.method;
  if (route === "imports" && m === "POST" && !id) {
    const s = importSpec.parse(req.json);
    if (s.space !== "private")
      bad(403, "LOCAL_ONLY", "本机空间不能发布公共资源。");
    const digest = sha(JSON.stringify(s)),
      old = ctx.db
        .prepare("SELECT * FROM imports WHERE op=?")
        .get(s.operationId) as unknown as
        (Import & { digest: string }) | undefined;
    if (old) {
      if (old.digest !== digest)
        bad(409, "IDEMPOTENCY_CONFLICT", "操作内容不一致。");
      return {
        json: {
          id: old.id,
          state: old.state,
          parts: Object.keys(JSON.parse(old.parts)).map(Number),
          partSize: PART,
          versionId: old.result,
        },
      };
    }
    const disk = await statfs(ctx.objects);
    if (disk.bavail * disk.bsize < s.size + 256 * 1024 ** 2)
      bad(507, "DISK_LOW", "剩余磁盘空间不足。");
    return ctx.tx(() => {
      if (s.assetId) {
        const a = ctx.row(s.assetId);
        if (a.deleted_at || a.revision !== s.expectedRevision)
          bad(409, "VERSION_CONFLICT", "请刷新版本。");
      }
      const quota = ctx.db
        .prepare(
          "SELECT sum(json_extract(spec,'$.size')) used,count(*) FILTER(WHERE state NOT IN ('ACTIVE','CANCELLED','PURGED')) n FROM imports WHERE state NOT IN ('CANCELLED','PURGED')",
        )
        .get()!;
      if (Number(quota.used) + s.size > 4 * 1024 ** 3 || Number(quota.n) >= 64)
        bad(429, "QUOTA", "空间或待办上传数量已达上限。");
      const newid = randomUUID();
      ctx.db
        .prepare(
          "INSERT INTO imports(id,op,digest,spec,state,expires,source) VALUES(?,?,?,?,'UPLOAD_PENDING',?,?)",
        )
        .run(
          newid,
          s.operationId,
          digest,
          JSON.stringify(s),
          Date.now() + 86400000,
          newid,
        );
      return {
        json: {
          id: newid,
          state: "UPLOAD_PENDING",
          partSize: PART,
          parts: [],
        },
      };
    });
  }
  if (route === "imports" && id) {
    uid(id);
    if (ctx.busy.has(id)) bad(409, "UPLOAD_BUSY", "分片处理中。");
    ctx.busy.add(id);
    try {
      const v = ctx.db
        .prepare("SELECT * FROM imports WHERE id=?")
        .get(id) as unknown as Import | undefined;
      if (!v) bad(404, "NOT_FOUND", "上传不存在。");
      const s = importSpec.parse(JSON.parse(v.spec)),
        parts: Record<number, string> = JSON.parse(v.parts);
      const count = Math.ceil(s.size / PART);
      if (
        (m === "PUT" ||
          m === "DELETE" ||
          (action === "finish" && m === "POST")) &&
        !ctx.archive &&
        ctx.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='sched_artifacts'",
          )
          .get() &&
        ctx.db
          .prepare("SELECT id FROM sched_artifacts WHERE upload_id=? OR id=?")
          .get(id, s.operationId)
      )
        bad(409, "TASK_ARCHIVE_REQUIRED", "请通过任务归档入口确认。");
      if (action === "finish" && m === "POST" && v.state === "ACTIVE")
        return { json: { versionId: v.result } };
      if (m === "DELETE" && !action) {
        if (v.state === "ACTIVE")
          bad(409, "ALREADY_ACTIVE", "请使用资产回收站。");
        ctx.db
          .prepare("UPDATE imports SET state='DELETE_PENDING' WHERE id=?")
          .run(id);
        for (let i = 1; i <= count; i++) {
          for (const f of [ctx.object(id, i), ctx.object(id, i) + ".pending"])
            await unlink(f).catch((e: NodeJS.ErrnoException) => {
              if (e.code !== "ENOENT") throw e;
            });
        }
        ctx.db
          .prepare("UPDATE imports SET state='CANCELLED' WHERE id=?")
          .run(id);
        return { json: { cancelled: true } };
      }
      if (!canFinalize(v.state, v.expires <= Date.now()))
        bad(409, "UPLOAD_CLOSED", "上传不可继续。");
      if (action === "parts" && m === "PUT") {
        const no = Number(num);
        if (
          v.state !== "UPLOAD_PENDING" ||
          !req.bytes ||
          req.bytes.length !== expectedPartSize(s.size, no, PART)
        )
          bad(400, "PART_SIZE", "分片长度错误。");
        const h = sha(req.bytes);
        if (parts[no] && parts[no] !== h)
          bad(409, "PART_CONFLICT", "分片内容冲突。");
        const path = ctx.object(id, no),
          tmp = path + ".pending";
        let fileExists = true;
        try {
          await lstat(path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          fileExists = false;
        }
        if (!fileExists) {
          await unlink(tmp).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e;
          });
          const fh = await open(tmp, "wx", 0o600);
          try {
            const iv = randomBytes(12),
              c = createCipheriv("aes-256-gcm", ctx.key, iv);
            c.setAAD(Buffer.from(id + ":" + no));
            await fh.writeFile(
              Buffer.concat([
                iv,
                c.update(req.bytes),
                c.final(),
                c.getAuthTag(),
              ]),
            );
            await fh.sync();
          } finally {
            await fh.close();
          }
          await rename(tmp, path);
        } else if (sha(await ctx.plain(id, no)) !== h)
          bad(409, "DAMAGED_PART", "已有分片不完整，请取消并重新导入。");
        parts[no] = h;
        ctx.db
          .prepare("UPDATE imports SET parts=? WHERE id=?")
          .run(JSON.stringify(parts), id);
        return { json: { part: no } };
      }
      if (action === "finish" && m === "POST") {
        if (Object.keys(parts).length !== count)
          bad(409, "PARTS_MISSING", "分片未齐。");
        ctx.db
          .prepare("UPDATE imports SET state='METADATA_PENDING' WHERE id=?")
          .run(id);
        const digest = createHash("sha256");
        let prefix = Buffer.alloc(0),
          size = 0;
        for (let i = 1; i <= count; i++) {
          const b = await ctx.plain(id, i);
          if (sha(b) !== parts[i]) bad(422, "CORRUPT", "分片损坏。");
          digest.update(b);
          size += b.length;
          if (i === 1) prefix = Buffer.from(b.subarray(0, 8192));
        }
        if (digest.digest("hex") !== s.sha256 || size !== s.size) {
          ctx.db
            .prepare(
              "UPDATE imports SET state='RECONCILIATION_REQUIRED' WHERE id=?",
            )
            .run(id);
          bad(422, "INTEGRITY", "文件校验失败。");
        }
        const f = inspectAssetFile({
          filename: s.filename,
          declaredMime: s.mime,
          prefix,
        });
        let delivery:
          Awaited<ReturnType<typeof validateDeliveryFile>> | undefined;
        let office = { accepted: false, text: "" };
        if (ctx.archive) {
          try {
            delivery = await validateDeliveryFile({
              filename: s.filename,
              declaredMime: s.mime,
              expectedSize: s.size,
              expectedSha256: s.sha256,
              open: async () =>
                (async function* () {
                  for (let i = 1; i <= count; i++) {
                    const part = await ctx.plain(id, i);
                    if (sha(part) !== parts[i])
                      bad(422, "CORRUPT", "分片损坏。");
                    yield part;
                  }
                })(),
            });
          } catch (error) {
            if (error instanceof Error && error.message.startsWith("DELIVERY_"))
              bad(422, "DELIVERY_INVALID", "候选产物校验失败，无法归档。");
            throw error;
          }
          if (delivery.status !== "ACTIVE")
            bad(
              422,
              "DELIVERY_QUARANTINED",
              "候选产物未通过安全检查，无法归档。",
            );
          if (delivery.officeText !== undefined)
            office = { accepted: true, text: delivery.officeText };
        } else {
          office = await inspectOffice(s.filename, f.reason, size, async () =>
            (async function* () {
              for (let i = 1; i <= count; i++) yield await ctx.plain(id, i);
            })(),
          );
        }
        const state =
          delivery?.status ??
          (f.status === "matched" || office.accepted
            ? "ACTIVE"
            : "QUARANTINED");
        return ctx.tx(() => {
          const previous = ctx.archive?.begin();
          if (previous) return { json: previous };
          const aid = s.assetId ?? randomUUID(),
            vid = randomUUID(),
            now = new Date().toISOString();
          let seq = 1;
          if (s.assetId) {
            const a = ctx.row(aid);
            if (a.deleted_at || a.revision !== s.expectedRevision)
              bad(409, "VERSION_CONFLICT", "版本冲突。");
            seq = a.revision + 1;
            ctx.db
              .prepare("UPDATE assets SET revision=?,updated_at=? WHERE id=?")
              .run(seq, now, aid);
          } else {
            ctx.db
              .prepare(
                "INSERT INTO assets(id,name,category,revision,subject,exam_year,source_type,source_ref,rights,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
              )
              .run(
                aid,
                s.name,
                s.category,
                seq,
                s.subject ?? null,
                s.year ?? null,
                s.sourceType,
                s.sourceRef,
                s.rights,
                now,
                now,
              );
            for (const tag of new Set(s.tags))
              ctx.db.prepare("INSERT INTO tags VALUES(?,?)").run(aid, tag);
          }
          const duplicate = ctx.archive
            ? undefined
            : ctx.db
                .prepare(
                  "SELECT object_id FROM versions v JOIN assets a ON a.id=v.asset_id WHERE a.deleted_at IS NULL AND sha256=? AND size_bytes=? LIMIT 1",
                )
                .get(s.sha256, size);
          ctx.db
            .prepare("INSERT INTO versions VALUES(?,?,?,?,?,?,?,?,?,?,?)")
            .run(
              vid,
              aid,
              seq,
              s.filename,
              delivery?.mime ?? f.format?.mime ?? "application/octet-stream",
              size,
              s.sha256,
              state,
              duplicate ? String(duplicate.object_id) : id,
              now,
              s.sourceRef,
            );
          ctx.db
            .prepare("UPDATE imports SET state='ACTIVE',result=? WHERE id=?")
            .run(vid, id);
          for (const k of new Set(s.knowledgeRefs))
            ctx.db
              .prepare("INSERT INTO relations VALUES(?,'knowledge',?)")
              .run(vid, k);
          for (const k of new Set(s.sourceVersions)) {
            if (
              !ctx.db
                .prepare(
                  "SELECT v.id FROM versions v JOIN assets a ON a.id=v.asset_id WHERE v.id=? AND a.deleted_at IS NULL",
                )
                .get(k)
            )
              bad(403, "SOURCE_SCOPE", "来源版本失效。");
            ctx.db
              .prepare("INSERT INTO relations VALUES(?,'source_version',?)")
              .run(vid, k);
          }
          ctx.db
            .prepare("INSERT INTO processing VALUES(?,'inspect-v1',?,?,?)")
            .run(
              vid,
              state,
              delivery?.reason ??
                (office.accepted ? "sandbox-ooxml" : f.reason),
              now,
            );
          if (office.accepted)
            ctx.db
              .prepare("INSERT INTO previews VALUES(?,?)")
              .run(
                vid,
                sealPreview(
                  ctx.key,
                  vid,
                  office.text || "未提取到可显示的文字。",
                ),
              );
          ctx.record(aid, duplicate ? "import_duplicate" : "import", vid);
          if (ctx.archive) return { json: ctx.archive.commit(aid, vid) };
          return {
            json: {
              assetId: aid,
              versionId: vid,
              state,
              duplicate: Boolean(duplicate),
            },
          };
        });
      }
    } finally {
      ctx.busy.delete(id);
    }
  }
  return bad(404, "NOT_FOUND", "操作不存在。");
}
