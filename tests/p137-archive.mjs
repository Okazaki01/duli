// P1.3.7 real asset archive tests. Run: node --import tsx tests/p137-archive.mjs
// All databases, accounts, files, container and object data are synthetic and task-scoped.
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { fork, execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import pg from "pg";
import express from "express";
import cookieParser from "cookie-parser";
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  GetBucketVersioningCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { artifactContent } from "../packages/scheduler/src/consistency-schema.ts";
import { pgStore } from "../packages/scheduler/src/stores.ts";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";

const runId = randomUUID(),
  root = resolve(process.env.DULI_P1311_TEST === "1" ? "work/tasks/duli-p1311" : "work/tasks/duli-p137"),
  runRoot = join(root, "tmp", `archive-${runId}`),
  evidence = join(root, "evidence");
await mkdir(runRoot, { recursive: true });
await mkdir(evidence, { recursive: true });
const cases = [];
const safeError = (e) =>
  String(e?.stack || e)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, "[redacted database URL]")
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]");
const mark = (mode, name, data = {}) => {
  cases.push({ mode, case: name, status: "passed", ...data });
  console.log(`PASS ${mode} ${name}`);
};
const sha = (s) => createHash("sha256").update(s).digest("hex");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = promisify(execFile);
class WorkerProcess {
  constructor(invoke) {
    this.invoke = invoke;
    this.pending = new Map();
    this.exited = false;
    const env = Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    );
    this.child = fork(resolve("tests/p137-worker.mjs"), [], {
      env,
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child.stderr.on("data", () => {});
    this.child.on("message", (m) => void this.receive(m));
    this.closed = new Promise((done) =>
      this.child.once("exit", (code, signal) => {
        this.exited = true;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(Error("worker exited"));
        }
        this.pending.clear();
        done({ code, signal });
      }),
    );
  }
  async receive(m) {
    if (m.type === "answer") {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      m.error ? p.reject(Error(m.error)) : p.resolve(m.value);
      return;
    }
    if (m.type !== "request") return;
    try {
      if (
        ![
          "register",
          "claim",
          "complete",
          "validate",
          "renew",
          "beat",
        ].includes(m.method)
      )
        throw Error("FORBIDDEN");
      const value = await this.invoke(m.method, ...m.args);
      if (this.child.connected)
        this.child.send({ type: "response", id: m.id, value });
    } catch (error) {
      if (this.child.connected)
        this.child.send({
          type: "response",
          id: m.id,
          error: safeError(error),
        });
    }
  }
  call(command, args = {}) {
    const id = randomUUID();
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error("WORKER_TIMEOUT"));
      }, 20000);
      this.pending.set(id, { resolve: resolveCall, reject, timer });
      this.child.send({ type: "command", id, command, args }, (error) => {
        if (error && this.pending.delete(id)) {
          clearTimeout(timer);
          reject(error);
        }
      });
    });
  }
  async close() {
    if (!this.exited && this.child.connected) this.child.disconnect();
    await this.closed;
  }
}
async function makeWorker(invoke, owner) {
  const workerId = randomUUID(),
    secret = await invoke("authorize", workerId, owner, ["verify"]);
  const worker = new WorkerProcess(invoke);
  const init = await worker.call("init", { workerId, secret });
  assert.notEqual(init.pid, process.pid);
  await worker.call("register");
  return worker;
}
async function makeRunning(invoke, owner, worker, source) {
  const taskId = randomUUID();
  await invoke(
    "enqueue",
    owner,
    taskId,
    "verify",
    `synthetic archive result ${taskId}`,
  );
  if (source)
    await invoke("setPolicy", owner, taskId, {
      assetId: source.assetId,
      versionId: source.versionId,
      budget: 1,
    });
  const claimRequestId = randomUUID(),
    ticket = await worker.call("claim", { requestId: claimRequestId });
  assert.equal(ticket.taskId, taskId);
  return { taskId, ticket, claimRequestId };
}
async function makeCandidate(invoke, owner, worker, source) {
  const run = await makeRunning(invoke, owner, worker, source);
  const result = sha(`synthetic result ${run.taskId}`);
  await worker.call("complete", { ticket: run.ticket, result });
  return { ...run, result };
}
async function retryArchive(call, id) {
  let last;
  for (let i = 0; i < 8; i++) {
    try {
      return await call(id);
    } catch (error) {
      last = error;
      await wait(150);
    }
  }
  throw last;
}

async function localSuite() {
  const localDir = join(runRoot, "local");
  await mkdir(localDir, { recursive: true });
  const master = randomBytes(32);
  let hub = new LocalHub(localDir, master);
  const identity = (
    await hub.call({
      trustedScheduler: true,
      method: "GET",
      url: "/internal-scheduler-identity",
    })
  ).json;
  const owner = identity.authority;
  let generation = identity.generation;
  const invoke = async (op, ...args) =>
    (
      await hub.call({
        trustedScheduler: true,
        generation,
        method: "POST",
        url: "/internal-scheduler",
        json: { op, args },
      })
    ).json;
  const oldSnapshots=[];
  if(process.env.DULI_P1311_TEST==="1"){
    for(const target of [1,2]){
      if(target===2)await invoke("maintain");
      const snapshot=join(runRoot,"legacy-v"+target+".sqlite");
      const connection=new DatabaseSync(join(localDir,"hub.db"));
      try{
        assert.equal(connection.prepare("PRAGMA user_version").get().user_version,target);
        connection.prepare("VACUUM INTO ?").run(snapshot);
      }finally{connection.close();}
      oldSnapshots.push(snapshot);
    }
  }
  await invoke("consistency:ready", owner);
  let db = new DatabaseSync(join(localDir, "hub.db"));
  db.exec("PRAGMA busy_timeout=4000");
  let worker = await makeWorker(invoke, owner);
  const api = async (method, url, json, bytes) =>
    (await hub.call({ method, url, json, bytes })).json;
  try {
    const a = await makeCandidate(invoke, owner, worker);
    if (process.env.DULI_P1311_TEST === "1") {
      await invoke("events:ready",owner);
      const declined = await makeCandidate(invoke, owner, worker);
      const id = db.prepare("SELECT id FROM sched_artifacts WHERE task_id=?").get(declined.taskId).id;
      const url = "/task-artifacts/" + id;
      const preview = await api("GET", url + "/preview");
      assert.equal(sha(preview.text), preview.sha256);
      assert.equal(preview.executionId, declined.ticket.executionId);
      const decision = {requestId:randomUUID(),expectedRevision:0};
      const beforeRefusal=join(runRoot,"before-refusal.sqlite");
      db.prepare("VACUUM INTO ?").run(beforeRefusal);
      const rejected = await api("POST",url+"/reject",decision);
      assert.equal(db.prepare("PRAGMA user_version").get().user_version,8);
      assert.throws(()=>db.prepare("UPDATE sched_artifacts SET approval_id=? WHERE id=?").run(randomUUID(),id),/ARTIFACT_REJECTED/);
      for (const file of [beforeRefusal,...oldSnapshots]){
      const staged=new DatabaseSync(file);
      try {
        const {preserveLiveScheduler}=await import("../scripts/preserve-live-scheduler.mjs");
        preserveLiveScheduler(db,staged);
        assert.equal(staged.prepare("PRAGMA user_version").get().user_version,8);
        assert.throws(()=>staged.prepare("UPDATE sched_artifacts SET approval_id=? WHERE id=?").run(randomUUID(),id),/ARTIFACT_REJECTED/);
      } finally {staged.close();}
      }
      assert.deepEqual(await api("POST",url+"/reject",decision),rejected);
      await assert.rejects(api("POST",url+"/approve",{requestId:randomUUID(),expectedRevision:1}));
      await assert.rejects(api("POST",url+"/archive",{}));
      assert.equal((await api("GET",url+"/preview")).status,"REJECTED");
      mark("local","candidate-byte-preview-idempotent-refusal-and-archive-denial");
    }
    const candidate = db
      .prepare("SELECT id FROM sched_artifacts WHERE task_id=?")
      .get(a.taskId).id;
    assert.ok(
      (await api("GET", "/task-artifacts/" + candidate)).task_id === a.taskId,
    );
    await assert.rejects(() =>
      api("POST", `/task-artifacts/${candidate}/archive`, {}),
    );
    assert.equal(
      Number(
        db
          .prepare("SELECT count(*) n FROM sched_archives WHERE artifact_id=?")
          .get(candidate).n,
      ),
      0,
    );
    mark("local", "approval-required-before-archive");
    const requestId = randomUUID(),
      approvalInput = { requestId, expectedRevision: 0 };
    const [p1, p2] = await Promise.all([
      api("POST", `/task-artifacts/${candidate}/approve`, approvalInput),
      api("POST", `/task-artifacts/${candidate}/approve`, approvalInput),
    ]);
    assert.deepEqual(p1, p2);
    await assert.rejects(() =>
      api("POST", `/task-artifacts/${candidate}/approve`, {
        requestId,
        expectedRevision: 1,
      }),
    );
    const outcomes = await Promise.allSettled([
      api("POST", `/task-artifacts/${candidate}/archive`, {}),
      api("POST", `/task-artifacts/${candidate}/archive`, {}),
    ]);
    const receipt = await retryArchive(
      (id) => api("POST", `/task-artifacts/${id}/archive`, {}),
      candidate,
    );
    for (const outcome of outcomes)
      if (outcome.status === "fulfilled")
        assert.deepEqual(outcome.value, receipt);
    assert.equal(
      Number(
        db
          .prepare("SELECT count(*) n FROM sched_archives WHERE artifact_id=?")
          .get(candidate).n,
      ),
      1,
    );
    assert.equal(
      Number(
        db
          .prepare("SELECT count(*) n FROM versions WHERE id=?")
          .get(receipt.versionId).n,
      ),
      1,
    );
    mark("local", "two-device-approval-and-archive-concurrency", {
      fulfilled: outcomes.filter((x) => x.status === "fulfilled").length,
      receiptCount: 1,
      versionCount: 1,
    });
    const oldGeneration = generation,
      snapshotDir = join(runRoot, "local-snapshot");
    await worker.close();
    db.close();
    await hub.close();
    const backup = (mode) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/hub-backup.mjs",
          mode,
          localDir,
          snapshotDir,
          ...(mode === "recover" ? ["--apply"] : []),
        ],
        {
          env: { ...process.env, CPA_VAULT_KEY: master.toString("base64") },
          encoding: "utf8",
          windowsHide: true,
        },
      );
    const snapshot = backup("snapshot");
    assert.equal(snapshot.status, 0, snapshot.stderr);
    const restore = backup("recover");
    assert.equal(restore.status, 0, restore.stderr);
    hub = new LocalHub(localDir, master);
    const restoredIdentity = (
      await hub.call({
        trustedScheduler: true,
        method: "GET",
        url: "/internal-scheduler-identity",
      })
    ).json;
    assert.equal(restoredIdentity.authority, owner);
    generation = restoredIdentity.generation;
    assert.notEqual(generation, oldGeneration);
    db = new DatabaseSync(join(localDir, "hub.db"));
    db.exec("PRAGMA busy_timeout=4000");
    worker = await makeWorker(invoke, owner);


    assert.deepEqual(
      await api("POST", `/task-artifacts/${candidate}/archive`, {}),
      receipt,
    );
    assert.equal(
      Number(
        db
          .prepare("SELECT count(*) n FROM sched_archives WHERE artifact_id=?")
          .get(candidate).n,
      ),
      1,
    );
    assert.equal(
      Number(
        db
          .prepare("SELECT count(*) n FROM versions WHERE asset_id=?")
          .get(receipt.assetId).n,
      ),
      1,
    );
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    mark("local", "snapshot-restore-preserves-archived-receipt", {
      snapshotExit: snapshot.status,
      restoreExit: restore.status,
      generationChanged: true,
      sameReceipt: true,
      versionCount: 1,
    });
    await api("POST", `/assets/${receipt.assetId}/trash`, {});
    await assert.rejects(() =>
      api("POST", `/task-artifacts/${candidate}/archive`, {}),
    );
    mark("local", "trashed-asset-receipt-denied");

    const f = await makeCandidate(invoke, owner, worker),
      faultCandidate = db
        .prepare("SELECT id FROM sched_artifacts WHERE task_id=?")
        .get(f.taskId).id;
    await api("POST", `/task-artifacts/${faultCandidate}/approve`, {
      requestId: randomUUID(),
      expectedRevision: 0,
    });
    db.exec(
      "CREATE TRIGGER p137_archive_abort BEFORE INSERT ON sched_archives BEGIN SELECT RAISE(ABORT,'P137_ARCHIVE_DB_FAULT'); END",
    );
    await assert.rejects(
      () => api("POST", `/task-artifacts/${faultCandidate}/archive`, {}),
      /P137_ARCHIVE_DB_FAULT/,
    );
    const failed = db
      .prepare("SELECT upload_id FROM sched_artifacts WHERE id=?")
      .get(faultCandidate);
    assert.ok(failed.upload_id);
    const importState = db
      .prepare("SELECT state,result FROM imports WHERE id=?")
      .get(failed.upload_id);
    assert.equal(importState.result, null);
    assert.equal(
      Number(
        db
          .prepare("SELECT count(*) n FROM assets WHERE source_ref=?")
          .get("duli-artifact:" + faultCandidate).n,
      ),
      0,
    );
    assert.ok(
      (await stat(join(localDir, "objects", failed.upload_id + "-1.bin")))
        .size > 0,
    );
    for (const [method, url, json, bytes] of [
      [
        "PUT",
        `/imports/${failed.upload_id}/parts/1`,
        undefined,
        Buffer.from(artifactContent(f.result)),
      ],
      ["DELETE", `/imports/${failed.upload_id}`, undefined, undefined],
      ["POST", `/imports/${failed.upload_id}/finish`, {}, undefined],
    ])
      await assert.rejects(
        () => api(method, url, json, bytes),
        (error) => error.code === "TASK_ARCHIVE_REQUIRED",
      );
    assert.ok(
      (await stat(join(localDir, "objects", failed.upload_id + "-1.bin")))
        .size > 0,
    );
    mark("local", "bound-upload-cannot-bypass-archive");
    db.exec("DROP TRIGGER p137_archive_abort");
    const recovered = await retryArchive(
      (id) => api("POST", `/task-artifacts/${id}/archive`, {}),
      faultCandidate,
    );
    assert.ok(recovered.receiptId);
    assert.equal(
      Number(
        db
          .prepare("SELECT count(*) n FROM versions WHERE id=?")
          .get(recovered.versionId).n,
      ),
      1,
    );
    mark("local", "object-stored-transaction-failure-recovered", {
      preRecoveryState: importState.state,
      formalVersionBefore: 0,
      formalVersionAfter: 1,
    });
    const tied = await makeCandidate(invoke, owner, worker, recovered),
      tiedCandidate = db
        .prepare("SELECT id FROM sched_artifacts WHERE task_id=?")
        .get(tied.taskId).id;
    await api("POST", `/task-artifacts/${tiedCandidate}/approve`, {
      requestId: randomUUID(),
      expectedRevision: 0,
    });
    const running = await makeRunning(invoke, owner, worker, recovered);
    assert.deepEqual(
      await worker.call("claim", { requestId: running.claimRequestId }),
      running.ticket,
    );
    await api("POST", `/assets/${recovered.assetId}/trash`, {});
    await assert.rejects(() =>
      worker.call("complete", { ticket: tied.ticket, result: tied.result }),
    );
    await assert.rejects(() =>
      worker.call("claim", { requestId: running.claimRequestId }),
    );
    await assert.rejects(() =>
      api("POST", `/task-artifacts/${tiedCandidate}/archive`, {}),
    );
    mark(
      "local",
      "source-revocation-denies-completed-and-running-ticket-replay",
    );
    await api("POST", `/assets/${recovered.assetId}/restore`, {});
    await assert.rejects(() =>
      api("POST", `/task-artifacts/${tiedCandidate}/archive`, {}),
    );
    assert.equal(
      Number(
        db
          .prepare("SELECT count(*) n FROM sched_archives WHERE artifact_id=?")
          .get(tiedCandidate).n,
      ),
      0,
    );
    mark("local", "source-revocation-and-restore-invalidate-approval");
    await invoke("grantTask", owner, f.taskId, false);
    await assert.rejects(() =>
      api("POST", `/task-artifacts/${faultCandidate}/archive`, {}),
    );
    await invoke("grantTask", owner, f.taskId, true);
    await assert.rejects(() =>
      api("POST", `/task-artifacts/${faultCandidate}/archive`, {}),
    );
    mark("local", "revoked-and-reauthorized-task-receipt-denied");
  } finally {
    await worker.close();
    db.close();
    await hub.close();
  }
}

async function makeS3() {
  const short = runId.replaceAll("-", "").slice(0, 12),
    name = "duli-p137-" + short,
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
          name: "p137-synthetic",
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
    `duli.p137=${runId}`,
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
    assert.equal(inspected.Config.Labels["duli.p137"], runId);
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
    },
  };
}

async function cloudSuite(s3) {
  const runtime = await startDatabase({ directory: join(runRoot, "postgres") });
  let db, hub, server, pool, worker;
  try {
    Object.assign(process.env, runtime.env, {
      DULI_S3_ENDPOINT: s3.endpoint,
      DULI_S3_BUCKET: s3.name,
      DULI_S3_ACCESS_KEY_ID: s3.key,
      DULI_S3_SECRET_ACCESS_KEY: s3.secret,
      NODE_ENV: "test",
    });
    const { Database } = await import("../services/api/src/database.ts");
    const { Identity } = await import("../services/api/src/identity.ts");
    const { createHubRouter } =
      await import("../services/api/src/hub/router.ts");
    db = new Database();
    hub = createHubRouter(db, new Identity(db));
    const app = express();
    app.use(cookieParser());
    app.use(express.json({ limit: "600kb" }));
    app.use("/api/v2/hub", hub.router);
    app.use((error, req, res, next) => {
      const status =
        typeof error.getStatus === "function" ? error.getStatus() : 500;
      const response =
        typeof error.getResponse === "function"
          ? error.getResponse()
          : { code: "INTERNAL_ERROR" };
      res.status(status).json(response);
    });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const owner = randomUUID(),
      other = randomUUID();
    for (const id of [owner, other])
      await runtime.admin.query(
        "INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
        [id, `${id}@p137.invalid`, "P137 test account", "synthetic"],
      );
    async function session(id) {
      const token = randomBytes(32).toString("hex"),
        csrf = randomBytes(32).toString("hex");
      await runtime.admin.query(
        "INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at) VALUES($1,$2,$3,$4,'synthetic device',now()+interval '1 hour')",
        [randomUUID(), id, sha(token), csrf],
      );
      return { token, csrf };
    }
    const user1 = await session(owner),
      user2 = await session(owner),
      userOther = await session(other);
    async function request(user, path, method = "GET", body) {
      const response = await fetch(origin + "/api/v2/hub" + path, {
        method,
        headers: {
          Cookie: `cpa_session=${user.token}`,
          "X-CSRF-Token": user.csrf,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let result;
      try {
        result = JSON.parse(text);
      } catch {
        result = {};
      }
      return { status: response.status, ok: response.ok, data: result };
    }
    const ok = async (user, path, method = "GET", body) => {
      const r = await request(user, path, method, body);
      if (!r.ok)
        throw Error(
          "HTTP_" + r.status + "_" + String(r.data?.code || "UNKNOWN"),
        );
      return r.data;
    };
    const authority = (
      await runtime.admin.query("SELECT id FROM hub.instance LIMIT 1")
    ).rows[0].id;
    pool = new pg.Pool({
      connectionString: runtime.env.SCHEDULER_DATABASE_URL,
      max: 3,
    });
    const scheduler = new Scheduler(pgStore(pool), {
      authority,
      mode: "cloud",
      leaseMs: 120000,
      heartbeatMs: 120000,
    });
    const invoke = (op, ...args) => scheduler[op](...args);
    worker = await makeWorker(invoke, owner);
    const createBody={taskId:randomUUID(),capability:'verify',input:'synthetic API idempotency',idempotencyKey:randomUUID()};
    const created=await Promise.all([ok(user1,'/scheduling/jobs','POST',createBody),ok(user2,'/scheduling/jobs','POST',createBody)]);
    assert.equal(created[0].taskId,created[1].taskId);
    assert.equal((await request(user1,'/scheduling/jobs','POST',{...createBody,input:'changed'})).status,409);
    const createdTicket=await worker.call('claim',{requestId:randomUUID()});assert.equal(createdTicket.taskId,createBody.taskId);
    await worker.call('complete',{ticket:createdTicket,result:sha(createBody.input)});
    mark('cloud','authenticated-create-idempotency-at-normal-entrypoint');

    async function candidate(source) {
      const task = await makeCandidate(invoke, owner, worker, source);
      const c = await ok(user1, `/scheduling/jobs/${task.taskId}/artifact`);
      assert.ok(c.id);
      return { ...task, artifact: c.id };
    }
    async function archive(id, user = user1) {
      return ok(user, `/task-artifacts/${id}/archive`, "POST", {});
    }
    const a = await candidate();
    if (process.env.DULI_P1311_TEST === "1") {
      const declined = await candidate(), url = "/task-artifacts/"+declined.artifact;
      const preview = await ok(user1,url+"/preview");
      assert.equal(sha(preview.text),preview.sha256);
      assert.equal(preview.executionId,declined.ticket.executionId);
      assert.equal((await request(userOther,url+"/preview")).ok,false);
      const decision = {requestId:randomUUID(),expectedRevision:0};
      const confirmations = await Promise.all([user1,user2].map(device => ok(device,url+"/reject","POST",decision)));
      assert.deepEqual(confirmations[0],confirmations[1]);
      await assert.rejects(runtime.admin.query("UPDATE hub.sched_artifacts SET approval_id=$1 WHERE id=$2",[randomUUID(),declined.artifact]),/ARTIFACT_REJECTED/);
      assert.equal((await request(user1,url+"/approve","POST",{requestId:randomUUID(),expectedRevision:1})).ok,false);
      assert.equal((await request(user1,url+"/archive","POST",{})).ok,false);
      assert.equal((await ok(user1,url+"/preview")).status,"REJECTED");
      mark("cloud","candidate-byte-preview-cross-owner-deny-concurrent-refusal-and-archive-denial");
    }
    assert.equal(
      (
        await request(
          user1,
          `/task-artifacts/${a.artifact}/archive`,
          "POST",
          {},
        )
      ).ok,
      false,
    );
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.sched_archives WHERE artifact_id=$1",
            [a.artifact],
          )
        ).rows[0].n,
      ),
      0,
    );
    assert.equal(
      (
        await request(
          userOther,
          `/task-artifacts/${a.artifact}/archive`,
          "POST",
          {},
        )
      ).ok,
      false,
    );
    mark("cloud", "approval-and-owner-required-before-archive");
    const requestId = randomUUID(),
      approval = { requestId, expectedRevision: 0 };
    const [p1, p2] = await Promise.all([
      ok(user1, `/task-artifacts/${a.artifact}/approve`, "POST", approval),
      ok(user2, `/task-artifacts/${a.artifact}/approve`, "POST", approval),
    ]);
    assert.deepEqual(p1, p2);
    assert.equal(
      (
        await request(user1, `/task-artifacts/${a.artifact}/approve`, "POST", {
          requestId,
          expectedRevision: 1,
        })
      ).ok,
      false,
    );
    const outcomes = await Promise.allSettled([
      archive(a.artifact, user1),
      archive(a.artifact, user2),
    ]);
    const receipt = await retryArchive((id) => archive(id), a.artifact);
    for (const o of outcomes)
      if (o.status === "fulfilled") assert.deepEqual(o.value, receipt);
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.sched_archives WHERE artifact_id=$1",
            [a.artifact],
          )
        ).rows[0].n,
      ),
      1,
    );
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.versions WHERE id=$1",
            [receipt.versionId],
          )
        ).rows[0].n,
      ),
      1,
    );
    mark("cloud", "two-device-approval-and-archive-concurrency", {
      fulfilled: outcomes.filter((x) => x.status === "fulfilled").length,
      receiptCount: 1,
      versionCount: 1,
    });
    async function download() {
      return fetch(
        origin + `/api/v2/hub/versions/${receipt.versionId}/content`,
        { headers: { Cookie: `cpa_session=${user1.token}` } },
      );
    }
    assert.equal(await (await download()).text(), artifactContent(a.result));
    if(process.env.DULI_P1311_INHERITANCE_PROBE==="1" && process.env.DULI_P1311_TEST==="1"){
      const {probeInheritedAccess}=await import("./p1311-inherited-access-probe.mjs");
      await probeInheritedAccess({admin:runtime.admin,receipt,other,owner,userOther,origin,root:runRoot,evidence});
    }
    await s3.stop();
    const unavailable = await download();
    assert.ok(
      unavailable.status >= 500,
      `Expected unavailable, got ${unavailable.status}`,
    );
    const beforeRestart = await runtime.admin.query(
      "SELECT (SELECT count(*) FROM hub.sched_archives WHERE artifact_id=$1) receipts,(SELECT count(*) FROM hub.versions WHERE asset_id=$2) versions",
      [a.artifact, receipt.assetId],
    );
    assert.equal(Number(beforeRestart.rows[0].receipts), 1);
    assert.equal(Number(beforeRestart.rows[0].versions), 1);
    await s3.start();
    for (let i = 0; i < 40; i++) {
      try {
        await s3.c.send(new HeadBucketCommand({ Bucket: s3.name }));
        break;
      } catch {
        await wait(250);
      }
    }
    const afterRestart = await download();
    assert.equal(afterRestart.status, 200);
    assert.equal(await afterRestart.text(), artifactContent(a.result));
    assert.deepEqual(await archive(a.artifact), receipt);
    const afterRecovery = await runtime.admin.query(
      "SELECT (SELECT count(*) FROM hub.sched_archives WHERE artifact_id=$1) receipts,(SELECT count(*) FROM hub.versions WHERE asset_id=$2) versions",
      [a.artifact, receipt.assetId],
    );
    assert.equal(Number(afterRecovery.rows[0].receipts), 1);
    assert.equal(Number(afterRecovery.rows[0].versions), 1);
    mark(
      "cloud",
      "s3-outage-after-database-commit-preserves-version-and-recovers-download",
      {
        outageHttpStatus: unavailable.status,
        versionCount: 1,
        receiptCount: 1,
        sameVersionAfterRecovery: true,
      },
    );
    await ok(user1, `/assets/${receipt.assetId}/trash`, "POST", {});
    assert.equal(
      (
        await request(
          user1,
          `/task-artifacts/${a.artifact}/archive`,
          "POST",
          {},
        )
      ).ok,
      false,
    );
    mark("cloud", "trashed-asset-receipt-denied");

    const offline = await candidate();
    await ok(user1, `/task-artifacts/${offline.artifact}/approve`, "POST", {
      requestId: randomUUID(),
      expectedRevision: 0,
    });
    await s3.stop();
    const stopped = await request(
      user1,
      `/task-artifacts/${offline.artifact}/archive`,
      "POST",
      {},
    );
    assert.equal(stopped.ok, false);
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.sched_archives WHERE artifact_id=$1",
            [offline.artifact],
          )
        ).rows[0].n,
      ),
      0,
    );
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.assets WHERE source_ref=$1",
            ["duli-artifact:" + offline.artifact],
          )
        ).rows[0].n,
      ),
      0,
    );
    const pending = (
      await runtime.admin.query(
        "SELECT state,result_id FROM hub.uploads WHERE owner_id=$1 AND op=$2",
        [owner, offline.artifact],
      )
    ).rows[0];
    assert.ok(pending);
    assert.equal(pending.result_id, null);
    await s3.start();
    for (let i = 0; i < 40; i++) {
      try {
        await s3.c.send(new HeadBucketCommand({ Bucket: s3.name }));
        break;
      } catch {
        await wait(250);
      }
    }
    const resumed = await retryArchive((id) => archive(id), offline.artifact);
    assert.ok(resumed.receiptId);
    mark("cloud", "s3-outage-fails-closed-and-recovers", {
      outageHttpStatus: stopped.status,
      persistedUploadState: pending.state,
      formalVersionDuringOutage: 0,
      formalVersionAfterRecovery: 1,
    });

    const f = await candidate();
    await ok(user1, `/task-artifacts/${f.artifact}/approve`, "POST", {
      requestId: randomUUID(),
      expectedRevision: 0,
    });
    await runtime.admin.query(
      "CREATE FUNCTION hub.p137_archive_abort() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'P137_ARCHIVE_DB_FAULT'; END$$; CREATE TRIGGER p137_archive_abort BEFORE INSERT ON hub.sched_archives FOR EACH ROW EXECUTE FUNCTION hub.p137_archive_abort()",
    );
    const fault = await request(
      user1,
      `/task-artifacts/${f.artifact}/archive`,
      "POST",
      {},
    );
    assert.equal(fault.ok, false);
    const upload = (
      await runtime.admin.query(
        "SELECT upload_id FROM hub.sched_artifacts WHERE id=$1",
        [f.artifact],
      )
    ).rows[0].upload_id;
    assert.ok(upload);
    const before = (
      await runtime.admin.query(
        "SELECT state,result_id,object_key,completed_store_version FROM hub.uploads WHERE id=$1",
        [upload],
      )
    ).rows[0];
    assert.equal(before.result_id, null);
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.assets WHERE source_ref=$1",
            ["duli-artifact:" + f.artifact],
          )
        ).rows[0].n,
      ),
      0,
    );
    const head = await s3.c.send(
      new HeadObjectCommand({
        Bucket: s3.name,
        Key: before.object_key,
        VersionId: before.completed_store_version || undefined,
      }),
    );
    assert.ok(head.ContentLength > 0);
    const partAttack = await fetch(
      origin + `/api/v2/hub/imports/${upload}/parts/1`,
      {
        method: "PUT",
        headers: {
          Cookie: `cpa_session=${user1.token}`,
          "X-CSRF-Token": user1.csrf,
          "Content-Type": "application/octet-stream",
        },
        body: Buffer.from(artifactContent(f.result)),
      },
    );
    assert.equal(partAttack.status, 409);
    assert.equal((await partAttack.json()).code, "TASK_ARCHIVE_REQUIRED");
    for (const [method, path] of [
      ["DELETE", `/imports/${upload}`],
      ["POST", `/imports/${upload}/finish`],
    ]) {
      const attempt = await request(
        user1,
        path,
        method,
        method === "POST" ? {} : undefined,
      );
      assert.equal(attempt.status, 409);
      assert.equal(attempt.data.code, "TASK_ARCHIVE_REQUIRED");
    }
    assert.ok(
      (
        await s3.c.send(
          new HeadObjectCommand({
            Bucket: s3.name,
            Key: before.object_key,
            VersionId: before.completed_store_version || undefined,
          }),
        )
      ).ContentLength > 0,
    );
    mark("cloud", "bound-upload-cannot-bypass-archive");
    await runtime.admin.query(
      "DROP TRIGGER p137_archive_abort ON hub.sched_archives;DROP FUNCTION hub.p137_archive_abort()",
    );
    const recovered = await retryArchive((id) => archive(id), f.artifact);
    assert.ok(recovered.receiptId);
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.versions WHERE id=$1",
            [recovered.versionId],
          )
        ).rows[0].n,
      ),
      1,
    );
    mark("cloud", "s3-object-stored-transaction-failure-recovered", {
      storedBytes: head.ContentLength,
      preRecoveryState: before.state,
      formalVersionBefore: 0,
      formalVersionAfter: 1,
    });
    const tied = await candidate(recovered);
    await ok(user1, `/task-artifacts/${tied.artifact}/approve`, "POST", {
      requestId: randomUUID(),
      expectedRevision: 0,
    });
    const running = await makeRunning(invoke, owner, worker, recovered);
    assert.deepEqual(
      await worker.call("claim", { requestId: running.claimRequestId }),
      running.ticket,
    );
    await ok(user1, `/assets/${recovered.assetId}/trash`, "POST", {});
    await assert.rejects(
      () =>
        worker.call("complete", { ticket: tied.ticket, result: tied.result }),
      /SOURCE_PERMISSION_CHANGED/,
    );
    await assert.rejects(
      () => worker.call("claim", { requestId: running.claimRequestId }),
      /SOURCE_PERMISSION_CHANGED/,
    );
    assert.equal(
      (
        await request(
          user1,
          `/task-artifacts/${tied.artifact}/archive`,
          "POST",
          {},
        )
      ).ok,
      false,
    );
    mark(
      "cloud",
      "source-revocation-denies-completed-and-running-ticket-replay",
    );
    await ok(user1, `/assets/${recovered.assetId}/restore`, "POST", {});
    assert.equal(
      (
        await request(
          user1,
          `/task-artifacts/${tied.artifact}/archive`,
          "POST",
          {},
        )
      ).ok,
      false,
    );
    assert.equal(
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.sched_archives WHERE artifact_id=$1",
            [tied.artifact],
          )
        ).rows[0].n,
      ),
      0,
    );
    mark("cloud", "source-revocation-and-restore-invalidate-approval");
    await invoke("grantTask", owner, f.taskId, false);
    assert.equal(
      (
        await request(
          user1,
          `/task-artifacts/${f.artifact}/archive`,
          "POST",
          {},
        )
      ).ok,
      false,
    );
    await invoke("grantTask", owner, f.taskId, true);
    assert.equal(
      (
        await request(
          user1,
          `/task-artifacts/${f.artifact}/archive`,
          "POST",
          {},
        )
      ).ok,
      false,
    );
    mark("cloud", "revoked-and-reauthorized-task-receipt-denied");
  } finally {
    if (worker) await worker.close().catch(() => {});
    if (pool) await pool.end().catch(() => {});
    if (server) await new Promise((resolveClose) => server.close(resolveClose));
    if (hub) await hub.close();
    if (db) await db.close();
    await runtime.stop();
  }
}

let s3;
try {
  try {
    await localSuite();
  } catch (error) {
    cases.push({
      mode: "local",
      case: "suite",
      status: "failed",
      error: safeError(error),
    });
    console.error("FAIL local " + safeError(error));
  }
  try {
    s3 = await makeS3();
    await cloudSuite(s3);
  } catch (error) {
    cases.push({
      mode: "cloud",
      case: "suite",
      status: "failed",
      error: safeError(error),
    });
    console.error("FAIL cloud " + safeError(error));
  }
} finally {
  if (s3)
    await s3
      .close()
      .catch((error) =>
        cases.push({
          mode: "cloud",
          case: "s3-stop",
          status: "failed",
          error: safeError(error),
        }),
      );
}
const failed = cases.filter((x) => x.status === "failed"),
  report = {
    suite: "P1.3.7 archive",
    generatedAt: new Date().toISOString(),
    status: failed.length ? "failed" : "passed",
    s3: "dedicated Docker SeaweedFS; private versioned bucket, loopback-only",
    cases,
  };
await writeFile(
  join(evidence, "archive.json"),
  JSON.stringify(report, null, 2) + "\n",
  "utf8",
);
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
