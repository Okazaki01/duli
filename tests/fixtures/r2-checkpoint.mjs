import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { Scheduler } from "../../packages/scheduler/src/engine.ts";
import { pgStore } from "../../packages/scheduler/src/stores.ts";

export async function prepareOrdinaryCheckpoint(runtime, owner, realm, s3) {
  const pool = new pg.Pool({
    connectionString: runtime.env.SCHEDULER_DATABASE_URL,
    max: 2,
  });
  const scheduler = new Scheduler(pgStore(pool), {
    authority: realm,
    mode: "cloud",
  });
  const task = randomUUID();
  await scheduler.enqueue(
    owner,
    task,
    "verify",
    "R2 synthetic checkpoint input",
  );
  let source;
  const base = Object.fromEntries(
    [
      "SystemRoot",
      "WINDIR",
      "USERPROFILE",
      "LOCALAPPDATA",
      "TEMP",
      "TMP",
      "PATH",
    ]
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );
  const env = {
    ...base,
    SCHEDULER_DATABASE_URL: runtime.env.SCHEDULER_DATABASE_URL,
    DULI_SCHED_OWNER: owner,
    DULI_S3_ENDPOINT: s3.endpoint,
    DULI_S3_BUCKET: s3.bucket,
    DULI_S3_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    DULI_S3_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
  };
  const wait = async (predicate) => {
    for (let n = 0; n < 300; n++) {
      const result = await predicate();
      if (result) return result;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw Error("CHECKPOINT_WAIT_TIMEOUT");
  };
  const runAndPause = async () => {
    const p = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/duli-scheduler.mjs",
        "cloud",
        "run",
        "verify",
        "--once",
        "--hold-checkpoint-ms",
        "60000",
      ],
      { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let text = "";
    p.stdout.on("data", (b) => (text += b));
    p.stderr.on("data", (b) => (text += b));
    const exited = once(p, "exit");
    try {
      await wait(() => text.includes("checkpointReady"));
      const status = await scheduler.inspect(owner, task);
      assert.equal(status.status, "RUNNING");
      await scheduler.control(
        owner,
        task,
        "pause",
        randomUUID(),
        status.revision,
      );
      const [code] = await exited;
      assert.equal(code, 0, text);
      assert.equal((await scheduler.inspect(owner, task)).status, "PAUSED");
    } finally {
      if (p.exitCode === null) p.kill();
    }
  };
  return {
    async bindAndPause(asset, version) {
      source = { asset, version };
      await scheduler.setPolicy(owner, task, {
        assetId: asset,
        versionId: version,
        budget: 1,
      });
      await runAndPause();
      const before = await scheduler.inspect(owner, task);
      await scheduler.resume(owner, task, before.revision);
      assert.equal((await scheduler.inspect(owner, task)).status, "QUEUED");
      await runAndPause();
      return (
        await runtime.admin.query(
          "SELECT * FROM hub.sched_checkpoints WHERE task_id=$1 ORDER BY seq DESC LIMIT 1",
          [task],
        )
      ).rows[0];
    },
    async verifyRestoredDenied(checkpoint) {
      assert.ok(source);
      await runtime.admin.query(
        "UPDATE hub.sched_checkpoints SET payload=$1,manifest=$2,digest=$3 WHERE id=$4",
        [
          checkpoint.payload,
          checkpoint.manifest,
          checkpoint.digest,
          checkpoint.id,
        ],
      );
      const before = await scheduler.inspect(owner, task);
      assert.equal(before.status, "PAUSED");
      await assert.rejects(
        () => scheduler.resume(owner, task, before.revision),
        /SOURCE_|ASSET_|CHECKPOINT_/,
      );
      assert.equal((await scheduler.inspect(owner, task)).status, "PAUSED");
      assert.equal(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.sched_archives a JOIN hub.sched_artifacts f ON f.id=a.artifact_id WHERE f.task_id=$1",
            [task],
          )
        ).rows[0].n,
        "0",
      );
      return {
        task,
        checkpointId: checkpoint.id,
        payloadDigest: checkpoint.digest,
      };
    },
    close: () => pool.end(),
  };
}
