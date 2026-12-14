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
import { runR3Cases } from "./fixtures/r3-cases.mjs";
import { prepareRebootFixture } from "./fixtures/r2-reboot-fixture.mjs";

const root = resolve("work/tasks/duli-p1311-r3/tmp/runtime-" + randomUUID()),
  evidence = resolve("work/tasks/duli-p1311-r3/evidence");
await mkdir(root, { recursive: true });
await mkdir(evidence, { recursive: true });
const processes = [],
  facts = [];
let runtime, backend, pool, local, s3, proxy, checkpointTest;
const recordFact = (value) => {
  const fact = { ...value, at: new Date().toISOString() };
  facts.push(fact);
  console.log(JSON.stringify(fact));
};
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
    [resolve("work/tasks/duli-p1311-r3/cache/kms/Duli.TestKms.dll")],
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

  await runR3Cases({
    root,
    evidence,
    runtime,
    s3,
    owner,
    token,
    csrf,
    pdp,
    krsUrl,
    kmsUrl,
    kmsToken,
    serviceToken,
    passwordText,
    origin,
    processes,
    recordFact,
    facts,
    request,
    invitationForCurrent,
    isolatedEnv,
    stopKrs: async () => {
      const exit = once(krsProcess, "exit");
      krsProcess.kill();
      await exit;
    },
    restartKrs: async () => {
      krsProcess = await child(
        process.execPath,
        ["--import", "tsx", "packages/revocable/krs.mjs"],
        krsConfig,
      );
    },
    snapshotPg: pgBackup,
    restorePg: async () => {
      await backend.close();
      backend = undefined;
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
      backend = await createApplication();
      await backend.app.listen(apiPort, "127.0.0.1");
    },
    recoverPg: async () => {
      const protectedPool = new pg.Pool({
        connectionString: parsed.toString(),
        max: 2,
      });
      try {
        await new ProtectedAuthority(
          protectedPool,
          new WitnessClient(
            "http://127.0.0.1:" + witnessPort,
            witnessToken,
            true,
          ),
          realm,
        ).recoverFromWitness();
      } finally {
        await protectedPool.end();
      }
    },
    freshLogin: async () => {
      const response = await fetch(origin + "/api/v1/auth/login", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({
          email: owner + "@r2.invalid",
          password: passwordText,
        }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      token = response.headers
        .get("set-cookie")
        .split(";")[0]
        .slice("cpa_session=".length);
      csrf = (await response.json()).csrfToken;
      return { Cookie: "cpa_session=" + token, Csrf: csrf };
    },
  });
} catch (error) {
  recordFact({
    name: "runtime",
    status: "failed",
    error: String(error.stack ?? error),
  });
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const p of processes.reverse()) if (p.exitCode === null) p.kill();
  proxy?.closeAllConnections();
  await new Promise((done) => (proxy ? proxy.close(done) : done()));
  await backend?.close();
  await runtime?.stop();
  await s3?.stop();
  const report = JSON.stringify(
    { root, generatedAt: new Date().toISOString(), mode: "TEST-CNG", facts },
    null,
    2,
  );
  await writeFile(join(evidence, root.split(/[\\/]/).at(-1) + ".json"), report);
  await writeFile(join(evidence, "runtime.json"), report);
}
console.log(JSON.stringify(facts));
