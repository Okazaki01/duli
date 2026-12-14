import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createCloudAssetEnvironment } from './fixtures/asset-publication-cloud.mjs';
import { freePort } from '../scripts/database-runtime.mjs';

const task = resolve('work/tasks/duli-server-s44-r4-20261110'), runId = randomUUID();
const plan = JSON.parse(await readFile('work/tasks/duli-server-s43-20261110/tmp/plan.json', 'utf8'));
const owner = randomUUID(), generation = randomUUID(), sessionId = randomUUID();
const token = randomBytes(32).toString('hex'), sha = bytes => createHash('sha256').update(bytes).digest('hex');
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const safeCode = error => {
  const value = error?.code ?? error?.message ?? '';
  return typeof value === 'string' && /^[A-Z0-9_]{1,100}$/.test(value) ? value : 'S444_TEST_FAILED';
};
const outcome = { runId, status: 'RUNNING', results: [], rootEvents: [], cleanup: 'PENDING' };
let security, callbackServer, tunnel, worker, scope, access, successId, unknownId, helperEverStarted = false;
function command(program, args, body, timeout = 120000) {
  return new Promise((yes, no) => {
    const child = spawn(program, args, { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
    let stdout = '', settled = false;
    const timer = setTimeout(() => { child.kill(); done(Error('S444_COMMAND_TIMEOUT')); }, timeout);
    function done(error, value) { if (settled) return; settled = true; clearTimeout(timer); error ? no(error) : yes(value); }
    child.stdout.on('data', part => { if (stdout.length < 1000000) stdout += part.toString(); });
    child.stderr.on('data', () => {}); child.once('error', () => done(Error('S444_COMMAND_FAILED')));
    child.once('close', code => done(null, { code, stdout })); child.stdin.on('error', () => {}); child.stdin.end(body);
  });
}
const ssh = (line, body, timeout) => command('ssh', ['-T','-o','BatchMode=yes','-o','ConnectTimeout=15','duli',line], body, timeout);
async function test(name, action) {
  try { await action(); outcome.results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
  catch (error) { outcome.results.push({ name, status: 'FAIL', code: safeCode(error) }); throw error; }
}
function launch(remoteCommand) {
  const child = spawn('ssh', ['-T','-o','BatchMode=yes','-o','ConnectTimeout=15','duli',remoteCommand],
    { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  let buffer = '', exited = false, exitCode = null;
  const pending = new Map();
  const finished = new Promise(yes => {
    child.once('error', () => { exited = true; for (const item of pending.values()) item.reject(Error('S444_HELPER_FAILED')); pending.clear(); yes(); });
    child.once('close', code => { exited = true; exitCode = code; for (const item of pending.values()) item.reject(Error('S444_HELPER_EXITED')); pending.clear(); yes(); });
  });
  child.stdout.on('data', chunk => {
    buffer += chunk.toString(); if (buffer.length > 1000000) buffer = buffer.slice(-100000);
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, ''); buffer = buffer.slice(end + 1);
      if (!line.startsWith('S444_MESSAGE=')) continue;
      let message; try { message = JSON.parse(line.slice('S444_MESSAGE='.length)); } catch { continue; }
      const item = pending.get(message.id); if (!item) continue;
      pending.delete(message.id); clearTimeout(item.timer); item.resolve(message);
    }
  });
  child.stderr.on('data', () => {}); child.stdin.on('error', () => {});
  return {
    async request(action, extra = {}) {
      if (exited) throw Error('S444_HELPER_EXITED');
      const id = randomUUID();
      const answer = new Promise((resolveAnswer, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Error('S444_HELPER_TIMEOUT')); }, 60000);
        pending.set(id, { resolve: resolveAnswer, reject, timer });
      });
      child.stdin.write(JSON.stringify({ id, action, ...extra }) + '\n'); return answer;
    },
    async stop() {
      if (!exited) { const result = await this.request('stop'); if (result.status !== 'PASS') throw Error('S444_HELPER_STOP_FAILED'); child.stdin.end(); }
      await Promise.race([finished, new Promise((_, no) => setTimeout(() => no(Error('S444_HELPER_EXIT_TIMEOUT')), 10000))]);
      if (exitCode !== 0) throw Error('S444_HELPER_EXIT_FAILED');
    },
    kill() { if (!exited) child.kill(); },
  };
}
const ok = response => { if (response.status !== 'PASS') { const error = Error(response.code ?? 'S444_HELPER_FAILED'); error.code = response.code; throw error; } return response.result; };

try {
  await mkdir(join(task, 'tmp'), { recursive: true }); await mkdir(join(task, 'evidence'), { recursive: true });
  const audited = ['services/api/src/hub/durable-scoped-credentials.ts', 'services/api/src/hub/credential-vault.ts',
    'services/api/src/hub/scoped-credentials.ts', 'services/api/src/hub/tencent-sts-issuer.ts',
    'packages/recovery-witness/asset-publication.mjs', 'packages/recovery-witness/cos-policy.mjs',
    'packages/recovery-witness/asset-acceptance.mjs', 'services/recovery-witness/server.mjs',
    'services/recovery-witness/asset-publication.mjs', 'tests/server-s444-sts.mjs',
    'tests/fixtures/asset-publication-s444-sts-helper.mjs', 'work/tasks/duli-server-s44-r4-20261110/tmp/s444-sts-runtime.cjs'];
  outcome.hashes = []; for (const file of audited) outcome.hashes.push({ file, sha256: sha(await readFile(file)) });
  security = await createCloudAssetEnvironment(owner, { stsDirectory: '/srv/duli/control/cos-acceptance/s43/private/sts-runtime' });
  const { realm, cloud, assetClients: clients } = security;
  scope = { realm, owner }; outcome.realm = realm; outcome.cloud = cloud;
  await writeFile(join(task, `evidence/s444-cloud-manifest-${runId}.json`), await readFile(join(task, 'evidence/cloud-runtime-manifest.json')));
  const authorization = { accountRevision: 1, generation, credentialRevision: 1 };
  access = { ...authorization, sessionId, permissionRevision: 1 };
  const now = Date.now();
  await clients.decision.call('asset.account.admit', { ...scope, expectedRevision: 0, revision: 1, generation, credentialRevision: 1 });
  await clients.decision.call('asset.session.admit', { ...scope, access, notAfterMs: now + 1800000 });
  async function createIntent(label) {
    const decisionId = randomUUID(), semanticSlot = randomUUID();
    await clients.decision.call('asset.authorize', { ...scope, decisionId, semanticSlot, requestHash: sha(Buffer.from(semanticSlot)),
      contentHash: sha(Buffer.from(label)), size: Buffer.byteLength(label), purpose: 'new-private-asset', authorization,
      storage: { bucket: plan.bucket, region: plan.region, keyPrefix: `${plan.prefix}s444-${runId}/${label}/` }, publishNotAfterMs: now + 1200000 });
    return (await clients.coordinator.call('asset.register', { ...scope, decisionId, access, requireAuthorization: true })).intentId;
  }
  successId = await createIntent('success'); unknownId = await createIntent('unknown');
  const allowedActions = new Set(['asset.issuer.open','asset.access.check','asset.lookup','asset.credential.lookup',
    'asset.credential.dispatch','asset.credential.observe','asset.credential.status']);
  callbackServer = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.headers['x-s444-token'] !== token || !['/witness','/operator'].includes(request.url)) throw Error('DENIED');
      let raw = ''; for await (const chunk of request) { raw += chunk; if (raw.length > 100000) throw Error('DENIED'); }
      const value = JSON.parse(raw);
      if (value.body?.realm !== realm || value.body?.owner !== owner) throw Error('DENIED');
      let result;
      if (request.url === '/operator') {
        if (value.action !== 'asset.credential.abandon' || value.body.reason !== 'EXPLICIT_RECONCILIATION') throw Error('DENIED');
        result = await clients.decision.call(value.action, value.body, value.commandId);
      } else {
        if (!allowedActions.has(value.action) || (value.body.intentId && ![successId, unknownId].includes(value.body.intentId))) throw Error('DENIED');
        result = await clients.business.call(value.action, value.body, value.commandId);
      }
      if (['asset.credential.dispatch','asset.credential.observe','asset.credential.abandon'].includes(value.action))
        outcome.rootEvents.push({ action: value.action, issueId: result.issue?.issueId, state: result.issue?.state,
          send: result.send ?? null, commandId: value.commandId ?? null, scopeHash: result.issue?.scopeHash ?? null });
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
    } catch { response.writeHead(409); response.end('{}'); }
  });
  await new Promise((yes, no) => { callbackServer.once('error', no); callbackServer.listen(0, '127.0.0.1', yes); });
  tunnel = spawn('ssh', ['-N','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-R',
    `127.0.0.1:19083:127.0.0.1:${callbackServer.address().port}`,'duli'], { windowsHide: true, stdio: 'ignore' });
  await new Promise(yes => setTimeout(yes, 1000)); if (tunnel.exitCode !== null) throw Error('S444_TUNNEL_FAILED');
  for (const [file, target] of [['tests/fixtures/asset-publication-s444-sts-helper.mjs','s444-sts-helper.mjs'],
    ['work/tasks/duli-server-s44-r4-20261110/tmp/s444-sts-runtime.cjs','s444-sts-runtime.cjs']]) {
    if ((await command('scp', ['-q', file, `duli:${cloud.stage}/${target}`])).code !== 0) throw Error('S444_TRANSFER_FAILED');
  }
  const staged = await ssh('sudo -n python3 - ' + [cloud.name, realm, cloud.stage, cloud.root].map(quote).join(' '),
    await readFile(join(task,'tmp/cloud-s444-stage.py')));
  const line = staged.stdout.split(/\r?\n/).find(value => value.startsWith('S444_STAGE='));
  if (staged.code !== 0 || !line) throw Error('S444_STAGE_FAILED');
  outcome.staged = JSON.parse(line.slice('S444_STAGE='.length)); assert.equal(outcome.staged.status,'PASS');
  const remoteCommand = `sudo -n docker exec -i ${quote(cloud.name)} node /app/publication-runtime/services/asset-publication/s444-sts-helper.mjs`;
  const config = { realm, owner, plan, token, rootTrust: security.configs.anchor.rootTrust, access, successId, unknownId };
  async function start(mode) {
    const process = launch(remoteCommand); worker = process; helperEverStarted = true;
    const started = ok(await process.request('configure', { config: { ...config, mode } }));
    await clients.decision.call('asset.issuer.admit', { ...started.identity, serviceEpoch: 1, notAfterMs: now + 1200000 });
    ok(await process.request('open'));
    return { process, started };
  }
  const first = await start('first'); worker = first.process;
  let originalHash, unknownIssue;
  await test('real_sts_root_acceptance_and_encrypted_cache', async () => {
    const issued = ok(await worker.request('acquire', { intentId: successId }));
    assert.equal(issued.counts.sdkAttempts, 1); assert.equal(issued.counts.sdkSucceeded, 1);
    assert.match(issued.credentialHash, /^[a-f0-9]{64}$/); originalHash = issued.credentialHash;
    const status = ok(await worker.request('status'));
    assert.equal(status.issues.filter(item => item.state === 'SUCCEEDED').length, 1);
    const root = await clients.business.call('asset.credential.status', { ...scope, issuerIncarnation: first.started.identity.incarnation });
    assert.equal(root.issues.filter(item => item.state === 'SUCCEEDED')[0].credentialHash, originalHash);
    const vault = ok(await worker.request('inspect'));
    assert.equal(vault.directoryMode, 0o700); assert.equal(vault.keyMode, 0o400); assert.equal(vault.entries.length, 1);
    assert.ok(vault.entries.every(entry => entry.mode === 0o400 && entry.encrypted && entry.lacksPlaintext));
    outcome.first = { bootId: first.started.bootId, pid: first.started.pid, credentialHash: originalHash,
      expiresAt: issued.expiresAt, rootHashMatches: true, vault, counts: issued.counts };
  });
  await test('unknown_after_root_dispatch_before_sdk', async () => {
    const unknown = await worker.request('acquire', { intentId: unknownId });
    assert.equal(unknown.status, 'FAIL'); assert.equal(unknown.code, 'SCOPED_CREDENTIALS_UNKNOWN');
    assert.equal(unknown.counts.sdkAttempts, 1); assert.equal(unknown.counts.unknownInjectedBeforeSdk, 1);
    const status = ok(await worker.request('status')), dispatched = status.issues.filter(item => item.state === 'DISPATCHED');
    assert.equal(dispatched.length, 1); unknownIssue = dispatched[0].issueId;
  });
  await worker.stop(); worker = undefined;
  const second = await start('restart'); worker = second.process;
  await test('new_process_restores_cache_without_new_sdk_call', async () => {
    assert.notEqual(second.started.bootId, first.started.bootId);
    const restored = ok(await worker.request('acquire', { intentId: successId }));
    assert.equal(restored.credentialHash, originalHash); assert.equal(restored.counts.sdkAttempts, 1);
    const vault = ok(await worker.request('inspect'));
    assert.equal(vault.directoryMode, 0o700); assert.equal(vault.keyMode, 0o400);
    assert.equal(vault.entries.length, 1); assert.ok(vault.entries.every(entry => entry.mode === 0o400 && entry.encrypted && entry.lacksPlaintext));
    outcome.restart = { bootId: second.started.bootId, pid: second.started.pid, credentialHashMatches: true,
      sdkAttempts: restored.counts.sdkAttempts, vault };
  });
  await test('restart_keeps_unknown_until_explicit_operator_abandons', async () => {
    const unknown = await worker.request('acquire', { intentId: unknownId });
    assert.equal(unknown.status, 'FAIL'); assert.equal(unknown.code, 'SCOPED_CREDENTIALS_UNKNOWN');
    assert.equal(unknown.counts.sdkAttempts, 1);
    const before = ok(await worker.request('status'));
    assert.ok(before.issues.some(item => item.issueId === unknownIssue && item.state === 'DISPATCHED'));
    const ack = ok(await worker.request('abandon', { issueId: unknownIssue })); assert.equal(ack.acknowledged, true);
    const issued = ok(await worker.request('acquire', { intentId: unknownId }));
    assert.equal(issued.counts.sdkAttempts, 2); assert.equal(issued.counts.sdkSucceeded, 2);
    const after = ok(await worker.request('status'));
    assert.ok(after.issues.some(item => item.issueId === unknownIssue && item.state === 'ABANDONED'));
    assert.equal(after.issues.filter(item => item.state === 'SUCCEEDED').length, 2);
    outcome.unknown = { issueId: unknownIssue, injectedBeforeSdk: true, attemptsBeforeAbandon: 1,
      attemptsAfterAbandon: issued.counts.sdkAttempts, rootStateAfterAbandon: 'ABANDONED' };
  });
  await test('root_acceptance_and_observation_are_recorded', async () => {
    const sends = outcome.rootEvents.filter(item => item.action === 'asset.credential.dispatch' && item.send === true);
    const observed = outcome.rootEvents.filter(item => item.action === 'asset.credential.observe' && item.state === 'SUCCEEDED');
    const abandoned = outcome.rootEvents.filter(item => item.action === 'asset.credential.abandon' && item.state === 'ABANDONED');
    assert.equal(sends.length, 3); assert.equal(observed.length, 2); assert.equal(abandoned.length, 1);
  });
  outcome.status = 'PASS';
} catch (error) { outcome.status = 'FAIL'; outcome.failure = safeCode(error); }
finally {
  if (worker) {
    try { outcome.cleanup = ok(await worker.request('cleanup')); }
    catch (error) { outcome.cleanup = { status: 'FAIL', code: safeCode(error) }; outcome.status = 'FAIL'; }
    try { await worker.stop(); } catch { worker.kill(); outcome.helperStop = 'FAIL'; outcome.status = 'FAIL'; }
  } else if (helperEverStarted) { outcome.cleanup = { status: 'NOT_VERIFIED' }; outcome.status = 'FAIL'; }
  else outcome.cleanup = { status: 'NO_VAULT_CREATED' };
  tunnel?.kill(); if (callbackServer) { callbackServer.closeAllConnections(); await new Promise(yes => callbackServer.close(yes)); }
  try { await security?.close(); } catch { outcome.fixtureCleanup = 'FAIL'; outcome.status = 'FAIL'; }
  await writeFile(join(task, `evidence/s444-real-sts-${runId}.json`), JSON.stringify(outcome, null, 2));
  console.log('S444_FINAL=' + JSON.stringify({ status: outcome.status, failure: outcome.failure,
    cleanup: outcome.cleanup, runId, results: outcome.results.length }));
  if (outcome.status !== 'PASS' || !outcome.cleanup.directoryRemoved || !outcome.cleanup.keyRemoved) process.exitCode = 1;
}
