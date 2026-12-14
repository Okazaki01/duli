// P1.3.8 production CLI / Worker recovery tests. All data and child processes are isolated to this task.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import express from "express";
import cookieParser from "cookie-parser";
import pg from "pg";
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  GetBucketVersioningCommand,
  PutObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { pgStore, sqliteStore } from "../packages/scheduler/src/stores.ts";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile, access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { nativeProcess } from "../packages/scheduler/native-process.mjs";

const root = resolve("work/tasks/duli-p138"),
  runRoot = join(root, "tmp", `integration-${randomUUID()}`),
  evidence = join(root, "evidence");
await mkdir(runRoot, { recursive: true });
await mkdir(evidence, { recursive: true });
const cases = [],
  processes = new Set(),
  runId = randomUUID(),
  docker = promisify(execFile);
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const safeError = (e) =>
  String(e?.stack || e)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, "[redacted database URL]")
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]");
const mark = (name, data = {}) => {
  cases.push({ case: name, status: "passed", ...data });
  console.log("PASS " + name);
};
function launch(env, ...args) {
  const p = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "scripts/duli-scheduler.mjs",
      env.DULI_SCHED_MODE ?? "local",
      ...args,
    ],
    { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  processes.add(p);
  const records = [];
  let buffer = "",
    stderr = "";
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const i = buffer.indexOf("\n");
      if (i < 0) break;
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line)
        try {
          records.push(JSON.parse(line));
        } catch {}
    }
  });
  p.stderr.setEncoding("utf8");
  p.stderr.on("data", (data) => (stderr += data));
  const done = new Promise((ok, no) => {
    p.once("error", no);
    p.once("exit", (code, signal) => {
      processes.delete(p);
      ok({ code, signal, records, stderr });
    });
  });
  return { p, records, done };
}
async function recordFrom(run, predicate) {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    const item = run.records.find(predicate);
    if (item) return item;
    if (run.p.exitCode !== null || run.p.signalCode !== null) {
      const ended = await run.done;
      throw Error("CLI_EXITED_EARLY " + ended.stderr);
    }
    await wait(50);
  }
  throw Error("CLI_RECORD_TIMEOUT");
}
async function call(env, ...args) {
  const result = await launch(env, ...args).done;
  assert.equal(result.code, 0, result.stderr);
  return result.records.at(-1) ?? null;
}
async function readDB(data, query, ...params) {
  const db = new DatabaseSync(join(data, "hub", "hub.db"), { readOnly: true });
  try {
    return db.prepare(query).all(...params);
  } finally {
    db.close();
  }
}
async function taskFixture(
  name,
  { once: runOnce = true, holdMs = 60000 } = {},
) {
  const data = join(runRoot, name);
  await mkdir(data, { recursive: true });
  const master = randomBytes(32);
  await new LocalHub(join(data, "hub"), master).close();
  const env = {
    ...process.env,
    CPA_VAULT_KEY: master.toString("base64"),
    DULI_SCHED_DATA: data,
    DULI_SCHED_MODE: "local",
  };
  await call(env, "enable-checkpoints");
  const taskId = randomUUID(),
    input = "long running synthetic 中文😀 CPA task ".repeat(130);
  await call(env, "enqueue", taskId, "summarize", input);
  const run = launch(
    env,
    "run",
    "summarize",
    ...(runOnce ? ["--once"] : []),
    "--hold-checkpoint-ms",
    String(holdMs),
  );
  const head = await recordFrom(
    run,
    (x) => Number.isInteger(x.pid) && x.capability === "summarize",
  );
  const ready = await recordFrom(
    run,
    (x) => x.checkpointReady?.taskId === taskId,
  );
  const runtime = (
    await readDB(
      data,
      "SELECT r.*,h.host_id,h.boot_id,h.process_birth FROM sched_runtime r JOIN sched_runtime_hosts h ON h.execution_id=r.execution_id WHERE r.task_id=?",
      taskId,
    )
  )[0];
  assert.ok(runtime);
  assert.equal(Number(runtime.pid), head.pid);
  assert.ok(runtime.process_birth);
  const cp = (
    await readDB(
      data,
      "SELECT * FROM sched_checkpoints WHERE id=?",
      ready.checkpointReady.checkpointId,
    )
  )[0];
  assert.equal(cp.task_id, taskId);
  assert.equal(JSON.parse(cp.payload).stage, "computed");
  return {
    data,
    env,
    taskId,
    input,
    run,
    head,
    ready: ready.checkpointReady,
    runtime,
    checkpoint: cp,
  };
}
async function confirmRecovery(f, paused) {
  assert.equal(paused.status, "PAUSED");
  const before = await call(f.env, "inspect", f.taskId);
  assert.equal(before.status, "PAUSED");
  const resumed = await call(
    f.env,
    "recover",
    f.taskId,
    f.ready.checkpointId,
    String(before.revision),
    randomUUID(),
  );
  assert.equal(resumed.status, "QUEUED");
  const afterRun = await launch(f.env, "run", "summarize", "--once").done;
  assert.equal(afterRun.code, 0, afterRun.stderr);
  assert.ok(afterRun.records.some((x) => x.processed === 1));
  const final = await call(f.env, "inspect", f.taskId);
  const expected = createHash("sha256")
    .update(
      JSON.stringify({
        characters: [...f.input].length,
        bytes: Buffer.byteLength(f.input),
      }),
    )
    .digest("hex");
  assert.equal(final.status, "SUCCEEDED");
  assert.equal(final.result, expected);
  assert.ok(final.epoch > Number(f.checkpoint.epoch));
  const candidates = await readDB(
    f.data,
    "SELECT count(*) n FROM sched_artifacts WHERE task_id=?",
    f.taskId,
  );
  assert.equal(Number(candidates[0].n), 1);
  const executions = await readDB(
    f.data,
    "SELECT id,epoch,status FROM sched_executions WHERE task_id=? ORDER BY epoch",
    f.taskId,
  );
  const events = await readDB(
    f.data,
    "SELECT seq,kind,at_ms,execution_id FROM sched_events WHERE task_id=? ORDER BY seq",
    f.taskId,
  );
  assert.equal(executions.length, 2);
  assert.equal(executions[0].status, "FENCED");
  assert.equal(executions[1].status, "SUCCEEDED");
  return {
    taskId: f.taskId,
    checkpointId: f.ready.checkpointId,
    checkpointVersion: f.ready.version,
    firstEpoch: Number(f.checkpoint.epoch),
    newEpoch: final.epoch,
    resultSha256: final.result,
    candidateCount: Number(candidates[0].n),
    executions,
    events,
  };
}
async function workerKilled() {
  const f = await taskFixture("worker-killed");
  const snap = await nativeProcess("snapshot", f.head.pid);
  assert.equal(snap.birth, f.runtime.process_birth);
  const stop = await nativeProcess("stop", f.head.pid, snap.birth);
  assert.equal(stop.status, "stopped");
  const exited = await f.run.done;
  assert.notEqual(exited.code, 0);
  const paused = await call(f.env, "control-info", f.taskId);
  const info = await confirmRecovery(f, paused);
  return {
    ...info,
    workerPid: f.head.pid,
    supervisorPid: f.run.p.pid,
    nativeStop: stop,
  };
}
async function supervisorKilled() {
  const f = await taskFixture("supervisor-killed");
  const birth = (await nativeProcess("snapshot", f.head.pid)).birth;
  assert.equal(birth, f.runtime.process_birth);
  assert.equal(f.run.p.kill("SIGKILL"), true);
  const parentExit = await f.run.done;
  assert.ok(parentExit.code !== null || parentExit.signal !== null);
  const orphan = await call(f.env, "recover-orphan", f.taskId);
  assert.equal(orphan.status, "PAUSED");
  const paused = await call(f.env, "control-info", f.taskId),
    info = await confirmRecovery(f, paused);
  return {
    ...info,
    supervisorPid: f.run.p.pid,
    supervisorExit: { code: parentExit.code, signal: parentExit.signal },
    workerPid: f.head.pid,
    orphan,
  };
}
async function orphanOldTaskCannotAffectCurrentWorker() {
  const f = await taskFixture("continuous-worker", {
    once: false,
    holdMs: 10000,
  });
  const oldBirth = (await nativeProcess("snapshot", f.head.pid)).birth;
  const nextTask = randomUUID();
  await call(
    f.env,
    "enqueue",
    nextTask,
    "summarize",
    "a different long synthetic task " + randomUUID(),
  );
  const nextReady = (
    await recordFrom(f.run, (x) => x.checkpointReady?.taskId === nextTask)
  ).checkpointReady;
  const prior = await call(f.env, "inspect", f.taskId),
    current = await call(f.env, "inspect", nextTask);
  assert.equal(prior.status, "SUCCEEDED");
  assert.equal(current.status, "RUNNING");
  const currentRuntime = (
    await readDB(
      f.data,
      "SELECT r.pid,h.process_birth FROM sched_runtime r JOIN sched_runtime_hosts h ON h.execution_id=r.execution_id WHERE r.task_id=?",
      nextTask,
    )
  )[0];
  assert.equal(Number(currentRuntime.pid), f.head.pid);
  assert.equal(currentRuntime.process_birth, oldBirth);
  const orphanAttempt = await launch(f.env, "recover-orphan", f.taskId).done;
  assert.notEqual(
    orphanAttempt.code,
    0,
    "a succeeded task cannot recover/terminate a Worker now serving another task",
  );
  const stillAlive = await nativeProcess("snapshot", f.head.pid);
  assert.equal(stillAlive.birth, oldBirth);
  const after = await call(f.env, "inspect", nextTask);
  assert.equal(after.status, "RUNNING");
  assert.equal(after.authorized, true);
  await call(f.env, "cancel", nextTask, String(after.revision));
  await f.run.done;
  const terminal = await call(f.env, "inspect", nextTask);
  assert.equal(terminal.status, "CANCELLED");
  return {
    succeededTask: f.taskId,
    activeTask: nextTask,
    workerPid: f.head.pid,
    orphanCommandExitCode: orphanAttempt.code,
    workerSurvived: true,
    activeTaskStayedRunning: true,
    terminalStatus: terminal.status,
    checkpointId: nextReady.checkpointId,
  };
}

async function localCheckpointPinProtectsPhysicalObject() {
  const data = join(runRoot, "pin-protection");
  await mkdir(data, { recursive: true });
  const master = randomBytes(32);
  await new LocalHub(join(data, "hub"), master).close();
  const env = {
    ...process.env,
    CPA_VAULT_KEY: master.toString("base64"),
    DULI_SCHED_DATA: data,
    DULI_SCHED_MODE: "local",
  };
  await call(env, "enable-checkpoints");
  const hub = new LocalHub(join(data, "hub"), master),
    raw = new DatabaseSync(join(data, "hub", "hub.db"));
  let child;
  try {
    const identity = (
        await hub.call({
          trustedScheduler: true,
          method: "GET",
          url: "/internal-scheduler-identity",
        })
      ).json,
      owner = identity.authority;
    const source = Buffer.from(
      "synthetic source physically retained by recovery checkpoint",
    );
    const spec = {
      operationId: randomUUID(),
      filename: "source.txt",
      size: source.length,
      sha256: createHash("sha256").update(source).digest("hex"),
      mime: "text/plain",
      name: "synthetic source",
      category: "document",
      sourceType: "private",
    };
    const uploaded = (
      await hub.call({ method: "POST", url: "/imports", json: spec })
    ).json;
    await hub.call({
      method: "PUT",
      url: "/imports/" + uploaded.id + "/parts/1",
      bytes: source,
    });
    const asset = (
      await hub.call({
        method: "POST",
        url: "/imports/" + uploaded.id + "/finish",
        json: {},
      })
    ).json;
    assert.equal(asset.state, "ACTIVE");
    const object = raw
        .prepare("SELECT object_id FROM versions WHERE id=?")
        .get(asset.versionId),
      objectPath = join(data, "hub", "objects", object.object_id + "-1.bin");
    await access(objectPath);
    const scheduler = new Scheduler(sqliteStore(raw), {
        authority: owner,
        mode: "local",
        leaseMs: 30000,
        heartbeatMs: 120000,
      }),
      task = randomUUID(),
      workerId = randomUUID();
    await scheduler.enqueue(owner, task, "verify", "pin-protection-synthetic");
    await scheduler.setPolicy(owner, task, {
      assetId: asset.assetId,
      versionId: asset.versionId,
      budget: 1,
    });
    const credential = await scheduler.authorize(workerId, owner, ["verify"]),
      session = await scheduler.register(workerId, credential),
      ticket = await scheduler.claim(session, randomUUID());
    child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      windowsHide: true,
      stdio: "ignore",
    });
    processes.add(child);
    await once(child, "spawn");
    const childExited = new Promise((ok) =>
        child.once("exit", (code, signal) => {
          processes.delete(child);
          ok({ code, signal });
        }),
      ),
      nonce = randomUUID();
    await scheduler.bindRuntime(
      owner,
      task,
      ticket.executionId,
      ticket.epoch,
      child.pid,
      nonce,
      "",
      "",
    );
    const cp = await scheduler.checkpoints.write(
      session,
      ticket,
      randomUUID(),
      { stage: "input-boundary" },
      1200,
    );
    const pin = raw
      .prepare("SELECT * FROM sched_checkpoint_pins WHERE checkpoint_id=?")
      .get(cp.checkpointId);
    assert.equal(pin.version_id, asset.versionId);
    assert.equal(pin.released_ms, null);
    await hub.call({
      method: "POST",
      url: "/assets/" + asset.assetId + "/trash",
      json: {},
    });
    await assert.rejects(
      () =>
        hub.call({
          method: "POST",
          url: "/assets/" + asset.assetId + "/purge",
          json: {},
        }),
      /保留|IN_USE/,
    );
    await access(objectPath);
    const taskInfo = await scheduler.inspect(owner, task);
    await scheduler.control(
      owner,
      task,
      "cancel",
      randomUUID(),
      taskInfo.revision,
    );
    assert.equal(child.kill(), true);
    const exit = await childExited;
    assert.ok(exit.code !== null || exit.signal !== null);
    const proof = JSON.stringify({
      executionId: ticket.executionId,
      epoch: ticket.epoch,
      handleNonce: nonce,
      process: {
        status: "stopped",
        target: "child-process",
        identity: String(child.pid),
        before: { pid: child.pid },
        after: { exitCode: exit.code, signalCode: exit.signal },
      },
      containers: [],
    });
    assert.equal(
      (
        await scheduler.stopped(
          owner,
          task,
          ticket.executionId,
          ticket.epoch,
          proof,
        )
      ).status,
      "CANCELLED",
    );
    const expires = Number(
      raw
        .prepare("SELECT expires_ms FROM sched_checkpoints WHERE id=?")
        .get(cp.checkpointId).expires_ms,
    );
    await wait(Math.max(0, expires - Date.now() + 100));
    await scheduler.checkpoints.clean(owner, 32);
    assert.notEqual(
      raw
        .prepare(
          "SELECT released_ms FROM sched_checkpoint_pins WHERE checkpoint_id=?",
        )
        .get(cp.checkpointId).released_ms,
      null,
    );
    await hub.call({
      method: "POST",
      url: "/assets/" + asset.assetId + "/purge",
      json: {},
    });
    await assert.rejects(
      () => access(objectPath),
      (error) => error?.code === "ENOENT",
    );
    assert.equal(
      raw
        .prepare("SELECT state FROM retention WHERE asset_id=?")
        .get(asset.assetId).state,
      "purged",
    );
    return {
      assetId: asset.assetId,
      versionId: asset.versionId,
      checkpointId: cp.checkpointId,
      whilePinned: "IN_USE",
      objectPresentBeforeCleanup: true,
      taskStatus: "CANCELLED",
      afterCleanup: "purged",
      objectAbsentAfterPurge: true,
    };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit").catch(() => {});
    }
    raw.close();
    await hub.close();
  }
}

async function nativePidReuse() {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    windowsHide: true,
    stdio: "ignore",
  });
  processes.add(child);
  const exited = new Promise((ok, no) => {
    child.once("error", no);
    child.once("exit", (code, signal) => {
      processes.delete(child);
      ok({ code, signal });
    });
  });
  try {
    await once(child, "spawn");
    const before = await nativeProcess("snapshot", child.pid);
    const wrongBirth = (BigInt(before.birth) + 1n).toString(),
      refusal = await nativeProcess("stop", child.pid, wrongBirth);
    assert.equal(refusal.action, "pid-reused-left-alone");
    const after = await nativeProcess("snapshot", child.pid);
    assert.equal(after.birth, before.birth);
    const stopped = await nativeProcess("stop", child.pid, before.birth);
    assert.equal(stopped.status, "stopped");
    const exit = await exited;
    assert.ok(exit.code !== null || exit.signal !== null);
    return {
      pid: child.pid,
      wrongBirthAction: refusal.action,
      realProcessStillAliveAfterWrongBirth: true,
      correctBirthAction: stopped.action,
      exit,
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
  }
}
async function makeS3() {
  const short = runId.replaceAll("-", "").slice(0, 12),
    name = "duli-p138-" + short,
    data = join(runRoot, "s3-data"),
    config = join(runRoot, "s3-config.json");
  await mkdir(data, { recursive: true });
  const key = randomBytes(16).toString("hex"),
    secret = randomBytes(32).toString("hex");
  await writeFile(
    config,
    JSON.stringify({
      identities: [
        {
          name: "p138-synthetic",
          credentials: [{ accessKey: key, secretKey: secret }],
          actions: ["Admin", "Read", "Write", "List", "Tagging"],
        },
      ],
    }),
    { flag: "wx" },
  );
  const port = await freePort(),
    endpoint = `http://127.0.0.1:${port}`;
  const args = [
    "run",
    "-d",
    "--name",
    name,
    "--label",
    `duli.p138=${runId}`,
    "--user",
    "1000:1000",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--memory",
    "1g",
    "--cpus",
    "1",
    "--pids-limit",
    "128",
    "--log-opt",
    "max-size=5m",
    "--tmpfs",
    "/tmp:size=64m",
    "--publish",
    `127.0.0.1:${port}:8333`,
    "--mount",
    `type=bind,source=${data},target=/data`,
    "--mount",
    `type=bind,source=${config},target=/config.json,readonly`,
    "chrislusf/seaweedfs@sha256:57877e32bb90073b37dc109b438ba66e84fd5ed9ced5f5c04f56444ef243ce59",
    "mini",
    "-dir=/data",
    "-ip=127.0.0.1",
    "-ip.bind=0.0.0.0",
    "-s3.config=/config.json",
    "-master.volumeSizeLimitMB=128",
    "-volume.max=4",
    "-admin.ui=false",
    "-webdav=false",
  ];
  const { stdout } = await docker("docker", args, {
    windowsHide: true,
    timeout: 40000,
  });
  const containerId = stdout.trim();
  assert.match(containerId, /^[a-f0-9]{64}$/);
  const c = new S3Client({
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: key, secretAccessKey: secret },
    maxAttempts: 1,
  });
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        await c.send(new HeadBucketCommand({ Bucket: name }));
        ready = true;
        break;
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 404) {
          await c.send(new CreateBucketCommand({ Bucket: name }));
          ready = true;
          break;
        }
        await wait(250);
      }
    }
    if (!ready) throw Error("S3_READY_TIMEOUT");
    await c.send(
      new PutBucketVersioningCommand({
        Bucket: name,
        VersioningConfiguration: { Status: "Enabled" },
      }),
    );
    assert.equal(
      (await c.send(new GetBucketVersioningCommand({ Bucket: name }))).Status,
      "Enabled",
    );
  } catch (error) {
    c.destroy();
    await docker("docker", ["stop", "--time", "3", containerId], {
      windowsHide: true,
      timeout: 10000,
    }).catch(() => {});
    throw error;
  }
  async function command(action) {
    const inspected = JSON.parse(
      (
        await docker("docker", ["inspect", containerId], {
          windowsHide: true,
          timeout: 10000,
        })
      ).stdout,
    )[0];
    assert.equal(inspected.Id, containerId);
    assert.equal(inspected.Config.Labels["duli.p138"], runId);
    return docker("docker", [action, containerId], {
      windowsHide: true,
      timeout: 15000,
    });
  }
  return {
    name,
    endpoint,
    key,
    secret,
    c,
    containerId,
    stop: () => command("stop"),
    start: () => command("start"),
    close: async () => {
      c.destroy();
      const x = JSON.parse(
        (
          await docker("docker", ["inspect", containerId], {
            windowsHide: true,
            timeout: 10000,
          })
        ).stdout,
      )[0];
      if (x.State.Running) await command("stop");
      await docker("docker", ["rm", containerId], {
        windowsHide: true,
        timeout: 10000,
      });
    },
  };
}

async function cloudSourceResourceRecovery() {
  const saved = {};
  for (const k of [
    "IDENTITY_DATABASE_URL",
    "APP_DATABASE_URL",
    "WORKER_DATABASE_URL",
    "SCHEDULER_DATABASE_URL",
    "DULI_S3_ENDPOINT",
    "DULI_S3_BUCKET",
    "DULI_S3_ACCESS_KEY_ID",
    "DULI_S3_SECRET_ACCESS_KEY",
    "NODE_ENV",
  ])
    saved[k] = process.env[k];
  let s3, runtime, db, hub, server, pool, run;
  try {
    s3 = await makeS3();
    runtime = await startDatabase({
      directory: join(runRoot, "cloud-postgres"),
    });
    const owner = randomUUID();
    await runtime.admin.query(
      "INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
      [owner, `${owner}@p138.invalid`, "P138 synthetic", "synthetic"],
    );
    const asset = randomUUID(),
      version = randomUUID(),
      key = "p138/" + randomUUID() + ".txt",
      body = Buffer.from("synthetic CPA source asset"),
      digest = createHash("sha256").update(body).digest("hex");
    const stored = await s3.c.send(
      new PutObjectCommand({ Bucket: s3.name, Key: key, Body: body }),
    );
    assert.ok(stored.VersionId);
    await runtime.admin.query(
      "INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,review,revision) VALUES($1,$2,'private','source','document','private','test','private-use','approved',1)",
      [asset, owner],
    );
    await runtime.admin.query(
      "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state,storage_bucket) VALUES($1,$2,1,'source.txt','text/plain',$3,$4,$5,$6,'ACTIVE',$7)",
      [version, asset, body.length, digest, key, stored.VersionId, s3.name],
    );
    Object.assign(process.env, runtime.env, {
      DULI_S3_ENDPOINT: s3.endpoint,
      DULI_S3_BUCKET: s3.name,
      DULI_S3_ACCESS_KEY_ID: s3.key,
      DULI_S3_SECRET_ACCESS_KEY: s3.secret,
      NODE_ENV: "test",
    });
    const [{ Database }, { Identity }, { createHubRouter }] = await Promise.all(
      [
        import("../services/api/src/database.ts"),
        import("../services/api/src/identity.ts"),
        import("../services/api/src/hub/router.ts"),
      ],
    );
    db = new Database();
    hub = createHubRouter(db, new Identity(db));
    const app = express();
    app.use(cookieParser());
    app.use(express.json({ limit: "600kb" }));
    app.use("/api/v2/hub", hub.router);
    app.use((err, _req, res, _next) => {
      const status =
        typeof err.getStatus === "function" ? err.getStatus() : 500;
      const value =
        typeof err.getResponse === "function"
          ? err.getResponse()
          : { code: String(err.message) };
      res.status(status).json(value);
    });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const token = randomBytes(32).toString("hex"),
      csrf = randomBytes(32).toString("hex");
    await runtime.admin.query(
      "INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at) VALUES($1,$2,$3,$4,'synthetic device',now()+interval '1 hour')",
      [
        randomUUID(),
        owner,
        createHash("sha256").update(token).digest("hex"),
        csrf,
      ],
    );
    async function request(path, method = "GET", body) {
      const response = await fetch(origin + "/api/v2/hub" + path, {
        method,
        headers: {
          Cookie: `cpa_session=${token}`,
          "X-CSRF-Token": csrf,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      });
      const text = await response.text();
      return { status: response.status, data: text ? JSON.parse(text) : null };
    }
    const authority = (await runtime.admin.query("SELECT id FROM hub.instance"))
      .rows[0].id;
    pool = new pg.Pool({
      connectionString: runtime.env.SCHEDULER_DATABASE_URL,
      max: 2,
    });
    const scheduler = new Scheduler(pgStore(pool), {
      authority,
      mode: "cloud",
    });
    const taskId = randomUUID(),
      input = "synthetic source-bound task " + randomUUID();
    await scheduler.enqueue(owner, taskId, "verify", input);
    await scheduler.setPolicy(owner, taskId, {
      assetId: asset,
      versionId: version,
      budget: 1,
    });
    const env = {
      ...process.env,
      DULI_SCHED_MODE: "cloud",
      DULI_SCHED_OWNER: owner,
    };
    run = launch(
      env,
      "run",
      "verify",
      "--once",
      "--hold-checkpoint-ms",
      "60000",
    );
    const head = await recordFrom(run, (x) => Number.isInteger(x.pid));
    const ready = (
      await recordFrom(run, (x) => x.checkpointReady?.taskId === taskId)
    ).checkpointReady;
    const workerSnapshot = await nativeProcess("snapshot", head.pid);
    assert.equal(
      (await nativeProcess("stop", head.pid, workerSnapshot.birth)).status,
      "stopped",
    );
    await run.done;
    const paused = await call(env, "inspect", taskId);
    assert.equal(paused.status, "PAUSED");
    const healthyList = await request(`/scheduling/jobs/${taskId}/checkpoints`);
    assert.equal(healthyList.status, 200, JSON.stringify(healthyList.data));
    await s3.stop();
    const requestId = randomUUID(),
      recoverBody = {
        checkpointId: ready.checkpointId,
        expectedRevision: paused.revision,
        requestId,
      };
    const unavailable = await request(
      `/scheduling/jobs/${taskId}/recover`,
      "POST",
      recoverBody,
    );
    assert.notEqual(unavailable.status, 200);
    assert.equal((await call(env, "inspect", taskId)).status, "PAUSED");
    await s3.start();
    for (let i = 0; i < 40; i++) {
      try {
        await s3.c.send(new HeadBucketCommand({ Bucket: s3.name }));
        break;
      } catch {
        await wait(250);
      }
    }
    const recovered = await request(
      `/scheduling/jobs/${taskId}/recover`,
      "POST",
      recoverBody,
    );
    assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
    assert.equal(recovered.data.status, "QUEUED");
    // The S3 object becomes unavailable after resume is accepted, before a new Worker claims it.
    await s3.stop();
    const blockedWorker = await launch(env, "run", "verify", "--once").done;
    assert.notEqual(
      blockedWorker.code,
      0,
      "cloud CLI must not run or complete a source-dependent task when the object service is unavailable",
    );
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.sched_artifacts WHERE task_id=$1",
            [taskId],
          )
        ).rows[0].n,
      ),
      0,
    );
    await s3.start();
    for (let i = 0; i < 40; i++) {
      try {
        await s3.c.send(new HeadBucketCommand({ Bucket: s3.name }));
        break;
      } catch {
        await wait(250);
      }
    }
    const afterBlocked = await call(env, "inspect", taskId);
    if (afterBlocked.status === "PAUSED") {
      const checkpoints = await request(
        `/scheduling/jobs/${taskId}/checkpoints`,
      );
      assert.equal(checkpoints.status, 200, JSON.stringify(checkpoints.data));
      const latest = checkpoints.data[0]?.id;
      assert.ok(latest);
      const again = await request(
        `/scheduling/jobs/${taskId}/recover`,
        "POST",
        {
          checkpointId: latest,
          expectedRevision: afterBlocked.revision,
          requestId: randomUUID(),
        },
      );
      assert.equal(
        again.status,
        200,
        "recovery following failure before a fresh checkpoint must remain possible: " +
          JSON.stringify(again.data),
      );
    } else assert.equal(afterBlocked.status, "QUEUED");
    const after = await launch(env, "run", "verify", "--once").done;
    assert.equal(after.code, 0, after.stderr);
    const final = await call(env, "inspect", taskId);
    assert.equal(final.status, "SUCCEEDED");
    const c = (
      await runtime.admin.query(
        "SELECT count(*) n FROM hub.sched_artifacts WHERE task_id=$1",
        [taskId],
      )
    ).rows[0];
    assert.equal(Number(c.n), 1);
    // A second, independent source verifies the real cloud retention bridge and object deletion.
    const protectedAsset = randomUUID(),
      protectedVersion = randomUUID(),
      protectedKey = "p138/" + randomUUID() + ".txt",
      protectedBody = Buffer.from("synthetic retained cloud source");
    const protectedStore = await s3.c.send(
      new PutObjectCommand({
        Bucket: s3.name,
        Key: protectedKey,
        Body: protectedBody,
      }),
    );
    assert.ok(protectedStore.VersionId);
    await runtime.admin.query(
      "INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,review,revision) VALUES($1,$2,'private','protected-source','document','private','test','private-use','approved',1)",
      [protectedAsset, owner],
    );
    await runtime.admin.query(
      "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state,storage_bucket) VALUES($1,$2,1,'protected.txt','text/plain',$3,$4,$5,$6,'ACTIVE',$7)",
      [
        protectedVersion,
        protectedAsset,
        protectedBody.length,
        createHash("sha256").update(protectedBody).digest("hex"),
        protectedKey,
        protectedStore.VersionId,
        s3.name,
      ],
    );
    const pinTask = randomUUID(),
      pinWorker = randomUUID();
    await scheduler.enqueue(
      owner,
      pinTask,
      "verify",
      "synthetic protected asset task",
    );
    await scheduler.setPolicy(owner, pinTask, {
      assetId: protectedAsset,
      versionId: protectedVersion,
      budget: 1,
    });
    const credential = await scheduler.authorize(pinWorker, owner, ["verify"]),
      session = await scheduler.register(pinWorker, credential),
      ticket = await scheduler.claim(session, randomUUID());
    const proc = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      windowsHide: true,
      stdio: "ignore",
    });
    processes.add(proc);
    await once(proc, "spawn");
    const procExited = new Promise((ok) =>
        proc.once("exit", (code, signal) => {
          processes.delete(proc);
          ok({ code, signal });
        }),
      ),
      nonce = randomUUID();
    try {
      await scheduler.bindRuntime(
        owner,
        pinTask,
        ticket.executionId,
        ticket.epoch,
        proc.pid,
        nonce,
        "",
        "",
      );
      const pinCheckpoint = await scheduler.checkpoints.write(
        session,
        ticket,
        randomUUID(),
        { stage: "input-boundary" },
        1200,
      );
      const pin = (
        await runtime.admin.query(
          "SELECT * FROM hub.sched_checkpoint_pins WHERE checkpoint_id=$1",
          [pinCheckpoint.checkpointId],
        )
      ).rows[0];
      assert.equal(pin.version_id, protectedVersion);
      assert.equal(pin.released_ms, null);
      assert.equal(
        (await request(`/assets/${protectedAsset}/trash`, "POST", {})).status,
        200,
      );
      const protectedPurge = await request(
        `/assets/${protectedAsset}/purge`,
        "POST",
        {},
      );
      assert.equal(protectedPurge.status, 409);
      await s3.c.send(
        new HeadObjectCommand({
          Bucket: s3.name,
          Key: protectedKey,
          VersionId: protectedStore.VersionId,
        }),
      );
      const running = await scheduler.inspect(owner, pinTask);
      await scheduler.control(
        owner,
        pinTask,
        "cancel",
        randomUUID(),
        running.revision,
      );
      assert.equal(proc.kill(), true);
      const exit = await procExited;
      const proof = JSON.stringify({
        executionId: ticket.executionId,
        epoch: ticket.epoch,
        handleNonce: nonce,
        process: {
          status: "stopped",
          target: "child-process",
          identity: String(proc.pid),
          before: { pid: proc.pid },
          after: { exitCode: exit.code, signalCode: exit.signal },
        },
        containers: [],
      });
      assert.equal(
        (
          await scheduler.stopped(
            owner,
            pinTask,
            ticket.executionId,
            ticket.epoch,
            proof,
          )
        ).status,
        "CANCELLED",
      );
      const expiry = Number(
        (
          await runtime.admin.query(
            "SELECT expires_ms FROM hub.sched_checkpoints WHERE id=$1",
            [pinCheckpoint.checkpointId],
          )
        ).rows[0].expires_ms,
      );
      await wait(Math.max(0, expiry - Date.now() + 100));
      await scheduler.checkpoints.clean(owner, 32);
      assert.notEqual(
        (
          await runtime.admin.query(
            "SELECT released_ms FROM hub.sched_checkpoint_pins WHERE checkpoint_id=$1",
            [pinCheckpoint.checkpointId],
          )
        ).rows[0].released_ms,
        null,
      );
      const finalPurge = await request(
        `/assets/${protectedAsset}/purge`,
        "POST",
        {},
      );
      assert.equal(finalPurge.status, 200, JSON.stringify(finalPurge.data));
      await assert.rejects(
        () =>
          s3.c.send(
            new HeadObjectCommand({
              Bucket: s3.name,
              Key: protectedKey,
              VersionId: protectedStore.VersionId,
            }),
          ),
        (e) =>
          e?.$metadata?.httpStatusCode === 404 || e?.name === "NoSuchVersion",
      );
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill();
        await procExited;
      }
    }
    return {
      taskId,
      checkpointId: ready.checkpointId,
      objectVersion: stored.VersionId,
      healthyListStatus: healthyList.status,
      outageStatus: unavailable.status,
      outageCode: unavailable.data?.code,
      restoredStatus: recovered.status,
      blockedWorkerExitCode: blockedWorker.code,
      afterBlockedStatus: afterBlocked.status,
      newEpoch: final.epoch,
      candidateCount: Number(c.n),
      s3ContainerId: s3.containerId,
      physicalPinProtection: {
        assetId: protectedAsset,
        versionId: protectedVersion,
        blockedWhilePinned: true,
        releasedAfterCancellation: true,
        objectVersionRemovedAfterCleanup: true,
      },
    };
  } finally {
    if (run && run.p.exitCode === null && run.p.signalCode === null) {
      run.p.kill();
      await run.done.catch(() => {});
    }
    if (server) await new Promise((ok) => server.close(ok));
    if (hub) await hub.close();
    if (db) await db.close();
    if (pool) await pool.end();
    if (runtime) await runtime.stop();
    if (s3) await s3.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
for (const [name, scenario] of [
  ["killed-worker-with-live-supervisor", workerKilled],
  ["crashed-supervisor-and-native-orphan-handoff", supervisorKilled],
  ["native-process-birth-prevents-pid-reuse-kill", nativePidReuse],
  [
    "local-checkpoint-pin-protects-physical-object",
    localCheckpointPinProtectsPhysicalObject,
  ],
  [
    "old-completed-task-cannot-stop-current-worker",
    orphanOldTaskCannotAffectCurrentWorker,
  ],
  ["cloud-real-s3-outage-and-recovery", cloudSourceResourceRecovery],
]) {
  try {
    mark(name, await scenario());
  } catch (error) {
    cases.push({ case: name, status: "failed", error: safeError(error) });
    console.error("FAIL " + name + " " + safeError(error));
  }
}
for (const process of processes)
  if (process.exitCode === null && process.signalCode === null) {
    process.kill();
  }
const failures = cases.filter((x) => x.status === "failed"),
  report = {
    suite: "P1.3.8 production worker integration",
    generatedAt: new Date().toISOString(),
    status: failures.length ? "failed" : "passed",
    cases,
  };
await writeFile(
  join(evidence, "integration.json"),
  JSON.stringify(report, null, 2) + "\n",
  "utf8",
);
console.log(JSON.stringify(report, null, 2));
if (failures.length) process.exitCode = 1;
