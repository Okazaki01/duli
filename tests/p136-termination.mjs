import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { stopChildProcess, stopOwnedContainer } from '../packages/scheduler/src/termination.ts';

const root = resolve('work/tasks/duli-p136');
const evidenceDir = join(root, 'evidence');
await mkdir(evidenceDir, { recursive: true });
const facts = [];
const docker = (args) => {
  const result = spawnSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${(result.stderr || '').trim()}`);
  return result.stdout.trim();
};

const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
assert.ok(child.pid, 'child process received an OS pid');
await new Promise((resolveReady) => setTimeout(resolveReady, 150));
const childBefore = { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode };
assert.equal(childBefore.exitCode, null);
const childResult = await stopChildProcess(child, 5000);
assert.equal(childResult.status, 'stopped');
assert.ok(child.exitCode !== null || child.signalCode !== null);
facts.push({ case: 'real-child-process', before: childBefore, evidence: childResult, after: { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode } });

const labelName = 'duli.termination.owner';
const labelValue = `p136-${randomUUID()}`;
const name = `duli-p136-${randomUUID().replaceAll('-', '').slice(0, 20)}`;
let fullId;
try {
  try { docker(['image', 'inspect', 'alpine:latest']); }
  catch { docker(['pull', 'alpine:latest']); }
  fullId = docker(['create', '--name', name, '--label', `${labelName}=${labelValue}`, 'alpine:latest', 'sh', '-c', 'while :; do sleep 1; done']);
  assert.match(fullId, /^[a-f0-9]{64}$/i);
  docker(['start', name]);
  const before = JSON.parse(docker(['inspect', name]))[0];
  assert.equal(before.Id, fullId);
  assert.equal(before.State.Running, true);
  assert.equal(before.Config.Labels[labelName], labelValue);
  const containerResult = await stopOwnedContainer(name, fullId, labelName, labelValue, 5);
  assert.equal(containerResult.status, 'stopped');
  const after = JSON.parse(docker(['inspect', name]))[0];
  assert.equal(after.Id, fullId);
  assert.equal(after.State.Running, false);
  assert.equal(after.Config.Labels[labelName], labelValue);
  facts.push({ case: 'owned-docker-container', before: { id: before.Id, name: before.Name, running: before.State.Running, label: before.Config.Labels[labelName] }, evidence: containerResult, after: { id: after.Id, name: after.Name, running: after.State.Running, status: after.State.Status, label: after.Config.Labels[labelName] } });
} finally {
  // Remove only this test's container after rechecking complete identity and label.
  if (fullId) {
    try {
      const current = JSON.parse(docker(['inspect', name]))[0];
      if (current.Id === fullId && current.Name === `/${name}` && current.Config?.Labels?.[labelName] === labelValue) docker(['rm', '--force', name]);
    } catch { /* preserve evidence and never broaden cleanup */ }
  }
}

const report = { suite: 'P1.3.6 termination', generatedAt: new Date().toISOString(), status: 'passed', facts };
const evidencePath = join(evidenceDir, 'termination.json');
await writeFile(evidencePath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(`P1.3.6 termination: ${facts.length} real targets stopped and verified; evidence ${evidencePath}`);
