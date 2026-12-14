// Two separate application instances and browser contexts against real PostgreSQL
// and a private, versioned S3 bucket. The event barriers synchronize clicks but
// all HTTP requests, Worker processes and persistence are real.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile, fork } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { chromium } from "playwright";
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
import { createApp } from "../apps/zhiheng/server/app.ts";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { pgStore } from "../packages/scheduler/src/stores.ts";
import { artifactContent } from "../packages/scheduler/src/consistency-schema.ts";

const runId = randomUUID();
const root = resolve("work/tasks/duli-p1311/tmp/account-ui-" + runId);
const evidenceDir = resolve("work/tasks/duli-p1311/evidence");
await mkdir(root, { recursive: true });
await mkdir(evidenceDir, { recursive: true });
const hash = (value) => createHash("sha256").update(value).digest("hex");
const docker = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const facts = [];
const requests = { approve: [], archive: [] };
const responses = [];
const responseDetails = [];
let runtime, s3, containerId, backend, pool, worker, workerClosed, browser;
const apps = [];
const pending = new Map();

function gate(expected) {
  let count = 0;
  let release;
  const wait = new Promise((done) => {
    release = done;
  });
  return async (route) => {
    const req = route.request();
    expected.push({ body: req.postDataJSON?.() ?? null });
    count++;
    if (count === 2) release();
    await Promise.race([wait, sleep(10000)]);
    await route.continue();
  };
}

try {
  const bucket = "duli-ui-" + runId.replaceAll("-", "").slice(0, 12);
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
  const storagePort = await freePort();
  const endpoint = `http://127.0.0.1:${storagePort}`;
  const created = await docker(
    "docker",
    [
      "run",
      "--rm",
      "-d",
      "--name",
      bucket,
      "--label",
      `duli.p1311-account-ui=${runId}`,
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
      `127.0.0.1:${storagePort}:8333`,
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
  const backendPort = await freePort();
  const backendOrigin = `http://127.0.0.1:${backendPort}`;
  Object.assign(process.env, runtime.env, {
    PUBLIC_ORIGIN: backendOrigin,
    DISABLE_WORKER: "1",
    DULI_S3_ENDPOINT: endpoint,
    DULI_S3_BUCKET: bucket,
    DULI_S3_ACCESS_KEY_ID: accessKey,
    DULI_S3_SECRET_ACCESS_KEY: secretKey,
    NODE_ENV: "test",
  });
  const { createApplication } = createRequire(import.meta.url)(
    resolve(
      "work/tasks/p1-implementation/cache/server/services/api/src/main.js",
    ),
  );
  backend = await createApplication();
  await backend.app.listen(backendPort, "127.0.0.1");
  const email = `${randomUUID()}@p1311.invalid`;
  const password = "Synthetic-only-password-1311-XYZ";
  const registration = await fetch(backendOrigin + "/api/v1/auth/register", {
    method: "POST",
    headers: { Origin: backendOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, displayName: "测试学习者" }),
  });
  assert.equal(registration.status, 201);
  const owner = (await registration.json()).user.id;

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
  await scheduler.enqueue(
    owner,
    taskId,
    "verify",
    "synthetic two-device candidate",
  );
  const ticket = await command("claim", { requestId: randomUUID() });
  assert.equal(ticket.taskId, taskId);
  const resultHash = hash("synthetic two-device candidate");
  await command("complete", { ticket, result: resultHash });
  const candidate = (
    await runtime.admin.query(
      "SELECT id FROM hub.sched_artifacts WHERE task_id=$1",
      [taskId],
    )
  ).rows[0].id;

  for (let i = 0; i < 2; i++) {
    const dataPath = join(root, "frontend-" + i);
    await mkdir(dataPath, { recursive: true });
    const app = await createApp({
      dataPath: join(dataPath, "study.db"),
      vaultKey: randomBytes(32),
      port: 0,
      staticDir: resolve("apps/zhiheng/dist"),
      accountBaseUrl: backendOrigin,
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    apps.push(app);
  }
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const pages = [];
  for (const app of apps) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    });
    const page = await context.newPage();
    await page.goto("http://127.0.0.1:" + app.server.address().port);
    await page.evaluate(
      async ({ email, password }) => {
        const response = await fetch("/api/account/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        if (!response.ok) throw Error("LOGIN_FAILED");
      },
      { email, password },
    );
    await page
      .getByRole("button", { name: "资产中心", exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: "私人资料", exact: true }).click();
    const panel = page.locator(".ac-deliveries");
    await panel
      .getByRole("button", { name: "任务交付记录", exact: true })
      .click();
    await panel
      .locator(`button[data-task="${taskId}"]`)
      .click({ timeout: 20000 });
    await panel.getByText("任务结果预览", { exact: true }).waitFor();
    assert.equal(
      (await panel.locator("pre").innerText()).trim(),
      artifactContent(resultHash).trim(),
    );
    pages.push(page);
  }
  const activeSessions = (
    await runtime.admin.query(
      "SELECT count(*) n FROM identity.sessions WHERE owner_id=$1 AND revoked_at IS NULL AND expires_at>now()",
      [owner],
    )
  ).rows[0].n;
  assert.ok(
    Number(activeSessions) >= 2,
    "expected separate active account sessions",
  );
  const approveGate = gate(requests.approve);
  const archiveGate = gate(requests.archive);
  for (const page of pages) {
    await page.route(`**/task-artifacts/${candidate}/approve`, approveGate);
    await page.route(`**/task-artifacts/${candidate}/archive`, archiveGate);
    page.on("response", (response) => {
      if (
        response.url().includes(`/task-artifacts/${candidate}/`) &&
        response.request().method() === "POST"
      ) {
        const entry = {
          action: response.url().split("/").pop(),
          status: response.status(),
        };
        responses.push(entry);
        responseDetails.push(
          response
            .json()
            .then((body) => {
              if (typeof body?.code === "string") entry.code = body.code;
            })
            .catch(() => {}),
        );
      }
    });
  }
  await Promise.all(
    pages.map((page) =>
      page
        .locator(".ac-deliveries")
        .getByRole("button", { name: "确认并归档", exact: true })
        .click(),
    ),
  );
  await Promise.all(
    pages.map((page) =>
      page
        .locator(".ac-deliveries")
        .getByRole("status")
        .filter({ hasText: "已归档，收据" })
        .waitFor({ timeout: 35000 }),
    ),
  );
  await Promise.all(responseDetails);
  assert.equal(requests.approve.length, 2);
  assert.ok(requests.archive.length >= 2);
  assert.equal(
    requests.approve[0].body.requestId,
    requests.approve[1].body.requestId,
  );
  assert.equal(
    requests.approve[0].body.expectedRevision,
    requests.approve[1].body.expectedRevision,
  );
  const messages = await Promise.all(
    pages.map((page) =>
      page
        .locator(".ac-deliveries")
        .getByRole("status")
        .filter({ hasText: "已归档，收据" })
        .innerText(),
    ),
  );
  const receiptIds = messages.map(
    (message) => /收据\s+([a-f0-9-]{36})/i.exec(message)?.[1],
  );
  assert.ok(receiptIds[0]);
  assert.equal(receiptIds[0], receiptIds[1]);
  const records = (
    await runtime.admin.query(
      "SELECT a.receipt_id,v.storage_key,v.store_version,v.sha256 FROM hub.sched_archives a JOIN hub.versions v ON v.id::text=a.version_id WHERE a.artifact_id=$1",
      [candidate],
    )
  ).rows;
  assert.equal(records.length, 1);
  assert.equal(records[0].receipt_id, receiptIds[0]);
  const contents = await s3.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: records[0].storage_key,
      VersionId: records[0].store_version,
    }),
  );
  assert.equal(
    Buffer.from(await contents.Body.transformToByteArray()).toString("utf8"),
    artifactContent(resultHash),
  );
  assert.equal(records[0].sha256, hash(artifactContent(resultHash)));
  await pages[0].screenshot({
    path: join(evidenceDir, "account-delivery-device-1.png"),
  });
  await pages[1].screenshot({
    path: join(evidenceDir, "account-delivery-device-2.png"),
  });
  facts.push({
    case: "two-independent-devices-confirm-one-receipt",
    status: "passed",
    activeSessions: Number(activeSessions),
    approvals: requests.approve.length,
    archives: requests.archive.length,
    approvalRequestId: requests.approve[0].body.requestId,
    receiptId: receiptIds[0],
    workerPid: worker.pid,
    verifiedObjectVersion: records[0].store_version,
    formalReceiptCount: records.length,
    responses,
  });
  console.log(
    "PASS two independent authenticated devices received the same receipt and one verified S3 asset",
  );
} catch (error) {
  const safe = String(error.stack || error)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, "[redacted database URL]")
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]");
  facts.push({
    case: "suite",
    status: "failed",
    error: safe,
    requests,
    responses,
  });
  console.error("FAIL", safe);
  process.exitCode = 1;
} finally {
  await browser?.close();
  for (const app of apps) await app.close();
  if (worker?.connected) worker.disconnect();
  if (workerClosed) await workerClosed;
  if (pool) await pool.end();
  if (backend) await backend.close();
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
    assert.equal(inspected.Config.Labels["duli.p1311-account-ui"], runId);
    await docker("docker", ["stop", "--time", "3", containerId], {
      windowsHide: true,
      timeout: 10000,
    });
  }
  const report = {
    suite: "P1.3.11 two-device account delivery UI",
    generatedAt: new Date().toISOString(),
    status: facts.every((fact) => fact.status === "passed")
      ? "passed"
      : "failed",
    facts,
  };
  await writeFile(
    join(evidenceDir, "account-delivery-ui.json"),
    JSON.stringify(report, null, 2) + "\n",
    "utf8",
  );
  console.log(JSON.stringify(report, null, 2));
}
