// Run: node --import tsx tests/p137-consistency.mjs
// Uses an isolated SQLite database, a private PostgreSQL cluster and real IPC worker processes.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { Worker as Thread } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { sqliteStore, pgStore } from "../packages/scheduler/src/stores.ts";
import { schedulerSchemaV2 } from "../packages/scheduler/src/sqlite-schema.ts";
import { upgradeControl } from "../packages/scheduler/src/control-schema.ts";
import {
  upgradeConsistency,
  consistencyDigest,
} from "../packages/scheduler/src/consistency-schema.ts";
import { startDatabase } from "../scripts/database-runtime.mjs";

const root = resolve("work/tasks/duli-p137");
const runRoot = join(root, "tmp", `consistency-${randomUUID()}`);
const evidence = join(root, "evidence");
await mkdir(runRoot, { recursive: true });
await mkdir(evidence, { recursive: true });
const cases = [];
let runtime;
const safeError = (error) =>
  String(error?.stack || error)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, "[redacted database URL]")
    .replace(/(password\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]");
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
const mark = (mode, name, details = {}) => {
  cases.push({ mode, case: name, status: "passed", ...details });
  console.log(`PASS ${mode} ${name}`);
};

class SQLiteHost {
  constructor(sqlitePath, options) {
    this.pending = new Map();
    this.thread = new Thread(resolve("tests/p137-worker.mjs"), {
      workerData: { sqlitePath, options },
    });
    this.ready = new Promise((resolveReady, reject) => {
      this.thread.once("message", (m) =>
        m.ready ? resolveReady() : reject(Error("SQLite host failed")),
      );
      this.thread.once("error", reject);
    });
    this.thread.on("message", (m) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(Error(m.error));
      else p.resolve(m.value);
    });
    this.thread.on("error", (error) => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(error);
      }
      this.pending.clear();
    });
  }
  async invoke(method, args) {
    await this.ready;
    const id = randomUUID();
    return new Promise((yes, no) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        no(Error(`host timeout ${method}`));
      }, 20000);
      this.pending.set(id, { resolve: yes, reject: no, timer });
      this.thread.postMessage({ id, method, args });
    });
  }
  async close() {
    await this.invoke("close", []);
    await this.thread.terminate();
  }
  register(...args) {
    return this.invoke("register", args);
  }
  claim(...args) {
    return this.invoke("claim", args);
  }
  complete(...args) {
    return this.invoke("complete", args);
  }
  validate(...args) {
    return this.invoke("validate", args);
  }
  renew(...args) {
    return this.invoke("renew", args);
  }
  beat(...args) {
    return this.invoke("beat", args);
  }
  consume(...args){return this.invoke("consume",args)}
  enqueue(...args) {
    return this.invoke("enqueue", args);
  }
}
class WorkerProcess {
  constructor(service) {
    this.service = service;
    this.pending = new Map();
    this.exited = false;
    this.dropNextMethod = null;
    this.killNextMethod = null;
    const env = Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    );
    this.child = fork(resolve("tests/p137-worker.mjs"), [], {
      env,
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child.stderr.on("data", () => {});
    this.child.on("message", (m) => {
      void this.onMessage(m);
    });
    this.closed = new Promise((resolveClosed) =>
      this.child.once("exit", (code, signal) => {
        this.exited = true;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(Error("worker exited"));
        }
        this.pending.clear();
        resolveClosed({ code, signal });
      }),
    );
  }
  async onMessage(message) {
    if (message.type === "answer") {
      const p = this.pending.get(message.id);
      if (!p) return;
      this.pending.delete(message.id);
      clearTimeout(p.timer);
      if (message.error) p.reject(Error(message.error));
      else p.resolve(message.value);
      return;
    }
    if (message.type !== "request") return;
    try {
      if (
        ![
          "register",
          "beat",
          "claim",
          "renew",
          "validate",
          "complete",
          "enqueue",
          "consume",
        ].includes(message.method)
      )
        throw Error("WORKER_METHOD_DENIED");
      const value = await (message.method==="consume"&&this.service.consistency?this.service.consistency.consume(...message.args):this.service[message.method](...message.args));
      if (this.killNextMethod === message.method) {
        this.killNextMethod = null;
        this.child.kill();
        return;
      }
      if (this.dropNextMethod === message.method) {
        this.dropNextMethod = null;
        if (this.child.connected)
          this.child.send({
            type: "response",
            id: message.id,
            error: "SIMULATED_RESPONSE_LOSS",
          });
        return;
      }
      if (this.child.connected)
        this.child.send({ type: "response", id: message.id, value });
    } catch (error) {
      if (this.child.connected)
        this.child.send({
          type: "response",
          id: message.id,
          error: safeError(error),
        });
    }
  }
  call(command, args = {}) {
    const id = randomUUID();
    return new Promise((yes, no) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        no(Error(`worker timeout ${command}`));
      }, 20000);
      this.pending.set(id, { resolve: yes, reject: no, timer });
      this.child.send({ type: "command", id, command, args }, (error) => {
        if (error && this.pending.delete(id)) {
          clearTimeout(timer);
          no(error);
        }
      });
    });
  }
  async close() {
    if (!this.exited && this.child.connected) this.child.disconnect();
    await this.closed;
  }
}

async function makeContext(mode) {
  let authority, owner, db, pool, control, makeService;
  const resources = [],
    children = [];
  const options = { mode, leaseMs: 120000, heartbeatMs: 120000 };
  if (mode === "local") {
    authority = owner = randomUUID();
    const path = join(runRoot, "local.sqlite");
    db = new DatabaseSync(path);
    db.exec(
      "PRAGMA foreign_keys=ON;CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL)",
    );
    const meta = db.prepare("INSERT INTO meta(k,v) VALUES(?,?)");
    meta.run("owner", owner);
    meta.run("recoveryGeneration", randomUUID());
    db.exec(schedulerSchemaV2);
    db.prepare("INSERT INTO schema_migrations VALUES(2,?)").run(
      createHash("sha256").update(schedulerSchemaV2).digest("hex"),
    );
    db.exec("PRAGMA user_version=2");
    upgradeControl(db);
    upgradeConsistency(db);
    assert.equal(
      Number(db.prepare("PRAGMA user_version").get().user_version),
      4,
    );
    assert.equal(
      db.prepare("SELECT sha256 FROM schema_migrations WHERE version=4").get()
        .sha256,
      consistencyDigest,
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    options.authority = authority;
    control = new Scheduler(sqliteStore(db), options);
    makeService = async () => {
      const host = new SQLiteHost(path, options);
      resources.push(host);
      await host.ready;
      return host;
    };
  } else {
    authority = (
      await runtime.admin.query("SELECT id FROM hub.instance LIMIT 1")
    ).rows[0].id;
    owner = randomUUID();
    await runtime.admin.query(
      "INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
      [
        owner,
        `${owner}@p137.invalid`,
        "P137 synthetic owner",
        "synthetic-only",
      ],
    );
    options.authority = authority;
    pool = new pg.Pool({
      connectionString: runtime.env.SCHEDULER_DATABASE_URL,
      max: 2,
      idleTimeoutMillis: 0,
    });
    resources.push({ close: () => pool.end() });
    control = new Scheduler(pgStore(pool), options);
    makeService = async () => {
      const p = new pg.Pool({
        connectionString: runtime.env.SCHEDULER_DATABASE_URL,
        max: 1,
        idleTimeoutMillis: 0,
      });
      resources.push({ close: () => p.end() });
      return new Scheduler(pgStore(p), options);
    };
  }
  async function worker() {
    const id = randomUUID(),
      secret = await control.authorize(id, owner, ["verify", "summarize"]);
    const child = new WorkerProcess(await makeService());
    children.push(child);
    const init = await child.call("init", { workerId: id, secret });
    assert.notEqual(init.pid, process.pid);
    await child.call("register");
    return { id, child, pid: init.pid };
  }
  async function close() {
    for (const child of children) await child.close();
    for (const resource of resources.reverse()) await resource.close();
    db?.close();
  }
  async function query(sql, ...args) {
    if (db) return db.prepare(sql).all(...args);
    let n = 0;
    return (
      await runtime.admin.query(
        sql.replace(/\bsched_/g, "hub.sched_").replace(/\?/g, () => "$" + ++n),
        args,
      )
    ).rows;
  }
  async function execute(sql, ...args) {
    if (db) return db.prepare(sql).run(...args);
    let n = 0;
    return runtime.admin.query(
      sql.replace(/\bsched_/g, "hub.sched_").replace(/\?/g, () => "$" + ++n),
      args,
    );
  }
  return {
    mode,
    authority,
    owner,
    db,
    control,
    makeService,
    worker,
    query,
    execute,
    close,
  };
}

async function runMode(mode) {
  const ctx = await makeContext(mode);
  const { control, owner } = ctx;
  try {
    const workerA = await ctx.worker(),
      workerB = await ctx.worker();
    const emptyRequest = randomUUID();
    assert.equal(
      await workerA.child.call("claim", { requestId: emptyRequest }),
      null,
    );
    const taskId = randomUUID(),
      key = randomUUID(),
      input = "synthetic p137 immutable input";
    const deviceA = await ctx.makeService(),
      deviceB = await ctx.makeService();
    const same = await Promise.all([
      deviceA.enqueue(owner, taskId, "verify", input, 0, 3600000, key),
      deviceB.enqueue(owner, taskId, "verify", input, 0, 3600000, key),
    ]);
    assert.deepEqual(same, [taskId, taskId]);
    await assert.rejects(
      () =>
        control.enqueue(
          owner,
          taskId,
          "verify",
          input + " changed",
          0,
          3600000,
          key,
        ),
      /IDEMPOTENCY_CONFLICT/,
    );
    await assert.rejects(
      () =>
        control.enqueue(owner, randomUUID(), "verify", input, 0, 3600000, key),
      /IDEMPOTENCY_CONFLICT/,
    );
    assert.equal(
      Number(
        (
          await ctx.query(
            "SELECT count(*) n FROM sched_tasks WHERE id=?",
            taskId,
          )
        )[0].n,
      ),
      1,
    );
    assert.equal(
      Number(
        (
          await ctx.query(
            "SELECT count(*) n FROM sched_commands WHERE owner_id=? AND kind='create' AND command_key=?",
            owner,
            key,
          )
        )[0].n,
      ),
      1,
    );
    assert.equal(
      await workerA.child.call("claim", { requestId: emptyRequest }),
      null,
      "empty receipt remains stable even after enqueue",
    );
    mark(mode, "create-concurrency-and-empty-claim-replay", {
      deviceCount: 2,
      taskRows: 1,
      commandRows: 1,
    });

    await control.grantTask(owner, taskId, false);
    let deniedCreate = false;
    try {
      await control.enqueue(owner, taskId, "verify", input, 0, 3600000, key);
    } catch (error) {
      if (!/NOT_FOUND|REVOKED|DENIED/.test(String(error))) throw error;
      deniedCreate = true;
    }
    await control.grantTask(owner, taskId, true);
    if (deniedCreate) mark(mode, "create-replay-denied-after-revoke");
    else
      cases.push({
        mode,
        case: "create-replay-denied-after-revoke",
        status: "failed",
        error: "Revoked task returned cached create result",
      });

    const claimKey = randomUUID();
    workerA.child.dropNextMethod = "claim";
    await assert.rejects(
      () => workerA.child.call("claim", { requestId: claimKey }),
      /SIMULATED_RESPONSE_LOSS/,
    );
    const [ticket, replay] = await Promise.all([
      workerA.child.call("claim", { requestId: claimKey }),
      workerA.child.call("claim", { requestId: claimKey }),
    ]);
    assert.deepEqual(replay, ticket);
    assert.equal(ticket.taskId, taskId);
    assert.equal(
      Number(
        (
          await ctx.query(
            "SELECT count(*) n FROM sched_executions WHERE task_id=?",
            taskId,
          )
        )[0].n,
      ),
      1,
    );
    const other = await workerB.child.call("claim", {
      requestId: randomUUID(),
    });
    assert.equal(other, null);
    mark(mode, "claim-commit-response-lost-replay-same-ticket", {
      workerPid: workerA.pid,
      executionCount: 1,
      taskId,
      executionId: ticket.executionId,
    });

    const result = "a".repeat(64);
    workerA.child.dropNextMethod = "complete";
    await assert.rejects(
      () => workerA.child.call("complete", { ticket, result }),
      /SIMULATED_RESPONSE_LOSS/,
    );
    const duplicate = await Promise.all([
      workerA.child.call("complete", { ticket, result }),
      workerA.child.call("complete", { ticket, result }),
    ]);
    assert.deepEqual(duplicate, [
      { taskId, result },
      { taskId, result },
    ]);
    await assert.rejects(
      () => workerB.child.call("complete", { ticket, result }),
      /FENCED|WORKER_SESSION_INVALID/,
    );
    await assert.rejects(
      () => workerA.child.call("complete", { ticket, result: "b".repeat(64) }),
      /RESULT_CONFLICT/,
    );
    const candidate = await control.consistency.candidate(owner, taskId);
    assert.ok(candidate?.id);
    assert.equal(
      Number(
        (
          await ctx.query(
            "SELECT count(*) n FROM sched_artifacts WHERE task_id=?",
            taskId,
          )
        )[0].n,
      ),
      1,
    );
    assert.equal(
      Number(
        (
          await ctx.query(
            "SELECT count(*) n FROM sched_events WHERE task_id=? AND kind='TASK_SUCCEEDED'",
            taskId,
          )
        )[0].n,
      ),
      1,
    );
    mark(mode, "complete-race-single-candidate-fenced-second-worker", {
      workerPids: [workerA.pid, workerB.pid],
      candidateCount: 1,
      completionEvents: 1,
      commitResponseLost: true,
    });

    const approvals = await Promise.allSettled([
      control.consistency.approve(owner, candidate.id, randomUUID(), 0, 5),
      control.consistency.approve(owner, candidate.id, randomUUID(), 0, 5),
    ]);
    assert.equal(approvals.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(approvals.filter((x) => x.status === "rejected").length, 1);
    const accepted = approvals.find((x) => x.status === "fulfilled").value;
    const sameApproval = await control.consistency.approve(
      owner,
      candidate.id,
      accepted.approvalId,
      0,
      5,
    );
    assert.deepEqual(sameApproval, accepted);
    await assert.rejects(
      () =>
        control.consistency.approve(
          owner,
          candidate.id,
          accepted.approvalId,
          0,
          6,
        ),
      /IDEMPOTENCY_CONFLICT/,
    );
    mark(mode, "two-device-approval-cas-and-retry", {
      acceptedCount: 1,
      rejectedCount: 1,
    });

    // Simulate a subsequent administrative task revocation and a later regrant.
    await ctx.execute(
      "UPDATE sched_tasks SET enabled=0,grant_rev=grant_rev+1 WHERE id=?",
      taskId,
    );
    await assert.rejects(
      () =>
        control.consistency.approve(
          owner,
          candidate.id,
          accepted.approvalId,
          0,
          5,
        ),
      /NOT_FOUND|REVOKED|DENIED/,
    );
    await ctx.execute(
      "UPDATE sched_tasks SET enabled=1,grant_rev=grant_rev+1 WHERE id=?",
      taskId,
    );
    let staleApprovalRejected = false;
    try {
      await control.consistency.approve(
        owner,
        candidate.id,
        accepted.approvalId,
        0,
        5,
      );
    } catch (error) {
      if (!/APPROVAL_STALE|FENCED|REVOKED/.test(String(error))) throw error;
      staleApprovalRejected = true;
    }
    if (staleApprovalRejected)
      mark(mode, "approval-replay-does-not-revive-after-regrant");
    else
      cases.push({
        mode,
        case: "approval-replay-does-not-revive-after-regrant",
        status: "failed",
        error: "Old approval receipt accepted after revocation and regrant",
      });

    // Outbox order and duplicate delivery, including lost acknowledgement.
    await assert.rejects(
      () => control.consistency.consume(owner, taskId + ":2"),
      /EVENT_OUT_OF_ORDER/,
    );
    const first = await control.consistency.deliver(owner);
    assert.equal(first.eventId, taskId + ":1");
    const consumer=await ctx.worker();consumer.child.killNextMethod='consume';
    await assert.rejects(()=>consumer.child.call('consume',{owner,eventId:first.eventId}),/worker exited/);
    const consumerExit=await consumer.child.closed;
    assert.ok(consumerExit.code!==null||consumerExit.signal!==null);
    mark(mode,'consumer-process-killed-after-inbox-commit-before-ack',{consumerPid:consumer.pid,observedExit:consumerExit});
    await wait(300);
    const redelivery = await control.consistency.deliver(owner);
    assert.equal(redelivery.eventId, first.eventId);
    assert.notEqual(redelivery.token, first.token);
    assert.deepEqual(
      await control.consistency.consume(owner, redelivery.eventId),
      { duplicate: true },
    );
    await assert.rejects(
      () => control.consistency.ack(owner, first.eventId, first.token),
      /DELIVERY_FENCED/,
    );
    await control.consistency.ack(owner, redelivery.eventId, redelivery.token);
    mark(mode, "outbox-ack-lost-redelivery-and-inbox-dedup", {
      eventId: first.eventId,
    });

    await ctx.execute(
      "UPDATE sched_outbox SET consumer_version=2 WHERE event_id=?",
      taskId + ":2",
    );
    await assert.rejects(
      () => control.consistency.deliver(owner),
      /CONSUMER_VERSION_UNSUPPORTED/,
    );
    await ctx.execute(
      "UPDATE sched_outbox SET consumer_version=1 WHERE event_id=?",
      taskId + ":2",
    );
    let delivered = 1;
    let item;
    while ((item = await control.consistency.deliver(owner))) {
      await control.consistency.consume(owner, item.eventId);
      await control.consistency.ack(owner, item.eventId, item.token);
      delivered++;
    }
    const inbox = await ctx.query(
      "SELECT count(*) n FROM sched_inbox WHERE task_id=?",
      taskId,
    );
    assert.equal(Number(inbox[0].n), delivered);
    mark(mode, "outbox-order-consumer-upgrade-guard", { delivered });

    const staleTask = randomUUID();
    await control.enqueue(owner, staleTask, "verify", "stale-ticket");
    const stale = await workerA.child.call("claim", {
      requestId: randomUUID(),
    });
    assert.equal(stale.taskId, staleTask);
    await control.grantTask(owner, staleTask, false);
    await control.grantTask(owner, staleTask, true);
    await assert.rejects(
      () =>
        workerA.child.call("complete", {
          ticket: stale,
          result: "c".repeat(64),
        }),
      /FENCED/,
    );
    await assert.rejects(
      () => workerA.child.call("claim", { requestId: claimKey }),
      /FENCED/,
    );
    mark(mode, "old-worker-ticket-rejected-after-regrant");

    // Terminate the requesting process immediately after the real DB commit, before any IPC reply.
    const lostClient = await ctx.worker(),
      lostTask = randomUUID(),
      lostKey = randomUUID();
    lostClient.child.killNextMethod = "enqueue";
    await assert.rejects(
      () =>
        lostClient.child.call("enqueue", {
          owner,
          taskId: lostTask,
          capability: "verify",
          input: "client terminated after commit",
          key: lostKey,
        }),
      /worker exited/,
    );
    const lostExit = await lostClient.child.closed;
    assert.ok(lostExit.code !== null || lostExit.signal !== null);
    assert.equal(
      await control.enqueue(
        owner,
        lostTask,
        "verify",
        "client terminated after commit",
        0,
        3600000,
        lostKey,
      ),
      lostTask,
    );
    assert.equal(
      Number(
        (
          await ctx.query(
            "SELECT count(*) n FROM sched_tasks WHERE id=?",
            lostTask,
          )
        )[0].n,
      ),
      1,
    );
    mark(mode, "requesting-process-killed-after-commit-before-reply", {
      requesterPid: lostClient.pid,
      observedExit: lostExit,
      taskRows: 1,
    });

    const performanceStart = performance.now();
    for (let i = 0; i < 1000; i++)
      assert.equal(
        await control.enqueue(owner, taskId, "verify", input, 0, 3600000, key),
        taskId,
      );
    const repeatedMs = performance.now() - performanceStart;
    const throughputStart = performance.now();
    for (let i = 0; i < 50; i++)
      await control.enqueue(owner, randomUUID(), "verify", `throughput-${i}`);
    let deliveredEvents = 0;
    while ((item = await control.consistency.deliver(owner))) {
      await control.consistency.consume(owner, item.eventId);
      await control.consistency.ack(owner, item.eventId, item.token);
      deliveredEvents++;
    }
    const deliveryMs = performance.now() - throughputStart;
    assert.ok(deliveredEvents >= 100);
    mark(mode, "synthetic-throughput", {
      repeatedRequests: 1000,
      repeatedMs: Number(repeatedMs.toFixed(2)),
      deliveredEvents,
      deliveryAndCreateMs: Number(deliveryMs.toFixed(2)),
    });
  } finally {
    await ctx.close();
  }
}

try {
  runtime = await startDatabase({ directory: join(runRoot, "postgres") });
  const migrations = (
    await runtime.admin.query(
      "SELECT version FROM public.schema_migrations ORDER BY version",
    )
  ).rows.map((x) => x.version);
  assert.ok(migrations.includes("015_task_consistency.sql"));
  mark("cloud", "real-postgres-migrations", {
    migrationCount: migrations.length,
    last: migrations.at(-1),
  });
  for (const mode of ["local", "cloud"]) {
    try {
      await runMode(mode);
    } catch (error) {
      cases.push({
        mode,
        case: "suite",
        status: "failed",
        error: safeError(error),
      });
      console.error(`FAIL ${mode} ${safeError(error)}`);
    }
  }
} catch (error) {
  cases.push({ case: "setup", status: "failed", error: safeError(error) });
  console.error(`FAIL setup ${safeError(error)}`);
} finally {
  if (runtime)
    await runtime
      .stop()
      .catch((error) =>
        cases.push({
          case: "database-stop",
          status: "failed",
          error: safeError(error),
        }),
      );
}
const failed = cases.filter((x) => x.status === "failed");
const report = {
  suite: "P1.3.7 consistency",
  generatedAt: new Date().toISOString(),
  status: failed.length ? "failed" : "passed",
  cases,
};
await writeFile(
  join(evidence, "consistency.json"),
  JSON.stringify(report, null, 2) + "\n",
  "utf8",
);
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
