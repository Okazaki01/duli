// Isolated SQLite + the actual scheduler Worker process. The authority below is
// synthetic; it exercises the required verifier port, not the cloud service.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { Scheduler } from "../packages/scheduler/src/engine.ts";
import { sqliteStore } from "../packages/scheduler/src/stores.ts";
import { schedulerSchemaV2 } from "../packages/scheduler/src/sqlite-schema.ts";
import { controlSchemaV3 } from "../packages/scheduler/src/control-schema.ts";
import { consistencySchemaV4 } from "../packages/scheduler/src/consistency-schema.ts";
import { protectedSchemaV9 } from "../packages/revocable/local-store.ts";
import { MixedInputLedger, installMixedInputLedger, mixedInputMarker } from "../packages/scheduler/src/mixed-input-ledger.ts";

const root = resolve("work/tasks/duli-p1311-r4/tmp", "local-ledger-" + randomUUID());
await mkdir(root, { recursive: true });
const master = randomBytes(32);
const hub = new LocalHub(root, master);
const db = new DatabaseSync(join(root, "hub.db"));
db.exec("PRAGMA busy_timeout=4000;PRAGMA foreign_keys=OFF");
db.exec(schedulerSchemaV2);
db.exec(controlSchemaV3);
db.exec(consistencySchemaV4);
db.exec(protectedSchemaV9);
db.exec("PRAGMA foreign_keys=ON");
const owner = String(db.prepare("SELECT v FROM meta WHERE k='owner'").get().v);
const generation = String(db.prepare("SELECT v FROM meta WHERE k='recoveryGeneration'").get().v);
const sha = (v) => createHash("sha256").update(v).digest("hex");
const task = randomUUID();
const validTasks = new Set([task]);
const localAsset = randomUUID(), localVersion = randomUUID();
const protectedAsset = randomUUID(), protectedVersion = randomUUID(), delivery = randomUUID();
const plainLocal = Buffer.from("r4-private-local-plain-" + randomUUID());
const restrictedPlain = Buffer.from("r4-restricted-plain-" + randomUUID());
const now = new Date().toISOString();

function seed(asset, version, bytes, mime, sourceRef) {
  db.prepare("INSERT INTO assets(id,name,category,revision,source_type,source_ref,rights,created_at,updated_at) VALUES(?,?,?,1,'private',?,'private-use',?,?)")
    .run(asset, "synthetic", "document", sourceRef, now, now);
  db.prepare("INSERT INTO versions(id,asset_id,seq,filename,mime,size_bytes,sha256,state,object_id,created_at,source_ref) VALUES(?,?,1,'fixture',?,?,?,'ACTIVE',?,?,?)")
    .run(version, asset, mime, bytes.length, sha(bytes), randomUUID(), now, sourceRef);
}
seed(localAsset, localVersion, plainLocal, "text/plain", "local-private-source");
seed(protectedAsset, protectedVersion, Buffer.from("only-a-synthetic-encrypted-container"), "application/vnd.duli.protected", "protected-source");
db.prepare("INSERT INTO protected_objects VALUES(?,?,?,?,?)").run(protectedVersion, delivery, sha("ciphertext"), randomUUID(), "ACTIVE");

const keys = generateKeyPairSync("ed25519");
const source = {
  kind: "account", authorityId: randomUUID(), assetId: randomUUID(), versionId: protectedVersion,
  sourceId: randomUUID(), deliveryId: delivery, policyId: randomUUID(), policyRevision: 1,
  authorizationRevision: 1, keyEpoch: 1, evidenceId: randomUUID(),
  classification: "RESTRICTED_SOURCE",
};
const encodedEvidence = (item) => {
  const { signedEvidence, ...claims } = item;
  return Buffer.from(JSON.stringify(claims));
};
source.signedEvidence = sign(null, encodedEvidence(source), keys.privateKey).toString("base64");
const request = {
  requestId: randomUUID(),
  outputPolicy: { policyId: randomUUID(), revision: 1, classification: "RESTRICTED_DERIVED" },
  inputs: [
    { localAssetId: localAsset, localVersionId: localVersion, format: "txt", contentHash: sha(plainLocal), contentLength: plainLocal.length,
      source: { kind: "local", authorityId: owner, assetId: localAsset, versionId: localVersion, authorizationRevision: 1, policyId: randomUUID(), policyRevision: 1, classification: "ORDINARY_PRIVATE" } },
    { localAssetId: protectedAsset, localVersionId: protectedVersion, format: "txt", contentHash: sha(restrictedPlain), contentLength: restrictedPlain.length, source },
  ],
};
let sourceRevision = 1, disabled = false, expiredDecision = false, pauseVerifier = false, entered, release;
let decisionDeadlines;
let verifierCalls = 0;
const verifier = async (evidence, binding) => {
  verifierCalls++;
  assert.equal(binding.localAuthority, owner);
  assert.equal(binding.generation, generation);
  assert.ok(validTasks.has(binding.taskId));
  if (binding.phase === "CREATE") {
    assert.equal(binding.executionId, null);
    assert.equal(binding.epoch, null);
  } else {
    assert.equal(binding.phase, "READ");
    assert.ok(binding.executionId && binding.epoch > 0);
  }
  if (!verify(null, encodedEvidence(evidence), keys.publicKey, Buffer.from(evidence.signedEvidence, "base64"))) throw Error("BAD_ACCOUNT_SIGNATURE");
  for (const field of ["authorityId", "assetId", "versionId", "sourceId", "deliveryId", "policyId", "evidenceId", "classification"])
    if (evidence[field] !== source[field]) throw Error("ACCOUNT_SOURCE_CHANGED");
  if (disabled || evidence.authorizationRevision !== sourceRevision || evidence.policyRevision !== 1 || evidence.keyEpoch !== 1) throw Error("ACCOUNT_REVOKED");
  if (pauseVerifier) { entered(); await new Promise((done) => { release = done; }); }
  if (decisionDeadlines) return { ...decisionDeadlines };
  return { validUntilMs: Date.now() + (expiredDecision ? -1 : 2000), authorizationUntilMs: Date.now() + 1800, approvalUntilMs: Date.now() + 1900 };
};
installMixedInputLedger(db);
installMixedInputLedger(db);
const hubKey = Buffer.from(hkdfSync("sha256", master, "DULI-AssetCenter-v1", "encrypted object chunks", 32));
const ledger = new MixedInputLedger(db, hubKey, verifier);
const scheduler = new Scheduler(sqliteStore(db), { authority: owner, mode: "local", leaseMs: 30000, heartbeatMs: 30000 });
const workerId = randomUUID();
const secret = await scheduler.authorize(workerId, owner, ["verify"]);
const enqueue = async (value) => {
  const prepared = await ledger.prepareForEnqueue(owner, task, value);
  return scheduler.enqueue(owner, task, "verify", mixedInputMarker(task), 0, 3600000, undefined, prepared);
};
assert.throws(() => scheduler.enqueue(owner, task, "verify", mixedInputMarker(task)), /MIXED_PREPARATION_REQUIRED/);
const badProof = structuredClone(request);
badProof.inputs[1].source.authorizationRevision = 2;
await assert.rejects(enqueue(badProof), /BAD_ACCOUNT_SIGNATURE/);
const mismatch = structuredClone(request);
mismatch.inputs[0].contentHash = sha("other");
await assert.rejects(enqueue(mismatch), /MIXED_LOCAL_INPUT_MISMATCH/);
const staleLocalGrant = structuredClone(request);
staleLocalGrant.inputs[0].source.authorizationRevision++;
await assert.rejects(enqueue(staleLocalGrant), /MIXED_LOCAL_AUTH_STALE/);
assert.equal(db.prepare("SELECT count(*) n FROM sched_tasks WHERE id=?").get(task).n, 0);
assert.equal(db.prepare("SELECT count(*) n FROM sched_mixed_intents").get().n, 0);
assert.equal(db.prepare("SELECT count(*) n FROM refs").get().n, 0);
// Force failure after the task, intent, and first ref have been inserted. All
// of them must roll back with the enclosing enqueue transaction.
db.exec("CREATE TRIGGER r4_abort_second_ref BEFORE INSERT ON sched_mixed_refs WHEN (SELECT count(*) FROM sched_mixed_refs)>0 BEGIN SELECT RAISE(ABORT,'R4_INJECTED_ABORT'); END");
await assert.rejects(enqueue(request), /R4_INJECTED_ABORT/);
db.exec("DROP TRIGGER r4_abort_second_ref");
assert.equal(db.prepare("SELECT count(*) n FROM sched_tasks WHERE id=?").get(task).n, 0);
assert.equal(db.prepare("SELECT count(*) n FROM sched_mixed_intents").get().n, 0);
assert.equal(db.prepare("SELECT count(*) n FROM refs").get().n, 0);
assert.equal(await enqueue(request), task);
assert.equal(db.prepare("SELECT status FROM sched_tasks WHERE id=?").get(task).status, "QUEUED");
assert.equal(await enqueue(request), task);
const different = structuredClone(request);
different.inputs[1].contentHash = sha("different-restricted-content");
await assert.rejects(enqueue(different), /MIXED_INTENT_CONFLICT/);
const originalCommitment = db.prepare("SELECT commitment FROM sched_mixed_intents WHERE task_id=?").get(task).commitment;
// A new version appears after creation but before the real worker claims.
const newerVersion = randomUUID();
const newerBytes = Buffer.from("newer-replacement-" + randomUUID());
db.prepare("INSERT INTO versions(id,asset_id,seq,filename,mime,size_bytes,sha256,state,object_id,created_at,source_ref) VALUES(?,?,2,'newer','text/plain',?,?,'ACTIVE',?,?,?)")
  .run(newerVersion, localAsset, newerBytes.length, sha(newerBytes), randomUUID(), now, "local-private-source");
db.prepare("UPDATE assets SET revision=2 WHERE id=?").run(localAsset);
const observed = [];
const env = Object.fromEntries(["SystemRoot", "WINDIR", "TEMP", "TMP"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const child = fork(resolve("packages/scheduler/worker.mjs"), [], { env, execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
let stderr = "";
child.stderr.on("data", (x) => { stderr += String(x).slice(0, 2000); });
let testError;
let ran = false;
const exit = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));

async function exercise(session, ticket) {
  ran = true;
  assert.equal(ticket.taskId, task);
  assert.equal(ticket.input, mixedInputMarker(task));
  const snapshot = await ledger.check(owner, session, ticket);
  assert.equal(snapshot.request.inputs[0].localVersionId, localVersion);
  assert.equal(snapshot.local[0].versionSequence, 1);
  assert.equal(await enqueue(request), task);
  const replacement = structuredClone(request);
  replacement.inputs[0].localVersionId = newerVersion;
  replacement.inputs[0].source.versionId = newerVersion;
  replacement.inputs[0].contentLength = newerBytes.length;
  replacement.inputs[0].contentHash = sha(newerBytes);
  await assert.rejects(enqueue(replacement), /MIXED_INTENT_CONFLICT/);
  assert.equal(db.prepare("SELECT commitment FROM sched_mixed_intents WHERE task_id=?").get(task).commitment, originalCommitment);
  assert.deepEqual(snapshot.request, request);
  assert.equal(snapshot.local.length, 2);
  for (const entry of snapshot.local) assert.equal(db.prepare("SELECT id FROM refs WHERE version_id=?").get(entry.versionId).id, entry.referenceId);
  assert.equal(db.prepare("SELECT count(*) n FROM sched_mixed_refs").get().n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM refs").get().n, 2);
  const reopened = new MixedInputLedger(db, hubKey, verifier);
  assert.deepEqual((await reopened.check(owner, session, ticket)).request, request);
  reopened.dispose();
  await assert.rejects(reopened.check(owner, session, ticket), /MIXED_LEDGER_CLOSED/);
  await assert.rejects(scheduler.complete(session, ticket, sha(ticket.input)), /MIXED_TRUSTED_COMPLETION_REQUIRED/);
  assert.equal(db.prepare("SELECT status FROM sched_tasks WHERE id=?").get(task).status, "RUNNING");
  assert.equal(db.prepare("SELECT count(*) n FROM sched_artifacts WHERE task_id=?").get(task).n, 0);

  // Check every source of the returned bounded deadline against its real SQLite
  // row or the synthetic authority's decision, rather than only checking <= 5s.
  const savedTaskDeadline = db.prepare("SELECT deadline_ms FROM sched_tasks WHERE id=?").get(task).deadline_ms;
  const savedWorkerDeadline = db.prepare("SELECT heartbeat_until FROM sched_workers WHERE id=?").get(workerId).heartbeat_until;
  const savedLeaseForDeadlines = db.prepare("SELECT lease_until FROM sched_executions WHERE id=?").get(ticket.executionId).lease_until;
  const base = Date.now();
  decisionDeadlines = { validUntilMs: base + 4500, authorizationUntilMs: base + 4100, approvalUntilMs: base + 4000 };
  db.prepare("UPDATE sched_tasks SET deadline_ms=? WHERE id=?").run(base + 3900, task);
  db.prepare("UPDATE sched_executions SET lease_until=? WHERE id=?").run(base + 3800, ticket.executionId);
  db.prepare("UPDATE sched_workers SET heartbeat_until=? WHERE id=?").run(base + 3700, workerId);
  // This policy stamp was captured when V1 was latest; V2 is current now.
  db.prepare("INSERT INTO sched_policies(task_id,asset_id,version_id,business_root,provider,witness_id,asset_stamp,approval_grant,approval_generation,approval_hash,approval_until,budget,revision) VALUES(?,?,?,NULL,NULL,'test',?,1,?,?,?,1,1)")
    .run(task, localAsset, localVersion, `${sha(plainLocal)}:1:0`, generation, sha("approval"), base + 3600);
  const bounded = async (expected) => assert.equal((await ledger.checkWithDeadline(owner, session, ticket)).validUntilMs, expected);
  await bounded(base + 3600); // scheduler approval
  db.prepare("UPDATE sched_policies SET approval_until=? WHERE task_id=?").run(base + 8000, task);
  await bounded(base + 3700); // heartbeat
  db.prepare("UPDATE sched_workers SET heartbeat_until=? WHERE id=?").run(base + 8000, workerId);
  await bounded(base + 3800); // execution lease
  db.prepare("UPDATE sched_executions SET lease_until=? WHERE id=?").run(base + 8000, ticket.executionId);
  await bounded(base + 3900); // task deadline
  db.prepare("UPDATE sched_tasks SET deadline_ms=? WHERE id=?").run(base + 8000, task);
  await bounded(base + 4000); // account approval
  decisionDeadlines.approvalUntilMs = base + 8000;
  await bounded(base + 4100); // account authorization
  decisionDeadlines.authorizationUntilMs = base + 8000;
  await bounded(base + 4500); // account ticket
  decisionDeadlines.validUntilMs = base + 8000;
  const startedDeadline = Date.now();
  const cap = (await ledger.checkWithDeadline(owner, session, ticket)).validUntilMs;
  assert.ok(cap >= startedDeadline + 5000 && cap <= Date.now() + 5000);
  db.prepare("UPDATE sched_policies SET approval_until=? WHERE task_id=?").run(base - 1, task);
  await assert.rejects(ledger.checkWithDeadline(owner, session, ticket), /MIXED_APPROVAL_EXPIRED/);
  db.prepare("UPDATE sched_policies SET approval_until=?,approval_generation=? WHERE task_id=?").run(base + 8000, randomUUID(), task);
  await assert.rejects(ledger.checkWithDeadline(owner, session, ticket), /MIXED_APPROVAL_STALE/);
  db.prepare("DELETE FROM sched_policies WHERE task_id=?").run(task);
  db.prepare("UPDATE sched_tasks SET deadline_ms=? WHERE id=?").run(savedTaskDeadline, task);
  db.prepare("UPDATE sched_workers SET heartbeat_until=? WHERE id=?").run(savedWorkerDeadline, workerId);
  db.prepare("UPDATE sched_executions SET lease_until=? WHERE id=?").run(savedLeaseForDeadlines, ticket.executionId);
  decisionDeadlines = undefined;

  // The account's signature and current revision are both required each time.
  sourceRevision = 2;
  await assert.rejects(ledger.check(owner, session, ticket), /ACCOUNT_REVOKED/);
  sourceRevision = 1;
  disabled = true;
  await assert.rejects(ledger.check(owner, session, ticket), /ACCOUNT_REVOKED/);
  disabled = false;
  expiredDecision = true;
  await assert.rejects(ledger.check(owner, session, ticket), /MIXED_ACCOUNT_AUTH_EXPIRED/);
  expiredDecision = false;
  await assert.rejects(ledger.check(owner, "0".repeat(64), ticket), /MIXED_FENCED/);
  const savedLease = db.prepare("SELECT lease_until FROM sched_executions WHERE id=?").get(ticket.executionId).lease_until;
  db.prepare("UPDATE sched_executions SET lease_until=0 WHERE id=?").run(ticket.executionId);
  await assert.rejects(ledger.check(owner, session, ticket), /MIXED_FENCED/);
  db.prepare("UPDATE sched_executions SET lease_until=? WHERE id=?").run(savedLease, ticket.executionId);
  db.prepare("UPDATE meta SET v=? WHERE k='recoveryGeneration'").run(randomUUID());
  await assert.rejects(ledger.check(owner, session, ticket), /MIXED_FENCED/);
  db.prepare("UPDATE meta SET v=? WHERE k='recoveryGeneration'").run(generation);
  db.prepare("UPDATE assets SET rights='unknown' WHERE id=?").run(localAsset);
  await assert.rejects(ledger.check(owner, session, ticket), /MIXED_LOCAL_INPUT_MISMATCH/);
  db.prepare("UPDATE assets SET rights='private-use' WHERE id=?").run(localAsset);
  db.prepare("INSERT INTO integrity VALUES(?,?,?)").run(localVersion, "CORRUPT", now);
  await assert.rejects(ledger.check(owner, session, ticket), /MIXED_LOCAL_INPUT_UNAVAILABLE/);
  db.prepare("DELETE FROM integrity WHERE version_id=?").run(localVersion);
  db.prepare("UPDATE versions SET sha256=? WHERE id=?").run(sha("damaged"), localVersion);
  await assert.rejects(ledger.check(owner, session, ticket), /MIXED_LOCAL_INPUT_MISMATCH/);
  db.prepare("UPDATE versions SET sha256=? WHERE id=?").run(sha(plainLocal), localVersion);
  db.prepare("UPDATE versions SET state='INACTIVE' WHERE id=?").run(localVersion);
  await assert.rejects(ledger.check(owner, session, ticket), /MIXED_LOCAL_INPUT_UNAVAILABLE/);
  db.prepare("UPDATE versions SET state='ACTIVE' WHERE id=?").run(localVersion);

  const originalSealed = String(db.prepare("SELECT sealed FROM sched_mixed_intents WHERE task_id=?").get(task).sealed);
  const sealed = Buffer.from(originalSealed, "base64");
  assert.ok(!sealed.includes(Buffer.from(source.sourceId)));
  assert.ok(!sealed.includes(Buffer.from(source.signedEvidence)));
  assert.ok(!sealed.includes(plainLocal));
  assert.ok(!sealed.includes(restrictedPlain));
  const altered = Buffer.from(sealed); altered[20] ^= 1;
  db.prepare("UPDATE sched_mixed_intents SET sealed=? WHERE task_id=?").run(altered.toString("base64"), task);
  await assert.rejects(ledger.check(owner, session, ticket), /MIXED_SNAPSHOT_CORRUPT/);
  db.prepare("UPDATE sched_mixed_intents SET sealed=? WHERE task_id=?").run(originalSealed, task);

  // Cancellation races a current-account decision. The second local check
  // must reject even though the remote decision returns successfully.
  let enteredPromise = new Promise((done) => { entered = done; });
  pauseVerifier = true;
  const racing = ledger.check(owner, session, ticket);
  await enteredPromise;
  const before = await scheduler.inspect(owner, task);
  await scheduler.control(owner, task, "cancel", randomUUID(), before.revision);
  release();
  await assert.rejects(racing, /MIXED_FENCED/);
  pauseVerifier = false;
  await assert.rejects(enqueue(request), /MIXED_FENCED/);

  // New independent tasks exercise the real LocalHub trash/restore/purge and
  // scheduler grant revocation, without resetting old security facts.
  async function anotherTask() {
    const next = randomUUID(), id = randomUUID();
    validTasks.add(next);
    const req = structuredClone(request); req.requestId = randomUUID();
    const prepared = await ledger.prepareForEnqueue(owner, next, req);
    await scheduler.enqueue(owner, next, "verify", mixedInputMarker(next), 0, 3600000, undefined, prepared);
    const registration = await scheduler.authorize(id, owner, ["verify"]);
    const key = await scheduler.register(id, registration);
    const claimed = await scheduler.claim(key);
    assert.equal(claimed.taskId, next);
    await ledger.check(owner, key, claimed);
    return { task: next, key, ticket: claimed };
  }
  const trashTask = await anotherTask();
  await hub.call({ method: "POST", url: `/assets/${localAsset}/trash` });
  await assert.rejects(ledger.check(owner, trashTask.key, trashTask.ticket), /MIXED_LOCAL_INPUT_UNAVAILABLE/);
  await assert.rejects(hub.call({ method: "POST", url: `/assets/${localAsset}/purge` }), (error) => error.code === "IN_USE");
  await hub.call({ method: "POST", url: `/assets/${localAsset}/restore` });
  await assert.rejects(ledger.check(owner, trashTask.key, trashTask.ticket), /MIXED_INPUT_CHANGED/);
  const trashStatus = await scheduler.inspect(owner, trashTask.task);
  await scheduler.control(owner, trashTask.task, "cancel", randomUUID(), trashStatus.revision);
  const revokeTask = await anotherTask();
  await scheduler.grantTask(owner, revokeTask.task, false);
  await assert.rejects(ledger.check(owner, revokeTask.key, revokeTask.ticket), /MIXED_FENCED/);
  assert.equal(db.prepare("SELECT count(*) n FROM refs WHERE version_id=?").get(localVersion).n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM sched_artifacts WHERE task_id=?").get(task).n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM sched_archives").get().n, 0);
}

child.on("message", async (m) => {
  observed.push(JSON.stringify(m));
  if (!m.op) return;
  try {
    if (!["register", "beat", "claim", "validate", "renew", "complete", "unregister"].includes(m.op)) throw Error("WORKER_COMMAND_DENIED");
    const result = await scheduler[m.op](...m.args);
    if (m.op === "claim" && result) await exercise(m.args[0], result);
    const response = { reply: m.id, ok: true, value: result };
    observed.push(JSON.stringify(response));
    if (child.connected) child.send(response);
  } catch (error) {
    if (m.op === "claim") testError = error;
    if (child.connected) child.send({ reply: m.id, ok: false });
  }
});

try {
  child.send({ start: true, worker: workerId, secret, once: true });
  const timer = setTimeout(() => child.kill(), 20000);
  const ended = await exit;
  clearTimeout(timer);
  if (testError) throw testError;
  assert.ok(ran, "real worker must claim the task");
  assert.equal(ended.code, 1, `worker must be fenced after cancellation: ${stderr}`);
  const traffic = observed.join("\n");
  assert.ok(traffic.includes(mixedInputMarker(task)));
  for (const sensitive of [plainLocal.toString(), restrictedPlain.toString(), source.sourceId, source.signedEvidence])
    assert.ok(!traffic.includes(sensitive), "Worker IPC must not contain the sensitive input or manifest");
  for (const file of ["hub.db", "hub.db-wal"]) {
    const bytes = await readFile(join(root, file)).catch((e) => e.code === "ENOENT" ? Buffer.alloc(0) : Promise.reject(e));
    assert.ok(!bytes.includes(Buffer.from(source.sourceId)), `${file} must not contain sensitive source evidence`);
    assert.ok(!bytes.includes(Buffer.from(source.signedEvidence)), `${file} must not contain the signed evidence`);
    assert.ok(!bytes.includes(plainLocal));
    assert.ok(!bytes.includes(restrictedPlain));
  }
  assert.ok(verifierCalls >= 5);
  const result = { realSQLite: true, actualWorkerProcess: true, fixedAtCreation: true, oldActiveVersionUsableAfterNewVersion: true, changedVersionCannotReplaceSnapshot: true, actualTaskRevocationDenied: true, corruptAndMissingVersionDenied: true, trashAndRestoreInvalidate: true, ordinaryWorkerCompletionDenied: true, workerFencedAfterCancel: true, protectedEvidenceVerifier: "synthetic-ed25519-and-current-state", deadlineMinimumChecked: ["account-ticket", "account-authorization", "account-approval", "scheduler-approval", "task-deadline", "execution-lease", "worker-heartbeat", "five-seconds"], idempotent: true, conflictDenied: true, atomicFailure: true, localGrantRevisionDenied: true, expiredAuthorizationDenied: true, leaseAndGenerationDenied: true, cancellationRaceDenied: true, snapshotSealed: true, workerInputOpaque: true, actualLocalPurgeBlocked: true, ordinaryCandidateOrArchive: false, verifierCalls };
  const evidence = resolve("work/tasks/duli-p1311-r4/evidence", "local-ledger-" + randomUUID() + ".json");
  await mkdir(resolve("work/tasks/duli-p1311-r4/evidence"), { recursive: true });
  await writeFile(evidence, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ...result, evidence }));
} finally {
  if (child.exitCode === null && child.connected) child.disconnect();
  ledger.dispose();
  db.close();
  await hub.close();
}
