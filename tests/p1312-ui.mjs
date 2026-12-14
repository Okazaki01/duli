import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { chromium, _electron } from "playwright";
import { startTaskEnvironment } from "./fixtures/p1312-environment.mjs";

const fixture = await startTaskEnvironment();
await mkdir("work/tasks/duli-p1312/evidence", { recursive: true });
let desktop, browser;
const facts = [];
async function login(page) {
  await page.getByRole("button", { name: "账号与设备", exact: true }).click();
  await page.locator("input[name=email]").fill(fixture.email);
  await page.locator("input[name=password]").fill(fixture.password);
  await page
    .locator("form button[type=submit]")
    .filter({ hasText: "登录" })
    .click();
  await page
    .getByText(fixture.email, { exact: true })
    .first()
    .waitFor({ timeout: 10000 });
}
try {
  const env = {
    ...process.env,
    CPA_VAULT_KEY: fixture.master.toString("base64"),
    CPA_ACCOUNT_PORT: String(fixture.port),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)("electron"),
    args: [
      resolve("apps/zhiheng/.desktop/main.cjs"),
      "--data-dir=" + join(fixture.root, "desktop"),
    ],
    env,
  });
  const win = await desktop.firstWindow();
  await win.getByRole("button", { name: "任务中心", exact: true }).click();
  await win
    .getByRole("button", { name: "启用本机任务中心", exact: true })
    .click();
  await win
    .getByRole("button", { name: "创建任务", exact: true })
    .first()
    .click();
  await win
    .getByLabel("待校验文本", { exact: false })
    .fill("本机 UI 校验任务\n普通学习资料");
  await win
    .getByRole("button", { name: "创建任务", exact: true })
    .last()
    .click();
  await win.getByRole("button", { name: /本机 UI 校验任务/ }).click();
  await win.locator(".tc-detail .tc-succeeded").waitFor({ timeout: 20000 });
  await win.screenshot({
    path: "work/tasks/duli-p1312/evidence/windows-task-center.png",
  });
  facts.push({ windowsCreateAndRun: true });
  const file = join(fixture.root, "ordinary-ui.txt");
  await writeFile(file, "Windows 文件入口\n真实普通文本");
  await win
    .getByRole("button", { name: "创建任务", exact: true })
    .first()
    .click();
  await win.getByLabel("输入来源", { exact: false }).selectOption("file");
  await win.locator(".task-center input[type=file]").setInputFiles(file);
  await win
    .getByRole("button", { name: "创建任务", exact: true })
    .last()
    .click();
  await win.getByRole("button", { name: /Windows 文件入口/ }).click();
  await win.locator(".tc-detail .tc-succeeded").waitFor({ timeout: 20000 });
  facts.push({ windowsActualFileImportAndTask: true });
  await login(win);
  await win.getByRole("button", { name: "任务中心", exact: true }).click();
  await win.getByRole("button", { name: "账号任务", exact: true }).click();
  await win
    .getByRole("button", { name: "创建任务", exact: true })
    .first()
    .click();
  await win.getByLabel("校验方式", { exact: false }).selectOption("summarize");
  await win
    .getByLabel("待校验文本", { exact: false })
    .fill("双端实时任务\n云端普通文本统计");
  await win
    .getByRole("button", { name: "创建任务", exact: true })
    .last()
    .click();
  await win.getByRole("button", { name: /双端实时任务/ }).click();
  await win.locator(".tc-detail .tc-succeeded").waitFor({ timeout: 20000 });
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  await page.addInitScript(()=>{
    const Native=window.EventSource;
    window.__taskFeedEvents=0;
    window.EventSource=class extends Native{
      constructor(...args){
        super(...args);
        this.addEventListener("update",()=>window.__taskFeedEvents++);
      }
    };
  });
  await page.goto(fixture.webOrigin);
  await login(page);
  await page.getByRole("button", { name: "任务中心", exact: true }).click();
  await page.getByRole("button", { name: /双端实时任务/ }).click();
  await page.locator(".tc-detail .tc-succeeded").waitFor({ timeout: 15000 });
  assert.equal(
    await page.getByRole("button", { name: "本机任务", exact: true }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("button", { name: "创建任务", exact: true }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("button", { name: "取消", exact: true }).count(),
    0,
  );
  await page
    .locator(".tc-live")
    .filter({ hasText: "实时更新" })
    .waitFor({ timeout: 10000 });
  const feedBefore=await page.evaluate(()=>window.__taskFeedEvents);
  await win
    .getByRole("button", { name: "创建任务", exact: true })
    .first()
    .click();
  await win
    .getByLabel("待校验文本", { exact: false })
    .fill("双端新任务推送\n这是页面已打开后的新任务");
  await win
    .getByRole("button", { name: "创建任务", exact: true })
    .last()
    .click();
  await page
    .getByRole("button", { name: /双端新任务推送/ })
    .click({ timeout: 15000 });
  await page.locator(".tc-detail .tc-succeeded").waitFor({ timeout: 20000 });
  await page.getByRole("button", { name: "任务交付记录", exact: true }).click();
  await page.waitForFunction(before=>window.__taskFeedEvents>before,feedBefore,{timeout:5000});
  await page
    .getByRole("button", { name: /任务校验报告/ })
    .first()
    .click();
  await page.getByRole("button", { name: "确认并归档", exact: true }).click();
  await page.getByText(/已归档，收据/).waitFor({ timeout: 20000 });
  await page.screenshot({
    path: "work/tasks/duli-p1312/evidence/web-archive.png",
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: "work/tasks/duli-p1312/evidence/web-task-companion.png",
  });
  await page.getByRole("button",{name:"通知中心",exact:true}).click();
  const notices=page.locator(".notice-popover");
  await notices.getByText("任务执行完成",{exact:true}).first().waitFor({timeout:10000});
  assert.equal(await notices.getByRole("button",{name:"本机空间",exact:true}).count(),0);
  const [readResponse]=await Promise.all([
    page.waitForResponse(r=>r.url().includes("/notifications/read-all")&&r.request().method()==="POST"),
    notices.getByRole("button",{name:"全部已读",exact:true}).click(),
  ]);
  assert.equal(readResponse.status(),200);
  facts.push({
    cloudTaskSharedAcrossClients: true,
    webCloudOnly: true,
    liveTaskAppearedAfterPageOpen: true,
    realSseChangeObserved:true,
    notificationDisplayAndRead:true,
    webRemoteArchive: true,
  });
  console.log(JSON.stringify(facts));
} finally {
  await desktop?.close();
  await browser?.close();
  await fixture.close();
  await writeFile(
    "work/tasks/duli-p1312/evidence/ui.json",
    JSON.stringify({ root: fixture.root, facts }, null, 2),
  );
}
