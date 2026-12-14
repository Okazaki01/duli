import { DatabaseSync, backup } from "node:sqlite";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  copyFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { resolve, join, dirname } from "node:path";
import { randomUUID } from "node:crypto";

export async function migrateLegacy(sourceDir: string, targetDir: string) {
  const source = resolve(sourceDir),
    target = resolve(targetDir);
  if (source === target) throw new Error("SOURCE_AND_TARGET_MATCH");
  if (existsSync(join(target, "study.db"))) return false;
  if (!existsSync(join(source, "study.db"))) return false;
  if (existsSync(target) && readdirSync(target).length)
    throw new Error("MIGRATION_TARGET_NOT_EMPTY");
  mkdirSync(dirname(target), { recursive: true });
  const staging = join(dirname(target), ".migration-" + randomUUID());
  mkdirSync(staging);
  try {
    const original = new DatabaseSync(join(source, "study.db"), {
      readOnly: true,
    });
    try {
      const providers = original
        .prepare(
          "SELECT value FROM records WHERE namespace='model_gateway.providers'",
        )
        .all();
      if (
        providers.some((row) => JSON.parse(String(row.value)).encryptedKey) &&
        !existsSync(join(source, "vault.dpapi")) &&
        !existsSync(join(source, "vault.key"))
      )
        throw new Error("LEGACY_VAULT_REQUIRED");
      await backup(original, join(staging, "study.db"));
    } finally {
      original.close();
    }
    const check = new DatabaseSync(join(staging, "study.db"), {
      readOnly: true,
    });
    try {
      if (check.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
        throw new Error("MIGRATION_CHECK_FAILED");
    } finally {
      check.close();
    }
    for (const name of ["vault.dpapi", "vault.key"])
      if (existsSync(join(source, name)))
        copyFileSync(join(source, name), join(staging, name));
    writeFileSync(
      join(staging, "migration.json"),
      JSON.stringify({
        format: 1,
        migratedAt: new Date().toISOString(),
        sourceKind: "legacy-local",
        sourcePreserved: true,
      }),
    );
    if (existsSync(target)) rmdirSync(target);
    renameSync(staging, target);
    return true;
  } catch (error) {
    if (
      dirname(resolve(staging)) === dirname(target) &&
      staging.includes(".migration-")
    )
      rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
