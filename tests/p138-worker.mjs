// Actual Worker process. Only the parent scheduler host holds database credentials.
import { randomUUID } from "node:crypto";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

if (process.env.P138_SQLITE_TRANSACTION_CRASH === "1") {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(process.env.P138_TEST_DB);
  db.exec("PRAGMA busy_timeout=5000;BEGIN IMMEDIATE");
  db.prepare(
    "UPDATE sched_checkpoints SET payload='incomplete-write' WHERE id=?",
  ).run(process.env.P138_CHECKPOINT_ID);
  process.send({ type: "sqlite-transaction-open", pid: process.pid });
  setInterval(() => {}, 10000);
} else if (!isMainThread) {
  const [{ DatabaseSync }, { Scheduler }, { sqliteStore }] = await Promise.all([
    import("node:sqlite"),
    import("../packages/scheduler/src/engine.ts"),
    import("../packages/scheduler/src/stores.ts"),
  ]);
  const db = new DatabaseSync(workerData.sqlitePath);
  const scheduler = new Scheduler(sqliteStore(db), workerData.options);
  parentPort.on("message", async ({ id, method, args }) => {
    try {
      if (method === "close") {
        db.close();
        parentPort.postMessage({ id });
        parentPort.close();
        return;
      }
      const value = await (method.startsWith("checkpoint:")
        ? scheduler.checkpoints[method.slice(11)](...args)
        : scheduler[method](...args));
      parentPort.postMessage({ id, value });
    } catch (error) {
      parentPort.postMessage({ id, error: String(error.message || error) });
    }
  });
  parentPort.postMessage({ ready: true });
} else {
  const pending = new Map();
  let workerId, enrollment, session;
  function request(method, args) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      process.send({ type: "request", id, method, args }, (error) => {
        if (error && pending.delete(id)) reject(error);
      });
    });
  }
  async function run(command, args) {
    switch (command) {
      case "init":
        workerId = args.workerId;
        enrollment = args.secret;
        return { pid: process.pid };
      case "register":
        session = await request("register", [workerId, enrollment]);
        return { registered: true };
      case "checkpoint-write":
        return request("checkpoint:write", [
          session,
          args.ticket,
          args.requestId,
          args.payload,
          args.ttlMs,
        ]);
      case "checkpoint-load":
        return request("checkpoint:load", [session, args.ticket]);
      case "enqueue":
        return request("enqueue", [
          args.owner,
          args.taskId,
          args.capability,
          args.input,
          0,
          3600000,
          args.key,
        ]);
      case "claim":
        return request("claim", [session, args.requestId]);
      case "renew":
        return request("renew", [session, args.ticket]);
      case "validate":
        return request("validate", [session, args.ticket]);
      case "complete":
        return request("complete", [session, args.ticket, args.result]);
      case "beat":
        return request("beat", [session]);
      default:
        throw Error("UNKNOWN_WORKER_COMMAND");
    }
  }
  process.on("message", async (message) => {
    if (message.type === "response") {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      if (message.error) item.reject(Error(message.error));
      else item.resolve(message.value);
      return;
    }
    if (message.type !== "command") return;
    try {
      const value = await run(message.command, message.args ?? {});
      process.send({ type: "answer", id: message.id, value });
    } catch (error) {
      process.send({
        type: "answer",
        id: message.id,
        error: String(error.message || error),
      });
    }
  });
  process.on("disconnect", () => process.exit(0));
}
