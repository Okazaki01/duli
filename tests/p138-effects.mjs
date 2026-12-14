import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
const dir = resolve("work/tasks/duli-p138/effects", randomUUID()),
  data = join(dir, "data"),
  witness = join(dir, "witness");
await mkdir(data, { recursive: true });
await mkdir(witness);
const master = randomBytes(32);
await new LocalHub(join(data, "hub"), master).close();
const external = new DatabaseSync(join(dir, "upstream.db"));
external.exec(
  "CREATE TABLE actions(k TEXT PRIMARY KEY,amount INTEGER NOT NULL CHECK(amount>=0));CREATE TABLE received(k TEXT PRIMARY KEY,receipt TEXT NOT NULL,count INTEGER NOT NULL)",
);
const supervisorCrash = process.argv.includes("--supervisor-crash");
const natural =
    process.argv.includes("--natural-timeout") ||
    process.argv.includes("--record-failure"),
  remoteFailure = process.argv.includes("--unobserved-failure");
let allowLookup = false;
let received;
const observed = new Promise((ok) => (received = ok));
const server = http.createServer(async (req, res) => {
  if (req.method === "POST") {
    let raw = "";
    for await (const b of req) raw += b;
    const { key } = JSON.parse(raw);
    if (remoteFailure) {
      assert.throws(
        () => external.prepare("INSERT INTO actions VALUES(?,?)").run(key, -1),
        /CHECK/,
      );
    } else external.prepare("INSERT INTO actions VALUES(?,?)").run(key, 1);
    external
      .prepare(
        "INSERT INTO received VALUES(?,?,1) ON CONFLICT(k) DO UPDATE SET count=count+1",
      )
      .run(key, "durable-" + key.slice(0, 12));
    received(key);
    if (process.argv.includes("--record-failure")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          key,
          state: "CONFIRMED_SUCCESS",
          receipt: "durable-" + key.slice(0, 12),
        }),
      );
    } /* Intentionally omit receipt after actual commit. */
  } else {
    const k = req.url.split("/").pop(),
      r = external.prepare("SELECT receipt FROM received WHERE k=?").get(k);
    if (!allowLookup) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(r ? 200 : 404, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        key: k,
        state: remoteFailure ? "CONFIRMED_FAILURE" : "CONFIRMED_SUCCESS",
        receipt: r?.receipt,
      }),
    );
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const env = {
  ...process.env,
  CPA_VAULT_KEY: master.toString("base64"),
  DULI_EFFECT_WITNESS: witness,
  DULI_EFFECT_ENDPOINT: "http://127.0.0.1:" + server.address().port,
  DULI_SCHED_DATA: data,
};
function cli(...args) {
  const p = spawn(
    process.execPath,
    ["--import", "tsx", "scripts/duli-scheduler.mjs", "local", ...args],
    { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  p.stdout.on("data", (b) => (log += b));
  p.stderr.on("data", (b) => (log += b));
  const done = once(p, "exit").then(([code]) => ({ code, log }));
  return { p, done };
}
const call = async (...args) => {
  const r = await cli(...args).done;
  assert.equal(r.code, 0, r.log);
  return r.log.trim() ? JSON.parse(r.log.trim().split("\n").at(-1)) : null;
};
let worker;
const id = randomUUID(),
  body = "synthetic-duli:" + id;
const task = () =>
  new DatabaseSync(join(data, "hub", "hub.db"), { readOnly: true });
let timer;
try {
  await call("init-witness");
  await call("enable-checkpoints");
  if (process.argv.includes("--record-failure")) {
    const fault = task();
    fault.close();
    const writable = new DatabaseSync(join(data, "hub", "hub.db"));
    writable.exec(
      "CREATE TRIGGER fail_receipt BEFORE UPDATE ON sched_effects WHEN NEW.state='CONFIRMED_SUCCESS' BEGIN SELECT RAISE(ABORT,'receipt_write_failure'); END",
    );
    writable.close();
  }

  const createKey = randomUUID();
  await call("enqueue", id, "verify", body, createKey);
  await call("enqueue", id, "verify", body, createKey);
  assert.notEqual(
    (await cli("enqueue", id, "verify", body + " changed", createKey).done)
      .code,
    0,
  );

  await call("approve", id);
  worker = cli(
    "run",
    "verify",
    "--external",
    ...(supervisorCrash ? [] : ["--sandbox"]),
    "--once",
  );
  const key = await Promise.race([
    observed,
    new Promise(
      (_, rej) =>
        (timer = setTimeout(
          () => rej(Error("external send not observed")),
          20000,
        )),
    ),
    worker.done.then((x) => {
      throw Error("early exit " + x.log);
    }),
  ]);
  clearTimeout(timer);
  if (supervisorCrash) {
    worker.p.kill("SIGKILL");
    await worker.done;
    const before = await call("inspect", id);
    if (before.status === "RUNNING")
      await cli("cancel", id, String(before.revision)).done;
    await call("maintain");
    const ctl = await call("control-info", id);
    assert.ok(["RUNNING", "CANCELLING"].includes(ctl.status));
    assert.equal(ctl.cleanup_ms, null);
    const unavailable = await call("reconcile", key);
    assert.equal(unavailable.state, "UNKNOWN");
    const duplicate = randomUUID();
    await call("enqueue", duplicate, "verify", body + " changed");
    await call("approve", duplicate);
    const replay = await cli("run", "verify", "--external", "--once").done;
    assert.notEqual(replay.code, 0);
    if (process.argv.includes("--record-failure")) {
      const writable = new DatabaseSync(join(data, "hub", "hub.db"));
      writable.exec("DROP TRIGGER fail_receipt");
      writable.close();
    }
    allowLookup = true;
    const confirmed = await call("reconcile", key);
    assert.equal(confirmed.state, "CONFIRMED_SUCCESS");
    assert.equal(external.prepare("SELECT count FROM received").get().count, 1);
    await writeFile(
      join(dir, "evidence.json"),
      JSON.stringify(
        {
          supervisorKilled: true,
          supervisorExit: worker.p.exitCode,
          supervisorSignal: worker.p.signalCode,
          task: id,
          cleanupState: ctl.status,
          cleanupConfirmed: false,
          unknown: unavailable.state,
          verified: confirmed.state,
          upstreamRequests: 1,
        },
        null,
        2,
      ),
    );
    console.log("PASS", dir);
  } else {
    const pre = await call("inspect", id);
    if (!natural) assert.equal(pre.status, "RUNNING");
    let accepted;
    if (!natural) {
      accepted = await call("cancel", id, String(pre.revision));
      assert.equal(accepted.status, "CANCELLING");
    }
    const exit = await worker.done;
    assert.equal(exit.code, natural ? 1 : 0, exit.log);
    const final = await call("control-info", id);
    assert.equal(final.status, natural ? "PAUSED" : "CANCELLED");
    if (!natural) assert.ok(final.notice_ms);
    const proof = JSON.parse(final.evidence);
    assert.equal(proof.process.status, "stopped");
    assert.equal(proof.containers.length, 1);
    assert.equal(proof.containers[0].status, "stopped");
    let db = task();
    const unknown = db
      .prepare("SELECT state FROM sched_effects WHERE effect_key=?")
      .get(key);
    assert.equal(unknown.state, "UNKNOWN");
    db.close();
    const undecided = await call("reconcile", key);
    assert.equal(undecided.state, "UNKNOWN");
    const dup = randomUUID();
    await call("enqueue", dup, "verify", body + " ");
    await call("approve", dup);
    const retry = await cli("run", "verify", "--external", "--once").done;
    assert.notEqual(retry.code, 0);
    if (process.argv.includes("--record-failure")) {
      const writable = new DatabaseSync(join(data, "hub", "hub.db"));
      writable.exec("DROP TRIGGER fail_receipt");
      writable.close();
    }
    allowLookup = true;
    const settled = await call("reconcile", key);
    assert.equal(
      settled.state,
      remoteFailure ? "CONFIRMED_FAILURE" : "CONFIRMED_SUCCESS",
    );
    assert.equal(external.prepare("SELECT count FROM received").get().count, 1);
    let recoveredAfterReconciliation = null;
    if (natural && !remoteFailure) {
      const paused = await call("inspect", id),
        points = await call("checkpoints", id);
      await call(
        "recover",
        id,
        points[0].id,
        String(paused.revision),
        randomUUID(),
      );
      const resumed = await cli(
        "run",
        "verify",
        "--external",
        "--sandbox",
        "--once",
      ).done;
      assert.equal(resumed.code, 0, resumed.log);
      recoveredAfterReconciliation = await call("inspect", id);
      assert.equal(recoveredAfterReconciliation.status, "SUCCEEDED");
      assert.equal(recoveredAfterReconciliation.attempt, 2);
      assert.equal(
        external.prepare("SELECT count FROM received").get().count,
        1,
      );
    }

    db = task();
    const events = db
      .prepare(
        "SELECT seq,kind,at_ms,execution_id FROM sched_events WHERE task_id=? ORDER BY seq",
      )
      .all(id);
    db.close();
    await writeFile(
      join(dir, "evidence.json"),
      JSON.stringify(
        {
          actual: true,
          recordFailure: process.argv.includes("--record-failure"),
          recoveredAfterReconciliation,
          natural,
          remoteFailure,
          task: id,
          external:
            "independent loopback HTTP service, durable SQLite write; intentionally withheld response",
          sendCount: 1,
          upstreamCommittedActions: external
            .prepare("SELECT count(*) n FROM actions")
            .get().n,
          accepted,
          finalStatus: final.status,
          unknownBeforeLookup: unknown.state,
          queryResult: settled.state,
          processAndContainer: proof,
          events,
        },
        null,
        2,
      ),
    );
    console.log("PASS", dir);
  }
} finally {
  clearTimeout(timer);
  if (worker && worker.p.exitCode === null && worker.p.signalCode === null)
    worker.p.kill();
  server.closeAllConnections();
  server.close();
  external.close();
}
