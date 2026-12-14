import assert from "node:assert/strict";
import { chromium, _electron } from "playwright";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve, join } from "node:path";
import { createApp } from "../apps/zhiheng/server/app.ts";
const root = resolve("work/tasks/duli-p1310/tmp/ui-" + randomUUID()),
  evidence = resolve("work/tasks/duli-p1310/evidence");
await mkdir(root, { recursive: true });
await mkdir(evidence, { recursive: true });
const facts = [];
async function cli(data, master, ...args) {
  const p = spawn(
    process.execPath,
    ["--import", "tsx", "scripts/duli-scheduler.mjs", "local", ...args],
    {
      env: {
        ...process.env,
        DULI_SCHED_DATA: data,
        CPA_VAULT_KEY: master.toString("base64"),
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  p.stdout.on("data", (b) => (log += b));
  p.stderr.on("data", (b) => (log += b));
  const [code] = await once(p, "exit");
  assert.equal(code, 0, log);
}
async function exercise(page, mode, data, master) {
  await page.getByRole("button", { name: "通知中心", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "通知中心" });
  await panel.waitFor({ state: "visible" });
  await panel
    .getByRole("button", { name: "启用本机通知并保存升级备份", exact: true })
    .click();
  await page.waitForFunction(
    () =>
      document
        .querySelector(".notice-spaces")
        ?.textContent?.includes("实时已连接"),
    {},
    { timeout: 20000 },
  );
  const id = randomUUID();
  await cli(
    data,
    master,
    "enqueue",
    id,
    "verify",
    "synthetic private text must never appear in notification",
  );
  await cli(data, master, "run", "verify", "--once");
  await page.waitForFunction(
    () =>
      Number(document.querySelector(".notice-badge")?.textContent ?? 0) >= 2,
    {},
    { timeout: 20000 },
  );
  assert.equal(
    await panel.getByText("任务执行完成", { exact: true }).count(),
    1,
  );
  await panel.getByRole("button", { name: /任务执行完成/ }).click();
  await panel.locator(".notice-detail").waitFor();
  await panel
    .getByText(
      "任务执行已完成。生成的候选产物仍需确认，才会正式归入资产中心。",
      { exact: true },
    )
    .waitFor();
  assert.equal(await panel.locator(".notice-detail code").isVisible(), false);
  await panel.getByText("查看事件记录", { exact: true }).click();
  assert.equal(await panel.locator(".notice-detail code").isVisible(), true);
  await panel.getByText("查看事件记录", { exact: true }).click();
  assert.ok(
    (await panel.locator(".notice-detail").textContent()).includes(
      "TASK_SUCCEEDED",
    ),
  );
  assert.ok(!(await panel.textContent()).includes("synthetic private text"));
  await panel.getByRole("button", { name: "全部已读", exact: true }).click();
  await page.waitForFunction(
    () => !document.querySelector(".notice-badge"),
    {},
    { timeout: 10000 },
  );
  await page.context().setOffline(true);
  await page.waitForTimeout(3500);
  const disconnectedTask = randomUUID();
  await cli(
    data,
    master,
    "enqueue",
    disconnectedTask,
    "verify",
    "synthetic offline-delivery",
  );
  await cli(data, master, "run", "verify", "--once");
  await page.context().setOffline(false);
  await page.waitForFunction(
    () =>
      Number(document.querySelector(".notice-badge")?.textContent ?? 0) >= 2,
    {},
    { timeout: 20000 },
  );
  await panel.getByRole("button", { name: "全部已读", exact: true }).click();
  await page.waitForFunction(
    () => !document.querySelector(".notice-badge"),
    {},
    { timeout: 10000 },
  );
  const systemRequest = randomUUID();
  await cli(data, master, "system-notice", "SERVICE_RESTORED", systemRequest);
  await cli(data, master, "system-notice", "SERVICE_RESTORED", systemRequest);
  await page.waitForFunction(
    () =>
      Number(document.querySelector(".notice-badge")?.textContent ?? 0) === 1,
    {},
    { timeout: 10000 },
  );
  await panel.getByRole("button", { name: "系统", exact: true }).click();
  await panel.getByText("系统状态已更新", { exact: true }).waitFor();
  assert.equal(
    await panel.getByText("系统状态已更新", { exact: true }).count(),
    1,
  );
  await panel.getByRole("button", { name: "全部已读", exact: true }).click();
  await page.waitForFunction(
    () => !document.querySelector(".notice-badge"),
    {},
    { timeout: 10000 },
  );
  await panel.getByRole("button", { name: "资产", exact: true }).click();
  await page.waitForTimeout(300);
  await panel.getByRole("button", { name: "全部", exact: true }).click();
  await page.waitForTimeout(300);
  await page.screenshot({
    path: join(evidence, mode + "-notifications.png"),
    fullPage: true,
  });
  await panel.getByRole("button", { name: "账号空间", exact: true }).click();
  await panel.getByText("请先在账号与设备中登录。", { exact: true }).waitFor();
  await panel.getByRole("button", { name: "本机空间", exact: true }).click();
  await panel
    .getByRole("button", { name: "关闭通知中心", exact: true })
    .click();
  facts.push({
    platform: mode,
    status: "passed",
    realWorkerTask: id,
    checks: [
      "explicit-enable",
      "automatic-delivery",
      "system-notice-idempotence-and-category",
      "network-offline-auto-reconnect",
      "SSE-badge",
      "detail-and-read",
      "plain-language-detail-and-collapsed-event-record",
      "read-all",
      "classification",
      "account-auth-state",
      "scope-switch",
      "no-private-input",
    ],
  });
}
let app, browser, electronApp;
try {
  const webData = join(root, "web"),
    key = randomBytes(32);
  await mkdir(webData);
  app = await createApp({
    dataPath: join(webData, "study.db"),
    vaultKey: key,
    port: 0,
    staticDir: resolve("apps/zhiheng/dist"),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = app.server.address().port;
  browser = await chromium.launch({ channel: "chrome", headless: true });
  let page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto("http://127.0.0.1:" + port);
  await exercise(page, "web", webData, key);
  await browser.close();
  browser = undefined;
  await app.close();
  app = undefined;
  const desktopRoot = join(root, "desktop"),
    desktopKey = randomBytes(32);
  await mkdir(desktopRoot);
  const env = { ...process.env, CPA_VAULT_KEY: desktopKey.toString("base64") };
  delete env.ELECTRON_RUN_AS_NODE;
  electronApp = await _electron.launch({
    executablePath: createRequire(import.meta.url)("electron"),
    args: [
      resolve("apps/zhiheng/.desktop/main.cjs"),
      "--data-dir=" + desktopRoot,
    ],
    env,
    timeout: 30000,
  });
  page = await electronApp.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await exercise(page, "windows", join(desktopRoot, "data"), desktopKey);
  await electronApp.close();
  electronApp = undefined;
} catch (e) {
  facts.push({ status: "failed", error: String(e.stack || e) });
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await electronApp?.close();
  await app?.close();
  await writeFile(
    join(evidence, "ui.json"),
    JSON.stringify(
      {
        status: facts.every((r) => r.status === "passed") ? "passed" : "failed",
        generatedAt: new Date().toISOString(),
        facts,
      },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify(facts, null, 2));
