// Run: node --import tsx tests/p1312-retry-races.mjs
// This exercises taskApi and LocalHub's actual Scheduler against isolated SQLite.
// FAILED/EXPIRED, revoked task grants, and UNKNOWN effects are explicit database
// fixtures. They are not evidence of an actual worker crash or external effect.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { taskApi } from "../packages/scheduler/src/task-api.ts";
import { ordinaryRetryId } from "../packages/scheduler/ordinary-host.mjs";

const runId = randomUUID();
const runRoot = resolve("work/tasks/duli-p1312/tmp", `retry-races-${runId}`);
const evidencePath = resolve(
  "work/tasks/duli-p1312/evidence",
  `retry-races-${runId}.json`,
);
await mkdir(runRoot, { recursive: true });
await mkdir(join(runRoot, "hub"), { recursive: true });
await mkdir(resolve("work/tasks/duli-p1312/evidence"), { recursive: true });

const report = {
  runId,
  sqlite: join(runRoot, "hub", "hub.db"),
  fixtureNotice:
    "FAILED/EXPIRED, task-grant revocation and UNKNOWN effect are synthetic DB fixtures; no crash or external operation was performed.",
  execution:
    "Actual LocalHub scheduler and taskApi; no worker processes started.",
  cases: [],
};
let hub;
function mark(name, details = {}) {
  report.cases.push({ name, status: "passed", ...details });
  console.log(`PASS ${name}`);
}

try {
  hub = new LocalHub(join(runRoot, "hub"), randomBytes(32));
  const identity = (
    await hub.call({
      trustedScheduler: true,
      method: "GET",
      url: "/internal-scheduler-identity",
    })
  ).json;
  const owner = identity.authority;
  await hub.call({
    trustedScheduler: true,
    generation: identity.generation,
    method: "POST",
    url: "/internal-scheduler",
    json: { op: "events:ready", args: [owner] },
  });
  // TypeScript private members are accessed only to reuse this LocalHub's real
  // engine and isolated database; no replacement scheduler/store is created.
  const engine = hub.enableScheduler();
  const db = hub.db;
  assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 7);
  const context = {
    owner,
    space: "local",
    platform: "desktop",
    enabled: true,
    engine: async () => engine,
    // Keep cloned tasks queued so these tests isolate the retry transaction.
    start: () => {},
    readSource: async (assetId, versionId) => {
      const stamp = await engine.center.sourceStamp(owner, assetId, versionId);
      const response = await hub.call({
        method: "GET",
        url: `/versions/${versionId}/read?part=1`,
      });
      const bytes = response.bytes;
      assert.ok(Buffer.isBuffer(bytes));
      return {
        input: bytes.toString("utf8"),
        source: { assetId, versionId, stamp },
      };
    },
  };
  const call = (method, path, body) =>
    taskApi(context, method, path, new URLSearchParams(), body);
  const retry = (taskId, revision, requestId) =>
    call("POST", `/${taskId}/retry`, {
      requestId,
      expectedRevision: revision,
    });
  const taskCount = (id) =>
    Number(
      db.prepare("SELECT count(*) n FROM sched_tasks WHERE id=?").get(id).n,
    );
  const commandCount = (requestId) =>
    Number(
      db
        .prepare(
          "SELECT count(*) n FROM sched_commands WHERE owner_id=? AND kind='retry' AND command_key=?",
        )
        .get(owner, requestId).n,
    );
  async function terminalFixture(status, source) {
    const taskId = randomUUID();
    const body = {
      taskId,
      requestId: randomUUID(),
      capability: "verify",
      ...(source ? { source } : { input: `synthetic retry fixture ${taskId}` }),
    };
    assert.deepEqual(await call("POST", "/", body), { taskId });
    const changed = db
      .prepare("UPDATE sched_tasks SET status=? WHERE id=? AND status='QUEUED'")
      .run(status, taskId);
    assert.equal(Number(changed.changes), 1);
    const detail = await engine.center.detail(owner, taskId);
    assert.equal(detail.status, status);
    return { taskId, revision: detail.revision };
  }
  async function specFor(fixture, requestId) {
    const newId = ordinaryRetryId(owner, fixture.taskId, requestId);
    const spec = await engine.center.retryInput(
      owner,
      fixture.taskId,
      fixture.revision,
      requestId,
      newId,
    );
    return { newId, spec };
  }
  function enqueueSpec(fixture, requestId, newId, spec) {
    return engine.enqueue(
      owner,
      newId,
      spec.capability,
      spec.input,
      0,
      3600000,
      requestId,
      undefined,
      spec.source,
      { taskId: fixture.taskId, revision: fixture.revision, requestId },
    );
  }
  function assertNoClone(newId, requestId) {
    assert.equal(
      taskCount(newId),
      0,
      "rejected operation must not create a task",
    );
    assert.equal(
      commandCount(requestId),
      0,
      "rejected operation must not record a retry receipt",
    );
  }
  async function importText(text, asset) {
    const bytes = Buffer.from(text, "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const spec = {
      operationId: randomUUID(),
      filename: "retry-source.txt",
      name: "retry-source.txt",
      size: bytes.length,
      sha256,
      mime: "text/plain",
      category: "document",
      space: "private",
      sourceType: "private",
      sourceRef: "",
      rights: "private-use",
      ...(asset
        ? { assetId: asset.assetId, expectedRevision: asset.revision }
        : {}),
    };
    const upload = (
      await hub.call({ method: "POST", url: "/imports", json: spec })
    ).json;
    await hub.call({
      method: "PUT",
      url: `/imports/${upload.id}/parts/1`,
      bytes,
    });
    const result = (
      await hub.call({
        method: "POST",
        url: `/imports/${upload.id}/finish`,
        json: {},
      })
    ).json;
    assert.equal(result.state, "ACTIVE");
    return {
      assetId: result.assetId,
      versionId: result.versionId,
      revision: asset ? asset.revision + 1 : 1,
    };
  }
  function unknownEffect(taskId) {
    db.prepare(
      `INSERT INTO sched_effects
       (effect_key,owner_id,task_id,execution_id,provider,business_root,witness_id,payload_hash,state,updated_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      randomBytes(32).toString("hex"),
      owner,
      taskId,
      randomUUID(),
      "synthetic-provider",
      randomUUID(),
      randomUUID(),
      randomBytes(32).toString("hex"),
      "UNKNOWN",
      Date.now(),
    );
  }

  for (const status of ["FAILED", "EXPIRED"]) {
    const fixture = await terminalFixture(status);
    const requestId = randomUUID();
    const [first, firstConcurrentReplay] = await Promise.all([
      retry(fixture.taskId, fixture.revision, requestId),
      retry(fixture.taskId, fixture.revision, requestId),
    ]);
    const replay = await retry(fixture.taskId, fixture.revision, requestId);
    const parallel = await Promise.all([
      retry(fixture.taskId, fixture.revision, requestId),
      retry(fixture.taskId, fixture.revision, requestId),
    ]);
    assert.equal(
      first.taskId,
      ordinaryRetryId(owner, fixture.taskId, requestId),
    );
    assert.deepEqual(firstConcurrentReplay, first);
    assert.deepEqual(replay, first);
    assert.deepEqual(parallel, [first, first]);
    assert.equal(taskCount(first.taskId), 1);
    assert.equal(commandCount(requestId), 1);
    mark(`same-request-idempotency-${status.toLowerCase()}`, {
      original: fixture.taskId,
      clone: first.taskId,
    });
  }

  {
    const fixture = await terminalFixture("FAILED");
    const original = await engine.center.detail(owner, fixture.taskId);
    assert.equal(typeof original.input, "string");
    const conflictRequest = randomUUID();
    const occupiedId = ordinaryRetryId(owner, fixture.taskId, conflictRequest);
    const ordinaryRequest = randomUUID();
    assert.deepEqual(
      await call("POST", "/", {
        taskId: occupiedId,
        requestId: ordinaryRequest,
        capability: original.capability,
        input: original.input,
      }),
      { taskId: occupiedId },
    );
    const occupiedBefore = db
      .prepare(
        "SELECT status,revision,request_hash FROM sched_tasks WHERE id=?",
      )
      .get(occupiedId);
    await assert.rejects(
      retry(fixture.taskId, fixture.revision, conflictRequest),
      (error) =>
        error instanceof Error && error.message === "RETRY_TARGET_CONFLICT",
    );
    const afterConflict = await engine.center.detail(owner, fixture.taskId);
    assert.equal(afterConflict.status, "FAILED");
    assert.equal(afterConflict.revision, fixture.revision);
    assert.equal(afterConflict.events.length, original.events.length);
    assert.equal(commandCount(conflictRequest), 0);
    assert.equal(taskCount(occupiedId), 1);
    assert.deepEqual(
      db
        .prepare(
          "SELECT status,revision,request_hash FROM sched_tasks WHERE id=?",
        )
        .get(occupiedId),
      occupiedBefore,
    );
    const nextRequest = randomUUID();
    const nextId = ordinaryRetryId(owner, fixture.taskId, nextRequest);
    assert.notEqual(nextId, occupiedId);
    assert.deepEqual(
      await retry(fixture.taskId, fixture.revision, nextRequest),
      {
        taskId: nextId,
      },
    );
    const afterSuccess = await engine.center.detail(owner, fixture.taskId);
    const clone = await engine.center.detail(owner, nextId);
    assert.equal(afterSuccess.revision, fixture.revision + 1);
    assert.equal(
      afterSuccess.events.filter((event) => event.kind === "TASK_RETRYING")
        .length,
      1,
    );
    assert.equal(clone.capability, original.capability);
    assert.equal(clone.input, original.input);
    assert.equal(taskCount(nextId), 1);
    assert.equal(commandCount(nextRequest), 1);
    assert.equal(commandCount(conflictRequest), 0);
    mark("preoccupied-retry-target-conflict", {
      rejected: "RETRY_TARGET_CONFLICT",
      originalRevisionBefore: fixture.revision,
      originalRevisionAfterConflict: afterConflict.revision,
      originalRevisionAfterNewRetry: afterSuccess.revision,
      conflictRetryReceipts: 0,
      ordinaryTarget: occupiedId,
      newRetryTarget: nextId,
    });
  }

  {
    const fixture = await terminalFixture("FAILED");
    const requests = [randomUUID(), randomUUID()];
    const actual = engine.center.retryInput;
    let arrived = 0;
    let release;
    let failGate;
    const bothRead = new Promise((resolveGate, rejectGate) => {
      release = resolveGate;
      failGate = rejectGate;
    });
    const gateTimer = setTimeout(
      () => failGate(Error("RETRY_BARRIER_TIMEOUT")),
      5000,
    );
    engine.center.retryInput = async function (...args) {
      const spec = await actual.apply(this, args);
      if (args[1] === fixture.taskId && args[2] === fixture.revision) {
        if (++arrived === 2) release();
        await bothRead;
      }
      return spec;
    };
    let outcomes;
    try {
      outcomes = await Promise.allSettled(
        requests.map((requestId) =>
          retry(fixture.taskId, fixture.revision, requestId),
        ),
      );
    } finally {
      clearTimeout(gateTimer);
      engine.center.retryInput = actual;
    }
    assert.equal(
      arrived,
      2,
      "both contenders must read the same original revision before enqueue",
    );
    const succeeded = outcomes.filter(
      (outcome) => outcome.status === "fulfilled",
    );
    const rejected = outcomes.filter(
      (outcome) => outcome.status === "rejected",
    );
    assert.equal(succeeded.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0].reason), /REVISION_CONFLICT/);
    const cloneIds = requests.map((requestId) =>
      ordinaryRetryId(owner, fixture.taskId, requestId),
    );
    assert.equal(
      cloneIds.reduce((count, id) => count + taskCount(id), 0),
      1,
    );
    assert.equal(
      requests.reduce((count, id) => count + commandCount(id), 0),
      1,
    );
    mark("competing-requests-one-clone", {
      bothReadBeforeEnqueue: true,
      rejected: "REVISION_CONFLICT",
    });
  }

  {
    const fixture = await terminalFixture("FAILED");
    const requestId = randomUUID();
    const { newId, spec } = await specFor(fixture, requestId);
    // The current public grantTask API does not revoke FAILED/EXPIRED tasks.
    // Change only this isolated fixture to represent an already-revoked grant.
    assert.equal(
      Number(
        db
          .prepare(
            "UPDATE sched_tasks SET enabled=0,grant_rev=grant_rev+1 WHERE id=?",
          )
          .run(fixture.taskId).changes,
      ),
      1,
    );
    await assert.rejects(
      enqueueSpec(fixture, requestId, newId, spec),
      /REVOKED/,
    );
    assertNoClone(newId, requestId);
    mark("grant-revoked-after-retry-spec", {
      revocation: "synthetic SQLite fixture",
      rejected: "REVOKED",
    });
  }

  for (const mode of ["trash", "new-version"]) {
    const asset = await importText(`普通来源文本 ${mode} ${randomUUID()}`);
    const fixture = await terminalFixture("FAILED", {
      assetId: asset.assetId,
      versionId: asset.versionId,
    });
    const requestId = randomUUID();
    const { newId, spec } = await specFor(fixture, requestId);
    if (mode === "trash") {
      await hub.call({
        method: "POST",
        url: `/assets/${asset.assetId}/trash`,
        json: {},
      });
    } else {
      const replacement = await importText(`新版本文本 ${randomUUID()}`, asset);
      assert.equal(replacement.assetId, asset.assetId);
      assert.notEqual(replacement.versionId, asset.versionId);
    }
    await assert.rejects(
      enqueueSpec(fixture, requestId, newId, spec),
      /SOURCE_PERMISSION_CHANGED/,
    );
    assertNoClone(newId, requestId);
    await assert.rejects(
      retry(fixture.taskId, fixture.revision, requestId),
      /REVOKED/,
    );
    mark(`source-${mode}-after-retry-spec`, {
      assetChange: "real LocalHub asset operation",
      rejected: "SOURCE_PERMISSION_CHANGED",
    });
  }

  {
    const fixture = await terminalFixture("EXPIRED");
    const requestId = randomUUID();
    const newId = ordinaryRetryId(owner, fixture.taskId, requestId);
    unknownEffect(fixture.taskId);
    await assert.rejects(
      retry(fixture.taskId, fixture.revision, requestId),
      /EFFECT_UNRESOLVED/,
    );
    assertNoClone(newId, requestId);
    mark("unknown-effect-denied-before-spec", {
      effect: "synthetic UNKNOWN SQLite fixture",
    });
  }
  {
    const fixture = await terminalFixture("FAILED");
    const requestId = randomUUID();
    const { newId, spec } = await specFor(fixture, requestId);
    unknownEffect(fixture.taskId);
    await assert.rejects(
      enqueueSpec(fixture, requestId, newId, spec),
      /EFFECT_UNRESOLVED/,
    );
    assertNoClone(newId, requestId);
    mark("unknown-effect-after-retry-spec", {
      effect: "synthetic UNKNOWN SQLite fixture",
    });
  }
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.failure = String(error?.stack ?? error);
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  if (hub) await hub.close();
  await writeFile(evidencePath, JSON.stringify(report, null, 2));
  console.log(`Evidence: ${evidencePath}`);
}
