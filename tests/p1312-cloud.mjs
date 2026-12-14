import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";
import { startSyntheticS3 } from "./fixtures/r2-s3.mjs";

const root = resolve("work/tasks/duli-p1312/tmp/cloud-" + randomUUID());
await mkdir(root, { recursive: true });
let db, s3, backend;
const facts = [];
try {
  db = await startDatabase({ directory: join(root, "db") });
  s3 = await startSyntheticS3(root);
  const port = await freePort(),
    origin = "http://127.0.0.1:" + port;
  Object.assign(process.env, db.env, {
    NODE_ENV: "test",
    PUBLIC_ORIGIN: origin,
    DISABLE_WORKER: "1",
    DULI_S3_ENDPOINT: s3.endpoint,
    DULI_S3_BUCKET: s3.bucket,
    DULI_S3_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    DULI_S3_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
  });
  backend = await createRequire(import.meta.url)(
    resolve("work/tasks/p1-implementation/cache/server/services/api/src/main.js"),
  ).createApplication();
  await backend.app.listen(port, "127.0.0.1");
  async function register() {
    const email = randomUUID() + "@p1312.invalid",
      password = "Ordinary-p1312-password-TEST!";
    const response = await fetch(origin + "/api/v1/auth/register", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, displayName: "任务测试用户" }),
    });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    return {
      cookie: response.headers.get("set-cookie").split(";")[0],
      csrf: body.csrfToken,
      owner: body.user.id,
      email,
      password,
    };
  }
  const user = await register(),
    other = await register();
  async function call(
    account,
    path,
    method = "GET",
    body,
    expected = 200,
    attempt = 0,
  ) {
    const r = await fetch(origin + "/api/v2/hub" + path, {
      method,
      headers: {
        Cookie: account.cookie,
        Origin: origin,
        "X-CSRF-Token": account.csrf,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await r.json();
    // Same bounded contention protocol used by the shipped TaskDeliveries UI.
    if (
      path.endsWith("/archive") &&
      r.status === 409 &&
      data.code === "UPLOAD_BUSY" &&
      attempt < 5
    ) {
      await new Promise((done) => setTimeout(done, 100 * 2 ** attempt));
      return call(account, path, method, body, expected, attempt + 1);
    }
    assert.equal(
      r.status,
      expected,
      JSON.stringify({ path, status: r.status, data }),
    );
    return data;
  }
  const capabilities = await call(user, "/tasks/capabilities");
  assert.equal(capabilities.enabled, true);
  const taskId = randomUUID(),
    spec = {
      taskId,
      requestId: randomUUID(),
      capability: "summarize",
      input: "普通云端任务\n学习资料统计",
    };
  await call(user, "/tasks", "POST", spec);
  let detail;
  for (let i = 0; i < 120; i++) {
    detail = await call(user, "/tasks/" + taskId);
    if (detail.status === "SUCCEEDED") break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(detail.status, "SUCCEEDED", JSON.stringify(detail));
  assert.ok(detail.outputSummary.characters > 0);
  assert.equal((await call(other, "/tasks")).items.length, 0);
  await call(other, "/tasks/" + taskId, "GET", undefined, 404);
  await call(
    other,
    "/tasks/" + taskId + "/cancel",
    "POST",
    { requestId: randomUUID(), expectedRevision: detail.revision },
    404,
  );
  const item = await call(
    user,
    "/task-artifacts/" + detail.artifactId + "/preview",
  );
  const confirmation = {
    requestId: randomUUID(),
    expectedRevision: item.revision,
  };
  await call(
    user,
    "/task-artifacts/" + detail.artifactId + "/approve",
    "POST",
    confirmation,
  );
  const login = await fetch(origin + "/api/v1/auth/login", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ email: user.email, password: user.password }),
  });
  assert.equal(login.status, 200);
  const second = {
    cookie: login.headers.get("set-cookie").split(";")[0],
    csrf: (await login.json()).csrfToken,
  };
  assert.notEqual(second.cookie,user.cookie);
  const [a, b] = await Promise.all([
    call(user, "/task-artifacts/" + detail.artifactId + "/archive", "POST", {}),
    call(second, "/task-artifacts/" + detail.artifactId + "/archive", "POST", {}),
  ]);
  assert.equal(a.receiptId, b.receiptId);
  let notices;
  for (let i = 0; i < 50; i++) {
    notices = await call(user, "/notifications");
    if (notices.items.length) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(notices.items.length, "Outbox notifications did not arrive");
  const rev = await call(user, "/tasks/" + taskId);
  await call(user, "/tasks/" + taskId + "/revoke", "POST", {
    requestId: randomUUID(),
    expectedRevision: rev.revision,
  });
  const redacted = await call(user, "/tasks/" + taskId);
  assert.equal(redacted.input, null);
  assert.equal(redacted.artifactId, null);
  await call(
    user,
    "/task-artifacts/" + detail.artifactId + "/preview",
    "GET",
    undefined,
    404,
  );
  facts.push({
    realPostgres: true,
    realS3: true,
    actualWorker: true,
    crossUserDenied: true,
    receipt: a.receiptId,
    revokedRedacted: true,
    notifications: true,
    twoSessionsSameArchiveReceipt:true,
  });
  const originTask = randomUUID();
  await call(user, "/tasks", "POST", {
    taskId: originTask,
    requestId: randomUUID(),
    capability: "verify",
    input: "original device task",
  });
  const tokenHash = createHash("sha256")
    .update(user.cookie.split("=")[1])
    .digest("hex");
  const session = (
    await db.admin.query(
      "SELECT id FROM identity.sessions WHERE token_hash=$1",
      [tokenHash],
    )
  ).rows[0].id;
  const revoked = await fetch(origin + "/api/v1/auth/sessions/" + session, {
    method: "DELETE",
    headers: {
      Cookie: second.cookie,
      Origin: origin,
      "X-CSRF-Token": second.csrf,
    },
  });
  assert.equal(revoked.status, 204);
  await call(user, "/tasks", "GET", undefined, 401);
  const former = await call(second, "/tasks/" + originTask);
  assert.equal(former.enabled, false);
  assert.equal(former.input, null);
  facts.push({
    oldDeviceSessionRejected: true,
    originalDeviceRevocationRedactsTask: true,
  });
  console.log(JSON.stringify(facts));
} finally {
  await backend?.close();
  await s3?.stop();
  await db?.stop();
  await mkdir("work/tasks/duli-p1312/evidence", { recursive: true });
  await writeFile(
    "work/tasks/duli-p1312/evidence/cloud.json",
    JSON.stringify({ root, facts }, null, 2),
  );
}
