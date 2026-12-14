import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile, open } from "node:fs/promises";
import { resolve, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { LocalCoordinator } from "../../apps/zhiheng/server/modules/assets/coordinator.ts";
import { KmsClient } from "../../packages/revocable/kms-client.ts";
import { inspectBundleFile } from "../../packages/revocable/bundle.ts";
import { seedAsset } from "./r3-environment.mjs";
import {
  invokeNativeButton,
  captureNativeWindow,
  selectNativePart,
} from "./r3-native-ui.mjs";
import { runR3SecurityCases } from "./r3-security-cases.mjs";

export async function runR3Cases(c) {
  const {
    root,
    evidence,
    runtime,
    s3,
    owner,
    token,
    csrf,
    pdp,
    krsUrl,
    kmsUrl,
    kmsToken,
    processes,
    recordFact,
    request,
    invitationForCurrent,
    isolatedEnv,
  } = c;
  const kms = new KmsClient(kmsUrl, kmsToken, true),
    trust = await kms.signingKey(),
    profile = join(root, "native");
  await mkdir(profile);
  const master = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
  let local = new LocalCoordinator(join(profile, "hub"), master);
  const backup = async (action, archive) => {
    await local.close();
    try {
      await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/hub-backup.mjs",
          action,
          join(profile, "hub"),
          archive,
          ...(action === "recover" ? ["--apply"] : []),
        ],
        {
          env: { ...isolatedEnv(), CPA_VAULT_KEY: master.toString("base64") },
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        },
      );
    } finally {
      local = new LocalCoordinator(join(profile, "hub"), master);
    }
  };
  const identity = (
    await local.call({
      trustedScheduler: true,
      method: "GET",
      url: "/internal-scheduler-identity",
    })
  ).json;
  const config = {
    Api: pdp,
    Krs: krsUrl,
    Cookie: "cpa_session=" + token,
    Csrf: csrf,
    Profile: profile,
    TrustKey: trust,
    LocalAuthority: identity.authority,
    Test: true,
    EnrollmentCode: await invitationForCurrent(),
  };
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const wait = async (job, kind, timeout = 180000) => {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      let lines = [];
      try {
        lines = (await readFile(job.log, "utf8"))
          .trim()
          .split("\n")
          .map(JSON.parse);
      } catch {}
      const found = lines.find((x) => x.kind === kind);
      if (found) return found;
      const failed = lines.find((x) => x.kind === "FROZEN");
      if (failed) throw Error("NATIVE_FROZEN " + JSON.stringify(failed));
      if (job.p.exitCode !== null) throw Error("NATIVE_EXITED " + job.errors());
      await sleep(100);
    }
    throw Error("NATIVE_TIMEOUT " + kind + " " + job.errors());
  };
  let caseJobs = [];
  const launch = async (mode, file, format, source, overrides = {}) => {
    const jobRoot = join(root, "job-" + randomUUID());
    await mkdir(jobRoot);
    const output = join(jobRoot, "asset.duli"),
      log = join(jobRoot, "native.jsonl");
    const p = spawn(
      "dotnet",
      [
        resolve(
          overrides.NativeBinary ??
            process.env.DULI_R3_NATIVE_BINARY ??
            "work/tasks/duli-p1311-r3/cache/native/Duli.ProtectedRuntime.dll",
        ),
      ],
      {
        env: isolatedEnv(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    processes.push(p);
    let errors = "",
      buffer = "";
    p.stderr.on("data", (b) => (errors += b));
    const exited = once(p, "exit");
    p.stdout.on("data", (b) => {
      buffer += b;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        let event;
        try {
          event = JSON.parse(buffer.slice(0, index));
        } catch {}
        buffer = buffer.slice(index + 1);
        if (event?.kind === "REGISTRATION_READY")
          void (async () => {
            const receipt = (
              await local.call({
                trustedProtected: true,
                method: "POST",
                url: "/internal-protected",
                json: {
                  operation: "install-bundle",
                  path: output,
                  trustKey: trust,
                },
              })
            ).json;
            p.stdin.write(
              Buffer.from(
                JSON.stringify([
                  receipt.authority,
                  receipt.receiptId,
                  receipt.generation,
                ]),
              ).toString("base64") + "\n",
            );
          })().catch((error) => {
            errors += String(error);
            p.kill();
          });
      }
    });
    p.stdin.write(
      Buffer.from(
        JSON.stringify({
          ...config,
          ...overrides,
          Mode: mode,
          File: file,
          Output: output,
          Log: log,
          Format: format,
          Sources: Array.isArray(source) ? source : source ? [source] : [],
        }),
      ).toString("base64") + "\n",
    );
    const job = { p, output, log, exit: exited, errors: () => errors };
    caseJobs.push(job);
    return job;
  };
  const stop = async (job) => {
    if (job.p.exitCode === null) job.p.kill();
    await job.exit;
  };
  const mime = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    zip: "application/zip",
  };
  const manifest = JSON.parse(
    await readFile(
      resolve("work/tasks/duli-p1311-r3/tmp/fixtures/manifest.json"),
      "utf8",
    ),
  );
  const revokedPackages = [];
  try {
    const media = JSON.parse(
      await readFile(
        resolve("work/tasks/duli-p1311-r3/tmp/fixtures/media-manifest.json"),
        "utf8",
      ),
    );
    manifest.fixtures.push({
      ...media.fixture,
      format: "pptx",
      synthetic: true,
      expected_rejection_reason: null,
    });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let items = manifest.fixtures
    .filter((item) => !item.expected_rejection_reason)
    .sort(
      (a, b) => (a.format === "pdf" ? -1 : 0) - (b.format === "pdf" ? -1 : 0),
    );
  if (process.argv.includes("--smoke"))
    items = items.filter((item) => item.filename === "study-over-1m.pdf");
  const selected = process.argv
    .find((value) => value.startsWith("--format="))
    ?.slice(9);
  if (selected) items = items.filter((item) => item.format === selected);
  const selectedFile = process.argv
    .find((value) => value.startsWith("--file="))
    ?.slice(7);
  if (selectedFile)
    items = items.filter((item) => item.filename === selectedFile);
  if (process.argv.includes("--no-formats")) items = [];
  try {
    for (const item of items) {
      caseJobs = [];
      try {
        const file = resolve(
            "work/tasks/duli-p1311-r3/tmp/fixtures",
            item.filename,
          ),
          bytes = await readFile(file);
        assert.equal(
          createHash("sha256").update(bytes).digest("hex"),
          item.sha256,
        );
        const seed = await seedAsset(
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
          [],
        ]);
        const importer = await launch("import", file, item.format, source);
        await wait(
          importer,
          item.format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE",
        );
        await invokeNativeButton(importer.p.pid, "protected-confirm");
        await wait(importer, "DELIVERY_ACTIVE");
        const packet = await inspectBundleFile(importer.output, trust);
        await local.call({
          trustedProtected: true,
          method: "POST",
          url: "/internal-protected",
          json: { operation: "active", version: packet.manifest.version },
        });
        await stop(importer);
        config.EnrollmentCode = "";
        const viewer = await launch("view", importer.output, item.format);
        await wait(
          viewer,
          item.format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE",
        );
        await captureNativeWindow(
          viewer.p.pid,
          join(evidence, item.filename + "-preview.png"),
        );
        if (process.argv.includes("--parts")) {
          const choices =
            item.format === "docx"
              ? [
                  ["页眉 1", "header"],
                  ["页脚 1", "footer"],
                  ["插图 1 · PNG", "picture"],
                ]
              : item.format === "pptx"
                ? [
                    ["幻灯片 3", "body"],
                    ["图表数据 1", "chart"],
                    ["插图 1 · PNG", "picture"],
                    ["媒体资源清单 · 不播放", "media"],
                  ]
                : item.format === "xlsx"
                  ? [
                      ["Scores", "sheet"],
                      ["单元格样式与数字格式", "body"],
                    ]
                  : [];
          for (const [label, partKind] of choices) {
            const before = (await readFile(viewer.log, "utf8"))
              .trim()
              .split("\n").length;
            await selectNativePart(viewer.p.pid, label);
            const until = Date.now() + 90000;
            let found = false;
            while (Date.now() < until) {
              const rows = (await readFile(viewer.log, "utf8"))
                .trim()
                .split("\n")
                .slice(before)
                .map(JSON.parse);
              if (
                rows.some(
                  (row) =>
                    row.kind === "PART_RENDERED" &&
                    row.facts.partKind === partKind,
                )
              ) {
                found = true;
                break;
              }
              if (viewer.p.exitCode !== null)
                throw Error("PART_VIEW_TERMINATED " + label);
              await sleep(100);
            }
            assert.ok(found, "PART_RENDER_TIMEOUT " + label);
            recordFact({
              name: "office-part-" + item.format + "-" + partKind,
              status: "passed",
              file: item.filename,
            });
          }
        }
        await stop(viewer);
        const receipt = (
          await local.call({
            trustedProtected: true,
            method: "POST",
            url: "/internal-protected",
            json: {
              operation: "install-bundle",
              path: importer.output,
              trustKey: trust,
            },
          })
        ).json;
        await assert.rejects(() =>
          local.call({
            method: "GET",
            url: "/versions/" + packet.manifest.version + "/read?part=1",
          }),
        );
        const snapshot = join(root, "backup-" + randomUUID());
        if (process.argv.includes("--backups"))
          await backup("snapshot", snapshot);
        const active = await launch("view", importer.output, item.format);
        await wait(
          active,
          item.format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE",
        );
        await request("/revoke", ["source", source]);
        const confirmed = Date.now();
        await Promise.race([
          active.exit,
          sleep(6000).then(() => {
            throw Error("REVOKE_TIMEOUT");
          }),
        ]);
        const revocationMs = Date.now() - confirmed;
        assert.ok(revocationMs <= 5000);
        const old = await launch("view", importer.output, item.format);
        await old.exit;
        assert.ok(
          !(await readFile(old.log, "utf8")).includes(
            item.format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE",
          ),
        );
        if (process.argv.includes("--backups")) {
          await backup("recover", snapshot);
          const info = (
            await local.call({
              method: "GET",
              url: "/protected-packages/" + packet.manifest.version + "?info=1",
            })
          ).json;
          const file = join(root, "restored-" + randomUUID() + ".duli"),
            output = await open(file, "wx");
          try {
            for (let part = 1; part <= info.parts; part++)
              await output.writeFile(
                (
                  await local.call({
                    method: "GET",
                    url:
                      "/protected-packages/" +
                      packet.manifest.version +
                      "?part=" +
                      part,
                  })
                ).bytes,
              );
          } finally {
            await output.close();
          }
          await inspectBundleFile(file, trust);
          const restored = await launch("view", file, item.format);
          await restored.exit;
          assert.ok(
            !(await readFile(restored.log, "utf8")).includes(
              item.format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE",
            ),
          );
          recordFact({
            name: "sqlite-v10-old-backup-" + item.format,
            status: "passed",
            file: item.filename,
          });
        }
        recordFact({
          name: "format-" + item.filename,
          status: "passed",
          format: item.format,
          bytes: item.size_bytes,
          chunks: packet.manifest.chunks.length,
          revocationMs,
          receipt: receipt.receiptId,
        });
        revokedPackages.push({
          format: item.format,
          output: importer.output,
          source,
          version: packet.manifest.version,
        });
        if (process.argv.includes("--smoke"))
          await writeFile(
            join(evidence, "smoke-package.json"),
            JSON.stringify({
              output: importer.output,
              source,
              version: packet.manifest.version,
            }),
          );
      } catch (error) {
        recordFact({
          name: "format-" + item.filename,
          status: "failed",
          format: item.format,
          error: String(error.stack ?? error),
        });
        process.exitCode = 1;
      } finally {
        for (const job of caseJobs) await stop(job);
      }
    }
    if (process.argv.includes("--faults"))
      await runR3SecurityCases({
        ...c,
        config,
        master,
        profile,
        kms,
        trust,
        manifest,
        mime,
        launch,
        wait,
        stop,
        backup,
        revokedPackages,
        call: (args) => local.call(args),
      });
  } finally {
    await local.close();
  }
}
