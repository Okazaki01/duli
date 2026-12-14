import { nativeProcess } from "../packages/scheduler/native-process.mjs";
import { bootIdentity } from "../packages/scheduler/boot.mjs";
import { S3ObjectStore } from "../services/api/src/hub/s3-store.ts";
import { verifyRecoveryObject } from "../services/api/src/hub/recovery-resource.ts";
import {
  sendExternal,
  reconcileExternal,
  witnessIdentity,
} from "../packages/scheduler/external.mjs";
import {
  stopChildProcess,
  stopOwnedContainer,
} from "../packages/scheduler/src/termination.ts";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
const docker = (...a) =>
  promisify(execFile)("docker", a, { windowsHide: true, timeout: 10000 });
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { lstat,readFile } from "node:fs/promises";
import {FIXED_WORKER_SHA256} from '../packages/scheduler/native-integrity.mjs';
import { fileURLToPath } from "node:url";
import pg from "pg";
import { LocalCoordinator } from "../apps/zhiheng/server/modules/assets/coordinator.ts";
import { loadVaultKey } from "../apps/zhiheng/server/vault.ts";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { recoveryStore, recoveryCommands, recoveryClientConfig } from '../packages/scheduler/src/recovery-store.ts';
import { pgStore } from "../packages/scheduler/src/stores.ts";
import { dispatch } from "../packages/scheduler/src/dispatch.ts";
const [mode, op, ...args] = process.argv.slice(2);
if(mode==='cloud')throw Error('ACCOUNT_TASK_RECOVERY_FROZEN');
if(args.includes('--external') || op==='approve')throw Error('EXTERNAL_EFFECT_SAFETY_FROZEN');
if (
  !["local", "cloud"].includes(mode) ||
  ![
    "enqueue",
    "run",
    "inspect",
    "health",
    "revoke",
    "maintain",
    "cancel",
    "pause",
    "resume",
    "approve",
    "reconcile",
    "control-info",
    "init-witness",
    "enable-consistency",
    "enable-checkpoints",
    "enable-security",
    "enable-events",
    "events-dispatch",
    "events-dead",
    "events-retry",
    "events-clean",
    "notifications",
    "system-notice",
    "security-audit",
    "checkpoints",
    "recover",
    "recover-stop",
    "recover-boot",
    "recover-orphan",
    "clean-checkpoints",
    "outbox",
    "candidate",
    "approve-artifact",
    "enable-recovery-ledger",
    "recovery-projection",
  ].includes(op)
)
  throw Error(
    "Usage: local|cloud enqueue|run|inspect|health|revoke|maintain ...",
  );
let local, pool, invoke, owner, authority, pendingLaunch;
try {
  if (mode === "local") {
    const dir = resolve(
      process.env.DULI_SCHED_DATA ??
        join(process.env.APPDATA, "ZhihengCPA", "data"),
    );
    await lstat(join(dir, "hub", "hub.db"));
    if (!process.env.CPA_VAULT_KEY)
      await lstat(
        join(dir, process.platform === "win32" ? "vault.dpapi" : "vault.key"),
      );
    local = new LocalCoordinator(join(dir, "hub"), loadVaultKey(dir));
    const info = (
      await local.call({
        trustedScheduler: true,
        method: "GET",
        url: "/internal-scheduler-identity",
      })
    ).json;
    ({ authority } = info);
    owner = authority;
    invoke = async (op, ...a) =>
      (
        await local.call({
          trustedScheduler: true,
          generation: info.generation,
          method: "POST",
          url: "/internal-scheduler",
          json: { op, args: a },
        })
      ).json;
  } else {
    if (!process.env.SCHEDULER_DATABASE_URL || !process.env.DULI_SCHED_OWNER)
      throw Error(
        "Trusted coordinator requires SCHEDULER_DATABASE_URL and DULI_SCHED_OWNER",
      );
    pool = new pg.Pool({
      connectionString: process.env.SCHEDULER_DATABASE_URL,
      max: 3,
      connectionTimeoutMillis: 4000,
    });
    authority = (await pool.query("SELECT id FROM hub.instance")).rows[0].id;
    owner = process.env.DULI_SCHED_OWNER;
    const cloudStore = pgStore(pool);
    const engine = recoveryCommands(new Scheduler(recoveryStore(cloudStore,authority,recoveryClientConfig(authority,'cloud')), {
      authority,
      mode,
      resourceCheck: async (actor, asset, version) => {
        const info = await cloudStore.transaction(async (tx) => {
          await tx.scope(actor);
          return (
            await tx.query(
              "SELECT hub.sched_resource_info(?,?) data",
              asset,
              version,
            )
          )[0].data;
        });
        if (!info) throw Error("ASSET_UNAVAILABLE");
        const store = new S3ObjectStore({
          endpoint: process.env.DULI_S3_ENDPOINT,
          bucket: process.env.DULI_S3_BUCKET,
          region: process.env.DULI_S3_REGION ?? "us-east-1",
          credentials: {
            accessKeyId: process.env.DULI_S3_ACCESS_KEY_ID,
            secretAccessKey: process.env.DULI_S3_SECRET_ACCESS_KEY,
          },
        });
        await verifyRecoveryObject(store, info);
      },
    }),'scheduler',recoveryClientConfig(authority,'cloud'));
    invoke = (op, ...a) => dispatch(engine, { op, args: a });
  }
  if(op==='enable-recovery-ledger')console.log(JSON.stringify(await invoke('recovery:install-ledger')));
  if(op==='recovery-projection')console.log(JSON.stringify(await invoke('recovery:security-projection')));
  if (["cancel", "pause", "resume"].includes(op)) {
    const [id, rev] = args;
    if (!rev) throw Error("Expected revision required");
    console.log(
      JSON.stringify(
        op === "resume"
          ? await invoke("resume", owner, id, Number(rev))
          : await invoke(
              "control",
              owner,
              id,
              op,
              crypto.randomUUID(),
              Number(rev),
            ),
      ),
    );
  }
  if (op === "init-witness")
    console.log(JSON.stringify({ witnessId: await witnessIdentity(true) }));
  if (op === "approve") {
    const [id, minutes = "5"] = args;
    if (
      !Number.isInteger(Number(minutes)) ||
      Number(minutes) < 1 ||
      Number(minutes) > 60
    )
      throw Error("Invalid duration");
    const independentApproval=process.env.DULI_RECOVERY_CLIENT_CONFIG?
      JSON.parse(await readFile(process.env.DULI_RECOVERY_CLIENT_CONFIG,'utf8')).approvalHash:undefined;
    await invoke("setPolicy", owner, id, {
      budget: 1,
      provider: process.env.DULI_EFFECT_ENDPOINT,
      witnessId: await witnessIdentity(),
      businessRoot: args[2] ?? "operator-approved-single-probe",
      approvalHash: independentApproval ?? createHash("sha256")
        .update(
          JSON.stringify([
            authority,
            owner,
            id,
            "operator-explicit",
            process.env.DULI_EFFECT_ENDPOINT,
          ]),
        )
        .digest("hex"),
      approvalUntil: Date.now() + 60000 * Number(minutes),
    });
  }
  if (op === "reconcile")
    console.log(
      JSON.stringify(await reconcileExternal(invoke, owner, args[0])),
    );
  if (op === "control-info")
    console.log(JSON.stringify(await invoke("controlInfo", owner, args[0])));
  if (op === "system-notice") {
    if (
      !["SERVICE_RESTORED", "MAINTENANCE_SCHEDULED", "SYNC_COMPLETED"].includes(
        args[0],
      )
    )
      throw Error("SYSTEM_NOTICE_CODE_REJECTED");
    console.log(
      JSON.stringify(
        await invoke("events:publish", owner, {
          aggregateType: "system",
          aggregateId: owner,
          kind: "SYSTEM_NOTICE",
          requestId: args[1] ?? crypto.randomUUID(),
          payload: { code: args[0] },
        }),
      ),
    );
  }
  if (op === "enable-events")
    console.log(JSON.stringify(await invoke("events:ready", owner)));
  if (op === "events-dispatch")
    console.log(JSON.stringify(await invoke("events:dispatch", 1000)));
  if (op === "events-dead")
    console.log(JSON.stringify(await invoke("events:dead", owner)));
  if (op === "events-retry")
    console.log(
      JSON.stringify(await invoke("events:retry", owner, args[0], args[1])),
    );
  if (op === "events-clean")
    console.log(JSON.stringify(await invoke("events:clean", owner)));
  if (op === "notifications")
    console.log(JSON.stringify(await invoke("events:list", owner)));
  if (op === "enable-security")
    console.log(JSON.stringify(await invoke("security:ready", owner)));
  if (op === "security-audit")
    console.log(JSON.stringify(await invoke("security:audit", owner)));
  if (op === "enable-checkpoints")
    console.log(JSON.stringify(await invoke("recovery:ready", owner)));
  if (op === "checkpoints")
    console.log(JSON.stringify(await invoke("recovery:list", owner, args[0])));
  if (op === "clean-checkpoints")
    console.log(JSON.stringify(await invoke("recovery:clean", owner)));
  if (op === "recover")
    console.log(
      JSON.stringify(
        await invoke(
          "recovery:resume",
          owner,
          args[0],
          args[1],
          Number(args[2]),
          args[3] ?? crypto.randomUUID(),
        ),
      ),
    );
  if (op === "recover-stop")
    console.log(
      JSON.stringify(
        await invoke(
          "recovery:initiate",
          owner,
          args[0],
          Number(args[1]),
          args[2] ?? crypto.randomUUID(),
        ),
      ),
    );
  if (op === "recover-orphan") {
    if (mode !== "local") throw Error("LOCAL_NATIVE_RECOVERY_ONLY");
    const boot = await bootIdentity(),
      r = await invoke("recovery:runtime", owner, args[0]);
    if (!r || r.host_id !== boot.hostId || r.boot_id !== boot.bootId)
      throw Error("WRONG_HOST_OR_BOOT");
    const t = await invoke("inspect", owner, args[0]);
    if (t.status === "RUNNING")
      await invoke(
        "control",
        owner,
        args[0],
        "pause",
        crypto.randomUUID(),
        t.revision,
      );
    const active = await invoke("recovery:runtime", owner, args[0]);
    if (!active || active.execution_id !== r.execution_id)
      throw Error("STALE_CLEANUP");
    const process = await nativeProcess("stop", Number(r.pid), r.process_birth),
      containers = [];
    if (r.container_name) {
      if (!r.container_id) throw Error("CONTAINER_STOP_PROOF_REQUIRED");
      const box = await stopOwnedContainer(
        r.container_name,
        r.container_id,
        "duli.termination.attempt",
        r.execution_id,
        1,
      );
      containers.push(box);
    }
    console.log(
      JSON.stringify(
        await invoke(
          "recovery:nativeStopped",
          owner,
          args[0],
          boot.hostId,
          boot.bootId,
          JSON.stringify({ process, containers }),
        ),
      ),
    );
  }
  if (op === "recover-boot") {
    const actual = await bootIdentity();
    console.log(
      JSON.stringify(
        await invoke(
          "recovery:afterBoot",
          owner,
          args[0],
          actual.hostId,
          args[1],
          actual.bootId,
        ),
      ),
    );
  }
  if (op === "enable-consistency")
    console.log(JSON.stringify(await invoke("consistency:ready", owner)));
  if (op === "candidate")
    console.log(
      JSON.stringify(await invoke("consistency:candidate", owner, args[0])),
    );
  if (op === "approve-artifact")
    console.log(
      JSON.stringify(
        await invoke(
          "consistency:approve",
          owner,
          args[0],
          args[1],
          Number(args[2]),
        ),
      ),
    );
  if (op === "outbox") {
    let applied = 0;
    while (applied < 1000) {
      const e = await invoke("consistency:deliver", owner);
      if (!e) break;
      await invoke("consistency:consume", owner, e.eventId);
      await invoke("consistency:ack", owner, e.eventId, e.token);
      applied++;
    }
    console.log(JSON.stringify({ delivered: applied }));
  }
  if (op === "enqueue") {
    const [id, cap, input = ""] = args;
    console.log(
      JSON.stringify({
        taskId: await invoke(
          "enqueue",
          owner,
          id,
          cap,
          input,
          ...(args[3] ? [args[3]] : []),
        ),
      }),
    );
  }
  if (op === "inspect")
    console.log(JSON.stringify(await invoke("inspect", owner, args[0])));
  if (op === "revoke") await invoke("revoke", args[0]);
  if (op === "health")
    console.log(JSON.stringify(await invoke("health", args[0])));
  if (op === "maintain") await invoke("maintain");
  if (op === "run") {
    const cap = args[0];
    if (!["verify", "summarize"].includes(cap))
      throw Error("Unsupported capability");
    const slot = Number(process.env.DULI_SCHED_SLOT ?? 1);
    if (!Number.isInteger(slot) || slot < 1 || slot > 8)
      throw Error("Invalid worker slot");
    if (args.includes("--sandbox") && !args.includes("--external"))
      throw Error("SANDBOX_REQUIRES_EFFECT_PLAN");
    const hex = createHash("sha256")
      .update(JSON.stringify([authority, owner, hostname(), cap, slot]))
      .digest("hex");
    const worker = [
        hex.slice(0, 8),
        hex.slice(8, 12),
        "4" + hex.slice(13, 16),
        "a" + hex.slice(17, 20),
        hex.slice(20, 32),
      ].join("-");
    const checkpointMode = await invoke("checkpoint-version");
    const boot = checkpointMode ? await bootIdentity() : null;
    const idempotent = await invoke("consistency-version");
    const holdCheckpointMs = args.includes("--hold-checkpoint-ms")
      ? Number(args[args.indexOf("--hold-checkpoint-ms") + 1])
      : 0;
    if (
      !Number.isSafeInteger(holdCheckpointMs) ||
      holdCheckpointMs < 0 ||
      holdCheckpointMs > 600000
    )
      throw Error("INVALID_HOLD_TIME");
    const workerFile=fileURLToPath(new URL('../packages/scheduler/worker.mjs',import.meta.url));
    if(createHash('sha256').update(await readFile(workerFile)).digest('hex')!==FIXED_WORKER_SHA256)
      throw Error('FIXED_WORKER_CODE_MISMATCH');
    // Check the actual OS adapter before creating either an enrollment or a
    // child. Keep the per-child birth check as a separate guarded operation.
    if(checkpointMode)await nativeProcess('snapshot',process.pid);
    const secret=await invoke('enrollIdle',worker,owner,args.includes('--external')?[cap,'external']:[cap]);
    pendingLaunch={worker,secret,child:undefined,delivered:false,session:undefined,release:undefined,timer:undefined};
    const env = {};
    for (const k of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
      if (process.env[k]) env[k] = process.env[k];
    const child = fork(
      fileURLToPath(
        new URL("../packages/scheduler/worker.mjs", import.meta.url),
      ),
      [],
      {
        env,
        execArgv: [
          "--permission",
          "--allow-fs-read=" +
            fileURLToPath(
              new URL("../packages/scheduler/worker.mjs", import.meta.url),
            ),
        ],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
      },
    );
    const launch=pendingLaunch;
    launch.child=child;
    let resolveStart,childError,runtimeError;
    const startDelivered=new Promise(done=>{resolveStart=done});
    launch.release=resolveStart;
    // Install close/error observation immediately, before the first await.
    const exited=new Promise(done=>child.once('close',code=>done(code)));
    child.on('error',()=>{childError=true;if(runtimeError)runtimeError();});
    let issued,
      registrationEnded = false,
      stopping = false;
    let registration;
    let active,
      notice,
      monitorBusy,
      externalPromise,
      ackPromise,
      container,
      provision,
      plannedName,
      boundId,
      failedCreate;
    let forced = false;
    const savedBoxes = [];
    const handleNonce = crypto.randomUUID();
    const processBirth = checkpointMode
      ? (await nativeProcess("snapshot", child.pid)).birth
      : null;
    const abort = new AbortController();
    const watch = async () => {
      if (!active || monitorBusy) return;
      monitorBusy = true;
      try {
        const u = await invoke("controlInfo", owner, active.taskId);
        if (
          !u ||
          !(
            ["CANCELLING", "PAUSING"].includes(u.status) ||
            (u.kind === "failure" && u.status === "RUNNING")
          ) ||
          u.execution_id !== active.executionId
        )
          return;
        if (!notice) {
          await invoke(
            "bindRuntime",
            owner,
            active.taskId,
            active.executionId,
            active.epoch,
            child.pid,
            handleNonce,
            boundId ?? "",
            plannedName ?? "",
          );
          notice = u;
          abort.abort();
          if (child.connected) child.send({ control: u.kind });
        }
        if (Date.now() >= Number(u.cleanup_due) && !forced) {
          forced = true;
          await stopChildProcess(child, 2000);
        }
      } catch {
      } finally {
        monitorBusy = false;
      }
    };
    const watchTimer = setInterval(() => void watch(), 150);
    watchTimer.unref();
    launch.timer=watchTimer;
    const end = () => {
      if (stopping) return;
      stopping = true;
      if (child.connected) child.send({ stop: true },()=>{});
      setTimeout(() => child.kill(), 2500).unref();
    };
    process.once("SIGINT", end);
    process.once("SIGTERM", end);
    runtimeError=end;
    console.log(
      JSON.stringify({
        worker,
        authority,
        mode,
        capability: cap,
        pid: child.pid,
      }),
    );
    child.on("message", async (m) => {
      // No registration, claim or tool call can race ahead of a confirmed
      // start write. A failed write releases waiters only into rejection.
      if(!(await startDelivered))return;
      if (m.controlAck && active && notice) {
        ackPromise = invoke(
          "acknowledge",
          owner,
          active.taskId,
          active.executionId,
          active.epoch,
        ).catch(() => {});
        return;
      }
      if (
        m.op === "external" &&
        args.includes("--external") &&
        issued &&
        active &&
        m.args?.[0] === issued &&
        m.args?.[1]?.executionId === active.executionId
      ) {
        try {
          externalPromise = sendExternal(
            invoke,
            owner,
            issued,
            active,
            abort.signal,
          );
          const result = await externalPromise;
          if(result.state!=='CONFIRMED_SUCCESS')console.error(JSON.stringify({component:'scheduler-external',code:result.reason??'EXTERNAL_RESULT_UNKNOWN'}));
          if (child.connected)
            child.send({
              reply: m.id,
              ok: result.state === "CONFIRMED_SUCCESS",
              value: result,
            });
        } catch (error) {
          const reason=error?.code??error?.message;
          console.error(JSON.stringify({component:'scheduler-external',code:typeof reason==='string'&&/^[A-Z][A-Z0-9_]{0,90}$/.test(reason)?reason:'EXTERNAL_REQUEST_REJECTED'}));
          if (child.connected) child.send({ reply: m.id, ok: false });
        }
        return;
      }
      if (m.checkpointReady) {
        const p = m.checkpointReady;
        if (
          active &&
          p.taskId === active.taskId &&
          /^[a-f0-9-]{36}$/.test(p.checkpointId) &&
          Number.isSafeInteger(p.version) &&
          p.version > 0
        )
          console.log(
            JSON.stringify({
              checkpointReady: {
                taskId: active.taskId,
                checkpointId: p.checkpointId,
                version: p.version,
              },
            }),
          );
        return;
      }
      if (m.finished) {
        if (Number.isSafeInteger(m.processed) && m.processed >= 0)
          console.log(JSON.stringify({ processed: m.processed }));
        return;
      }
      try {
        if (!Number.isSafeInteger(m.id) || !Array.isArray(m.args))
          throw Error();
        if (m.op === "register") {
          if (m.args[0] !== worker || m.args[1] !== secret || issued)
            throw Error();
        } else if (
          !issued ||
          m.args[0] !== issued ||
          ![
            "claim",
            "validate",
            "renew",
            "complete",
            "beat",
            "unregister",
            "recovery:write",
            "recovery:load",
          ].includes(m.op)
        )
          throw Error();
        if (m.op === "complete" && container) {
          const proof = await stopOwnedContainer(
            container.name,
            container.id,
            container.label,
            container.expected,
            1,
          );
          if (proof.status !== "stopped") throw Error("CONTAINER_PENDING");
          savedBoxes.push(proof);
          await docker("rm", container.id);
          container = undefined;
        }
        const operation =
          m.op === "claim" && checkpointMode
            ? invoke("claim", m.args[0], m.args[1], {
                pid: child.pid,
                nonce: handleNonce,
                host: boot.hostId,
                boot: boot.bootId,
                birth: processBirth,
                sandbox: args.includes("--sandbox"),
              })
            : invoke(m.op, ...m.args);
        if(m.op==='register')registration=Promise.resolve(operation).then(value=>{issued=value;launch.session=value;return value});
        const value=await(m.op==='register'?registration:operation);
        if(m.op==='unregister'){registrationEnded=true;issued=undefined;}
        if (m.op === "claim" && value) {
          active = value;
          notice = undefined;
          savedBoxes.length = 0;
          plannedName = undefined;
          boundId = undefined;
          failedCreate = undefined;
          provision = undefined;
          forced = false;
          if (
            args.includes("--external") ||
            args.includes("--controlled") ||
            checkpointMode
          ) {
            const t = value;
            // The child has not received its ticket yet. The existing parent bridges
            // this preparation window using the same current ticket and session.
            const bridgeSession=issued;
            let bridgeClosed=false,bridgeBusy=false,bridgeError;
            let bridgeFlight=Promise.resolve();
            const bridgeTimer=setInterval(()=>{
              if(bridgeClosed||bridgeBusy||notice||stopping||active!==t||issued!==bridgeSession||!child.connected||child.exitCode!==null)return;
              bridgeBusy=true;
              bridgeFlight=invoke('renew',bridgeSession,t).catch(error=>{bridgeError=error;bridgeClosed=true;clearInterval(bridgeTimer);abort.abort();}).finally(()=>{bridgeBusy=false;});
            },1000);
            bridgeTimer.unref();
            plannedName = args.includes("--sandbox")
              ? "duli-p136-" + t.executionId
              : undefined;
            provision = (async () => {
              await invoke(
                "bindRuntime",
                owner,
                t.taskId,
                t.executionId,
                t.epoch,
                child.pid,
                handleNonce,
                "",
                plannedName ?? "",
              );
              if (boot)
                await invoke(
                  "recovery:bindHost",
                  owner,
                  t.taskId,
                  t.executionId,
                  t.epoch,
                  boot.hostId,
                  boot.bootId,
                  processBirth,
                );
              if (args.includes("--sandbox")) {
                const name = "duli-p136-" + t.executionId,
                  label = "duli.termination.attempt",
                  expected = t.executionId;
                const { stdout } = await docker(
                  "create",
                  "--pull=never",
                  "--name",
                  name,
                  "--label",
                  label + "=" + expected,
                  "--network",
                  "none",
                  "--read-only",
                  "--cap-drop",
                  "ALL",
                  "--security-opt",
                  "no-new-privileges",
                  "--user",
                  "1000:1000",
                  "--pids-limit",
                  "16",
                  "--memory",
                  "48m",
                  "--cpus",
                  "0.25",
                  "python@sha256:b18b261e1b4974b4f321451ad5251ded85abb22c2b8b262da527dda1d031ab30",
                  "python",
                  "-I",
                  "-B",
                  "-c",
                  "import time;time.sleep(120)",
                );
                container = { name, id: stdout.trim(), label, expected };
                boundId = container.id;
              }
              await invoke(
                "bindRuntime",
                owner,
                t.taskId,
                t.executionId,
                t.epoch,
                child.pid,
                handleNonce,
                boundId ?? "",
                plannedName ?? "",
              );
              await invoke("validate", issued, t);
              if (container) await docker("start", container.id);
            })();
            try {
              await provision;
              bridgeClosed=true;
              clearInterval(bridgeTimer);
              await bridgeFlight;
              if(bridgeError)throw bridgeError;
              if(notice||stopping||!child.connected||child.exitCode!==null)throw Error('PROVISION_INTERRUPTED');
            } catch (e) {
              failedCreate = e;
              throw e;
            } finally {
              bridgeClosed=true;
              clearInterval(bridgeTimer);
              await bridgeFlight;
            }
          }
        }
        if (m.op === "complete") {
          active = undefined;
          savedBoxes.length = 0;
          plannedName = undefined;
          boundId = undefined;
        }
        if (child.connected) child.send({ reply: m.id, ok: true, value },()=>{});
      } catch (error) {
        const reason=error?.code??error?.message;
        console.error(JSON.stringify({component:'scheduler-command',op:m.op,code:typeof reason==='string'&&/^[A-Z][A-Z0-9_]{0,90}$/.test(reason)?reason:'SCHEDULER_COMMAND_REJECTED'}));
        if (child.connected) child.send({ reply: m.id, ok: false },()=>{});
      }
    });
    const startMessage={
      start: true,
      worker,
      secret,
      once: args.includes("--once"),
      external: args.includes("--external"),
      idempotent,
      checkpoints: checkpointMode,
      holdCheckpointMs,
    };
    await new Promise((done,reject)=>{
      if(childError||stopping||!child.connected||child.exitCode!==null||child.signalCode!==null)return reject(Error('WORKER_STARTUP_IPC_FAILED'));
      child.send(startMessage,error=>error?reject(Error('WORKER_STARTUP_IPC_FAILED')):done());
    });
    if(childError||stopping)throw Error('WORKER_STARTUP_IPC_FAILED');
    launch.delivered=true;
    resolveStart(true);
    pendingLaunch=undefined;
    const code = await exited;
    await registration?.catch(()=>{});
    clearInterval(watchTimer);
    abort.abort();
    await externalPromise?.catch(() => {});
    await ackPromise;
    await provision?.catch(() => {});
    const boxes = [...savedBoxes];
    if (plannedName && !container && !boundId && failedCreate) {
      try {
        const info = JSON.parse(
          (await docker("inspect", plannedName)).stdout,
        )[0];
        if (
          info?.Name === "/" + plannedName &&
          info.Config?.Labels?.["duli.termination.attempt"] ===
            active.executionId
        ) {
          boundId = info.Id;
          container = {
            name: plannedName,
            id: boundId,
            label: "duli.termination.attempt",
            expected: active.executionId,
          };
          await invoke(
            "bindRuntime",
            owner,
            active.taskId,
            active.executionId,
            active.epoch,
            child.pid,
            handleNonce,
            boundId,
            plannedName,
          );
        }
      } catch (e) {
        if (
          Number.isInteger(failedCreate.code) &&
          !failedCreate.killed &&
          /No such (object|container)/i.test(e.stderr ?? "")
        )
          boxes.push({
            status: "stopped",
            action: "verified-absent",
            identity: "docker:" + plannedName,
          });
        else
          boxes.push({
            status: "unconfirmed",
            identity: "docker:" + plannedName,
          });
      }
    }
    if (container) {
      const proof = await stopOwnedContainer(
        container.name,
        container.id,
        container.label,
        container.expected,
        1,
      );
      boxes.push(proof);
      if (proof.status === "stopped") await docker("rm", container.id);
    }
    // Revoke the isolated identity even on process failure. A different worker must re-claim via the database.
    if (issued)
      try {
        await invoke("unregister", issued);
      } catch (e) {
        if (
          !["WORKER_SESSION_INVALID", "SCHEDULE_UNAVAILABLE"].includes(
            e.code ?? e.message,
          )
        )
          throw e;
      }
    else if(!registrationEnded) {
      // start may have been written successfully while the actual child died
      // before register. Clear only our enrollment, never a newer slot owner.
      try{const ownSession=await invoke('register',worker,secret);await invoke('unregister',ownSession);}
      catch(e){if(!['REGISTRATION_DENIED','WORKER_SESSION_INVALID'].includes(e.code??e.message))throw e;}
    }
    await invoke("maintain");
    if (active) {
      const u = await invoke("controlInfo", owner, active.taskId).catch(
        () => null,
      );
      if (
        u &&
        (["CANCELLING", "PAUSING"].includes(u.status) ||
          (u.kind === "failure" && u.status === "RUNNING")) &&
        u.execution_id === active.executionId
      ) {
        if (!provision)
          await invoke(
            "bindRuntime",
            owner,
            active.taskId,
            active.executionId,
            active.epoch,
            child.pid,
            handleNonce,
            "",
            "",
          );
        const proc = await stopChildProcess(child);
        if (
          proc.status === "stopped" &&
          boxes.every((b) => b.status === "stopped")
        )
          await invoke(
            "stopped",
            owner,
            active.taskId,
            active.executionId,
            active.epoch,
            JSON.stringify({
              executionId: active.executionId,
              epoch: active.epoch,
              handleNonce,
              process: proc,
              containers: boxes,
            }),
          );
      }
    }
    if ((code !== 0 || childError) && !notice) throw Error("WORKER_EXITED");
  }
} catch (error) {
  const code =
    error instanceof Error
      ? [error.code, error.message].find(
          (value) => typeof value === "string" && /^[A-Z_]{1,80}$/.test(value),
        ) ?? "SCHEDULER_UNAVAILABLE"
      : "SCHEDULER_UNAVAILABLE";
  console.error(JSON.stringify({ component: "scheduler", code }));
  process.exitCode = 1;
} finally {
  if(pendingLaunch){
    const launch=pendingLaunch;
    launch.release?.(false);
    if(launch.timer)clearInterval(launch.timer);
    let processStopped=!launch.child,enrollmentInvalidated=false;
    try{if(launch.child)processStopped=(await stopChildProcess(launch.child,5000)).status==='stopped';}catch{}
    // Consume only this enrollment secret (or use the issued session), never
    // revoke a deterministic Worker ID that another CLI may have replaced.
    try{
      const ownSession=launch.session??await invoke('register',launch.worker,launch.secret);
      await invoke('unregister',ownSession);enrollmentInvalidated=true;
    }catch(error){
      const code=error instanceof Error?(typeof error.code==='string'?error.code:error.message):'';
      enrollmentInvalidated=/^(ENROLLMENT_|REGISTRATION_|WORKER_AUTH|WORKER_DISABLED|WORKER_UNAVAILABLE|WORKER_SESSION|FENCED)/.test(code);
    }
    console.error(JSON.stringify({component:'scheduler',code:processStopped&&enrollmentInvalidated?'WORKER_STARTUP_CLEANED':'WORKER_STARTUP_CLEANUP_UNCONFIRMED',worker:launch.worker,pid:launch.child?.pid??null,processStopped,enrollmentInvalidated}));
    if(!processStopped||!enrollmentInvalidated)process.exitCode=1;
  }
  try {
    await local?.close();
    await pool?.end();
  } catch {
    console.error(
      JSON.stringify({
        component: "scheduler",
        code: "SCHEDULER_CLOSE_UNCONFIRMED",
      }),
    );
    process.exitCode = 1;
  }
}
