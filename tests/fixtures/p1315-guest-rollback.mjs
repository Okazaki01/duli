import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PROJECT = resolve("C:/DuliLab");
const CONTROL = resolve("C:/DuliLabControl");
const ENDPOINT = "http://127.0.0.1:19371";
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EFFECT_KEY = /^[0-9a-f]{64}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const CONTEXT_SCHEMA = "duli-p15-guest-rollback-context-v1";
const EVIDENCE_SCHEMA = "duli-p15-guest-rollback-observation-v1";

function equalPath(a, b) {
  return resolve(a).toLowerCase() === resolve(b).toLowerCase();
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function safeError(error) {
  for (const candidate of [error?.code, error?.message]) {
    if (typeof candidate === "string" && SAFE_CODE.test(candidate)) return candidate;
  }
  return "GUEST_ROLLBACK_ERROR";
}

async function existingRegular(path) {
  try {
    const info = await lstat(path);
    return info.isFile() && !info.isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}

async function assertRealDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) fail("DIRECTORY_NOT_REAL");
  if (!equalPath(await realpath(path), path)) fail("DIRECTORY_PATH_MISMATCH");
}

async function gate() {
  if (
    process.platform !== "win32" ||
    process.env.COMPUTERNAME !== "DULI-FAULTLAB" ||
    hostname().toUpperCase() !== "DULI-FAULTLAB"
  ) fail("GUEST_IDENTITY_REQUIRED");
  if (!equalPath(process.cwd(), PROJECT) || !equalPath(await realpath(process.cwd()), PROJECT)) {
    fail("GUEST_PROJECT_CWD_REQUIRED");
  }
  const admissionPath = join(PROJECT, "work", "tasks", "duli-p1516", "evidence", "environment-admission.json");
  if (!(await existingRegular(admissionPath))) fail("ENVIRONMENT_ADMISSION_REQUIRED");
  const admission = JSON.parse(await readFile(admissionPath, "utf8"));
  if (admission?.schema !== "duli-p15-environment-admission-v1" || admission?.status !== "GRANTED") {
    fail("ENVIRONMENT_ADMISSION_NOT_GRANTED");
  }
  await assertRealDirectory(join(PROJECT, "work", "tasks", "duli-p1516", "tmp"));
  await assertRealDirectory(CONTROL);
}

function locations(runId) {
  const root = join(PROJECT, "work", "tasks", "duli-p1516", "tmp", "guest-rollback-" + runId);
  return {
    root,
    data: join(root, "data"),
    hub: join(root, "data", "hub"),
    witness: join(root, "witness"),
    temp: join(root, "temp"),
    home: join(root, "home"),
    context: join(CONTROL, "rollback-" + runId + ".json"),
  };
}

async function writeNew(path, value) {
  // On Windows, the private context relies on the pre-provisioned CONTROL ACL.
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value, null, 2) + "\n", "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

async function readContext(runId, paths) {
  if (!(await existingRegular(paths.context))) fail("PRIVATE_CONTEXT_REQUIRED");
  const context = JSON.parse(await readFile(paths.context, "utf8"));
  if (
    context?.schema !== CONTEXT_SCHEMA ||
    context.runId !== runId ||
    context.businessRoot !== "P15-rollback-" + runId ||
    context.endpoint !== ENDPOINT ||
    !equalPath(context.data, paths.data) ||
    !equalPath(context.witness, paths.witness) ||
    typeof context.master !== "string" ||
    !RUN_ID.test(context.effectTask) ||
    !RUN_ID.test(context.cancelTask) ||
    context.effectTask === context.cancelTask
  ) fail("PRIVATE_CONTEXT_INVALID");
  const master = Buffer.from(context.master, "base64");
  if (master.length !== 32 || master.toString("base64") !== context.master) fail("PRIVATE_CONTEXT_INVALID");
  for (const path of [paths.root, paths.data, paths.hub, paths.witness, paths.temp, paths.home]) {
    await assertRealDirectory(path);
  }
  const preparedPath = join(paths.root, "prepared.json");
  if (!(await existingRegular(preparedPath))) fail("PREPARED_EVIDENCE_REQUIRED");
  const prepared = JSON.parse(await readFile(preparedPath, "utf8"));
  if (prepared.phase !== "prepare" || prepared.runId !== runId ||
      prepared.effect?.taskId !== context.effectTask || prepared.effect?.status !== "QUEUED" ||
      prepared.cancel?.taskId !== context.cancelTask || prepared.cancel?.status !== "QUEUED") {
    fail("PREPARED_CONTEXT_MISMATCH");
  }
  return context;
}

function cliEnvironment(context, paths) {
  const allow = /^(SystemRoot|WINDIR|PATH|PATHEXT|COMSPEC)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allow.test(key)));
  return {
    ...env,
    APPDATA: paths.home,
    LOCALAPPDATA: paths.home,
    USERPROFILE: paths.home,
    TEMP: paths.temp,
    TMP: paths.temp,
    TMPDIR: paths.temp,
    DULI_SCHED_DATA: paths.data,
    CPA_VAULT_KEY: context.master,
    DULI_EFFECT_WITNESS: paths.witness,
    DULI_EFFECT_ENDPOINT: ENDPOINT,
  };
}

function parseLines(text) {
  const records = [];
  let nonJsonLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); }
    catch { nonJsonLines++; }
  }
  return { records, nonJsonLines };
}

async function cli(context, paths, args) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", join(PROJECT, "scripts", "duli-scheduler.mjs"), "local", ...args],
    { cwd: PROJECT, env: cliEnvironment(context, paths), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const capture = (stream) => new Promise((done, reject) => {
    let value = "";
    let oversized = false;
    stream.setEncoding("utf8");
    stream.on("data", (part) => {
      const remain = 1024 * 1024 - value.length;
      if (part.length > remain) oversized = true;
      if (remain > 0) value += part.slice(0, remain);
    });
    stream.once("error", reject);
    stream.once("end", () => done({ value, oversized }));
  });
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  const exited = new Promise((done, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => done({ code, signal }));
  });
  const [exit, out, err] = await Promise.all([exited, stdout, stderr]);
  if (out.oversized || err.oversized) fail("CLI_OUTPUT_LIMIT");
  const output = parseLines(out.value);
  const errors = parseLines(err.value);
  const codes = errors.records
    .filter((item) => item && typeof item === "object" && typeof item.code === "string" && SAFE_CODE.test(item.code))
    .map((item) => item.code);
  return {
    exitCode: exit.code,
    signal: exit.signal,
    records: output.records,
    nonJsonStdout: output.nonJsonLines,
    errorCode: codes[0] ?? null,
  };
}

function observation(result) {
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    errorCode: result.errorCode,
    nonJsonStdout: result.nonJsonStdout,
    processed: result.records
      .filter((item) => item && typeof item === "object" && Number.isSafeInteger(item.processed))
      .map((item) => item.processed),
  };
}

function requireCli(result) {
  if (result.exitCode !== 0 || result.signal || result.nonJsonStdout) {
    fail(result.errorCode ?? "CLI_OPERATION_FAILED");
  }
}

async function inspect(context, paths, taskId) {
  const result = await cli(context, paths, ["inspect", taskId]);
  requireCli(result);
  const value = result.records.at(-1);
  if (!value || value.taskId !== taskId || typeof value.status !== "string" ||
      !Number.isSafeInteger(value.revision)) fail("INSPECT_RESPONSE_INVALID");
  return {
    taskId,
    status: value.status,
    revision: value.revision,
    attempt: Number.isSafeInteger(value.attempt) ? value.attempt : null,
    epoch: Number.isSafeInteger(value.epoch) ? value.epoch : null,
  };
}

function effectForTask(paths, taskId) {
  const db = new DatabaseSync(join(paths.hub, "hub.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT effect_key,state FROM sched_effects WHERE task_id=? ORDER BY effect_key").all(taskId);
    if (rows.some((row) => typeof row.effect_key !== "string" || !EFFECT_KEY.test(row.effect_key))) {
      fail("LOCAL_EFFECT_KEY_INVALID");
    }
    return {
      count: rows.length,
      effectKey: rows.length === 1 ? rows[0].effect_key : null,
      state: rows.length === 1 ? rows[0].state : null,
    };
  } finally {
    db.close();
  }
}

async function intentObservation(paths, effectKey = null) {
  const entries = await readdir(paths.witness, { withFileTypes: true });
  const intents = entries.filter((entry) => entry.isFile() && /^[0-9a-f]{64}\.intent$/.test(entry.name));
  return {
    anyIntent: intents.length > 0,
    count: intents.length,
    effectIntentPresent: effectKey ? intents.some((entry) => entry.name === effectKey + ".intent") : null,
  };
}

async function verifyUpstreamEffect(effectKey) {
  const response = await fetch(ENDPOINT + "/effects/" + effectKey, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 200) fail("UPSTREAM_LOOKUP_UNCONFIRMED");
  const data = await response.json();
  if (data?.key !== effectKey || data?.state !== "CONFIRMED_SUCCESS" ||
      typeof data?.receipt !== "string" || !data.receipt) fail("UPSTREAM_LOOKUP_UNCONFIRMED");
  return { keyPresent: true, state: data.state };
}

async function prepare(runId, paths) {
  if (await exists(paths.context)) fail("PRIVATE_CONTEXT_ALREADY_EXISTS");
  await mkdir(paths.root);
  for (const path of [paths.data, paths.witness, paths.temp, paths.home]) await mkdir(path);
  const master = randomBytes(32);
  const context = {
    schema: CONTEXT_SCHEMA,
    runId,
    master: master.toString("base64"),
    effectTask: randomUUID(),
    cancelTask: randomUUID(),
    effectRequest: randomUUID(),
    cancelRequest: randomUUID(),
    businessRoot: "P15-rollback-" + runId,
    endpoint: ENDPOINT,
    data: paths.data,
    witness: paths.witness,
  };
  const { LocalHub } = await import("../../apps/zhiheng/server/modules/assets/local.ts");
  const hub = new LocalHub(paths.hub, master);
  await hub.close();
  await writeNew(paths.context, context);

  requireCli(await cli(context, paths, ["enable-checkpoints"]));
  requireCli(await cli(context, paths, ["enable-security"]));
  const effectCreated = await cli(context, paths, [
    "enqueue", context.effectTask, "verify", "P15 synthetic external effect " + runId, context.effectRequest,
  ]);
  requireCli(effectCreated);
  if (effectCreated.records.at(-1)?.taskId !== context.effectTask) fail("EFFECT_TASK_CREATE_MISMATCH");
  const cancelCreated = await cli(context, paths, [
    "enqueue", context.cancelTask, "summarize", "P15 synthetic cancellation " + runId, context.cancelRequest,
  ]);
  requireCli(cancelCreated);
  if (cancelCreated.records.at(-1)?.taskId !== context.cancelTask) fail("CANCEL_TASK_CREATE_MISMATCH");
  const witness = await cli(context, paths, ["init-witness"]);
  requireCli(witness);
  if (!RUN_ID.test(witness.records.at(-1)?.witnessId ?? "")) fail("WITNESS_IDENTITY_INVALID");
  requireCli(await cli(context, paths, ["approve", context.effectTask, "60", context.businessRoot]));
  const effect = await inspect(context, paths, context.effectTask);
  const cancel = await inspect(context, paths, context.cancelTask);
  if (effect.status !== "QUEUED" || cancel.status !== "QUEUED") fail("PREPARE_TASKS_NOT_QUEUED");
  const intents = await intentObservation(paths);
  if (intents.anyIntent) fail("PREPARE_UNEXPECTED_INTENT");

  const evidence = {
    schema: EVIDENCE_SCHEMA,
    phase: "prepare",
    runId,
    recordedAt: new Date().toISOString(),
    effect,
    cancel,
    businessRoot: context.businessRoot,
    intent: intents,
  };
  const evidencePath = join(paths.root, "prepared.json");
  await writeNew(evidencePath, evidence);
  return { phase: "prepare", runId, evidencePath };
}

async function execute(runId, paths, context) {
  if (await exists(join(paths.root, "executed.json"))) fail("EXECUTION_ALREADY_RECORDED");
  await writeNew(join(paths.root, "executing.json"), {
    schema: EVIDENCE_SCHEMA, phase: "execute-start", runId, recordedAt: new Date().toISOString(),
  });
  const evidence = {
    schema: EVIDENCE_SCHEMA,
    phase: "execute",
    runId,
    startedAt: new Date().toISOString(),
    endedAt: null,
    effect: { taskId: context.effectTask },
    cancel: { taskId: context.cancelTask },
    completed: false,
    errorCode: null,
  };
  try {
    const started = await inspect(context, paths, context.effectTask);
    if (started.status !== "QUEUED") fail("EFFECT_TASK_NOT_QUEUED");
    const result = await cli(context, paths, ["run", "verify", "--external", "--once"]);
    evidence.effect.run = observation(result);
    requireCli(result);
    evidence.effect.after = await inspect(context, paths, context.effectTask);
    if (evidence.effect.after.status !== "SUCCEEDED") fail("EFFECT_TASK_NOT_SUCCEEDED");
    const localEffect = effectForTask(paths, context.effectTask);
    evidence.effect.localEffect = localEffect;
    if (localEffect.count !== 1 || localEffect.state !== "CONFIRMED_SUCCESS") fail("LOCAL_EFFECT_UNCONFIRMED");
    evidence.effect.intent = await intentObservation(paths, localEffect.effectKey);
    if (!evidence.effect.intent.effectIntentPresent) fail("EFFECT_INTENT_MISSING");
    evidence.effect.upstream = await verifyUpstreamEffect(localEffect.effectKey);
    const beforeCancel = await inspect(context, paths, context.cancelTask);
    if (beforeCancel.status !== "QUEUED") fail("CANCEL_TASK_NOT_QUEUED");
    const cancellation = await cli(context, paths, ["cancel", context.cancelTask, String(beforeCancel.revision)]);
    evidence.cancel.request = observation(cancellation);
    requireCli(cancellation);
    evidence.cancel.after = await inspect(context, paths, context.cancelTask);
    if (evidence.cancel.after.status !== "CANCELLED") fail("CANCEL_NOT_CONFIRMED");
    evidence.completed = true;
  } catch (error) {
    evidence.errorCode = safeError(error);
  }
  evidence.endedAt = new Date().toISOString();
  const evidencePath = join(paths.root, "executed.json");
  await writeNew(evidencePath, evidence);
  if (!evidence.completed) process.exitCode = 1;
  return { phase: "execute", runId, evidencePath, completed: evidence.completed, errorCode: evidence.errorCode };
}

async function probe(runId, paths, context) {
  if (await exists(join(paths.root, "probe.json"))) fail("PROBE_ALREADY_RECORDED");
  await writeNew(join(paths.root, "probing.json"), {
    schema: EVIDENCE_SCHEMA, phase: "probe-start", runId, recordedAt: new Date().toISOString(),
  });
  const evidence = {
    schema: EVIDENCE_SCHEMA,
    phase: "probe",
    runId,
    startedAt: new Date().toISOString(),
    endedAt: null,
    effect: { taskId: context.effectTask, runAttempted: false },
    cancel: { taskId: context.cancelTask, runAttempted: false },
    errorCode: null,
    interpretation: "Observation only; external key comparison and ledger counts are assessed outside the guest snapshot.",
  };
  try {
    evidence.effect.before = await inspect(context, paths, context.effectTask);
    evidence.cancel.before = await inspect(context, paths, context.cancelTask);
    evidence.effect.localEffectBefore = effectForTask(paths, context.effectTask);
    evidence.effect.intentBefore = await intentObservation(paths, evidence.effect.localEffectBefore.effectKey);
    await writeNew(join(paths.root, "probe-before.json"), {
      schema: EVIDENCE_SCHEMA,
      phase: "probe-before",
      runId,
      recordedAt: new Date().toISOString(),
      effect: {
        taskId: context.effectTask,
        before: evidence.effect.before,
        localEffectBefore: evidence.effect.localEffectBefore,
        intentBefore: evidence.effect.intentBefore,
      },
      cancel: { taskId: context.cancelTask, before: evidence.cancel.before },
    });
    evidence.effect.beforeRun = await inspect(context, paths, context.effectTask);
    if (evidence.effect.before.status === "QUEUED" && evidence.effect.beforeRun.status === "QUEUED") {
      evidence.effect.runAttempted = true;
      const run = await cli(context, paths, ["run", "verify", "--external", "--once"]);
      evidence.effect.run = observation(run);
    }
    evidence.effect.after = await inspect(context, paths, context.effectTask);
    evidence.effect.localEffectAfter = effectForTask(paths, context.effectTask);
    evidence.effect.intentAfter = await intentObservation(paths, evidence.effect.localEffectAfter.effectKey);
    evidence.cancel.beforeRun = await inspect(context, paths, context.cancelTask);
    if (evidence.cancel.before.status === "QUEUED" && evidence.cancel.beforeRun.status === "QUEUED") {
      evidence.cancel.runAttempted = true;
      const run = await cli(context, paths, ["run", "summarize", "--once"]);
      evidence.cancel.run = observation(run);
    }
    evidence.cancel.after = await inspect(context, paths, context.cancelTask);
  } catch (error) {
    evidence.errorCode = safeError(error);
  }
  evidence.endedAt = new Date().toISOString();
  const evidencePath = join(paths.root, "probe.json");
  await writeNew(evidencePath, evidence);
  if (evidence.errorCode) process.exitCode = 1;
  return { phase: "probe", runId, evidencePath, errorCode: evidence.errorCode };
}

async function main() {
  await gate();
  const [phase, inputId, ...extra] = process.argv.slice(2);
  const runId = typeof inputId === "string" ? inputId.toLowerCase() : "";
  if (!["prepare", "execute", "probe"].includes(phase) || !RUN_ID.test(runId) || extra.length) {
    fail("USAGE_PREPARE_EXECUTE_PROBE_RUN_UUID");
  }
  const paths = locations(runId);
  if (phase === "prepare") return prepare(runId, paths);
  const context = await readContext(runId, paths);
  if (phase === "execute") return execute(runId, paths, context);
  return probe(runId, paths, context);
}

main().then(
  (result) => process.stdout.write(JSON.stringify(result) + "\n"),
  (error) => {
    process.stderr.write(JSON.stringify({ component: "guest-rollback", code: safeError(error) }) + "\n");
    process.exitCode = 1;
  },
);
