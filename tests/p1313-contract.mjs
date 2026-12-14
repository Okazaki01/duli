import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { createApp } from "../apps/zhiheng/server/app.ts";
import { startTaskEnvironment } from "./fixtures/p1312-environment.mjs";

// Independent real databases, S3 and child processes from the proven environment fixture.
const env = await startTaskEnvironment("work/tasks/duli-p1313");
let desktop;
const facts = [];
try {
  const token = randomBytes(32).toString("hex");
  desktop = await createApp({
    dataPath: join(env.root, "p1313-local/study.db"),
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
  const csrf = (await login.json()).csrfToken;
  const cloudCookie = login.headers.get("set-cookie").split(";")[0];
  for (const scope of ["local", "account"]) {
    let cookie = scope === "local" ? "" : cloudCookie;
    const origin = scope === "local" ? local : env.origin;
    const prefix = scope === "local" ? "/api/v2/hub/local" : "/api/v2/hub";
    async function api(path, method = "GET", body, attempt = 0) {
      const response = await fetch(origin + prefix + path, {
        method,
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "X-Duli-Client": "AssetCenter",
          Cookie: cookie,
          ...(scope === "local"
            ? { "X-Desktop-Session": token }
            : { "X-CSRF-Token": csrf }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.headers.get("set-cookie"))
        cookie = response.headers.get("set-cookie").split(";")[0];
      const data = await response.json();
      if (
        response.status === 409 &&
        data.code === "UPLOAD_BUSY" &&
        attempt < 5
      ) {
        await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
        return api(path, method, body, attempt + 1);
      }
      assert.ok(
        response.ok,
        JSON.stringify({ scope, path, status: response.status, data }),
      );
      return data;
    }
    if (scope === "local") {
      await api("/session", "POST", {});
      await api("/tasks/enable", "POST", {});
    }
    const items = [];
    for (let n = 0; n < 3; n++) {
      const id = randomUUID();
      await api("/tasks", "POST", {
        taskId: id,
        requestId: randomUUID(),
        capability: "verify",
        input: `P1313 ${scope} ${n}`,
      });
      let detail;
      for (let i = 0; i < 120; i++) {
        detail = await api("/tasks/" + id);
        if (detail.status === "SUCCEEDED") break;
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.equal(detail.status, "SUCCEEDED");
      assert.equal(detail.deliveryState, "PENDING");
      assert.ok(detail.executionCount >= 1);
      assert.equal(detail.executionHistory[0].status, "SUCCEEDED");
      assert.ok(
        detail.executionHistory[0].endedAt >=
          detail.executionHistory[0].startedAt,
      );
      assert.ok(detail.executionHistory[0].durationMs >= 0);
      assert.equal(detail.retryCount, 0);
      assert.ok(
        detail.approvals.some((x) => x.kind === "TASK_WAITING_APPROVAL"),
      );
      items.push(detail);
    }
    assert.equal((await api("/tasks?status=WAITING_APPROVAL")).items.length, 3);
    const rejected = items[0],
      archived = items[1],
      revoked = items[2];
    for (const [item, action] of [
      [rejected, "reject"],
      [archived, "approve"],
    ]) {
      const preview = await api(
        "/task-artifacts/" + item.artifactId + "/preview",
      );
      await api("/task-artifacts/" + item.artifactId + "/" + action, "POST", {
        requestId: randomUUID(),
        expectedRevision: preview.revision,
      });
    }
    assert.equal(
      (await api("/tasks/" + archived.taskId)).deliveryState,
      "APPROVED",
    );
    assert.ok(
      !(await api("/tasks?status=WAITING_APPROVAL")).items.some(
        (x) => x.taskId === archived.taskId,
      ),
    );
    // Fault injection changes only the isolated test authority's approval expiration.
    if (scope === "local") {
      const db = new DatabaseSync(join(env.root, "p1313-local/hub/hub.db"));
      try {
        db.exec("PRAGMA busy_timeout=4000");
        db.prepare(
          "UPDATE sched_artifacts SET approval_until=0 WHERE id=?",
        ).run(archived.artifactId);
      } finally {
        db.close();
      }
    } else
      await env.db.admin.query(
        "UPDATE hub.sched_artifacts SET approval_until=0 WHERE id=$1",
        [archived.artifactId],
      );
    assert.equal(
      (await api("/tasks/" + archived.taskId)).deliveryState,
      "PENDING",
    );
    assert.ok(
      (await api("/tasks?status=WAITING_APPROVAL")).items.some(
        (x) => x.taskId === archived.taskId,
      ),
    );
    if (scope === "account") {
      const secondLogin = await fetch(env.origin + "/api/v1/auth/login", {
        method: "POST",
        headers: { Origin: env.origin, "Content-Type": "application/json" },
        body: JSON.stringify({ email: env.email, password: env.password }),
      });
      assert.equal(secondLogin.status, 200);
      const otherCsrf = (await secondLogin.json()).csrfToken;
      const otherCookie = secondLogin.headers.get("set-cookie").split(";")[0];
      const preview = await api(
        "/task-artifacts/" + archived.artifactId + "/preview",
      );
      const approved = await fetch(
        env.origin +
          "/api/v2/hub/task-artifacts/" +
          archived.artifactId +
          "/approve",
        {
          method: "POST",
          headers: {
            Origin: env.origin,
            "Content-Type": "application/json",
            Cookie: otherCookie,
            "X-CSRF-Token": otherCsrf,
          },
          body: JSON.stringify({
            requestId: randomUUID(),
            expectedRevision: preview.revision,
          }),
        },
      );
      assert.equal(approved.status, 200);
      assert.equal(
        (await api("/tasks/" + archived.taskId)).deliveryState,
        "APPROVED",
      );
      const logout = await fetch(env.origin + "/api/v1/auth/logout", {
        method: "POST",
        headers: {
          Origin: env.origin,
          Cookie: otherCookie,
          "X-CSRF-Token": otherCsrf,
        },
      });
      assert.equal(logout.status, 204);
      assert.equal(
        (await api("/tasks/" + archived.taskId)).deliveryState,
        "PENDING",
      );
    }
    const renew = await api(
      "/task-artifacts/" + archived.artifactId + "/preview",
    );
    await api("/task-artifacts/" + archived.artifactId + "/approve", "POST", {
      requestId: randomUUID(),
      expectedRevision: renew.revision,
    });
    assert.equal(
      (await api("/tasks/" + archived.taskId)).deliveryState,
      "APPROVED",
    );
    const receipt = await api(
      "/task-artifacts/" + archived.artifactId + "/archive",
      "POST",
      {},
    );
    const saved = await api("/tasks/" + archived.taskId);
    assert.equal(saved.deliveryState, "ARCHIVED");
    assert.equal(saved.archive.receiptId, receipt.receiptId);
    assert.ok(saved.archive.assetId && saved.archive.versionId);
    assert.ok(saved.approvals.some((x) => x.kind === "TASK_APPROVED"));
    const no = await api("/tasks/" + rejected.taskId);
    assert.equal(no.deliveryState, "REJECTED");
    assert.ok(no.approvals.some((x) => x.kind === "TASK_REJECTED"));
    assert.equal((await api("/tasks?status=WAITING_APPROVAL")).items.length, 1);
    const current = await api("/tasks/" + revoked.taskId);
    await api("/tasks/" + revoked.taskId + "/revoke", "POST", {
      requestId: randomUUID(),
      expectedRevision: current.revision,
    });
    for (const id of [revoked.taskId, archived.taskId]) {
      if (id === archived.taskId) {
        const d = await api("/tasks/" + id);
        await api("/tasks/" + id + "/revoke", "POST", {
          requestId: randomUUID(),
          expectedRevision: d.revision,
        });
      }
      const hidden = await api("/tasks/" + id);
      assert.equal(hidden.deliveryState, "NONE");
      assert.deepEqual(hidden.executionHistory, []);
      assert.deepEqual(hidden.approvals, []);
      assert.equal(hidden.executionCount, 0);
      assert.equal(hidden.retryCount, 0);
      assert.equal(hidden.archive, null);
    }
    assert.deepEqual((await api("/tasks?status=WAITING_APPROVAL")).items, []);
    facts.push({
      scope,
      realWorker: true,
      actualExecutionTimes: true,
      approvalBeforeArchive: true,
      expiredApprovalReturnsToPending: true,
      approvalDeviceRevocation:
        scope === "account" ? "verified" : "not-applicable",
      pendingApprovalFilter: true,
      rejection: true,
      archiveReceipt: true,
      revokedMetadataRedacted: true,
    });
  }
  console.log(JSON.stringify({ facts }));
  await writeFile(
    "work/tasks/duli-p1313/evidence/contract.json",
    JSON.stringify({ root: env.root, facts }, null, 2),
  );
} finally {
  await desktop?.close();
  await env.close();
}
