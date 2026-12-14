import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import {
  collectDiagnosticReport,
  protectedServiceChecks,
} from "../packages/scheduler/src/diagnostic-report.ts";
const root = resolve("work/tasks/duli-p1314/tmp/read-model-" + randomUUID());
await mkdir(root, { recursive: true });
const hub = new LocalHub(root, randomBytes(32));
const facts = [];
try {
  const identity = (
    await hub.call({
      trustedScheduler: true,
      method: "GET",
      url: "/internal-scheduler-identity",
    })
  ).json;
  await hub.call({
    trustedScheduler: true,
    generation: identity.generation,
    method: "POST",
    url: "/internal-scheduler",
    json: { op: "events:ready", args: [identity.authority] },
  });
  // Only this synthetic instance: freeze dispatch while injecting diagnostic metadata faults.
  await hub.stopEvents?.();
  hub.stopEvents = undefined;
  clearInterval(hub.schedulerTimer);
  await hub.schedulerTick;
  const engine = hub.scheduler,
    db = hub.db,
    owner = identity.authority,
    gen = identity.generation;
  const empty = await engine.observability.snapshot(owner);
  assert.equal(empty.metrics.total, 0);
  assert.equal(empty.metrics.successRate, null);
  const ids = [];
  for (let i = 0; i < 128; i++) {
    const id = randomUUID();
    await engine.enqueue(
      owner,
      id,
      "verify",
      "DO_NOT_EXPORT_PRIVATE_INPUT_" + i,
    );
    ids.push(id);
  }
  const now = Date.now(),
    workers = [randomUUID(), randomUUID()];
  db.exec("BEGIN IMMEDIATE");
  for (const worker of workers)
    db.prepare(
      "INSERT INTO sched_workers(id,owner_id,caps,auth_rev,enabled,session_hash,session_gen,heartbeat_until,last_beat) VALUES(?,?,?,1,1,?,?,?,?)",
    ).run(worker, owner, '["verify"]', worker, gen, now + 60000, now);
  for (let i = 0; i < 2; i++) {
    const execution = randomUUID();
    db.prepare(
      "INSERT INTO sched_executions(id,task_id,worker_id,epoch,attempt,generation,auth_rev,grant_rev,session_hash,token_hash,status,started_ms,lease_until) VALUES(?,?,?,1,1,?,1,1,?,?,'ACTIVE',?,?)",
    ).run(
      execution,
      ids[i],
      workers[i],
      gen,
      workers[i],
      "NEVER_EXPORT_TOKEN",
      now - 1000,
      i ? now - 1 : now + 60000,
    );
    db.prepare(
      "UPDATE sched_tasks SET status='RUNNING',current_id=?,epoch=1,attempt=1 WHERE id=?",
    ).run(execution, ids[i]);
  }
  for (let i = 2; i < 5; i++) {
    const execution = randomUUID();
    db.prepare(
      "INSERT INTO sched_executions(id,task_id,worker_id,epoch,attempt,generation,auth_rev,grant_rev,session_hash,token_hash,status,started_ms,lease_until,ended_ms) VALUES(?,?,?,1,1,?,1,1,?,?,'SUCCEEDED',?,?,?)",
    ).run(
      execution,
      ids[i],
      workers[0],
      gen,
      workers[0],
      "NEVER_EXPORT_TOKEN",
      now - 1000,
      now + 60000,
      now - 1000 + (i - 1) * 100,
    );
    db.prepare(
      "UPDATE sched_tasks SET status='SUCCEEDED',current_id=?,epoch=1,attempt=1 WHERE id=?",
    ).run(execution, ids[i]);
  }
  db.prepare("UPDATE sched_tasks SET status='FAILED' WHERE id=?").run(ids[5]);
  db.prepare("UPDATE sched_tasks SET status='EXPIRED' WHERE id=?").run(ids[6]);
  db.prepare("UPDATE sched_tasks SET status='CANCELLED' WHERE id=?").run(
    ids[7],
  );
  db.prepare("UPDATE sched_tasks SET status='PAUSED' WHERE id=?").run(ids[8]);
  for (let i = 0; i < 110; i++) {
    db.prepare(
      "INSERT INTO sched_effects(effect_key,owner_id,task_id,execution_id,provider,business_root,witness_id,payload_hash,state,updated_ms,operation_id,receipt) VALUES(?,?,?,?,?,?,?,?,'UNKNOWN',?,?,?)",
    ).run(
      randomUUID(),
      owner,
      ids[9],
      randomUUID(),
      "DO_NOT_EXPORT_PROVIDER",
      "fixture",
      "fixture",
      "DO_NOT_EXPORT_HASH",
      now,
      "DO_NOT_EXPORT_OP_" + i,
      "DO_NOT_EXPORT_RECEIPT",
    );
    db.prepare(
      "INSERT INTO sched_security_audit VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      randomUUID(),
      i + 1,
      owner,
      ids[9],
      "test",
      "DO_NOT_EXPORT_SUBJECT",
      "TOOL_DENIED",
      "DENY",
      "BAD_REQUEST_SECRET/value",
      randomUUID(),
      now,
      "fixture",
      "fixture",
    );
  }
  db.prepare(
    "UPDATE sched_security_head SET seq=110,last_hash='fixture' WHERE singleton=1",
  ).run();
  const event = db
    .prepare("SELECT event_id FROM sched_bus_events WHERE task_id=? LIMIT 1")
    .get(ids[9]);
  db.prepare(
    "UPDATE sched_bus_deliveries SET state='DEAD',attempts=3 WHERE event_id=?",
  ).run(event.event_id);
  db.exec("COMMIT");
  const snapshot = await engine.observability.snapshot(owner);
  assert.equal(snapshot.metrics.total, 128);
  assert.equal(snapshot.metrics.running, 2);
  assert.equal(snapshot.metrics.succeeded, 3);
  assert.equal(snapshot.metrics.failed, 2);
  assert.equal(snapshot.metrics.successRate, 3 / 5);
  assert.equal(snapshot.metrics.meanExecutionMs, 200);
  assert.equal(snapshot.metrics.p95ExecutionMs, 300);
  assert.equal(snapshot.metrics.expiredActiveLeases, 1);
  assert.equal(snapshot.metrics.workersOnline, 2);
  assert.equal(snapshot.metrics.unknownOperations, 110);
  assert.equal(snapshot.unknown.length, 100);
  assert.equal(snapshot.metrics.securityDenials, 110);
  assert.equal(snapshot.security.length, 100);
  assert.ok(snapshot.tasks.find((t) => t.taskId === ids[0]).executionValid);
  assert.ok(!snapshot.tasks.find((t) => t.taskId === ids[1]).executionValid);
  assert.ok(snapshot.tasks.find((t) => t.taskId === ids[1]).heartbeatValid);
  assert.ok(snapshot.tasks.find((t) => t.taskId === ids[1]).suspectedStall);
  assert.ok(snapshot.delivery.dead > 0);
  assert.ok(!JSON.stringify(snapshot).includes("DO_NOT_EXPORT"));
  assert.ok(!JSON.stringify(snapshot).includes("NEVER_EXPORT"));
  const report = await collectDiagnosticReport({
    space: "local",
    snapshot: () => engine.observability.snapshot(owner),
    probes: [],
    backup: {
      schemaVersion: 8,
      recoveryBlocked: false,
      automaticSnapshots: 0,
      mode: "offline-encrypted-tool",
    },
  });
  assert.ok(
    report.alerts.some(
      (a) => a.code === "EXTERNAL_RESULT_UNRESOLVED" && a.count === 110,
    ),
  );
  assert.ok(report.alerts.some((a) => a.code === "EVENT_DEAD_LETTER"));
  const rowCount = db
    .prepare("SELECT count(*) n FROM sched_bus_events")
    .get().n;
  await collectDiagnosticReport({
    space: "local",
    snapshot: () => engine.observability.snapshot(owner),
    probes: [],
    backup: report.backup,
  });
  assert.equal(
    db.prepare("SELECT count(*) n FROM sched_bus_events").get().n,
    rowCount,
    "diagnostic refresh must not spam events",
  );
  const task = ids[10];
  db.exec("BEGIN IMMEDIATE");
  for (let seq = 3; seq <= 210; seq++)
    db.prepare("INSERT INTO sched_events VALUES(?,?,?,?,?,NULL)").run(
      task,
      seq,
      "TASK_PROGRESS",
      seq,
      now,
    );
  db.prepare("UPDATE sched_tasks SET seq=210,revision=210 WHERE id=?").run(
    task,
  );
  for (let attempt = 1; attempt <= 55; attempt++)
    db.prepare(
      "INSERT INTO sched_executions VALUES(?,?,?,?,?,?,1,1,?,?,'FENCED',?,?,?)",
    ).run(
      randomUUID(),
      task,
      workers[0],
      attempt,
      attempt,
      gen,
      "FIXTURE",
      "FIXTURE",
      now - 1000,
      now + 1000,
      now,
    );
  db.exec("COMMIT");
  let cursor = 0,
    events = [];
  do {
    const trace = await engine.observability.trace(owner, task, cursor);
    events.push(...trace.events);
    cursor = trace.nextEvent;
  } while (cursor !== null);
  assert.equal(events.length, 210);
  assert.equal(new Set(events.map((e) => e.sequence)).size, 210);
  for(const [i,state] of ['ACTIVE','PURGED'].entries())db.prepare('INSERT INTO sched_checkpoints(id,owner_id,task_id,epoch,request_id,seq,schema_version,plan_version,generation,grant_rev,token_hash,manifest,payload,digest,state,created_ms,expires_ms) VALUES(?,?,?,1,?,?,1,?,?,1,?,?,?,?,?,?,?)').run(randomUUID(),owner,task,randomUUID(),i+1,'synthetic',gen,'fixture','{}',state==='PURGED'?null:'{}','fixture',state,now,now+1000);
  const first = await engine.observability.trace(owner, task, 0, 0),
    second = await engine.observability.trace(
      owner,
      task,
      0,
      first.nextExecution,
    );
  assert.equal(first.executions.length, 50);
  assert.equal(first.resources.retainedCheckpoints,1);
  assert.equal(second.executions.length, 5);
  assert.equal(first.traceId, second.traceId);
  await engine.grantTask(owner, task, false);
  await assert.rejects(
    () => engine.observability.trace(owner, task),
    /NOT_FOUND/,
  );
  assert.equal((await engine.observability.snapshot(owner)).metrics.total, 127);
  // Bounded display must not bound global anomaly alerts.
  db.prepare("UPDATE sched_tasks SET status='RUNNING' WHERE enabled=1").run();
  const many = await engine.observability.snapshot(owner);
  assert.equal(many.metrics.suspectedStalls, 126);
  assert.equal(many.tasks.length, 100);
  const manyReport = await collectDiagnosticReport({
    space: "local",
    snapshot: () => engine.observability.snapshot(owner),
    probes: [],
    backup: report.backup,
  });
  assert.equal(
    manyReport.alerts.find((x) => x.code === "POSSIBLE_TASK_STALL").count,
    126,
  );
  const unavailable = await collectDiagnosticReport({
    space: "local",
    snapshot: async () => {
      throw Error("TEST_DATABASE_DOWN");
    },
    probes: [],
    backup: report.backup,
  });
  assert.equal(
    unavailable.alerts.filter((x) => x.code === "SCHEDULER_UNAVAILABLE").length,
    1,
  );
  await assert.rejects(
    () => engine.observability.snapshot(randomUUID()),
    /WRONG_OWNER/,
  );
  const checks = await protectedServiceChecks({});
  assert.ok(checks.every((c) => c.state === "NOT_CONFIGURED"));
  facts.push({
    realSqlite: true,
    metadataFaultInjection: true,
    accurateTotalsBeyondPagination: true,
    heartbeatLeaseExecutionSeparated: true,
    unknownAndSecurityTotals: true,
    traceAll210Events: true,
    trace55Executions: true,
    revocation: true,
    noContentOrCredentials: true,
    noDuplicateAlerts: true,
  });
  console.log(JSON.stringify(facts));
  await writeFile(
    "work/tasks/duli-p1314/evidence/read-model.json",
    JSON.stringify({ root, facts }, null, 2),
  );
} finally {
  await hub.close();
}
