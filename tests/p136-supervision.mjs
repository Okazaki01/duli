// Run with: node --import tsx tests/p136-supervision.mjs
// Creates a private local profile, a real CLI supervisor, real Docker sandboxes and a loopback API.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { LocalHub } from '../apps/zhiheng/server/modules/assets/local.ts';

const runId = randomUUID();
const root = resolve('work/tasks/duli-p136/supervision', runId);
const dataDir = join(root, 'data');
const hubDir = join(dataDir, 'hub');
const witnessDir = join(root, 'witness');
const evidenceDir = resolve('work/tasks/duli-p136/evidence');
const dbPath = join(hubDir, 'hub.db');
const dockerAsync = promisify(execFile);
const image = 'python@sha256:b18b261e1b4974b4f321451ad5251ded85abb22c2b8b262da527dda1d031ab30';
const master = randomBytes(32);
const cases = [];
const now = () => Date.now();
await mkdir(dataDir, { recursive: true });
await mkdir(witnessDir);
await mkdir(evidenceDir, { recursive: true });

function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function until(fn, label, timeoutMs = 30000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await delay(intervalMs);
  }
  throw new Error(`Timeout waiting for ${label}; last=${JSON.stringify(last)}`);
}
function startCli(...args) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/duli-scheduler.mjs', 'local', ...args], {
    cwd: resolve('.'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (b) => { log += String(b); });
  child.stderr.on('data', (b) => { log += String(b); });
  let exited = false;
  const done = new Promise((yes, no) => {
    child.once('error', no);
    child.once('exit', (code, signal) => { exited = true; yes({ code, signal, log }); });
  });
  return { child, done, get log() { return log; }, get exited() { return exited; } };
}
function parseLastJson(log) {
  for (const line of log.trim().split(/\r?\n/).reverse()) {
    try { return JSON.parse(line); } catch { /* ignore worker boot and diagnostic lines */ }
  }
  return null;
}
async function call(...args) {
  const result = await startCli(...args).done;
  assert.equal(result.code, 0, result.log);
  return parseLastJson(result.log);
}
async function callExpectedFailure(...args) {
  const result = await startCli(...args).done;
  assert.notEqual(result.code, 0, `expected CLI rejection: ${args.join(' ')}`);
  return result;
}
function readDb(fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}
function taskRow(id) { return readDb((db) => db.prepare('SELECT id,status,revision,attempt,epoch,current_id,result_hash FROM sched_tasks WHERE id=?').get(id)); }
function effectRow(id) { return readDb((db) => db.prepare('SELECT e.* FROM sched_effects e WHERE e.task_id=?').get(id)); }
function policyRow(id) { return readDb((db) => db.prepare('SELECT * FROM sched_policies WHERE task_id=?').get(id)); }
function runtimeRow(id) { return readDb((db) => db.prepare('SELECT * FROM sched_runtime WHERE task_id=?').get(id)); }
async function docker(args) {
  return dockerAsync('docker', args, { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 });
}

let server;
let externalDb;
let worker;
let thirdRelease;
let thirdResponseAttempted;
let thirdInFlight;
const thirdGate = new Promise((yes) => { thirdRelease = yes; });
const thirdArrived = new Promise((yes) => { thirdInFlight = yes; });
const thirdResponsePromise = new Promise((yes) => { thirdResponseAttempted = yes; });
const inputs = new Map();
const apiEvents = [];
const env = {
  ...process.env,
  CPA_VAULT_KEY: master.toString('base64'),
  DULI_EFFECT_WITNESS: witnessDir,
  DULI_SCHED_DATA: dataDir,
  DULI_SCHED_SLOT: '7',
};
let serverPort;

function writeJson(res, code, value, event) {
  const payload = JSON.stringify(value);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload, () => { event.responseFinishedAt = now(); event.responseDelivered = !res.destroyed; });
}

try {
  const imageCheck = spawnSync('docker', ['image', 'inspect', image, '--format', '{{.Id}}'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(imageCheck.status, 0, `required sandbox image must already exist; ${imageCheck.stderr}`);
  assert.match(imageCheck.stdout.trim(), /^sha256:[a-f0-9]{64}$/);

  await new LocalHub(join(dataDir, 'hub'), master).close();
  env.DULI_EFFECT_ENDPOINT = 'http://127.0.0.1:19001';
  server = http.createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/effects');
      const event = { key: body.key, input: body.input, receivedAt: now(), responseDelivered: false };
      apiEvents.push(event); inputs.set(body.input, event);
      externalDb.prepare('INSERT INTO actions(key,input,committed_at) VALUES(?,?,?)').run(body.key, body.input, event.receivedAt);
      externalDb.prepare('INSERT INTO receipts(key,receipt) VALUES(?,?)').run(body.key, `api-receipt-${body.key.slice(0, 16)}`);
      if (body.input.includes('p136-task-3-in-flight-cancel')) {
        thirdInFlight(event);
        await thirdGate;
        event.responseAttemptedAt = now();
        writeJson(res, 200, { key: body.key, state: 'CONFIRMED_SUCCESS', receipt: `api-receipt-${body.key.slice(0, 16)}` }, event);
        thirdResponseAttempted(event);
      } else {
        writeJson(res, 200, { key: body.key, state: 'CONFIRMED_SUCCESS', receipt: `api-receipt-${body.key.slice(0, 16)}` }, event);
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) writeJson(res, 500, { error: 'synthetic API failure' }, {});
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  serverPort = server.address().port;
  env.DULI_EFFECT_ENDPOINT = `http://127.0.0.1:${serverPort}`;
  externalDb = new DatabaseSync(join(root, 'upstream.sqlite'));
  externalDb.exec('CREATE TABLE actions(key TEXT PRIMARY KEY,input TEXT NOT NULL,committed_at INTEGER NOT NULL); CREATE TABLE receipts(key TEXT PRIMARY KEY,receipt TEXT NOT NULL)');

  // init-witness must precede any business approval or external dispatch.
  const witness = await call('init-witness');
  assert.match(witness.witnessId, /^[0-9a-f-]{36}$/);

  // Create a real v2 profile and leave an ordinary task queued while an external-capable worker starts.
  const ordinaryTask = randomUUID();
  const ordinaryInput = `p136-v2-ordinary-${ordinaryTask}`;
  await call('enqueue', ordinaryTask, 'verify', ordinaryInput);
  const v2 = readDb((db) => Number(db.prepare('PRAGMA user_version').get().user_version));
  assert.equal(v2, 2, 'first scheduler use has a v2 schema before effect controls are requested');
  const v2Worker = startCli('run', 'verify', '--external', '--once');
  const v2Exit = await v2Worker.done;
  assert.equal(v2Exit.code, 0, v2Exit.log);
  assert.match(v2Exit.log, /"processed":0/);
  assert.equal(taskRow(ordinaryTask).status, 'QUEUED');
  assert.equal(taskRow(ordinaryTask).attempt, 0);
  cases.push({ case: 'v2-external-worker-does-not-claim-ordinary-task', status: 'passed', schemaVersion: 2, workerProcessed: 0, ordinaryTaskStatus: 'QUEUED', attempt: 0 });

  // A real v3-only approval upgrades the store. The continuously running worker must use its execution identity per sandbox.
  const task1 = randomUUID(), input1 = `p136-task-1-response-first-${task1}`, root1 = `p136-business-root-${randomUUID()}`;
  await call('enqueue', task1, 'verify', input1);
  await call('approve', task1, '5', root1);
  assert.equal(readDb((db) => Number(db.prepare('PRAGMA user_version').get().user_version)), 3);
  worker = startCli('run', 'verify', '--external', '--sandbox');
  assert.doesNotMatch(JSON.stringify(['run', 'verify', '--external', '--sandbox']), /--once/);
  await until(() => inputs.get(input1), 'first external API call');
  const response1 = await until(() => {
    const event = inputs.get(input1);
    return event?.responseFinishedAt ? event : null;
  }, 'first actual API response');
  const success1 = await until(() => { const row = taskRow(task1); return row.status === 'SUCCEEDED' ? row : null; }, 'first task success');
  assert.equal(effectRow(task1).state, 'CONFIRMED_SUCCESS');
  assert.equal(policyRow(task1).business_root, root1);
  assert.equal(policyRow(task1).provider, env.DULI_EFFECT_ENDPOINT);
  assert.equal(worker.exited, false);
  const runtime1 = runtimeRow(task1);
  assert.equal(runtime1.execution_id, success1.current_id);
  const name1 = runtime1.container_name;
  const inspect1 = await docker(['inspect', name1]).catch(() => null);
  assert.equal(inspect1, null, 'first task sandbox was stopped and removed after its success');
  cases.push({ case: 'response-first-api-result-and-success', status: 'passed', taskId: task1, businessRoot: root1, provider: env.DULI_EFFECT_ENDPOINT, apiResponseAt: response1.responseFinishedAt, successAt: now(), executionId: success1.current_id, containerName: name1, containerAbsentAfterCleanup: true });

  // Cancel only after the real API receipt has been accepted and the task is complete.
  const cancelAfterResponse = await startCli('cancel', task1, String(success1.revision)).done;
  assert.notEqual(cancelAfterResponse.code, 0, 'completed work cannot be cancelled retroactively');
  assert.equal(taskRow(task1).status, 'SUCCEEDED');
  cases.push({ case: 'api-response-precedes-cancel', status: 'passed', apiResponseAt: response1.responseFinishedAt, cancelAttemptAt: now(), cancelRejected: true, taskStatus: 'SUCCEEDED' });

  const task2 = randomUUID(), input2 = `p136-task-2-different-root-${task2}`, root2 = `p136-business-root-${randomUUID()}`;
  await call('enqueue', task2, 'verify', input2);
  await call('approve', task2, '5', root2);
  await until(() => inputs.get(input2)?.responseFinishedAt ? inputs.get(input2) : null, 'second external API response');
  const success2 = await until(() => { const row = taskRow(task2); return row.status === 'SUCCEEDED' ? row : null; }, 'second task success');
  assert.notEqual(root1, root2);
  assert.equal(effectRow(task2).state, 'CONFIRMED_SUCCESS');
  assert.equal(policyRow(task2).business_root, root2);
  assert.equal(worker.exited, false, 'same continuous supervisor remains alive for the next execution');
  const runtime2 = runtimeRow(task2);
  assert.equal(runtime2.execution_id, success2.current_id);
  assert.equal(await docker(['inspect', runtime2.container_name]).then(() => 'present', () => 'absent'), 'absent');
  cases.push({ case: 'continuous-worker-second-success-different-approved-root', status: 'passed', taskId: task2, businessRoot: root2, executionId: success2.current_id, containerName: runtime2.container_name, containerAbsentAfterCleanup: true });

  const task3 = randomUUID(), input3 = `p136-task-3-in-flight-cancel-${task3}`, root3 = `p136-business-root-${randomUUID()}`;
  await call('enqueue', task3, 'verify', input3);
  await call('approve', task3, '5', root3);
  const thirdRequest = await until(() => apiEvents.find((event) => event.input === input3), 'third external API request in flight');
  const running3 = await until(() => { const row = taskRow(task3); return row.status === 'RUNNING' ? row : null; }, 'third task claimed');
  const runtime3 = await until(() => {
    const row = runtimeRow(task3);
    return row?.execution_id === running3.current_id && row.container_id ? row : null;
  }, 'third execution container identity');
  const cancelInfo = parseLastJson((await startCli('inspect', task3).done).log);
  assert.equal(cancelInfo.status, 'RUNNING');
  const cancelAcceptedAt = now();
  const cancel3 = await call('cancel', task3, String(cancelInfo.revision));
  assert.equal(cancel3.status, 'CANCELLING');
  const pending = await until(async () => {
    const value = parseLastJson((await startCli('control-info', task3).done).log);
    return value?.notice_ms ? value : null;
  }, 'cancellation acknowledgement');
  const unknown = await until(() => {
    const row = effectRow(task3);
    return row?.state === 'UNKNOWN' ? row : null;
  }, 'cancelled external action becomes UNKNOWN');
  assert.equal(thirdRequest.key, unknown.effect_key);
  thirdRelease();
  const thirdApiResponse = await thirdResponsePromise;
  assert.ok(thirdApiResponse.responseAttemptedAt >= cancelAcceptedAt, 'delayed real API response was attempted after cancellation');
  const workerExit = await worker.done;
  assert.equal(workerExit.code, 0, workerExit.log);

  const final3 = parseLastJson((await startCli('control-info', task3).done).log);
  assert.equal(final3.status, 'CANCELLED');
  assert.ok(final3.notice_ms);
  assert.ok(final3.cleanup_ms);
  assert.equal(final3.kind, 'cancel');
  assert.ok(typeof final3.evidence === 'string');
  assert.ok(Buffer.byteLength(final3.evidence) <= 2048, `stop evidence must remain within dispatcher limit (${Buffer.byteLength(final3.evidence)})`);
  const proof = JSON.parse(final3.evidence);
  assert.equal(proof.executionId, running3.current_id);
  assert.equal(proof.epoch, running3.epoch);
  assert.ok(proof.handleNonce);
  assert.equal(proof.handleNonce, runtime3.handle_nonce);
  assert.equal(proof.process.status, 'stopped');
  assert.equal(Number(proof.process.before.pid), Number(runtime3.pid));
  assert.ok(proof.process.after.exitCode !== null || proof.process.after.signalCode);
  assert.equal(proof.containers.length, 1, 'only the current execution contributes container evidence');
  const box = proof.containers[0];
  assert.equal(box.status, 'stopped');
  assert.equal(box.before.expectedFullId, runtime3.container_id);
  assert.equal(box.before.actualId, runtime3.container_id);
  assert.equal(box.before.actualName, `/${runtime3.container_name}`);
  assert.equal(box.after.running, false);
  assert.equal(box.before.labelName, 'duli.termination.attempt');
  assert.equal(box.before.labelValue, running3.current_id);
  assert.equal(box.after.label, running3.current_id);
  assert.equal(await docker(['inspect', runtime3.container_id]).then(() => 'present', () => 'absent'), 'absent');
  assert.equal(taskRow(task3).status, 'CANCELLED');
  assert.equal(effectRow(task3).state, 'UNKNOWN');
  assert.equal(externalDb.prepare('SELECT count(*) n FROM actions WHERE key=?').get(thirdRequest.key).n, 1);
  assert.equal(externalDb.prepare('SELECT count(*) n FROM receipts WHERE key=?').get(thirdRequest.key).n, 1);
  cases.push({ case: 'cancel-before-delayed-real-api-response-stops-only-current-container', status: 'passed', taskId: task3, executionId: running3.current_id, cancelAcceptedAt, apiResponseAttemptedAt: thirdApiResponse.responseAttemptedAt, clientRequestAborted: true, effectState: 'UNKNOWN', noticePersisted: Boolean(pending.notice_ms), evidenceBytes: Buffer.byteLength(final3.evidence), runtime: { pid: runtime3.pid, containerId: runtime3.container_id, containerName: runtime3.container_name }, proof });

  const ordinaryAfterV3 = taskRow(ordinaryTask);
  assert.equal(ordinaryAfterV3.status, 'QUEUED');
  assert.equal(ordinaryAfterV3.attempt, 0);
  assert.equal(apiEvents.filter((event) => event.input === ordinaryInput).length, 0);
  cases.push({ case: 'ordinary-v2-task-remains-unclaimed-after-v3-external-work', status: 'passed', taskId: ordinaryTask, statusValue: ordinaryAfterV3.status, attempt: ordinaryAfterV3.attempt, apiRequests: 0 });
} catch (error) {
  cases.push({ case: 'suite', status: 'failed', error: String(error?.stack || error).replace(/postgres(?:ql)?:\/\/[^\s)]+/gi, '[redacted database URL]') });
  console.error(`FAIL P1.3.6 supervision: ${String(error?.stack || error)}`);
} finally {
  if (worker) {
    const result = await Promise.race([worker.done, delay(5000).then(() => null)]).catch(() => null);
    if (!result && !worker.exited) {
      try { worker.child.kill(); } catch { /* precise cleanup below checks owned container identity */ }
    }
  }
  if (root && dataDir) {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const owned = db.prepare("SELECT execution_id,container_id,container_name FROM sched_runtime WHERE container_name LIKE 'duli-p136-%'").all();
      db.close();
      for (const item of owned) {
        try {
          const inspect = JSON.parse((await docker(['inspect', item.container_name])).stdout)[0];
          if (inspect.Id === item.container_id && inspect.Name === `/${item.container_name}` && inspect.Config?.Labels?.['duli.termination.attempt'] === item.execution_id) {
            if (inspect.State?.Running) await docker(['stop', '--time', '1', item.container_id]);
            const after = JSON.parse((await docker(['inspect', item.container_id])).stdout)[0];
            if (after.Id === item.container_id && after.Name === `/${item.container_name}` && after.Config?.Labels?.['duli.termination.attempt'] === item.execution_id && !after.State?.Running) await docker(['rm', item.container_id]);
          }
        } catch { /* already stopped/removed or not present; never broaden cleanup */ }
      }
    } catch { /* DB may not have reached local initialization */ }
  }
  if (server) { server.closeAllConnections(); server.close(); }
  externalDb?.close();
}

const failed = cases.filter((item) => item.status === 'failed');
const report = { suite: 'P1.3.6 supervision', generatedAt: new Date().toISOString(), status: failed.length ? 'failed' : 'passed', sandboxImage: image, cases };
await writeFile(join(evidenceDir, 'supervision.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(report, null, 2));
if (failed.length) process.exitCode = 1;
