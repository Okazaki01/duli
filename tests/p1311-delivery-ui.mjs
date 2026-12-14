import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { chromium, _electron } from "playwright";
import { createApp } from "../apps/zhiheng/server/app.ts";
const run = promisify(execFile),
  root = resolve("work/tasks/duli-p1311/tmp", randomUUID()),
  evidence = resolve("work/tasks/duli-p1311/evidence");
await mkdir(root, { recursive: true });
await mkdir(evidence, { recursive: true });
const results = [];
for (const platform of ["web", "windows"]) {
  const profile = join(root, platform),
    data = platform === "web" ? profile : join(profile, "data");
  await mkdir(data, { recursive: true });
  const key = randomBytes(32),
    env = {
      ...process.env,
      CPA_VAULT_KEY: key.toString("base64"),
      DULI_SCHED_DATA: data,
    };
  delete env.ELECTRON_RUN_AS_NODE;
  const cli = (...args) =>
    run(
      process.execPath,
      ["--import", "tsx", "scripts/duli-scheduler.mjs", "local", ...args],
      { env, windowsHide: true, timeout: 45000 },
    );
  let app, browser, desktop, page;
  try {
    if (platform === "web") {
      app = await createApp({
        dataPath: join(data, "study.db"),
        vaultKey: key,
        port: 0,
        staticDir: resolve("apps/zhiheng/dist"),
      });
      await app.listen({ port: 0, host: "127.0.0.1" });
      browser = await chromium.launch({ channel: "chrome", headless: true });
      page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      await page.goto("http://127.0.0.1:" + app.server.address().port);
    } else {
      desktop = await _electron.launch({
        executablePath: createRequire(import.meta.url)("electron"),
        args: [
          resolve("apps/zhiheng/.desktop/main.cjs"),
          "--data-dir=" + profile,
        ],
        env,
      });
      page = await desktop.firstWindow();
    }
    await page
      .getByRole("button", { name: "资产中心", exact: true })
      .first()
      .click();
    await cli("enable-events");
    for (const reject of [true, false]) {
      const id = randomUUID();
      await cli("enqueue", id, "verify", "synthetic P1311 result");
      await cli("run", "verify", "--once");
      const panel = page.locator(".ac-deliveries");
      if (!(await panel.getByText("刷新交付记录", { exact: true }).count()))
        await panel.getByText("任务交付记录", { exact: true }).click();
      else await panel.getByText("刷新交付记录", { exact: true }).click();
      await panel.locator('button[data-task="' + id + '"]').click();
      await panel.getByText("任务结果预览", { exact: true }).waitFor();
      assert.match(
        await panel.locator("pre").innerText(),
        /^DULI task result\n[a-f0-9]{64}/,
      );
      assert.ok((await panel.locator("details").textContent()).includes(id));
      await panel
        .getByText(reject ? "拒绝此候选" : "确认并归档", { exact: true })
        .click();
      await panel
        .getByRole("status")
        .filter({ hasText: reject ? "已拒绝此候选" : "已归档，收据" })
        .waitFor();
    }
    await page.screenshot({ path: join(evidence, platform + "-delivery.png") });
    results.push({
      platform,
      status: "passed",
      checks: [
        "production-worker",
        "preview",
        "source-task",
        "reject",
        "confirmed-archive",
      ],
    });
  } catch (e) {
    results.push({ platform, status: "failed", error: String(e) });
    process.exitCode = 1;
  } finally {
    await browser?.close();
    await desktop?.close();
    await app?.close();
  }
}
console.log(JSON.stringify(results));
await writeFile(
  join(evidence, "delivery-ui.json"),
  JSON.stringify(results, null, 2),
);
