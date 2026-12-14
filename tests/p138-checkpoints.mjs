// Run: node --import tsx tests/p138-checkpoints.mjs
// Uses an isolated SQLite database, a private PostgreSQL cluster and real IPC worker processes.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { createServer } from "node:http";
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
import { localSchemaV1 } from "../apps/zhiheng/server/modules/assets/migrations.ts";
import {
  upgradeCheckpoints,
  checkpointDigest,
} from "../packages/scheduler/src/checkpoint-schema.ts";
import { startDatabase } from "../scripts/database-runtime.mjs";

const root = resolve("work/tasks/duli-p138");
const runRoot = join(root, "tmp", `checkpoint-${randomUUID()}`);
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
    this.thread = new Thread(resolve("tests/p138-worker.mjs"), {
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
  consume(...args) {
    return this.invoke("consume", args);
  }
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
    this.child = fork(resolve("tests/p138-worker.mjs"), [], {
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
          "checkpoint:write",
          "checkpoint:load",
        ].includes(message.method)
      )
        throw Error("WORKER_METHOD_DENIED");
      const value = message.method.startsWith("checkpoint:")
        ? this.service.checkpoints
          ? await this.service.checkpoints[message.method.slice(11)](
              ...message.args,
            )
          : await this.service.invoke(message.method, message.args)
        : await this.service[message.method](...message.args);
      if (message.method === "register") this.session = value;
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
  async stopProof(ticket, nonce) {
    assert.equal(this.exited, false);
    const pid = this.child.pid;
    assert.equal(this.child.kill(), true);
    const exit = await this.closed;
    assert.ok(exit.code !== null || exit.signal !== null);
    return JSON.stringify({
      executionId: ticket.executionId,
      epoch: ticket.epoch,
      handleNonce: nonce,
      process: {
        status: "stopped",
        target: "child-process",
        identity: String(pid),
        before: { pid },
        after: { exitCode: exit.code, signalCode: exit.signal },
      },
      containers: [],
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
  const options = { mode, leaseMs: 30000, heartbeatMs: 120000 };
  if (mode === "local") {
    authority = owner = randomUUID();
    const path = join(runRoot, `local-${randomUUID()}.sqlite`);
    options.sqlitePath = path;
    db = new DatabaseSync(path);
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(localSchemaV1);
    db.exec(
      "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL)",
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
    upgradeCheckpoints(db);
    assert.equal(
      Number(db.prepare("PRAGMA user_version").get().user_version),
      5,
    );
    assert.equal(
      db.prepare("SELECT sha256 FROM schema_migrations WHERE version=4").get()
        .sha256,
      consistencyDigest,
    );
    assert.equal(
      db.prepare("SELECT sha256 FROM schema_migrations WHERE version=5").get()
        .sha256,
      checkpointDigest,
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
        application_name: "duli-p138-" + randomUUID(),
        max: 1,
        idleTimeoutMillis: 0,
      });
      resources.push({ close: () => p.end() });
      const service = new Scheduler(pgStore(p), options);
      service.__testPool = p;
      return service;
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
    sqlitePath: options.sqlitePath,
    pool,
    control,
    makeService,
    worker,
    query,
    execute,
    close,
  };
}

const hash = (text) => createHash("sha256").update(text).digest("hex");
const idOf = (value) => {
  const id = value?.checkpointId ?? value?.id;
  assert.match(
    String(id),
    /^[0-9a-f-]{36}$/i,
    "checkpoint write returns its stable identifier",
  );
  return id;
};
const revision = async (h, id) =>
  Number((await h.control.inspect(h.owner, id)).revision);
const checkpointPayload = (value) =>
  value?.payload ?? value?.checkpoint?.payload ?? value;
async function createActive(
  h,
  { capability = "verify", input = "synthetic P138 work", policy } = {},
) {
  const taskId = randomUUID();
  await h.control.enqueue(h.owner, taskId, capability, input);
  if (policy) await h.control.setPolicy(h.owner, taskId, policy);
  const worker = await h.worker();
  const ticket = await worker.child.call("claim", { requestId: randomUUID() });
  assert.equal(ticket.taskId, taskId);
  const nonce = randomUUID();
  await h.control.bindRuntime(
    h.owner,
    taskId,
    ticket.executionId,
    ticket.epoch,
    worker.pid,
    nonce,
    "",
    "",
  );
  return { taskId, worker, ticket, nonce, input, capability };
}
async function writeCheckpoint(
  active,
  payload,
  ttlMs = 86400000,
  requestId = randomUUID(),
) {
  const reply = await active.worker.child.call("checkpoint-write", {
    ticket: active.ticket,
    requestId,
    payload,
    ttlMs,
  });
  return { id: idOf(reply), requestId, reply };
}
async function initiateAndStop(h, a, { checkOld = true } = {}) {
  await h.execute(
    "UPDATE sched_executions SET lease_until=0 WHERE id=?",
    a.ticket.executionId,
  );
  const before = await revision(h, a.taskId);
  await h.control.checkpoints.initiate(h.owner, a.taskId, before, randomUUID());
  assert.equal((await h.control.inspect(h.owner, a.taskId)).status, "PAUSING");
  if (checkOld) {
    assert.equal(
      a.worker.child.exited,
      false,
      "previous worker remains alive during fencing",
    );
    await assert.rejects(
      () => a.worker.child.call("validate", { ticket: a.ticket }),
      /FENCED|EXPIRED|STALE|SESSION/,
    );
    await assert.rejects(
      () =>
        a.worker.child.call("checkpoint-write", {
          ticket: a.ticket,
          requestId: randomUUID(),
          payload: { stage: "input-boundary" },
          ttlMs: 86400000,
        }),
      /FENCED|EXPIRED|STALE|SESSION/,
    );
  }
  const proof = await a.worker.child.stopProof(a.ticket, a.nonce);
  const stopped = await h.control.stopped(
    h.owner,
    a.taskId,
    a.ticket.executionId,
    a.ticket.epoch,
    proof,
  );
  assert.equal(stopped.status, "PAUSED");
  return JSON.parse(proof);
}
async function resumeFrom(h, a, checkpoint) {
  const request = randomUUID();
  const resumed = await h.control.checkpoints.resume(
    h.owner,
    a.taskId,
    checkpoint,
    await revision(h, a.taskId),
    request,
  );
  assert.equal(resumed.status, "QUEUED");
  const worker = await h.worker();
  const ticket = await worker.child.call("claim", { requestId: randomUUID() });
  assert.equal(ticket.taskId, a.taskId);
  assert.ok(ticket.epoch > a.ticket.epoch);
  assert.notEqual(ticket.executionId, a.ticket.executionId);
  const loaded = await worker.child.call("checkpoint-load", { ticket });
  return { worker, ticket, loaded };
}
async function asset(h) {
  const assetId = randomUUID(),
    versionId = randomUUID(),
    digest = "1".repeat(64),
    now = new Date().toISOString();
  if (h.mode === "local") {
    h.db
      .prepare(
        "INSERT INTO assets(id,name,category,revision,source_type,source_ref,rights,review,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        assetId,
        "P138 synthetic source",
        "test",
        1,
        "synthetic",
        "p138",
        "private-use",
        "approved",
        now,
        now,
      );
    h.db
      .prepare(
        "INSERT INTO versions(id,asset_id,seq,filename,mime,size_bytes,sha256,state,object_id,created_at,source_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        versionId,
        assetId,
        1,
        "source.txt",
        "text/plain",
        8,
        digest,
        "ACTIVE",
        randomUUID(),
        now,
        "p138",
      );
  } else {
    await runtime.admin.query(
      "INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,review,revision) VALUES($1,$2,'private','P138 synthetic source','test','synthetic','p138','private-use','approved',1)",
      [assetId, h.owner],
    );
    await runtime.admin.query(
      "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state) VALUES($1,$2,1,'source.txt','text/plain',8,$3,'synthetic','v1','ACTIVE')",
      [versionId, assetId, digest],
    );
  }
  return { assetId, versionId };
}
async function changeAsset(h, assetId) {
  const versionId = randomUUID(),
    now = new Date().toISOString();
  if (h.mode === "local") {
    h.db
      .prepare("UPDATE assets SET revision=2,updated_at=? WHERE id=?")
      .run(now, assetId);
    h.db
      .prepare(
        "INSERT INTO versions(id,asset_id,seq,filename,mime,size_bytes,sha256,state,object_id,created_at,source_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        versionId,
        assetId,
        2,
        "source-v2.txt",
        "text/plain",
        8,
        "2".repeat(64),
        "ACTIVE",
        randomUUID(),
        now,
        "p138-v2",
      );
  } else {
    await runtime.admin.query(
      "UPDATE hub.assets SET revision=2,updated_at=now() WHERE id=$1",
      [assetId],
    );
    await runtime.admin.query(
      "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state) VALUES($1,$2,2,'source-v2.txt','text/plain',8,$3,'synthetic-v2','v2','ACTIVE')",
      [versionId, assetId, "2".repeat(64)],
    );
  }
}
async function scenario(mode, name, fn) {
  let ctx;
  try {
    ctx = await makeContext(mode);
    const details = await fn(ctx);
    mark(mode, name, details ?? {});
  } catch (error) {
    cases.push({ mode, case: name, status: "failed", error: safeError(error) });
    console.error(`FAIL ${mode} ${name} ${safeError(error)}`);
  } finally {
    if (ctx)
      await ctx.close().catch((error) => {
        cases.push({
          mode,
          case: name + "-cleanup",
          status: "failed",
          error: safeError(error),
        });
      });
  }
}
async function runMode(mode) {
  await scenario(
    mode,
    "checkpoint-durable-idempotent-and-owner-isolated",
    async (h) => {
      const a = await createActive(h, { input: "synthetic checkpoint result" }),
        key = randomUUID(),
        payload = { stage: "computed", result: hash(a.input) };
      const one = await writeCheckpoint(a, payload, 86400000, key),
        two = await writeCheckpoint(a, payload, 86400000, key);
      assert.equal(two.id, one.id);
      await assert.rejects(
        () => writeCheckpoint(a, { stage: "input-boundary" }, 86400000, key),
        /CONFLICT|MISMATCH|REQUEST/,
      );
      const [row] = await h.query(
        "SELECT * FROM sched_checkpoints WHERE id=?",
        one.id,
      );
      assert.equal(row.task_id, a.taskId);
      assert.equal(row.execution_id, a.ticket.executionId);
      assert.equal(Number(row.epoch), a.ticket.epoch);
      assert.equal(Number(row.schema_version), 1);
      assert.ok(row.digest);
      assert.ok(row.payload);
      const foreign = randomUUID();
      if (mode === "cloud")
        await runtime.admin.query(
          "INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
          [
            foreign,
            `${foreign}@p138.invalid`,
            "foreign synthetic user",
            "synthetic",
          ],
        );
      await assert.rejects(
        () => h.control.checkpoints.read(foreign, one.id),
        /NOT_FOUND|WRONG_OWNER|DENIED|FORBIDDEN/,
      );
      return {
        checkpointId: one.id,
        executionId: a.ticket.executionId,
        epoch: a.ticket.epoch,
        rows: 1,
        realWorkerPid: a.worker.pid,
      };
    },
  );
  await scenario(
    mode,
    "fenced-live-old-worker-and-computed-result-resume",
    async (h) => {
      const a = await createActive(h, {
          input: "synthetic resumable computation",
        }),
        expected = hash(a.input),
        checkpoint = await writeCheckpoint(a, {
          stage: "computed",
          result: expected,
        });
      const proof = await initiateAndStop(h, a);
      const b = await resumeFrom(h, a, checkpoint.id),
        payload = checkpointPayload(b.loaded);
      assert.equal(payload.stage, "computed");
      assert.equal(payload.result, expected);
      await b.worker.child.call("complete", {
        ticket: b.ticket,
        result: expected,
      });
      assert.equal(
        (await h.control.inspect(h.owner, a.taskId)).status,
        "SUCCEEDED",
      );
      assert.equal(
        Number(
          (
            await h.query(
              "SELECT count(*) n FROM sched_artifacts WHERE task_id=?",
              a.taskId,
            )
          )[0].n,
        ),
        1,
      );
      return {
        checkpointId: checkpoint.id,
        oldEpoch: a.ticket.epoch,
        newEpoch: b.ticket.epoch,
        stopped: proof.process.after,
        oldWorkerWasAliveAtFencing: true,
      };
    },
  );
  await scenario(
    mode,
    "expired-recovery-decision-allows-older-valid-checkpoint",
    async (h) => {
      const a = await createActive(h, { input: "synthetic valid fallback" });
      const first = await writeCheckpoint(
        a,
        { stage: "computed", result: hash(a.input) },
        60000,
      );
      const second = await writeCheckpoint(
        a,
        { stage: "input-boundary" },
        3000,
      );
      await initiateAndStop(h, a);
      const firstRequest = randomUUID();
      const queued = await h.control.checkpoints.resume(
        h.owner,
        a.taskId,
        second.id,
        await revision(h, a.taskId),
        firstRequest,
      );
      assert.equal(queued.status, "QUEUED");
      await wait(3100);
      const worker = await h.worker();
      assert.equal(
        await worker.child.call("claim", { requestId: randomUUID() }),
        null,
      );
      assert.equal(
        (await h.control.inspect(h.owner, a.taskId)).status,
        "PAUSED",
      );
      const [rejected] = await h.query(
        "SELECT status,to_epoch FROM sched_recoveries WHERE id=?",
        firstRequest,
      );
      assert.equal(rejected.status, "REJECTED");
      assert.equal(Number(rejected.to_epoch), a.ticket.epoch + 1);
      const fallbackRequest = randomUUID();
      const fallback = await h.control.checkpoints.resume(
        h.owner,
        a.taskId,
        first.id,
        await revision(h, a.taskId),
        fallbackRequest,
      );
      assert.equal(fallback.status, "QUEUED");
      const ticket = await worker.child.call("claim", {
        requestId: randomUUID(),
      });
      assert.equal(ticket.taskId, a.taskId);
      assert.equal(ticket.epoch, a.ticket.epoch + 1);
      const loaded = await worker.child.call("checkpoint-load", { ticket });
      assert.equal(checkpointPayload(loaded).result, hash(a.input));
      await worker.child.call("complete", { ticket, result: hash(a.input) });
      assert.equal(
        (await h.control.inspect(h.owner, a.taskId)).status,
        "SUCCEEDED",
      );
      const decisions = await h.query(
        "SELECT status,to_epoch FROM sched_recoveries WHERE task_id=? ORDER BY created_ms",
        a.taskId,
      );
      assert.equal(decisions.length, 2);
      assert.equal(decisions[0].status, "REJECTED");
      assert.equal(
        Number(decisions[0].to_epoch),
        Number(decisions[1].to_epoch),
      );
      return {
        expiredCheckpoint: second.id,
        fallbackCheckpoint: first.id,
        targetEpoch: ticket.epoch,
        priorDecision: decisions[0].status,
        finalTaskStatus: "SUCCEEDED",
      };
    },
  );
  await scenario(
    mode,
    "summarize-partial-checkpoint-and-second-crash",
    async (h) => {
      const input = "长任务😀CPA核算".repeat(24),
        prefix = [...input].slice(0, 31).join(""),
        offset = prefix.length;
      const a = await createActive(h, { capability: "summarize", input });
      const payload = {
        stage: "summarizing",
        offset,
        characters: [...prefix].length,
        bytes: Buffer.byteLength(prefix),
      };
      const cp = await writeCheckpoint(a, payload);
      await assert.rejects(
        () => writeCheckpoint(a, { ...payload, bytes: payload.bytes + 1 }),
        /INVALID|MISMATCH|INTEGRITY|CHECKPOINT/,
      );
      await initiateAndStop(h, a);
      const b = await resumeFrom(h, a, cp.id);
      assert.deepEqual(checkpointPayload(b.loaded), payload);
      const nonce = randomUUID();
      await h.control.bindRuntime(
        h.owner,
        a.taskId,
        b.ticket.executionId,
        b.ticket.epoch,
        b.worker.pid,
        nonce,
        "",
        "",
      );
      const expected = hash(
        JSON.stringify({
          characters: [...input].length,
          bytes: Buffer.byteLength(input),
        }),
      );
      const cp2 = await writeCheckpoint(
        { worker: b.worker, ticket: b.ticket },
        { stage: "computed", result: expected },
      );
      await initiateAndStop(h, {
        ...a,
        worker: b.worker,
        ticket: b.ticket,
        nonce,
      });
      const c = await resumeFrom(h, { ...a, ticket: b.ticket }, cp2.id);
      assert.equal(checkpointPayload(c.loaded).result, expected);
      await c.worker.child.call("complete", {
        ticket: c.ticket,
        result: expected,
      });
      const done = await h.control.inspect(h.owner, a.taskId);
      assert.equal(done.status, "SUCCEEDED");
      assert.equal(done.attempt, 3);
      return {
        firstEpoch: a.ticket.epoch,
        secondEpoch: b.ticket.epoch,
        thirdEpoch: c.ticket.epoch,
        checkpointCount: 2,
        unicodeBoundary: offset,
      };
    },
  );
  await scenario(
    mode,
    "checkpoint-write-transaction-failure-rolls-back",
    async (h) => {
      const a = await createActive(h),
        before = Number(
          (
            await h.query(
              "SELECT count(*) n FROM sched_checkpoints WHERE task_id=?",
              a.taskId,
            )
          )[0].n,
        ),
        requestId = randomUUID();
      if (mode === "local")
        h.db.exec(
          "CREATE TRIGGER p138_abort BEFORE INSERT ON sched_checkpoint_heads BEGIN SELECT RAISE(ABORT,'P138_INJECTED_WRITE'); END",
        );
      else {
        await runtime.admin.query(
          "CREATE FUNCTION public.p138_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'P138_INJECTED_WRITE'; END $$",
        );
        await runtime.admin.query(
          "CREATE TRIGGER p138_abort BEFORE INSERT ON hub.sched_checkpoint_heads FOR EACH ROW EXECUTE FUNCTION public.p138_abort()",
        );
      }
      try {
        await assert.rejects(
          () =>
            writeCheckpoint(
              a,
              { stage: "input-boundary" },
              86400000,
              requestId,
            ),
          /P138_INJECTED_WRITE/,
        );
      } finally {
        if (mode === "local") h.db.exec("DROP TRIGGER p138_abort");
        else {
          await runtime.admin.query(
            "DROP TRIGGER p138_abort ON hub.sched_checkpoint_heads",
          );
          await runtime.admin.query("DROP FUNCTION public.p138_abort()");
        }
      }
      assert.equal(
        Number(
          (
            await h.query(
              "SELECT count(*) n FROM sched_checkpoints WHERE task_id=?",
              a.taskId,
            )
          )[0].n,
        ),
        before,
      );
      const cp = await writeCheckpoint(
        a,
        { stage: "input-boundary" },
        86400000,
        requestId,
      );
      assert.ok(cp.id);
      return {
        injectedAfterCheckpointInsert: true,
        checkpointRowsBefore: before,
        checkpointRowsAfterRollback: before,
        retryCheckpoint: cp.id,
      };
    },
  );
  await scenario(
    mode,
    "corrupt-and-unsupported-checkpoint-remain-paused",
    async (h) => {
      const a = await createActive(h),
        cp = await writeCheckpoint(a, {
          stage: "computed",
          result: hash(a.input),
        });
      await initiateAndStop(h, a);
      const [before] = await h.query(
        "SELECT * FROM sched_checkpoints WHERE id=?",
        cp.id,
      );
      await h.execute(
        "UPDATE sched_checkpoints SET payload=? WHERE id=?",
        "tampered",
        cp.id,
      );
      await assert.rejects(
        async () =>
          h.control.checkpoints.resume(
            h.owner,
            a.taskId,
            cp.id,
            await revision(h, a.taskId),
            randomUUID(),
          ),
        /CHECKPOINT|INTEGRITY|CORRUPT/,
      );
      assert.equal(
        (await h.control.inspect(h.owner, a.taskId)).status,
        "PAUSED",
      );
      await h.execute(
        "UPDATE sched_checkpoints SET payload=? WHERE id=?",
        before.payload,
        cp.id,
      );
      const altered = { ...before, schema_version: 99 };
      const recomputed = hash(
        JSON.stringify([
          altered.id,
          altered.owner_id,
          altered.task_id,
          altered.execution_id,
          Number(altered.epoch),
          altered.request_id,
          Number(altered.seq),
          Number(altered.schema_version),
          altered.plan_version,
          altered.generation,
          Number(altered.grant_rev),
          altered.token_hash,
          altered.manifest,
          altered.payload,
          Number(altered.created_ms),
          Number(altered.expires_ms),
        ]),
      );
      await h.execute(
        "UPDATE sched_checkpoints SET schema_version=99,digest=? WHERE id=?",
        recomputed,
        cp.id,
      );
      await assert.rejects(
        async () =>
          h.control.checkpoints.resume(
            h.owner,
            a.taskId,
            cp.id,
            await revision(h, a.taskId),
            randomUUID(),
          ),
        /CHECKPOINT_INCOMPATIBLE/,
      );
      await h.execute(
        "UPDATE sched_checkpoints SET schema_version=?,digest=? WHERE id=?",
        Number(before.schema_version),
        before.digest,
        cp.id,
      );
      const resumed = await resumeFrom(h, a, cp.id);
      assert.equal(checkpointPayload(resumed.loaded).result, hash(a.input));
      return {
        tamperRejected: true,
        unknownVersionRejected: true,
        originalRestored: true,
      };
    },
  );
  await scenario(
    mode,
    "revoke-and-regrant-cannot-revive-checkpoint",
    async (h) => {
      const a = await createActive(h),
        cp = await writeCheckpoint(a, { stage: "input-boundary" });
      await initiateAndStop(h, a);
      await h.control.grantTask(h.owner, a.taskId, false);
      await h.control.grantTask(h.owner, a.taskId, true);
      await assert.rejects(
        async () =>
          h.control.checkpoints.resume(
            h.owner,
            a.taskId,
            cp.id,
            await revision(h, a.taskId),
            randomUUID(),
          ),
        /REVOKED|GRANT|APPROVAL|CHECKPOINT|STALE/,
      );
      assert.equal(
        (await h.control.inspect(h.owner, a.taskId)).status,
        "PAUSED",
      );
      return { oldCheckpointRejected: true };
    },
  );
  await scenario(mode, "source-version-change-blocks-resume", async (h) => {
    const source = await asset(h),
      a = await createActive(h, { policy: { ...source, budget: 1 } }),
      cp = await writeCheckpoint(a, { stage: "input-boundary" });
    const pins = await h.query(
      "SELECT * FROM sched_checkpoint_pins WHERE checkpoint_id=?",
      cp.id,
    );
    assert.equal(pins.length, 1);
    assert.equal(pins[0].version_id, source.versionId);
    await initiateAndStop(h, a);
    await changeAsset(h, source.assetId);
    await assert.rejects(
      async () =>
        h.control.checkpoints.resume(
          h.owner,
          a.taskId,
          cp.id,
          await revision(h, a.taskId),
          randomUUID(),
        ),
      /SOURCE|ASSET|CHECKPOINT|STALE/,
    );
    assert.equal((await h.control.inspect(h.owner, a.taskId)).status, "PAUSED");
    return { pinnedVersion: source.versionId, oldVersionBlocked: true };
  });
  await scenario(mode, "expired-approval-blocks-resume", async (h) => {
    const until = Date.now() + 3000,
      a = await createActive(h, {
        policy: {
          budget: 1,
          approvalHash: "a".repeat(64),
          approvalUntil: until,
        },
      }),
      cp = await writeCheckpoint(a, { stage: "input-boundary" });
    await initiateAndStop(h, a);
    await wait(Math.max(0, until - Date.now() + 100));
    await assert.rejects(
      async () =>
        h.control.checkpoints.resume(
          h.owner,
          a.taskId,
          cp.id,
          await revision(h, a.taskId),
          randomUUID(),
        ),
      /APPROVAL|EXPIRED/,
    );
    return { approvalExpiredBeforeRecovery: true };
  });
  await scenario(mode, "budget-exhaustion-blocks-resume", async (h) => {
    const a = await createActive(h, { policy: { budget: 1 } }),
      cp = await writeCheckpoint(a, { stage: "input-boundary" });
    await initiateAndStop(h, a);
    await h.execute(
      "UPDATE sched_policies SET budget=0 WHERE task_id=?",
      a.taskId,
    );
    await assert.rejects(
      async () =>
        h.control.checkpoints.resume(
          h.owner,
          a.taskId,
          cp.id,
          await revision(h, a.taskId),
          randomUUID(),
        ),
      /BUDGET/,
    );
    return {
      budgetExhausted: true,
      injection:
        "decrement persisted budget after checkpoint, preserving policy revision",
    };
  });
  await scenario(mode, "expired-checkpoint-retains-live-pins", async (h) => {
    const source = await asset(h),
      a = await createActive(h, { policy: { ...source, budget: 1 } }),
      cp = await writeCheckpoint(a, { stage: "input-boundary" }, 500);
    await initiateAndStop(h, a);
    await wait(600);
    await h.control.checkpoints.clean(h.owner, 32);
    const [checkpoint] = await h.query(
        "SELECT * FROM sched_checkpoints WHERE id=?",
        cp.id,
      ),
      [pin] = await h.query(
        "SELECT * FROM sched_checkpoint_pins WHERE checkpoint_id=?",
        cp.id,
      );
    assert.ok(
      checkpoint.payload,
      "paused task keeps its expired payload until no longer referenced",
    );
    assert.equal(
      pin.released_ms,
      null,
      "paused task keeps exact source version pin",
    );
    await assert.rejects(
      async () =>
        h.control.checkpoints.resume(
          h.owner,
          a.taskId,
          cp.id,
          await revision(h, a.taskId),
          randomUUID(),
        ),
      /EXPIRED|CHECKPOINT/,
    );
    await h.control.control(
      h.owner,
      a.taskId,
      "cancel",
      randomUUID(),
      await revision(h, a.taskId),
    );
    await h.control.checkpoints.clean(h.owner, 32);
    const [after] = await h.query(
        "SELECT * FROM sched_checkpoints WHERE id=?",
        cp.id,
      ),
      [afterPin] = await h.query(
        "SELECT * FROM sched_checkpoint_pins WHERE checkpoint_id=?",
        cp.id,
      );
    assert.equal(after.state, "PURGED");
    assert.equal(after.payload, null);
    assert.notEqual(afterPin.released_ms, null);
    return { liveTaskRetainedPin: true, terminalCancellationReleasedPin: true };
  });
  await scenario(mode, "expired-cleanup-skips-retained-prefix", async (h) => {
    const a = await createActive(h);
    const ids = [];
    for (let i = 0; i < 35; i++)
      ids.push((await writeCheckpoint(a, { stage: "input-boundary" }, 100)).id);
    await initiateAndStop(h, a);
    await wait(200);
    const b = await createActive(h),
      terminal = await writeCheckpoint(b, { stage: "input-boundary" }, 100);
    await initiateAndStop(h, b);
    await h.control.control(
      h.owner,
      b.taskId,
      "cancel",
      randomUUID(),
      await revision(h, b.taskId),
    );
    await wait(200);
    await h.control.checkpoints.clean(h.owner, 1);
    const [cleaned] = await h.query(
      "SELECT state,payload FROM sched_checkpoints WHERE id=?",
      terminal.id,
    );
    assert.equal(cleaned.state, "PURGED");
    assert.equal(cleaned.payload, null);
    const live = await h.query(
      "SELECT state,payload FROM sched_checkpoints WHERE task_id=?",
      a.taskId,
    );
    assert.equal(live.length, ids.length);
    assert.ok(live.every((x) => x.payload !== null && x.state !== "PURGED"));
    return { retainedPrefix: live.length, terminalPurgedDespiteLimit: 1 };
  });
  await scenario(
    mode,
    "changed-source-recovery-does-not-starve-other-task",
    async (h) => {
      const source = await asset(h),
        a = await createActive(h, { policy: { ...source, budget: 1 } }),
        cp = await writeCheckpoint(a, { stage: "input-boundary" });
      await initiateAndStop(h, a);
      await h.control.checkpoints.resume(
        h.owner,
        a.taskId,
        cp.id,
        await revision(h, a.taskId),
        randomUUID(),
      );
      await changeAsset(h, source.assetId);
      const otherTask = randomUUID();
      await h.control.enqueue(
        h.owner,
        otherTask,
        "verify",
        "synthetic independent task",
      );
      const worker = await h.worker(),
        next = await worker.child.call("claim", { requestId: randomUUID() });
      assert.equal(
        next.taskId,
        otherTask,
        "invalid older recovery cannot block unrelated task",
      );
      const blocked = await h.control.inspect(h.owner, a.taskId);
      assert.notEqual(blocked.status, "RUNNING");
      await worker.child.call("complete", {
        ticket: next,
        result: hash("synthetic independent task"),
      });
      return {
        blockedTaskStatus: blocked.status,
        independentTaskStatus: (await h.control.inspect(h.owner, otherTask))
          .status,
      };
    },
  );
  if (mode === "cloud")
    await scenario(
      mode,
      "postgres-lease-expires-during-lock-wait",
      async (h) => {
        const a = await createActive(h),
          requestId = randomUUID();
        await h.execute(
          "UPDATE sched_executions SET lease_until=floor(extract(epoch from clock_timestamp())*1000)::bigint+700 WHERE id=?",
          a.ticket.executionId,
        );
        const backend = Number(
          (
            await a.worker.child.service.__testPool.query(
              "SELECT pg_backend_pid() pid",
            )
          ).rows[0].pid,
        );
        await runtime.admin.query("BEGIN");
        let pending;
        try {
          await runtime.admin.query(
            "LOCK TABLE hub.sched_head IN ACCESS EXCLUSIVE MODE",
          );
          pending = writeCheckpoint(
            a,
            { stage: "input-boundary" },
            86400000,
            requestId,
          ).then(
            (value) => ({ value }),
            (error) => ({ error }),
          );
          const deadline = Date.now() + 5000;
          let blocked = false;
          while (Date.now() < deadline) {
            await runtime.admin.query("SELECT pg_stat_clear_snapshot()");
            const activity = (
              await runtime.admin.query(
                "SELECT state,wait_event_type FROM pg_stat_activity WHERE pid=$1",
                [backend],
              )
            ).rows[0];
            if (
              activity?.state === "active" &&
              activity.wait_event_type === "Lock"
            ) {
              blocked = true;
              break;
            }
            await wait(25);
          }
          assert.equal(blocked, true);
          await wait(850);
        } finally {
          await runtime.admin.query("ROLLBACK");
        }
        const result = await pending;
        assert.ok(result.error, "lease expires before lock is acquired");
        assert.match(String(result.error), /FENCED|EXPIRED|SESSION/);
        assert.equal(
          Number(
            (
              await h.query(
                "SELECT count(*) n FROM sched_checkpoints WHERE task_id=?",
                a.taskId,
              )
            )[0].n,
          ),
          0,
        );
        return {
          backendPid: backend,
          lockObserved: true,
          workerAlive: !a.worker.child.exited,
          checkpointRows: 0,
          oldLeaseRejected: true,
        };
      },
    );
  await scenario(
    mode,
    "network-disconnect-then-resource-check-recovery",
    async (h) => {
      const source = await asset(h),
        a = await createActive(h, { policy: { ...source, budget: 1 } }),
        cp = await writeCheckpoint(a, { stage: "input-boundary" });
      await initiateAndStop(h, a);
      let received = 0;
      const createEndpoint = () =>
        createServer((_req, res) => {
          received++;
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("synthetic-resource-available");
        });
      let endpoint = createEndpoint();
      await new Promise((ok, no) => {
        endpoint.once("error", no);
        endpoint.listen(0, "127.0.0.1", ok);
      });
      const port = endpoint.address().port;
      const resourceCheck = async () => {
        const response = await fetch(`http://127.0.0.1:${port}/resource`, {
          signal: AbortSignal.timeout(1500),
        });
        if (!response.ok) throw Error("resource network error");
      };
      const store = mode === "local" ? sqliteStore(h.db) : pgStore(h.pool);
      h.control = new Scheduler(store, {
        authority: h.authority,
        mode,
        leaseMs: 30000,
        heartbeatMs: 120000,
        resourceCheck,
      });
      try {
        await new Promise((ok) => endpoint.close(ok));
        const before = await revision(h, a.taskId);
        await assert.rejects(
          () =>
            h.control.checkpoints.resume(
              h.owner,
              a.taskId,
              cp.id,
              before,
              randomUUID(),
            ),
          /RESOURCE|UNAVAILABLE|NETWORK/,
        );
        assert.equal(
          (await h.control.inspect(h.owner, a.taskId)).status,
          "PAUSED",
        );
        assert.equal(
          Number(
            (
              await h.query(
                "SELECT count(*) n FROM sched_executions WHERE task_id=? AND status='ACTIVE'",
                a.taskId,
              )
            )[0].n,
          ),
          0,
        );
        endpoint = createEndpoint();
        await new Promise((ok, no) => {
          endpoint.once("error", no);
          endpoint.listen(port, "127.0.0.1", ok);
        });
        const b = await resumeFrom(h, a, cp.id);
        assert.equal(checkpointPayload(b.loaded).stage, "input-boundary");
        assert.ok(
          received >= 1,
          "actual loopback request observed after network restoration",
        );
        return {
          port,
          resourceServiceStopped: true,
          requestObservedAfterRestart: received,
          oldEpoch: a.ticket.epoch,
          newEpoch: b.ticket.epoch,
        };
      } finally {
        if (endpoint.listening) await new Promise((ok) => endpoint.close(ok));
      }
    },
  );
  if (mode === "local")
    await scenario(
      mode,
      "sqlite-v5-migration-failure-rolls-back",
      async (h) => {
        const file = join(runRoot, "migration-" + randomUUID() + ".sqlite"),
          db = new DatabaseSync(file);
        try {
          db.exec("PRAGMA foreign_keys=ON");
          db.exec(localSchemaV1);
          db.exec(
            "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL)",
          );
          db.exec(schedulerSchemaV2);
          db.prepare("INSERT INTO schema_migrations VALUES(2,?)").run(
            createHash("sha256").update(schedulerSchemaV2).digest("hex"),
          );
          db.exec("PRAGMA user_version=2");
          upgradeControl(db);
          upgradeConsistency(db);
          db.exec(
            "CREATE TRIGGER p138_migration_failure BEFORE INSERT ON schema_migrations WHEN NEW.version=5 BEGIN SELECT RAISE(ABORT,'P138_MIGRATION_FAILURE'); END",
          );
          assert.throws(() => upgradeCheckpoints(db), /P138_MIGRATION_FAILURE/);
          assert.equal(
            Number(db.prepare("PRAGMA user_version").get().user_version),
            4,
          );
          assert.equal(
            db
              .prepare(
                "SELECT name FROM sqlite_master WHERE name='sched_checkpoints'",
              )
              .get(),
            undefined,
          );
          assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
          db.exec("DROP TRIGGER p138_migration_failure");
          upgradeCheckpoints(db);
          assert.equal(
            Number(db.prepare("PRAGMA user_version").get().user_version),
            5,
          );
          return {
            schemaAfterFailure: 4,
            checkpointTablesRolledBack: true,
            retryVersion: 5,
          };
        } finally {
          db.close();
        }
      },
    );
  if (mode === "local")
    await scenario(
      mode,
      "sqlite-open-transaction-killed-rolls-back",
      async (h) => {
        const a = await createActive(h),
          cp = await writeCheckpoint(a, { stage: "input-boundary" }),
          [before] = await h.query(
            "SELECT payload FROM sched_checkpoints WHERE id=?",
            cp.id,
          );
        const env = {
          ...Object.fromEntries(
            ["SystemRoot", "WINDIR", "TEMP", "TMP"]
              .filter((k) => process.env[k])
              .map((k) => [k, process.env[k]]),
          ),
          P138_SQLITE_TRANSACTION_CRASH: "1",
          P138_TEST_DB: h.sqlitePath,
          P138_CHECKPOINT_ID: cp.id,
        };
        const child = fork(resolve("tests/p138-worker.mjs"), [], {
          env,
          execArgv: ["--import", "tsx"],
          stdio: ["ignore", "ignore", "pipe", "ipc"],
          windowsHide: true,
        });
        child.stderr.on("data", () => {});
        const received = await new Promise((ok, no) => {
          const timer = setTimeout(
            () => no(Error("SQLITE_INJECTION_TIMEOUT")),
            10000,
          );
          child.once("message", (m) => {
            clearTimeout(timer);
            ok(m);
          });
          child.once("error", no);
        });
        assert.equal(received.type, "sqlite-transaction-open");
        const exit = new Promise((ok) =>
          child.once("exit", (code, signal) => ok({ code, signal })),
        );
        assert.equal(child.kill(), true);
        const stopped = await exit;
        assert.ok(stopped.code !== null || stopped.signal !== null);
        const [after] = await h.query(
          "SELECT payload FROM sched_checkpoints WHERE id=?",
          cp.id,
        );
        assert.equal(after.payload, before.payload);
        assert.equal(
          h.db.prepare("PRAGMA integrity_check").get().integrity_check,
          "ok",
        );
        return {
          writerPid: received.pid,
          exit: stopped,
          previousCheckpointUnchanged: true,
        };
      },
    );
  if (mode === "cloud")
    await scenario(
      mode,
      "postgres-connection-terminated-mid-checkpoint",
      async (h) => {
        const a = await createActive(h),
          requestId = randomUUID(),
          backend = Number(
            (
              await a.worker.child.service.__testPool.query(
                "SELECT pg_backend_pid() pid",
              )
            ).rows[0].pid,
          );
        await runtime.admin.query("BEGIN");
        let pending;
        try {
          await runtime.admin.query(
            "LOCK TABLE hub.sched_checkpoint_heads IN ACCESS EXCLUSIVE MODE",
          );
          pending = writeCheckpoint(
            a,
            { stage: "input-boundary" },
            86400000,
            requestId,
          ).then(
            (value) => ({ value }),
            (error) => ({ error }),
          );
          const deadline = Date.now() + 7000;
          let blocked = false;
          while (Date.now() < deadline) {
            await runtime.admin.query("SELECT pg_stat_clear_snapshot()");
            const row = (
              await runtime.admin.query(
                "SELECT state,wait_event_type FROM pg_stat_activity WHERE pid=$1",
                [backend],
              )
            ).rows[0];
            if (row?.state === "active" && row.wait_event_type === "Lock") {
              blocked = true;
              break;
            }
            await wait(40);
          }
          assert.equal(blocked, true);
          assert.equal(
            (
              await runtime.admin.query(
                "SELECT pg_terminate_backend($1) terminated",
                [backend],
              )
            ).rows[0].terminated,
            true,
          );
          assert.ok(
            (await pending).error,
            "real terminated connection fails in-flight checkpoint",
          );
        } finally {
          await runtime.admin.query("ROLLBACK");
        }
        assert.equal(
          Number(
            (
              await h.query(
                "SELECT count(*) n FROM sched_checkpoints WHERE task_id=?",
                a.taskId,
              )
            )[0].n,
          ),
          0,
        );
        const cp = await writeCheckpoint(
          a,
          { stage: "input-boundary" },
          86400000,
          requestId,
        );
        assert.ok(cp.id);
        return {
          terminatedBackendPid: backend,
          priorRows: 0,
          retryCheckpoint: cp.id,
        };
      },
    );
}
try {
  runtime = await startDatabase({ directory: join(runRoot, "postgres") });
  const migrations = (
    await runtime.admin.query(
      "SELECT version FROM public.schema_migrations ORDER BY version",
    )
  ).rows.map((x) => x.version);
  assert.ok(migrations.includes("016_task_checkpoints.sql"));
  mark("cloud", "real-postgres-migrations-through-016", {
    last: migrations.at(-1),
    count: migrations.length,
  });
  for (const mode of ["local", "cloud"]) await runMode(mode);
} catch (error) {
  cases.push({ case: "setup", status: "failed", error: safeError(error) });
  console.error("FAIL setup " + safeError(error));
} finally {
  if (runtime)
    await runtime.stop().catch((error) =>
      cases.push({
        case: "database-stop",
        status: "failed",
        error: safeError(error),
      }),
    );
}
const failed = cases.filter((c) => c.status === "failed");
const report = {
  suite: "P1.3.8 checkpoints",
  generatedAt: new Date().toISOString(),
  status: failed.length ? "failed" : "passed",
  cases,
};
await writeFile(
  join(evidence, "checkpoints.json"),
  JSON.stringify(report, null, 2) + "\n",
  "utf8",
);
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
