import assert from "node:assert/strict";
import { spawn,execFileSync } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdir, writeFile, readFile, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { bootIdentity } from "../packages/scheduler/boot.mjs";
const root = resolve("work/tasks/duli-p138"),
  active = join(root, "reboot-active.json");
const hash = (s) => createHash("sha256").update(s).digest("hex");
const sourcePaths = [
  "packages/scheduler/src/engine.ts",
  "packages/scheduler/src/checkpoint.ts",
  "packages/scheduler/src/checkpoint-schema.ts",
  "packages/scheduler/src/stores.ts",
  "packages/scheduler/src/dispatch.ts",
  "packages/scheduler/worker.mjs",
  "packages/scheduler/native-process.mjs",
  "packages/scheduler/windows-process.ps1",
  "packages/scheduler/boot.mjs",
  "scripts/duli-scheduler.mjs",
  "scripts/preserve-live-scheduler.mjs",
  "apps/zhiheng/server/modules/assets/local.ts",
  "services/api/migrations/016_task_checkpoints.sql",
];
async function sourceHashes() {
  return Object.fromEntries(
    await Promise.all(
      sourcePaths.map(async (p) => [p, hash(await readFile(p))]),
    ),
  );
}
function cli(env, args, onLine) {
  const p = spawn(
    process.execPath,
    ["--import", "tsx", "scripts/duli-scheduler.mjs", "local", ...args],
    {
      cwd: process.cwd(),
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "",
    partial = "";
  p.stdout.on("data", (b) => {
    log += b;
    partial += b;
    let at;
    while ((at = partial.indexOf("\n")) >= 0) {
      onLine?.(partial.slice(0, at));
      partial = partial.slice(at + 1);
    }
  });
  p.stderr.on("data", (b) => {
    log += b;
  });
  return {
    p,
    done: once(p, "exit").then(([code, signal]) => ({ code, signal, log })),
  };
}
const call = async (env, ...args) => {
  const r = await cli(env, args).done;
  assert.equal(r.code, 0, r.log);
  const lines = r.log.trim().split("\n").filter(Boolean);
  return lines.length ? JSON.parse(lines.at(-1)) : null;
};
async function prepare() {
  assert.equal(process.platform, "win32");
  const dir = join(root, "reboot", randomUUID()),
    data = join(dir, "data"),
    privateDir = join(dir, ".private");
  await mkdir(data, { recursive: true });
  await mkdir(privateDir);
  const master = randomBytes(32);
  const hub = new LocalHub(join(data, "hub"), master);
  await hub.close();
  await writeFile(
    join(privateDir, "test-vault.json"),
    JSON.stringify({ synthetic: true, master: master.toString("base64") }),
  );
  const env = {
    ...process.env,
    CPA_VAULT_KEY: master.toString("base64"),
    DULI_SCHED_DATA: data,
  };
  await call(env, "enable-checkpoints");
  const task = randomUUID(),
    input = "真实Windows重启检查点\u{1F5E1}".repeat(900),
    cap = "summarize",
    boot = await bootIdentity();
  await call(env, "enqueue", task, cap, input, randomUUID());
  let ready, workerPid;
  const received = new Promise((ok) => (ready = ok));
  const worker = cli(
    env,
    ["run", cap, "--once", "--hold-checkpoint-ms", "600000"],
    (line) => {
      try {
        const v = JSON.parse(line);
        if (v.pid) workerPid = v.pid;
        if (v.checkpointReady) ready(v.checkpointReady);
      } catch {}
    },
  );
  const marker = await Promise.race([
    received,
    worker.done.then((r) => {
      throw Error("REBOOT_PREPARATION_WORKER_EXITED " + r.log);
    }),
  ]);
  const db = new DatabaseSync(join(data, "hub", "hub.db"), { readOnly: true });
  const cp = db
      .prepare("SELECT * FROM sched_checkpoints WHERE id=?")
      .get(marker.checkpointId),
    t = db
      .prepare("SELECT status,epoch,current_id FROM sched_tasks WHERE id=?")
      .get(task);
  assert.equal(t.status, "RUNNING");
  assert.equal(JSON.parse(cp.payload).stage, "computed");
  db.close();
  const m = {
    preparedAt: new Date().toISOString(),
    taskId: task,
    capability: cap,
    data,
    privateDir,
    checkpointId: marker.checkpointId,
    checkpointDigest: cp.digest,
    checkpointVersion: Number(cp.seq),
    oldExecution: t.current_id,
    oldEpoch: Number(t.epoch),
    workerPid,
    supervisorPid: worker.p.pid,
    bootBefore: boot,
    expected: hash(
      JSON.stringify({
        characters: [...input].length,
        bytes: Buffer.byteLength(input),
      }),
    ),
    sourceHashes: await sourceHashes(),
  };
  const path = join(dir, "manifest.json");
  await writeFile(path, JSON.stringify(m, null, 2));
  await writeFile(active, JSON.stringify({ manifest: path }, null, 2));
  console.log("REBOOT_READY " + path);
  const status = await worker.done;
  await writeFile(
    join(dir, "premature-worker-exit.json"),
    JSON.stringify(status, null, 2),
  );
  throw Error("WORKER_EXITED_BEFORE_REQUESTED_OS_RESTART");
}
async function verify() {
  assert.equal(process.platform, "win32");
  const pointer = JSON.parse(await readFile(active, "utf8")),
    m = JSON.parse(await readFile(pointer.manifest, "utf8")),
    boot = await bootIdentity();
  assert.equal(boot.hostId, m.bootBefore.hostId);
  assert.notEqual(
    boot.bootId,
    m.bootBefore.bootId,
    "Actual Windows reboot has not occurred",
  );
  assert.ok(Date.parse(boot.bootTime) > Date.parse(m.bootBefore.bootTime));
  assert.deepEqual(
    await sourceHashes(),
    m.sourceHashes,
    "source changed after pre-reboot verification",
  );
  const { master } = JSON.parse(
    await readFile(join(m.privateDir, "test-vault.json"), "utf8"),
  );
  const env = {
    ...process.env,
    CPA_VAULT_KEY: master,
    DULI_SCHED_DATA: m.data,
  };
  const stopped = await call(
    env,
    "recover-boot",
    m.taskId,
    m.bootBefore.bootId,
  );
  assert.equal(stopped.status, "PAUSED");
  const pause = await call(env, "inspect", m.taskId);
  await call(
    env,
    "recover",
    m.taskId,
    m.checkpointId,
    String(pause.revision),
    randomUUID(),
  );
  const run = await cli(env, ["run", m.capability, "--once"]).done;
  assert.equal(run.code, 0, run.log);
  const after = await call(env, "inspect", m.taskId);
  assert.equal(after.status, "SUCCEEDED");
  assert.equal(after.result, m.expected);
  assert.ok(after.epoch > m.oldEpoch);
  assert.equal(after.attempt, 2);
  const db = new DatabaseSync(join(m.data, "hub", "hub.db"), {
    readOnly: true,
  });
  const cp = db
    .prepare("SELECT digest FROM sched_checkpoints WHERE id=?")
    .get(m.checkpointId);
  assert.equal(cp.digest, m.checkpointDigest);
  const old = db
    .prepare("SELECT status FROM sched_executions WHERE id=?")
    .get(m.oldExecution);
  assert.equal(old.status, "FENCED");
  const count = db
    .prepare("SELECT count(*) n FROM sched_artifacts WHERE task_id=?")
    .get(m.taskId);
  assert.equal(count.n, 1);
  const events = db
    .prepare(
      "SELECT seq,kind,at_ms,execution_id FROM sched_events WHERE task_id=? ORDER BY seq",
    )
    .all(m.taskId);
  db.close();
  const report = {
    status: "passed",
    actualWindowsRestart: true,
    verifiedAt: new Date().toISOString(),
    taskId: m.taskId,
    checkpointId: m.checkpointId,
    digest: m.checkpointDigest,
    bootBefore: m.bootBefore,
    bootAfter: boot,
    oldExecution: m.oldExecution,
    oldEpoch: m.oldEpoch,
    newEpoch: after.epoch,
    attempt: after.attempt,
    oldExecutionStatus: old.status,
    finalStatus: after.status,
    oneCandidate: true,
    events,
  };
  await mkdir(join(root, "evidence"), { recursive: true });
  await writeFile(
    join(root, "evidence", "windows-reboot.json"),
    JSON.stringify(report, null, 2),
  );
  console.log("WINDOWS_REBOOT_PASS");
  execFileSync(process.env.PYTHON || 'python',['-X','utf8','work/tasks/duli-p138/finalize.py'],{cwd:process.cwd(),stdio:'inherit',windowsHide:true});
}
try {
  if (process.argv[2] === "prepare") await prepare();
  else if (process.argv[2] === "verify") await verify();
  else throw Error("Usage prepare|verify");
} catch (e) {
  if (process.argv[2] === "verify") {
    await mkdir(join(root, "evidence"), { recursive: true });
    await writeFile(
      join(root, "evidence", "windows-reboot.json"),
      JSON.stringify(
        {
          status: "failed",
          verifiedAt: new Date().toISOString(),
          error: String(e.stack || e),
        },
        null,
        2,
      ),
    );
  }
  console.error(String(e.stack || e));
  process.exitCode = 1;
}
