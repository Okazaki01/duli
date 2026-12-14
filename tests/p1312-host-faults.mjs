import assert from "node:assert/strict";
import { mkdir, writeFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { nativeProcess } from "../packages/scheduler/native-process.mjs";

const facts = [];
for (const action of [
  "crash",
  "cancel",
  "pause",
  "control-read-once",
  "stop-write-once",
  "restart-cleanup",
  "claim-return-lost",
]) {
  const root = resolve(
    "work/tasks/duli-p1312/tmp/fault-" + action + "-" + randomUUID(),
  );
  await mkdir(root, { recursive: true });
  const master = randomBytes(32),
    runtime = {
      workerPath: resolve("packages/scheduler/worker.mjs"),
      processScript: resolve("packages/scheduler/windows-process.ps1"),
    };
  let hub = new LocalHub(root, master, runtime);
  const db = new DatabaseSync(join(root, "hub.db"));
  const call = async (path, method = "GET", json) =>
    (await hub.call({ trustedDesktop: true, method, url: path, json })).json;
  let release;
  const waitReply = new Promise((done) => (release = done));
  try {
    await call("/tasks/enable", "POST", {});
    const engine = hub.scheduler;
    const actualClaim = engine.claim.bind(engine);
    let signal;
    const claimed = new Promise((done) => (signal = done));
    engine.claim = async (...args) => {
      const t = await actualClaim(...args);
      if (t) {
        signal({ ticket: t, runtime: args[2] });
        await waitReply;
        if (action === "claim-return-lost")
          throw Error("SYNTHETIC_COMMIT_RESPONSE_LOST");
      }
      return t;
    };
    const id = randomUUID();
    await call("/tasks", "POST", {
      taskId: id,
      requestId: randomUUID(),
      capability: "summarize",
      input: "ordinary fault test",
    });
    let claimTimer;
    const held = await Promise.race([
      claimed,
      new Promise((_, no) => {
        claimTimer = setTimeout(() => no(Error("CLAIM_TIMEOUT")), 15000);
      }),
    ]).finally(() => clearTimeout(claimTimer));
    assert.ok(held.runtime.pid && held.runtime.birth);
    const before = await call("/tasks/" + id);
    assert.equal(before.status, "RUNNING");
    if (action === "crash") {
      const stopped = await nativeProcess(
        "stop",
        held.runtime.pid,
        held.runtime.birth,
      );
      assert.equal(stopped.status, "stopped");
    } else if (action !== "claim-return-lost") {
      await call(
        "/tasks/" + id + "/" + (action === "cancel" ? "cancel" : "pause"),
        "POST",
        { requestId: randomUUID(), expectedRevision: before.revision },
      );
    }
    if (action === "control-read-once") {
      const original = engine.controlInfo.bind(engine);
      let once = true;
      engine.controlInfo = async (...args) => {
        if (once) {
          once = false;
          throw Error("SYNTHETIC_DB_READ_INTERRUPTED");
        }
        return original(...args);
      };
    }
    if (action === "stop-write-once" || action === "restart-cleanup") {
      const original = engine.stopped.bind(engine);
      let once = true;
      engine.stopped = async (...args) => {
        if (once || action === "restart-cleanup") {
          once = false;
          throw Error("SYNTHETIC_DB_WRITE_INTERRUPTED");
        }
        return original(...args);
      };
    }
    engine.claim = actualClaim;
    release();
    if (action === "restart-cleanup") {
      for (let i = 0; i < 100; i++) {
        if (
          (await readdir(join(root, "ordinary-task-cleanup"))).some((v) =>
            v.endsWith(".json"),
          )
        )
          break;
        await new Promise((done) => setTimeout(done, 50));
      }
      assert.ok(
        (await readdir(join(root, "ordinary-task-cleanup"))).some((v) =>
          v.endsWith(".json"),
        ),
      );
      await hub.close();
      hub = new LocalHub(root, master, runtime);
    }
    let after;
    for (let i = 0; i < 150; i++) {
      after = await call("/tasks/" + id);
      if (["FAILED", "CANCELLED", "PAUSED"].includes(after.status)) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    // P1.3.8 deliberately preserves a crashed pure computation as PAUSED
    // after a verified process stop, ready for a newly authorized execution.
    assert.equal(
      after.status,
      action === "cancel" ? "CANCELLED" : "PAUSED",
      JSON.stringify(after),
    );
    const control = db
      .prepare("SELECT cleanup_ms,evidence FROM sched_controls WHERE task_id=?")
      .get(id);
    assert.ok(control.cleanup_ms);
    assert.equal(JSON.parse(control.evidence).process.status, "stopped");
    if (action !== "cancel") {
      await call("/tasks/" + id + "/resume", "POST", {
        requestId: randomUUID(),
        expectedRevision: after.revision,
      });
      for (let i = 0; i < 150; i++) {
        after = await call("/tasks/" + id);
        if (after.status === "SUCCEEDED") break;
        await new Promise((done) => setTimeout(done, 100));
      }
      assert.equal(after.status, "SUCCEEDED");
    }
    facts.push({
      fault: action,
      realWorkerPid: held.runtime.pid,
      cleanupConfirmed: true,
      final: after.status,
    });
  } finally {
    release();
    db.close();
    await hub.close();
  }
}
console.log(JSON.stringify(facts));
await mkdir("work/tasks/duli-p1312/evidence", { recursive: true });
await writeFile(
  "work/tasks/duli-p1312/evidence/host-faults.json",
  JSON.stringify(facts, null, 2),
);
