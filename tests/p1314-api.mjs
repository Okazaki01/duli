import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { createApp } from "../apps/zhiheng/server/app.ts";
import { startTaskEnvironment } from "./fixtures/p1312-environment.mjs";
import { protectedServiceChecks } from "../packages/scheduler/src/diagnostic-report.ts";
const env = await startTaskEnvironment("work/tasks/duli-p1314");
const command = promisify(execFile),
  facts = [];
let desktop,
  paused = false,
  trustServer;
try {
  const token = randomBytes(32).toString("hex");
  desktop = await createApp({
    dataPath: join(env.root, "desktop/study.db"),
    vaultKey: env.master,
    port: 0,
    desktopToken: token,
    taskRuntime: {
      workerPath: resolve("packages/scheduler/worker.mjs"),
      processScript: resolve("packages/scheduler/windows-process.ps1"),
    },
  });
  await desktop.listen({ host: "127.0.0.1", port: 0 });
  const local = "http://127.0.0.1:" + desktop.server.address().port;
  const login = await fetch(env.origin + "/api/v1/auth/login", {
    method: "POST",
    headers: { Origin: env.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ email: env.email, password: env.password }),
  });
  assert.equal(login.status, 200);
  const csrf = (await login.json()).csrfToken,
    cloudCookie = login.headers.get("set-cookie").split(";")[0];
  for (const space of ["local", "account"]) {
    const origin = space === "local" ? local : env.origin,
      prefix = "/api/v2/hub" + (space === "local" ? "/local" : "");
    let cookie = space === "local" ? "" : cloudCookie;
    const request = async (path, method = "GET", body, status = 200) => {
      const r = await fetch(origin + prefix + path, {
        method,
        headers: {
          Origin: origin,
          Cookie: cookie,
          "Content-Type": Buffer.isBuffer(body)
            ? "application/octet-stream"
            : "application/json",
          "X-Duli-Client": "AssetCenter",
          ...(space === "local"
            ? { "X-Desktop-Session": token }
            : { "X-CSRF-Token": csrf }),
        },
        body:
          body === undefined
            ? undefined
            : Buffer.isBuffer(body)
              ? body
              : JSON.stringify(body),
      });
      if (r.headers.get("set-cookie"))
        cookie = r.headers.get("set-cookie").split(";")[0];
      const value = await r.json();
      assert.equal(
        r.status,
        status,
        JSON.stringify({ space, path, status: r.status, value }),
      );
      return value;
    };
    if (space === "local") {
      await request("/session", "POST", {});
      const before = await request("/diagnostics");
      assert.equal(before.snapshot, null);
      assert.equal(before.snapshotCode, "TASK_CENTER_NOT_ENABLED");
      await request(
        "/diagnostics/trace/" + randomUUID(),
        "GET",
        undefined,
        409,
      );
      const after = await request("/diagnostics");
      assert.equal(after.backup.schemaVersion, before.backup.schemaVersion);
      assert.equal(
        after.backup.automaticSnapshots,
        before.backup.automaticSnapshots,
      );
      await request("/tasks/enable", "POST", {});
      assert.deepEqual(
        await request("/diagnostics/check-integrity", "POST", {}),
        { ok: true },
      );
    }
    const id = randomUUID(),
      input = "PRIVATE_CONTENT_NEVER_IN_DIAGNOSTICS_" + space;
    await request("/tasks", "POST", {
      taskId: id,
      requestId: randomUUID(),
      capability: "verify",
      input,
    });
    let detail;
    for (let i = 0; i < 150; i++) {
      detail = await request("/tasks/" + id);
      if (detail.status === "SUCCEEDED") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(detail.status, "SUCCEEDED");
    const report = await request("/diagnostics");
    assert.equal(
      report.snapshot.ownerId,
      space === "local" ? report.snapshot.ownerId : env.owner,
    );
    assert.equal(report.snapshot.metrics.total, 1);
    assert.equal(report.snapshot.metrics.waitingApproval, 1);
    assert.equal(report.checks.find((c) => c.id === "database").state, "OK");
    assert.equal(report.checks.find((c) => c.id === "scheduler").state, "OK");
    assert.equal(
      report.checks.find((c) => c.id === "s3").state,
      space === "local" ? "NOT_APPLICABLE" : "OK",
    );
    assert.equal(report.resources === null, space === "account");
    assert.equal(report.gates.restrictedMixed, false);
    assert.equal(report.gates.productionSecurity, "NOT READY");
    const trace = await request("/diagnostics/trace/" + id);
    assert.ok(trace.traceId.startsWith("trace-"));
    assert.equal(trace.executionCount, 1);
    assert.equal(trace.resources.inputBytes, Buffer.byteLength(input));
    assert.equal(trace.resources.workerCpuMs, null);
    assert.equal(trace.executions[0].status, "SUCCEEDED");
    assert.ok(trace.events.some((e) => e.kind === "TASK_SUCCEEDED"));
    assert.ok(trace.artifactId);
    const text = JSON.stringify({ report, trace });
    for (const secret of [
      input,
      env.s3.credentials.secretAccessKey,
      token,
      csrf,
      "token_hash",
      "input_text",
      "session_hash",
      "storage_key",
    ])
      assert.ok(!text.includes(secret));
    await request("/tasks/" + id + "/revoke", "POST", {
      requestId: randomUUID(),
      expectedRevision: detail.revision,
    });
    await request("/diagnostics/trace/" + id, "GET", undefined, 404);
    assert.equal((await request("/diagnostics")).snapshot.metrics.total, 0);
    const bytes = Buffer.from("REAL_SOURCE_BYTES_FOR_DIAGNOSTICS");
    const upload = await request("/imports", "POST", {
      operationId: randomUUID(),
      filename: "diagnostic-source.txt",
      name: "diagnostic-source.txt",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mime: "text/plain",
      category: "document",
      space: "private",
      sourceType: "private",
      sourceRef: "",
      rights: "private-use",
    });
    await request("/imports/" + upload.id + "/parts/1", "PUT", bytes);
    const version = await request(
      "/imports/" + upload.id + "/finish",
      "POST",
      {},
    );
    const sourced = randomUUID();
    await request("/tasks", "POST", {
      taskId: sourced,
      requestId: randomUUID(),
      capability: "verify",
      source: { assetId: version.assetId, versionId: version.versionId },
    });
    for (let i = 0; i < 150; i++) {
      detail = await request("/tasks/" + sourced);
      if (detail.status === "SUCCEEDED") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(detail.status, "SUCCEEDED");
    assert.equal(
      (await request("/diagnostics/trace/" + sourced)).source.versionId,
      version.versionId,
    );
    await request("/assets/" + version.assetId + "/trash", "POST", {});
    await request("/diagnostics/trace/" + sourced, "GET", undefined, 404);
    assert.equal((await request("/diagnostics")).snapshot.metrics.total, 0);
    facts.push({
      space,
      realWorker: true,
      realSourceAndS3: space === "account",
      health: true,
      trace: true,
      revokedTaskAndSourceFiltered: true,
      redactedReport: true,
    });
  }
  // A second real account cannot discover the first owner's diagnostic trace.
  const accessibleTask=randomUUID();
  const created=await fetch(env.origin+'/api/v2/hub/tasks',{method:'POST',headers:{Origin:env.origin,Cookie:cloudCookie,'X-CSRF-Token':csrf,'Content-Type':'application/json'},body:JSON.stringify({taskId:accessibleTask,requestId:randomUUID(),capability:'verify',input:'AUTHORIZED_ISOLATION_FIXTURE'})});
  assert.equal(created.status,200);
  const mine=await fetch(env.origin+'/api/v2/hub/diagnostics/trace/'+accessibleTask,{headers:{Origin:env.origin,Cookie:cloudCookie}});
  assert.equal(mine.status,200,'isolation target must remain accessible to its real owner');
  const mineReport=await fetch(env.origin+'/api/v2/hub/diagnostics',{headers:{Origin:env.origin,Cookie:cloudCookie}});
  assert.equal((await mineReport.json()).snapshot.metrics.total,1);
  const registration = await fetch(env.origin + "/api/v1/auth/register", {
    method: "POST",
    headers: { Origin: env.origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: randomUUID() + "@p1314.invalid",
      password: "P1314-test-only-password!",
      displayName: "Other diagnostic owner",
    }),
  });
  assert.equal(registration.status, 201);
  const other = await registration.json(),
    otherCookie = registration.headers.get("set-cookie").split(";")[0];
  const reportOther = await fetch(
    env.origin + "/api/v2/hub/diagnostics?ownerId=" + env.owner,
    { headers: { Origin: env.origin, Cookie: otherCookie } },
  );
  assert.equal(reportOther.status, 200);
  const otherData = await reportOther.json();
  assert.equal(otherData.snapshot.ownerId, other.user.id);
  assert.equal(otherData.snapshot.metrics.total, 0);
  const known = accessibleTask;
  assert.equal(
    (
      await fetch(env.origin + "/api/v2/hub/diagnostics/trace/" + known, {
        headers: { Origin: env.origin, Cookie: otherCookie },
      })
    ).status,
    404,
  );
  // Real Web channel: valid local session still cannot access any local diagnostic path.
  const webOrigin = env.webOrigin;
  const handshake = await fetch(webOrigin + "/api/v2/hub/local/session", {
    method: "POST",
    headers: {
      Origin: webOrigin,
      "X-Duli-Client": "AssetCenter",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  const webCookie = handshake.headers.get("set-cookie").split(";")[0];
  for (const path of [
    "/diagnostics",
    "/diagnostics/trace/" + known,
    "/diagnostics/check-integrity",
    "/%64iagnostics",
  ]) {
    const response = await fetch(webOrigin + "/api/v2/hub/local" + path, {
      method: path.endsWith("check-integrity") ? "POST" : "GET",
      headers: {
        Origin: webOrigin,
        Cookie: webCookie,
        "Content-Type": "application/json",
      },
      ...(path.endsWith("check-integrity") ? { body: "{}" } : {}),
    });
    assert.equal(response.status, path.includes("%") ? 404 : 403);
  }
  const authHeaders = { Origin: env.origin, Cookie: cloudCookie };
  const cloudReport = async () => {
    const r = await fetch(env.origin + "/api/v2/hub/diagnostics", {
      headers: authHeaders,
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  const inspect = JSON.parse(
    (
      await command("docker", ["inspect", env.s3.bucket], {
        windowsHide: true,
        timeout: 10000,
      })
    ).stdout,
  )[0];
  assert.ok(inspect.Config.Labels["duli.r2-s3"]);
  assert.ok(inspect.Mounts.some((m) => m.Source.includes("duli-p1314")));
  await command("docker", ["pause", env.s3.bucket], {
    windowsHide: true,
    timeout: 10000,
  });
  paused = true;
  const began = performance.now(),
    down = await cloudReport(),
    elapsed = performance.now() - began;
  assert.equal(down.checks.find((c) => c.id === "s3").state, "UNAVAILABLE");
  assert.ok(elapsed < 7000);
  await command("docker", ["unpause", env.s3.bucket], {
    windowsHide: true,
    timeout: 10000,
  });
  paused = false;
  assert.equal(
    (await cloudReport()).checks.find((c) => c.id === "s3").state,
    "OK",
  );
  // Only the isolated database instance's health identity is interrupted.
  await env.db.admin.query("ALTER ROLE cpa_app NOLOGIN");
  await env.db.admin.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='duli-diagnostics-health'",
  );
  const dbDown = await cloudReport();
  assert.equal(
    dbDown.checks.find((c) => c.id === "database").state,
    "UNAVAILABLE",
  );
  assert.ok(dbDown.snapshot);
  await env.db.admin.query("ALTER ROLE cpa_app LOGIN");
  assert.equal(
    (await cloudReport()).checks.find((c) => c.id === "database").state,
    "OK",
  );
  await env.db.admin.query("ALTER ROLE cpa_scheduler NOLOGIN");
  await env.db.admin.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='cpa_scheduler'",
  );
  const schedulerDown = await cloudReport();
  assert.equal(schedulerDown.snapshot, null);
  assert.equal(schedulerDown.snapshotCode, "SCHEDULER_UNAVAILABLE");
  await env.db.admin.query("ALTER ROLE cpa_scheduler LOGIN");
  assert.ok((await cloudReport()).snapshot);
  facts.push({
    crossUserDenied: true,
    ownerParameterCannotElevate: true,
    webLocalDenied: true,
    s3RealPauseRecovery: true,
    s3DownMs: Math.round(elapsed),
    databaseProbeFailureRecovery: true,
    schedulerFailureRecovery: true,
  });
  // Protocol fixture, not an actual KMS/KRS deployment or production-readiness claim.
  trustServer = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ mode: "TEST-CNG", publicKey: "synthetic" }));
  });
  await new Promise((r) => trustServer.listen(0, "127.0.0.1", r));
  const checks = await protectedServiceChecks({
    PROTECTED_DATABASE_URL: "configured-fixture",
    PROTECTED_KRS_URL: "http://127.0.0.1:" + trustServer.address().port,
    DULI_PROTECTED_TEST: "1",
    NODE_ENV: "test",
  });
  assert.equal(checks.find((c) => c.id === "kms").state, "NOT_ASSESSED");
  assert.equal(checks.find((c) => c.id === "krs").state, "DEGRADED");
  assert.equal(checks.find((c) => c.id === "krs").code, "TEST_KRS_REACHABLE");
  await new Promise((r) => trustServer.close(r));
  trustServer = undefined;
  const logout = await fetch(env.origin + "/api/v1/auth/logout", {
    method: "POST",
    headers: { Origin: env.origin, Cookie: cloudCookie, "X-CSRF-Token": csrf },
  });
  assert.equal(logout.status, 204);
  assert.equal(
    (
      await fetch(env.origin + "/api/v2/hub/diagnostics", {
        headers: authHeaders,
      })
    ).status,
    401,
  );
  facts.push({
    testKrsCannotTurnProductionGreen: true,
    oldDeviceSessionDenied: true,
  });
  console.log(JSON.stringify(facts));
  await writeFile(
    "work/tasks/duli-p1314/evidence/api.json",
    JSON.stringify({ root: env.root, facts }, null, 2),
  );
} finally {
  if (paused)
    await command("docker", ["unpause", env.s3.bucket], {
      windowsHide: true,
      timeout: 10000,
    }).catch(() => {});
  await env.db.admin
    .query("ALTER ROLE cpa_app LOGIN;ALTER ROLE cpa_scheduler LOGIN")
    .catch(() => {});
  trustServer?.closeAllConnections();
  await new Promise((r) => (trustServer ? trustServer.close(r) : r()));
  await desktop?.close();
  await env.close();
}
