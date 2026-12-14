import { chromium } from "playwright";
import { createRequire } from "node:module";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import pg from "pg";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
import { createApp } from "../apps/zhiheng/server/app.ts";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { pgStore } from "../packages/scheduler/src/stores.ts";
const root = resolve("work/tasks/duli-p1310/tmp/account-ui-" + randomUUID()),
  evidence = resolve("work/tasks/duli-p1310/evidence");
await mkdir(root, { recursive: true });
await mkdir(evidence, { recursive: true });
let runtime, backend, app, browser, pool;
const results = [];
try {
  runtime = await startDatabase({ directory: join(root, "pg") });
  const port = await freePort(),
    origin = "http://127.0.0.1:" + port;
  Object.assign(process.env, runtime.env, {
    PUBLIC_ORIGIN: origin,
    DISABLE_WORKER: "1",
  });
  const { createApplication } = createRequire(import.meta.url)(
    resolve(
      "work/tasks/p1-implementation/cache/server/services/api/src/main.js",
    ),
  );
  backend = await createApplication();
  await backend.app.listen(port, "127.0.0.1");
  const master = randomBytes(32),
    data = join(root, "data");
  await mkdir(data);
  app = await createApp({
    dataPath: join(data, "study.db"),
    vaultKey: master,
    port: 0,
    staticDir: resolve("apps/zhiheng/dist"),
    accountBaseUrl: origin,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const web = "http://127.0.0.1:" + app.server.address().port;
  const password = "Synthetic-only-password-139-XYZ";
  async function register(email) {
    const r = await fetch(origin + "/api/v1/auth/register", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, displayName: "测试学习者" }),
    });
    assert.equal(r.status, 201);
    return (await r.json()).user;
  }
  const a = await register(randomUUID() + "@p1310.invalid"),
    b = await register(randomUUID() + "@p1310.invalid");
  pool = new pg.Pool({ connectionString: runtime.env.SCHEDULER_DATABASE_URL });
  const authority = (await runtime.admin.query("SELECT id FROM hub.instance"))
    .rows[0].id;
  const scheduler = new Scheduler(pgStore(pool), { authority, mode: "cloud" });
  const worker = randomUUID();
  const credential = await scheduler.authorize(worker, a.id, ["verify"]);
  const session = await scheduler.register(worker, credential);
  async function task(owner) {
    const id = randomUUID();
    await scheduler.enqueue(owner.id, id, "verify", "synthetic account-notice");
    const wid = randomUUID(),
      key = await scheduler.authorize(wid, owner.id, ["verify"]),
      s = await scheduler.register(wid, key),
      ticket = await scheduler.claim(s, randomUUID());
    assert.equal(ticket.taskId, id);
    await scheduler.complete(
      s,
      ticket,
      createHash("sha256").update("synthetic account-notice").digest("hex"),
    );
    await scheduler.unregister(s);
    return id;
  }
  const taskA = await task(a),
    taskB = await task(b);
  for (let i = 0; i < 50; i++) {
    if (
      (await scheduler.events.list(b.id)).unreadCount >= 2 &&
      (await scheduler.events.list(a.id)).unreadCount >= 2
    )
      break;
    await new Promise((r) => setTimeout(r, 200));
  }
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    }),
    page = await context.newPage();
  await page.goto(web);
  const login = async (p, user) =>
    p.evaluate(
      async ({ email, password }) => {
        const r = await fetch("/api/account/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        if (!r.ok) throw Error("LOGIN_FAILED");
        return r.status;
      },
      { email: user.email, password },
    );
  await login(page, a);
  await page.getByRole("button", { name: "通知中心", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "通知中心" });
  await panel.getByRole("button", { name: "账号空间", exact: true }).click();
  await page.waitForFunction(
    () =>
      Number(document.querySelector(".notice-badge")?.textContent ?? 0) >= 2,
    {},
    { timeout: 20000 },
  );
  const other = await context.newPage();
  await other.goto(web);
  const priorATaskNotices = (await scheduler.events.list(a.id)).items
    .filter((n) => n.event.taskId === taskA)
    .map((n) => [n.id, n.readAt]);
  assert.equal(priorATaskNotices.length, 2);
  let writes = 0;
  page.on("request", (req) => {
    if (
      req.method() === "POST" &&
      req.url().endsWith("/notifications/read-all")
    )
      writes++;
  });
  await login(other, b);
  await panel.getByRole("button", { name: "全部已读", exact: true }).click();
  await panel
    .getByText("账号已变化，请核对当前通知后再操作。", { exact: true })
    .waitFor();
  assert.equal(writes, 0);
  assert.equal((await scheduler.events.list(b.id)).unreadCount, 2);
  results.push("old-account-read-all-not-rebound-to-new-account");
  await page.waitForFunction(
    () => document.querySelectorAll(".notice-item").length === 2,
    {},
    { timeout: 10000 },
  );
  await panel.getByRole("button", { name: /任务执行完成/ }).click();
  await panel.locator(".notice-detail").waitFor();
  const detail = await panel.locator(".notice-detail").textContent();
  assert.ok(detail.includes(taskB));
  assert.ok(!detail.includes(taskA));
  results.push("new-account-detail-never-refills-old-account");
  await panel.getByRole("button", { name: "全部已读", exact: true }).click();
  await page.waitForFunction(
    () => !document.querySelector(".notice-badge"),
    {},
    { timeout: 10000 },
  );
  // Switching the proxy account revokes A's session and may add a security
  // notification asynchronously. Its arrival must not weaken the isolation
  // assertion: the exact original A records must stay unread and unchanged.
  const finalA = await scheduler.events.list(a.id);
  assert.deepEqual(
    finalA.items
      .filter((n) => n.event.taskId === taskA)
      .map((n) => [n.id, n.readAt]),
    priorATaskNotices,
  );
  assert.ok(finalA.items.every((n) => n.readAt === null));
  assert.equal((await scheduler.events.list(b.id)).unreadCount, 0);
  results.push("explicit-new-account-action-affects-only-new-account");
  await page.screenshot({
    path: join(evidence, "account-notifications.png"),
    fullPage: true,
  });
} catch (e) {
  results.push({ failed: String(e.stack || e) });
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await app?.close();
  await backend?.close();
  await pool?.end();
  await runtime?.stop();
  await writeFile(
    join(evidence, "account-ui.json"),
    JSON.stringify(
      {
        status: results.every((x) => typeof x === "string")
          ? "passed"
          : "failed",
        generatedAt: new Date().toISOString(),
        results,
      },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify(results, null, 2));
