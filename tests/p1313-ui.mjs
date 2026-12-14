import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, _electron } from "playwright";
import { startTaskEnvironment } from "./fixtures/p1312-environment.mjs";

const env = await startTaskEnvironment("work/tasks/duli-p1313");
let desktop, browser;
const facts = [];
async function login(page) {
  await page.getByRole("button", { name: "账号与设备", exact: true }).click();
  await page.locator("input[name=email]").fill(env.email);
  await page.locator("input[name=password]").fill(env.password);
  await page
    .locator("form button[type=submit]")
    .filter({ hasText: "登录" })
    .click();
  await page
    .getByText(env.email, { exact: true })
    .first()
    .waitFor({ timeout: 10000 });
}
async function create(page, title) {
  await page
    .getByRole("button", { name: "创建任务", exact: true })
    .first()
    .click();
  await page
    .getByLabel("待校验文本", { exact: false })
    .fill(title + "\nP1313真实交互资料");
  await page
    .getByRole("button", { name: "创建任务", exact: true })
    .last()
    .click();
  await page.getByRole("button", { name: new RegExp(title) }).click();
  await page.locator(".tc-detail .tc-succeeded").waitFor({ timeout: 25000 });
}
async function review(page, action) {
  await page.getByRole("button", { name: "任务交付记录", exact: true }).click();
  await page.getByRole("button", { name: /任务校验报告/ }).click();
  await page.getByRole("button", { name: action, exact: true }).click();
}
try {
  const launchEnv = {
    ...process.env,
    CPA_VAULT_KEY: env.master.toString("base64"),
    CPA_ACCOUNT_PORT: String(env.port),
  };
  delete launchEnv.ELECTRON_RUN_AS_NODE;
  desktop = await _electron.launch({
    executablePath: resolve(
      "软件本体（成品）/独砺-0.5.3-任务管理/win-unpacked/独砺.exe",
    ),
    args: ["--data-dir=" + join(env.root, "desktop")],
    env: launchEnv,
  });
  assert.deepEqual(
    await desktop.evaluate(({ app }) => ({
      version: app.getVersion(),
      packaged: app.isPackaged,
    })),
    { version: "0.5.3", packaged: true },
  );
  const win = await desktop.firstWindow();
  win.on("dialog", (dialog) => dialog.accept());
  await win.getByRole("button", { name: "任务中心", exact: true }).click();
  await win
    .getByRole("button", { name: "启用本机任务中心", exact: true })
    .click();
  assert.equal(
    await win
      .getByRole("button", { name: "任务交付记录", exact: true })
      .count(),
    0,
  );
  await create(win, "P1313本机审批");
  await win.getByLabel("筛选任务状态").selectOption("WAITING_APPROVAL");
  await win
    .locator(".tc-rows button")
    .filter({ hasText: "P1313本机审批" })
    .waitFor();
  await win.getByText("最近一次实际开始", { exact: true }).waitFor();
  await win.locator(".tc-executions summary").click();
  assert.match(await win.locator(".tc-executions").innerText(), /耗时：/);
  await win.screenshot({
    path: "work/tasks/duli-p1313/evidence/windows-pending.png",
    fullPage: true,
  });
  await review(win, "确认并归档");
  await win
    .locator(".tc-detail")
    .getByText(/收据编号：/)
    .waitFor({ timeout: 20000 });
  assert.match(await win.locator(".tc-detail").innerText(), /正式版本：/);
  facts.push({
    packaged: true,
    version: "0.5.3",
    localPendingFilter: true,
    actualExecutionTimes: true,
    archiveReceiptVisible: true,
  });
  // Revocation clears previously displayed history, approvals and archive receipt.
  await win.getByRole("button", { name: "撤销执行授权", exact: true }).click();
  await win
    .getByText("权限失效，无法读取审批记录。", { exact: true })
    .waitFor({ timeout: 10000 });
  assert.equal(
    await win
      .locator(".tc-detail")
      .getByText(/收据编号：/)
      .count(),
    0,
  );
  assert.equal(await win.locator(".tc-detail .tc-timeline li").count(), 0);
  assert.equal(await win.getByRole('button',{name:'任务交付记录',exact:true}).count(),0);
  assert.equal(await win.locator('.tc-deliveries pre').count(),0);
  facts.push({ revokedCachedHistoryCleared: true, revokedPreviewUnmounted:true });
  await login(win);
  await win.getByRole("button", { name: "任务中心", exact: true }).click();
  await win.getByRole("button", { name: "账号任务", exact: true }).click();
  await create(win, "P1313云端审批");
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1450, height: 1000 },
  });
  await page.goto(env.webOrigin);
  await login(page);
  await page.getByRole("button", { name: "任务中心", exact: true }).click();
  await page.getByLabel("筛选任务状态").selectOption("WAITING_APPROVAL");
  await page.getByRole("button", { name: /P1313云端审批/ }).click();
  await page.getByText("最近一次执行耗时", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "创建任务", exact: true }).count(),
    0,
  );
  await review(page, "拒绝此候选");
  await page
    .locator(".tc-detail")
    .getByText("交付状态：交付已拒绝", { exact: true })
    .waitFor({ timeout: 15000 });
  await page.locator('.tc-detail-section')
    .filter({has:page.getByRole('heading',{name:'审批记录',exact:true})})
    .getByText('交付已拒绝',{exact:true}).waitFor();
  await page.screenshot({
    path: "work/tasks/duli-p1313/evidence/web-rejected.png",
    fullPage: true,
  });
  facts.push({
    webCloudOnly: true,
    remoteRejection: true,
    approvalHistoryVisible: true,
  });
  // Second launch keeps local records and redaction, using the same synthetic data directory.
  await desktop.close();
  desktop = undefined;
  desktop = await _electron.launch({
    executablePath: resolve(
      "软件本体（成品）/独砺-0.5.3-任务管理/win-unpacked/独砺.exe",
    ),
    args: ["--data-dir=" + join(env.root, "desktop")],
    env: launchEnv,
  });
  const again = await desktop.firstWindow();
  await again.getByRole("button", { name: "任务中心", exact: true }).click();
  await again.getByRole("button", { name: /访问权限已失效/ }).click();
  await again
    .getByText("权限失效，无法读取审批记录。", { exact: true })
    .waitFor();
  facts.push({ packagedRestartPreservesRecords: true });
  console.log(JSON.stringify(facts));
} finally {
  await desktop?.close();
  await browser?.close();
  await env.close();
  await writeFile(
    "work/tasks/duli-p1313/evidence/ui.json",
    JSON.stringify({ root: env.root, facts }, null, 2),
  );
}
