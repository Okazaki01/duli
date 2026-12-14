import {isProtectedVersion} from "../../../../../packages/revocable/local-store";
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
interface CatalogPorts {
  db: DatabaseSync;
  row(id: string): Asset;
  purge(id: string): Promise<void>;
  record(id: string, action: string, vid?: string): void;
  tx<T>(f: () => T): T;
  plain(id: string, n: number): Promise<Buffer>;
}
export async function handleCatalog(
  ctx: CatalogPorts,
  req: LocalCall,
): Promise<LocalResponse> {
  const u = new URL(req.url, "http://local"),
    [route, id, action] = u.pathname.split("/").filter(Boolean),
    m = req.method;
  if (route === "assets" && !id && m === "GET") {
    const q = u.searchParams,
      cond = [
        "(a.deleted_at IS NOT NULL)=?",
        "a.id NOT IN(SELECT asset_id FROM retention)",
      ],
      args: (string | number)[] = [q.get("view") === "trash" ? 1 : 0];
    if (q.get("view") === "recent") cond.push("seen_at IS NOT NULL");
    if (q.get("view") === "favorites") cond.push("favorite=1");
    for (const [key, col] of Object.entries({
      category: "category",
      subject: "subject",
      year: "exam_year",
      source: "source_type",
      review: "review",
      state: "v.state",
    })) {
      const val = q.get(key);
      if (val) {
        cond.push(
          key === "category" && val === "ai"
            ? "(category=? OR source_type='ai')"
            : col + "=?",
        );
        args.push(val);
      }
    }
    if (q.get("q")) {
      cond.push("instr(lower(a.name),lower(?))>0");
      args.push(q.get("q")!);
    }
    if (q.get("tag")) {
      cond.push(
        "EXISTS(SELECT 1 FROM tags t WHERE t.asset_id=a.id AND t.tag=?)",
      );
      args.push(q.get("tag")!);
    }
    if (q.get("since")) {
      cond.push("a.created_at>=?");
      args.push(q.get("since")!);
    }
    const order =
      q.get("view") === "recent"
        ? "seen_at DESC"
        : q.get("sort") === "name"
          ? "name"
          : q.get("sort") === "created"
            ? "a.created_at DESC"
            : "updated_at DESC";
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(1000000)
      .parse(q.get("offset") ?? 0);
    const rows = ctx.db
      .prepare(
        "SELECT a.*,v.state,v.id AS version_id,'private' AS space FROM assets a JOIN versions v ON v.asset_id=a.id AND v.seq=a.revision WHERE " +
          cond.join(" AND ") +
          " ORDER BY " +
          order +
          ",a.id LIMIT 41 OFFSET ?",
      )
      .all(...args, offset);
    return {
      json: {
        items: rows.slice(0, 40),
        next: rows.length > 40 ? offset + 40 : null,
      },
    };
  }
  if (route === "assets" && id) {
    const a = ctx.row(id);
    if (action === "purge" && m === "POST") {
      await ctx.purge(id);
      return { json: { ok: true } };
    }
    if (ctx.db.prepare("SELECT 1 FROM retention WHERE asset_id=?").get(id))
      bad(410, "PURGED", "资源已过保留期。");
    if (action === "restore" && m === "POST") {
      ctx.tx(() => {
        ctx.db.prepare("UPDATE assets SET deleted_at=NULL WHERE id=?").run(id);
        ctx.record(id, "restore");
      });
      return { json: { ok: true } };
    }
    if (a.deleted_at) bad(404, "NOT_FOUND", "资料已移入回收站。");
    if (!action && m === "GET") {
      ctx.db
        .prepare("UPDATE assets SET seen_at=? WHERE id=?")
        .run(new Date().toISOString(), id);
      return {
        json: {
          asset: {
            ...a,
            space: "private",
            tags: ctx.db
              .prepare("SELECT tag FROM tags WHERE asset_id=?")
              .all(id)
              .map((x) => x.tag),
          },
          versions: ctx.db
            .prepare(
              "SELECT id,seq,filename,mime,size_bytes,sha256,state,created_at,source_ref FROM versions WHERE asset_id=? ORDER BY seq DESC",
            )
            .all(id),
          processing: ctx.db
            .prepare(
              "SELECT p.* FROM processing p JOIN versions v ON p.version_id=v.id WHERE v.asset_id=? ORDER BY p.at DESC LIMIT 50",
            )
            .all(id),
          relations: ctx.db
            .prepare(
              "SELECT r.* FROM relations r JOIN versions v ON r.version_id=v.id WHERE v.asset_id=?",
            )
            .all(id),
          history: ctx.db
            .prepare(
              "SELECT at,action FROM audit WHERE asset_id=? ORDER BY id DESC LIMIT 50",
            )
            .all(id),
        },
      };
    }
    if (m === "POST" && action === "trash") {
      ctx.tx(() => {
        ctx.db
          .prepare("UPDATE assets SET deleted_at=? WHERE id=?")
          .run(new Date().toISOString(), id);
        ctx.record(id, "trash");
      });
      return { json: { ok: true } };
    }
    if (m === "POST" && action === "favorite") {
      const { on } = z.object({ on: z.boolean() }).parse(req.json);
      ctx.db
        .prepare("UPDATE assets SET favorite=? WHERE id=?")
        .run(on ? 1 : 0, id);
      return { json: { ok: true } };
    }
  }
  if (route === "references" && id && m === "GET") {
    const row = ctx.db
      .prepare(
        "SELECT r.id reference_id,v.id version_id,a.id asset_id,a.name,v.sha256,v.source_ref FROM refs r JOIN versions v ON v.id=r.version_id JOIN assets a ON a.id=v.asset_id WHERE r.id=? AND a.deleted_at IS NULL AND v.state='ACTIVE'",
      )
      .get(uid(id));
    if (!row) bad(410, "REFERENCE_UNAVAILABLE", "引用已失效。");
    return { json: row };
  }
  if (route === "references" && m === "POST") {
    const refs = z
      .object({
        items: z
          .array(
            z.object({
              assetId: z.string().uuid(),
              versionId: z.string().uuid().optional(),
            }),
          )
          .min(1)
          .max(50),
      })
      .parse(req.json);
    return ctx.tx(() => ({
      json: {
        items: refs.items.map((x) => {
          const row = ctx.db
            .prepare(
              "SELECT a.id,v.id version_id,a.name,v.source_ref,v.sha256 FROM assets a JOIN versions v ON v.asset_id=a.id WHERE a.deleted_at IS NULL AND a.id=? AND (v.id=? OR (? IS NULL AND v.seq=a.revision)) AND v.state='ACTIVE'",
            )
            .get(x.assetId, x.versionId ?? null, x.versionId ?? null);
          if (!row) bad(410, "REFERENCE_UNAVAILABLE", "引用已失效。");
          ctx.db
            .prepare("INSERT OR IGNORE INTO refs VALUES(?,?)")
            .run(randomUUID(), row.version_id);
          return {
            ...row,
            reference_id: ctx.db
              .prepare("SELECT id FROM refs WHERE version_id=?")
              .get(row.version_id)?.id,
            authority_id: ctx.db
              .prepare("SELECT v FROM meta WHERE k='owner'")
              .get()?.v,
          };
        }),
      },
    }));
  }
  if (route === "versions" && (action === "read" || action === "availability") && m === "GET") {
    if(isProtectedVersion(ctx.db,uid(id)))bad(403,"PROTECTED_RUNTIME_REQUIRED","受保护资料须在 Windows 受信查看器打开。");
    const v = ctx.db
      .prepare(
        "SELECT v.* FROM versions v JOIN assets a ON v.asset_id=a.id WHERE v.id=? AND a.deleted_at IS NULL AND v.state='ACTIVE'",
      )
      .get(uid(id)) as unknown as Version | undefined;
    if (!v) bad(404, "NOT_FOUND", "资料不可用。");
    if (
      ctx.db
        .prepare("SELECT 1 FROM integrity WHERE version_id=? AND outcome<>'OK'")
        .get(v.id)
    )
      bad(422, "CORRUPT", "资料未通过完整性检查。");
    if(action==='availability')return {json:{size:v.size_bytes,mime:v.mime,filename:v.filename,assetId:v.asset_id,versionId:v.id,sha256:v.sha256}};
    const no = z.coerce
      .number()
      .int()
      .min(0)
      .max(64)
      .parse(u.searchParams.get("part") ?? 0);
    if (!no) {
      ctx.record(v.asset_id, "download", v.id);
      return {
        json: { size: v.size_bytes, mime: v.mime, filename: v.filename },
      };
    }
    return { bytes: await ctx.plain(v.object_id, no) };
  }
  bad(404, "NOT_FOUND", "操作不存在。");
}
