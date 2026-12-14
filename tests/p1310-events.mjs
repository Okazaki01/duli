// Real SQLite/PG, actual IPC consumer processes and scoped synthetic records.
// Run node --import tsx tests/p1310-events.mjs
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { sqliteStore, pgStore } from "../packages/scheduler/src/stores.ts";
import { localSchemaV1 } from "../apps/zhiheng/server/modules/assets/migrations.ts";
import { schedulerSchemaV2 } from "../packages/scheduler/src/sqlite-schema.ts";
import { upgradeControl } from "../packages/scheduler/src/control-schema.ts";
import { upgradeConsistency } from "../packages/scheduler/src/consistency-schema.ts";
import { upgradeCheckpoints } from "../packages/scheduler/src/checkpoint-schema.ts";
import { upgradeSecurity } from "../packages/scheduler/src/security-schema.ts";
import { upgradeEvents } from "../packages/scheduler/src/event-schema.ts";
import { startDatabase } from "../scripts/database-runtime.mjs";
const root = resolve("work/tasks/duli-p1310"),
  runRoot = join(root, "tmp", "events-" + randomUUID()),
  evidence = join(root, "evidence");
await mkdir(runRoot, { recursive: true });
await mkdir(evidence, { recursive: true });
const cases = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const redact = (e) =>
  String(e?.stack || e)
    .replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, "[redacted database URL]")
    .replace(
      /(password|csrf|cookie|token)(\s*[=:]\s*)[^\s,;]+/gi,
      "$1$2[redacted]",
    );
function mark(mode, name, details = {}) {
  cases.push({ mode, name, status: "passed", ...details });
  console.log("PASS", mode, name);
}
class ProcessConsumer {
  constructor(scheduler) {
    this.scheduler = scheduler;
    this.pending = new Map();
    this.exited = false;
    this.killAfter = null;
    const env = Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    );
    this.child = fork(resolve("tests/p1310-event-worker.mjs"), [], {
      env,
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child.stderr.on("data", () => {});
    this.child.on("message", (m) => void this.receive(m));
    this.closed = new Promise((done) =>
      this.child.once("exit", (code, signal) => {
        this.exited = true;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.no(Error("consumer exited before reply"));
        }
        this.pending.clear();
        done({ code, signal });
      }),
    );
  }
  async receive(m) {
    if (m.type === "answer") {
      const p = this.pending.get(m.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(m.id);
      m.error ? p.no(Error(m.error)) : p.yes(m.value);
      return;
    }
    if (m.type !== "request") return;
    try {
      if (
        ![
          "claim",
          "consume",
          "ack",
          "task-register",
          "task-claim",
          "task-complete",
          "task-unregister",
        ].includes(m.method)
      )
        throw Error("CONSUMER_METHOD_DENIED");
      const operations = {
        "task-register": "register",
        "task-claim": "claim",
        "task-complete": "complete",
        "task-unregister": "unregister",
      };
      const value = operations[m.method]
        ? await this.scheduler[operations[m.method]](...m.args)
        : await this.scheduler.events[m.method](...m.args);
      if (this.killAfter === m.method) {
        this.killAfter = null;
        this.child.kill();
        return;
      }
      if (this.child.connected)
        this.child.send({ type: "response", id: m.id, value });
    } catch (e) {
      if (this.child.connected)
        this.child.send({ type: "response", id: m.id, error: redact(e) });
    }
  }
  call(method, ...args) {
    const id = randomUUID();
    return new Promise((yes, no) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        no(Error("CONSUMER_TIMEOUT"));
      }, 20000);
      this.pending.set(id, { yes, no, timer });
      this.child.send({ type: "command", id, method, args }, (e) => {
        if (e && this.pending.delete(id)) {
          clearTimeout(timer);
          no(e);
        }
      });
    });
  }
  async close() {
    if (!this.exited && this.child.connected) this.child.disconnect();
    await this.closed;
  }
}
async function context(mode, runtime) {
  let db, pool, authority, owner, other;
  const dir = join(runRoot, mode);
  await mkdir(dir, { recursive: true });
  if (mode === "local") {
    owner = authority = randomUUID();
    other = randomUUID();
    db = new DatabaseSync(join(dir, "hub.sqlite"));
    db.exec(localSchemaV1);
    db.exec(
      "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL)",
    );
    db.prepare("INSERT INTO meta VALUES(?,?)").run("owner", owner);
    db.prepare("INSERT INTO meta VALUES(?,?)").run(
      "recoveryGeneration",
      randomUUID(),
    );
    db.exec(schedulerSchemaV2);
    db.prepare("INSERT INTO schema_migrations VALUES(2,?)").run(
      sha(schedulerSchemaV2),
    );
    db.exec("PRAGMA user_version=2");
    upgradeControl(db);
    upgradeConsistency(db);
    upgradeCheckpoints(db);
    upgradeSecurity(db);
    upgradeEvents(db);
  } else {
    authority = (await runtime.admin.query("SELECT id FROM hub.instance"))
      .rows[0].id;
    owner = randomUUID();
    other = randomUUID();
    for (const id of [owner, other])
      await runtime.admin.query(
        "INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
        [id, id + "@p1310.invalid", "synthetic", "not-a-real-hash"],
      );
    pool = new pg.Pool({
      connectionString: runtime.env.SCHEDULER_DATABASE_URL,
      max: 4,
    });
  }
  const scheduler = new Scheduler(
    mode === "local" ? sqliteStore(db) : pgStore(pool),
    { authority, mode, leaseMs: 30000, heartbeatMs: 120000 },
  );
  const query = async (sql, ...args) => {
    if (db) return db.prepare(sql).all(...args);
    let n = 0;
    return (
      await runtime.admin.query(
        sql
          .replace(/\b(sched_[a-z_]+)\b/g, "hub.$1")
          .replace(/\?/g, () => "$" + ++n),
        args,
      )
    ).rows;
  };
  const exec = async (sql) => {
    if (db) db.exec(sql);
    else
      await runtime.admin.query(sql.replace(/\b(sched_[a-z_]+)\b/g, "hub.$1"));
  };
  const count = async (sql, ...args) =>
    Number((await query(sql, ...args))[0].n);
  return {
    mode,
    db,
    pool,
    authority,
    owner,
    other,
    scheduler,
    bus: scheduler.events,
    query,
    exec,
    count,
    close: async () => {
      await pool?.end();
      db?.close();
    },
  };
}
async function nextTicket(bus, consumer, target, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const t = await bus.claim(consumer);
    if (!t) {
      await sleep(120);
      continue;
    }
    if (t.eventId === target) return t;
    try {
      await bus.consume(t);
      await bus.ack(t);
    } catch (e) {
      await bus.fail(t, e);
    }
  }
  throw Error("TARGET_DELIVERY_TIMEOUT");
}
async function driveFailure(bus, event, consumer = "notification-center") {
  for (let i = 0; i < 3; i++) {
    const t = await nextTicket(bus, consumer, event);
    let caught;
    try {
      await bus.consume(t);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, "fault must prevent consumer commit");
    const r = await bus.fail(t, caught);
    if (i === 2) assert.equal(r.dead, true);
    else await sleep(120 * 2 ** (i + 1) + 80);
  }
}
async function makeAsset(ctx) {
  const aid = randomUUID(),
    vid = randomUUID(),
    h = sha("synthetic asset");
  if (ctx.db) {
    const now = new Date().toISOString();
    ctx.db
      .prepare(
        "INSERT INTO assets(id,name,category,revision,source_type,source_ref,rights,created_at,updated_at) VALUES(?,'synthetic','document',1,'private','synthetic','private-use',?,?)",
      )
      .run(aid, now, now);
    ctx.db
      .prepare(
        "INSERT INTO versions VALUES(?,?,1,'a.txt','text/plain',1,?,'ACTIVE',?,?,?)",
      )
      .run(vid, aid, h, randomUUID(), now, "synthetic");
  } else {
    await runtime.admin.query(
      "INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,revision) VALUES($1,$2,'private','synthetic','document','private','synthetic','private-use',1)",
      [aid, ctx.owner],
    );
    await runtime.admin.query(
      "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state,storage_bucket) VALUES($1,$2,1,'a.txt','text/plain',1,$3,$4,'v1','ACTIVE','synthetic')",
      [vid, aid, h, randomUUID()],
    );
  }
  return { asset: aid, version: vid };
}
async function trashAsset(ctx, aid) {
  if (ctx.db) {
    ctx.db.exec("BEGIN IMMEDIATE");
    try {
      ctx.db
        .prepare("UPDATE assets SET deleted_at=? WHERE id=?")
        .run(new Date().toISOString(), aid);
      ctx.db
        .prepare("INSERT INTO audit(asset_id,action,at) VALUES(?,'trash',?)")
        .run(aid, new Date().toISOString());
      ctx.db.exec("COMMIT");
    } catch (e) {
      ctx.db.exec("ROLLBACK");
      throw e;
    }
  } else {
    await runtime.admin.query("BEGIN");
    try {
      await runtime.admin.query(
        "UPDATE hub.assets SET deleted_at=now() WHERE id=$1",
        [aid],
      );
      await runtime.admin.query(
        "INSERT INTO hub.audit(owner_id,asset_id,action) VALUES($1,$2,'trash')",
        [ctx.owner, aid],
      );
      await runtime.admin.query("COMMIT");
    } catch (e) {
      await runtime.admin.query("ROLLBACK");
      throw e;
    }
  }
}
let runtime, localCursor;
async function runMode(mode) {
  const ctx = await context(mode, runtime),
    { scheduler, bus, owner, other } = ctx;
  let child;
  try {
    const required = [
      "TASK_CREATED",
      "TASK_QUEUED",
      "TASK_STARTED",
      "TASK_PROGRESS",
      "TASK_WAITING_APPROVAL",
      "TASK_APPROVED",
      "TASK_REJECTED",
      "TASK_PAUSED",
      "TASK_RESUMED",
      "TASK_RETRYING",
      "TASK_CANCELLING",
      "TASK_CANCELLED",
      "TASK_SUCCEEDED",
      "TASK_FAILED",
      "TASK_EXPIRED",
      "TASK_ARTIFACT_CREATED",
      "ASSET_CREATED",
      "ASSET_UPDATED",
      "ASSET_DELETED",
      "PERMISSION_REVOKED",
      "WORKER_OFFLINE",
      "WORKER_RECOVERED",
      "SECURITY_ALERT",
    ];
    const types = await ctx.query(
      "SELECT kind FROM sched_bus_types WHERE version=1",
    );
    const set = new Set(types.map((x) => x.kind));
    for (const kind of required) assert.ok(set.has(kind), `missing ${kind}`);
    mark(mode, "required-types-registered-and-versioned", {
      count: required.length,
    });
    const task = randomUUID();
    await scheduler.enqueue(owner, task, "verify", "synthetic input");
    const original = await ctx.query(
      "SELECT source_id,kind,seq FROM sched_bus_events WHERE source_kind='task' AND task_id=? ORDER BY seq",
      task,
    );
    assert.deepEqual(
      original.map((x) => x.kind),
      ["TASK_CREATED", "TASK_QUEUED"],
    );
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_bus_deliveries WHERE event_id IN (SELECT event_id FROM sched_bus_events WHERE task_id=?)",
        task,
      ),
      4,
    );
    await bus.dispatch(100);
    assert.equal(
      Number(
        (
          await ctx.query(
            "SELECT seq FROM sched_projection WHERE task_id=? AND consumer='task-projection'",
            task,
          )
        )[0].seq,
      ),
      2,
    );
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_inbox WHERE task_id=?",
        task,
      ),
      2,
    );
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_outbox WHERE task_id=? AND acked_ms IS NOT NULL",
        task,
      ),
      2,
    );
    mark(mode, "legacy-outbox-inbox-automatic-adapter-preserved");
    await scheduler.control(
      owner,
      task,
      "pause",
      randomUUID(),
      (await scheduler.inspect(owner, task)).revision,
    );
    await bus.dispatch(200);
    const workerTask = randomUUID(),
      workerId = randomUUID();
    await scheduler.enqueue(
      owner,
      workerTask,
      "verify",
      "synthetic worker input",
    );
    const workerSecret = await scheduler.authorize(workerId, owner, ["verify"]);
    const actualWorker = new ProcessConsumer(scheduler);
    try {
      const session = await actualWorker.call(
        "task-register",
        workerId,
        workerSecret,
      );
      const execution = await actualWorker.call(
        "task-claim",
        session,
        randomUUID(),
      );
      assert.equal(execution.taskId, workerTask);
      await actualWorker.call(
        "task-complete",
        session,
        execution,
        sha("synthetic result"),
      );
      await actualWorker.call("task-unregister", session);
      const taskKinds = (
        await ctx.query(
          "SELECT kind,seq FROM sched_bus_events WHERE task_id=? ORDER BY seq",
          workerTask,
        )
      ).map((x) => x.kind);
      assert.ok(taskKinds.includes("TASK_STARTED"));
      assert.ok(taskKinds.includes("TASK_SUCCEEDED"));
      assert.ok(taskKinds.includes("TASK_ARTIFACT_CREATED"));
      assert.ok(taskKinds.includes("TASK_WAITING_APPROVAL"));
      const workerKinds = (
        await ctx.query(
          "SELECT kind FROM sched_bus_events WHERE aggregate_type='worker' AND aggregate_id=? ORDER BY seq",
          workerId,
        )
      ).map((x) => x.kind);
      assert.deepEqual(workerKinds, ["WORKER_RECOVERED", "WORKER_OFFLINE"]);
      await bus.dispatch(200);
      mark(mode, "real-worker-and-candidate-produce-transactional-events", {
        workerPid: actualWorker.child.pid,
      });
    } finally {
      await actualWorker.close();
    }
    const abandoned = (
      await bus.publish(owner, {
        aggregateType: "system",
        aggregateId: randomUUID(),
        kind: "TASK_FAILED",
        requestId: randomUUID(),
      })
    ).eventId;
    const dispatcher = new ProcessConsumer(scheduler);
    dispatcher.killAfter = "claim";
    await assert.rejects(
      () => dispatcher.call("claim", "notification-center"),
      /consumer exited/,
    );
    const dispatchExit = await dispatcher.closed;
    assert.ok(dispatchExit.code !== null || dispatchExit.signal !== null);
    assert.equal(
      (
        await ctx.query(
          "SELECT state FROM sched_bus_deliveries WHERE event_id=? AND consumer='notification-center'",
          abandoned,
        )
      )[0].state,
      "LEASED",
    );
    await sleep(2150);
    const afterDispatcherCrash = await nextTicket(
      bus,
      "notification-center",
      abandoned,
    );
    await bus.consume(afterDispatcherCrash);
    await bus.ack(afterDispatcherCrash);
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=?",
        abandoned,
      ),
      1,
    );
    await bus.dispatch(200);
    mark(mode, "real-dispatcher-killed-after-claim-reclaimed", {
      dispatcherPid: dispatcher.child.pid,
      observedExit: dispatchExit,
    });
    const repeatedCrash = (await bus.publish(owner, {
      aggregateType:"system", aggregateId:randomUUID(), kind:"TASK_FAILED", requestId:randomUUID(),
    })).eventId;
    const crashPids = [];
    for(let attempt=1;attempt<=3;attempt++){
      const doomed = new ProcessConsumer(scheduler);
      crashPids.push(doomed.child.pid);
      doomed.killAfter = "claim";
      await assert.rejects(() => doomed.call("claim","notification-center"), /consumer exited/);
      const exit = await doomed.closed;
      assert.ok(exit.code !== null || exit.signal !== null);
      const leased = (await ctx.query("SELECT attempts,state,lease_token FROM sched_bus_deliveries WHERE event_id=? AND consumer='notification-center'",repeatedCrash))[0];
      assert.equal(Number(leased.attempts),attempt);
      assert.equal(leased.state,"LEASED");
      await sleep(2150);
      if(attempt===1)assert.deepEqual(await bus.fail({eventId:repeatedCrash,consumer:"notification-center",token:leased.lease_token},Error("SYNTHETIC_FAILURE")),{stale:true});
      assert.equal(await bus.claim("notification-center"),null);
      const afterLease = (await ctx.query("SELECT state,last_code FROM sched_bus_deliveries WHERE event_id=? AND consumer='notification-center'",repeatedCrash))[0];
      assert.equal(afterLease.state,attempt===3?"DEAD":"PENDING");
      assert.equal(afterLease.last_code,"CONSUMER_LEASE_EXPIRED");
      if(attempt<3)await sleep(100*2**attempt+80);
    }
    assert.equal(await ctx.count("SELECT count(*) n FROM sched_bus_inbox WHERE event_id=? AND consumer='notification-center'",repeatedCrash),0);
    assert.ok((await bus.dead(owner)).some(x=>x.event_id===repeatedCrash&&x.error_code==="CONSUMER_LEASE_EXPIRED"));
    await bus.retry(owner,repeatedCrash,"notification-center");
    const recoveryTicket=await nextTicket(bus,"notification-center",repeatedCrash);
    await bus.consume(recoveryTicket);await bus.ack(recoveryTicket);
    assert.equal(await ctx.count("SELECT count(*) n FROM sched_notifications WHERE event_id=?",repeatedCrash),1);
    mark(mode,"three-real-claim-crashes-enter-dead-letter-and-retry",{crashPids});
    const firstReq = randomUUID(),
      eventSpec = {
        aggregateType: "task",
        aggregateId: task,
        kind: "TASK_FAILED",
        requestId: firstReq,
        payload: { code: "SYNTHETIC_FAILURE" },
      };
    const e1 = (await bus.publish(owner, eventSpec)).eventId;
    assert.equal((await bus.publish(owner, eventSpec)).eventId, e1);
    await assert.rejects(
      () => bus.publish(owner, { ...eventSpec, kind: "TASK_SUCCEEDED" }),
      /EVENT_IDEMPOTENCY_CONFLICT/,
    );
    const e2 = (
      await bus.publish(owner, {
        ...eventSpec,
        kind: "TASK_SUCCEEDED",
        requestId: randomUUID(),
      })
    ).eventId;
    const ordering = await ctx.query(
      "SELECT event_id,seq FROM sched_bus_events WHERE event_id IN (?,?) ORDER BY seq",
      e1,
      e2,
    );
    assert.equal(Number(ordering[1].seq), Number(ordering[0].seq) + 1);
    const fakeToken = randomUUID();
    await ctx.query(
      "UPDATE sched_bus_deliveries SET state='LEASED',lease_token=?,lease_until=? WHERE event_id=? AND consumer='notification-center'",
      fakeToken,
      Date.now() + 30000,
      e2,
    );
    await assert.rejects(
      () =>
        bus.consume({
          eventId: e2,
          consumer: "notification-center",
          token: fakeToken,
        }),
      /EVENT_OUT_OF_ORDER/,
    );
    await ctx.query(
      "UPDATE sched_bus_deliveries SET state='PENDING',lease_token=NULL,lease_until=0 WHERE event_id=? AND consumer='notification-center'",
      e2,
    );
    const first = await nextTicket(bus, "notification-center", e1);
    child = new ProcessConsumer(scheduler);
    child.killAfter = "consume";
    await assert.rejects(() => child.call("consume", first), /consumer exited/);
    const killed = await child.closed;
    assert.ok(killed.code !== null || killed.signal !== null);
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=?",
        e1,
      ),
      1,
    );
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_bus_inbox WHERE event_id=? AND consumer='notification-center'",
        e1,
      ),
      1,
    );
    const taskB = randomUUID();
    await scheduler.enqueue(owner, taskB, "verify", "another synthetic task");
    const bypass = await bus.claim("notification-center");
    assert.ok(bypass);
    const otherEvent = (
      await ctx.query(
        "SELECT aggregate_id FROM sched_bus_events WHERE event_id=?",
        bypass.eventId,
      )
    )[0];
    assert.equal(otherEvent.aggregate_id, taskB);
    await bus.consume(bypass);
    await bus.ack(bypass);
    assert.deepEqual(await bus.fail(first,Error("SYNTHETIC_FAILURE")),{stale:true});
    await sleep(2150);
    const afterAutoAck = await bus.claim("notification-center");
    if(afterAutoAck){assert.notEqual(afterAutoAck.eventId,e1);await bus.consume(afterAutoAck);await bus.ack(afterAutoAck)}
    assert.equal((await ctx.query("SELECT state FROM sched_bus_deliveries WHERE event_id=? AND consumer='notification-center'",e1))[0].state,"DELIVERED");
    assert.equal(await ctx.count("SELECT count(*) n FROM sched_bus_dead WHERE event_id=? AND consumer='notification-center' AND resolved_ms IS NULL",e1),0);
    await assert.rejects(() => bus.ack(first), /DELIVERY_FENCED/);
    await bus.dispatch(200);
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=?",
        e1,
      ),
      1,
    );
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=?",
        e2,
      ),
      1,
    );
    mark(mode, "consumer-process-killed-after-commit-before-ack-deduplicated", {
      consumerPid: child.child.pid,
      observedExit: killed,
    });
    mark(mode, "out-of-order-and-stale-token-rejected-other-task-progresses");
    await child.close();
    child = null;
    const duplicateEvent = (
      await bus.publish(owner, {
        aggregateType: "system",
        aggregateId: randomUUID(),
        kind: "TASK_FAILED",
        requestId: randomUUID(),
      })
    ).eventId;
    const duplicateTicket = await nextTicket(
      bus,
      "notification-center",
      duplicateEvent,
    );
    const simultaneous = await Promise.all([
      bus.consume(duplicateTicket),
      bus.consume(duplicateTicket),
    ]);
    assert.equal(simultaneous.filter((x) => !x.duplicate).length, 1);
    assert.equal(simultaneous.filter((x) => x.duplicate).length, 1);
    await bus.ack(duplicateTicket);
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=?",
        duplicateEvent,
      ),
      1,
    );
    mark(mode, "simultaneous-duplicate-consumption-produces-one-notification");
    const a = await bus.list(owner),
      notice = a.items.find((x) => x.event.eventId === e1);
    assert.ok(notice);
    assert.ok(a.unreadCount >= 2);
    assert.equal((await bus.detail(owner, notice.id)).event.eventId, e1);
    const [r1, r2] = await Promise.all([
      bus.markRead(owner, notice.id),
      bus.markRead(owner, notice.id),
    ]);
    assert.equal(r1.changed + r2.changed, 1);
    await bus.dispatch(100);
    const after = await bus.list(owner);
    assert.equal(after.unreadCount, a.unreadCount - 1);
    assert.equal(
      after.items.find((x) => x.id === notice.id).readAt !== null,
      true,
    );
    const approvalOnly = await bus.list(owner, { category: "approval" });
    assert.ok(approvalOnly.items.length > 0);
    assert.ok(approvalOnly.items.every((x) => x.category === "approval"));
    const unreadOnly = await bus.list(owner, { unread: true });
    assert.ok(unreadOnly.items.every((x) => x.readAt === null));
    const firstPage = await bus.list(owner, { limit: 1 });
    assert.ok(firstPage.next !== null);
    const secondPage = await bus.list(owner, {
      limit: 1,
      before: firstPage.next,
    });
    assert.equal(secondPage.items.length, 1);
    assert.notEqual(firstPage.items[0].id, secondPage.items[0].id);
    mark(mode, "notification-read-idempotent-history-and-category");
    const privateTask = randomUUID(),
      source = await makeAsset(ctx);
    const assetEvents = () =>
      ctx.count(
        "SELECT count(*) n FROM sched_bus_events WHERE source_kind='asset-audit' AND asset_id=?",
        source.asset,
      );
    if (ctx.db) {
      ctx.db.exec("BEGIN IMMEDIATE");
      ctx.db
        .prepare(
          "INSERT INTO audit(asset_id,version_id,action,at) VALUES(?,?,'import',?)",
        )
        .run(source.asset, source.version, new Date().toISOString());
      assert.equal(await assetEvents(), 1);
      ctx.db.exec("ROLLBACK");
      assert.equal(await assetEvents(), 0);
      ctx.db
        .prepare(
          "INSERT INTO audit(asset_id,version_id,action,at) VALUES(?,?,'import',?)",
        )
        .run(source.asset, source.version, new Date().toISOString());
    } else {
      await runtime.admin.query("BEGIN");
      await runtime.admin.query(
        "INSERT INTO hub.audit(owner_id,asset_id,version_id,action) VALUES($1,$2,$3,'import')",
        [owner, source.asset, source.version],
      );
      assert.equal(await assetEvents(), 1);
      await runtime.admin.query("ROLLBACK");
      assert.equal(await assetEvents(), 0);
      await runtime.admin.query(
        "INSERT INTO hub.audit(owner_id,asset_id,version_id,action) VALUES($1,$2,$3,'import')",
        [owner, source.asset, source.version],
      );
    }
    assert.equal(await assetEvents(), 1);
    mark(mode, "asset-and-event-commit-or-rollback-together");
    await scheduler.enqueue(
      owner,
      privateTask,
      "verify",
      "content must not enter event payload",
    );
    await scheduler.setPolicy(owner, privateTask, {
      assetId: source.asset,
      versionId: source.version,
      budget: 1,
    });
    await bus.dispatch(100);
    const privateEvent = (
      await bus.publish(owner, {
        aggregateType: "task",
        aggregateId: privateTask,
        kind: "TASK_FAILED",
        requestId: randomUUID(),
        payload: { code: "SYNTHETIC_FAILURE" },
      })
    ).eventId;
    await bus.dispatch(100);
    const before = await bus.list(owner),
      privateNotice = before.items.find(
        (x) => x.event.eventId === privateEvent,
      );
    assert.ok(privateNotice);
    const beforeUnread = before.unreadCount;
    await trashAsset(ctx, source.asset);
    const revoked = await bus.list(owner);
    assert.ok(!revoked.items.some((x) => x.event.eventId === privateEvent));
    assert.equal(revoked.unreadCount, beforeUnread - 1);
    await assert.rejects(
      () => bus.detail(owner, privateNotice.id),
      /NOT_FOUND/,
    );
    await assert.rejects(
      () => bus.markRead(owner, privateNotice.id),
      /NOT_FOUND/,
    );
    const replay = await bus.replay(owner, a.cursor);
    assert.ok(!replay.items.some((x) => x.eventId === privateEvent));
    assert.ok(
      !JSON.stringify(revoked).includes("content must not enter event payload"),
    );
    const markedAll = await bus.markRead(owner);
    assert.ok(markedAll.changed > 0);
    assert.equal((await bus.list(owner)).unreadCount, 0);
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=? AND read_ms IS NULL",
        privateEvent,
      ),
      1,
    );
    mark(mode, "asset-revocation-filters-list-count-detail-read-and-replay");
    await bus.dispatch(200);
    const poisonAggregate = randomUUID();
    const poison = (
      await bus.publish(owner, {
        aggregateType: "system",
        aggregateId: poisonAggregate,
        kind: "TASK_FAILED",
        requestId: randomUUID(),
      })
    ).eventId;
    const blocked = (
      await bus.publish(owner, {
        aggregateType: "system",
        aggregateId: poisonAggregate,
        kind: "TASK_SUCCEEDED",
        requestId: randomUUID(),
      })
    ).eventId;
    await ctx.query(
      "UPDATE sched_bus_events SET event_version=99 WHERE event_id=?",
      poison,
    );
    await driveFailure(bus, poison);
    const dead = await bus.dead(owner);
    assert.ok(
      dead.some(
        (x) =>
          x.event_id === poison && x.error_code === "EVENT_VERSION_UNSUPPORTED",
      ),
    );
    assert.equal(
      (
        await ctx.query(
          "SELECT state FROM sched_bus_deliveries WHERE event_id=? AND consumer='notification-center'",
          blocked,
        )
      )[0].state,
      "PENDING",
    );
    const healthy = (
      await bus.publish(owner, {
        aggregateType: "system",
        aggregateId: randomUUID(),
        kind: "TASK_FAILED",
        requestId: randomUUID(),
      })
    ).eventId;
    const ht = await nextTicket(bus, "notification-center", healthy);
    await bus.consume(ht);
    await bus.ack(ht);
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=?",
        healthy,
      ),
      1,
    );
    mark(
      mode,
      "unsupported-version-dead-letter-isolates-aggregate-and-consumer",
    );
    const recoverable = (
      await bus.publish(owner, {
        aggregateType: "system",
        aggregateId: randomUUID(),
        kind: "TASK_FAILED",
        requestId: randomUUID(),
      })
    ).eventId;
    const safe = recoverable.replaceAll("'", "''");
    try {
      if (ctx.db)
        await ctx.exec(
          `CREATE TRIGGER p1310_fail_notice BEFORE INSERT ON sched_notifications WHEN NEW.event_id='${safe}' BEGIN SELECT RAISE(ABORT,'synthetic_notice_failure');END`,
        );
      else
        await runtime.admin.query(
          `CREATE FUNCTION hub.p1310_fail_notice() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.event_id='${safe}' THEN RAISE EXCEPTION 'synthetic_notice_failure';END IF;RETURN NEW;END$$;CREATE TRIGGER p1310_fail_notice BEFORE INSERT ON hub.sched_notifications FOR EACH ROW EXECUTE FUNCTION hub.p1310_fail_notice()`,
        );
      await driveFailure(bus, recoverable);
      assert.equal(
        await ctx.count(
          "SELECT count(*) n FROM sched_notifications WHERE event_id=?",
          recoverable,
        ),
        0,
      );
      assert.ok(
        (await bus.dead(owner)).some((x) => x.event_id === recoverable),
      );
    } finally {
      if (ctx.db) await ctx.exec("DROP TRIGGER IF EXISTS p1310_fail_notice");
      else
        await runtime.admin.query(
          "DROP TRIGGER IF EXISTS p1310_fail_notice ON hub.sched_notifications; DROP FUNCTION IF EXISTS hub.p1310_fail_notice()",
        );
    }
    await bus.retry(owner, recoverable, "notification-center");
    const retry = await nextTicket(bus, "notification-center", recoverable);
    await bus.consume(retry);
    await bus.ack(retry);
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=?",
        recoverable,
      ),
      1,
    );
    assert.ok(!(await bus.dead(owner)).some((x) => x.event_id === recoverable));
    mark(mode, "real-database-consumer-fault-dead-letter-and-manual-retry");
    if (mode === "local") {
      localCursor = (await bus.list(owner)).cursor;
      await assert.rejects(() => bus.list(other), /WRONG_OWNER/);
      mark(mode, "local-authority-rejects-other-owner");
    } else {
      const shared = await makeAsset(ctx);
      await runtime.admin.query(
        "UPDATE hub.assets SET rights='public-distribution' WHERE id=$1",
        [shared.asset],
      );
      await runtime.admin.query(
        "INSERT INTO hub.grants(asset_id,owner_id,grantee,expires_at,revoked) VALUES($1,$2,$3,now()+interval '1 hour',false)",
        [shared.asset, owner, other],
      );
      const sharedEvent = (
        await bus.publish(other, {
          aggregateType: "asset",
          aggregateId: shared.asset,
          kind: "ASSET_UPDATED",
          requestId: randomUUID(),
        })
      ).eventId;
      await bus.dispatch(200);
      const sharedBefore = await bus.list(other);
      const sharedNotice = sharedBefore.items.find(
        (x) => x.event.eventId === sharedEvent,
      );
      assert.ok(sharedNotice);
      await runtime.admin.query("BEGIN");
      await runtime.admin.query(
        "UPDATE hub.grants SET revoked=true WHERE asset_id=$1 AND grantee=$2",
        [shared.asset, other],
      );
      assert.equal(
        await ctx.count(
          "SELECT count(*) n FROM sched_bus_events WHERE source_kind='asset-permission' AND owner_id=?",
          other,
        ),
        1,
      );
      await runtime.admin.query("ROLLBACK");
      assert.equal(
        await ctx.count(
          "SELECT count(*) n FROM sched_bus_events WHERE source_kind='asset-permission' AND owner_id=?",
          other,
        ),
        0,
      );
      await runtime.admin.query(
        "UPDATE hub.grants SET revoked=true WHERE asset_id=$1 AND grantee=$2",
        [shared.asset, other],
      );
      assert.equal(
        await ctx.count(
          "SELECT count(*) n FROM sched_bus_events WHERE source_kind='asset-permission' AND owner_id=?",
          other,
        ),
        1,
      );
      await bus.dispatch(200);
      const sharedAfter = await bus.list(other);
      assert.ok(
        !sharedAfter.items.some((x) => x.event.eventId === sharedEvent),
      );
      await assert.rejects(
        () => bus.detail(other, sharedNotice.id),
        /NOT_FOUND/,
      );
      await assert.rejects(
        () => bus.markRead(other, sharedNotice.id),
        /NOT_FOUND/,
      );
      const revokedNotice = sharedAfter.items.find(
        (x) => x.event.kind === "PERMISSION_REVOKED",
      );
      assert.ok(revokedNotice);
      assert.equal(revokedNotice.event.assetId, null);
      assert.equal(revokedNotice.event.taskId, null);
      mark(
        mode,
        "shared-asset-revocation-is-atomic-redacted-and-removes-prior-access",
      );
      const otherTask = randomUUID();
      await scheduler.enqueue(other, otherTask, "verify", "other owner");
      await bus.publish(other, {
        aggregateType: "task",
        aggregateId: otherTask,
        kind: "TASK_FAILED",
        requestId: randomUUID(),
      });
      await bus.dispatch(200);
      const otherList = await bus.list(other);
      assert.ok(
        otherList.items.every(
          (x) => x.event.taskId !== task && x.event.taskId !== privateTask,
        ),
      );
      await assert.rejects(() => bus.detail(other, notice.id), /NOT_FOUND/);
      await assert.rejects(() => bus.markRead(other, notice.id), /NOT_FOUND/);
      await assert.rejects(
        () => bus.replay(other, a.cursor),
        /CURSOR_SCOPE_CHANGED/,
      );
      await assert.rejects(
        () => bus.replay(owner, localCursor),
        /CURSOR_SCOPE_CHANGED/,
      );
      mark(mode, "cross-owner-and-local-cloud-cursors-isolated");
      const deviceA = randomUUID(),
        deviceB = randomUUID();
      for (const sid of [deviceA, deviceB])
        await runtime.admin.query(
          "INSERT INTO identity.sessions(id,owner_id,token_hash,csrf_token,device_label,expires_at) VALUES($1,$2,$3,$4,'synthetic device',now()+interval '1 hour')",
          [sid, owner, sha(sid), sha(sid + "csrf")],
        );
      const device = (sid) =>
        new Scheduler(
          pgStore(ctx.pool, () => ({ owner, sessionId: sid, revision: 1 })),
          { authority: ctx.authority, mode: "cloud" },
        );
      const da = device(deviceA),
        db = device(deviceB);
      const taskD = randomUUID();
      await da.enqueue(owner, taskD, "verify", "device-scoped secret");
      await bus.publish(owner, {
        aggregateType: "task",
        aggregateId: taskD,
        kind: "TASK_FAILED",
        requestId: randomUUID(),
      });
      await bus.dispatch(200);
      const la = await da.events.list(owner),
        lb = await db.events.list(owner),
        deviceNotice = la.items.find(
          (x) => x.event.taskId === taskD && x.event.kind === "TASK_FAILED",
        );
      assert.ok(deviceNotice);
      assert.ok(lb.items.some((x) => x.id === deviceNotice.id));
      const oldCount = lb.unreadCount;
      await da.events.markRead(owner, deviceNotice.id);
      assert.equal((await db.events.list(owner)).unreadCount, oldCount - 1);
      const cursorA = (await da.events.list(owner)).cursor,
        cursorB = (await db.events.list(owner)).cursor;
      const added = (
        await bus.publish(owner, {
          aggregateType: "system",
          aggregateId: randomUUID(),
          kind: "SECURITY_ALERT",
          requestId: randomUUID(),
        })
      ).eventId;
      await bus.dispatch(200);
      const [ra, rb] = await Promise.all([
        da.events.replay(owner, cursorA),
        db.events.replay(owner, cursorB),
      ]);
      assert.ok(ra.items.some((x) => x.eventId === added));
      assert.ok(rb.items.some((x) => x.eventId === added));
      assert.equal((await da.events.replay(owner, ra.cursor)).items.length, 0);
      mark(mode, "two-device-shared-read-independent-replay-cursors");
      await runtime.admin.query(
        "SELECT hub.security_revoke_session($1,$2,$3)",
        [owner, deviceA, deviceB],
      );
      await assert.rejects(
        () => da.events.list(owner),
        /DEVICE_SESSION_REVOKED/,
      );
      const filtered = await db.events.list(owner);
      assert.ok(!filtered.items.some((x) => x.event.taskId === taskD));
      await assert.rejects(
        () => db.events.detail(owner, deviceNotice.id),
        /NOT_FOUND/,
      );
      const replayAfter = await db.events.replay(owner, cursorB);
      assert.ok(!replayAfter.items.some((x) => x.taskId === taskD));
      mark(
        mode,
        "device-revocation-blocks-old-session-and-filters-current-task-data",
      );
      const client = await ctx.pool.connect(),
        pid = (await client.query("SELECT pg_backend_pid() pid")).rows[0].pid;
      client.release();
      await runtime.admin.query("SELECT pg_terminate_backend($1)", [pid]);
      await sleep(200);
      const afterDisconnect = await bus.list(owner);
      assert.ok(Number.isInteger(afterDisconnect.unreadCount));
      mark(mode, "real-postgres-connection-termination-recovers", {
        terminatedBackend: pid,
      });
    }
    const oldestUnread = (
      await ctx.query(
        "SELECT f.seq,f.event_id FROM sched_feed f JOIN sched_notifications n ON n.event_id=f.event_id WHERE f.owner_id=? AND n.read_ms IS NULL ORDER BY f.seq LIMIT 1",
        owner,
      )
    )[0];
    assert.ok(oldestUnread && Number(oldestUnread.seq) > 1);
    const oldPosition = await bus.ready(owner);
    const oldCursor = Buffer.from(
      JSON.stringify({
        authority: oldPosition.authority,
        mode: oldPosition.mode,
        owner,
        generation: oldPosition.generation,
        seq: 0,
      }),
    ).toString("base64url");
    await ctx.query(
      "UPDATE sched_feed SET created_ms=0 WHERE owner_id=? AND seq<=?",
      owner,
      Number(oldestUnread.seq),
    );
    await ctx.query(
      "UPDATE sched_bus_events SET created_ms=0 WHERE event_id IN (SELECT event_id FROM sched_feed WHERE owner_id=? AND seq<=?)",
      owner,
      Number(oldestUnread.seq),
    );
    const cleaned = await bus.clean(owner);
    assert.ok(cleaned.removed > 0);
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_notifications WHERE event_id=? AND read_ms IS NULL",
        oldestUnread.event_id,
      ),
      1,
    );
    assert.equal(
      await ctx.count(
        "SELECT count(*) n FROM sched_feed WHERE owner_id=? AND seq=?",
        owner,
        Number(oldestUnread.seq),
      ),
      1,
    );
    const floor = Number(
      (
        await ctx.query(
          "SELECT floor_seq FROM sched_feed_heads WHERE owner_id=?",
          owner,
        )
      )[0].floor_seq,
    );
    assert.ok(floor > 0 && floor < Number(oldestUnread.seq));
    await assert.rejects(() => bus.replay(owner, oldCursor), /CURSOR_EXPIRED/);
    assert.ok((await ctx.count("SELECT count(*) n FROM sched_bus_inbox")) > 0);
    const retainedIdentity = (await ctx.query("SELECT payload,payload_identity,purged_ms FROM sched_bus_events WHERE event_id=?", e1))[0];
    assert.ok(retainedIdentity.purged_ms !== null);
    assert.equal(retainedIdentity.payload, "{}");
    assert.ok(retainedIdentity.payload_identity);
    assert.equal((await bus.publish(owner,eventSpec)).eventId,e1);
    await assert.rejects(() => bus.publish(owner,{...eventSpec,payload:{}}),/EVENT_IDEMPOTENCY_CONFLICT/);
    await assert.rejects(() => bus.publish(owner,{...eventSpec,payload:{code:"DIFFERENT"}}),/EVENT_IDEMPOTENCY_CONFLICT/);
    mark(mode,"retained-payload-identity-preserves-idempotency-after-cleanup");
    mark(mode, "retention-removes-safe-prefix-keeps-unread-and-replay-floor", {
      removed: cleaned.removed,
      floor,
    });
    // Inject 65 expired, three-attempt leases into the real authority database.
    // Recovery scans only 64 at a time: the unswept lease must never bypass
    // dead-letter handling by being selected as a fresh claim.
    await bus.dispatch(1000);
    const expiredIds = [];
    for (let i = 0; i < 65; i++) {
      const eventId = (await bus.publish(owner, {
        aggregateType: "system", aggregateId: randomUUID(),
        kind: "TASK_FAILED", requestId: randomUUID(),
      })).eventId;
      expiredIds.push(eventId);
      await ctx.query(
        "UPDATE sched_bus_deliveries SET state='LEASED',attempts=3,lease_token=?,lease_until=?,available_ms=0 WHERE event_id=? AND consumer='notification-center'",
        randomUUID(), 1000 + i, eventId,
      );
    }
    assert.equal(await bus.claim("notification-center"), null);
    for (const eventId of expiredIds.slice(0, 64)) {
      const row = (await ctx.query("SELECT state,last_code FROM sched_bus_deliveries WHERE event_id=? AND consumer='notification-center'", eventId))[0];
      assert.equal(row.state, "DEAD");
      assert.equal(row.last_code, "CONSUMER_LEASE_EXPIRED");
    }
    const unswept = expiredIds[64];
    let row = (await ctx.query("SELECT state,attempts FROM sched_bus_deliveries WHERE event_id=? AND consumer='notification-center'", unswept))[0];
    assert.equal(row.state, "LEASED");
    assert.equal(Number(row.attempts), 3);
    assert.equal(await bus.claim("notification-center"), null);
    row = (await ctx.query("SELECT state,attempts,last_code FROM sched_bus_deliveries WHERE event_id=? AND consumer='notification-center'", unswept))[0];
    assert.equal(row.state, "DEAD");
    assert.equal(Number(row.attempts), 3);
    assert.equal(row.last_code, "CONSUMER_LEASE_EXPIRED");
    assert.ok((await bus.dead(owner)).some(x => x.event_id === unswept && x.error_code === "CONSUMER_LEASE_EXPIRED"));
    mark(mode, "expired-lease-beyond-sweep-limit-cannot-bypass-dead-letter", { injectedExpiredLeases: expiredIds.length, sweepLimit: 64 });
  } finally {
    await child?.close().catch(() => {});
    await ctx.close();
  }
}
try {
  for (const mode of ["local", "cloud"]) {
    try {
      if (mode === "cloud")
        runtime = await startDatabase({ directory: join(runRoot, "pg") });
      await runMode(mode);
    } catch (e) {
      cases.push({ mode, name: "suite", status: "failed", error: redact(e) });
      console.error("FAIL", mode, redact(e));
    }
  }
} finally {
  await runtime?.stop().catch(() => {});
}
const failed = cases.filter((x) => x.status === "failed");
const report = {
  suite: "P1.3.10 events and notification persistence",
  generatedAt: new Date().toISOString(),
  status: failed.length ? "failed" : "passed",
  cases,
};
await writeFile(
  join(evidence, "events.json"),
  JSON.stringify(report, null, 2) + "\n",
);
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
