import { fork } from "node:child_process";
import {
  randomUUID,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { resolve } from "node:path";
import {
  readFileSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { stopChildProcess } from "./src/termination.ts";
import { bootIdentity } from "./boot.mjs";
import { nativeProcess,verifyWindowsProcessAdapter } from "./native-process.mjs";
import {FIXED_WORKER_SHA256} from './native-integrity.mjs';

/** Supervises only the fixed ordinary Worker, through existing execution guards. */
export class OrdinaryTaskHost {
  get availableSlots() {
    return this.runtimeReady
      ? Math.max(0, this.limit - this.active.size - this.pendingCleanup.size)
      : 0;
  }
  constructor({
    engine,
    workerPath,
    processScript,
    maxConcurrent = 2,
    journalDirectory,
    journalKey,
  }) {
    this.engine = engine;
    this.workerPath = resolve(workerPath);
    this.processScript = processScript;
    this.runtimeReady = this.checkRuntime();
    this.limit = maxConcurrent;
    this.active = new Map();
    this.stoppers = new Set();
    this.closed = false;
    this.journalDirectory = journalDirectory;
    this.journalKey = journalKey ? Buffer.from(journalKey) : null;
    this.pendingCleanup = new Map();
    if (this.journalDirectory && this.journalKey?.length === 32) {
      mkdirSync(this.journalDirectory, { recursive: true });
      for (const name of readdirSync(this.journalDirectory)
        .filter((v) => /^[a-f0-9-]{36}\.json$/.test(v))
        .slice(0, 128)) {
        try {
          const raw = readFileSync(join(this.journalDirectory, name), "utf8");
          if (raw.length > 16384) throw Error("CLEANUP_RECORD_LIMIT");
          const envelope = JSON.parse(raw),
            mac = this.mac(envelope.payload);
          if (
            !/^[a-f0-9]{64}$/.test(envelope.mac) ||
            !timingSafeEqual(
              Buffer.from(mac, "hex"),
              Buffer.from(envelope.mac, "hex"),
            )
          )
            throw Error("CLEANUP_RECORD_INVALID");
          const record = JSON.parse(envelope.payload);
          if (name !== record.executionId + ".json")
            throw Error("CLEANUP_RECORD_ID");
          this.pendingCleanup.set(record.executionId, record);
        } catch {
          console.warn("ORDINARY_CLEANUP_RECORD_REJECTED");
        }
      }
    }
    this.cleanupTimer = setInterval(() => {
      void this.reconcileCleanup().catch(() => {});
    }, 500);
    this.cleanupTimer.unref();
  }
  checkRuntime() {
    try {
      return (
        createHash("sha256")
          .update(readFileSync(this.workerPath))
          .digest("hex") ===
          FIXED_WORKER_SHA256 &&
        !!verifyWindowsProcessAdapter(this.processScript)
      );
    } catch {
      return false;
    }
  }
  mac(payload) {
    return createHmac("sha256", this.journalKey)
      .update("DULI-ORDINARY-CLEANUP-1:" + payload)
      .digest("hex");
  }
  rememberCleanup(record) {
    if (!this.journalDirectory || this.journalKey?.length !== 32)
      throw Error("TASK_CLEANUP_STORAGE_REQUIRED");
    const file = join(this.journalDirectory, record.executionId + ".json");
    const payload = JSON.stringify(record);
    if (!existsSync(file)) {
      writeFileSync(
        file + ".pending",
        JSON.stringify({ payload, mac: this.mac(payload) }),
        { mode: 0o600, flush: true },
      );
      renameSync(file + ".pending", file);
    }
    this.pendingCleanup.set(record.executionId, record);
  }
  async reconcileCleanup() {
    if (this.cleanupWork) return this.cleanupWork;
    if (!this.pendingCleanup.size) return;
    this.cleanupWork = this.flushCleanup();
    try {
      await this.cleanupWork;
    } finally {
      this.cleanupWork = undefined;
    }
  }
  async flushCleanup() {
    const engine = await this.engine();
    for (const record of this.pendingCleanup.values()) {
      try {
        if (
          record.authority !== engine.authority ||
          record.mode !== engine.mode
        )
          continue;
        const current = await engine.inspect(record.owner, record.taskId);
        let control = await engine.controlInfo(record.owner, record.taskId);
        if (current.epoch > record.epoch) {
          const file = join(
            this.journalDirectory,
            record.executionId + ".json",
          );
          if (existsSync(file)) renameSync(file, file + ".superseded");
          this.pendingCleanup.delete(record.executionId);
          continue;
        }
        const alreadyStopped =
          control?.execution_id === record.executionId &&
          control.cleanup_ms != null;
        const alreadyCompleted =
          current.status === "SUCCEEDED" && current.epoch === record.epoch;
        if (!alreadyStopped && !alreadyCompleted) {
          if (
            current.epoch !== record.epoch ||
            current.workerId !== record.workerId
          )
            continue;
          await engine.revoke(record.workerId);
          await engine.maintain();
          control = await engine.controlInfo(record.owner, record.taskId);
          if (
            !control ||
            control.execution_id !== record.executionId ||
            Number(control.epoch) !== record.epoch
          )
            continue;
          await engine.stopped(
            record.owner,
            record.taskId,
            record.executionId,
            record.epoch,
            record.proof,
          );
        }
        try {
          unlinkSync(join(this.journalDirectory, record.executionId + ".json"));
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
        }
        this.pendingCleanup.delete(record.executionId);
      } catch {
        /* Keep authenticated exit evidence and retry the same binding. */
      }
    }
  }
  start(owner, taskId) {
    const key = owner + ":" + taskId;
    if (this.closed || this.active.has(key) || !this.availableSlots) return;
    const promise = this.run(owner, taskId)
      .catch(() => console.warn("ORDINARY_TASK_HOST_DEFERRED"))
      .finally(() => this.active.delete(key));
    this.active.set(key, promise);
  }
  async run(owner, taskId) {
    const engine = await this.engine();
    if (this.closed) return;
    if (!this.checkRuntime()) throw Error("FIXED_WORKER_CODE_MISMATCH");
    if (!this.journalDirectory || this.journalKey?.length !== 32)
      throw Error("TASK_CLEANUP_STORAGE_REQUIRED");
    const info = await engine.center.detail(owner, taskId);
    if (!info.enabled || !["QUEUED", "RETRYING"].includes(info.status)) return;
    const worker = randomUUID();
    const secret = await engine.authorize(
      worker,
      owner,
      [info.capability],
      true,
    );
    let boot;
    try{boot=await bootIdentity();}
    catch(e){await engine.revoke(worker).catch(()=>{});throw e;}
    if (this.closed) {
      await engine.revoke(worker);
      return;
    }
    const env = Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP"]
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    );
    const child = fork(this.workerPath, [], {
      env,
      windowsHide: true,
      execArgv: [
        "--permission",
        "--allow-fs-read=" + this.workerPath,
        "--max-old-space-size=128",
      ],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    // A channel error is not process termination. Wait for actual close, and
    // retain the error listener until cleanup so an exit/send race cannot crash the host.
    const ended = new Promise(resolve=>child.once("close",resolve));
    let active,
      session,
      control,
      stopping = false,
      failureCode = "WORKER_EXITED";
    let serial = Promise.resolve();
    let monitor;
    const nonce = randomUUID();
    const ipcFailure = () => {
      failureCode = "WORKER_IPC_CLOSED";
      stopping = true;
      if(child.pid && child.exitCode===null) child.kill();
    };
    child.on("error", ipcFailure);
    const send = message => {
      if(!child.connected || child.exitCode!==null) return false;
      try {child.send(message,error=>{if(error)ipcFailure();});return true;}
      catch {ipcFailure();return false;}
    };
    const reply = (id, ok, value) => {
      send({ reply: id, ok, value });
    };
    const stop = () => {
      send({ control: "shutdown" });
      setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 700).unref();
    };
    this.stoppers.add(stop);
    if (this.closed) stop();
    try {
      const birth = (
        await nativeProcess("snapshot", child.pid, "", this.processScript)
      ).birth;
      const request = async (message) => {
        if (!Number.isSafeInteger(message?.id) || !Array.isArray(message.args))
          return;
        const a = message.args;
        try {
          let value;
          if (message.op === "register") {
            if (session || a[0] !== worker || a[1] !== secret)
              throw Error("WORKER_SCOPE");
            value = session = await engine.register(worker, secret);
          } else {
            if (!session || a[0] !== session) throw Error("WORKER_SCOPE");
            if (message.op === "claim") {
              value = await engine.claim(
                session,
                a[1],
                {
                  pid: child.pid,
                  nonce,
                  host: boot.hostId,
                  boot: boot.bootId,
                  birth,
                  sandbox: false,
                },
                taskId,
              );
              if (value) active = value;
            } else if (["beat", "unregister"].includes(message.op)) {
              value = await engine[message.op](session);
            } else {
              if (
                !active ||
                a[1]?.executionId !== active.executionId ||
                a[1]?.taskId !== taskId ||
                a[1]?.token !== active.token
              )
                throw Error("EXECUTION_SCOPE");
              if (["validate", "renew"].includes(message.op))
                value = await engine[message.op](session, active);
              else if (message.op === "complete") {
                value = await engine.complete(session, active, a[2]);
                active = undefined;
              } else if (message.op === "recovery:write") {
                value = await engine.checkpoints.write(
                  session,
                  active,
                  a[2],
                  a[3],
                );
              } else if (message.op === "recovery:load")
                value = await engine.checkpoints.load(session, active);
              else throw Error("FIXED_WORKER_COMMAND_REQUIRED");
            }
          }
          reply(message.id, true, value);
        } catch (e) {
          if (message.op === "claim") {
            const bound = await engine.center
              .boundExecution(owner, taskId, worker, child.pid, nonce)
              .catch(() => null);
            if (bound)
              active = {
                ...bound,
                authority: engine.authority,
                mode: engine.mode,
                workerId: worker,
              };
          }
          failureCode =
            e instanceof Error && /^[A-Z_]{1,80}$/.test(e.message)
              ? e.message
              : "WORKER_COMMAND_REJECTED";
          reply(message.id, false);
        }
      };
      child.on("message", (message) => {
        if (message?.controlAck && active) {
          const ticket = active;
          serial = serial
            .then(() =>
              engine.acknowledge(
                owner,
                taskId,
                ticket.executionId,
                ticket.epoch,
              ),
            )
            .catch(() => {});
        } else if (message?.op)
          serial = serial.then(() => request(message)).catch(() => {});
      });
      monitor = setInterval(() => {
        if (!active || stopping) return;
        serial = serial
          .then(async () => {
            if (!active || stopping) return;
            const state = await engine.controlInfo(owner, taskId);
            const live = await engine.inspect(owner, taskId);
            if (
              state &&
              (["CANCELLING", "PAUSING"].includes(state.status) ||
                state.kind === "failure") &&
              state.execution_id === active.executionId
            ) {
              control = state;
              stopping = true;
              send({ control: state.kind });
              setTimeout(() => {
                if (child.exitCode === null) child.kill();
              }, 700).unref();
            } else if (!live.authorized) {
              stopping = true;
              stop();
            }
          })
          .catch(stop);
      }, 150);
      monitor.unref();
      if(!this.closed)send({
        start: true,
        worker,
        secret,
        once: true,
        idempotent: true,
        checkpoints: true,
      });
      await ended;
      clearInterval(monitor);
      await serial;
      // Fence the exited process before sweeping. Otherwise a still-valid
      // heartbeat can postpone cleanup until after its real handle is lost.
      if (active) {
        const proof = await stopChildProcess(child);
        this.rememberCleanup({
          owner,
          taskId,
          executionId: active.executionId,
          epoch: active.epoch,
          authority: active.authority,
          mode: active.mode,
          generation: active.generation,
          workerId: worker,
          proof: JSON.stringify({
            executionId: active.executionId,
            epoch: active.epoch,
            handleNonce: nonce,
            process: proof,
            containers: [],
            failureCode,
          }),
        });
      }
      if (session) await engine.unregister(session).catch(() => {});
      await engine.revoke(worker).catch(() => {});
      await this.reconcileCleanup();
    } finally {
      clearInterval(monitor);
      this.stoppers.delete(stop);
      if (child.pid && child.exitCode === null) await stopChildProcess(child);
      if (session) await engine.unregister(session).catch(() => {});
      else await engine.revoke(worker).catch(() => {});
    }
  }
  async close() {
    this.closed = true;
    for (const stop of this.stoppers) stop();
    await Promise.allSettled(this.active.values());
    await this.reconcileCleanup().catch(() => {});
    clearInterval(this.cleanupTimer);
    this.journalKey?.fill(0);
  }
}

export function ordinaryRetryId(owner, task, request) {
  const h = createHash("sha256")
    .update(JSON.stringify(["DULI-ORDINARY-RETRY-1", owner, task, request]))
    .digest("hex");
  return (
    h.slice(0, 8) +
    "-" +
    h.slice(8, 12) +
    "-4" +
    h.slice(13, 16) +
    "-a" +
    h.slice(17, 20) +
    "-" +
    h.slice(20, 32)
  );
}
