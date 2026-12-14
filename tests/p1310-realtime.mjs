// Full production HTTP/SSE and local IPC paths in isolated synthetic workspaces.
// Run node --import tsx tests/p1310-realtime.mjs
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { spawn, spawnSync, fork } from "node:child_process";
import { mkdir, writeFile, readFile, access } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { createRequire } from "node:module";
import { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { createApp } from "../apps/zhiheng/server/app.ts";
import { LocalCoordinator } from "../apps/zhiheng/server/modules/assets/coordinator.ts";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
const require = createRequire(import.meta.url),
  root = resolve("work/tasks/duli-p1310"),
  dir = join(root, "tmp", "realtime-" + randomUUID()),
  evidence = join(root, "evidence");
await mkdir(dir, { recursive: true });
await mkdir(evidence, { recursive: true });
const cases = [],
  streams = [];
let runtime, cloud, web, desktop, pool, host, coord, revoker;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const safeError = (e) =>
  String(e?.stack || e)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, "[redacted database URL]")
    .replace(
      /(password|csrf|cookie|token)(\s*[=:]\s*)[^\s,;]+/gi,
      "$1$2[redacted]",
    );
const mark = (name, detail = {}) => {
  cases.push({ name, status: "passed", ...detail });
  console.log("PASS", name);
};
async function until(fn, ms = 18000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await wait(100);
  }
  throw Error("WAIT_TIMEOUT " + (last instanceof Error ? safeError(last) : ""));
}
async function call(
  origin,
  path,
  { method = "GET", body, cookie, csrf, headers = {} } = {},
) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = {};
  }
  return {
    status: response.status,
    ok: response.ok,
    data,
    cookie: response.headers.get("set-cookie")?.split(";")[0],
  };
}
const ok = async (origin, path, options) => {
  const r = await call(origin, path, options);
  assert.ok(
    r.ok,
    `${path} HTTP ${r.status} ${r.data.code || r.data.error || ""}`,
  );
  return r;
};
async function openSSE(origin, path, headers = {}) {
  const abort = new AbortController(),
    response = await fetch(origin + path, {
      headers: { Origin: origin, ...headers },
      signal: abort.signal,
    });
  assert.equal(response.status, 200, `SSE HTTP ${response.status}`);
  assert.match(
    response.headers.get("content-type") || "",
    /text\/event-stream/,
  );
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffer = "",
    closed = false,
    error;
  const frames = [];
  const done = (async () => {
    try {
      while (true) {
        const r = await reader.read();
        if (r.done) break;
        buffer += decoder.decode(r.value, { stream: true });
        let split;
        while ((split = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const type = /^event:\s*(.*)$/m.exec(block)?.[1],
            id = /^id:\s*(.*)$/m.exec(block)?.[1],
            data = /^data:\s*(.*)$/m.exec(block)?.[1];
          if (type && data) {
            let payload;
            try {
              payload = JSON.parse(data);
            } catch {
              throw Error("INVALID_SSE_JSON");
            }
            frames.push({ type, id, payload });
          }
        }
      }
    } catch (e) {
      if (!abort.signal.aborted) error = e;
    } finally {
      closed = true;
    }
  })();
  const stream = {
    frames,
    done,
    get closed() {
      return closed;
    },
    get error() {
      return error;
    },
    lastCursor() {
      return [...frames].reverse().find((x) => x.id)?.id;
    },
    async expect(predicate, ms = 18000) {
      return until(() => frames.find(predicate), ms);
    },
    async expectClosed(ms = 7000) {
      await Promise.race([
        done,
        wait(ms).then(() => {
          throw Error("SSE_NOT_CLOSED");
        }),
      ]);
    },
    async close() {
      abort.abort();
      await done;
    },
  };
  streams.push(stream);
  return stream;
}
async function worker(mode, owner, dataDir, master, cap = "verify") {
  const env = {
    ...process.env,
    DULI_SCHED_OWNER: owner,
    ...(dataDir
      ? { DULI_SCHED_DATA: dataDir, CPA_VAULT_KEY: master.toString("base64") }
      : runtime.env),
  };
  const p = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "scripts/duli-scheduler.mjs",
      mode,
      "run",
      cap,
      "--once",
    ],
    { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  p.stdout.on("data", (b) => (output += b));
  p.stderr.on("data", (b) => (output += b));
  const result = await new Promise((resolveResult, reject) => {
    const timer = setTimeout(() => {
      p.kill();
      reject(Error("WORKER_TIMEOUT"));
    }, 30000);
    p.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveResult({ code, signal });
    });
    p.once("error", reject);
  });
  assert.equal(result.code, 0, safeError(Error(output)));
  return { supervisorPid: p.pid };
}
async function hostProcess(dataDir, master) {
  const env = {
    ...Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP", "PATH"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    ),
    P1310_HUB_ROOT: join(dataDir, "hub"),
    P1310_TEST_MASTER: master.toString("base64"),
  };
  const child = fork(resolve("tests/p1310-coordinator-host.mjs"), ["host"], {
    env,
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });
  let err = "";
  child.stderr.on("data", (b) => (err += b));
  const ready = await Promise.race([
    new Promise((ok) => child.once("message", ok)),
    new Promise((_, no) =>
      child.once("exit", (c) => no(Error("HOST_EXIT_" + c + " " + err))),
    ),
    wait(15000).then(() => {
      throw Error("HOST_READY_TIMEOUT");
    }),
  ]);
  assert.equal(ready.ready, true);
  return {
    child,
    env,
    close: async () => {
      const done = new Promise((ok) => child.once("exit", ok));
      if (child.connected) child.disconnect();
      await done;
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
      join(dir, "server"),
    ],
    { cwd: process.cwd(), encoding: "utf8", windowsHide: true },
  );
  if (compile.status !== 0)
    throw Error(
      "SERVER_COMPILE_FAILED " + compile.stderr + " " + compile.stdout,
    );
  runtime = await startDatabase({ directory: join(dir, "postgres") });
  const port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  Object.assign(process.env, runtime.env, {
    PUBLIC_ORIGIN: origin,
    DISABLE_WORKER: "1",
    NODE_ENV: "test",
  });
  const { createApplication } = require(
    join(dir, "server/services/api/src/main.js"),
  );
  cloud = await createApplication();
  await cloud.app.listen(port, "127.0.0.1");
  const password = "Synthetic-only-" + randomUUID(),
    emailA = `p1310-${randomUUID()}@example.invalid`,
    emailB = `p1310-${randomUUID()}@example.invalid`;
  async function register(email, displayName) {
    const r = await ok(origin, "/api/v1/auth/register", {
      method: "POST",
      body: { email, displayName, password },
    });
    return { cookie: r.cookie, csrf: r.data.csrfToken, id: r.data.user.id };
  }
  async function login(email) {
    const r = await ok(origin, "/api/v1/auth/login", {
      method: "POST",
      body: { email, password },
    });
    return { cookie: r.cookie, csrf: r.data.csrfToken, id: r.data.user.id };
  }
  const a = await register(emailA, "测试甲"),
    a2 = await login(emailA),
    b = await register(emailB, "测试乙");
  assert.equal(a.id, a2.id);
  assert.notEqual(a.id, b.id);
  const auth = (s) => ({ cookie: s.cookie, csrf: s.csrf });
  const list = async (s) =>
    (await ok(origin, "/api/v2/hub/notifications", auth(s))).data;
  const initialA = await list(a),
    initialB = await list(a2);
  const sa = await openSSE(
      origin,
      "/api/v2/hub/events/stream?cursor=" + encodeURIComponent(initialA.cursor),
      { Cookie: a.cookie },
    ),
    sb = await openSSE(
      origin,
      "/api/v2/hub/events/stream?cursor=" + encodeURIComponent(initialB.cursor),
      { Cookie: a2.cookie },
    );
  const task1 = randomUUID();
  await ok(origin, "/api/v2/hub/scheduling/jobs", {
    method: "POST",
    ...auth(a),
    body: {
      taskId: task1,
      capability: "verify",
      input: "synthetic real-time task",
      idempotencyKey: randomUUID(),
    },
  });
  const firstWorker = await worker("cloud", a.id);
  const successA = await sa.expect(
      (x) =>
        x.type === "update" &&
        x.payload.taskId === task1 &&
        x.payload.kind === "TASK_SUCCEEDED",
    ),
    successB = await sb.expect(
      (x) =>
        x.type === "update" &&
        x.payload.taskId === task1 &&
        x.payload.kind === "TASK_SUCCEEDED",
    );
  assert.equal(successA.payload.eventId, successB.payload.eventId);
  await until(
    async () =>
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.sched_bus_deliveries d JOIN hub.sched_bus_events e ON e.event_id=d.event_id WHERE e.aggregate_type='task' AND e.aggregate_id=$1 AND d.state<>'DELIVERED'",
            [task1],
          )
        ).rows[0].n,
      ) === 0,
  );
  const initialListA = await list(a),
    initialListB = await list(a2),
    notice = initialListA.items.find(
      (x) => x.event.taskId === task1 && x.event.kind === "TASK_SUCCEEDED",
    );
  assert.ok(notice);
  assert.ok(initialListB.items.some((x) => x.id === notice.id));
  const unread = initialListB.unreadCount;
  const readResult = await ok(
    origin,
    "/api/v2/hub/notifications/" + encodeURIComponent(notice.id) + "/read",
    { method: "POST", ...auth(a), body: {} },
  );
  assert.equal(readResult.data.changed, 1);
  await sb.expect(
    (x) => x.type === "update" && x.payload.kind === "NOTIFICATIONS_READ",
  );
  assert.equal((await list(a2)).unreadCount, unread - 1);
  mark("cloud-real-worker-auto-dispatch-two-devices-and-shared-read", {
    supervisorPid: firstWorker.supervisorPid,
  });
  await sb.close();
  const cursorBeforeBreak = sb.lastCursor();
  assert.ok(cursorBeforeBreak);
  const previousIds = new Set(
    sb.frames.filter((x) => x.type === "update").map((x) => x.payload.eventId),
  );
  const task2 = randomUUID();
  await ok(origin, "/api/v2/hub/scheduling/jobs", {
    method: "POST",
    ...auth(a2),
    body: {
      taskId: task2,
      capability: "verify",
      input: "committed while client disconnected",
      idempotencyKey: randomUUID(),
    },
  });
  await worker("cloud", a.id);
  await until(async () =>
    (await list(a2)).items.some(
      (x) => x.event.taskId === task2 && x.event.kind === "TASK_SUCCEEDED",
    ),
  );
  const committed = Number(
    (
      await runtime.admin.query(
        "SELECT count(*) n FROM hub.sched_notifications n JOIN hub.sched_bus_events e ON e.event_id=n.event_id WHERE e.task_id=$1 AND e.kind='TASK_SUCCEEDED'",
        [task2],
      )
    ).rows[0].n,
  );
  assert.equal(committed, 1);
  const resumed = await openSSE(origin, "/api/v2/hub/events/stream", {
    Cookie: a2.cookie,
    "Last-Event-ID": cursorBeforeBreak,
  });
  await resumed.expect(
    (x) =>
      x.type === "update" &&
      x.payload.taskId === task2 &&
      x.payload.kind === "TASK_SUCCEEDED",
  );
  assert.equal(
    new Set(
      resumed.frames
        .filter((x) => x.type === "update")
        .map((x) => x.payload.eventId),
    ).size,
    resumed.frames.filter((x) => x.type === "update").length,
  );
  assert.ok(
    resumed.frames
      .filter((x) => x.type === "update")
      .every((x) => !previousIds.has(x.payload.eventId)),
  );
  const replay = (
    await ok(
      origin,
      "/api/v2/hub/events/replay?cursor=" +
        encodeURIComponent(cursorBeforeBreak),
      auth(a2),
    )
  ).data;
  assert.ok(
    replay.items.some((x) => x.taskId === task2 && x.kind === "TASK_SUCCEEDED"),
  );
  mark("real-http-disconnect-durable-commit-and-last-event-id-replay", {
    committedNotifications: committed,
  });
  const otherBefore = await list(b);
  assert.ok(
    !otherBefore.items.some(
      (x) => x.event.taskId === task1 || x.event.taskId === task2,
    ),
  );
  assert.equal(
    (
      await call(
        origin,
        "/api/v2/hub/notifications/" + encodeURIComponent(notice.id),
        auth(b),
      )
    ).status,
    404,
  );
  const anonymous = await call(origin, "/api/v1/auth/me", {
    headers: { Cookie: "cpa_session=" + "a".repeat(64) },
  });
  assert.equal(anonymous.status, 401);
  const anonymousAudit = (
    await runtime.admin.query(
      "SELECT id FROM hub.sched_security_audit WHERE owner_id IS NULL AND action='DEVICE_AUTH_DENIED' ORDER BY seq DESC LIMIT 1",
    )
  ).rows[0];
  assert.ok(anonymousAudit);
  const anonymousEvent = "security-audit:" + anonymousAudit.id;
  await until(
    async () =>
      Number(
        (
          await runtime.admin.query(
            "SELECT count(*) n FROM hub.sched_bus_deliveries WHERE event_id=$1 AND state='DELIVERED'",
            [anonymousEvent],
          )
        ).rows[0].n,
      ) === 2,
  );
  assert.ok(
    !(await list(a2)).items.some((x) => x.event.eventId === anonymousEvent),
  );
  assert.ok(
    !(await list(b)).items.some((x) => x.event.eventId === anonymousEvent),
  );
  const anonymousReplay = (
    await ok(
      origin,
      "/api/v2/hub/events/replay?cursor=" +
        encodeURIComponent(otherBefore.cursor),
      auth(b),
    )
  ).data;
  assert.ok(!anonymousReplay.items.some((x) => x.eventId === anonymousEvent));
  mark("anonymous-security-event-is-consumed-without-cross-user-delivery");
  const asset = randomUUID(),
    version = randomUUID();
  await runtime.admin.query(
    "INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,revision) VALUES($1,$2,'private','synthetic','document','private','synthetic','public-distribution',1)",
    [asset, a.id],
  );
  await runtime.admin.query(
    "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state,storage_bucket) VALUES($1,$2,1,'a.txt','text/plain',1,$3,$4,'v1','ACTIVE','synthetic')",
    [version, asset, sha("a"), randomUUID()],
  );
  await runtime.admin.query(
    "INSERT INTO hub.grants(asset_id,owner_id,grantee,expires_at,revoked) VALUES($1,$2,$3,now()+interval '1 hour',false)",
    [asset, a.id, b.id],
  );
  pool = new pg.Pool({
    connectionString: runtime.env.SCHEDULER_DATABASE_URL,
    max: 3,
  });
  const { Scheduler } = await import("../packages/scheduler/src/engine.ts"),
    { pgStore } = await import("../packages/scheduler/src/stores.ts");
  const authority = (await runtime.admin.query("SELECT id FROM hub.instance"))
      .rows[0].id,
    scheduler = new Scheduler(pgStore(pool), { authority, mode: "cloud" });
  const beforeAsset = (await list(b)).cursor;
  const sharedEvent = (
    await scheduler.events.publish(b.id, {
      aggregateType: "asset",
      aggregateId: asset,
      kind: "ASSET_UPDATED",
      requestId: randomUUID(),
    })
  ).eventId;
  await until(async () =>
    (await list(b)).items.some((x) => x.event.eventId === sharedEvent),
  );
  const assetNotice = (await list(b)).items.find(
    (x) => x.event.eventId === sharedEvent,
  );
  assert.ok(assetNotice);
  await ok(origin, "/api/v2/hub/assets/" + asset + "/grant", {
    method: "POST",
    ...auth(a),
    body: {
      grantee: b.id,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      revoked: true,
    },
  });
  assert.ok(
    !(await list(b)).items.some((x) => x.event.eventId === sharedEvent),
  );
  assert.equal(
    (
      await call(
        origin,
        "/api/v2/hub/notifications/" + encodeURIComponent(assetNotice.id),
        auth(b),
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await call(
        origin,
        "/api/v2/hub/notifications/" +
          encodeURIComponent(assetNotice.id) +
          "/read",
        { method: "POST", ...auth(b), body: {} },
      )
    ).status,
    404,
  );
  const removed = (
    await ok(
      origin,
      "/api/v2/hub/events/replay?cursor=" + encodeURIComponent(beforeAsset),
      auth(b),
    )
  ).data;
  assert.ok(!removed.items.some((x) => x.eventId === sharedEvent));
  await until(async () =>
    (await list(b)).items.some(
      (x) => x.event.kind === "PERMISSION_REVOKED" && x.event.assetId === null,
    ),
  );
  const sharedStream = await openSSE(
    origin,
    "/api/v2/hub/events/stream?cursor=" + encodeURIComponent(beforeAsset),
    { Cookie: b.cookie },
  );
  await sharedStream.expect(
    (x) => x.type === "update" && x.payload.kind === "PERMISSION_REVOKED",
  );
  assert.ok(
    !sharedStream.frames.some(
      (x) =>
        x.type === "update" &&
        (x.payload.eventId === sharedEvent || x.payload.assetId === asset),
    ),
  );
  await sharedStream.close();
  mark("cross-user-and-revoked-asset-filter-list-detail-read-and-replay");
  const sessions = (await ok(origin, "/api/v1/auth/sessions", auth(a))).data
      .items,
    sessionA = sessions.find((x) => x.current).id;
  await ok(origin, "/api/v1/auth/sessions/" + sessionA, {
    method: "DELETE",
    ...auth(a2),
  });
  await sa.expectClosed(9000);
  assert.equal(
    (await call(origin, "/api/v2/hub/notifications", auth(a))).status,
    401,
  );
  const afterRevoke = await list(a2);
  assert.ok(!afterRevoke.items.some((x) => x.event.taskId === task1));
  assert.equal(
    (
      await call(
        origin,
        "/api/v2/hub/notifications/" + encodeURIComponent(notice.id),
        auth(a2),
      )
    ).status,
    404,
  );
  const oldFrameCount = sa.frames.length;
  const taskAfterRevocation = randomUUID();
  await ok(origin, "/api/v2/hub/scheduling/jobs", {
    method: "POST",
    ...auth(a2),
    body: {
      taskId: taskAfterRevocation,
      capability: "verify",
      input: "protected after device revocation",
      idempotencyKey: randomUUID(),
    },
  });
  await worker("cloud", a.id);
  await resumed.expect(
    (x) =>
      x.type === "update" &&
      x.payload.taskId === taskAfterRevocation &&
      x.payload.kind === "TASK_SUCCEEDED",
  );
  assert.equal(sa.frames.length, oldFrameCount);
  mark("revoked-device-stream-closes-and-task-events-disappear", {
    protectedEventCreatedAfterRevocation: true,
    oldStreamReceivedNewEvents: false,
  });
  const dataDir = join(dir, "local-data");
  await mkdir(dataDir, { recursive: true });
  const dataPath = join(dataDir, "study.db"),
    master = randomBytes(32);
  host = await hostProcess(dataDir, master);
  web = await createApp({
    dataPath,
    vaultKey: master,
    port: 0,
    accountBaseUrl: origin,
  });
  await web.listen({ host: "127.0.0.1", port: 0 });
  const webOrigin = `http://127.0.0.1:${web.server.address().port}`;
  const desktopToken = randomBytes(32).toString("hex");
  desktop = await createApp({
    dataPath,
    vaultKey: master,
    port: 0,
    desktopToken,
    accountBaseUrl: origin,
  });
  await desktop.listen({ host: "127.0.0.1", port: 0 });
  const desktopOrigin = `http://127.0.0.1:${desktop.server.address().port}`;
  const webSession = await ok(webOrigin, "/api/v2/hub/local/session", {
      method: "POST",
      headers: { "X-Duli-Client": "AssetCenter" },
      body: {},
    }),
    deskSession = await ok(desktopOrigin, "/api/v2/hub/local/session", {
      method: "POST",
      headers: {
        "X-Duli-Client": "AssetCenter",
        "X-Desktop-Session": desktopToken,
      },
      body: {},
    });
  assert.equal(
    (
      await call(desktopOrigin, "/api/v2/hub/local/notifications", {
        cookie: deskSession.cookie,
      })
    ).status,
    401,
  );
  await ok(webOrigin, "/api/v2/hub/local/notifications/enable", {
    method: "POST",
    cookie: webSession.cookie,
    body: {},
  });
  const lw = (
      await ok(webOrigin, "/api/v2/hub/local/notifications", {
        cookie: webSession.cookie,
      })
    ).data,
    ld = (
      await ok(desktopOrigin, "/api/v2/hub/local/notifications", {
        cookie: deskSession.cookie,
        headers: { "X-Desktop-Session": desktopToken },
      })
    ).data;
  assert.equal(lw.mode, "local");
  assert.equal(lw.authority, ld.authority);
  assert.notEqual(lw.authority, authority);
  const sw = await openSSE(
      webOrigin,
      "/api/v2/hub/local/events/stream?cursor=" + encodeURIComponent(lw.cursor),
      { Cookie: webSession.cookie },
    ),
    sd = await openSSE(
      desktopOrigin,
      "/api/v2/hub/local/events/stream?cursor=" + encodeURIComponent(ld.cursor),
      { Cookie: deskSession.cookie, "X-Desktop-Session": desktopToken },
    );
  coord = new LocalCoordinator(join(dataDir, "hub"), master);
  const localIdentity = (
    await coord.call({
      trustedScheduler: true,
      method: "GET",
      url: "/internal-scheduler-identity",
    })
  ).json;
  const invoke = async (op, ...args) =>
    (
      await coord.call({
        trustedScheduler: true,
        generation: localIdentity.generation,
        method: "POST",
        url: "/internal-scheduler",
        json: { op, args },
      })
    ).json;
  const localTask = randomUUID();
  await invoke(
    "enqueue",
    localIdentity.authority,
    localTask,
    "verify",
    "synthetic local input",
  );
  const localWorker = await worker(
    "local",
    localIdentity.authority,
    dataDir,
    master,
  );
  const [we, de] = await Promise.all([
    sw.expect(
      (x) =>
        x.type === "update" &&
        x.payload.kind === "NOTIFICATIONS_CHANGED",
    ),
    sd.expect(
      (x) =>
        x.type === "update" &&
        x.payload.kind === "NOTIFICATIONS_CHANGED",
    ),
  ]);
  assert.deepEqual(we.payload,{kind:"NOTIFICATIONS_CHANGED"});
  assert.deepEqual(de.payload,{kind:"NOTIFICATIONS_CHANGED"});
  const localWebEvents = await until(async () => {
    const r = (await ok(webOrigin,"/api/v2/hub/local/events/replay?cursor="+encodeURIComponent(lw.cursor),{cookie:webSession.cookie})).data;
    return r.items.some(x=>x.taskId===localTask&&x.kind==="TASK_SUCCEEDED") ? r : null;
  });
  const localDesktopEvents = (await ok(desktopOrigin,"/api/v2/hub/local/events/replay?cursor="+encodeURIComponent(ld.cursor),{cookie:deskSession.cookie,headers:{"X-Desktop-Session":desktopToken}})).data;
  assert.equal(localWebEvents.items.find(x=>x.taskId===localTask&&x.kind==="TASK_SUCCEEDED").eventId,localDesktopEvents.items.find(x=>x.taskId===localTask&&x.kind==="TASK_SUCCEEDED").eventId);
  assert.equal(
    (
      await call(
        origin,
        "/api/v2/hub/events/replay?cursor=" + encodeURIComponent(lw.cursor),
        auth(a2),
      )
    ).status >= 400,
    true,
  );
  assert.equal(
    (
      await call(
        webOrigin,
        "/api/v2/hub/local/events/replay?cursor=" +
          encodeURIComponent((await list(a2)).cursor),
        { cookie: webSession.cookie },
      )
    ).status >= 400,
    true,
  );
  // The reset reason must survive the local coordinator's real IPC boundary.
  for (const [cursor, code] of [
    ["invalid-cursor", "CURSOR_INVALID"],
    [(await list(a2)).cursor, "CURSOR_SCOPE_CHANGED"],
    [Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(lw.cursor, "base64url").toString()), seq: Number.MAX_SAFE_INTEGER })).toString("base64url"), "CURSOR_EXPIRED"],
  ]) {
    const resetStream = await openSSE(webOrigin, "/api/v2/hub/local/events/stream?cursor=" + encodeURIComponent(cursor), { Cookie: webSession.cookie });
    const reset = await resetStream.expect(x => x.type === "reset");
    assert.equal(reset.payload.code, code);
    await resetStream.expectClosed();
  }
  mark("local-ipc-sse-cursor-reset-preserves-exact-error-code");
  mark("real-local-web-and-desktop-token-streams-share-local-authority", {
    supervisorPid: localWorker.supervisorPid,
  });
  // The leader runs in another real process. Pause the actual SSE send callback after
  // the authenticated IPC frame arrives, then race an independent authorized revoker.
  const marker = join(dir, "revoke-race.marker"),
    revocationResult = join(dir, "revoke-race.json");
  const revokeEnv = {
    ...host.env,
    P1310_MARKER: marker,
    P1310_RESULT: revocationResult,
    P1310_TASK: localTask,
    P1310_GENERATION: localIdentity.generation,
    P1310_OWNER: localIdentity.authority,
  };
  revoker = fork(resolve("tests/p1310-coordinator-host.mjs"), ["revoke"], {
    env: revokeEnv,
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });
  let revokeError = "";
  revoker.stderr.on("data", (b) => {
    revokeError += b;
  });
  const revokeExit = new Promise((done) =>
    revoker.once("exit", (code, signal) => done({ code, signal })),
  );
  const revokeReady = await Promise.race([
    new Promise((done) => revoker.once("message", done)),
    revokeExit.then((x) => {
      throw Error("REVOKER_EXIT_" + x.code + " " + revokeError);
    }),
    wait(10000).then(() => {
      throw Error("REVOKER_READY_TIMEOUT");
    }),
  ]);
  assert.equal(revokeReady.ready, true);
  const raceRequest = randomUUID(),
    raceEvent = "domain:" + raceRequest;
  const originalDeliver = LocalCoordinator.prototype.deliverEvents;
  let arrive, release, deliveredAt, interceptedCursor, heldAt;
  const arrived = new Promise((done) => {
    arrive = done;
  });
  const barrier = new Promise((done) => {
    release = done;
  });
  let intercepted = false;
  LocalCoordinator.prototype.deliverEvents = function (
    generation,
    cursor,
    sink,
  ) {
    return originalDeliver.call(this, generation, cursor, async (frame) => {
      if (!intercepted && frame?.payload?.eventId === raceEvent) {
        intercepted = true;
        heldAt = Date.now();
        interceptedCursor = frame.cursor;
        writeFileSync(marker, "start", "utf8");
        arrive();
        await barrier;
        const action = sink(frame);
        deliveredAt = Date.now();
        return action;
      }
      return sink(frame);
    });
  };
  try {
    await invoke("events:publish", localIdentity.authority, {
      aggregateType: "task",
      aggregateId: localTask,
      kind: "TASK_PROGRESS",
      requestId: raceRequest,
    });
    await Promise.race([
      arrived,
      wait(15000).then(() => {
        throw Error("LOCAL_RACE_FRAME_TIMEOUT");
      }),
    ]);
    await until(async () => {
      try {
        await access(revocationResult + ".started");
        return true;
      } catch {
        return false;
      }
    }, 1500);
    // Hold the actual IPC-to-HTTP callback beyond the leader's two second
    // acknowledgement timeout. Revocation must complete before the old frame
    // is allowed through; only a non-sensitive invalidation may be delivered.
    await until(async () => {
      try { await access(revocationResult); return true; } catch { return false; }
    }, 12000);
    assert.ok(Date.now() - heldAt >= 1900, "the IPC deadline must actually elapse");
    const proof = JSON.parse(await readFile(revocationResult, "utf8"));
    assert.ok(proof.finished > proof.started);
    release();
    const ended = await revokeExit;
    assert.equal(ended.code, 0, revokeError);
    await until(() => deliveredAt);
    assert.ok(proof.finished <= deliveredAt);
    const late = await until(() => [...sw.frames, ...sd.frames].find(x => x.id === interceptedCursor));
    assert.deepEqual(late.payload, { kind: "NOTIFICATIONS_CHANGED" });
    const lateText = JSON.stringify(late);
    assert.ok(!lateText.includes(localTask));
    assert.ok(!lateText.includes(raceEvent));
    assert.ok(!lateText.includes("TASK_PROGRESS"));
    const authorizedReplay = (await ok(webOrigin, "/api/v2/hub/local/events/replay?cursor=" + encodeURIComponent(lw.cursor), { cookie: webSession.cookie })).data;
    assert.ok(!authorizedReplay.items.some(x => x.taskId === localTask || x.eventId === raceEvent));
    await until(
      async () =>
        !(
          await ok(webOrigin, "/api/v2/hub/local/notifications", {
            cookie: webSession.cookie,
          })
        ).data.items.some((x) => x.event.taskId === localTask),
    );
    mark(
      "local-delayed-invalidation-after-revoke-leaks-no-protected-data",
      {
        coordinatorPid: host.child.pid,
        revokerPid: revoker.pid,
        writeAt: deliveredAt,
        revokeStartedAt: proof.started,
        revokeFinishedAt: proof.finished,
        heldMs: deliveredAt - heldAt,
      },
    );
  } finally {
    release();
    LocalCoordinator.prototype.deliverEvents = originalDeliver;
    if (revoker?.connected) revoker.disconnect();
    await revokeExit;
  }
  const proxyLogin = await ok(webOrigin, "/api/account/login", {
    method: "POST",
    body: { email: emailA, password },
  });
  const proxyCookie = proxyLogin.cookie,
    proxyUser = proxyLogin.data.user.id;
  assert.equal(proxyUser, a.id);
  const proxyStream = await openSSE(
    webOrigin,
    "/api/v2/hub/events/stream?account=" + encodeURIComponent(proxyUser),
    { Cookie: proxyCookie, "Last-Event-ID": cursorBeforeBreak },
  );
  await proxyStream.expect(
    (x) =>
      x.type === "update" &&
      x.payload.taskId === task2 &&
      x.payload.kind === "TASK_SUCCEEDED",
  );
  const oldSeq = JSON.parse(
    Buffer.from(cursorBeforeBreak, "base64url").toString(),
  ).seq;
  assert.ok(
    proxyStream.frames
      .filter((x) => x.type === "update")
      .every((x) => x.payload.feedSequence > oldSeq),
  );
  // Pause real bytes from the cloud stream at the proxy boundary. Suppress only
  // this test stream's idle session timer so the per-chunk authorization check,
  // rather than the timer, must reject a chunk arriving after account switch.
  const proxyHead = (await ok(webOrigin, "/api/v2/hub/notifications?account=" + encodeURIComponent(proxyUser), { cookie: proxyCookie })).data.cursor;
  const raceTask = randomUUID();
  const realFetch = globalThis.fetch, realSetInterval = globalThis.setInterval;
  let releaseChunk, chunkArrived;
  const delayedChunk = new Promise(resolve => { releaseChunk = resolve; });
  const seenChunk = new Promise(resolve => { chunkArrived = resolve; });
  let probeStream, switched;
  try {
    globalThis.fetch = async (url, init) => {
      const response = await realFetch(url, init);
      if (!String(url).startsWith(origin + "/api/v2/hub/events/stream")) return response;
      return new Response(response.body.pipeThrough(new TransformStream({
        async transform(chunk, controller) {
          if (Buffer.from(chunk).includes(Buffer.from(raceTask))) {
            chunkArrived();
            await delayedChunk;
          }
          controller.enqueue(chunk);
        },
      })), { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    globalThis.setInterval = (fn, ms, ...args) => realSetInterval(ms === 300 ? () => {} : fn, ms, ...args);
    try {
      probeStream = await openSSE(webOrigin, "/api/v2/hub/events/stream?account=" + encodeURIComponent(proxyUser) + "&cursor=" + encodeURIComponent(proxyHead), { Cookie: proxyCookie });
    } finally {
      globalThis.setInterval = realSetInterval;
    }
    await ok(origin, "/api/v2/hub/scheduling/jobs", {
      method: "POST", ...auth(a2),
      body: { taskId: raceTask, capability: "verify", input: "synthetic account switch", idempotencyKey: randomUUID() },
    });
    await Promise.race([seenChunk, wait(18000).then(() => { throw Error("PROXY_RACE_CHUNK_TIMEOUT"); })]);
    switched = await ok(webOrigin, "/api/account/login", {
      method: "POST", body: { email: emailB, password },
    });
    releaseChunk();
    await probeStream.expectClosed(9000);
    assert.ok(!probeStream.frames.some(x => x.payload.taskId === raceTask), "a delayed protected frame must not cross account switch");
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setInterval = realSetInterval;
    releaseChunk();
  }
  assert.equal(switched.data.user.id, b.id);
  await proxyStream.expectClosed(9000);
  const stoppedCounts = [proxyStream.frames.length, probeStream.frames.length];
  await worker("cloud", a.id);
  await until(() => resumed.frames.some(x => x.payload.taskId === raceTask && x.payload.kind === "TASK_SUCCEEDED"));
  await wait(600);
  assert.deepEqual([proxyStream.frames.length, probeStream.frames.length], stoppedCounts);
  assert.equal(
    (
      await call(webOrigin, "/api/v2/hub/session-info", {
        cookie: switched.cookie,
      })
    ).data.accountId,
    b.id,
  );
  mark("account-proxy-preserves-last-event-id-and-closes-on-account-switch");
  mark("account-proxy-revalidates-every-chunk-after-switch-even-with-idle-timer-delayed");
  const oldLocalCursor = (
    await ok(webOrigin, "/api/v2/hub/local/notifications", {
      cookie: webSession.cookie,
    })
  ).data.cursor;
  const localPoint = (
    await coord.call({
      trustedScheduler: true,
      method: "GET",
      url: "/internal-scheduler-identity",
    })
  ).json;
  const liveDb = new DatabaseSync(join(dataDir, "hub", "hub.db"));
  liveDb
    .prepare("UPDATE meta SET v=? WHERE k='recoveryGeneration'")
    .run(randomUUID());
  liveDb.close();
  assert.equal(
    (
      await call(webOrigin, "/api/v2/hub/local/notifications", {
        cookie: webSession.cookie,
      })
    ).status >= 400,
    true,
  );
  assert.equal(
    (
      await call(
        webOrigin,
        "/api/v2/hub/local/events/replay?cursor=" +
          encodeURIComponent(oldLocalCursor),
        { cookie: webSession.cookie },
      )
    ).status >= 400,
    true,
  );
  await Promise.all([sw.expectClosed(9000), sd.expectClosed(9000)]);
  mark("local-restored-generation-invalidates-old-cookie-and-stream");
} catch (error) {
  cases.push({ name: "suite", status: "failed", error: safeError(error) });
  console.error("FAIL", safeError(error));
} finally {
  for (const s of streams) await s.close().catch(() => {});
  await coord?.close().catch(() => {});
  await desktop?.close().catch(() => {});
  await web?.close().catch(() => {});
  if (revoker?.connected) revoker.disconnect();
  await host?.close().catch(() => {});
  await pool?.end().catch(() => {});
  await cloud?.close().catch(() => {});
  await runtime?.stop().catch(() => {});
}
const failed = cases.filter((x) => x.status === "failed"),
  report = {
    suite: "P1.3.10 production HTTP and SSE",
    generatedAt: new Date().toISOString(),
    status: failed.length ? "failed" : "passed",
    cases,
  };
await writeFile(
  join(evidence, "realtime.json"),
  JSON.stringify(report, null, 2) + "\n",
);
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
