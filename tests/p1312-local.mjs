import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { createApp } from "../apps/zhiheng/server/app.ts";

const root = resolve("work/tasks/duli-p1312/tmp/local-" + randomUUID());
await mkdir(root, { recursive: true });
const desktopToken = randomBytes(32).toString("hex");
const app = await createApp({
  dataPath: join(root, "study.db"),
  vaultKey: randomBytes(32),
  port: 0,
  desktopToken,
  taskRuntime: {
    workerPath: resolve("packages/scheduler/worker.mjs"),
    processScript: resolve("packages/scheduler/windows-process.ps1"),
  },
});
await app.listen({ port: 0, host: "127.0.0.1" });
const origin = "http://127.0.0.1:" + app.server.address().port;
let cookie;
const api = async (path, method = "GET", body) => {
  const response = await fetch(origin + "/api/v2/hub/local" + path, {
    method,
    headers: {
      Origin: origin,
      "X-Desktop-Session": desktopToken,
      "Content-Type": Buffer.isBuffer(body)
        ? "application/octet-stream"
        : "application/json",
      "X-Duli-Client": "AssetCenter",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body:
      body === undefined
        ? undefined
        : Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body),
  });
  if (response.headers.get("set-cookie"))
    cookie = response.headers.get("set-cookie").split(";")[0];
  const json = await response.json();
  assert.ok(
    response.ok,
    JSON.stringify({ path, status: response.status, json }),
  );
  return json;
};
const facts = [];
try {
  await api("/session", "POST", {});
  assert.equal((await api("/tasks/capabilities")).enabled, false);
  await api("/tasks/enable", "POST", {});
  assert.equal((await api("/tasks/capabilities")).enabled, true);
  const taskId = randomUUID().toUpperCase(),
    requestId = randomUUID();
  const spec = {
    taskId,
    requestId,
    capability: "verify",
    input: "独砺 ordinary integration",
  };
  await api("/tasks", "POST", spec);
  await api("/tasks", "POST", spec);
  const deadline = Date.now() + 25000;
  let detail;
  while (Date.now() < deadline) {
    detail = await api("/tasks/" + taskId);
    if (detail.status === "SUCCEEDED") break;
    await new Promise((done) => setTimeout(done, 200));
  }
  assert.equal(detail.status, "SUCCEEDED", JSON.stringify(detail));
  assert.ok(detail.artifactId);
  assert.equal(detail.progress, 100);
  assert.ok(detail.events.some((e) => e.kind === "TASK_STARTED"));
  assert.ok((await api("/tasks/workers")).items.length);
  const preview = await api(
    "/task-artifacts/" + detail.artifactId + "/preview",
  );
  await api("/task-artifacts/" + detail.artifactId + "/approve", "POST", {
    requestId: randomUUID(),
    expectedRevision: preview.revision,
  });
  const receipt = await api(
    "/task-artifacts/" + detail.artifactId + "/archive",
    "POST",
    {},
  );
  assert.deepEqual(
    await api("/task-artifacts/" + detail.artifactId + "/archive", "POST", {}),
    receipt,
  );
  facts.push({
    normalTask: true,
    realWorker: true,
    events: true,
    archive: receipt.receiptId,
  });
  const pausedId = randomUUID();
  await api("/tasks", "POST", {
    taskId: pausedId,
    requestId: randomUUID(),
    capability: "summarize",
    input: "法".repeat(15000),
  });
  let p = await api("/tasks/" + pausedId);
  if (p.canPause)
    await api("/tasks/" + pausedId + "/pause", "POST", {
      requestId: randomUUID(),
      expectedRevision: p.revision,
    });
  for (let i = 0; i < 70; i++) {
    p = await api("/tasks/" + pausedId);
    if (p.status === "PAUSED" || p.status === "SUCCEEDED") break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(p.status, "PAUSED", JSON.stringify(p));
  await api("/tasks/" + pausedId + "/resume", "POST", {
    requestId: randomUUID(),
    expectedRevision: p.revision,
  });
  for (let i = 0; i < 120; i++) {
    p = await api("/tasks/" + pausedId);
    if (p.status === "SUCCEEDED") break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(p.status, "SUCCEEDED", JSON.stringify(p));
  facts.push({ pauseResume: true, status: p.status });
  const bytes = Buffer.from("File based ordinary task\n借贷平衡");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const upload = await api("/imports", "POST", {
    operationId: randomUUID(),
    filename: "p1312-source.txt",
    name: "p1312-source.txt",
    size: bytes.length,
    sha256: hash,
    mime: "text/plain",
    category: "document",
    space: "private",
    sourceType: "private",
    sourceRef: "",
    rights: "private-use",
  });
  await api("/imports/" + upload.id + "/parts/1", "PUT", bytes);
  const version = await api("/imports/" + upload.id + "/finish", "POST", {});
  const fileTask = randomUUID();
  await api("/tasks", "POST", {
    taskId: fileTask,
    requestId: randomUUID(),
    capability: "verify",
    source: { assetId: version.assetId, versionId: version.versionId },
  });
  let f;
  for (let i = 0; i < 80; i++) {
    f = await api("/tasks/" + fileTask);
    if (f.status === "SUCCEEDED") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(f.status, "SUCCEEDED", JSON.stringify(f));
  assert.equal(f.resultHash, hash);
  assert.equal(f.source.versionId, version.versionId);
  const rev = await api("/tasks/" + fileTask);
  await api("/tasks/" + fileTask + "/revoke", "POST", {
    requestId: randomUUID(),
    expectedRevision: rev.revision,
  });
  const denied = await fetch(
    origin + "/api/v2/hub/local/tasks/" + fileTask + "/pause",
    {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Desktop-Session": desktopToken,
        Cookie: cookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requestId: randomUUID(),
        expectedRevision: (await api("/tasks/" + fileTask)).revision,
      }),
    },
  );
  assert.equal(denied.status, 409);
  facts.push({
    localFileActualBytes: true,
    sha256Matches: true,
    revokedControlDenied: true,
  });
  console.log(JSON.stringify(facts));
} finally {
  await app.close();
  await mkdir("work/tasks/duli-p1312/evidence", { recursive: true });
  await writeFile(
    "work/tasks/duli-p1312/evidence/local.json",
    JSON.stringify({ root, facts }, null, 2),
  );
}
