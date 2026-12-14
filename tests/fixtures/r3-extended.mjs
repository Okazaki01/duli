import assert from "node:assert/strict";
import { readFile, mkdir, open, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { seedAsset } from "./r3-environment.mjs";
import { nativeWindowPresent } from "./r3-native-ui.mjs";
import { DatabaseSync } from "node:sqlite";
import { sqliteStore } from "../../packages/scheduler/src/stores.ts";
import { localArchive } from "../../packages/scheduler/src/archive.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { NativeProtectedLauncher } from "../../apps/zhiheng/desktop/protected-runtime.ts";
import { desktopProtectedFlow } from "./r3-desktop.mjs";

export async function runR3Extended(c) {
  const {
    root,
    runtime,
    s3,
    owner,
    manifest,
    mime,
    config,
    make,
    assets,
    launch,
    wait,
    stop,
    request,
    recordFact,
    expectExit,
  } = c;
  const visible = (format) =>
    format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE";
  const extra = [];
  async function ensure(format) {
    let asset = assets.find((value) => value.format === format);
    if (!asset) {
      asset = await make(
        manifest.fixtures.find(
          (value) =>
            value.format === format && !value.expected_rejection_reason,
        ),
      );
      assets.push(asset);
    }
    return asset;
  }
  try {
    if (process.argv.includes("--desktop")) {
      const asset = await ensure("txt");
      const result = await desktopProtectedFlow({
        root,
        master: c.master,
        apiPort: new URL(c.origin).port,
        container: asset.packet,
        file: asset.output,
        trust: c.trust,
        owner,
        email: owner + "@r2.invalid",
        password: c.passwordText,
        evidence: c.evidence,
        launchView: (file, options) =>
          launch("view", file, "txt", undefined, options),
        waitLog: async (path, kind) => {
          for (let i = 0; i < 200; i++) {
            try {
              const rows = (await readFile(path, "utf8"))
                .trim()
                .split("\n")
                .map(JSON.parse);
              const row = rows.find((row) => row.kind === kind);
              if (row) return row;
              if (rows.some((row) => row.kind === "FROZEN"))
                throw Error("DESKTOP_NATIVE_FROZEN");
            } catch (error) {
              if (error.message === "DESKTOP_NATIVE_FROZEN") throw error;
            }
            await new Promise((done) => setTimeout(done, 100));
          }
          throw Error("DESKTOP_NATIVE_TIMEOUT");
        },
        stopView: stop,
        enroll: async (cookie, csrf) => {
          const response = await fetch(
            c.pdp + "/internal/enrollment-invitation",
            {
              method: "POST",
              headers: {
                Cookie: cookie,
                "X-CSRF-Token": csrf,
                Origin: c.origin,
                "X-Duli-Krs": c.serviceToken,
                "Content-Type": "application/json",
              },
              body: "[]",
            },
          );
          assert.equal(response.status, 200);
          return (await response.json()).invitation;
        },
      });
      recordFact({
        name: "current-electron-asset-center-and-four-native-viewer-integration",
        ...result,
      });
    }
    if (process.argv.includes("--task-boundary")) {
      const asset = await ensure("txt"),
        db = new DatabaseSync(join(c.profile, "hub", "hub.db"));
      try {
        const local = db
          .prepare("SELECT asset_id FROM versions WHERE id=?")
          .get(asset.packet.version);
        const store = sqliteStore(db);
        assert.equal(
          await store.transaction((tx) =>
            tx.assetStamp(local.asset_id, asset.packet.version),
          ),
          null,
        );
        assert.ok(
          await store.transaction((tx) =>
            tx.retainAsset(local.asset_id, asset.packet.version),
          ),
        );
        recordFact({
          name: "local-protected-source-stamp-denied-but-physical-retention-preserved",
          status: "passed",
        });
      } finally {
        db.close();
      }
      const id = randomUUID(),
        env = {
          ...c.isolatedEnv(),
          CPA_VAULT_KEY: c.master.toString("base64"),
          DULI_SCHED_DATA: c.profile,
        };
      const cli = (...args) =>
        promisify(execFile)(
          process.execPath,
          ["--import", "tsx", "scripts/duli-scheduler.mjs", "local", ...args],
          { env, windowsHide: true, timeout: 45000, maxBuffer: 1024 * 1024 },
        );
      await cli("enqueue", id, "verify", "synthetic legacy-policy gate");
      await cli("run", "verify", "--once");
      const state = new DatabaseSync(join(c.profile, "hub", "hub.db"));
      try {
        const artifact = state
          .prepare("SELECT id FROM sched_artifacts WHERE task_id=?")
          .get(id);
        assert.ok(artifact);
        const local = state
          .prepare("SELECT asset_id FROM versions WHERE id=?")
          .get(asset.packet.version);
        state
          .prepare(
            "INSERT INTO sched_policies(task_id,asset_id,version_id,witness_id,asset_stamp,approval_grant,approval_generation,approval_hash,approval_until,budget,revision) VALUES(?,?,?,?,'legacy-stamp',1,?,?,?,1024,1) ON CONFLICT(task_id) DO UPDATE SET asset_id=excluded.asset_id,version_id=excluded.version_id,asset_stamp=excluded.asset_stamp",
          )
          .run(
            id,
            local.asset_id,
            asset.packet.version,
            randomUUID(),
            randomUUID(),
            "0".repeat(64),
            Date.now() + 60000,
          );
        assert.throws(
          () => localArchive(state, artifact.id, randomUUID()),
          /SOURCE_PERMISSION_CHANGED/,
        );
        recordFact({
          name: "actual-worker-legacy-protected-policy-cannot-ordinary-archive",
          status: "passed",
        });
      } finally {
        state.close();
      }
      await runtime.admin.query("BEGIN");
      try {
        await runtime.admin.query(
          "SELECT set_config('duli.scheduler_scope',$1,true)",
          [owner],
        );
        const stamp = (
          await runtime.admin.query(
            "SELECT hub.sched_asset_stamp($1,$2) stamp",
            [asset.seed.assetId, asset.seed.versionId],
          )
        ).rows[0].stamp;
        assert.equal(stamp, null);
      } finally {
        await runtime.admin.query("ROLLBACK");
      }
      recordFact({
        name: "pg021-registered-protected-source-not-ordinary-worker-input",
        status: "passed",
      });
    }
    if (process.argv.includes("--multi")) {
      const a = await ensure("png"),
        b = await ensure("txt");
      const login = await fetch(c.origin + "/api/v1/auth/login", {
        method: "POST",
        headers: { Origin: c.origin, "Content-Type": "application/json" },
        body: JSON.stringify({
          email: owner + "@r2.invalid",
          password: c.passwordText,
        }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get("set-cookie").split(";")[0],
        csrf = (await login.json()).csrfToken;
      const invite = await fetch(c.pdp + "/internal/enrollment-invitation", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "X-CSRF-Token": csrf,
          Origin: c.origin,
          "X-Duli-Krs": c.serviceToken,
          "Content-Type": "application/json",
        },
        body: "[]",
      });
      assert.equal(invite.status, 200);
      const profile = join(root, "second-cng-device");
      await mkdir(profile);
      const peer = {
        Cookie: cookie,
        Csrf: csrf,
        Profile: profile,
        EnrollmentCode: (await invite.json()).invitation,
      };
      const jobs = [];
      for (const [asset, overrides] of [
        [a, {}],
        [a, peer],
        [b, {}],
        [b, peer],
      ]) {
        const job = await launch(
          "view",
          asset.output,
          asset.format,
          undefined,
          overrides,
        );
        extra.push(job);
        await wait(job, visible(asset.format));
        jobs.push(job);
      }
      const primary = JSON.parse(
          await readFile(join(config.Profile, "device.json"), "utf8"),
        ),
        secondary = JSON.parse(
          await readFile(join(profile, "device.json"), "utf8"),
        );
      assert.notEqual(primary.Id, secondary.Id);
      const fifth = await launch("view", b.output, b.format);
      extra.push(fifth);
      await expectExit(fifth);
      assert.ok(fifth.errors().includes("PROTECTED_VIEWER_CAPACITY"));
      recordFact({
        name: "four-live-native-viewers-two-independent-cng-devices-fifth-denied",
        status: "passed",
        physicalHosts: 1,
        deviceIds: [primary.Id, secondary.Id],
      });
      await request("/revoke", ["source", a.source]);
      const at = Date.now();
      await Promise.all(jobs.slice(0, 2).map((job) => expectExit(job)));
      assert.ok(Date.now() - at <= 5000);
      assert.equal(await nativeWindowPresent(jobs[2].p.pid), true);
      assert.equal(await nativeWindowPresent(jobs[3].p.pid), true);
      recordFact({
        name: "source-a-two-device-revocation-does-not-close-source-b",
        status: "passed",
        elapsedMs: Date.now() - at,
      });
      const replacements = [];
      for (const overrides of [{}, peer]) {
        const job = await launch(
          "view",
          b.output,
          b.format,
          undefined,
          overrides,
        );
        extra.push(job);
        await wait(job, visible(b.format));
        replacements.push(job);
      }
      recordFact({
        name: "terminated-process-releases-global-viewer-slots",
        status: "passed",
      });
      await request("/revoke", ["source", b.source]);
      const revoked = Date.now();
      await Promise.all(
        [...jobs.slice(2), ...replacements].map((job) => expectExit(job)),
      );
      assert.ok(Date.now() - revoked <= 5000);
      recordFact({
        name: "four-viewer-cross-device-source-b-revocation",
        status: "passed",
        elapsedMs: Date.now() - revoked,
      });
    }
    if (process.argv.includes("--adversarial")) {
      const huge = join(root, "huge-invalid-legacy.duli"),
        fileHandle = await open(huge, "wx");
      try {
        await fileHandle.truncate(64 * 1024 * 1024);
      } finally {
        await fileHandle.close();
      }
      const launcher = new NativeProtectedLauncher(
        c.profile,
        c.master,
        resolve(
          process.env.DULI_R3_NATIVE_BINARY ??
            "work/tasks/duli-p1311-r3/cache/native-reviewed/Duli.ProtectedRuntime.dll",
        ),
        c.origin,
        () => ({ cookie: config.Cookie, csrf: config.Csrf, userId: owner }),
        true,
      );
      try {
        await assert.rejects(
          () => launcher.importPackage(huge),
          /旧版密文包超过/,
        );
        recordFact({
          name: "electron-parent-large-bad-magic-rejected-before-legacy-read",
          status: "passed",
          sparseBytes: 64 * 1024 * 1024,
        });
      } finally {
        await launcher.close();
      }
      const fixture = JSON.parse(
        await readFile(
          resolve(
            "work/tasks/duli-p1311-r3/tmp/fixtures/adversarial-manifest.json",
          ),
          "utf8",
        ),
      );
      const items = fixture.fixtures ?? fixture.cases ?? fixture.items;
      assert.ok(Array.isArray(items), "ADVERSARIAL_MANIFEST_ITEMS");
      for (const item of items) {
        const name = item.filename,
          format = name.endsWith(".xlsx") ? "xlsx" : "pptx",
          file = resolve("work/tasks/duli-p1311-r3/tmp/fixtures", name),
          bytes = await readFile(file),
          seed = await seedAsset(
            runtime.admin,
            s3.client,
            owner,
            bytes,
            name,
            mime[format],
          ),
          { source } = await request("/sources", [
            seed.assetId,
            seed.versionId,
            [],
          ]);
        const job = await launch("import", file, format, source);
        extra.push(job);
        if (name.includes("hidden-audio")) {
          await wait(job, "ASSET_VISIBLE");
          const log = (await readFile(job.log, "utf8"))
              .trim()
              .split("\n")
              .map(JSON.parse),
            summary = log.find((value) => value.kind === "PRESENTATION_PARTS");
          assert.ok(summary);
          assert.equal(summary.facts.slides, 7);
          assert.equal(summary.facts.media, 0);
          recordFact({
            name: "hidden-slide-false-and-notes-media-not-displayed",
            status: "passed",
          });
          await stop(job);
        } else {
          await expectExit(job, 90000);
          const log = await readFile(job.log, "utf8");
          assert.ok(!log.includes("ASSET_VISIBLE"));
          assert.ok(log.includes("FROZEN"));
          recordFact({ name: "adversarial-" + name, status: "passed" });
        }
      }
      const hidden = JSON.parse(
        await readFile(
          resolve(
            "work/tasks/duli-p1311-r3/tmp/fixtures/notes-image-manifest.json",
          ),
          "utf8",
        ),
      ).fixture;
      const file = resolve(
          "work/tasks/duli-p1311-r3/tmp/fixtures",
          hidden.filename,
        ),
        bytes = await readFile(file),
        seed = await seedAsset(
          runtime.admin,
          s3.client,
          owner,
          bytes,
          hidden.filename,
          mime.pptx,
        ),
        { source } = await request("/sources", [
          seed.assetId,
          seed.versionId,
          [],
        ]);
      const job = await launch("import", file, "pptx", source);
      extra.push(job);
      await wait(job, "ASSET_VISIBLE");
      const summary = (await readFile(job.log, "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse)
        .find((row) => row.kind === "IMAGE_PARTS");
      assert.equal(summary.facts.images, hidden.expected_visible_images);
      recordFact({
        name: "pptx-two-hop-notes-drawing-cannot-publish-private-image",
        status: "passed",
        visibleImages: summary.facts.images,
      });
      await stop(job);
    }
  } finally {
    for (const job of extra) await stop(job);
  }
}
