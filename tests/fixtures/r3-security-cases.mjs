import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFile, readFile, writeFile, mkdir, open } from "node:fs/promises";
import { randomUUID, generateKeyPairSync } from "node:crypto";
import { join, resolve } from "node:path";
import {
  inspectBundleFile,
  DATA_OFFSET,
} from "../../packages/revocable/bundle.ts";
import { seedAsset } from "./r3-environment.mjs";
import { invokeNativeButton, nativeWindowPresent } from "./r3-native-ui.mjs";
import { runR3Extended } from "./r3-extended.mjs";
import { runR3Lifecycle } from "./r3-lifecycle.mjs";

export async function faultProxy(target) {
  const state = { mode: "normal", last: null };
  const server = createServer(async (req, res) => {
    try {
      if (!req.url.startsWith("/") || req.url.startsWith("//")) {
        res.writeHead(400).end();
        return;
      }
      if (state.mode === "unavailable") {
        res.writeHead(503).end("{}");
        return;
      }
      if (state.mode === "blackhole") {
        setTimeout(() => res.destroy(), 10000).unref();
        return;
      }
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts);
      const headers = {
        "Content-Type": "application/json",
        Cookie: req.headers.cookie ?? "",
        "X-CSRF-Token": req.headers["x-csrf-token"] ?? "",
        Origin: new URL(target).origin,
      };
      const response = await fetch(target + req.url, {
        method: req.method,
        headers,
        body: req.method === "GET" ? undefined : body,
      });
      const bytes = await response.arrayBuffer();
      if (req.url === "/release" && response.ok) state.last = { headers, body };
      res
        .writeHead(response.status, { "Content-Type": "application/json" })
        .end(Buffer.from(bytes));
    } catch {
      res.writeHead(503).end("{}");
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    ...state,
    get mode() {
      return state.mode;
    },
    set mode(value) {
      state.mode = value;
    },
    get last() {
      return state.last;
    },
    url: "http://127.0.0.1:" + server.address().port,
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}
export async function runR3SecurityCases(c) {
  const {
    root,
    runtime,
    s3,
    owner,
    request,
    launch,
    wait,
    stop,
    kms,
    trust,
    manifest,
    mime,
    recordFact,
    config,
    call,
    backup,
  } = c;
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    assets = [];
  const proxy = await faultProxy(c.krsUrl);
  async function expectExit(job, timeout = 6000) {
    let timer;
    try {
      await Promise.race([
        job.exit,
        new Promise(
          (_, reject) =>
            (timer = setTimeout(
              () => reject(Error("EXPECTED_EXIT_TIMEOUT")),
              timeout,
            )),
        ),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const visible = (asset) =>
    asset.format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE";
  async function rejected(asset, file, options = {}) {
    const job = await launch("view", file, asset.format, undefined, options);
    try {
      await expectExit(job, 10000);
      let output = "";
      try {
        output = await readFile(job.log, "utf8");
      } catch {}
      assert.ok(
        !output.includes(visible(asset)),
        "REJECTED_VIEW_SHOWED_CONTENT",
      );
    } finally {
      await stop(job);
    }
  }
  async function active(asset, options = {}) {
    const job = await launch(
      "view",
      asset.output,
      asset.format,
      undefined,
      options,
    );
    await wait(job, visible(asset));
    return job;
  }
  async function measure(asset, name, trigger, restore, options = {}) {
    const job = await active(asset, options);
    try {
      await trigger();
      const at = Date.now();
      await expectExit(job);
      const elapsedMs = Date.now() - at;
      assert.ok(elapsedMs <= 5000);
      assert.equal(await nativeWindowPresent(job.p.pid), false);
      recordFact({
        name: name + "-" + asset.format,
        status: "passed",
        format: asset.format,
        elapsedMs,
      });
    } finally {
      await restore();
      await stop(job);
    }
  }
  async function make(item, parents = []) {
    const file = resolve(
        "work/tasks/duli-p1311-r3/tmp/fixtures",
        item.filename,
      ),
      bytes = await readFile(file),
      seed = await seedAsset(
        runtime.admin,
        s3.client,
        owner,
        bytes,
        item.filename,
        mime[item.format],
      );
    const { source } = await request("/sources", [
      seed.assetId,
      seed.versionId,
      parents,
    ]);
    const job = await launch("import", file, item.format, source);
    try {
      await wait(job, item.format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE");
      await invokeNativeButton(job.p.pid, "protected-confirm");
      await wait(job, "DELIVERY_ACTIVE");
      const packet = await inspectBundleFile(job.output, trust);
      await call({
        trustedProtected: true,
        method: "POST",
        url: "/internal-protected",
        json: { operation: "active", version: packet.manifest.version },
      });
      config.EnrollmentCode = "";
      return {
        format: item.format,
        source,
        seed,
        output: job.output,
        packet: packet.manifest,
        item,
      };
    } finally {
      await stop(job);
    }
  }
  const formats = [
    ...new Set(
      manifest.fixtures
        .filter((item) => !item.expected_rejection_reason)
        .map((item) => item.format),
    ),
  ];
  const selected = process.argv
    .find((value) => value.startsWith("--fault-format="))
    ?.slice(15);
  try {
    for (const format of formats.filter(
      (format) =>
        !process.argv.includes("--only-extended") &&
        (!selected || format === selected),
    )) {
      let item = manifest.fixtures.find(
        (item) => item.format === format && !item.expected_rejection_reason,
      );
      if (format === "pdf")
        item = manifest.fixtures.find(
          (item) => item.filename === "study-over-1m.pdf",
        );
      try {
        const asset = await make(item);
        assets.push(asset);
        for (const kind of ["corrupt", "missing"]) {
          const file = join(root, format + "-" + kind + ".duli");
          await copyFile(asset.output, file);
          const handle = await open(file, "r+");
          try {
            if (kind === "missing")
              await handle.truncate((await handle.stat()).size - 1);
            else {
              const byte = Buffer.alloc(1);
              await handle.read(byte, 0, 1, DATA_OFFSET);
              byte[0] ^= 1;
              await handle.write(byte, 0, 1, DATA_OFFSET);
            }
          } finally {
            await handle.close();
          }
          await rejected(asset, file);
          recordFact({ name: kind + "-" + format, status: "passed", format });
        }
        await kms.testFault("wrong-key");
        try {
          await rejected(asset, asset.output);
        } finally {
          await kms.testFault("none");
        }
        recordFact({ name: "wrong-key-" + format, status: "passed", format });
        await measure(
          asset,
          "kms-outage",
          () => kms.testFault("unavailable"),
          () => kms.testFault("none"),
        );
        await measure(
          asset,
          "krs-transport-outage",
          async () => {
            proxy.mode = "unavailable";
          },
          async () => {
            proxy.mode = "normal";
          },
          { Krs: proxy.url },
        );
        if (c.stopKrs)
          await measure(asset, "krs-process-outage", c.stopKrs, c.restartKrs);
        await measure(
          asset,
          "network-blackhole",
          async () => {
            proxy.mode = "blackhole";
          },
          async () => {
            proxy.mode = "normal";
          },
          { Krs: proxy.url },
        );
        const replayView = await active(asset, { Krs: proxy.url });
        await stop(replayView);
        assert.ok(proxy.last);
        const replay = await fetch(c.krsUrl + "/release", {
          method: "POST",
          headers: proxy.last.headers,
          body: proxy.last.body,
        });
        assert.equal(replay.status, 409);
        recordFact({ name: "old-ticket-" + format, status: "passed", format });
        const device = JSON.parse(
          await readFile(join(config.Profile, "device.json"), "utf8"),
        );
        const key = generateKeyPairSync("rsa", {
          modulusLength: 3072,
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        }).publicKey;
        const denied = await fetch(c.pdp + "/challenges", {
          method: "POST",
          headers: {
            Cookie: config.Cookie,
            "X-CSRF-Token": config.Csrf,
            Origin: new URL(c.pdp).origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify([
            asset.packet.delivery,
            device.Id,
            randomUUID(),
            format,
            0,
            "EXPORT_ORDINARY",
            asset.packet.chunks[0].slot,
            key,
            randomUUID(),
            1,
          ]),
        });
        assert.equal(denied.status, 409);
        assert.equal(
          (await denied.json()).code,
          "PROTECTED_EXPORT_NOT_LICENSED",
        );
        recordFact({
          name: "unauthorized-export-" + format,
          status: "passed",
          format,
        });
        const hung = await launch("view", asset.output, format, undefined, {
          NativeBinary: resolve(
            "work/tasks/duli-p1311-r3/cache/native-fault/Duli.ProtectedRuntime.dll",
          ),
          Fault: "ui-hang",
        });
        await wait(hung, "UI_HANG_INJECTED");
        const began = Date.now();
        await expectExit(hung);
        assert.ok(Date.now() - began <= 5000);
        assert.ok(
          (await readFile(hung.log, "utf8")).includes("WATCHDOG_EXPIRED"),
        );
        recordFact({
          name: "ui-hang-" + format,
          status: "passed",
          format,
          elapsedMs: Date.now() - began,
        });
        const crashed = await active(asset);
        await stop(crashed);
        assert.equal(await nativeWindowPresent(crashed.p.pid), false);
        recordFact({ name: "forced-exit-" + format, status: "passed", format });
      } catch (error) {
        recordFact({
          name: "fault-matrix-" + format,
          status: "failed",
          format,
          error: String(error.stack ?? error),
        });
        process.exitCode = 1;
      }
    }
    for (const item of manifest.fixtures.filter(
      (item) =>
        !process.argv.includes("--only-extended") &&
        item.expected_rejection_reason,
    )) {
      try {
        const file = resolve(
            "work/tasks/duli-p1311-r3/tmp/fixtures",
            item.filename,
          ),
          bytes = await readFile(file),
          seed = await seedAsset(
            runtime.admin,
            s3.client,
            owner,
            bytes,
            item.filename,
            "application/zip",
          ),
          { source } = await request("/sources", [
            seed.assetId,
            seed.versionId,
            [],
          ]);
        const job = await launch("import", file, "zip", source);
        try {
          await expectExit(job, 20000);
          const log = await readFile(job.log, "utf8");
          assert.ok(!log.includes("ASSET_VISIBLE"));
          assert.ok(log.includes("FROZEN"));
          recordFact({
            name: "zip-reject-" + item.filename,
            status: "passed",
            reason: item.expected_rejection_reason,
          });
        } finally {
          await stop(job);
        }
      } catch (error) {
        recordFact({
          name: "zip-reject-" + item.filename,
          status: "failed",
          error: String(error),
        });
        process.exitCode = 1;
      }
    }
    await runR3Extended({ ...c, assets, make, expectExit });
    await runR3Lifecycle({ ...c, assets, make, expectExit });
    await writeFile(
      join(c.evidence, "fault-assets.json"),
      JSON.stringify(
        assets.map((asset) => ({
          format: asset.format,
          source: asset.source,
          output: asset.output,
          version: asset.packet.version,
        })),
        null,
        2,
      ),
    );
  } finally {
    await proxy.close();
  }
  return assets;
}
