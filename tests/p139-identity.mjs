import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync, spawn, fork, execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutBucketVersioningCommand,
  GetBucketVersioningCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import pg from "pg";
import { createApp } from "../apps/zhiheng/server/app.ts";
import { DatabaseSync } from "node:sqlite";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { pgStore } from "../packages/scheduler/src/stores.ts";
import { ExtensionToolBridge } from "../packages/scheduler/src/tool-bridge.ts";
import {
  runIsolatedProbe,
  probeCodeHash,
} from "../packages/scheduler/extension-probe.mjs";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
const require = createRequire(import.meta.url);
const root = resolve("work/tasks/duli-p139"),
  runRoot = join(root, "tmp", "identity-" + randomUUID()),
  evidence = join(root, "evidence");
await mkdir(runRoot, { recursive: true });
await mkdir(evidence, { recursive: true });
const results = [];
let runtime, app, pool, s3;
const workers = [];
const runId = randomUUID();
const docker = promisify(execFile);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const mark = (name, detail = {}) => {
  results.push({ name, status: "passed", ...detail });
  console.log("PASS " + name);
};
const safeError = (e) =>
  String(e?.stack || e)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, "[redacted database URL]")
    .replace(
      /(password|csrf|cookie|token)(\s*[=:]\s*)[^\s,;]+/gi,
      "$1$2[redacted]",
    );
class WorkerProcess {
  constructor(scheduler) {
    this.scheduler = scheduler;
    this.pending = new Map();
    this.closedFlag = false;
    const env = Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    );
    this.child = fork(resolve("tests/p139-identity-worker.mjs"), [], {
      env,
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child.stderr.on("data", () => {});
    this.child.on("message", (m) => void this.receive(m));
    this.closed = new Promise((done) =>
      this.child.once("exit", (code, signal) => {
        this.closedFlag = true;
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
          "validate",
          "renew",
          "complete",
          "write",
          "load",
        ].includes(m.method)
      )
        throw Error("WORKER_METHOD_DENIED");
      const value = ["write", "load"].includes(m.method)
        ? await this.scheduler.checkpoints[m.method](...m.args)
        : await this.scheduler[m.method](...m.args);
      if (m.method === "register") this.session = value;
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
    return new Promise((yes, no) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        no(Error("WORKER_TIMEOUT"));
      }, 20000);
      this.pending.set(id, { resolve: yes, reject: no, timer });
      this.child.send({ type: "command", id, command, args }, (e) => {
        if (e && this.pending.delete(id)) {
          clearTimeout(timer);
          no(e);
        }
      });
    });
  }
  async close() {
    if (!this.closedFlag && this.child.connected) this.child.disconnect();
    await this.closed;
  }
}

async function makeS3() {
  const short = runId.replaceAll("-", "").slice(0, 12),
    name = "duli-p139-" + short,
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
          name: "p139-synthetic",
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
    `duli.p139=${runId}`,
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
    assert.equal(inspected.Config.Labels["duli.p139"], runId);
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

try {
  const compile = spawnSync(
    process.execPath,
    [
      resolve("node_modules/typescript/bin/tsc"),
      "-p",
      "tsconfig.server.json",
      "--outDir",
      join(runRoot, "server"),
    ],
    { cwd: process.cwd(), encoding: "utf8", windowsHide: true },
  );
  if (compile.status !== 0)
    throw Error(
      "SERVER_COMPILE_FAILED " + compile.stderr + " " + compile.stdout,
    );
  runtime = await startDatabase({ directory: join(runRoot, "postgres") });
  const port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  Object.assign(process.env, runtime.env, {
    PUBLIC_ORIGIN: origin,
    DISABLE_WORKER: "1",
    NODE_ENV: "test",
  });
  const { createApplication } = require(
    join(runRoot, "server/services/api/src/main.js"),
  );
  app = await createApplication();
  await app.app.listen(port, "127.0.0.1");
  async function request(
    path,
    { method = "GET", body, session, csrf, headers = {} } = {},
  ) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(session?.cookie ? { Cookie: session.cookie } : {}),
        ...((csrf ?? session?.csrf)
          ? { "X-CSRF-Token": csrf ?? session.csrf }
          : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const raw = await response.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      data = {};
    }
    return {
      status: response.status,
      data,
      cookie: response.headers.get("set-cookie")?.split(";")[0],
    };
  }
  const ok = async (path, options) => {
    const r = await request(path, options);
    assert.ok(
      r.status >= 200 && r.status < 300,
      `${path}: HTTP ${r.status} ${r.data?.code || ""}`,
    );
    return r;
  };
  const password = "Synthetic-only-" + randomUUID();
  const emailA = `p139-${randomUUID()}@example.invalid`,
    emailB = `p139-${randomUUID()}@example.invalid`;
  const register = async (email, label) => {
    const r = await ok("/api/v1/auth/register", {
      method: "POST",
      body: { email, displayName: label, password },
    });
    return { cookie: r.cookie, csrf: r.data.csrfToken, id: r.data.user.id };
  };
  const login = async (email) => {
    const r = await ok("/api/v1/auth/login", {
      method: "POST",
      body: { email, password },
    });
    return { cookie: r.cookie, csrf: r.data.csrfToken, id: r.data.user.id };
  };
  const a = await register(emailA, "合成甲"),
    b = await register(emailB, "合成乙"),
    a2 = await login(emailA);
  assert.equal(a.id, a2.id);
  assert.notEqual(a.id, b.id);
  assert.ok(a.cookie && a.csrf);
  assert.equal((await request("/api/v1/auth/me", { session: a })).status, 200);
  const bad = await request("/api/v1/auth/login", {
    method: "POST",
    body: { email: emailA, password: "wrong-password-value" },
  });
  assert.equal(bad.status, 401);
  mark("real-registration-login-and-invalid-credential");
  // Five requests share the same previous cookie and exhaust the identity pool if a nested pool checkout remains.
  const parallelEmail = `p139-parallel-${randomUUID()}@example.invalid`,
    parallelBase = await register(parallelEmail, "合成并发");
  const concurrent = await Promise.all(
    Array.from({ length: 5 }, () =>
      request("/api/v1/auth/login", {
        method: "POST",
        session: parallelBase,
        body: { email: parallelEmail, password },
      }),
    ),
  );
  assert.deepEqual(
    concurrent.map((x) => x.status),
    [200, 200, 200, 200, 200],
  );
  assert.ok(concurrent.every((x) => x.cookie));
  const devices = concurrent.map((x) => ({
    cookie: x.cookie,
    csrf: x.data.csrfToken,
    id: x.data.user.id,
  }));
  assert.ok(
    (
      await Promise.all(
        devices.map((session) => request("/api/v1/auth/me", { session })),
      )
    ).every((x) => x.status === 200),
  );
  assert.equal(
    (await request("/api/v1/auth/me", { session: parallelBase })).status,
    401,
  );
  mark("five-parallel-reauthentications-complete-without-pool-deadlock", {
    requests: 5,
    statuses: concurrent.map((x) => x.status),
  });

  // A database trigger rejects audit insertion inside newSession. Existing session revocation, the new session and cookie must not commit.
  const heldDevice = devices[0],
    activeBefore = Number(
      (
        await runtime.admin.query(
          "SELECT count(*) n FROM identity.sessions WHERE owner_id=$1 AND revoked_at IS NULL",
          [heldDevice.id],
        )
      ).rows[0].n,
    );
  await runtime.admin.query(
    "CREATE FUNCTION hub.p139_reject_login_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.action='DEVICE_LOGIN' THEN RAISE EXCEPTION 'synthetic audit failure';END IF;RETURN NEW;END$$; CREATE TRIGGER p139_reject_login_audit BEFORE INSERT ON hub.sched_security_audit FOR EACH ROW EXECUTE FUNCTION hub.p139_reject_login_audit()",
  );
  const failedEmail = `p139-audit-${randomUUID()}@example.invalid`;
  try {
    const failedLogin = await request("/api/v1/auth/login", {
      method: "POST",
      session: heldDevice,
      body: { email: parallelEmail, password },
    });
    assert.ok(failedLogin.status >= 500);
    assert.equal(failedLogin.cookie, undefined);
    const activeAfter = Number(
      (
        await runtime.admin.query(
          "SELECT count(*) n FROM identity.sessions WHERE owner_id=$1 AND revoked_at IS NULL",
          [heldDevice.id],
        )
      ).rows[0].n,
    );
    assert.equal(activeAfter, activeBefore);
    assert.equal(
      (await request("/api/v1/auth/me", { session: heldDevice })).status,
      200,
    );
    const failedRegister = await request("/api/v1/auth/register", {
      method: "POST",
      body: { email: failedEmail, displayName: "审计失败", password },
    });
    assert.ok(failedRegister.status >= 500);
    assert.equal(failedRegister.cookie, undefined);
    const state = (
      await runtime.admin.query(
        "SELECT u.id,(SELECT count(*) FROM identity.sessions s WHERE s.owner_id=u.id) sessions FROM identity.users u WHERE u.email=$1",
        [failedEmail],
      )
    ).rows[0];
    if (state) assert.equal(Number(state.sessions), 0);
  } finally {
    await runtime.admin.query(
      "DROP TRIGGER p139_reject_login_audit ON hub.sched_security_audit; DROP FUNCTION hub.p139_reject_login_audit()",
    );
  }
  const resumedLogin = await request("/api/v1/auth/login", {
    method: "POST",
    session: heldDevice,
    body: { email: parallelEmail, password },
  });
  assert.equal(resumedLogin.status, 200);
  assert.ok(resumedLogin.cookie);
  assert.equal(
    (await request("/api/v1/auth/me", { session: heldDevice })).status,
    401,
  );
  mark("login-audit-failure-rolls-back-session-and-cookie", {
    loginFailure: "server-error",
    registerFailure: "server-error",
    existingSessionPreserved: true,
    retryStatus: resumedLogin.status,
  });

  const badCsrf = await request("/api/v1/notes", {
    method: "POST",
    session: a,
    csrf: a2.csrf,
    body: { title: "synthetic", body: "test", operationId: randomUUID() },
  });
  assert.equal(badCsrf.status, 403);
  const unicodeCsrf = await request("/api/v1/notes", {
    method: "POST",
    session: a,
    csrf: "é".repeat(64),
    body: { title: "synthetic", body: "test", operationId: randomUUID() },
  });
  assert.equal(unicodeCsrf.status, 403);
  mark("device-csrf-is-bound-to-session-and-malformed-token-rejected");
  const privateAsset = randomUUID(),
    publicAsset = randomUUID(),
    otherAsset = randomUUID();
  await runtime.admin.query("INSERT INTO hub.curators(id) VALUES($1)", [a.id]);
  for (const [asset, owner, space, rights] of [
    [privateAsset, a.id, "private", "private-use"],
    [publicAsset, a.id, "public", "public-distribution"],
    [otherAsset, b.id, "private", "private-use"],
  ])
    await runtime.admin.query(
      "INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,revision) VALUES($1,$2,$3,'synthetic metadata','document','private','synthetic',$4,1)",
      [asset, owner, space, rights],
    );
  assert.equal(
    (await request("/api/v2/hub/assets/" + privateAsset, { session: b }))
      .status,
    404,
  );
  assert.equal(
    (await request("/api/v2/hub/assets/" + otherAsset, { session: a })).status,
    404,
  );
  assert.equal(
    (await request("/api/v2/hub/assets/" + publicAsset, { session: b })).status,
    200,
  );
  assert.equal(
    (
      await request("/api/v2/hub/assets/" + publicAsset + "/trash", {
        method: "POST",
        session: b,
        body: {},
      })
    ).status,
    404,
  );
  assert.equal(
    (await request("/api/v2/hub/assets/" + randomUUID(), { session: b }))
      .status,
    404,
  );
  mark("private-cross-user-isolated-and-public-read-only");
  const list = await ok("/api/v1/auth/sessions", { session: a });
  assert.equal(list.data.items.length, 2);
  const first = list.data.items.find((x) => x.current),
    other = list.data.items.find((x) => !x.current);
  assert.ok(first && other);
  assert.equal(
    (
      await request("/api/v1/auth/sessions/" + first.id, {
        method: "DELETE",
        session: b,
      })
    ).status,
    404,
  );
  const task = randomUUID(),
    input = "synthetic protected task";
  await ok("/api/v2/hub/scheduling/jobs", {
    method: "POST",
    session: a,
    body: {
      taskId: task,
      capability: "verify",
      input,
      idempotencyKey: randomUUID(),
    },
  });
  const originRow = (
    await runtime.admin.query(
      "SELECT owner_id,session_id,session_revision FROM hub.sched_task_origins WHERE task_id=$1",
      [task],
    )
  ).rows[0];
  assert.equal(originRow.owner_id, a.id);
  assert.equal(originRow.session_id, first.id);
  assert.equal(Number(originRow.session_revision), 1);
  assert.equal(
    (await request("/api/v2/hub/scheduling/jobs/" + task, { session: b }))
      .status,
    404,
  );
  assert.equal(
    (await request("/api/v2/hub/scheduling/jobs/" + task, { session: a2 }))
      .status,
    200,
  );
  const authority = (await runtime.admin.query("SELECT id FROM hub.instance"))
    .rows[0].id;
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
  async function makeWorker() {
    const workerId = randomUUID(),
      credential = await scheduler.authorize(workerId, a.id, ["verify"]);
    const w = new WorkerProcess(scheduler);
    workers.push(w);
    const init = await w.call("init", { workerId, secret: credential });
    assert.notEqual(init.pid, process.pid);
    await w.call("register");
    return w;
  }
  const worker = await makeWorker(),
    ticket = await worker.call("claim", { requestId: randomUUID() });
  assert.equal(ticket.taskId, task);
  const point = await worker.call("write", {
    ticket,
    requestId: randomUUID(),
    payload: { stage: "input-boundary" },
  });
  assert.ok(point.checkpointId);
  assert.equal(await worker.call("validate", { ticket }), true);
  await assert.rejects(
    () => scheduler.checkpoints.read(b.id, point.checkpointId),
    /NOT_FOUND/,
  );
  await assert.rejects(
    () =>
      worker.call("validate", { ticket: { ...ticket, taskId: randomUUID() } }),
    /FENCED/,
  );
  const envCheck = await worker.call("env-check");
  assert.deepEqual(envCheck, {
    schedulerCredentialPresent: false,
    appCredentialPresent: false,
    vaultKeyPresent: false,
  });
  mark("checkpoint-owner-and-worker-process-credential-isolation", {
    workerPid: worker.child.pid,
  });

  mark("task-origin-binds-authenticated-device-and-owner");
  await ok("/api/v1/auth/sessions/" + first.id, {
    method: "DELETE",
    session: a2,
  });
  assert.equal((await request("/api/v1/auth/me", { session: a })).status, 401);
  assert.equal(
    (await request("/api/v2/hub/scheduling/jobs/" + task, { session: a }))
      .status,
    401,
  );
  const after = (
    await runtime.admin.query(
      "SELECT enabled,grant_rev FROM hub.sched_tasks WHERE id=$1",
      [task],
    )
  ).rows[0];
  assert.equal(after.enabled, 0);
  assert.equal(Number(after.grant_rev), 2);
  await assert.rejects(
    () => worker.call("validate", { ticket }),
    /FENCED|REVOKED/,
  );
  await assert.rejects(() => worker.call("load", { ticket }), /FENCED|REVOKED/);
  await assert.rejects(
    () =>
      worker.call("complete", {
        ticket,
        result: createHash("sha256").update(input).digest("hex"),
      }),
    /FENCED|REVOKED/,
  );
  assert.equal(
    Number(
      (
        await runtime.admin.query(
          "SELECT count(*) n FROM hub.sched_artifacts WHERE task_id=$1",
          [task],
        )
      ).rows[0].n,
    ),
    0,
  );
  const fresh = await login(emailA);
  assert.equal(fresh.id, a.id);
  assert.equal((await request("/api/v1/auth/me", { session: a })).status, 401);
  await assert.rejects(
    () => worker.call("validate", { ticket }),
    /FENCED|REVOKED/,
  );
  assert.equal(
    (
      await request("/api/v2/hub/scheduling/jobs/" + task + "/checkpoints", {
        session: fresh,
      })
    ).status,
    404,
  );
  mark("revoked-device-token-and-old-worker-stay-invalid-after-fresh-login", {
    workerPid: worker.child.pid,
  });
  const a2Id = (
    await ok("/api/v1/auth/sessions", { session: a2 })
  ).data.items.find((x) => x.current).id;
  const reauthorizeRequest = {
    enabled: true,
    expectedGrantRevision: 2,
    requestId: randomUUID(),
  };
  const authorized = await ok(
    "/api/v2/hub/scheduling/jobs/" + task + "/authorization",
    { method: "POST", session: a2, body: reauthorizeRequest },
  );
  assert.equal(authorized.data.grantRevision, 3);
  const retryAuthorization = await ok(
    "/api/v2/hub/scheduling/jobs/" + task + "/authorization",
    { method: "POST", session: a2, body: reauthorizeRequest },
  );
  assert.equal(retryAuthorization.data.grantRevision, 3);
  const rebound = (
    await runtime.admin.query(
      "SELECT session_id FROM hub.sched_task_origins WHERE task_id=$1",
      [task],
    )
  ).rows[0];
  assert.equal(rebound.session_id, a2Id);
  await assert.rejects(
    () => worker.call("validate", { ticket }),
    /FENCED|REVOKED/,
  );
  await assert.rejects(
    () =>
      worker.call("complete", {
        ticket,
        result: createHash("sha256").update(input).digest("hex"),
      }),
    /FENCED|REVOKED/,
  );
  mark("explicit-reauthorization-never-revives-old-worker-ticket");

  // Hold the same security transaction used by real asset endpoints, while another device revokes it over HTTP.
  const lockedDevice = await login(emailA),
    lockedSessions = (
      await ok("/api/v1/auth/sessions", { session: lockedDevice })
    ).data.items,
    lockedId = lockedSessions.find((x) => x.current).id;
  let acquired, release;
  const ready = new Promise((done) => (acquired = done)),
    hold = new Promise((done) => (release = done));
  const pendingRead = app.db.withPrincipal(
    { id: a.id, sessionId: lockedId, permissionRevision: 1 },
    () =>
      app.db.asUser(a.id, async (c) => {
        await c.query("SELECT id FROM hub.assets WHERE id=$1", [privateAsset]);
        acquired();
        await hold;
        return true;
      }),
  );
  await ready;
  let revokeSettled = false;
  const revokePending = request("/api/v1/auth/sessions/" + lockedId, {
    method: "DELETE",
    session: a2,
  }).then((v) => {
    revokeSettled = true;
    return v;
  });
  await wait(350);
  assert.equal(
    revokeSettled,
    false,
    "revocation must serialize behind already-authorized transaction",
  );
  release();
  assert.equal(await pendingRead, true);
  assert.equal((await revokePending).status, 204);
  assert.equal(
    (
      await request("/api/v2/hub/assets/" + privateAsset, {
        session: lockedDevice,
      })
    ).status,
    401,
  );
  await assert.rejects(
    () =>
      app.db.withPrincipal(
        { id: a.id, sessionId: lockedId, permissionRevision: 1 },
        () =>
          app.db.asUser(a.id, async (c) =>
            c.query("SELECT id FROM hub.assets WHERE id=$1", [privateAsset]),
          ),
      ),
    /DEVICE_SESSION_REVOKED/,
  );
  mark("device-revoke-linearizes-with-actual-asset-transaction");

  // A real PAUSED checkpoint competes with revocation of the originating device.
  const recoveryDevice = await login(emailA),
    recoverySessions = (
      await ok("/api/v1/auth/sessions", { session: recoveryDevice })
    ).data.items,
    recoverySessionId = recoverySessions.find((x) => x.current).id;
  const recoveryTask = randomUUID();
  await ok("/api/v2/hub/scheduling/jobs", {
    method: "POST",
    session: recoveryDevice,
    body: {
      taskId: recoveryTask,
      capability: "summarize",
      input: "synthetic recovery source",
      idempotencyKey: randomUUID(),
    },
  });
  const beforePause = (
    await ok("/api/v2/hub/scheduling/jobs/" + recoveryTask, {
      session: recoveryDevice,
    })
  ).data;
  const paused = await ok(
    "/api/v2/hub/scheduling/jobs/" + recoveryTask + "/pause",
    {
      method: "POST",
      session: recoveryDevice,
      body: { requestId: randomUUID(), expectedRevision: beforePause.revision },
    },
  );
  assert.equal(paused.data.status, "PAUSED");
  const points = (
    await ok("/api/v2/hub/scheduling/jobs/" + recoveryTask + "/checkpoints", {
      session: recoveryDevice,
    })
  ).data;
  assert.equal(points.length, 1);
  const preRecovery = (
    await ok("/api/v2/hub/scheduling/jobs/" + recoveryTask, {
      session: recoveryDevice,
    })
  ).data;
  const [resumeRace, revokeRace] = await Promise.all([
    request("/api/v2/hub/scheduling/jobs/" + recoveryTask + "/recover", {
      method: "POST",
      session: recoveryDevice,
      body: {
        requestId: randomUUID(),
        checkpointId: points[0].id,
        expectedRevision: preRecovery.revision,
      },
    }),
    request("/api/v1/auth/sessions/" + recoverySessionId, {
      method: "DELETE",
      session: a2,
    }),
  ]);
  assert.equal(revokeRace.status, 204);
  assert.ok(
    [200, 401, 409, 503].includes(resumeRace.status),
    `Unexpected resume status ${resumeRace.status}`,
  );
  const recoveryAfter = (
    await runtime.admin.query(
      "SELECT enabled,status,grant_rev FROM hub.sched_tasks WHERE id=$1",
      [recoveryTask],
    )
  ).rows[0];
  assert.equal(recoveryAfter.enabled, 0);
  assert.ok(Number(recoveryAfter.grant_rev) > 1);
  if (resumeRace.status === 200) {
    const times = (
      await runtime.admin.query(
        "SELECT r.created_ms,floor(extract(epoch from s.revoked_at)*1000)::bigint revoked_ms FROM hub.sched_recoveries r CROSS JOIN identity.sessions s WHERE r.task_id=$1 AND s.id=$2",
        [recoveryTask, recoverySessionId],
      )
    ).rows[0];
    assert.ok(
      Number(times.created_ms) <= Number(times.revoked_ms),
      "successful recovery must commit before device revocation",
    );
  }

  assert.equal(
    (
      await request(
        "/api/v2/hub/scheduling/jobs/" + recoveryTask + "/checkpoints",
        { session: recoveryDevice },
      )
    ).status,
    401,
  );
  assert.notEqual(
    (
      await request(
        "/api/v2/hub/scheduling/jobs/" + recoveryTask + "/recover",
        {
          method: "POST",
          session: a2,
          body: {
            requestId: randomUUID(),
            checkpointId: points[0].id,
            expectedRevision: preRecovery.revision,
          },
        },
      )
    ).status,
    200,
  );
  mark("device-revoke-versus-real-checkpoint-recovery", {
    resumeStatus: resumeRace.status,
    revokeStatus: revokeRace.status,
    enabledAfter: recoveryAfter.enabled,
  });
  // Actual versioned S3 and two independently authenticated devices race archive confirmation and revocation.
  s3 = await makeS3();
  Object.assign(process.env, {
    DULI_S3_ENDPOINT: s3.endpoint,
    DULI_S3_BUCKET: s3.name,
    DULI_S3_ACCESS_KEY_ID: s3.key,
    DULI_S3_SECRET_ACCESS_KEY: s3.secret,
  });
  const archiveDevice = await login(emailA),
    archiveSessions = (
      await ok("/api/v1/auth/sessions", { session: archiveDevice })
    ).data.items,
    archiveDeviceId = archiveSessions.find((x) => x.current).id;
  const archiveTask = randomUUID(),
    archiveInput = "synthetic archive race";
  await ok("/api/v2/hub/scheduling/jobs", {
    method: "POST",
    session: archiveDevice,
    body: {
      taskId: archiveTask,
      capability: "verify",
      input: archiveInput,
      idempotencyKey: randomUUID(),
    },
  });
  const archiveWorker = await makeWorker(),
    archiveTicket = await archiveWorker.call("claim", {
      requestId: randomUUID(),
    });
  assert.equal(archiveTicket.taskId, archiveTask);
  await archiveWorker.call("complete", {
    ticket: archiveTicket,
    result: createHash("sha256").update(archiveInput).digest("hex"),
  });
  const artifact = (
    await ok("/api/v2/hub/scheduling/jobs/" + archiveTask + "/artifact", {
      session: archiveDevice,
    })
  ).data;
  assert.ok(artifact.id);
  const approval = await ok(
    "/api/v2/hub/task-artifacts/" + artifact.id + "/approve",
    {
      method: "POST",
      session: archiveDevice,
      body: { requestId: randomUUID(), expectedRevision: 0 },
    },
  );
  assert.equal(approval.data.revision, 1);
  const [archiveResult, revokeArchive] = await Promise.all([
    request("/api/v2/hub/task-artifacts/" + artifact.id + "/archive", {
      method: "POST",
      session: archiveDevice,
      body: {},
    }),
    request("/api/v1/auth/sessions/" + archiveDeviceId, {
      method: "DELETE",
      session: a2,
    }),
  ]);
  assert.equal(revokeArchive.status, 204);
  assert.ok(
    [200, 401, 409, 503].includes(archiveResult.status),
    `Unexpected archive status ${archiveResult.status}`,
  );
  const receipt = (
    await runtime.admin.query(
      "SELECT receipt_id,version_id,created_ms FROM hub.sched_archives WHERE artifact_id=$1",
      [artifact.id],
    )
  ).rows;
  assert.ok(receipt.length <= 1);
  if (archiveResult.status === 200) {
    assert.equal(receipt.length, 1);
    const revoked = (
      await runtime.admin.query(
        "SELECT floor(extract(epoch from revoked_at)*1000)::bigint n FROM identity.sessions WHERE id=$1",
        [archiveDeviceId],
      )
    ).rows[0];
    assert.ok(
      Number(receipt[0].created_ms) <= Number(revoked.n),
      "archive commit must be linearized before revocation",
    );
  }
  assert.equal(
    (
      await request("/api/v2/hub/task-artifacts/" + artifact.id + "/archive", {
        method: "POST",
        session: archiveDevice,
        body: {},
      })
    ).status,
    401,
  );
  assert.notEqual(
    (
      await request("/api/v2/hub/task-artifacts/" + artifact.id + "/archive", {
        method: "POST",
        session: a2,
        body: {},
      })
    ).status,
    200,
  );
  assert.equal(
    Number(
      (
        await runtime.admin.query(
          "SELECT enabled FROM hub.sched_tasks WHERE id=$1",
          [archiveTask],
        )
      ).rows[0].enabled,
    ),
    0,
  );
  mark("device-revoke-versus-real-s3-asset-archive", {
    archiveStatus: archiveResult.status,
    revokeStatus: revokeArchive.status,
    receiptCount: receipt.length,
  });
  // Archive may complete while the approval device remains valid; afterward the owner retains the formal asset through a separate valid device.
  const priorDevice = await login(emailA),
    priorSessionId = (
      await ok("/api/v1/auth/sessions", { session: priorDevice })
    ).data.items.find((x) => x.current).id;
  const priorTask = randomUUID(),
    priorInput = "synthetic prior archive";
  await ok("/api/v2/hub/scheduling/jobs", {
    method: "POST",
    session: priorDevice,
    body: {
      taskId: priorTask,
      capability: "verify",
      input: priorInput,
      idempotencyKey: randomUUID(),
    },
  });
  const priorWorker = await makeWorker(),
    priorTicket = await priorWorker.call("claim", { requestId: randomUUID() });
  assert.equal(priorTicket.taskId, priorTask);
  await priorWorker.call("complete", {
    ticket: priorTicket,
    result: createHash("sha256").update(priorInput).digest("hex"),
  });
  const priorArtifact = (
    await ok("/api/v2/hub/scheduling/jobs/" + priorTask + "/artifact", {
      session: priorDevice,
    })
  ).data;
  await ok("/api/v2/hub/task-artifacts/" + priorArtifact.id + "/approve", {
    method: "POST",
    session: priorDevice,
    body: { requestId: randomUUID(), expectedRevision: 0 },
  });
  const approvedArchive = (
    await ok("/api/v2/hub/task-artifacts/" + priorArtifact.id + "/archive", {
      method: "POST",
      session: priorDevice,
      body: {},
    })
  ).data;
  assert.ok(
    approvedArchive.assetId &&
      approvedArchive.versionId &&
      approvedArchive.receiptId,
  );
  assert.equal(
    (
      await request("/api/v2/hub/assets/" + approvedArchive.assetId, {
        session: a2,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request("/api/v2/hub/assets/" + approvedArchive.assetId, {
        session: b,
      })
    ).status,
    404,
  );
  await ok("/api/v1/auth/sessions/" + priorSessionId, {
    method: "DELETE",
    session: a2,
  });
  assert.equal(
    (
      await request("/api/v2/hub/assets/" + approvedArchive.assetId, {
        session: priorDevice,
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request("/api/v2/hub/assets/" + approvedArchive.assetId, {
        session: a2,
      })
    ).status,
    200,
  );
  assert.notEqual(
    (
      await request(
        "/api/v2/hub/task-artifacts/" + priorArtifact.id + "/archive",
        { method: "POST", session: a2, body: {} },
      )
    ).status,
    200,
  );
  assert.equal(
    Number(
      (
        await runtime.admin.query(
          "SELECT count(*) n FROM hub.sched_archives WHERE artifact_id=$1",
          [priorArtifact.id],
        )
      ).rows[0].n,
    ),
    1,
  );
  const ownContent = await fetch(
    origin + "/api/v2/hub/versions/" + approvedArchive.versionId + "/content",
    { headers: { Cookie: a2.cookie } },
  );
  assert.equal(ownContent.status, 200);
  const ownBytes = Buffer.from(await ownContent.arrayBuffer());
  const storedHash = (
    await runtime.admin.query("SELECT sha256 FROM hub.versions WHERE id=$1", [
      approvedArchive.versionId,
    ])
  ).rows[0].sha256;
  assert.equal(createHash("sha256").update(ownBytes).digest("hex"), storedHash);
  const foreignContent = await fetch(
    origin + "/api/v2/hub/versions/" + approvedArchive.versionId + "/content",
    { headers: { Cookie: b.cookie } },
  );
  assert.equal(foreignContent.status, 404);
  const publicVersion = randomUUID(),
    publicKey = "p139-public/" + randomUUID() + ".txt",
    publicBody = Buffer.from("synthetic public study data"),
    publicObject = await s3.c.send(
      new PutObjectCommand({
        Bucket: s3.name,
        Key: publicKey,
        Body: publicBody,
      }),
    );
  assert.ok(publicObject.VersionId);
  await runtime.admin.query(
    "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state,storage_bucket) VALUES($1,$2,1,'public.txt','text/plain',$3,$4,$5,$6,'ACTIVE',$7)",
    [
      publicVersion,
      publicAsset,
      publicBody.length,
      createHash("sha256").update(publicBody).digest("hex"),
      publicKey,
      publicObject.VersionId,
      s3.name,
    ],
  );
  const publicContent = await fetch(
    origin + "/api/v2/hub/versions/" + publicVersion + "/content",
    { headers: { Cookie: b.cookie } },
  );
  assert.equal(publicContent.status, 200);
  assert.deepEqual(Buffer.from(await publicContent.arrayBuffer()), publicBody);
  mark("real-s3-content-private-owner-only-public-readable");
  mark("valid-device-can-archive-before-revocation-and-owner-retains-asset", {
    receiptCount: 1,
  });

  // Device A owns the task, device B gives the approval, and device C revokes B.
  const originDevice = await login(emailA),
    approverDevice = await login(emailA);
  const approverId = (
    await ok("/api/v1/auth/sessions", { session: approverDevice })
  ).data.items.find((x) => x.current).id;
  const taskByA = randomUUID(),
    approvalInput = "synthetic two-device approval";
  await ok("/api/v2/hub/scheduling/jobs", {
    method: "POST",
    session: originDevice,
    body: {
      taskId: taskByA,
      capability: "verify",
      input: approvalInput,
      idempotencyKey: randomUUID(),
    },
  });
  const approvalWorker = await makeWorker(),
    approvalTicket = await approvalWorker.call("claim", {
      requestId: randomUUID(),
    });
  assert.equal(approvalTicket.taskId, taskByA);
  await approvalWorker.call("complete", {
    ticket: approvalTicket,
    result: createHash("sha256").update(approvalInput).digest("hex"),
  });
  const candidate = (
    await ok("/api/v2/hub/scheduling/jobs/" + taskByA + "/artifact", {
      session: originDevice,
    })
  ).data;
  const otherDecision = randomUUID();
  await ok("/api/v2/hub/task-artifacts/" + candidate.id + "/approve", {
    method: "POST",
    session: approverDevice,
    body: { requestId: otherDecision, expectedRevision: 0 },
  });
  const approvalDevice = (
    await runtime.admin.query(
      "SELECT session_id FROM hub.sched_approval_devices WHERE kind='artifact' AND approval_id=$1",
      [candidate.id],
    )
  ).rows[0];
  assert.equal(approvalDevice.session_id, approverId);
  await ok("/api/v1/auth/sessions/" + approverId, {
    method: "DELETE",
    session: a2,
  });
  const taskAfterApproverRevoke = (
    await runtime.admin.query(
      "SELECT enabled FROM hub.sched_tasks WHERE id=$1",
      [taskByA],
    )
  ).rows[0];
  assert.equal(taskAfterApproverRevoke.enabled, 1);
  assert.equal(
    (await request("/api/v1/auth/me", { session: originDevice })).status,
    200,
  );
  const deniedArchive = await request(
    "/api/v2/hub/task-artifacts/" + candidate.id + "/archive",
    { method: "POST", session: originDevice, body: {} },
  );
  assert.notEqual(deniedArchive.status, 200);
  assert.equal(
    Number(
      (
        await runtime.admin.query(
          "SELECT count(*) n FROM hub.sched_archives WHERE artifact_id=$1",
          [candidate.id],
        )
      ).rows[0].n,
    ),
    0,
  );
  const newDecision = randomUUID();
  await ok("/api/v2/hub/task-artifacts/" + candidate.id + "/approve", {
    method: "POST",
    session: originDevice,
    body: { requestId: newDecision, expectedRevision: 1 },
  });
  const freshArchive = await ok(
    "/api/v2/hub/task-artifacts/" + candidate.id + "/archive",
    { method: "POST", session: originDevice, body: {} },
  );
  assert.ok(freshArchive.data.receiptId);
  assert.equal(
    Number(
      (
        await runtime.admin.query(
          "SELECT count(*) n FROM hub.sched_archives WHERE artifact_id=$1",
          [candidate.id],
        )
      ).rows[0].n,
    ),
    1,
  );
  mark(
    "approver-device-revocation-invalidates-approval-independently-of-task-owner",
    { oldApprovalStatus: deniedArchive.status, newReceiptCount: 1 },
  );

  // Tool approval belongs to device B independently of device A's task origin.
  const toolOrigin = await login(emailA),
    toolApprover = await login(emailA),
    toolApproverId = (
      await ok("/api/v1/auth/sessions", { session: toolApprover })
    ).data.items.find((x) => x.current).id;
  const toolTask = randomUUID();
  await ok("/api/v2/hub/scheduling/jobs", {
    method: "POST",
    session: toolOrigin,
    body: {
      taskId: toolTask,
      capability: "verify",
      input: "synthetic tool approval",
      idempotencyKey: randomUUID(),
    },
  });
  const actualWorker = await makeWorker(),
    toolTicket = await actualWorker.call("claim", { requestId: randomUUID() });
  assert.equal(toolTicket.taskId, toolTask);
  const extension = (
    await ok("/api/v2/hub/security/extensions", {
      method: "POST",
      session: toolOrigin,
      body: {
        id: "p139.approval-probe",
        version: "1.0.0",
        kind: "mcp",
        codeHash: probeCodeHash,
        tools: ["task.inspect"],
      },
    })
  ).data;
  const grant = (
    await ok("/api/v2/hub/scheduling/jobs/" + toolTask + "/tool-approvals", {
      method: "POST",
      session: toolApprover,
      body: {
        decisionId: randomUUID(),
        subject: extension.digest,
        tools: ["task.inspect"],
        expiresAt: Date.now() + 90000,
      },
    })
  ).data;
  assert.equal(
    (
      await scheduler.security.invoke(
        actualWorker.session,
        toolTicket,
        grant.grantId,
        extension.digest,
        "task.inspect",
        {},
      )
    ).trust,
    "untrusted",
  );
  const activeBridge = new ExtensionToolBridge(
    scheduler.security,
    actualWorker.session,
    toolTicket,
    grant.grantId,
    extension.digest,
  );
  await assert.rejects(
    () => activeBridge.verifyCode("f".repeat(64)),
    /EXTENSION_CODE_MISMATCH/,
  );
  // The approver is valid at the first check and expires during a real audit insert before transaction commit.
  const verifiedBefore = Number(
    (
      await runtime.admin.query(
        "SELECT count(*) n FROM hub.sched_security_audit WHERE action='EXTENSION_CODE_VERIFIED'",
      )
    ).rows[0].n,
  );
  await runtime.admin.query(
    "CREATE FUNCTION hub.p139_delay_launch_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.action='EXTENSION_CODE_VERIFIED' THEN PERFORM pg_sleep(3);END IF;RETURN NEW;END$$; CREATE TRIGGER p139_delay_launch_audit BEFORE INSERT ON hub.sched_security_audit FOR EACH ROW EXECUTE FUNCTION hub.p139_delay_launch_audit()",
  );
  try {
    await runtime.admin.query(
      "UPDATE identity.sessions SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=$1",
      [toolApproverId],
    );
    const started = Date.now();
    await assert.rejects(
      () => activeBridge.verifyCode(probeCodeHash),
      /APPROVAL_DEVICE_REVOKED|DEVICE_SESSION_REVOKED/,
    );
    assert.ok(Date.now() - started >= 2500);
    const verifiedAfter = Number(
      (
        await runtime.admin.query(
          "SELECT count(*) n FROM hub.sched_security_audit WHERE action='EXTENSION_CODE_VERIFIED'",
        )
      ).rows[0].n,
    );
    assert.equal(verifiedAfter, verifiedBefore);
    const denial = (
      await runtime.admin.query(
        "SELECT reason FROM hub.sched_security_audit WHERE action='EXTENSION_DENIED' ORDER BY seq DESC LIMIT 1",
      )
    ).rows[0];
    assert.match(
      denial.reason,
      /APPROVAL_DEVICE_REVOKED|DEVICE_SESSION_REVOKED/,
    );
    mark("approval-expires-during-launch-commit-denial-audit-survives", {
      delayMs: Date.now() - started,
      successAuditRolledBack: true,
      denialAuditPersisted: true,
    });
  } finally {
    await runtime.admin.query(
      "DROP TRIGGER p139_delay_launch_audit ON hub.sched_security_audit; DROP FUNCTION hub.p139_delay_launch_audit()",
    );
    await runtime.admin.query(
      "UPDATE identity.sessions SET expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1",
      [toolApproverId],
    );
  }
  await ok("/api/v1/auth/sessions/" + toolApproverId, {
    method: "DELETE",
    session: a2,
  });
  assert.equal(
    Number(
      (
        await runtime.admin.query(
          "SELECT enabled FROM hub.sched_tasks WHERE id=$1",
          [toolTask],
        )
      ).rows[0].enabled,
    ),
    1,
  );
  await assert.rejects(
    () =>
      scheduler.security.invoke(
        actualWorker.session,
        toolTicket,
        grant.grantId,
        extension.digest,
        "task.inspect",
        {},
      ),
    /APPROVAL_DEVICE_REVOKED/,
  );
  const revokedBridge = new ExtensionToolBridge(
    scheduler.security,
    actualWorker.session,
    toolTicket,
    grant.grantId,
    extension.digest,
  );
  await assert.rejects(
    () => revokedBridge.verifyCode(probeCodeHash),
    /APPROVAL_DEVICE_REVOKED/,
  );
  await assert.rejects(
    () => runIsolatedProbe(revokedBridge, probeCodeHash),
    /APPROVAL_DEVICE_REVOKED/,
  );
  const replacement = (
    await ok("/api/v2/hub/scheduling/jobs/" + toolTask + "/tool-approvals", {
      method: "POST",
      session: toolOrigin,
      body: {
        decisionId: randomUUID(),
        subject: extension.digest,
        tools: ["task.inspect"],
        expiresAt: Date.now() + 90000,
      },
    })
  ).data;
  assert.notEqual(replacement.grantId, grant.grantId);
  assert.equal(
    (
      await scheduler.security.invoke(
        actualWorker.session,
        toolTicket,
        replacement.grantId,
        extension.digest,
        "task.inspect",
        {},
      )
    ).trust,
    "untrusted",
  );
  await assert.rejects(
    () =>
      scheduler.security.invoke(
        actualWorker.session,
        toolTicket,
        grant.grantId,
        extension.digest,
        "task.inspect",
        {},
      ),
    /APPROVAL_DEVICE_REVOKED/,
  );
  mark("tool-approval-device-revocation-blocks-launch-and-old-grant", {
    workerPid: actualWorker.child.pid,
  });

  // Expiry occurs in the real session table while an actual Worker still holds an execution ticket.
  const expiredDevice = await login(emailA),
    expiredId = (
      await ok("/api/v1/auth/sessions", { session: expiredDevice })
    ).data.items.find((x) => x.current).id,
    expiredTask = randomUUID();
  await ok("/api/v2/hub/scheduling/jobs", {
    method: "POST",
    session: expiredDevice,
    body: {
      taskId: expiredTask,
      capability: "verify",
      input: "synthetic expiry",
      idempotencyKey: randomUUID(),
    },
  });
  const expiryWorker = await makeWorker(),
    expiryTicket = await expiryWorker.call("claim", {
      requestId: randomUUID(),
    });
  assert.equal(expiryTicket.taskId, expiredTask);
  await runtime.admin.query(
    "UPDATE identity.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [expiredId],
  );
  assert.equal(
    (await request("/api/v1/auth/me", { session: expiredDevice })).status,
    401,
  );
  await assert.rejects(
    () => expiryWorker.call("validate", { ticket: expiryTicket }),
    /DEVICE_SESSION_REVOKED|FENCED/,
  );
  assert.equal((await scheduler.inspect(a.id, expiredTask)).authorized, false);
  mark("expired-device-stops-running-worker-authorization", {
    workerPid: expiryWorker.child.pid,
  });
  await scheduler.revoke(expiryTicket.workerId);
  const preExpiredDevice=await login(emailA),preExpiredSession=(await ok('/api/v1/auth/sessions',{session:preExpiredDevice})).data.items.find(x=>x.current).id,preExpiredTask=randomUUID();
  await ok('/api/v2/hub/scheduling/jobs',{method:'POST',session:preExpiredDevice,body:{taskId:preExpiredTask,capability:'verify',input:'synthetic private input not for expired worker',idempotencyKey:randomUUID()}});
  await runtime.admin.query("UPDATE identity.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[preExpiredSession]);
  const beforeClaimWorker=await makeWorker(),notIssued=await beforeClaimWorker.call('claim',{requestId:randomUUID()});assert.equal(notIssued,null);const expiredQueued=(await runtime.admin.query('SELECT status,current_id FROM hub.sched_tasks WHERE id=$1',[preExpiredTask])).rows[0];assert.equal(expiredQueued.status,'PAUSED');assert.equal(expiredQueued.current_id,null);mark('expired-device-before-first-claim-receives-no-ticket-or-input',{workerPid:beforeClaimWorker.child.pid});
  const fakeSecret = "SYNTHETIC-ONLY-" + randomUUID(),
    badUrl =
      "postgresql://tester:" + fakeSecret + "@%invalid-host:99999/synthetic";
  const errorChild = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "scripts/duli-scheduler.mjs",
      "cloud",
      "health",
      randomUUID(),
    ],
    {
      env: {
        ...process.env,
        SCHEDULER_DATABASE_URL: badUrl,
        DULI_SCHED_OWNER: a.id,
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let errorOutput = "";
  errorChild.stdout.on("data", (b) => (errorOutput += b));
  errorChild.stderr.on("data", (b) => (errorOutput += b));
  const errorExit = await new Promise((resolveExit) =>
    errorChild.once("exit", (code, signal) => resolveExit({ code, signal })),
  );
  assert.notEqual(errorExit.code, 0);
  assert.equal(errorOutput.includes(fakeSecret), false);
  assert.equal(errorOutput.includes(badUrl), false);
  assert.match(errorOutput, /SCHEDULER_UNAVAILABLE|INVALID/);
  mark("real-scheduler-error-output-redacts-connection-secret", {
    exitCode: errorExit.code,
  });
  const audit = (
    await runtime.admin.query(
      "SELECT action,outcome,reason,subject FROM hub.sched_security_audit ORDER BY seq",
    )
  ).rows;
  assert.ok(audit.some((x) => x.action === "DEVICE_LOGIN"));
  assert.ok(audit.some((x) => x.action === "DEVICE_REVOKED"));
  assert.ok(audit.some((x) => x.action === "DEVICE_AUTH_DENIED"));
  const serialized = JSON.stringify(audit);
  for (const secret of [
    password,
    a.csrf,
    a2.csrf,
    a.cookie.split("=")[1],
    a2.cookie.split("=")[1],
  ])
    assert.equal(serialized.includes(secret), false);
  assert.ok(
    Number(
      (
        await runtime.admin.query(
          "SELECT count(*) n FROM hub.sched_events WHERE task_id=$1 AND kind='TASK_DEVICE_REVOKED'",
          [task],
        )
      ).rows[0].n,
    ) >= 1,
  );
  const mixed = await scheduler.security.verifyAudit();
  assert.equal(mixed.valid, true);
  assert.ok(mixed.count >= audit.length);
  const deniedLaunch = (
    await runtime.admin.query(
      "SELECT reason FROM hub.sched_security_audit WHERE action='EXTENSION_DENIED'",
    )
  ).rows.map((x) => x.reason);
  assert.ok(deniedLaunch.includes("EXTENSION_CODE_MISMATCH"));
  assert.ok(deniedLaunch.includes("APPROVAL_DEVICE_REVOKED"));
  mark(
    "mixed-identity-and-tool-audit-chain-verifies-and-launch-denials-persist",
    { events: mixed.count },
  );
  mark("device-audit-and-task-revocation-events-redact-sensitive-values");
  const localDir = join(runRoot, "local-web");
  await mkdir(localDir, { recursive: true });
  const localData = join(localDir, "study.db");
  const local = await createApp({
    dataPath: localData,
    vaultKey: randomBytes(32),
    port: 0,
    accountBaseUrl: origin,
  });
  try {
    const localOrigin = await local.listen({ host: "127.0.0.1", port: 0 });
    const hostile = await fetch(localOrigin + "/api/v2/hub/local/session", {
      method: "POST",
      headers: {
        Origin: "https://hostile.invalid",
        "X-Duli-Client": "AssetCenter",
      },
    });
    assert.equal(hostile.status, 403);
    const sessionResponse = await fetch(
      localOrigin + "/api/v2/hub/local/session",
      {
        method: "POST",
        headers: { Origin: localOrigin, "X-Duli-Client": "AssetCenter" },
      },
    );
    assert.equal(sessionResponse.status, 200);
    const cookie = sessionResponse.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const realDatabase = new DatabaseSync(join(localDir, "hub", "hub.db"), {
      readOnly: true,
    });
    const oldVersion = Number(
      realDatabase.prepare("PRAGMA user_version").get().user_version,
    );
    try {
      for (const op of [
        "authorize",
        "control",
        "security:ready",
        "recovery:afterBoot",
      ]) {
        const attack = await fetch(
          localOrigin +
            "/api/v2/hub/local/internal-scheduler?trustedScheduler=true",
          {
            method: "POST",
            headers: {
              Origin: localOrigin,
              Cookie: cookie,
              "Content-Type": "application/json",
              "X-Trusted-Scheduler": "true",
            },
            body: JSON.stringify({
              trustedScheduler: true,
              op,
              args: [randomUUID(), randomUUID()],
            }),
          },
        );
        assert.ok(
          [403, 404].includes(attack.status),
          `unexpected local dispatch status ${attack.status}`,
        );
      }
      const identityProbe = await fetch(
        localOrigin +
          "/api/v2/hub/local/internal-scheduler-identity?trustedScheduler=true",
        { headers: { Cookie: cookie, "X-Trusted-Scheduler": "true" } },
      );
      assert.ok([403, 404].includes(identityProbe.status));
      assert.equal(
        Number(realDatabase.prepare("PRAGMA user_version").get().user_version),
        oldVersion,
      );
    } finally {
      realDatabase.close();
    }
    mark(
      "web-cannot-reach-trusted-local-scheduler-through-headers-body-or-query",
    );
  } finally {
    await local.close();
  }
} catch (error) {
  results.push({ name: "suite", status: "failed", error: safeError(error) });
  console.error("FAIL " + safeError(error));
} finally {
  for (const w of workers) await w.close().catch(() => {});
  if (app) await app.close().catch(() => {});
  if (pool) await pool.end().catch(() => {});
  if (runtime) await runtime.stop().catch(() => {});
  if (s3) {
    await s3.close().catch(() => {});
    const q = JSON.parse(
      (
        await docker("docker", ["inspect", s3.containerId], {
          windowsHide: true,
          timeout: 10000,
        })
      ).stdout,
    )[0];
    assert.equal(q.Config.Labels["duli.p139"], runId);
    await docker("docker", ["rm", s3.containerId], {
      windowsHide: true,
      timeout: 10000,
    });
  }
}
const failed = results.filter((x) => x.status === "failed");
await writeFile(
  join(evidence, "identity.json"),
  JSON.stringify(
    {
      suite: "P1.3.9 identity and authorization",
      generatedAt: new Date().toISOString(),
      status: failed.length ? "failed" : "passed",
      results,
    },
    null,
    2,
  ),
);
console.log(
  JSON.stringify({
    passed: results.length - failed.length,
    failed: failed.length,
  }),
);
if (failed.length) process.exitCode = 1;
