import assert from "node:assert/strict";
import { readFile, mkdir, writeFile, open } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { prepareRebootFixture } from "./r3-reboot-fixture.mjs";

export async function runR3Lifecycle(c) {
  const {
    assets,
    make,
    manifest,
    runtime,
    request,
    launch,
    wait,
    stop,
    expectExit,
    config,
    recordFact,
    root,
  } = c;
  const active = [];
  const formats = [
    ...new Set(
      manifest.fixtures
        .filter((item) => !item.expected_rejection_reason)
        .map((item) => item.format),
    ),
  ];
  const kind = (format) => (format === "pdf" ? "PDF_VISIBLE" : "ASSET_VISIBLE");
  async function show(asset, allowed) {
    const job = await launch("view", asset.output, asset.format);
    try {
      if (allowed) await wait(job, kind(asset.format));
      else {
        await expectExit(job, 15000);
        const log = await readFile(job.log, "utf8");
        assert.ok(!log.includes(kind(asset.format)));
      }
    } finally {
      await stop(job);
    }
  }
  if (process.argv.includes("--lineage")) {
    let parent;
    const chain = [];
    for (const [step, format] of [
      "txt",
      "md",
      "txt",
      "csv",
      "pptx",
      "txt",
    ].entries()) {
      const item = manifest.fixtures.find(
          (item) => item.format === format && !item.expected_rejection_reason,
        ),
        asset = await make(item, parent ? [parent] : []);
      parent = asset.source;
      chain.push(asset);
      const recorded = (
        await runtime.admin.query(
          "SELECT parent_ids FROM hub.protected_sources WHERE id=$1",
          [asset.source],
        )
      ).rows[0].parent_ids;
      if (step > 0) assert.ok(recorded.includes(chain[step - 1].source));
    }
    await show(chain.at(-1), true);
    await request("/revoke", ["source", chain[0].source]);
    await show(chain.at(-1), false);
    recordFact({
      name: "six-step-synthetic-learning-lineage-ancestor-revocation",
      status: "passed",
      sourceIds: chain.map((asset) => asset.source),
      aiGenerationUsed: false,
    });
  }
  if (process.argv.includes("--pg-recovery")) {
    const probe = await make(
      manifest.fixtures.find((item) => item.format === "txt"),
    );
    await c.snapshotPg();
    await request("/revoke", ["source", probe.source]);
    await c.restorePg();
    assert.equal(
      (
        await runtime.admin.query(
          "SELECT revoked FROM hub.protected_sources WHERE id=$1",
          [probe.source],
        )
      ).rows[0].revoked,
      false,
    );
    const count = async () =>
        (await readFile(join(root, "kms", "audit.jsonl"), "utf8"))
          .split("\n")
          .filter((value) => value.includes("UNWRAP")).length,
      before = await count();
    await show(probe, false);
    assert.equal(await count(), before);
    await c.recoverPg();
    assert.equal(
      (
        await runtime.admin.query(
          "SELECT revoked FROM hub.protected_sources WHERE id=$1",
          [probe.source],
        )
      ).rows[0].revoked,
      true,
    );
    await show(probe, false);
    recordFact({
      name: "actual-pg-security-backup-restored-no-old-key-release-and-witness-recovery",
      status: "passed",
    });
    Object.assign(config, await c.freshLogin());
    config.Profile = join(root, "new-device-after-recovery");
    await mkdir(config.Profile);
    config.EnrollmentCode = await c.invitationForCurrent();
  }
  if (process.argv.includes("--prepare-reboot")) {
    assert.ok(!process.exitCode, "NO_REBOOT_PREPARATION_WITH_FAILED_TESTS");
    for (const format of formats) {
      let asset = assets.find(
        (asset) => asset.format === format && asset.source,
      );
      if (asset) {
        const row = (
          await runtime.admin.query(
            "SELECT revoked FROM hub.protected_sources WHERE id=$1",
            [asset.source],
          )
        ).rows[0];
        if (row?.revoked) asset = null;
      }
      if (!asset)
        asset = await make(
          manifest.fixtures.find(
            (item) => item.format === format && !item.expected_rejection_reason,
          ),
        );
      active.push(asset);
      await show(asset, true);
    }
    const held = await launch("view", active[0].output, active[0].format);
    await wait(held, kind(active[0].format));
    const report = {
      root,
      generatedAt: new Date().toISOString(),
      mode: "TEST-CNG",
      facts: c.facts ?? [],
    };
    await writeFile(
      join(c.evidence, "pre-reboot-checkpoint.json"),
      JSON.stringify(report, null, 2),
    );
    await prepareRebootFixture({
      root,
      email: c.owner + "@r2.invalid",
      password: c.passwordText,
      config: { ...config, EnrollmentCode: "" },
      activeAssets: active.map((asset) => ({
        format: asset.format,
        output: asset.output,
        source: asset.source,
        version: asset.packet.version,
      })),
      revokedAssets: c.revokedPackages ?? [],
    });
    await new Promise(() => {});
  }
  return active;
}
