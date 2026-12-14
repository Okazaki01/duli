// Real local SQLite, encrypted asset storage, and a separate Worker process.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { fork } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { artifactContent } from "../packages/scheduler/src/consistency-schema.ts";

const directory = resolve("work/tasks/duli-p1311/tmp/intake-" + randomUUID());
await mkdir(directory, { recursive: true });
const hub = new LocalHub(directory, randomBytes(32));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const call = async (method, url, json, bytes) =>
  (await hub.call({ method, url, json, bytes })).json;
const identity = (
  await hub.call({
    trustedScheduler: true,
    method: "GET",
    url: "/internal-scheduler-identity",
  })
).json;
const owner = identity.authority;
const invoke = async (op, ...args) =>
  (
    await hub.call({
      trustedScheduler: true,
      generation: identity.generation,
      method: "POST",
      url: "/internal-scheduler",
      json: { op, args },
    })
  ).json;
await invoke("consistency:ready", owner);
const db = new DatabaseSync(join(directory, "hub.db"));
db.exec("PRAGMA busy_timeout=4000");
const pending = new Map();
const env = Object.fromEntries(
  ["SystemRoot", "WINDIR", "TEMP", "TMP"]
    .filter((key) => process.env[key])
    .map((key) => [key, process.env[key]]),
);
const worker = fork(resolve("tests/p137-worker.mjs"), [], {
  env,
  execArgv: ["--import", "tsx"],
  stdio: ["ignore", "ignore", "pipe", "ipc"],
  windowsHide: true,
});
worker.stderr.on("data", () => {});
worker.on("message", async (message) => {
  if (message.type === "request") {
    try {
      const value = await invoke(message.method, ...message.args);
      if (worker.connected)
        worker.send({ type: "response", id: message.id, value });
    } catch (error) {
      if (worker.connected)
        worker.send({
          type: "response",
          id: message.id,
          error: String(error.message || error),
        });
    }
  } else if (message.type === "answer") {
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timer);
    message.error
      ? item.reject(Error(message.error))
      : item.resolve(message.value);
  }
});
const exited = new Promise((done) => worker.once("exit", done));
function command(name, args = {}) {
  const id = randomUUID();
  return new Promise((resolveCommand, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Error("WORKER_TIMEOUT"));
    }, 20000);
    pending.set(id, { resolve: resolveCommand, reject, timer });
    worker.send({ type: "command", id, command: name, args });
  });
}

try {
  const workerId = randomUUID();
  const secret = await invoke("authorize", workerId, owner, ["verify"]);
  const identityResult = await command("init", { workerId, secret });
  assert.notEqual(identityResult.pid, process.pid);
  await command("register");
  const task = randomUUID();
  await invoke("enqueue", owner, task, "verify", "synthetic intake validation");
  const ticket = await command("claim", { requestId: randomUUID() });
  assert.equal(ticket.taskId, task);
  const result = digest("synthetic intake validation");
  await command("complete", { ticket, result });
  const candidate = db
    .prepare("SELECT id FROM sched_artifacts WHERE task_id=?")
    .get(task).id;
  const bytes = Buffer.from(artifactContent(result));

  async function ordinaryImport() {
    const spec = {
      operationId: randomUUID(),
      filename: "existing.txt",
      size: bytes.length,
      sha256: digest(bytes),
      mime: "text/plain",
      name: "synthetic existing",
      category: "document",
      sourceType: "private",
    };
    const upload = await call("POST", "/imports", spec);
    await call("PUT", `/imports/${upload.id}/parts/1`, undefined, bytes);
    return call("POST", `/imports/${upload.id}/finish`, {});
  }
  const first = await ordinaryImport();
  const second = await ordinaryImport();
  assert.equal(second.duplicate, true);
  const oldObject = db
    .prepare("SELECT object_id FROM versions WHERE id=?")
    .get(first.versionId).object_id;
  assert.equal(
    db
      .prepare("SELECT object_id FROM versions WHERE id=?")
      .get(second.versionId).object_id,
    oldObject,
  );
  console.log("PASS ordinary imports preserve existing deduplication");

  await call("POST", `/task-artifacts/${candidate}/approve`, {
    requestId: randomUUID(),
    expectedRevision: 0,
  });
  db.exec(
    "CREATE TRIGGER p1311_intake_fault BEFORE INSERT ON sched_archives BEGIN SELECT RAISE(ABORT,'P1311_INTAKE_FAULT'); END",
  );
  await assert.rejects(
    call("POST", `/task-artifacts/${candidate}/archive`, {}),
    /P1311_INTAKE_FAULT/,
  );
  const uploadId = db
    .prepare("SELECT upload_id FROM sched_artifacts WHERE id=?")
    .get(candidate).upload_id;
  assert.ok(uploadId);
  db.exec("DROP TRIGGER p1311_intake_fault");

  // Simulate persisted metadata corruption after upload but before retry.
  db.prepare(
    "UPDATE imports SET spec=json_set(spec,'$.mime','image/png') WHERE id=?",
  ).run(uploadId);
  await assert.rejects(
    call("POST", `/task-artifacts/${candidate}/archive`, {}),
    (error) => error.code === "DELIVERY_QUARANTINED",
  );
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM sched_archives WHERE artifact_id=?")
      .get(candidate).n,
    0,
  );
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM assets WHERE source_ref=?")
      .get("duli-artifact:" + candidate).n,
    0,
  );
  console.log("PASS invalid candidate MIME cannot create an archive receipt");

  db.prepare(
    "UPDATE imports SET spec=json_set(spec,'$.mime','text/plain') WHERE id=?",
  ).run(uploadId);
  const receipt = await call(
    "POST",
    `/task-artifacts/${candidate}/archive`,
    {},
  );
  assert.ok(receipt.receiptId);
  const stored = db
    .prepare("SELECT object_id,sha256,state FROM versions WHERE id=?")
    .get(receipt.versionId);
  assert.equal(stored.object_id, uploadId);
  assert.notEqual(stored.object_id, oldObject);
  assert.equal(stored.sha256, digest(bytes));
  assert.equal(stored.state, "ACTIVE");
  const downloaded = await hub.call({
    method: "GET",
    url: `/versions/${receipt.versionId}/read?part=1`,
  });
  assert.deepEqual(downloaded.bytes, bytes);
  assert.deepEqual(
    await call("POST", `/task-artifacts/${candidate}/archive`, {}),
    receipt,
  );
  console.log(
    "PASS candidate archive uses verified object, downloads intact and repeats idempotently",
  );
} finally {
  if (worker.connected) worker.disconnect();
  await exited;
  db.close();
  await hub.close();
}
