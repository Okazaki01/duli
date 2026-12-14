import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID, createHash, scryptSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ProtectedAuthority } from "../services/api/src/protected/authority.ts";
import { WitnessClient } from "../packages/revocable/witness.ts";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { createRequire } from "node:module";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
import { KmsClient } from "../packages/revocable/kms-client.ts";
import { LocalCoordinator } from "../apps/zhiheng/server/modules/assets/coordinator.ts";
import { startSyntheticS3, seedPDFAsset } from "./fixtures/r2-s3.mjs";
import {
  invokeNativeButton,
  nativeWindowPresent,
  captureNativeWindow,
} from "./fixtures/r2-native-ui.mjs";
import { createServer } from "node:http";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { to as copyTo, from as copyFrom } from "pg-copy-streams";
import { prepareOrdinaryCheckpoint } from "./fixtures/r2-checkpoint.mjs";
import { desktopProtectedFlow } from "./fixtures/r2-desktop.mjs";
import { prepareRebootFixture } from "./fixtures/r2-reboot-fixture.mjs";

const root = resolve("work/tasks/duli-p1311-r2/tmp/runtime-" + randomUUID()),
  evidence = resolve("work/tasks/duli-p1311-r2/evidence");
await mkdir(root, { recursive: true });
await mkdir(evidence, { recursive: true });
const processes = [],
  facts = [];
let runtime, backend, pool, local, s3, proxy, checkpointTest;
const recordFact = (value) =>
  facts.push({ ...value, at: new Date().toISOString() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (s) => createHash("sha256").update(s).digest("hex");
const isolatedEnv = () =>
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
      .filter((name) => process.env[name])
      .map((name) => [name, process.env[name]]),
  );
async function child(executable, args, bootstrap) {
  const p = spawn(executable, args, {
    env: isolatedEnv(),
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  processes.push(p);
  let output = "",
    errors = "";
  p.stdout.on("data", (b) => (output += b));
  p.stderr.on("data", (b) => (errors += b));
  const encoded = JSON.stringify(bootstrap);
  p.stdin.write(
    (executable === "dotnet"
      ? Buffer.from(encoded).toString("base64")
      : encoded) + "\n",
  );
  for (let n = 0; n < 200; n++) {
    if (output.includes('"ready":true')) return p;
    if (p.exitCode !== null)
      throw Error("CHILD_START_FAILED " + errors.slice(0, 300));
    await sleep(50);
  }
  throw Error("CHILD_START_TIMEOUT " + errors.slice(0, 300));
}
async function waitLog(path, kind, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const lines = (await readFile(path, "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse);
      const found = lines.find((x) => x.kind === kind);
      if (found) return found;
      const failed = lines.find((x) => x.kind === "FROZEN");
      if (failed) throw Error("NATIVE_FROZEN " + JSON.stringify(failed));
    } catch (e) {
      if (e.message?.startsWith("NATIVE")) throw e;
    }
    await sleep(100);
  }
  throw Error("NATIVE_LOG_TIMEOUT " + kind);
}
try {
  const kmsPort = await freePort(),
    witnessPort = await freePort(),
    krsPort = await freePort(),
    apiPort = await freePort();
  const kmsToken = randomBytes(32).toString("hex"),
    witnessToken = randomBytes(32).toString("hex"),
    serviceToken = randomBytes(32).toString("hex");
  const kmsUrl = "http://127.0.0.1:" + kmsPort,
    krsUrl = "http://127.0.0.1:" + krsPort,
    origin = "http://127.0.0.1:" + apiPort,
    pdp = origin + "/api/v2/hub/protected";
  await child(
    "dotnet",
    [resolve("work/tasks/duli-p1311-r2/cache/kms/Duli.TestKms.dll")],
    {
      Mode: "TEST-CNG",
      Token: kmsToken,
      Directory: join(root, "kms"),
      Port: kmsPort,
    },
  );
  await child(
    process.execPath,
    ["--import", "tsx", "packages/revocable/test-witness.mjs"],
    {
      mode: "TEST",
      path: join(root, "witness.sqlite"),
      token: witnessToken,
      port: witnessPort,
    },
  );
  runtime = await startDatabase({ directory: join(root, "postgres") });
  for (const name of [
    "APP_DATABASE_URL",
    "WORKER_DATABASE_URL",
    "IDENTITY_DATABASE_URL",
  ]) {
    const unprivileged = new pg.Client({ connectionString: runtime.env[name] });
    await unprivileged.connect();
    try {
      await assert.rejects(
        () =>
          unprivileged.query(
            "SELECT root_wrapper FROM hub.protected_deliveries",
          ),
        (error) => error.code === "42501",
      );
    } finally {
      await unprivileged.end();
    }
  }
  recordFact({
    name: "ordinary-app-identity-and-worker-database-roles-cannot-read-key-wrappers",
    status: "passed",
  });
  const roleName = "r2_" + randomBytes(6).toString("hex"),
    password = randomBytes(24).toString("hex");
  await runtime.admin.query(
    `CREATE ROLE ${roleName} LOGIN PASSWORD '${password}' IN ROLE cpa_protected`,
  );
  const parsed = new URL(runtime.env.SCHEDULER_DATABASE_URL);
  parsed.username = roleName;
  parsed.password = password;
  const realm = (await runtime.admin.query("SELECT id FROM hub.instance"))
    .rows[0].id;
  const securityTables = [
    "identity.sessions",
    ...[
      "protected_head",
      "protected_devices",
      "protected_sources",
      "protected_deliveries",
      "protected_asset_versions",
      "protected_challenges",
      "protected_sessions",
      "protected_enrollments",
      "protected_audit",
      "protected_write_slots",
      "protected_budgets",
      "protected_invitations",
      "protected_rights_reviews",
      "protected_reviewers",
      "protected_creation_challenges",
      "protected_intents",
    ].map((name) => "hub." + name),
  ];
  const dumpPath = join(root, "pg-security-snapshot");
  const pgBackup = async () => {
    await mkdir(dumpPath);
    await runtime.admin.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try {
      for (const table of securityTables)
        await pipeline(
          runtime.admin.query(
            copyTo("COPY " + table + " TO STDOUT WITH (FORMAT BINARY)"),
          ),
          createWriteStream(join(dumpPath, table + ".bin"), { flags: "wx" }),
        );
      await runtime.admin.query("COMMIT");
    } catch (error) {
      await runtime.admin.query("ROLLBACK");
      throw error;
    }
  };
  Object.assign(process.env, runtime.env, {
    NODE_ENV: "test",
    PUBLIC_ORIGIN: origin,
    DISABLE_WORKER: "1",
    PROTECTED_DATABASE_URL: parsed.toString(),
    PROTECTED_REALM: realm,
    PROTECTED_WITNESS_URL: "http://127.0.0.1:" + witnessPort,
    PROTECTED_WITNESS_TOKEN: witnessToken,
    PROTECTED_KRS_TOKEN: serviceToken,
    PROTECTED_KRS_URL: krsUrl,
    DULI_PROTECTED_TEST: "1",
  });
  const { createApplication } = createRequire(import.meta.url)(
    resolve(
      "work/tasks/p1-implementation/cache/server/services/api/src/main.js",
    ),
  );
  s3 = await startSyntheticS3(root);
  Object.assign(process.env, {
    DULI_S3_ENDPOINT: s3.endpoint,
    DULI_S3_BUCKET: s3.bucket,
    DULI_S3_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    DULI_S3_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
  });
  backend = await createApplication();
  await backend.app.listen(apiPort, "127.0.0.1");
  const krsConfig = {
    test: true,
    port: krsPort,
    pdp,
    kms: kmsUrl,
    kmsToken,
    serviceToken,
  };
  let krsProcess = await child(
    process.execPath,
    ["--import", "tsx", "packages/revocable/krs.mjs"],
    krsConfig,
  );
  let captured,
    proxyFault = "none",
    blockDelivery = null,
    releaseBarrier,
    blockedNotice,
    writeSlotProof = false,
    raceNext = false,
    raceResults = null,
    secondKrsUrl = "";
  proxy = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const b of req) chunks.push(b);
      const body = Buffer.concat(chunks);
      if (req.url === "/release" && blockDelivery) {
        const args = JSON.parse(body.toString("utf8"));
        const row = (
          await runtime.admin.query(
            "SELECT binding FROM hub.protected_challenges WHERE id=$1",
            [args[0]],
          )
        ).rows[0];
        const binding = row ? JSON.parse(row.binding) : [];
        if (
          binding[8] === blockDelivery &&
          binding[12] === "READ" &&
          binding[11] === 1
        ) {
          blockedNotice?.();
          await releaseBarrier;
        }
      }
      if (proxyFault === "unavailable") {
        res.writeHead(503).end("{}");
        return;
      }
      if (proxyFault === "blackhole") {
        setTimeout(() => res.destroy(), 10000).unref();
        return;
      }
      if (req.url === "/release" && raceNext) {
        raceNext = false;
        const responses = await Promise.all(
          [krsUrl, secondKrsUrl].map((url) =>
            fetch(url + req.url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Cookie: req.headers.cookie ?? "",
                "X-CSRF-Token": req.headers["x-csrf-token"] ?? "",
              },
              body,
            }),
          ),
        );
        raceResults = responses.map((r) => r.status);
        assert.equal(raceResults.filter((status) => status === 200).length, 1);
        const winner = responses.find((r) => r.status === 200);
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(await winner.text());
        return;
      }
      const upstream = await fetch(krsUrl + req.url, {
        method: req.method,
        headers: {
          "Content-Type": "application/json",
          Cookie: req.headers.cookie ?? "",
          "X-CSRF-Token": req.headers["x-csrf-token"] ?? "",
        },
        body: req.method === "GET" ? undefined : body,
      });
      const text = await upstream.text();
      if (req.url === "/release" && upstream.ok) {
        captured = {
          body: body.toString("utf8"),
          headers: {
            "Content-Type": "application/json",
            Cookie: req.headers.cookie ?? "",
            "X-CSRF-Token": req.headers["x-csrf-token"] ?? "",
          },
        };
        const fields = JSON.parse(JSON.parse(JSON.parse(text)[0])[1]);
        if (!writeSlotProof && fields[12] === "WRITE_CANDIDATE") {
          const denied = await fetch(pdp + "/challenges", {
            method: "POST",
            headers: { ...captured.headers, Origin: origin },
            body: JSON.stringify([
              fields[8],
              fields[5],
              fields[7],
              "pdf",
              fields[11],
              "WRITE_CANDIDATE",
              fields[13],
              fields[15],
              randomUUID(),
              fields[17] + 1,
            ]),
          });
          const result = await denied.json();
          assert.equal(denied.status, 409);
          assert.equal(result.code, "PROTECTED_WRITE_SLOT_CONSUMED");
          writeSlotProof = true;
        }
      }
      res
        .writeHead(upstream.status, { "Content-Type": "application/json" })
        .end(text);
    } catch {
      if (!res.headersSent) res.writeHead(503);
      res.end("{}");
    }
  });
  await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
  const nativeKrs = "http://127.0.0.1:" + proxy.address().port;
  const owner = randomUUID(),
    session = randomUUID(),
    passwordText = "R2-Synthetic-Password!" + randomUUID(),
    salt = randomBytes(16).toString("hex");
  let token = randomBytes(32).toString("hex"),
    csrf = randomBytes(32).toString("hex");
  await runtime.admin.query(
    "INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,'R2 synthetic',$3)",
    [
      owner,
      owner + "@r2.invalid",
      salt + ":" + scryptSync(passwordText, salt, 64).toString("hex"),
    ],
  );
  await runtime.admin.query(
    "INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at) VALUES($1,$2,$3,$4,'R2 synthetic',now()+interval '1 hour')",
    [session, owner, hash(token), csrf],
  );
  const initialToken = token,
    initialCsrf = csrf;
  const reviewer = randomUUID(),
    reviewerSession = randomUUID(),
    reviewerToken = randomBytes(32).toString("hex"),
    reviewerCsrf = randomBytes(32).toString("hex");
  await runtime.admin.query(
    "INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,'R2 reviewer','synthetic')",
    [reviewer, reviewer + "@r2.invalid"],
  );
  await runtime.admin.query(
    "INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at) VALUES($1,$2,$3,$4,'R2 reviewer',now()+interval '1 hour')",
    [reviewerSession, reviewer, hash(reviewerToken), reviewerCsrf],
  );
  for (const person of [owner, reviewer])
    await runtime.admin.query(
      "INSERT INTO hub.protected_reviewers(id,reviewer_id,source_owner) VALUES($1,$2,$3)",
      [randomUUID(), person, owner],
    );
  const request = async (path, body) => {
    const r = await fetch(pdp + path, {
      method: "POST",
      headers: {
        Cookie: "cpa_session=" + token,
        "X-CSRF-Token": csrf,
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const result = await r.json();
    assert.equal(r.status, 200, JSON.stringify(result));
    return result;
  };
  const invitationForCurrent = async () => {
    const r = await fetch(pdp + "/internal/enrollment-invitation", {
      method: "POST",
      headers: {
        Cookie: "cpa_session=" + token,
        "X-CSRF-Token": csrf,
        Origin: origin,
        "X-Duli-Krs": serviceToken,
        "Content-Type": "application/json",
      },
      body: "[]",
    });
    const value = await r.json();
    assert.equal(r.status, 200, JSON.stringify(value));
    return value.invitation;
  };
  const input = resolve(
    "work/tasks/duli-p1311-r2/tmp/native-probe/synthetic.pdf",
  );
  const bytes = await readFile(input),
    seeded = await seedPDFAsset(runtime.admin, s3.client, owner, bytes),
    asset = seeded.assetId,
    version = seeded.versionId;
  checkpointTest = await prepareOrdinaryCheckpoint(runtime, owner, realm, s3);
  const checkpointSnapshot = await checkpointTest.bindAndPause(asset, version);
  const { source } = await request("/sources", [asset, version, []]);
  const checkpointDenied =
    await checkpointTest.verifyRestoredDenied(checkpointSnapshot);
  recordFact({
    name: "real-worker-old-checkpoint-restored-cannot-read-newly-protected-source",
    status: "passed",
    ...checkpointDenied,
  });
  await checkpointTest.close();
  checkpointTest = undefined;
  const kms = new KmsClient(kmsUrl, kmsToken, true),
    trust = await kms.signingKey();
  const keyProperties = await kms.testProperties();
  assert.equal(keyProperties.nonExportable, true);
  recordFact({
    name: "test-kms-cng-kek-non-exportability",
    status: "passed",
    hardwareBacked: false,
  });
  const invitationResponse = await fetch(
    pdp + "/internal/enrollment-invitation",
    {
      method: "POST",
      headers: {
        Cookie: "cpa_session=" + token,
        "X-CSRF-Token": csrf,
        Origin: origin,
        "X-Duli-Krs": serviceToken,
        "Content-Type": "application/json",
      },
      body: "[]",
    },
  );
  const { invitation } = await invitationResponse.json();
  assert.equal(invitationResponse.status, 200);
  const profile = join(root, "native");
  await mkdir(profile);
  const master = randomBytes(32);
  local = new LocalCoordinator(join(profile, "hub"), master);
  const localIdentity = (
    await local.call({
      trustedScheduler: true,
      method: "GET",
      url: "/internal-scheduler-identity",
    })
  ).json;
  const localAuthority = localIdentity.authority;
  const log = join(root, "native-import.jsonl"),
    output = join(profile, "asset.duli");
  const native = spawn(
    "dotnet",
    [
      resolve(
        "work/tasks/duli-p1311-r2/cache/native/Duli.ProtectedRuntime.dll",
      ),
    ],
    { env: isolatedEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  processes.push(native);
  let nativeErrors = "",
    nativeOutput = "";
  native.stderr.on("data", (b) => (nativeErrors += b));
  native.stdout.on("data", (b) => {
    nativeOutput += b;
    let end;
    while ((end = nativeOutput.indexOf("\n")) >= 0) {
      const line = nativeOutput.slice(0, end);
      nativeOutput = nativeOutput.slice(end + 1);
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.kind === "REGISTRATION_READY")
        void (async () => {
          const container = JSON.parse(await readFile(output, "utf8"));
          const receipt = (
            await local.call({
              trustedProtected: true,
              method: "POST",
              url: "/internal-protected",
              json: { operation: "install", container, trustKey: trust },
            })
          ).json;
          native.stdin.write(
            Buffer.from(
              JSON.stringify([
                receipt.authority,
                receipt.receiptId,
                receipt.generation,
              ]),
            ).toString("base64") + "\n",
          );
        })().catch((e) => {
          nativeErrors += String(e);
          native.kill();
        });
    }
  });
  const config = {
    Mode: "import",
    Api: pdp,
    Krs: nativeKrs,
    Cookie: "cpa_session=" + token,
    Csrf: csrf,
    Profile: profile,
    File: input,
    Output: output,
    Log: log,
    TrustKey: trust,
    LocalAuthority: localAuthority,
    Sources: [source],
    Test: true,
    EnrollmentCode: invitation,
  };
  native.stdin.write(
    Buffer.from(JSON.stringify(config)).toString("base64") + "\n",
  );
  await waitLog(log, "PDF_VISIBLE", 60000);
  recordFact({
    name: "native-encrypt-pdf-preview",
    status: "passed",
    pid: native.pid,
  });
  const script = `Add-Type -AssemblyName UIAutomationClient; $condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,${native.pid}); $window=[System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children,$condition); if(!$window){throw 'WINDOW_MISSING'}; $buttonCondition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,'protected-confirm'); $button=$window.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$buttonCondition); $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke();`;
  await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true },
  );
  await waitLog(log, "DELIVERY_ACTIVE");
  recordFact({ name: "native-confirm-activation", status: "passed" });
  assert.equal(writeSlotProof, true);
  recordFact({
    name: "candidate-write-slot-second-release-refused",
    status: "passed",
  });
  await local.call({
    trustedProtected: true,
    method: "POST",
    url: "/internal-protected",
    json: {
      operation: "active",
      version: JSON.parse(await readFile(output, "utf8")).version,
    },
  });
  await captureNativeWindow(native.pid, join(evidence, "native-pdf.png"));
  const closed = once(native, "exit");
  native.kill();
  await closed;
  await pgBackup();
  const localBackup = join(root, "local-snapshot");
  const runLocalBackup = (action) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/hub-backup.mjs",
        action,
        join(profile, "hub"),
        localBackup,
        ...(action === "recover" ? ["--apply"] : []),
      ],
      {
        env: { ...isolatedEnv(), CPA_VAULT_KEY: master.toString("base64") },
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    );
  const launchView = async (file = output, additional = {}) => {
    const viewLog = join(root, "view-" + randomUUID() + ".jsonl");
    const binary =
      additional.NativeBinary ??
      resolve(
        "work/tasks/duli-p1311-r2/cache/native/Duli.ProtectedRuntime.dll",
      );
    const p = spawn("dotnet", [binary], {
      env: isolatedEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    processes.push(p);
    p.stdout.on("data", () => {});
    p.stderr.on("data", () => {});
    const exit = once(p, "exit");
    p.stdin.write(
      Buffer.from(
        JSON.stringify({
          ...config,
          Cookie: "cpa_session=" + token,
          Csrf: csrf,
          Mode: "view",
          File: file,
          Log: viewLog,
          EnrollmentCode: "",
          ...additional,
        }),
      ).toString("base64") + "\n",
    );
    return { p, log: viewLog, exit };
  };
  const stopView = async (view) => {
    if (view.p.exitCode === null) view.p.kill();
    await view.exit;
  };
  const expectedExit = async (view) => {
    let timer;
    try {
      return await Promise.race([
        view.exit,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            view.p.kill();
            reject(Error("EXPECTED_NATIVE_TERMINATION_TIMEOUT"));
          }, 7000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const launchImport = async (sources, inputFile = input) => {
    const job = join(root, "import-" + randomUUID());
    await mkdir(job);
    const outputFile = join(job, "asset.duli"),
      viewLog = join(job, "native.jsonl");
    const p = spawn(
      "dotnet",
      [
        resolve(
          "work/tasks/duli-p1311-r2/cache/native/Duli.ProtectedRuntime.dll",
        ),
      ],
      {
        env: isolatedEnv(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    processes.push(p);
    p.stderr.on("data", () => {});
    let lines = "";
    p.stdout.on("data", (buffer) => {
      lines += buffer;
      let at;
      while ((at = lines.indexOf("\n")) >= 0) {
        let event;
        try {
          event = JSON.parse(lines.slice(0, at));
        } catch {}
        lines = lines.slice(at + 1);
        if (event?.kind === "REGISTRATION_READY")
          void (async () => {
            const raw = JSON.parse(await readFile(outputFile, "utf8"));
            const receipt = (
              await local.call({
                trustedProtected: true,
                method: "POST",
                url: "/internal-protected",
                json: { operation: "install", container: raw, trustKey: trust },
              })
            ).json;
            p.stdin.write(
              Buffer.from(
                JSON.stringify([
                  receipt.authority,
                  receipt.receiptId,
                  receipt.generation,
                ]),
              ).toString("base64") + "\n",
            );
          })().catch(() => p.kill());
      }
    });
    const exit = once(p, "exit");
    p.stdin.write(
      Buffer.from(
        JSON.stringify({
          ...config,
          Mode: "import",
          File: inputFile,
          Output: outputFile,
          Log: viewLog,
          EnrollmentCode: "",
          Sources: sources,
        }),
      ).toString("base64") + "\n",
    );
    return { p, log: viewLog, exit, output: outputFile };
  };
  const confirmImport = async (imported) => {
    await waitLog(imported.log, "PDF_VISIBLE");
    await invokeNativeButton(imported.p.pid, "protected-confirm");
    await waitLog(imported.log, "DELIVERY_ACTIVE");
    const packet = JSON.parse(await readFile(imported.output, "utf8"));
    await local.call({
      trustedProtected: true,
      method: "POST",
      url: "/internal-protected",
      json: { operation: "active", version: packet.version },
    });
    await stopView(imported);
    return packet;
  };
  const positive = await launchView();
  await waitLog(positive.log, "PDF_VISIBLE");
  await stopView(positive);
  recordFact({
    name: "active-container-native-read-decrypt-render",
    status: "passed",
  });
  const secondKrsPort = await freePort();
  await child(
    process.execPath,
    ["--import", "tsx", "packages/revocable/krs.mjs"],
    { ...krsConfig, port: secondKrsPort },
  );
  secondKrsUrl = "http://127.0.0.1:" + secondKrsPort;
  raceNext = true;
  const racedView = await launchView();
  await waitLog(racedView.log, "PDF_VISIBLE");
  await stopView(racedView);
  assert.ok(raceResults);
  recordFact({
    name: "two-real-krs-processes-same-ticket-only-one-key-envelope",
    status: "passed",
    statuses: raceResults,
  });
  assert.ok(captured);
  const replay = await fetch(krsUrl + "/release", {
    method: "POST",
    headers: captured.headers,
    body: captured.body,
  });
  assert.equal(replay.status, 409);
  recordFact({
    name: "old-key-release-ticket-replay-denied",
    status: "passed",
  });
  const deniedKey = await fetch(pdp + "/internal/material", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + token,
      "X-CSRF-Token": csrf,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([JSON.parse(await readFile(output, "utf8")).delivery]),
  });
  assert.equal(deniedKey.status, 409);
  recordFact({
    name: "ordinary-caller-cannot-access-krs-material",
    status: "passed",
  });
  const legacy = await fetch(
    origin + "/api/v2/hub/versions/" + version + "/content",
    { headers: { Cookie: "cpa_session=" + token } },
  );
  assert.equal(legacy.status, 403);
  recordFact({
    name: "legacy-cloud-source-content-path-closed",
    status: "passed",
  });
  const protectedPackage = JSON.parse(await readFile(output, "utf8"));
  await assert.rejects(() =>
    local.call({
      method: "GET",
      url: "/versions/" + protectedPackage.version + "/read?part=1",
    }),
  );
  recordFact({ name: "legacy-local-content-path-closed", status: "passed" });
  await kms.testFault("wrong-key");
  const wrongKey = await launchView();
  await wrongKey.exit;
  assert.ok(!(await readFile(wrongKey.log, "utf8")).includes("PDF_VISIBLE"));
  await kms.testFault("none");
  recordFact({ name: "wrong-key-native-aead-fails-closed", status: "passed" });
  for (const field of ["ciphertext", "tag"]) {
    const damaged = structuredClone(protectedPackage);
    const b = Buffer.from(damaged.chunks[0][field], "base64");
    b[0] ^= 1;
    damaged.chunks[0][field] = b.toString("base64");
    const file = join(root, "damaged-" + field + ".duli");
    await writeFile(file, JSON.stringify(damaged));
    const view = await launchView(file);
    await view.exit;
    assert.ok(!(await readFile(view.log, "utf8")).includes("PDF_VISIBLE"));
    recordFact({
      name: "native-corrupt-" + field + "-no-display",
      status: "passed",
    });
  }
  const measureLoss = async (name, trigger, restore, additional = {}) => {
    const view = await launchView(output, additional);
    await waitLog(view.log, "PDF_VISIBLE");
    await sleep(300);
    const started = Date.now();
    await trigger();
    const confirmed = Date.now();
    await expectedExit(view);
    const finished = Date.now(),
      elapsed = finished - confirmed;
    assert.ok(elapsed <= 5000, name + " exceeded " + elapsed);
    assert.equal(await nativeWindowPresent(view.p.pid), false);
    await restore();
    recordFact({
      name,
      status: "passed",
      elapsedMs: elapsed,
      requestToExitMs: finished - started,
    });
  };
  const delivery = (
    await runtime.admin.query(
      "SELECT * FROM hub.protected_deliveries WHERE id=$1",
      [protectedPackage.delivery],
    )
  ).rows[0];
  const keyBefore = delivery.root_wrapper;
  await kms.rotate();
  const nextWrapper = await kms.rewrap(
    keyBefore,
    delivery.id,
    delivery.version_id,
    delivery.key_record,
    realm,
  );
  const beforeRotate = await launchView();
  await waitLog(beforeRotate.log, "PDF_VISIBLE");
  const rotationStart = Date.now();
  const rotated = await fetch(pdp + "/internal/rewrap", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + token,
      "X-CSRF-Token": csrf,
      Origin: origin,
      "X-Duli-Krs": serviceToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([
      delivery.id,
      hash(JSON.stringify(keyBefore)),
      nextWrapper,
    ]),
  });
  assert.equal(rotated.status, 200, await rotated.text());
  await beforeRotate.exit;
  assert.ok(Date.now() - rotationStart <= 5000);
  const afterRotation = await launchView();
  await waitLog(afterRotation.log, "PDF_VISIBLE");
  await stopView(afterRotation);
  recordFact({
    name: "kek-rotation-rewrap-native-read-and-old-session-closed",
    status: "passed",
  });
  await runtime.admin.query(
    "UPDATE hub.protected_deliveries SET root_wrapper=$1 WHERE id=$2",
    [JSON.stringify(keyBefore), delivery.id],
  );
  const oldWrapped = await launchView();
  await oldWrapped.exit;
  assert.ok(!(await readFile(oldWrapped.log, "utf8")).includes("PDF_VISIBLE"));
  recordFact({
    name: "old-key-wrapper-partial-restore-fails-high-water",
    status: "passed",
  });
  pool = new pg.Pool({ connectionString: parsed.toString(), max: 2 });
  let maintenance = new ProtectedAuthority(
    pool,
    new WitnessClient("http://127.0.0.1:" + witnessPort, witnessToken, true),
    realm,
  );
  const originalAppend = maintenance.witness.append.bind(maintenance.witness);
  let continueRecovery, notifyRecovery;
  const recoveryGate = new Promise((done) => (continueRecovery = done)),
    recoveryStaged = new Promise((done) => (notifyRecovery = done));
  maintenance.witness.append = async (...args) => {
    notifyRecovery();
    await recoveryGate;
    return originalAppend(...args);
  };
  const inRecovery = maintenance.recoverFromWitness();
  await recoveryStaged;
  assert.equal(
    (await runtime.admin.query("SELECT frozen FROM hub.protected_head")).rows[0]
      .frozen,
    true,
  );
  assert.equal(
    Number(
      (
        await runtime.admin.query(
          "SELECT count(*) FROM hub.protected_devices WHERE NOT revoked",
        )
      ).rows[0].count,
    ),
    0,
  );
  const recoveryGap = await launchView();
  await recoveryGap.exit;
  assert.ok(!(await readFile(recoveryGap.log, "utf8")).includes("PDF_VISIBLE"));
  continueRecovery();
  await inRecovery;
  maintenance.witness.append = originalAppend;
  recordFact({
    name: "recovery-between-durable-commit-and-witness-confirmation-remains-closed",
    status: "passed",
  });
  const oldDevice = await launchView();
  await oldDevice.exit;
  assert.ok(!(await readFile(oldDevice.log, "utf8")).includes("PDF_VISIBLE"));
  recordFact({
    name: "recovery-invalidates-old-device-and-session",
    status: "passed",
  });
  const login = await fetch(origin + "/api/v1/auth/login", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: owner + "@r2.invalid",
      password: passwordText,
    }),
  });
  assert.equal(login.status, 200, await login.clone().text());
  token = /(?:^|;)\s*cpa_session=([^;]+)/.exec(
    login.headers.get("set-cookie"),
  )[1];
  csrf = (await login.json()).csrfToken;
  // A fresh login and explicit operator invitation establish a new protected-device grant.
  config.Cookie = "cpa_session=" + token;
  config.Csrf = csrf;
  config.Profile = join(root, "new-device");
  await mkdir(config.Profile);
  config.EnrollmentCode = await invitationForCurrent();
  const rebound = await launchView(output, {
    Profile: config.Profile,
    EnrollmentCode: config.EnrollmentCode,
  });
  await waitLog(rebound.log, "PDF_VISIBLE");
  await stopView(rebound);
  recordFact({
    name: "fresh-login-and-device-rebind-still-opens-current-wrapper",
    status: "passed",
  });
  await measureLoss(
    "kms-unavailable-native-clear",
    () => kms.testFault("unavailable"),
    () => kms.testFault("none"),
  );
  await measureLoss(
    "krs-process-stopped-native-clear",
    async () => {
      const exited = once(krsProcess, "exit");
      krsProcess.kill();
      await exited;
    },
    async () => {
      krsProcess = await child(
        process.execPath,
        ["--import", "tsx", "packages/revocable/krs.mjs"],
        krsConfig,
      );
    },
  );
  proxyFault = "none";
  await measureLoss(
    "krs-network-blackhole-native-deadline",
    async () => {
      proxyFault = "blackhole";
    },
    async () => {
      proxyFault = "none";
      proxy.closeAllConnections();
    },
  );
  const authProxy = createServer(async (req, res) => {
    try {
      if (authProxy.offline) {
        res.writeHead(503).end("{}");
        return;
      }
      const chunks = [];
      for await (const b of req) chunks.push(b);
      const r = await fetch(origin + req.url, {
        method: req.method,
        headers: {
          Cookie: req.headers.cookie ?? "",
          "X-CSRF-Token": req.headers["x-csrf-token"] ?? "",
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: Buffer.concat(chunks),
      });
      res
        .writeHead(r.status, { "Content-Type": "application/json" })
        .end(await r.text());
    } catch {
      if (!res.headersSent) res.writeHead(503);
      res.end("{}");
    }
  });
  await new Promise((done) => authProxy.listen(0, "127.0.0.1", done));
  try {
    await measureLoss(
      "pdp-network-unavailable-native-clear",
      async () => {
        authProxy.offline = true;
      },
      async () => {
        authProxy.offline = false;
      },
      {
        Api:
          "http://127.0.0.1:" +
          authProxy.address().port +
          "/api/v2/hub/protected",
      },
    );
  } finally {
    authProxy.closeAllConnections();
    await new Promise((done) => authProxy.close(done));
  }
  const faultBinary = resolve(
    "work/tasks/duli-p1311-r2/cache/native-fault/Duli.ProtectedRuntime.dll",
  );
  const cleanupFailure = await launchView(output, {
    NativeBinary: faultBinary,
    Fault: "cleanup",
  });
  await waitLog(cleanupFailure.log, "PDF_VISIBLE");
  const cleanupStart = Date.now();
  await kms.testFault("unavailable");
  await expectedExit(cleanupFailure);
  await kms.testFault("none");
  const cleanupRows = (await readFile(cleanupFailure.log, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(
    cleanupRows.find((row) => row.kind === "FROZEN").facts.cleanupFailed,
    true,
  );
  assert.equal(await nativeWindowPresent(cleanupFailure.p.pid), false);
  assert.ok(Date.now() - cleanupStart <= 5000);
  recordFact({
    name: "injected-cache-cleanup-failure-terminates-native-window",
    status: "passed",
    elapsedMs: Date.now() - cleanupStart,
  });
  const hung = await launchView(output, {
    NativeBinary: faultBinary,
    Fault: "ui-hang",
  });
  await waitLog(hung.log, "PDF_VISIBLE");
  const hungAt = Date.now();
  await expectedExit(hung);
  assert.ok(Date.now() - hungAt <= 5000);
  assert.ok((await readFile(hung.log, "utf8")).includes("WATCHDOG_EXPIRED"));
  assert.equal(await nativeWindowPresent(hung.p.pid), false);
  recordFact({
    name: "native-ui-thread-hang-independent-watchdog-clears-within-bound",
    status: "passed",
    elapsedMs: Date.now() - hungAt,
  });
  const forcedExit = await launchView();
  await waitLog(forcedExit.log, "PDF_VISIBLE");
  const guardInfo = (await readFile(forcedExit.log, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse)
    .find((row) => row.kind === "WATCHDOG_STARTED");
  await stopView(forcedExit);
  await sleep(100);
  assert.equal(await nativeWindowPresent(forcedExit.p.pid), false);
  assert.throws(() => process.kill(guardInfo.facts.pid, 0));
  recordFact({
    name: "forced-native-exit-removes-window-and-watchdog",
    status: "passed",
  });
  const deviceProfile = join(root, "device-specific");
  await mkdir(deviceProfile);
  const deviceView = await launchView(output, {
    Profile: deviceProfile,
    EnrollmentCode: await invitationForCurrent(),
  });
  await waitLog(deviceView.log, "PDF_VISIBLE");
  const alternateDevice = JSON.parse(
    await readFile(join(deviceProfile, "device.json"), "utf8"),
  );
  const deviceStarted = Date.now();
  await request("/revoke", ["device", alternateDevice.Id]);
  const deviceConfirmed = Date.now();
  await deviceView.exit;
  assert.ok(Date.now() - deviceConfirmed <= 5000);
  recordFact({
    name: "device-revocation-live-native-clear",
    status: "passed",
    elapsedMs: Date.now() - deviceConfirmed,
    requestToExitMs: Date.now() - deviceStarted,
  });
  const oldDeviceProfile = join(root, "old-device-backup");
  await mkdir(oldDeviceProfile);
  await writeFile(
    join(oldDeviceProfile, "device.json"),
    await readFile(join(deviceProfile, "device.json")),
  );
  const restoredDevice = await launchView(output, {
    Profile: oldDeviceProfile,
  });
  await restoredDevice.exit;
  assert.ok(
    !(await readFile(restoredDevice.log, "utf8")).includes("PDF_VISIBLE"),
  );
  recordFact({
    name: "old-device-profile-restore-cannot-revive-key-access",
    status: "passed",
  });
  const childSeed = await seedPDFAsset(runtime.admin, s3.client, owner, bytes);
  const childSource = (
    await request("/sources", [
      childSeed.assetId,
      childSeed.versionId,
      [source],
    ])
  ).source;
  const revisionImport = await launchImport([childSource]);
  const revisionPacket = await confirmImport(revisionImport);
  const revisionView = await launchView(revisionImport.output);
  await waitLog(revisionView.log, "PDF_VISIBLE");
  const revisionTime = Date.now();
  await request("/source-revision", [childSource]);
  await revisionView.exit;
  assert.ok(Date.now() - revisionTime <= 5000);
  recordFact({
    name: "authorization-revision-change-invalidates-open-session",
    status: "passed",
  });
  const revisedRetry = await launchView(revisionImport.output);
  await revisedRetry.exit;
  assert.ok(
    !(await readFile(revisedRetry.log, "utf8")).includes("PDF_VISIBLE"),
  );
  recordFact({
    name: "old-delivery-does-not-adopt-new-source-revision",
    status: "passed",
  });
  const dependentSeed = await seedPDFAsset(
      runtime.admin,
      s3.client,
      owner,
      bytes,
    ),
    dependentSource = (
      await request("/sources", [
        dependentSeed.assetId,
        dependentSeed.versionId,
        [source],
      ])
    ).source;
  const dependentImport = await launchImport([dependentSource]);
  const dependentPacket = await confirmImport(dependentImport);
  const python =
    process.env.DULI_TEST_PYTHON ??
    join(
      process.env.USERPROFILE,
      ".cache",
      "codex-runtimes",
      "codex-primary-runtime",
      "dependencies",
      "python",
      "python.exe",
    );
  const generated = await promisify(execFile)(
    python,
    ["tests/fixtures/r2-pdf.py"],
    {
      env: isolatedEnv(),
      windowsHide: true,
      encoding: "buffer",
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  assert.ok(
    generated.stdout.length > 65536 && generated.stdout.length <= 1024 * 1024,
  );
  const multichunkFile = join(root, "multi.pdf");
  await writeFile(multichunkFile, generated.stdout);
  const multiSeed = await seedPDFAsset(
      runtime.admin,
      s3.client,
      owner,
      generated.stdout,
    ),
    multiSource = (
      await request("/sources", [multiSeed.assetId, multiSeed.versionId, []])
    ).source;
  const multiImport = await launchImport([multiSource], multichunkFile);
  const multiPacket = await confirmImport(multiImport);
  assert.ok(multiPacket.chunks.length > 1);
  const multiRead = await launchView(multiImport.output);
  await waitLog(multiRead.log, "PDF_VISIBLE", 60000);
  await invokeNativeButton(multiRead.p.pid, "protected-next-page");
  await waitLog(multiRead.log, "PAGE_VISIBLE");
  await stopView(multiRead);
  recordFact({
    name: "real-multichunk-pdf-encrypt-read-native-paging",
    status: "passed",
    chunks: multiPacket.chunks.length,
    bytes: generated.stdout.length,
  });
  blockDelivery = multiPacket.delivery;
  let openBarrier;
  releaseBarrier = new Promise((done) => (openBarrier = done));
  const reached = new Promise((done) => (blockedNotice = done));
  const decrypting = await launchView(multiImport.output);
  await reached;
  const decryptStart = Date.now();
  await request("/revoke", ["source", multiSource]);
  openBarrier();
  blockDelivery = null;
  await decrypting.exit;
  assert.ok(Date.now() - decryptStart <= 5000);
  const decryptLog = await readFile(decrypting.log, "utf8");
  assert.ok(decryptLog.includes("CHUNK_DECRYPTED"));
  assert.ok(!decryptLog.includes("PDF_VISIBLE"));
  recordFact({
    name: "revocation-mid-chunk-read-no-complete-pdf-display",
    status: "passed",
    elapsedMs: Date.now() - decryptStart,
  });
  await kms.rotate();
  const keySpecificImport = await launchImport([source]);
  const keySpecific = await confirmImport(keySpecificImport);
  const keySpecificWrapper = (
    await runtime.admin.query(
      "SELECT root_wrapper FROM hub.protected_deliveries WHERE id=$1",
      [keySpecific.delivery],
    )
  ).rows[0].root_wrapper;
  const keyView = await launchView(keySpecificImport.output);
  await waitLog(keyView.log, "PDF_VISIBLE");
  const disableAt = Date.now();
  await kms.disable(keySpecificWrapper.version);
  await keyView.exit;
  assert.ok(Date.now() - disableAt <= 5000);
  recordFact({
    name: "disabled-delivery-kek-stops-its-live-heartbeat",
    status: "passed",
  });
  const unaffected = await launchView();
  await waitLog(unaffected.log, "PDF_VISIBLE");
  await stopView(unaffected);
  recordFact({
    name: "disabled-other-kek-does-not-break-valid-key-version",
    status: "passed",
  });
  await kms.rotate();
  const generationCount = async () =>
    (await readFile(join(root, "kms", "audit.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.includes("GENERATE")).length;
  const generationsBefore = await generationCount();
  await kms.testFault("drop-generate");
  const unknownImport = await launchImport([source]);
  await unknownImport.exit;
  await kms.testFault("none");
  assert.ok(
    !(await readFile(unknownImport.log, "utf8")).includes("CIPHERTEXT_STORED"),
  );
  const unknownOperation = (
    await runtime.admin.query(
      "SELECT id FROM hub.protected_deliveries WHERE state='KEY_OPERATION_UNKNOWN' ORDER BY created_at DESC LIMIT 1",
    )
  ).rows[0];
  assert.ok(unknownOperation);
  const generationsAfter = await generationCount();
  assert.equal(generationsAfter, generationsBefore + 1);
  const unknownRetry = await fetch(krsUrl + "/material", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + token,
      "X-CSRF-Token": csrf,
      "X-Duli-Krs": serviceToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([unknownOperation.id]),
  });
  assert.equal(unknownRetry.status, 409);
  assert.equal(await generationCount(), generationsAfter);
  recordFact({
    name: "kms-generate-lost-receipt-persists-unknown-without-regeneration",
    status: "passed",
  });
  await local.close();
  local = undefined;
  await runLocalBackup("snapshot");
  local = new LocalCoordinator(join(profile, "hub"), master);
  const device = JSON.parse(
    await readFile(join(profile, "device.json"), "utf8"),
  );
  const finalView = await launchView();
  await waitLog(finalView.log, "PDF_VISIBLE");
  const dependentView = await launchView(dependentImport.output);
  await waitLog(dependentView.log, "PDF_VISIBLE");
  const start = Date.now();
  await request("/revoke", ["source", source]);
  const confirmedRevocation = Date.now();
  await finalView.exit;
  const ended = Date.now();
  assert.ok(
    ended - confirmedRevocation <= 5000,
    "revocation deadline " + (ended - confirmedRevocation),
  );
  recordFact({
    name: "native-revoke-clears-window",
    status: "passed",
    elapsedMs: ended - confirmedRevocation,
    requestToExitMs: ended - start,
  });
  await dependentView.exit;
  assert.ok(Date.now() - confirmedRevocation <= 5000);
  recordFact({
    name: "restricted-derived-pdf-inherits-ancestor-revocation",
    status: "passed",
    delivery: dependentPacket.delivery,
  });
  const encrypted = await readFile(output);
  assert.ok(!encrypted.includes(Buffer.from("%PDF-")));
  recordFact({
    name: "local-ciphertext-only",
    status: "passed",
    bytes: encrypted.length,
  });
  const revoked = await launchView();
  await revoked.exit;
  assert.ok(!(await readFile(revoked.log, "utf8")).includes("PDF_VISIBLE"));
  recordFact({
    name: "post-revocation-old-device-new-read-denied",
    status: "passed",
  });
  await local.close();
  local = undefined;
  await runLocalBackup("recover");
  local = new LocalCoordinator(join(profile, "hub"), master);
  const restored = (
    await local.call({
      method: "GET",
      url: "/protected-packages/" + protectedPackage.version,
    })
  ).bytes;
  const restoredFile = join(root, "restored-local.duli");
  await writeFile(restoredFile, restored);
  const restoredLocal = await launchView(restoredFile);
  await restoredLocal.exit;
  assert.ok(
    !(await readFile(restoredLocal.log, "utf8")).includes("PDF_VISIBLE"),
  );
  recordFact({
    name: "actual-old-sqlite-backup-restored-still-no-read",
    status: "passed",
  });
  await backend.close();
  backend = undefined;
  await pool.end();
  pool = undefined;
  await runtime.admin.query("BEGIN");
  try {
    await runtime.admin.query("TRUNCATE " + securityTables.join(","));
    for (const table of securityTables)
      await pipeline(
        createReadStream(join(dumpPath, table + ".bin")),
        runtime.admin.query(
          copyFrom("COPY " + table + " FROM STDIN WITH (FORMAT BINARY)"),
        ),
      );
    await runtime.admin.query("COMMIT");
  } catch (error) {
    await runtime.admin.query("ROLLBACK");
    throw error;
  }
  assert.equal(
    (
      await runtime.admin.query(
        "SELECT revoked FROM hub.protected_sources WHERE id=$1",
        [source],
      )
    ).rows[0].revoked,
    false,
  );
  assert.equal(
    (
      await runtime.admin.query(
        "SELECT revoked_at FROM identity.sessions WHERE id=$1",
        [session],
      )
    ).rows[0].revoked_at,
    null,
  );
  backend = await createApplication();
  await backend.app.listen(apiPort, "127.0.0.1");
  const kmsAuditBefore = (
    await readFile(join(root, "kms", "audit.jsonl"), "utf8")
  )
    .split("\n")
    .filter((line) => line.includes("UNWRAP")).length;
  const oldDatabase = await launchView(output, {
    Cookie: "cpa_session=" + initialToken,
    Csrf: initialCsrf,
    Profile: profile,
  });
  await oldDatabase.exit;
  assert.ok(!(await readFile(oldDatabase.log, "utf8")).includes("PDF_VISIBLE"));
  const kmsAuditAfter = (
    await readFile(join(root, "kms", "audit.jsonl"), "utf8")
  )
    .split("\n")
    .filter((line) => line.includes("UNWRAP")).length;
  assert.equal(kmsAuditAfter, kmsAuditBefore);
  recordFact({
    name: "actual-pg-copy-binary-security-backup-restore-old-grant-device-wrapper-no-key-release",
    status: "passed",
  });
  pool = new pg.Pool({ connectionString: parsed.toString(), max: 2 });
  maintenance = new ProtectedAuthority(
    pool,
    new WitnessClient("http://127.0.0.1:" + witnessPort, witnessToken, true),
    realm,
  );
  await maintenance.recoverFromWitness();
  assert.equal(
    (
      await runtime.admin.query(
        "SELECT revoked FROM hub.protected_sources WHERE id=$1",
        [source],
      )
    ).rows[0].revoked,
    true,
  );
  const afterPgRecovery = await launchView(output, {
    Cookie: "cpa_session=" + initialToken,
    Csrf: initialCsrf,
    Profile: profile,
  });
  await afterPgRecovery.exit;
  assert.ok(
    !(await readFile(afterPgRecovery.log, "utf8")).includes("PDF_VISIBLE"),
  );
  recordFact({
    name: "trusted-witness-recovery-replays-revocation-and-retires-old-device",
    status: "passed",
  });
  const freshLogin = async () => {
    const response = await fetch(origin + "/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        email: owner + "@r2.invalid",
        password: passwordText,
      }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    token = /(?:^|;)\s*cpa_session=([^;]+)/.exec(
      response.headers.get("set-cookie"),
    )[1];
    csrf = (await response.json()).csrfToken;
    config.Cookie = "cpa_session=" + token;
    config.Csrf = csrf;
    config.Profile = join(root, "fresh-" + randomUUID());
    await mkdir(config.Profile);
    config.EnrollmentCode = await invitationForCurrent();
  };
  await freshLogin();
  const review = (
    await request("/rights/propose", [
      source,
      owner,
      randomUUID(),
      ["view", "retain", "export"],
    ])
  ).review;
  const selfApproval = await fetch(pdp + "/rights/approve", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + token,
      "X-CSRF-Token": csrf,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([review]),
  });
  assert.equal(selfApproval.status, 409);
  const secondApproval = await fetch(pdp + "/rights/approve", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + reviewerToken,
      "X-CSRF-Token": reviewerCsrf,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([review]),
  });
  assert.equal(secondApproval.status, 200, await secondApproval.clone().text());
  const independentSource = (await secondApproval.json()).source;
  const independentProfile = config.Profile;
  // Establish the explicit new device grant before testing independently reviewed rights.
  const rejectedOld = await launchView(output, {
    Profile: independentProfile,
    EnrollmentCode: config.EnrollmentCode,
  });
  await rejectedOld.exit;
  assert.ok(!(await readFile(rejectedOld.log, "utf8")).includes("PDF_VISIBLE"));
  const independentImport = await launchImport([independentSource]);
  const independentPacket = await confirmImport(independentImport);
  const independentView = await launchView(independentImport.output);
  await waitLog(independentView.log, "PDF_VISIBLE");
  await stopView(independentView);
  recordFact({
    name: "two-person-rights-review-new-result-reads-with-revoked-original-source",
    status: "passed",
    newDelivery: independentPacket.delivery,
    oldDelivery: protectedPackage.delivery,
  });
  const oldStillDenied = await launchView(output);
  await oldStillDenied.exit;
  assert.ok(
    !(await readFile(oldStillDenied.log, "utf8")).includes("PDF_VISIBLE"),
  );
  recordFact({
    name: "reviewed-new-permission-does-not-unlock-old-delivery",
    status: "passed",
  });
  const staleReview = (
    await request("/rights/propose", [
      childSource,
      owner,
      randomUUID(),
      ["view"],
    ])
  ).review;
  await request("/source-revision", [dependentSource]);
  const invalidReview = (
    await request("/rights/propose", [
      dependentSource,
      owner,
      randomUUID(),
      ["view"],
    ])
  ).review;
  await request("/source-revision", [dependentSource]);
  const changedApproval = await fetch(pdp + "/rights/approve", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + reviewerToken,
      "X-CSRF-Token": reviewerCsrf,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([invalidReview]),
  });
  assert.equal(changedApproval.status, 409);
  recordFact({
    name: "changed-source-revision-invalidates-pending-rights-review",
    status: "passed",
  });
  const desktopResult = await desktopProtectedFlow({
    root,
    master,
    apiPort,
    container: independentPacket,
    file: independentImport.output,
    trust,
    owner,
    email: owner + "@r2.invalid",
    password: passwordText,
    launchView,
    waitLog,
    stopView,
    evidence,
    enroll: async (cookie, csrfValue) => {
      const response = await fetch(pdp + "/internal/enrollment-invitation", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "X-CSRF-Token": csrfValue,
          Origin: origin,
          "X-Duli-Krs": serviceToken,
          "Content-Type": "application/json",
        },
        body: "[]",
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()).invitation;
    },
  });
  recordFact({ name: "real-electron-protected-asset-entry", ...desktopResult });
  const logoutReview = await fetch(origin + "/api/v1/auth/logout", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + token,
      "X-CSRF-Token": csrf,
      Origin: origin,
    },
  });
  assert.equal(logoutReview.status, 204);
  await freshLogin();
  const staleApproval = await fetch(pdp + "/rights/approve", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + reviewerToken,
      "X-CSRF-Token": reviewerCsrf,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([staleReview]),
  });
  assert.equal(staleApproval.status, 409);
  recordFact({
    name: "revoked-first-review-session-invalidates-pending-rights-review",
    status: "passed",
  });
  await runtime.admin.query(
    "CREATE FUNCTION hub.r2_fail_finalize() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF OLD.frozen AND NOT NEW.frozen THEN RAISE EXCEPTION 'R2_COMMIT_FAULT';END IF;RETURN NEW;END$$;CREATE TRIGGER r2_fail_finalize BEFORE UPDATE ON hub.protected_head FOR EACH ROW EXECUTE FUNCTION hub.r2_fail_finalize()",
  );
  const unknownCommit = await fetch(pdp + "/source-revision", {
    method: "POST",
    headers: {
      Cookie: "cpa_session=" + token,
      "X-CSRF-Token": csrf,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([childSource]),
  });
  assert.equal(unknownCommit.status, 409);
  assert.equal((await unknownCommit.json()).code, "PROTECTED_COMMIT_UNKNOWN");
  assert.equal(
    (await runtime.admin.query("SELECT frozen FROM hub.protected_head")).rows[0]
      .frozen,
    true,
  );
  const noRelease = await launchView(independentImport.output, {
    EnrollmentCode: config.EnrollmentCode,
  });
  await expectedExit(noRelease);
  assert.ok(!(await readFile(noRelease.log, "utf8")).includes("PDF_VISIBLE"));
  await runtime.admin.query(
    "DROP TRIGGER r2_fail_finalize ON hub.protected_head;DROP FUNCTION hub.r2_fail_finalize()",
  );
  await maintenance.recoverFromWitness();
  assert.equal(
    (await runtime.admin.query("SELECT frozen FROM hub.protected_head")).rows[0]
      .frozen,
    false,
  );
  recordFact({
    name: "witness-append-confirmed-pg-finalize-fault-freezes-and-reconciles",
    status: "passed",
  });
  // Ordinary local and cloud resources do not depend on KMS availability.
  const ordinaryBytes = Buffer.from("R2 ordinary private offline text");
  const ordinarySpec = {
    operationId: randomUUID(),
    filename: "ordinary.txt",
    name: "ordinary",
    size: ordinaryBytes.length,
    sha256: hash(ordinaryBytes),
    mime: "text/plain",
    category: "document",
    sourceType: "private",
  };
  const ordinaryUpload = (
    await local.call({ method: "POST", url: "/imports", json: ordinarySpec })
  ).json;
  await local.call({
    method: "PUT",
    url: "/imports/" + ordinaryUpload.id + "/parts/1",
    bytes: ordinaryBytes,
  });
  const ordinaryAsset = (
    await local.call({
      method: "POST",
      url: "/imports/" + ordinaryUpload.id + "/finish",
      json: {},
    })
  ).json;
  await kms.testFault("unavailable");
  assert.deepEqual(
    (
      await local.call({
        method: "GET",
        url: "/versions/" + ordinaryAsset.versionId + "/read?part=1",
      })
    ).bytes,
    ordinaryBytes,
  );
  await kms.testFault("none");
  recordFact({
    name: "ordinary-private-local-asset-remains-readable-with-kms-unavailable",
    status: "passed",
  });
  if (process.argv.includes("--prepare-reboot")) {
    await freshLogin();
    const prebootView = await launchView(independentImport.output, {
      Profile: config.Profile,
      EnrollmentCode: config.EnrollmentCode,
    });
    await waitLog(prebootView.log, "PDF_VISIBLE");
    await writeFile(
      join(evidence, "runtime.json"),
      JSON.stringify(
        { generatedAt: new Date().toISOString(), mode: "TEST-CNG", facts },
        null,
        2,
      ),
    );
    await prepareRebootFixture({
      root,
      email: owner + "@r2.invalid",
      password: passwordText,
      config: { ...config, EnrollmentCode: "" },
      activeFile: independentImport.output,
      revokedFile: output,
    });
    await new Promise(() => {});
  }
  await writeFile(join(evidence, "native-import.jsonl"), await readFile(log));
  await writeFile(
    join(evidence, "native-profile.json"),
    JSON.stringify(
      { profile, output, device: device.Id, source, realm },
      null,
      2,
    ),
  );
} catch (error) {
  recordFact({
    name: "runtime",
    status: "failed",
    error: String(error.stack ?? error),
  });
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const p of processes.reverse()) {
    if (p.exitCode === null) p.kill();
  }
  proxy?.closeAllConnections();
  await new Promise((done) => (proxy ? proxy.close(done) : done()));
  await checkpointTest?.close();
  await local?.close();
  await backend?.close();
  await pool?.end();
  await runtime?.stop();
  await s3?.stop();
  await writeFile(
    join(evidence, "runtime.json"),
    JSON.stringify(
      { generatedAt: new Date().toISOString(), mode: "TEST-CNG", facts },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify(facts));
