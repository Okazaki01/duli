import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import pg from "pg";
import { bootIdentity } from "../../packages/scheduler/boot.mjs";
import { startDatabase, freePort } from "../../scripts/database-runtime.mjs";
import { ProtectedAuthority } from "../../services/api/src/protected/authority.ts";
import { WitnessClient } from "../../packages/revocable/witness.ts";

const task = resolve("work/tasks/duli-p1311-r3");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sha = (value) => createHash("sha256").update(value).digest("hex");
async function dpapi(text, decrypt = false) {
  const expression = decrypt
    ? "$v=[Console]::In.ReadToEnd();$s=ConvertTo-SecureString $v;[System.Net.NetworkCredential]::new('', $s).Password"
    : "$v=[Console]::In.ReadToEnd();ConvertTo-SecureString $v -AsPlainText -Force | ConvertFrom-SecureString";
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv))
    if (key.toLowerCase() === "psmodulepath") delete childEnv[key];
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", expression],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: childEnv },
  );
  let result = "";
  child.stdout.on("data", (b) => (result += b));
  child.stderr.on("data", () => {});
  const exited = once(child, "exit");
  child.stdin.end(text);
  assert.equal((await exited)[0], 0, "DPAPI_FAILED");
  return result.trim();
}
export async function testRebootDPAPI() {
  const input = "R3 synthetic DPAPI self-check";
  const sealed = await dpapi(input);
  assert.notEqual(sealed, input);
  assert.equal(await dpapi(sealed, true), input);
  return { passed: true, plaintextLogged: false };
}
export async function prepareRebootFixture(data) {
  const boot = await bootIdentity();
  await writeFile(
    join(task, "tmp", "reboot-credentials.dpapi"),
    await dpapi(JSON.stringify(data)),
    { flag: "wx" },
  );
  const { stdout } = await promisify(execFile)(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    { windowsHide: true, maxBuffer: 12 * 1024 * 1024 },
  );
  const files = stdout
    .split(/\r?\n/)
    .filter(
      (path) =>
        /^(packages\/(revocable|scheduler|hub-contracts)\/|services\/api\/(src|migrations)\/|services\/kms-test\/|apps\/zhiheng\/(desktop|native|server|client)\/|tests\/r3-|tests\/fixtures\/r3-|scripts\/preserve-live-scheduler)/.test(
          path,
        ) &&
        /\.(ts|tsx|mjs|cs|csproj|sql)$/.test(path) &&
        !/(?:^|\/)(?:obj|bin)\//.test(path),
    );
  files.push(
    "work/tasks/duli-p1311-r3/cache/kms/Duli.TestKms.dll",
    "work/tasks/duli-p1311-r3/cache/native-reviewed/Duli.ProtectedRuntime.dll",
    "apps/zhiheng/.desktop/main.cjs",
    "work/tasks/p1-implementation/cache/server/services/api/src/protected/authority.js",
  );
  const hashes = {};
  for (const path of files) hashes[path] = sha(await readFile(path));
  await writeFile(
    join(task, "evidence", "reboot-prepared.json"),
    JSON.stringify(
      {
        preparedAt: new Date().toISOString(),
        boot,
        root: data.root,
        hashes,
        mode: "TEST-CNG",
        credentials:
          "DPAPI current user; synthetic test identities only; no DEK",
      },
      null,
      2,
    ),
  );
  console.log("R3_REBOOT_READY");
}

export async function verifyRebootFixture() {
  const facts = [],
    children = [];
  let runtime, backend, pool;
  const resultPath = join(task, "evidence", "reboot-result.json");
  const record = (name, details = {}) =>
    facts.push({
      name,
      status: "passed",
      at: new Date().toISOString(),
      ...details,
    });
  const env = () =>
    Object.fromEntries(
      [
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "PATH",
        "DOTNET_ROOT",
      ]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    );
  const start = async (exe, args, config) => {
    const p = spawn(exe, args, {
      env: env(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(p);
    let output = "";
    p.stdout.on("data", (b) => (output += b));
    p.stderr.on("data", () => {});
    const raw = JSON.stringify(config);
    p.stdin.write(
      (exe === "dotnet" ? Buffer.from(raw).toString("base64") : raw) + "\n",
    );
    for (let n = 0; n < 200; n++) {
      if (output.includes('"ready":true')) return p;
      if (p.exitCode !== null) throw Error("REBOOT_SERVICE_START_FAILED");
      await sleep(50);
    }
    throw Error("REBOOT_SERVICE_TIMEOUT");
  };
  try {
    const before = JSON.parse(
        await readFile(join(task, "evidence", "reboot-prepared.json"), "utf8"),
      ),
      after = await bootIdentity();
    assert.equal(after.hostId, before.boot.hostId);
    assert.notEqual(
      after.bootId,
      before.boot.bootId,
      "ACTUAL_WINDOWS_REBOOT_REQUIRED",
    );
    assert.ok(Date.parse(after.bootTime) > Date.parse(before.boot.bootTime));
    record("actual-new-windows-boot", { before: before.boot, after });
    for (const [path, digest] of Object.entries(before.hashes))
      assert.equal(
        sha(await readFile(path)),
        digest,
        "SOURCE_CHANGED_SINCE_PREPARE " + path,
      );
    record("source-manifest-unchanged", {
      files: Object.keys(before.hashes).length,
    });
    const saved = JSON.parse(
      await dpapi(
        await readFile(join(task, "tmp", "reboot-credentials.dpapi"), "utf8"),
        true,
      ),
    );
    const kmsToken = randomBytes(32).toString("hex"),
      witnessToken = randomBytes(32).toString("hex"),
      serviceToken = randomBytes(32).toString("hex");
    const kmsPort = await freePort(),
      witnessPort = await freePort(),
      krsPort = await freePort(),
      apiPort = await freePort(),
      origin = "http://127.0.0.1:" + apiPort,
      pdp = origin + "/api/v2/hub/protected";
    await start(
      "dotnet",
      [resolve("work/tasks/duli-p1311-r3/cache/kms/Duli.TestKms.dll")],
      {
        Mode: "TEST-CNG",
        Token: kmsToken,
        Directory: join(saved.root, "kms"),
        Port: kmsPort,
      },
    );
    await start(
      process.execPath,
      ["--import", "tsx", "packages/revocable/test-witness.mjs"],
      {
        mode: "TEST",
        path: join(saved.root, "witness.sqlite"),
        token: witnessToken,
        port: witnessPort,
      },
    );
    runtime = await startDatabase({ directory: join(saved.root, "postgres") });
    const role = "r2_boot_" + randomBytes(6).toString("hex"),
      password = randomBytes(24).toString("hex");
    await runtime.admin.query(
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}' IN ROLE cpa_protected`,
    );
    const url = new URL(runtime.env.SCHEDULER_DATABASE_URL);
    url.username = role;
    url.password = password;
    const realm = (await runtime.admin.query("SELECT id FROM hub.instance"))
      .rows[0].id;
    Object.assign(process.env, runtime.env, {
      NODE_ENV: "test",
      PUBLIC_ORIGIN: origin,
      DISABLE_WORKER: "1",
      PROTECTED_DATABASE_URL: url.toString(),
      PROTECTED_REALM: realm,
      PROTECTED_WITNESS_URL: "http://127.0.0.1:" + witnessPort,
      PROTECTED_WITNESS_TOKEN: witnessToken,
      PROTECTED_KRS_TOKEN: serviceToken,
      PROTECTED_KRS_URL: "http://127.0.0.1:" + krsPort,
      DULI_PROTECTED_TEST: "1",
    });
    const { createApplication } = createRequire(import.meta.url)(
      resolve(
        "work/tasks/p1-implementation/cache/server/services/api/src/main.js",
      ),
    );
    backend = await createApplication();
    await backend.app.listen(apiPort, "127.0.0.1");
    await start(
      process.execPath,
      ["--import", "tsx", "packages/revocable/krs.mjs"],
      {
        test: true,
        port: krsPort,
        pdp,
        kms: "http://127.0.0.1:" + kmsPort,
        kmsToken,
        serviceToken,
      },
    );
    const native = async (file, credentials, expectVisible) => {
      const log = join(saved.root, "reboot-native-" + randomUUID() + ".jsonl"),
        p = spawn(
          "dotnet",
          [
            resolve(
              "work/tasks/duli-p1311-r3/cache/native-reviewed/Duli.ProtectedRuntime.dll",
            ),
          ],
          { env: env(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
        );
      children.push(p);
      p.stdout.on("data", () => {});
      p.stderr.on("data", () => {});
      const exited = once(p, "exit");
      p.stdin.write(
        Buffer.from(
          JSON.stringify({
            ...saved.config,
            ...credentials,
            Mode: "view",
            Api: pdp,
            Krs: "http://127.0.0.1:" + krsPort,
            File: file,
            Log: log,
          }),
        ).toString("base64") + "\n",
      );
      const deadline = Date.now() + 180000;
      let visible = false;
      while (Date.now() < deadline) {
        try {
          visible = /PDF_VISIBLE|ASSET_VISIBLE/.test(
            await readFile(log, "utf8"),
          );
        } catch {}
        if (visible || p.exitCode !== null) break;
        await sleep(100);
      }
      if (p.exitCode === null) p.kill();
      await exited;
      assert.equal(visible, expectVisible);
      return log;
    };
    const unwrapCount = async () =>
      (await readFile(join(saved.root, "kms", "audit.jsonl"), "utf8"))
        .split("\n")
        .filter((line) => line.includes("UNWRAP")).length;
    const beforeOld = await unwrapCount();
    for (const asset of saved.activeAssets) {
      await native(asset.output, { EnrollmentCode: "" }, false);
      record("preboot-device-denied-" + asset.format);
    }
    assert.equal(await unwrapCount(), beforeOld);
    record("old-device-no-unwrapping-after-real-reboot");
    pool = new pg.Pool({ connectionString: url.toString() });
    await new ProtectedAuthority(
      pool,
      new WitnessClient("http://127.0.0.1:" + witnessPort, witnessToken, true),
      realm,
    ).recoverFromWitness();
    const login = await fetch(origin + "/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ email: saved.email, password: saved.password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0],
      csrf = (await login.json()).csrfToken;
    const invite = await fetch(pdp + "/internal/enrollment-invitation", {
      method: "POST",
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": csrf,
        Origin: origin,
        "X-Duli-Krs": serviceToken,
        "Content-Type": "application/json",
      },
      body: "[]",
    });
    assert.equal(invite.status, 200);
    const freshProfile = join(saved.root, "reboot-fresh-device");
    await mkdir(freshProfile);
    let enrollment = (await invite.json()).invitation;
    for (const asset of saved.activeAssets) {
      await native(
        asset.output,
        {
          Cookie: cookie,
          Csrf: csrf,
          Profile: freshProfile,
          EnrollmentCode: enrollment,
        },
        true,
      );
      enrollment = "";
      record("fresh-device-opens-" + asset.format);
    }
    for (const asset of saved.revokedAssets) {
      await native(
        asset.output,
        {
          Cookie: cookie,
          Csrf: csrf,
          Profile: freshProfile,
          EnrollmentCode: "",
        },
        false,
      );
      record("revoked-backup-denied-" + asset.format);
    }
    await native(saved.activeAssets[0].output, { EnrollmentCode: "" }, false);
    record("old-session-does-not-revive");
  } catch (error) {
    facts.push({
      name: "reboot-validation",
      status: "failed",
      error: String(error.stack ?? error),
    });
    process.exitCode = 1;
  } finally {
    for (const p of children.reverse()) if (p.exitCode === null) p.kill();
    await backend?.close();
    await pool?.end();
    await runtime?.stop();
    await writeFile(
      resultPath,
      JSON.stringify({ generatedAt: new Date().toISOString(), facts }, null, 2),
    );
  }
  console.log(JSON.stringify(facts));
}
