import {preserveLiveScheduler} from './preserve-live-scheduler.mjs';
import { createServer } from "node:net";
import { once } from "node:events";
import { DatabaseSync, backup } from "node:sqlite";
import {
  createHash,
  createHmac,
  randomUUID,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  hkdfSync,
  timingSafeEqual,
} from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  copyFile,
  lstat,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { join, resolve, dirname, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { loadVaultKey } from "../apps/zhiheng/server/vault.ts";
// Offline operator utility. Never operates on an implicit data directory.
const [mode, rootArg, archiveArg, confirm] = process.argv.slice(2);
if (
  !["snapshot", "recover", "resume"].includes(mode) ||
  !isAbsolute(rootArg ?? "") ||
  !isAbsolute(archiveArg ?? "")
)
  throw Error(
    "usage: snapshot|recover <absolute hub directory> <absolute archive directory> [--apply]",
  );
const root = resolve(rootArg),
  archive = resolve(archiveArg),
  data = dirname(root);
const inside = (x, y) => {
  const p = relative(x, y);
  return !p || (!p.startsWith("..") && !isAbsolute(p));
};
if (
  inside(root, archive) ||
  inside(archive, root) ||
  (mode !== "resume" && (await realpath(root)) !== root)
)
  throw Error("OVERLAPPING_OR_REDIRECTED_ROOT");
if (!process.env.CPA_VAULT_KEY)
  await lstat(
    join(data, process.platform === "win32" ? "vault.dpapi" : "vault.key"),
  );
const key = Buffer.from(
  hkdfSync(
    "sha256",
    loadVaultKey(data),
    "DULI-AssetCenter-snapshot",
    "catalog and manifest",
    32,
  ),
);
const tag = createHash("sha256")
    .update(root.toLowerCase())
    .digest("hex")
    .slice(0, 32),
  endpoint =
    process.platform === "win32"
      ? "\\\\.\\pipe\\duli-hub-" + tag
      : join(tmpdir(), "duli-hub-" + tag + ".sock");
const lock = createServer((s) => s.destroy());
const ready = once(lock, "listening");
lock.listen(endpoint);
await ready;
const hash = (b) => createHash("sha256").update(b).digest("hex");
const mac = (s) => createHmac("sha256", key).update(s).digest("hex");
const fresh = async (p) => {
  try {
    await lstat(p);
    throw Error("DESTINATION_EXISTS");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
};
const safe = async (p) => {
  if (
    (await realpath(p)).toLowerCase() !== resolve(p).toLowerCase() ||
    !(await lstat(p)).isFile()
  )
    throw Error("UNSAFE_FILE");
};
const refs = (db) =>
  db
    .prepare(
      "SELECT DISTINCT object_id,size_bytes FROM versions WHERE asset_id NOT IN(SELECT asset_id FROM retention) ORDER BY object_id",
    )
    .all()
    .flatMap((r) =>
      Array.from(
        { length: Math.ceil(r.size_bytes / (8 * 1024 ** 2)) },
        (_, i) => {
          if (!/^[a-f0-9-]{36}$/.test(r.object_id))
            throw Error("INVALID_OBJECT_ID");
          return r.object_id + "-" + (i + 1) + ".bin";
        },
      ),
    );
const owner = (db) => db.prepare("SELECT v FROM meta WHERE k='owner'").get()?.v;
const intent = root + ".restore-intent.json";
const exists = async (p) => {
  try {
    await lstat(p);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
};
let db, rest;
try {
  if (mode === "resume") {
    await safe(intent);
    const j = JSON.parse(await readFile(intent, "utf8"));
    if (j.tag !== mac(j.recovery) || !/^[a-f0-9-]{36}$/.test(j.recovery))
      throw Error("INVALID_ACTIVATION_INTENT");
    const old = join(data, "hub-before-recovery-" + j.recovery);
    if (!(await exists(root))) {
      if (!(await exists(old))) throw Error("NO_VERIFIED_PREVIOUS_ROOT");
      const test = new DatabaseSync(join(old, "hub.db"), { readOnly: true });
      try {
        if (test.prepare("PRAGMA quick_check").get().quick_check !== "ok")
          throw Error("PREVIOUS_DATABASE_CORRUPT");
      } finally {
        test.close();
      }
      await rename(old, root);
    }
    await safe(join(root, "hub.db"));
    const test = new DatabaseSync(join(root, "hub.db"), { readOnly: true });
    try {
      if (
        test.prepare("PRAGMA quick_check").get().quick_check !== "ok" ||
        ((await exists(old)) &&
          test.prepare("SELECT v FROM meta WHERE k='recoveryGeneration'").get()
            ?.v !== j.recovery)
      )
        throw Error("UNVERIFIED_ACTIVE_AUTHORITY");
    } finally {
      test.close();
    }
    await unlink(intent);
    console.log("Activation reconciled; verified authority available");
  } else {
    if (await exists(intent))
      throw Error("RESUME_INTERRUPTED_ACTIVATION_FIRST");
    await safe(join(root, "hub.db"));
    db = new DatabaseSync(join(root, "hub.db"), { readOnly: true });
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok")
      throw Error("LIVE_AUTHORITY_UNVERIFIED");
    if (mode === "snapshot") {
      await fresh(archive);
      await mkdir(archive);
      await mkdir(join(archive, "objects"));
      const tmp = join(root, ".snapshot-catalog-" + randomUUID() + ".tmp");
      try {
        await backup(db, tmp);
        const input = await readFile(tmp),
          iv = randomBytes(12),
          cipher = createCipheriv("aes-256-gcm", key, iv);
        const body = Buffer.concat([
          iv,
          cipher.update(input),
          cipher.final(),
          cipher.getAuthTag(),
        ]);
        await writeFile(join(archive, "catalog.aes"), body, { flag: "wx" });
        const files = [];
        for (const name of refs(db)) {
          const p = join(root, "objects", name);
          await safe(p);
          const bytes = await readFile(p);
          await writeFile(join(archive, "objects", name), bytes, {
            flag: "wx",
          });
          files.push({ name, sha256: hash(bytes) });
        }
        const bodyText = JSON.stringify({
          version: 1,
          owner: owner(db),
          highWater: db.prepare("SELECT coalesce(max(id),0) n FROM audit").get()
            .n,
          catalogHash: hash(body),
          files,
        });
        await writeFile(
          join(archive, "manifest.json"),
          JSON.stringify({ body: bodyText, hmac: mac(bodyText) }),
          { flag: "wx" },
        );
        console.log("Snapshot complete:", files.length, "encrypted blocks");
      } finally {
        await unlink(tmp).catch(() => {});
      }
    } else {
      // No fresh authority => refuse to unlock; no recovery of remote grants from a laptop backup.
      await safe(join(archive, "manifest.json"));
      const wrap = JSON.parse(
        await readFile(join(archive, "manifest.json"), "utf8"),
      );
      if (wrap.hmac !== mac(wrap.body)) throw Error("INVALID_MANIFEST");
      const m = JSON.parse(wrap.body);
      if (
        m.version !== 1 ||
        m.owner !== owner(db) ||
        Number(db.prepare("SELECT coalesce(max(id),0) n FROM audit").get().n) <
          m.highWater
      )
        throw Error("SECURITY_HIGH_WATER_UNAVAILABLE");
      const recovery = randomUUID(),
        stage = join(data, "hub-recovery-" + recovery);
      await fresh(stage);
      await mkdir(stage);
      await mkdir(join(stage, "objects"));
      await safe(join(archive, "catalog.aes"));
      const b = await readFile(join(archive, "catalog.aes"));
      if (hash(b) !== m.catalogHash) throw Error("CATALOG_HASH");
      const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(-16));
      await writeFile(
        join(stage, "hub.db"),
        Buffer.concat([d.update(b.subarray(12, -16)), d.final()]),
        { flag: "wx" },
      );
      rest = new DatabaseSync(join(stage, "hub.db"));
      if (
        rest.prepare("PRAGMA quick_check").get().quick_check !== "ok" ||
        owner(rest) !== m.owner
      )
        throw Error("DAMAGED_CATALOG");
      const expected = new Set(refs(rest));
      if (expected.size !== m.files.length)
        throw Error("OBJECT_MANIFEST_MISMATCH");
      for (const f of m.files) {
        if (!expected.delete(f.name)) throw Error("UNSAFE_OBJECT_NAME");
        const p = join(archive, "objects", f.name);
        await safe(p);
        const bytes = await readFile(p);
        if (hash(bytes) !== f.sha256) throw Error("OBJECT_HASH");
        await writeFile(join(stage, "objects", f.name), bytes, { flag: "wx" });
      }
      // Never replace an authority that has gained versions after this snapshot.
      const live = db
        .prepare(
          "SELECT id,revision,deleted_at,rights,favorite,seen_at FROM assets",
        )
        .all();
      for (const r of live) {
        const a = rest
          .prepare("SELECT revision,rights,favorite FROM assets WHERE id=?")
          .get(r.id);
        if (
          !a ||
          a.revision !== r.revision ||
          a.rights !== r.rights ||
          a.favorite !== r.favorite
        )
          throw Error("NEWER_ASSET_OR_RIGHTS_REQUIRES_MERGE");
      }
      rest.exec("BEGIN IMMEDIATE");
      try {
        preserveLiveScheduler(db,rest);
        for (const r of db
          .prepare("SELECT asset_id,state FROM retention")
          .iterate())
          rest
            .prepare("INSERT OR REPLACE INTO retention VALUES(?,?)")
            .run(r.asset_id, r.state);
        for (const a of live)
          rest
            .prepare("UPDATE assets SET seen_at=? WHERE id=?")
            .run(a.seen_at, a.id);
        for (const ref of db.prepare("SELECT * FROM refs").iterate())
          rest
            .prepare("INSERT OR IGNORE INTO refs(id,version_id) VALUES(?,?)")
            .run(ref.id, ref.version_id);
        for (const a of rest.prepare("SELECT id FROM assets").all()) {
          const now = db
            .prepare("SELECT deleted_at FROM assets WHERE id=?")
            .get(a.id);
          rest
            .prepare("UPDATE assets SET deleted_at=? WHERE id=?")
            .run(now ? now.deleted_at : new Date().toISOString(), a.id);
        }
        rest
          .prepare(
            "UPDATE imports SET state='CANCELLED',parts='{}' WHERE state<>'ACTIVE'",
          )
          .run();
        rest
          .prepare("INSERT OR REPLACE INTO meta VALUES('recoveryGeneration',?)")
          .run(recovery);
        // Copy append-only security/audit facts from the current authority, not the stale archive.
        for (const e of db
          .prepare("SELECT * FROM audit WHERE id>? ORDER BY id")
          .iterate(m.highWater))
          rest
            .prepare(
              "INSERT INTO audit(id,asset_id,version_id,action,at) VALUES(?,?,?,?,?)",
            )
            .run(e.id, e.asset_id, e.version_id, e.action, e.at);
        rest.exec("COMMIT;PRAGMA wal_checkpoint(TRUNCATE)");
      } catch (e) {
        rest.exec("ROLLBACK");
        throw e;
      }
      const retainedBlocks = new Set(refs(rest));
      for (const f of m.files)
        if (!retainedBlocks.has(f.name))
          await unlink(join(stage, "objects", f.name));
      rest.close();
      rest = null;
      db.close();
      db = null;
      if (confirm === "--apply") {
        const preserved = join(data, "hub-before-recovery-" + recovery);
        await writeFile(
          intent,
          JSON.stringify({ recovery, tag: mac(recovery) }),
          { flag: "wx", flush: true, mode: 0o600 },
        );
        await rename(root, preserved);
        try {
          await rename(stage, root);
        } catch (e) {
          await rename(preserved, root);
          await unlink(intent);
          throw e;
        }
        await unlink(intent);
        console.log(
          "Recovered; previous authority directory retained:",
          preserved,
        );
      } else console.log("Verified staging only; live data unchanged:", stage);
    }
  }
} finally {
  rest?.close();
  db?.close();
  await new Promise((r) => lock.close(r));
}
