import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { LocalCoordinator } from "../apps/zhiheng/server/modules/assets/coordinator.ts";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";

// Run with: node --import tsx --test tests/p12-recovery.mjs
// All credentials and contents below are synthetic and local to this fixture.
const master = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const script = resolve("scripts/hub-backup.mjs");
const evidenceBase = resolve("work/tasks/duli-p12/recovery-evidence");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function command(log, mode, root, archive, apply = false) {
  assert.ok(isAbsolute(root) && isAbsolute(archive));
  const args = ["--import", "tsx", script, mode, root, archive, ...(apply ? ["--apply"] : [])];
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, CPA_VAULT_KEY: master.toString("base64") },
  });
  const item = {
    mode, root, archive, apply, exitCode: result.status, signal: result.signal,
    stdout: result.stdout ?? "", stderr: result.stderr ?? "",
    processError: result.error?.code ?? null,
  };
  log.push(item);
  assert.notEqual(result.error?.code, "ETIMEDOUT", "backup process must terminate");
  if (result.error) throw result.error;
  return item;
}

async function useCoordinator(root, action) {
  const coordinator = new LocalCoordinator(root, master);
  try {
    await coordinator.call({ method: "GET", url: "/handshake" });
    return await action(coordinator);
  } finally {
    await coordinator.close();
  }
}

async function upload(coordinator, content, options = {}) {
  const bytes = Buffer.from(content, "utf8");
  const json = {
    operationId: randomUUID(),
    filename: "fixture.txt",
    name: options.name ?? "synthetic recovery fixture",
    size: bytes.length,
    sha256: digest(bytes),
    mime: "text/plain",
    category: "document",
    sourceType: "private",
    ...(options.assetId ? { assetId: options.assetId, expectedRevision: options.expectedRevision } : {}),
  };
  const started = (await coordinator.call({ method: "POST", url: "/imports", json })).json;
  await coordinator.call({ method: "PUT", url: "/imports/" + started.id + "/parts/1", bytes });
  const saved = (await coordinator.call({ method: "POST", url: "/imports/" + started.id + "/finish", json: {} })).json;
  assert.equal(saved.state, "ACTIVE");
  return saved;
}

async function authorityState(root) {
  const db = new DatabaseSync(join(root, "hub.db"), { readOnly: true });
  let tables;
  try {
    tables = Object.fromEntries(
      ["meta", "assets", "versions", "imports", "audit", "tags", "relations", "refs"]
        .map((name) => [name, db.prepare("SELECT * FROM " + name + " ORDER BY rowid").all()]),
    );
  } finally {
    db.close();
  }
  const objects = {};
  for (const name of (await readdir(join(root, "objects"))).sort()) {
    objects[name] = digest(await readFile(join(root, "objects", name)));
  }
  return { tables, objects, catalogHash: digest(await readFile(join(root, "hub.db"))) };
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function killBetweenRenames(log, root, archive, preload) {
  const child = spawn(process.execPath, [
    "--import", pathToFileURL(preload).href, "--import", "tsx",
    script, "recover", root, archive, "--apply",
  ], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, CPA_VAULT_KEY: master.toString("base64"), P12_TEST_RECOVERY_ROOT: root },
  });
  let stdout = "", stderr = "", timer;
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((done) => child.once("close", (code, signal) => done({ code, signal })));
  const marker = new Promise((done, reject) => {
    child.on("message", (message) => {
      if (message?.event === "first-rename-complete") done(message);
    });
    child.once("error", reject);
  });
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("recovery did not reach the first rename")), 15000);
  });
  let observation;
  try {
    const message = await Promise.race([
      marker,
      exited.then(({ code, signal }) => { throw new Error("recovery exited before marker: " + code + "/" + signal); }),
      timeout,
    ]);
    assert.equal(message.root, root);
    assert.equal(dirname(message.preserved), dirname(root));
    assert.match(basename(message.preserved), /^hub-before-recovery-[a-f0-9-]{36}$/);
    const intent = JSON.parse(await readFile(root + ".restore-intent.json", "utf8"));
    assert.equal(basename(message.preserved), "hub-before-recovery-" + intent.recovery);
    assert.equal(await exists(root), false, "original root must already have been moved");
    assert.equal(await exists(join(message.preserved, "hub.db")), true, "prior database must be present");
    assert.equal(await exists(join(dirname(root), "hub-recovery-" + intent.recovery, "hub.db")), true, "staged database must exist");

    // Only this test-owned child is terminated; the preload has already
    // confirmed that the first rename completed and has not started the next.
    assert.equal(child.kill("SIGKILL"), true);
    const result = await exited;
    assert.ok(result.signal === "SIGKILL" || (process.platform === "win32" && result.code !== 0));
    observation = {
      mode: "recover", root, archive, injected: "SIGKILL after old root rename",
      marker: message, exitCode: result.code, signal: result.signal, stdout, stderr,
    };
    log.push(observation);
    return observation;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    if (!observation) log.push({ mode: "recover", root, archive, injected: "SIGKILL cleanup", stdout, stderr });
  }
}

test("offline recovery retains security state and refuses stale or incomplete backups", { timeout: 90000 }, async (t) => {
  const run = join(evidenceBase, "run-" + randomUUID());
  const main = join(run, "tombstone");
  const root = join(main, "hub");
  const archive = join(main, "snapshot");
  const updateCase = join(run, "updated-version");
  const updateRoot = join(updateCase, "hub");
  const updateArchive = join(updateCase, "snapshot");
  const metadataCase = join(run, "updated-metadata");
  const metadataRoot = join(metadataCase, "hub");
  const metadataArchive = join(metadataCase, "snapshot");
  const commands = [], checks = [], observations = [];
  let completed = false, failure;
  await mkdir(main, { recursive: true });
  await mkdir(updateCase, { recursive: true });
  await mkdir(metadataCase, { recursive: true });
  try {
    const first = await useCoordinator(root, async (coordinator) => {
      const generation = (await coordinator.call({ method: "GET", url: "/handshake" })).json.generation;
      const asset = await upload(coordinator, "第一份合成资料");
      return { generation, ...asset };
    });
    const snapshot = command(commands, "snapshot", root, archive);
    assert.equal(snapshot.exitCode, 0, snapshot.stderr);
    assert.match(snapshot.stdout, /Snapshot complete:/);
    const manifest = JSON.parse(JSON.parse(await readFile(join(archive, "manifest.json"), "utf8")).body);
    assert.ok(manifest.files.length > 0, "fixture snapshot must include an encrypted object");
    checks.push("snapshot created for an actual imported asset");

    await useCoordinator(root, async (coordinator) => {
      const active = command(commands, "recover", root, archive, true);
      assert.notEqual(active.exitCode, 0);
      assert.match(active.stderr, /EADDRINUSE|address already in use/i);
      assert.equal((await coordinator.call({ method: "GET", url: "/handshake" })).json.generation, first.generation);
      await coordinator.call({ method: "POST", url: "/assets/" + first.assetId + "/trash", json: {} });
    });
    const beforeRestore = await authorityState(root);
    assert.ok(beforeRestore.tables.assets.find((item) => item.id === first.assetId)?.deleted_at);
    checks.push("active coordinator denies recovery and remains usable");

    const recovered = command(commands, "recover", root, archive, true);
    assert.equal(recovered.exitCode, 0, recovered.stderr);
    assert.match(recovered.stdout, /Recovered; previous authority directory retained:/);
    await useCoordinator(root, async (coordinator) => {
      const generation = (await coordinator.call({ method: "GET", url: "/handshake" })).json.generation;
      assert.notEqual(generation, first.generation);
      await assert.rejects(
        coordinator.call({
          generation: first.generation, method: "POST",
          url: "/assets/" + first.assetId + "/restore", json: {},
        }),
        (error) => error.code === "STALE_AUTHORITY" && error.status === 409,
      );
      const trash = (await coordinator.call({ generation, method: "GET", url: "/assets?view=trash" })).json.items;
      assert.ok(trash.some((item) => item.id === first.assetId && item.deleted_at));
      const active = (await coordinator.call({ generation, method: "GET", url: "/assets" })).json.items;
      assert.ok(!active.some((item) => item.id === first.assetId));
      await assert.rejects(
        coordinator.call({ generation, method: "GET", url: "/versions/" + first.versionId + "/read" }),
        (error) => error.status === 404,
      );
    });
    const afterRestore = await authorityState(root);
    assert.equal(
      afterRestore.tables.assets.find((item) => item.id === first.assetId).deleted_at,
      beforeRestore.tables.assets.find((item) => item.id === first.assetId).deleted_at,
    );
    assert.ok(afterRestore.tables.audit.some((entry) => entry.asset_id === first.assetId && entry.action === "trash"));
    checks.push("restored deletion tombstone and later audit; rejected old generation");

    // Corrupt an independent copy, never the good snapshot or a user's file.
    const missingArchive = join(main, "snapshot-with-missing-object");
    await cp(archive, missingArchive, { recursive: true, errorOnExist: true });
    const name = manifest.files[0].name;
    assert.match(name, /^[a-f0-9-]{36}-[1-9][0-9]*\.bin$/);
    const missing = join(missingArchive, "objects", name);
    assert.equal(dirname(missing), join(missingArchive, "objects"));
    await unlink(missing);
    const beforeMissing = await authorityState(root);
    const incomplete = command(commands, "recover", root, missingArchive, true);
    assert.notEqual(incomplete.exitCode, 0);
    assert.match(incomplete.stderr, /ENOENT/);
    assert.deepEqual(await authorityState(root), beforeMissing);
    checks.push("missing backup object refused without changing the authority or its objects");

    const added = await useCoordinator(root, (coordinator) => upload(coordinator, "快照之后新增的合成资料", { name: "new fixture" }));
    const beforeAdded = await authorityState(root);
    const staleAfterAdd = command(commands, "recover", root, archive, true);
    assert.notEqual(staleAfterAdd.exitCode, 0);
    assert.match(staleAfterAdd.stderr, /NEWER_ASSET_OR_RIGHTS_REQUIRES_MERGE/);
    assert.deepEqual(await authorityState(root), beforeAdded);
    await useCoordinator(root, async (coordinator) => {
      assert.equal((await coordinator.call({ method: "GET", url: "/assets/" + added.assetId })).json.asset.id, added.assetId);
    });
    checks.push("new asset prevents an older snapshot from replacing current authority");

    const original = await useCoordinator(updateRoot, (coordinator) => upload(coordinator, "第一版资料"));
    const updateSnapshot = command(commands, "snapshot", updateRoot, updateArchive);
    assert.equal(updateSnapshot.exitCode, 0, updateSnapshot.stderr);
    const second = await useCoordinator(updateRoot, (coordinator) => upload(coordinator, "修改后的第二版资料", {
      assetId: original.assetId, expectedRevision: 1,
    }));
    assert.equal(second.assetId, original.assetId);
    assert.notEqual(second.versionId, original.versionId);
    const beforeUpdate = await authorityState(updateRoot);
    assert.equal(beforeUpdate.tables.assets.find((item) => item.id === original.assetId).revision, 2);
    const staleAfterUpdate = command(commands, "recover", updateRoot, updateArchive, true);
    assert.notEqual(staleAfterUpdate.exitCode, 0);
    assert.match(staleAfterUpdate.stderr, /NEWER_ASSET_OR_RIGHTS_REQUIRES_MERGE/);
    assert.deepEqual(await authorityState(updateRoot), beforeUpdate);
    await useCoordinator(updateRoot, async (coordinator) => {
      const detail = (await coordinator.call({ method: "GET", url: "/assets/" + original.assetId })).json;
      assert.equal(detail.asset.revision, 2);
      assert.ok(detail.versions.some((version) => version.id === second.versionId));
    });
    checks.push("updated asset prevents an older snapshot from replacing current authority");

    // Favorite is an actual mutable asset field changed through the public
    // coordinator API; a new immutable version is not created for this edit.
    const metadataAsset = await useCoordinator(metadataRoot, (coordinator) => upload(coordinator, "元数据更新前的资料"));
    const metadataSnapshot = command(commands, "snapshot", metadataRoot, metadataArchive);
    assert.equal(metadataSnapshot.exitCode, 0, metadataSnapshot.stderr);
    await useCoordinator(metadataRoot, async (coordinator) => {
      await coordinator.call({ method: "POST", url: "/assets/" + metadataAsset.assetId + "/favorite", json: { on: true } });
    });
    const beforeMetadata = await authorityState(metadataRoot);
    const favoriteBefore = beforeMetadata.tables.assets.find((item) => item.id === metadataAsset.assetId).favorite;
    assert.equal(favoriteBefore, 1);
    const staleAfterMetadata = command(commands, "recover", metadataRoot, metadataArchive, true);
    const afterMetadata = await authorityState(metadataRoot);
    const favoriteAfter = afterMetadata.tables.assets.find((item) => item.id === metadataAsset.assetId)?.favorite;
    observations.push({
      case: "favorite changed after snapshot",
      exitCode: staleAfterMetadata.exitCode, favoriteBefore, favoriteAfter,
    });
    assert.notEqual(
      staleAfterMetadata.exitCode, 0,
      "recovery must reject an old snapshot after a favorite update (before=" + favoriteBefore + ", after=" + favoriteAfter + ")",
    );
    assert.deepEqual(afterMetadata, beforeMetadata);
    checks.push("updated asset metadata prevents an older snapshot from replacing current authority");
    completed = true;
    for (const check of checks) t.diagnostic(check);
  } catch (error) {
    failure = error instanceof Error ? error.stack : String(error);
    throw error;
  } finally {
    await writeFile(join(run, "results.json"), JSON.stringify({
      status: completed ? "passed" : "failed",
      checkedAt: new Date().toISOString(), checks, observations, failure, commands,
      note: "Synthetic assets and fixed test-only vault key; no personal data.",
    }, null, 2));
  }
});

async function evidenceCase(label, callback) {
  const run = join(evidenceBase, label + "-" + randomUUID());
  const evidence = { run, commands: [], checks: [], observations: [] };
  let completed = false, failure;
  await mkdir(run, { recursive: true });
  try {
    await callback(evidence);
    completed = true;
  } catch (error) {
    failure = error instanceof Error ? error.stack : String(error);
    throw error;
  } finally {
    await writeFile(join(run, "results.json"), JSON.stringify({
      status: completed ? "passed" : "failed", checkedAt: new Date().toISOString(),
      checks: evidence.checks, observations: evidence.observations,
      failure, commands: evidence.commands,
      note: "Synthetic assets and fixed test-only vault key; no personal data.",
    }, null, 2));
  }
}

test("a restore after a tombstoned snapshot survives application of that old snapshot", { timeout: 45000 }, async (t) => {
  await evidenceCase("restore-after-snapshot", async ({ run, commands, checks, observations }) => {
    const root = join(run, "hub"), archive = join(run, "snapshot");
    const content = "这是回收站恢复后的合成资料";
    const item = await useCoordinator(root, async (coordinator) => {
      const saved = await upload(coordinator, content);
      await coordinator.call({ method: "POST", url: "/assets/" + saved.assetId + "/trash", json: {} });
      return saved;
    });
    const trashed = await authorityState(root);
    assert.ok(trashed.tables.assets.find((asset) => asset.id === item.assetId)?.deleted_at);

    const snapshot = command(commands, "snapshot", root, archive);
    assert.equal(snapshot.exitCode, 0, snapshot.stderr);
    await useCoordinator(root, async (coordinator) => {
      await coordinator.call({ method: "POST", url: "/assets/" + item.assetId + "/restore", json: {} });
    });
    const current = await authorityState(root);
    assert.equal(current.tables.assets.find((asset) => asset.id === item.assetId)?.deleted_at, null);
    assert.ok(current.tables.audit.some((entry) => entry.asset_id === item.assetId && entry.action === "restore"));

    const recovered = command(commands, "recover", root, archive, true);
    assert.equal(recovered.exitCode, 0, recovered.stderr);
    const applied = await authorityState(root);
    const deletedAfter = applied.tables.assets.find((asset) => asset.id === item.assetId)?.deleted_at;
    observations.push({ deletedBefore: null, deletedAfter, recoveryExitCode: recovered.exitCode });
    assert.equal(deletedAfter, null, "current authority's later restore must not become an old tombstone");
    assert.ok(applied.tables.audit.some((entry) => entry.asset_id === item.assetId && entry.action === "restore"));
    await useCoordinator(root, async (coordinator) => {
      const detail = (await coordinator.call({ method: "GET", url: "/assets/" + item.assetId })).json;
      assert.equal(detail.asset.deleted_at, null);
      const bytes = (await coordinator.call({
        method: "GET", url: "/versions/" + item.versionId + "/read?part=1",
      })).bytes;
      assert.equal(bytes.toString("utf8"), content);
    });
    checks.push("asset restored after snapshot remains active and its original bytes remain readable");
    t.diagnostic(checks[0]);
  });
});

test("a killed recovery cannot create an empty authority and resume restores the prior database", { timeout: 60000 }, async (t) => {
  await evidenceCase("killed-between-renames", async ({ run, commands, checks, observations }) => {
    const root = join(run, "hub"), archive = join(run, "snapshot");
    const preload = join(run, "test-only-kill-hook.mjs");
    const content = "这是中途退出前的合成资料";
    const original = await useCoordinator(root, (coordinator) => upload(coordinator, content));
    const snapshot = command(commands, "snapshot", root, archive);
    assert.equal(snapshot.exitCode, 0, snapshot.stderr);
    const before = await authorityState(root);

    // Only this child receives the preload. It wraps the real built-in rename,
    // reports after the old directory has actually moved, then pauses forever
    // so the test parent can kill the process before the second rename.
    await writeFile(preload, [
      'import fs from "node:fs/promises";',
      'import { basename, resolve } from "node:path";',
      'import { syncBuiltinESMExports } from "node:module";',
      'const original = fs.rename;',
      'fs.rename = async (source, destination) => {',
      '  const result = await original.call(fs, source, destination);',
      '  const root = resolve(process.env.P12_TEST_RECOVERY_ROOT);',
      '  if (resolve(String(source)).toLowerCase() === root.toLowerCase() && basename(String(destination)).startsWith("hub-before-recovery-")) {',
      '    if (!process.send) throw Error("TEST_IPC_UNAVAILABLE");',
      '    process.send({event: "first-rename-complete", root, preserved: resolve(String(destination))});',
      '    setInterval(() => {}, 1000);',
      '    await new Promise(() => {});',
      '  }',
      '  return result;',
      '};',
      'syncBuiltinESMExports();',
      "",
    ].join("\n"));
    const killed = await killBetweenRenames(commands, root, archive, preload);
    assert.equal(await exists(root), false);
    assert.equal(await exists(root + ".restore-intent.json"), true);
    assert.equal(await exists(join(killed.marker.preserved, "hub.db")), true);
    observations.push({ interruption: "SIGKILL after root rename", rootExists: false, intentExists: true });

    assert.throws(
      () => new LocalHub(root, master),
      (error) => error.code === "RESTORE_INTERRUPTED" && error.status === 503,
    );
    assert.equal(await exists(root), false, "direct LocalHub start must not create an empty root");
    const probe = new LocalCoordinator(root, master);
    try {
      await assert.rejects(
        probe.call({ method: "GET", url: "/formats" }),
        (error) => error.code === "RESTORE_INTERRUPTED" && error.status === 503,
      );
    } finally {
      await probe.close();
    }
    assert.equal(await exists(root), false, "coordinator start must not create an empty root");
    checks.push("direct and coordinator startup refuse interrupted activation without creating an empty authority");

    const resumed = command(commands, "resume", root, archive);
    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.match(resumed.stdout, /Activation reconciled/);
    assert.equal(await exists(root + ".restore-intent.json"), false);
    assert.deepEqual(await authorityState(root), before, "resume must restore the previous authority without data loss");
    await useCoordinator(root, async (coordinator) => {
      const detail = (await coordinator.call({ method: "GET", url: "/assets/" + original.assetId })).json;
      assert.equal(detail.asset.id, original.assetId);
      assert.ok(detail.versions.some((version) => version.id === original.versionId));
      const bytes = (await coordinator.call({
        method: "GET", url: "/versions/" + original.versionId + "/read?part=1",
      })).bytes;
      assert.equal(bytes.toString("utf8"), content);
    });
    checks.push("resume reinstates the previous database and encrypted object bytes");
    for (const check of checks) t.diagnostic(check);
  });
});
