import { sealPreview } from "../../../../packages/asset-inspection/src/preview";
import { inspectOffice } from "../../../../packages/asset-inspection/src/office";
import { validateDeliveryFile } from "../../../../packages/scheduler/src/delivery-formats";
import { statfs } from "node:fs/promises";
import {
  expectedPartSize,
  canFinalize,
} from "../../../../packages/hub-core/src/intake";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { HttpException } from "@nestjs/common";
import { Database } from "../database";
import { fail } from "../identity";
import { assertTaskArchiveOpen } from '../../../../packages/scheduler/src/convergence-policy';
import { S3ObjectStore, S3StoreError, type S3Part } from "./s3-store";

import {
  PART,
  importSpec,
  type Spec,
} from "../../../../packages/hub-contracts/src/imports";
import { inspectAssetFile } from "../../../../packages/hub-contracts/src/formats";
export {
  PART,
  categories,
} from "../../../../packages/hub-contracts/src/imports";
type Upload = {
  id: string;
  spec: Spec;
  state: string;
  object_key: string;
  backend_id: string | null;
  result_id: string | null;
  completed_store_version: string | null;
  parts: Record<string, S3Part & { digest: string }>;
  expired: boolean;
};
const hash = (b: string | Buffer) =>
  createHash("sha256").update(b).digest("hex");
export class HubUploads {
  constructor(
    private db: Database,
    private store: S3ObjectStore,
  ) {}
  private async locked<T>(
    owner: string,
    id: string,
    fn: (u: Upload) => Promise<T>,
  ) {
    const lock = await this.db.worker.connect();
    let acquired = false;
    try {
      acquired = (
        await lock.query(
          "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok",
          [id],
        )
      ).rows[0].ok;
      if (!acquired) fail(409, "UPLOAD_BUSY", "上传处理中，请稍后重试。");
      const u = await this.db.asUser(
        owner,
        async (c) =>
          (
            await c.query<Upload>(
              "SELECT *,expires_at<=now() AS expired FROM hub.uploads WHERE id=$1",
              [id],
            )
          ).rows[0],
      );
      if (!u) fail(404, "NOT_FOUND", "上传不存在。");
      return await fn(u);
    } finally {
      try {
        if (acquired)
          await lock.query(
            "SELECT pg_advisory_unlock(hashtextextended($1,0))",
            [id],
          );
      } finally {
        lock.release();
      }
    }
  }
  private async guardTaskUpload(owner: string, id: string, artifact?: string) {
    await this.db.asUser(owner, async (c) => {
      if (
        !(
          await c.query(
            "SELECT to_regprocedure('hub.sched_bound_upload(uuid)') f",
          )
        ).rows[0].f
      )
        return;
      const binding = (
        await c.query("SELECT hub.sched_bound_upload($1) id", [id])
      ).rows[0].id;
      if(binding)assertTaskArchiveOpen();
      if (binding && binding !== artifact)
        fail(409, "TASK_ARCHIVE_REQUIRED", "任务暂存由专用归档入口管理。");
    });
  }
  private async allowed(c: PoolClient, s: Spec, owner: string) {
    if (
      s.space === "public" &&
      (s.rights !== "public-distribution" ||
        !s.sourceRef.trim() ||
        !(await c.query("SELECT id FROM hub.curators WHERE id=$1", [owner]))
          .rowCount)
    )
      fail(403, "PUBLIC_FORBIDDEN", "公共资源需要管理权限和分发授权。");
    if (s.assetId) {
      const a = (
        await c.query(
          "SELECT * FROM hub.assets WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
          [s.assetId],
        )
      ).rows[0];
      if (!a || a.space !== s.space || a.owner_id !== owner)
        fail(404, "NOT_FOUND", "目标资源不可修改。");
      if (a.revision !== s.expectedRevision)
        fail(409, "VERSION_CONFLICT", "资产版本已变化。");
    }
  }
  async begin(owner: string, body: unknown) {
    if (this.store.supportsConditionalWrites === false)
      fail(503, "STORAGE_CONDITIONAL_WRITE_UNSUPPORTED", "对象存储的防覆盖条件尚未通过验收，暂不接收资产上传。");
    const diskRoot = process.env.DULI_S3_DATA_ROOT;
    if (diskRoot) {
      const disk = await statfs(diskRoot);
      if (disk.bavail * disk.bsize < 30 * 1024 ** 3)
        fail(507, "DISK_RESERVE", "已达到宿主剩余容量保护线。");
    }
    const s = importSpec.parse(body),
      digest = hash(JSON.stringify(s));
    if(s.space==='public')fail(503,'PUBLIC_PUBLICATION_SAFETY_FROZEN','公共发布恢复安全尚未验收。');
    const id = await this.db.asUser(owner, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [
        owner,
      ]);
      const old = (
        await c.query("SELECT * FROM hub.uploads WHERE owner_id=$1 AND op=$2", [
          owner,
          s.operationId,
        ])
      ).rows[0];
      if (old) {
        if (old.request_hash !== digest)
          fail(409, "IDEMPOTENCY_CONFLICT", "同一操作的内容已变化。");
        return String(old.id);
      }
      await this.allowed(c, s, owner);
      const usage = (
        await c.query(
          "SELECT measured_bytes FROM hub.inventory_cursor WHERE bucket=$1",
          [this.store.inventoryScope],
        )
      ).rows[0];
      if (
        usage?.measured_bytes != null &&
        Number(usage.measured_bytes) + s.size >
          Number(process.env.DULI_BUCKET_LIMIT_BYTES ?? 16 * 1024 ** 3)
      )
        fail(507, "BUCKET_CAPACITY", "对象存储容量已达到配置警戒线。");
      const quota = (
        await c.query(
          "SELECT COALESCE(sum((spec->>'size')::bigint),0) total,count(*) FILTER(WHERE state NOT IN ('CANCELLED','ACTIVE','PURGED')) cnt FROM hub.uploads WHERE owner_id=$1 AND state NOT IN ('CANCELLED','PURGED')",
          [owner],
        )
      ).rows[0];
      if (
        Number(quota.total) + s.size > 4 * 1024 ** 3 ||
        Number(quota.cnt) >= 64
      )
        fail(429, "QUOTA", "空间或未完成上传数量已达上限。");
      const id = randomUUID();
      await c.query(
        "INSERT INTO hub.uploads(id,owner_id,op,request_hash,spec,object_key,state) VALUES($1,$2,$3,$4,$5,$6,'UPLOAD_PENDING')",
        [id, owner, s.operationId, digest, s, this.store.objectKey(owner + "/" + id)],
      );
      return id;
    });
    return this.locked(owner, id, async (u) => {
      if (u.state === "UPLOAD_PENDING" && !u.expired) {
        let backend = u.backend_id;
        if (!backend) {
          const prior = await this.store.findMultipart(u.object_key);
          if (prior.length > 1) fail(503, "AMBIGUOUS_UPLOAD", "上传待对账。");
          backend =
            prior[0] ??
            (
              await this.store.createMultipart({
                key: u.object_key,
                sha256: s.sha256,
                signal: AbortSignal.timeout(15000),
              })
            ).uploadId;
          await this.db.asUser(owner, (c) =>
            c.query("UPDATE hub.uploads SET backend_id=$2 WHERE id=$1", [
              id,
              backend,
            ]),
          );
        }
        const seen = await this.store.listAllParts({
          key: u.object_key,
          uploadId: backend,
          signal: AbortSignal.timeout(15000),
        });
        for (const x of Object.values(u.parts)) {
          if (
            !seen.some(
              (p) =>
                p.partNumber === x.partNumber &&
                p.etag === x.etag &&
                p.size === x.size,
            )
          )
            x.etag = "";
        }
        await this.db.asUser(owner, (c) =>
          c.query("UPDATE hub.uploads SET parts=$2 WHERE id=$1", [id, u.parts]),
        );
      }
      const dup = await this.db.asUser(
        owner,
        async (c) =>
          (
            await c.query(
              "SELECT v.id FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE a.owner_id=$1 AND a.space=$2 AND a.deleted_at IS NULL AND sha256=$3 AND size_bytes=$4 LIMIT 1",
              [owner, s.space, s.sha256, s.size],
            )
          ).rows[0],
      );
      return {
        id,
        duplicateVersionId: dup?.id,
        state: u.state,
        partSize: PART,
        parts: Object.values(u.parts)
          .filter((p) => p.etag)
          .map((p) => p.partNumber),
        versionId: u.result_id,
      };
    });
  }
  async part(
    owner: string,
    id: string,
    no: number,
    bytes: Buffer,
    artifactId?: string,
  ) {
    return this.locked(owner, id, async (u) => {
      if(u.spec.space==='public')fail(503,'PUBLIC_PUBLICATION_SAFETY_FROZEN','公共发布恢复安全尚未验收。');
      await this.guardTaskUpload(owner, id, artifactId);
      if (u.state !== "UPLOAD_PENDING" || u.expired || !u.backend_id)
        fail(409, "UPLOAD_CLOSED", "当前上传不可继续。");
      const count = Math.ceil(u.spec.size / PART);
      if (expectedPartSize(u.spec.size, no, PART) !== bytes.length)
        fail(400, "PART_SIZE", "分片长度不匹配。");
      const digest = hash(bytes),
        prev = u.parts[no];
      if (prev) {
        if (prev.digest !== digest)
          fail(409, "PART_CONFLICT", "分片内容不同。");
        if (prev.etag) return { part: no };
      }
      if (!prev)
        await this.db.asUser(owner, (c) =>
          c.query(
            "UPDATE hub.uploads SET parts=parts || $2::jsonb WHERE id=$1",
            [
              id,
              JSON.stringify({
                [no]: { digest, partNumber: no, size: bytes.length, etag: "" },
              }),
            ],
          ),
        );
      const part = await this.store.uploadPart({
        key: u.object_key,
        uploadId: u.backend_id,
        partNumber: no,
        body: bytes,
        signal: AbortSignal.timeout(60000),
      });
      await this.db.asUser(owner, (c) =>
        c.query("UPDATE hub.uploads SET parts=parts || $2::jsonb WHERE id=$1", [
          id,
          JSON.stringify({ [no]: { ...part, digest } }),
        ]),
      );
      return { part: no };
    });
  }
  async cancel(owner: string, id: string) {
    await this.guardTaskUpload(owner, id);
    return this.locked(owner, id, async (u) => {
      if (u.state === "CANCELLED") return { cancelled: true };
      if (
        u.result_id ||
        ![
          "UPLOAD_PENDING",
          "ABORT_PENDING",
          "CONFLICT_STORED",
          "RECONCILIATION_REQUIRED",
          "DELETE_PENDING",
        ].includes(u.state)
      )
        fail(409, "UPLOAD_CLOSED", "已提交完成请求，请核对结果。");
      if (["UPLOAD_PENDING", "ABORT_PENDING"].includes(u.state))
        await this.db.asUser(owner, (c) =>
          c.query("UPDATE hub.uploads SET state='ABORT_PENDING' WHERE id=$1", [
            id,
          ]),
        );
      if (
        [
          "CONFLICT_STORED",
          "RECONCILIATION_REQUIRED",
          "DELETE_PENDING",
        ].includes(u.state)
      ) {
        await this.db.asUser(owner, (c) =>
          c.query(
            "UPDATE hub.uploads SET state='DELETE_PENDING' WHERE id=$1 AND result_id IS NULL",
            [id],
          ),
        );
        try {
          if (!u.completed_store_version)
            fail(503, "VERSION_UNKNOWN", "对象版本待核验，已保留。");
          await this.store.deleteVersion({
            key: u.object_key,
            versionId: u.completed_store_version,
            signal: AbortSignal.timeout(15000),
          });
        } catch (e) {
          if (!(e instanceof S3StoreError && e.code === "NOT_FOUND")) throw e;
        }
      }
      for (const backend of u.backend_id
        ? [u.backend_id]
        : await this.store.findMultipart(u.object_key))
        try {
          await this.store.abort({ key: u.object_key, uploadId: backend });
        } catch (e) {
          if (!(e instanceof S3StoreError && e.code === "NOT_FOUND")) throw e;
        }
      await this.db.asUser(owner, (c) =>
        c.query("UPDATE hub.uploads SET state='CANCELLED' WHERE id=$1", [id]),
      );
      return { cancelled: true };
    });
  }
  async finish(owner: string, id: string, artifactId?: string) {
    if(artifactId)assertTaskArchiveOpen();
    if (this.store.supportsConditionalWrites === false)
      fail(503, "STORAGE_CONDITIONAL_WRITE_UNSUPPORTED", "对象存储的防覆盖条件尚未通过验收，暂不登记资产。");
    return this.locked(owner, id, async (u) => {
      if(u.spec.space==='public')fail(503,'PUBLIC_PUBLICATION_SAFETY_FROZEN','公共发布恢复安全尚未验收。');
      const bound = await this.db.asUser(
        owner,
        async (c) =>
          (
            await c.query(
              "SELECT CASE WHEN to_regprocedure('hub.sched_bound_upload(uuid)') IS NULL THEN NULL ELSE 'available' END x",
            )
          ).rows[0].x,
      );
      if (bound) {
        const binding = await this.db.asUser(
          owner,
          async (c) =>
            (await c.query("SELECT hub.sched_bound_upload($1) id", [id]))
              .rows[0].id,
        );
        if(binding)assertTaskArchiveOpen();
        if (binding && binding !== artifactId)
          fail(409, "TASK_ARCHIVE_REQUIRED", "请从任务归档入口确认。");
      }
      if (artifactId) {
        const previous = await this.db.asUser(
          owner,
          async (c) =>
            (
              await c.query("SELECT hub.sched_archive_gate($1,$2) receipt", [
                artifactId,
                id,
              ])
            ).rows[0].receipt,
        );
        if (previous) return previous;
      }
      if (u.state === "ACTIVE") return { versionId: u.result_id };
      if (!canFinalize(u.state, u.expired) || !u.backend_id)
        fail(409, "UPLOAD_CLOSED", "当前上传不能提交。");
      const parts = Object.values(u.parts).sort(
        (a, b) => a.partNumber - b.partNumber,
      );
      if (
        parts.some((p) => !p.etag) ||
        parts.length !== Math.ceil(u.spec.size / PART)
      )
        fail(409, "PARTS_MISSING", "请补齐分片。");
      await this.db.asUser(owner, (c) =>
        c.query("UPDATE hub.uploads SET state='METADATA_PENDING' WHERE id=$1", [
          id,
        ]),
      );
      let head;
      try {
        head = await this.store.head({
          key: u.object_key,
          versionId: u.completed_store_version ?? undefined,
        });
      } catch (e) {
        if (!(e instanceof S3StoreError && e.code === "NOT_FOUND")) throw e;
        const completed = await this.store.complete({
          key: u.object_key,
          uploadId: u.backend_id,
          parts,
          signal: AbortSignal.timeout(60000),
        });
        head = await this.store.head({
          key: u.object_key,
          versionId: completed.versionId,
        });
      }
      if (!head.versionId || head.versionId === "null")
        fail(503, "VERSIONING_REQUIRED", "存储桶需启用版本管理。");
      if (this.store.encryption && head.encryption !== this.store.encryption)
        fail(
          503,
          "STORAGE_ENCRYPTION_UNVERIFIED",
          "对象静态加密未确认，暂不登记。",
        );
      if (this.store.kmsKeyId && head.kmsKeyId !== this.store.kmsKeyId)
        fail(503, "STORAGE_KMS_KEY_UNVERIFIED", "对象加密密钥未确认，暂不登记。");
      if (head.sha256 !== u.spec.sha256 || head.contentLength !== u.spec.size)
        fail(503, "UNVERIFIED_VERSION", "对象身份待核验，未执行清理。");
      const version = head.versionId;
      await this.db.asUser(owner, (c) =>
        c.query(
          "UPDATE hub.uploads SET completed_store_version=$2 WHERE id=$1 AND (completed_store_version IS NULL OR completed_store_version=$2)",
          [id, version],
        ),
      );
      const obj = await this.store.get({
          key: u.object_key,
          versionId: version,
          signal: AbortSignal.timeout(120000),
        }),
        h = createHash("sha256");
      if (artifactId && obj.versionId !== version) {
        obj.body.destroy();
        fail(503, "UNVERIFIED_VERSION", "对象版本不一致，暂不归档。");
      }
      if (this.store.kmsKeyId && (obj.kmsKeyId !== this.store.kmsKeyId || obj.encryption !== "aws:kms")) {
        obj.body.destroy();
        fail(503, "STORAGE_KMS_KEY_UNVERIFIED", "下载对象的加密密钥未确认，暂不登记。");
      }
      let size = 0;
      let prefix = Buffer.alloc(0);
      for await (const chunk of obj.body) {
        const b = Buffer.from(chunk);
        h.update(b);
        size += b.length;
        if (prefix.length < 8192)
          prefix = Buffer.concat([prefix, b.subarray(0, 8192 - prefix.length)]);
      }
      if (size !== u.spec.size || h.digest("hex") !== u.spec.sha256) {
        await this.db.asUser(owner, (c) =>
          c.query(
            "UPDATE hub.uploads SET state='RECONCILIATION_REQUIRED' WHERE id=$1",
            [id],
          ),
        );
        fail(422, "INTEGRITY", "文件完整性检查失败，已隔离。");
      }
      const s = u.spec,
        inspection = inspectAssetFile({
          filename: s.filename,
          declaredMime: s.mime,
          prefix,
        }),
        preview = {
          mime: inspection.format?.mime ?? "application/octet-stream",
          state: inspection.status === "matched" ? "ACTIVE" : "QUARANTINED",
        };
      let delivery:
        Awaited<ReturnType<typeof validateDeliveryFile>> | undefined;
      let office = { accepted: false, text: "" };
      if (artifactId) {
        try {
          delivery = await validateDeliveryFile({
            filename: s.filename,
            declaredMime: s.mime,
            expectedSize: s.size,
            expectedSha256: s.sha256,
            open: async () => {
              const stored = await this.store.get({
                key: u.object_key,
                versionId: version,
                signal: AbortSignal.timeout(120000),
              });
              if (
                stored.versionId !== version ||
                stored.contentLength !== s.size ||
                stored.sha256 !== s.sha256
              ) {
                stored.body.destroy();
                fail(503, "UNVERIFIED_VERSION", "对象版本不一致，暂不归档。");
              }
              return stored.body;
            },
          });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("DELIVERY_"))
            fail(422, "DELIVERY_INVALID", "候选产物校验失败，无法归档。");
          throw error;
        }
        if (delivery.status !== "ACTIVE")
          fail(
            422,
            "DELIVERY_QUARANTINED",
            "候选产物未通过安全检查，无法归档。",
          );
        preview.mime = delivery.mime;
        preview.state = delivery.status;
        if (delivery.officeText !== undefined)
          office = { accepted: true, text: delivery.officeText };
      } else {
        office = await inspectOffice(
          s.filename,
          inspection.reason,
          size,
          async () =>
            (
              await this.store.get({
                key: u.object_key,
                versionId: version,
                signal: AbortSignal.timeout(16000),
              })
            ).body,
        );
        if (office.accepted) preview.state = "ACTIVE";
      }
      try {
        return await this.db.asUser(owner, async (c) => {
          if (artifactId) {
            const previous = (
              await c.query("SELECT hub.sched_archive_gate($1,$2) receipt", [
                artifactId,
                id,
              ])
            ).rows[0].receipt;
            if (previous) return previous;
          }
          await this.allowed(c, s, owner);
          const aid = s.assetId ?? randomUUID(),
            vid = randomUUID(),
            seq = s.expectedRevision + 1;
          if (s.assetId) {
            const old = (
              await c.query("SELECT rights FROM hub.assets WHERE id=$1", [aid])
            ).rows[0];
            if (old.rights !== s.rights)
              fail(
                409,
                "RIGHTS_CHANGED",
                "新版授权范围不同，请作为独立资产导入。",
              );
          }
          if (!s.assetId)
            await c.query(
              "INSERT INTO hub.assets(id,owner_id,space,name,category,subject,exam_year,tags,source_type,source_ref,rights) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
              [
                aid,
                owner,
                s.space,
                s.name,
                s.category,
                s.subject,
                s.year,
                s.tags,
                s.sourceType,
                s.sourceRef,
                s.rights,
              ],
            );
          await c.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,2))",
            [owner + s.space + s.sha256],
          );
          // Reuse only in the original unconstrained storage mode. A matching
          // digest alone cannot attest a previous object's prefix or KMS key.
          const reusable = artifactId || this.store.keyPrefix || this.store.kmsKeyId
            ? undefined
            : (
                await c.query(
                  "SELECT v.storage_key,v.store_version FROM hub.versions v JOIN hub.assets a ON v.asset_id=a.id WHERE a.owner_id=$1 AND a.space=$2 AND a.deleted_at IS NULL AND v.sha256=$3 AND v.size_bytes=$4 AND v.storage_bucket=$5 AND NOT EXISTS(SELECT 1 FROM hub.uploads u JOIN hub.checks h ON h.upload_id=u.id WHERE u.result_id=v.id AND h.outcome IN ('OBJECT_MISSING','INTEGRITY')) LIMIT 1",
                  [owner, s.space, s.sha256, size, this.store.bucket],
                )
              ).rows[0];
          await c.query(
            "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state,storage_bucket) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
            [
              vid,
              aid,
              seq,
              s.filename,
              preview.mime,
              size,
              s.sha256,
              reusable?.storage_key ?? u.object_key,
              reusable?.store_version ?? version,
              preview.state,
              this.store.bucket,
            ],
          );
          await c.query(
            "INSERT INTO hub.version_sources(version_id,owner_id,source_type,source_ref,rights,scope,origin_kind) VALUES($1,$2,$3,$4,$5,$6,$7)",
            [
              vid,
              owner,
              s.sourceType,
              s.sourceRef,
              s.rights,
              {
                examSystem: "CN_CPA",
                stage: s.stage,
                paper: s.paper,
                syllabusVersion: s.syllabusVersion,
                subject: s.subject,
                year: s.year,
              },
              s.sourceType === "ai"
                ? "ai"
                : s.sourceVersions.length
                  ? "derived"
                  : "original",
            ],
          );
          await c.query(
            "INSERT INTO hub.processing_records(version_id,owner_id,operation,state,reason) VALUES($1,$2,'inspect-v1',$3,$4)",
            [
              vid,
              owner,
              preview.state,
              delivery?.reason ??
                (office.accepted ? "sandbox-ooxml" : inspection.reason),
            ],
          );
          if (office.accepted)
            await c.query("INSERT INTO hub.previews VALUES($1,$2,$3)", [
              vid,
              owner,
              sealPreview(
                Buffer.from(process.env.OBJECT_ENCRYPTION_KEY!, "hex"),
                vid,
                office.text || "未提取到可显示的文字。",
              ),
            ]);
          for (const t of new Set(s.tags))
            await c.query(
              "INSERT INTO hub.asset_tag_links VALUES($1,$2) ON CONFLICT DO NOTHING",
              [aid, t],
            );
          for (const k of new Set(s.knowledgeRefs))
            await c.query(
              "INSERT INTO hub.relations VALUES($1,'knowledge',$2)",
              [vid, k],
            );
          for (const k of new Set(s.sourceVersions)) {
            if (
              !(
                await c.query(
                  "SELECT v.id FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE v.id=$1 AND a.owner_id=$2 AND a.space=$3 AND a.deleted_at IS NULL",
                  [k, owner, s.space],
                )
              ).rowCount
            )
              fail(403, "SOURCE_SCOPE", "来源版本不可访问。");
            await c.query(
              "INSERT INTO hub.relations VALUES($1,'source_version',$2)",
              [vid, k],
            );
          }
          await c.query(
            "UPDATE hub.assets SET revision=$2,updated_at=now() WHERE id=$1",
            [aid, seq],
          );
          await c.query(
            "UPDATE hub.uploads SET result_id=$2,state='ACTIVE',redundant_version=$3 WHERE id=$1",
            [id, vid, reusable ? version : null],
          );
          await c.query(
            "INSERT INTO hub.audit(owner_id,asset_id,version_id,action) VALUES($1,$2,$3,'import')",
            [owner, aid, vid],
          );
          if (artifactId)
            return (
              await c.query(
                "SELECT hub.sched_archive_commit($1,$2,$3,$4) receipt",
                [artifactId, id, aid, vid],
              )
            ).rows[0].receipt;
          return {
            assetId: aid,
            versionId: vid,
            state: preview.state,
            duplicate: Boolean(reusable),
          };
        });
      } catch (e) {
        if (
          e instanceof HttpException &&
          [403, 404, 409].includes(e.getStatus())
        )
          await this.db.asUser(owner, (c) =>
            c.query(
              "UPDATE hub.uploads SET state='CONFLICT_STORED' WHERE id=$1 AND result_id IS NULL",
              [id],
            ),
          );
        throw e;
      }
    });
  }
}
