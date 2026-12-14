// Synthetic PostgreSQL, isolated versioned S3 and a separate Worker process.
// This exercises the authenticated archive endpoint with corrupt candidate bytes.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import express from "express";
import cookieParser from "cookie-parser";
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { pgStore } from "../packages/scheduler/src/stores.ts";
import { artifactContent } from "../packages/scheduler/src/consistency-schema.ts";

const runId = randomUUID();
const root = resolve("work/tasks/duli-p1311/tmp/intake-cloud-" + runId);
const evidenceDir = resolve("work/tasks/duli-p1311/evidence");
await mkdir(root, { recursive: true });
await mkdir(evidenceDir, { recursive: true });
const sha = (value) => createHash("sha256").update(value).digest("hex");
const docker = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const facts = [];
let runtime, s3, containerId, db, hub, server, pool, worker, workerClosed;
const pending = new Map();

try {
  const bucket = "duli-intake-" + runId.replaceAll("-", "").slice(0, 12);
  const dataDir = join(root, "s3-data");
  const configPath = join(root, "s3-config.json");
  await mkdir(dataDir, { recursive: true });
  const accessKey = randomBytes(16).toString("hex");
  const secretKey = randomBytes(32).toString("hex");
  await writeFile(
    configPath,
    JSON.stringify({
      identities: [
        {
          name: "synthetic",
          credentials: [{ accessKey, secretKey }],
          actions: ["Admin", "Read", "Write", "List", "Tagging"],
        },
      ],
    }),
    { flag: "wx" },
  );
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const created = await docker(
    "docker",
    [
      "run",
      "--rm",
      "-d",
      "--name",
      bucket,
      "--label",
      `duli.p1311-intake=${runId}`,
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
      "--tmpfs",
      "/tmp:size=64m",
      "--publish",
      `127.0.0.1:${port}:8333`,
      "--mount",
      `type=bind,source=${dataDir},target=/data`,
      "--mount",
      `type=bind,source=${configPath},target=/config.json,readonly`,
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
    ],
    { windowsHide: true, timeout: 40000 },
  );
  containerId = created.stdout.trim();
  assert.match(containerId, /^[a-f0-9]{64}$/);
  s3 = new S3Client({
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
    maxAttempts: 1,
  });
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: bucket }));
      ready = true;
      break;
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 404) {
        await s3.send(new CreateBucketCommand({ Bucket: bucket }));
        ready = true;
        break;
      }
      await sleep(250);
    }
  }
  assert.ok(ready, "S3_READY_TIMEOUT");
  await s3.send(
    new PutBucketVersioningCommand({
      Bucket: bucket,
      VersioningConfiguration: { Status: "Enabled" },
    }),
  );
  assert.equal(
    (await s3.send(new GetBucketVersioningCommand({ Bucket: bucket }))).Status,
    "Enabled",
  );

  runtime = await startDatabase({ directory: join(root, "postgres") });
  Object.assign(process.env, runtime.env, {
    DULI_S3_ENDPOINT: endpoint,
    DULI_S3_BUCKET: bucket,
    DULI_S3_ACCESS_KEY_ID: accessKey,
    DULI_S3_SECRET_ACCESS_KEY: secretKey,
    NODE_ENV: "test",
  });
  const { Database } = await import("../services/api/src/database.ts");
  const { Identity } = await import("../services/api/src/identity.ts");
  const { createHubRouter } = await import("../services/api/src/hub/router.ts");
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
  const owner = randomUUID();
  await runtime.admin.query(
    "INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
    [owner, `${owner}@p1311.invalid`, "synthetic", "synthetic"],
  );
  const token = randomBytes(32).toString("hex");
  const csrf = randomBytes(32).toString("hex");
  await runtime.admin.query(
    "INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at) VALUES($1,$2,$3,$4,'synthetic device',now()+interval '1 hour')",
    [randomUUID(), owner, sha(token), csrf],
  );
  async function request(path, method = "GET", body) {
    const response = await fetch(origin + "/api/v2/hub" + path, {
      method,
      headers: {
        Cookie: `cpa_session=${token}`,
        "X-CSRF-Token": csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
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
  const env = Object.fromEntries(
    ["SystemRoot", "WINDIR", "TEMP", "TMP"]
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]]),
  );
  worker = fork(resolve("tests/p137-worker.mjs"), [], {
    env,
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });
  worker.stderr.on("data", () => {});
  workerClosed = new Promise((done) => worker.once("exit", done));
  worker.on("message", async (message) => {
    if (message.type === "request") {
      try {
        const value = await scheduler[message.method](...message.args);
        if (worker.connected)
          worker.send({ type: "response", id: message.id, value });
      } catch (error) {
        if (worker.connected)
          worker.send({
            type: "response",
            id: message.id,
            error: String(error.message || error),
          });
      }
    } else if (message.type === "answer") {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      clearTimeout(item.timer);
      message.error
        ? item.reject(Error(message.error))
        : item.resolve(message.value);
    }
  });
  function command(name, args = {}) {
    const id = randomUUID();
    return new Promise((resolveCommand, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error("WORKER_TIMEOUT"));
      }, 20000);
      pending.set(id, { resolve: resolveCommand, reject, timer });
      worker.send({ type: "command", id, command: name, args });
    });
  }
  const workerId = randomUUID();
  const secret = await scheduler.authorize(workerId, owner, ["verify"]);
  assert.notEqual(
    (await command("init", { workerId, secret })).pid,
    process.pid,
  );
  await command("register");
  const taskId = randomUUID();
  await scheduler.enqueue(owner, taskId, "verify", "synthetic cloud candidate");
  const ticket = await command("claim", { requestId: randomUUID() });
  assert.equal(ticket.taskId, taskId);
  await command("complete", {
    ticket,
    result: sha("synthetic cloud candidate"),
  });
  const candidate = await request(`/scheduling/jobs/${taskId}/artifact`);
  assert.equal(candidate.status, 200);
  const artifactId = candidate.data.id;
  assert.ok(artifactId);

  // Fault injection changes only synthetic database state. The malformed text
  // and its SHA agree, so transport integrity succeeds and format validation
  // must reject the actual bytes that the endpoint writes into versioned S3.
  const invalidResult = "f".repeat(62) + "\x01x";
  const invalidBytes = Buffer.from(artifactContent(invalidResult));
  const invalidHash = sha(invalidBytes);
  await runtime.admin.query(
    "UPDATE hub.sched_artifacts SET result_hash=$2,content_hash=$3 WHERE id=$1",
    [artifactId, invalidResult, invalidHash],
  );
  const approved = await request(
    `/task-artifacts/${artifactId}/approve`,
    "POST",
    {
      requestId: randomUUID(),
      expectedRevision: 0,
    },
  );
  assert.equal(approved.status, 200);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(
      `/task-artifacts/${artifactId}/archive`,
      "POST",
      {},
    );
    assert.equal(response.status, 422);
    assert.equal(response.data.code, "DELIVERY_QUARANTINED");
  }
  const upload = (
    await runtime.admin.query(
      "SELECT state,result_id,object_key,completed_store_version FROM hub.uploads WHERE op=$1",
      [artifactId],
    )
  ).rows[0];
  assert.ok(upload?.completed_store_version);
  assert.equal(upload.result_id, null);
  const head = await s3.send(
    new HeadObjectCommand({
      Bucket: bucket,
      Key: upload.object_key,
      VersionId: upload.completed_store_version,
    }),
  );
  assert.equal(head.ContentLength, invalidBytes.length);
  assert.equal(head.Metadata.sha256, invalidHash);
  assert.equal(head.VersionId, upload.completed_store_version);
  const object = await s3.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: upload.object_key,
      VersionId: upload.completed_store_version,
    }),
  );
  assert.deepEqual(
    Buffer.from(await object.Body.transformToByteArray()),
    invalidBytes,
  );
  const counts = (
    await runtime.admin.query(
      "SELECT (SELECT count(*) FROM hub.sched_archives WHERE artifact_id=$1) receipts,(SELECT count(*) FROM hub.assets WHERE source_ref=$2) assets",
      [artifactId, "duli-artifact:" + artifactId],
    )
  ).rows[0];
  assert.equal(Number(counts.receipts), 0);
  assert.equal(Number(counts.assets), 0);
  facts.push({
    case: "malformed-content-hash-matches-but-no-archive-receipt",
    status: "passed",
    httpStatus: 422,
    retryStatus: 422,
    workerPid: worker.pid,
    objectVersion: upload.completed_store_version,
    byteCount: invalidBytes.length,
    formalReceipts: 0,
    formalAssets: 0,
    uploadState: upload.state,
  });
  console.log(
    "PASS real S3 malformed content with matching SHA is quarantined on both archive attempts",
  );
  console.log(
    "PASS exact stored object version and bytes were retained with zero formal assets or receipts",
  );
} catch (error) {
  const safe = String(error.stack || error)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, "[redacted database URL]")
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]");
  facts.push({ case: "suite", status: "failed", error: safe });
  console.error("FAIL", safe);
  process.exitCode = 1;
} finally {
  if (worker?.connected) worker.disconnect();
  if (workerClosed) await workerClosed;
  if (pool) await pool.end();
  if (server) await new Promise((done) => server.close(done));
  if (hub) await hub.close();
  if (db) await db.close();
  if (runtime) await runtime.stop();
  s3?.destroy();
  if (containerId) {
    const inspected = JSON.parse(
      (
        await docker("docker", ["inspect", containerId], {
          windowsHide: true,
          timeout: 10000,
        })
      ).stdout,
    )[0];
    assert.equal(inspected.Id, containerId);
    assert.equal(inspected.Config.Labels["duli.p1311-intake"], runId);
    await docker("docker", ["stop", "--time", "3", containerId], {
      windowsHide: true,
      timeout: 10000,
    });
  }
  const report = {
    suite: "P1.3.11 cloud malformed candidate",
    generatedAt: new Date().toISOString(),
    status: facts.every((fact) => fact.status === "passed")
      ? "passed"
      : "failed",
    facts,
  };
  await writeFile(
    join(evidenceDir, "intake-cloud.json"),
    JSON.stringify(report, null, 2) + "\n",
    "utf8",
  );
  console.log(JSON.stringify(report, null, 2));
}
