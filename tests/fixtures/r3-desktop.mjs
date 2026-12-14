import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { _electron } from "playwright";
import { LocalCoordinator } from "../../apps/zhiheng/server/modules/assets/coordinator.ts";

// All identities, transport and local profiles belong to the synthetic R2 fixture.
export async function desktopProtectedFlow({
  root,
  master,
  apiPort,
  container,
  file,
  trust,
  owner,
  email,
  password,
  enroll,
  launchView,
  waitLog,
  stopView,
  evidence,
}) {
  const profile = join(root, "electron"),
    data = join(profile, "data");
  await mkdir(data, { recursive: true });
  const store = new LocalCoordinator(join(data, "hub"), master);
  const receipt = (
    await store.call({
      trustedProtected: true,
      method: "POST",
      url: "/internal-protected",
      json: { operation: "install-bundle", path: file, trustKey: trust },
    })
  ).json;
  await store.close();
  let cookie, csrf, app;
  const proxy = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const target = "http://127.0.0.1:" + apiPort;
      const upstream = await fetch(target + req.url, {
        method: req.method,
        headers: {
          ...req.headers,
          host: "127.0.0.1:" + apiPort,
          origin: target,
        },
        body: ["GET", "HEAD"].includes(req.method)
          ? undefined
          : Buffer.concat(chunks),
      });
      const body = Buffer.from(await upstream.arrayBuffer());
      if (req.url === "/api/v1/auth/login" && upstream.ok) {
        cookie = upstream.headers.get("set-cookie").split(";")[0];
        csrf = JSON.parse(body).csrfToken;
      }
      const headers = Object.fromEntries(upstream.headers);
      delete headers["content-encoding"];
      delete headers["content-length"];
      res.writeHead(upstream.status, headers).end(body);
    } catch {
      res.writeHead(503).end("{}");
    }
  });
  await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
  try {
    const env = {
      ...process.env,
      CPA_VAULT_KEY: master.toString("base64"),
      CPA_ACCOUNT_PORT: String(proxy.address().port),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)("electron"),
      args: [
        resolve("apps/zhiheng/.desktop/main.cjs"),
        "--data-dir=" + profile,
        "--allow-protected-test",
        "--protected-runtime=" +
          resolve(
            "work/tasks/duli-p1311-r3/cache/native-reviewed/Duli.ProtectedRuntime.dll",
          ),
      ],
      env,
    });
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "账号与设备", exact: true }).click();
    await page.locator("input[name=email]").fill(email);
    await page.locator("input[name=password]").fill(password);
    await page
      .locator("form")
      .getByRole("button", { name: "登录", exact: true })
      .click();
    await page.getByRole("button", { name: "退出登录", exact: true }).waitFor();
    assert.ok(cookie && csrf);
    const deviceProfile = join(
      data,
      "protected-runtime",
      "devices",
      createHash("sha256").update(cookie).digest("hex"),
    );
    await mkdir(deviceProfile, { recursive: true });
    // Establish a real CNG device grant before testing the product's normal open action.
    const enrolled = await launchView(file, {
      Profile: deviceProfile,
      Cookie: cookie,
      Csrf: csrf,
      EnrollmentCode: await enroll(cookie, csrf),
    });
    await waitLog(enrolled.log, "ASSET_VISIBLE");
    await stopView(enrolled);
    await page
      .getByRole("button", { name: "资产中心", exact: true })
      .first()
      .click();
    await page.locator(".ac-open").filter({ hasText: "受保护 TXT" }).click();
    const detail = page.getByRole("complementary", { name: "资产详情" });
    await detail
      .getByText("受保护资料 · 需联网核权", { exact: true })
      .waitFor();
    assert.equal(
      await detail.getByRole("link", { name: "下载这一版" }).count(),
      0,
    );
    await detail
      .getByRole("button", { name: "在受信查看器中打开", exact: true })
      .click();
    const deadline = Date.now() + 15000;
    let log;
    while (Date.now() < deadline) {
      for (const name of await readdir(join(data, "protected-runtime"))) {
        if (name === "devices") continue;
        const path = join(data, "protected-runtime", name, "runtime.jsonl");
        try {
          if ((await readFile(path, "utf8")).includes("ASSET_VISIBLE"))
            log = path;
        } catch {}
      }
      if (log) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.ok(log, "PRODUCT_NATIVE_VIEWER_NOT_VISIBLE");
    await page.screenshot({
      path: join(evidence, "desktop-protected-asset.png"),
    });
    await app.evaluate(({ dialog }) => {
      const show = dialog.showMessageBox;
      globalThis.r2CapacityMessage = "";
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1);
        if (String(options.message).includes("受保护查看器最多同时打开四个")) {
          globalThis.r2CapacityMessage = options.message;
          return { response: 0, checkboxChecked: false };
        }
        return show.apply(dialog, args);
      };
    });
    for (let count = 0; count < 3; count++) {
      await detail
        .getByRole("button", { name: "在受信查看器中打开", exact: true })
        .click();
      await new Promise((done) => setTimeout(done, 1500));
    }
    await detail
      .getByRole("button", { name: "在受信查看器中打开", exact: true })
      .click();
    let capacityMessage = "";
    for (let n = 0; n < 40; n++) {
      capacityMessage = await app.evaluate(() => globalThis.r2CapacityMessage);
      if (capacityMessage) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.ok(capacityMessage.includes("受保护查看器最多同时打开四个"));
    const response = await page.evaluate(async () => {
      const r = await fetch("/api/v2/hub/protected/internal/material", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "[]",
      });
      return { status: r.status, body: await r.json() };
    });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, "NATIVE_PROTECTED_RUNTIME_REQUIRED");
    return {
      status: "passed",
      version: receipt.versionId,
      checks: [
        "real-electron-login",
        "asset-center-protected-detail",
        "normal-download-hidden",
        "native-CNG-prior-enrollment",
        "product-native-viewer-open",
        "fifth-native-viewer-denied",
        "renderer-key-endpoint-denied",
      ],
    };
  } finally {
    await app?.close();
    proxy.closeAllConnections();
    await new Promise((done) => proxy.close(done));
  }
}
