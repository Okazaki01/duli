import type { DatabaseSync } from "node:sqlite";
import { opendir, lstat, statfs } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Scheduler } from "../../../../../packages/scheduler/src/engine";
import { collectDiagnosticReport } from "../../../../../packages/scheduler/src/diagnostic-report";

export async function localDiagnosticReport(
  db: DatabaseSync,
  root: string,
  engine: () => Scheduler,
) {
  let automaticSnapshots: number | null = 0;
  try {
    let scanned = 0;
    for await (const entry of await opendir(root)) {
      if (++scanned > 10000) {
        automaticSnapshots = null;
        break;
      }
      if (entry.isFile() && /^pre-[a-z0-9-]+\.db$/.test(entry.name))
        automaticSnapshots!++;
    }
  } catch {
    automaticSnapshots = null;
  }
  let diskFreeBytes: number | null = null;
  try {
    const fs = await statfs(root);
    diskFreeBytes = Number(fs.bavail) * Number(fs.bsize);
  } catch {}
  const memory = process.memoryUsage(),
    cpu = process.cpuUsage();
  const schema = Number(
    db.prepare("PRAGMA user_version").get()?.user_version ?? 0,
  );
  const owner = String(
    db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v,
  );
  return collectDiagnosticReport({
    space: "local",
    snapshot: async () => {
      if (schema < 7) throw Error("TASK_CENTER_NOT_ENABLED");
      return engine().observability.snapshot(owner);
    },
    probes: [
      {
        id: "database",
        run: async () => {
          db.prepare("SELECT 1").get();
        },
      },
      {
        id: "local-object-store",
        run: async () => {
          const file = await lstat(join(root, "objects"));
          if (!file.isDirectory() || file.isSymbolicLink())
            throw Error("LOCAL_STORE_UNAVAILABLE");
        },
      },
      { id: "s3", absent: "NOT_APPLICABLE", code: "LOCAL_STORAGE_MODE" },
      { id: "kms", absent: "NOT_ASSESSED", code: "REMOTE_SERVICE_ONLY" },
      { id: "krs", absent: "NOT_ASSESSED", code: "REMOTE_SERVICE_ONLY" },
    ],
    resources: {
      scope: "current-local-service",
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000,
      uptimeSeconds: process.uptime(),
      diskFreeBytes,
    },
    backup: {
      schemaVersion: schema,
      recoveryBlocked: existsSync(root + ".restore-intent.json"),
      automaticSnapshots,
      mode: "offline-encrypted-tool",
    },
  });
}
