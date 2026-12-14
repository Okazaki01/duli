// Independent trusted process: container output is always data, never a result frame.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { validateFiles } from '../../../code-component/validate.mjs';
// The adapter is independently hash-verified by the existing scheduler helper.
// @ts-expect-error The shared native helper is JavaScript without declarations.
import { nativeProcess, verifyWindowsProcessAdapter, windowsSystemEnvironment } from '../../../../../packages/scheduler/native-process.mjs';
import type { CodeFile, CodePhase, CodeRuntimeResult } from '../../../shared/code-workspace';

const endpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const identity = { runId: z.string().regex(uuid), ownerId: z.string().regex(uuid), componentHash: z.string().regex(sha), imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/), dockerPath: z.string().min(1).max(2048), receiptRoot: z.string().min(1).max(2048), processAdapterPath: z.string().min(1).max(2048) };
const launchSchema = z.strictObject({ v: z.literal(1), type: z.literal('launch'), ...identity, files: z.array(z.unknown()), testFiles: z.array(z.string()).min(1).max(10), snapshotHash: z.string().regex(sha) });
const cleanupSchema = z.strictObject({ v: z.literal(1), type: z.literal('cleanup'), ...identity, expectedSupervisor: z.strictObject({ pid: z.number().int().positive().safe(), birth: z.string().regex(/^\d{1,20}$/) }).optional() });
type Launch = Omit<z.infer<typeof launchSchema>, 'files'> & { files: CodeFile[] };
type Config = Launch | z.infer<typeof cleanupSchema>;
type ResourceState = 'planned' | 'creating' | 'created' | 'removed' | 'blocked';
type ContainerRecord = { id: string; name: string; phase: 'load' | 'compile' | 'test'; state: ResourceState; createdAt?: string; removed: boolean };
type VolumeRecord = { name: string; kind: 'source' | 'output'; state: ResourceState; createdAt?: string; removed: boolean };
type Receipt = { schemaVersion: 1; runId: string; ownerId: string; componentHash: string; imageId: string; snapshotHash: string; supervisor: { pid: number; birth: string }; resourceNonce: string; status: string; phases: CodePhase[]; resources: { containers: ContainerRecord[]; volumes: VolumeRecord[] }; stopConfirmed: boolean; finishedAt?: string; isolation?: Record<string, unknown> };
let config: Config | undefined, receipt: Receipt | undefined, stopReason = '', stopClass: 'cancelled' | 'failed' = 'cancelled', stopping = false, finished = false, started = performance.now(), lastBeat = performance.now();
let signalStop!: () => void; const stopped = new Promise<void>(done => { signalStop = done; });
let unknownCreation = false, input = ''; const inputDecoder = new StringDecoder('utf8');
const env: Record<string, string> = {};
for (const name of ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
  const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase()); if (key) env[key] = process.env[key]!;
}
function emit(value: unknown) { if (process.stdout.writable) process.stdout.write(JSON.stringify(value) + '\n'); }
function stop(reason: string, kind: 'cancelled' | 'failed' = 'cancelled') { if (!stopping && !finished) { stopping = true; stopReason = reason.slice(0, 80); stopClass = kind; signalStop(); } }
function cli(args: string[], timeout = 15000) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(done => execFile(config!.dockerPath, ['--host', endpoint, ...args], { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024, env }, (error, stdout, stderr) => done({ code: error ? typeof error.code === 'number' ? error.code : -1 : 0, stdout: String(stdout), stderr: String(stderr) })));
}
async function previousSupervisor(pid: number, birth: string) {
  // The wrapper throws on absent PIDs, so inspect only the verified helper's
  // structured error 87 directly. Other errors cannot prove absence.
  const adapter = verifyWindowsProcessAdapter(config!.processAdapterPath);
  if (adapter.legacy) throw Error('PROCESS_ADAPTER_UNSUPPORTED');
  const response = await new Promise<{ stdout: string; error: boolean }>(done => execFile(adapter.path, ['--action', 'snapshot', '--pid', String(pid)], { timeout: 12000, windowsHide: true, maxBuffer: 8192, cwd: dirname(adapter.path), env: windowsSystemEnvironment() }, (error, stdout) => done({ stdout: String(stdout), error: !!error })));
  let parsed: any; try { parsed = JSON.parse(response.stdout); } catch { throw Error('PROCESS_SNAPSHOT_UNKNOWN'); }
  if (parsed.pid !== pid) throw Error('PROCESS_SNAPSHOT_UNKNOWN');
  if (!response.error && /^\d{1,20}$/.test(parsed.birth ?? '')) return parsed.birth === birth ? 'active' : 'reused';
  if (response.error && parsed.error === 'PROCESS_HANDLE_UNAVAILABLE' && parsed.nativeError === 87) return 'absent';
  throw Error('PROCESS_SNAPSHOT_UNKNOWN');
}
function names(runId: string) { const base = 'duli-p65-' + runId; return { source: base + '-source', output: base + '-output', load: base + '-load', compile: base + '-compile', test: base + '-test' }; }
function labels(kind: string) { return { 'cn.duli.component': 'p65-code', 'cn.duli.run': config!.runId, 'cn.duli.owner': config!.ownerId, 'cn.duli.component-hash': config!.componentHash, 'cn.duli.nonce': receipt!.resourceNonce, 'cn.duli.resource': kind }; }
function labelArgs(kind: string) { return Object.entries(labels(kind)).flatMap(([key, value]) => ['--label', key + '=' + value]); }
function labelsMatch(actual: Record<string, string> | undefined, kind: string) { return Object.entries(labels(kind)).every(([key, value]) => actual?.[key] === value); }
async function persist(status: string) {
  receipt!.status = status; const path = resolve(config!.receiptRoot, config!.runId + '.json');
  await mkdir(dirname(path), { recursive: true }); const temporary = path + '.pending';
  await writeFile(temporary, JSON.stringify(receipt), { encoding: 'utf8', flush: true }); await rename(temporary, path);
}
function missing(result: { stderr: string }) { return /No such (?:object|container|volume)/i.test(result.stderr); }
async function inspectVolume(record: VolumeRecord) {
  const result = await cli(['volume', 'inspect', record.name, '--format', '{{json .}}']);
  if (result.code) return { kind: missing(result) ? 'missing' : 'unknown' } as const;
  try { const v = JSON.parse(result.stdout); if (v.Name !== record.name || !labelsMatch(v.Labels, record.kind) || typeof v.CreatedAt !== 'string' || !v.CreatedAt || (record.createdAt && record.createdAt !== v.CreatedAt)) throw Error('identity'); return { kind: 'match', value: v } as const; }
  catch { return { kind: 'foreign' } as const; }
}
async function inspectContainer(record: ContainerRecord) {
  const result = await cli(['inspect', record.id || record.name, '--format', '{{json .}}']);
  if (result.code) return { kind: missing(result) ? 'missing' : 'unknown' } as const;
  try {
    const c = JSON.parse(result.stdout);
    if (!/^[a-f0-9]{64}$/.test(c.Id) || (record.id && c.Id !== record.id) || c.Name !== '/' + record.name || c.Image !== config!.imageId || !labelsMatch(c.Config?.Labels, record.phase) || (record.createdAt && c.Created !== record.createdAt)) throw Error('identity');
    return { kind: 'match', value: c } as const;
  } catch { return { kind: 'foreign' } as const; }
}
async function precheck(kind: 'volume' | 'container', name: string) {
  const result = await cli(kind === 'volume' ? ['volume', 'inspect', name] : ['inspect', name]);
  if (result.code && missing(result)) return;
  if (!result.code) throw Error('RESOURCE_NAME_IN_USE');
  throw Error('RESOURCE_INSPECTION_UNKNOWN');
}
async function createVolume(record: VolumeRecord) {
  await precheck('volume', record.name); if (stopping) return;
  record.state = 'creating'; await persist('creating-volume');
  const result = await cli(['volume', 'create', ...labelArgs(record.kind), record.name], 30000);
  if (result.code || result.stdout.trim() !== record.name) { unknownCreation = true; throw Error('VOLUME_CREATION_UNKNOWN'); }
  const current = await inspectVolume(record);
  if (current.kind !== 'match') { unknownCreation = true; throw Error('VOLUME_IDENTITY_UNKNOWN'); }
  record.createdAt = current.value.CreatedAt; record.state = 'created'; await persist('volume-created');
}
function commandFor(phase: ContainerRecord['phase'], tests: string[]) {
  if (phase === 'load') return ['node', '/app/load.mjs'];
  if (phase === 'compile') return ['node', '/app/compile.mjs'];
  // Node 24's test glob traverses / for absolute patterns and fails under this
  // permission policy. Its cwd is fixed to /out and these are exact paths.
  return ['node', '--permission', '--allow-fs-read=/out', '--allow-fs-read=/tmp', '--allow-fs-write=/tmp', '--disable-sigusr1', '--test', '--test-isolation=none', '--test-reporter=tap', '--', ...tests.map(path => './' + path.replace(/\.mts$/, '.mjs').replace(/\.ts$/, '.js'))];
}
function expectedMounts(phase: ContainerRecord['phase']) {
  const volumes = receipt!.resources.volumes; const source = volumes.find(v => v.kind === 'source')!, output = volumes.find(v => v.kind === 'output')!;
  return phase === 'load' ? [{ name: source.name, path: '/source', rw: true }] : phase === 'compile' ? [{ name: source.name, path: '/source', rw: false }, { name: output.name, path: '/out', rw: true }] : [{ name: output.name, path: '/out', rw: false }];
}
function checkPolicy(c: any, phase: ContainerRecord['phase'], command: string[]) {
  const h = c.HostConfig, mounts = expectedMounts(phase);
  if (!h || h.NetworkMode !== 'none' || h.Privileged || !h.ReadonlyRootfs || c.Config?.User !== (phase === 'test' ? '1000:1000' : '0:0') || c.Config?.WorkingDir !== (phase === 'test' ? '/out' : '/app') || JSON.stringify(c.Config?.Cmd) !== JSON.stringify(command) || (c.Config?.Entrypoint?.length ?? 0) !== 0 ||
    (h.Binds?.length ?? 0) !== 0 || h.Memory !== 768 * 1024 * 1024 || h.MemorySwap !== h.Memory || h.PidsLimit !== 64 || h.NanoCpus !== 1000000000 || !h.CapDrop?.includes('ALL') || h.CapAdd?.length || !h.SecurityOpt?.some((s: string) => s === 'no-new-privileges' || s === 'no-new-privileges:true') || h.RestartPolicy?.Name !== 'no' || h.LogConfig?.Type !== 'none' || h.AutoRemove) return false;
  if ((c.Mounts?.length ?? 0) !== mounts.length || !mounts.every(expected => c.Mounts.some((m: any) => m.Type === 'volume' && m.Name === expected.name && m.Destination === expected.path && m.RW === expected.rw))) return false;
  const tmp = Object.keys(h.Tmpfs ?? {}); return phase === 'test' ? tmp.length === 1 && tmp[0] === '/tmp' : tmp.length === 0;
}
async function createContainer(record: ContainerRecord, tests: string[]) {
  await precheck('container', record.name); if (stopping) return;
  const command = commandFor(record.phase, tests), mounts = expectedMounts(record.phase);
  const args = ['create', '--name', record.name, ...labelArgs(record.phase), '--network=none', '--read-only', '--user=' + (record.phase === 'test' ? '1000:1000' : '0:0'), '--cap-drop=ALL', '--security-opt=no-new-privileges', '--memory=768m', '--memory-swap=768m', '--cpus=1', '--pids-limit=64', '--restart=no', '--log-driver=none'];
  if (record.phase === 'load') args.push('--interactive');
  if (record.phase === 'test') args.push('--workdir', '/out', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=1777');
  for (const mount of mounts) args.push('--mount', `type=volume,source=${mount.name},destination=${mount.path}${mount.rw ? '' : ',readonly'}`);
  args.push(config!.imageId, ...command);
  record.state = 'creating'; await persist('creating-container');
  const result = await cli(args, 30000);
  if (result.code || !/^[a-f0-9]{64}$/.test(result.stdout.trim())) { unknownCreation = true; throw Error('CONTAINER_CREATION_UNKNOWN'); }
  record.id = result.stdout.trim(); const current = await inspectContainer(record);
  if (current.kind !== 'match') { unknownCreation = true; throw Error('CONTAINER_IDENTITY_UNKNOWN'); }
  record.createdAt = current.value.Created; record.state = 'created'; await persist('container-created');
  if (!checkPolicy(current.value, record.phase, command)) throw Error('CONTAINER_POLICY_MISMATCH');
}
async function runPhase(record: ContainerRecord, launch: Launch) {
  if (stopping) return false;
  const phaseName = record.phase === 'load' ? 'loading' : record.phase === 'compile' ? 'compiling' : 'testing';
  emit({ v: 1, type: 'phase', phase: phaseName });
  const phaseTimer = setTimeout(() => stop('phase-deadline', 'failed'), 60000);
  try {
    await createContainer(record, launch.testFiles); if (stopping) return false;
    const command = commandFor(record.phase, launch.testFiles), commandHash = createHash('sha256').update(JSON.stringify(command)).digest('hex');
    const child = spawn(config!.dockerPath, ['--host', endpoint, 'start', '--attach', ...(record.phase === 'load' ? ['--interactive'] : []), record.id], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let bytes = 0; const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    for (const stream of ['stdout', 'stderr'] as const) child[stream].on('data', (chunk: Buffer) => {
      bytes += chunk.length; if (bytes > 128 * 1024) { stop('phase-log-limit', 'failed'); return; }
      const text = decoders[stream].write(chunk); if (text) emit({ v: 1, type: 'log', phase: record.phase, stream, text });
    });
    child.stdin.on('error', () => {});
    if (record.phase === 'load') child.stdin.end(JSON.stringify({ files: launch.files }) + '\n'); else child.stdin.end();
    const closed = new Promise<void>(done => { child.once('error', () => done()); child.once('close', () => done()); });
    await Promise.race([closed, stopped]);
    if (stopping) { child.kill(); await Promise.race([closed, new Promise<void>(done => setTimeout(done, 5000))]); }
    for (const stream of ['stdout', 'stderr'] as const) { const text = decoders[stream].end(); if (text) emit({ v: 1, type: 'log', phase: record.phase, stream, text }); }
    const current = await inspectContainer(record);
    if (current.kind !== 'match') throw Error('CONTAINER_STATE_UNKNOWN');
    const state = current.value.State;
    const naturalExit = !stopping && state?.Running === false && state?.Status === 'exited' && typeof state.ExitCode === 'number' && !!state.StartedAt && !state.StartedAt.startsWith('0001-') && !!state.FinishedAt && !state.FinishedAt.startsWith('0001-');
    const phase: CodePhase = { phase: record.phase, containerId: record.id, imageId: config!.imageId, exitCode: typeof state?.ExitCode === 'number' && !state.Running ? state.ExitCode : null, oomKilled: state?.OOMKilled === true, naturalExit, commandHash };
    receipt!.phases.push(phase); await persist('phase-finished');
    if (stopping) return false;
    if (!naturalExit) throw Error('CONTAINER_EXIT_UNKNOWN');
    return phase.exitCode === 0 && !phase.oomKilled;
  } finally { clearTimeout(phaseTimer); }
}
async function cleanup() {
  emit({ v: 1, type: 'phase', phase: 'cleaning' }); let confirmed = !unknownCreation;
  for (const record of receipt!.resources.containers) {
    if (record.state === 'planned' || record.state === 'blocked' || record.state === 'removed') continue;
    let current = await inspectContainer(record);
    if (current.kind === 'missing') { if (record.state !== 'created') confirmed = false; else { record.removed = true; record.state = 'removed'; } continue; }
    if (current.kind !== 'match') { confirmed = false; continue; }
    record.id = current.value.Id; record.createdAt = current.value.Created; record.state = 'created';
    try { await persist('cleaning'); } catch { confirmed = false; continue; }
    if (current.value.State?.Running) await cli(['kill', record.id]);
    current = await inspectContainer(record);
    if (current.kind !== 'match' || current.value.State?.Running !== false || current.value.State?.Pid !== 0) { confirmed = false; continue; }
    const removed = await cli(['rm', record.id]); const after = await inspectContainer(record);
    if (removed.code || after.kind !== 'missing') { confirmed = false; continue; }
    record.removed = true; record.state = 'removed';
    try { await persist('cleaning'); } catch { confirmed = false; }
  }
  for (const record of receipt!.resources.volumes) {
    if (record.state === 'planned' || record.state === 'blocked' || record.state === 'removed') continue;
    const current = await inspectVolume(record);
    if (current.kind === 'missing') { if (record.state !== 'created') confirmed = false; else { record.removed = true; record.state = 'removed'; } continue; }
    if (current.kind !== 'match') { confirmed = false; continue; }
    record.createdAt = current.value.CreatedAt; record.state = 'created';
    try { await persist('cleaning'); } catch { confirmed = false; continue; }
    const removed = await cli(['volume', 'rm', record.name]); const after = await inspectVolume(record);
    if (removed.code || after.kind !== 'missing') { confirmed = false; continue; }
    record.removed = true; record.state = 'removed';
    try { await persist('cleaning'); } catch { confirmed = false; }
  }
  return confirmed;
}
function resources() { return { containers: receipt!.resources.containers.filter(r => r.state !== 'planned' && r.state !== 'blocked').map(({ id, name, removed }) => ({ id, name, removed })), volumes: receipt!.resources.volumes.filter(r => r.state !== 'planned' && r.state !== 'blocked').map(({ name, removed }) => ({ name, removed })) }; }
function newReceipt(launch: Launch, supervisor: { pid: number; birth: string }): Receipt {
  const n = names(launch.runId);
  return { schemaVersion: 1, runId: launch.runId, ownerId: launch.ownerId, componentHash: launch.componentHash, imageId: launch.imageId, snapshotHash: launch.snapshotHash, supervisor, resourceNonce: randomBytes(16).toString('hex'), status: 'intent', phases: [], stopConfirmed: false,
    resources: { containers: (['load', 'compile', 'test'] as const).map(phase => ({ id: '', name: n[phase], phase, state: 'planned', removed: false })), volumes: (['source', 'output'] as const).map(kind => ({ name: n[kind], kind, state: 'planned', removed: false })) } };
}
async function readReceipt() {
  const value = JSON.parse(await readFile(resolve(config!.receiptRoot, config!.runId + '.json'), 'utf8')) as Receipt, n = names(config!.runId);
  if (value.schemaVersion !== 1 || value.runId !== config!.runId || value.ownerId !== config!.ownerId || value.componentHash !== config!.componentHash || value.imageId !== config!.imageId || !Number.isSafeInteger(value.supervisor?.pid) || value.supervisor.pid < 1 || !/^\d{1,20}$/.test(value.supervisor.birth) || !/^[a-f0-9]{32}$/.test(value.resourceNonce) || !sha.test(value.snapshotHash) || !Array.isArray(value.phases) || !Array.isArray(value.resources?.containers) || value.resources.containers.length !== 3 || !Array.isArray(value.resources?.volumes) || value.resources.volumes.length !== 2) throw Error('RECEIPT_IDENTITY_INVALID');
  for (const phase of ['load', 'compile', 'test'] as const) { const matches = value.resources.containers.filter(r => r.phase === phase && r.name === n[phase]); if (matches.length !== 1 || !['planned', 'creating', 'created', 'removed', 'blocked'].includes(matches[0].state) || !/^(?:[a-f0-9]{64})?$/.test(matches[0].id)) throw Error('RECEIPT_RESOURCES_INVALID'); }
  for (const kind of ['source', 'output'] as const) { const matches = value.resources.volumes.filter(r => r.kind === kind && r.name === n[kind]); if (matches.length !== 1 || !['planned', 'creating', 'created', 'removed', 'blocked'].includes(matches[0].state)) throw Error('RECEIPT_RESOURCES_INVALID'); }
  return value;
}
function finishWithoutReceipt(reason: string, stopConfirmed = false) {
  const result: CodeRuntimeResult = { outcome: 'unknown', reason, phases: [], stopConfirmed, finishedAt: new Date().toISOString(), resources: { containers: [], volumes: [] } };
  emit({ v: 1, type: 'result', result }); finished = true; process.exitCode = stopConfirmed ? 0 : 2; process.stdin.destroy();
}
async function cleanupWithoutReceipt(expected: { pid: number; birth: string } | undefined) {
  if (!expected) return finishWithoutReceipt('receipt-missing');
  let state: string;
  try { state = await previousSupervisor(expected.pid, expected.birth); } catch { state = 'unknown'; }
  if (state === 'active' || state === 'unknown') return finishWithoutReceipt(state === 'active' ? 'CODE_SUPERVISOR_ACTIVE' : 'CODE_SUPERVISOR_STATE_UNKNOWN');
  const n = names(config!.runId);
  const checks = await Promise.all([
    ...(['load', 'compile', 'test'] as const).map(phase => cli(['container', 'inspect', n[phase], '--format', '{{json .}}'])),
    ...(['source', 'output'] as const).map(kind => cli(['volume', 'inspect', n[kind], '--format', '{{json .}}'])),
  ]);
  if (checks.some(check => check.code === 0)) return finishWithoutReceipt('receipt-missing-resources-present');
  if (checks.some(check => check.code !== 1 || !missing(check))) return finishWithoutReceipt('resource-inspection-unknown');
  return finishWithoutReceipt('ended-before-resource-receipt', true);
}
async function start(value: unknown) {
  const type = (value as { type?: string })?.type;
  const parsed = type === 'cleanup' ? cleanupSchema.parse(value) : launchSchema.parse(value);
  if (!isAbsolute(parsed.dockerPath) || basename(parsed.dockerPath).toLowerCase() !== 'docker.exe' || !isAbsolute(parsed.receiptRoot) || !isAbsolute(parsed.processAdapterPath) || basename(parsed.processAdapterPath).toLowerCase() !== 'windows-process.exe') throw Error('SUPERVISOR_CONFIG_INVALID');
  if (parsed.type === 'launch') {
    const files = validateFiles(parsed.files), fileNames = new Set(files.map(file => file.path));
    if (new Set(parsed.testFiles).size !== parsed.testFiles.length || parsed.testFiles.some(path => !fileNames.has(path) || !/\.(?:test|spec)\.(?:ts|mts|js|mjs)$/.test(path) || /\.d\.(?:ts|mts)$/.test(path))) throw Error('INVALID_TEST_FILES');
    config = { ...parsed, files };
    const self = await nativeProcess('snapshot', process.pid, '', config.processAdapterPath);
    receipt = newReceipt(config, { pid: process.pid, birth: self.birth });
  } else {
    config = parsed;
    try { receipt = await readReceipt(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { await cleanupWithoutReceipt(parsed.expectedSupervisor); return; } throw error; }
    if (parsed.expectedSupervisor && (parsed.expectedSupervisor.pid !== receipt.supervisor.pid || parsed.expectedSupervisor.birth !== receipt.supervisor.birth)) {
      finishWithoutReceipt('CODE_SUPERVISOR_IDENTITY_MISMATCH'); return;
    }
  }
  started = performance.now(); lastBeat = started;
  let outcome: CodeRuntimeResult['outcome'] = 'unknown', reason = '', confirmed = false, intentEstablished = config.type === 'cleanup';
  try {
    if (config.type === 'cleanup') {
      let state: string;
      try { state = await previousSupervisor(receipt.supervisor.pid, receipt.supervisor.birth); } catch { state = 'unknown'; }
      if (state === 'active' || state === 'unknown') {
        const result: CodeRuntimeResult = { outcome: 'unknown', reason: state === 'active' ? 'CODE_SUPERVISOR_ACTIVE' : 'CODE_SUPERVISOR_STATE_UNKNOWN', phases: receipt.phases, stopConfirmed: false, finishedAt: new Date().toISOString(), resources: resources() };
        emit({ v: 1, type: 'result', result }); finished = true; process.exitCode = 2; process.stdin.destroy(); return;
      }
      reason = 'explicit-cleanup';
    }
    else {
      const claim = resolve(config.receiptRoot, config.runId + '.claim'), receiptPath = resolve(config.receiptRoot, config.runId + '.json');
      await mkdir(dirname(claim), { recursive: true });
      await writeFile(claim, '', { flag: 'wx', flush: true });
      if (existsSync(receiptPath)) throw Error('RECEIPT_ALREADY_EXISTS');
      await persist('intent'); intentEstablished = true;
      const image = await cli(['image', 'inspect', config.imageId, '--format', '{{json .}}']);
      if (image.code) throw Error('IMAGE_INSPECTION_UNKNOWN');
      const inspected = JSON.parse(image.stdout);
      if (inspected.Id !== config.imageId || inspected.Config?.Labels?.['cn.duli.component'] !== 'p65-code' || inspected.Config?.Labels?.['cn.duli.component-hash'] !== config.componentHash) throw Error('IMAGE_IDENTITY_INVALID');
      for (const volume of receipt.resources.volumes) { if (stopping) break; await createVolume(volume); }
      let allPassed = !stopping;
      for (const record of receipt.resources.containers) {
        if (!allPassed || stopping) break;
        allPassed = await runPhase(record, config);
        if (!allPassed && !stopping) { outcome = 'failed'; reason = record.phase + '-command-failed'; }
      }
      if (stopping) { outcome = stopClass; reason = stopReason; }
      else if (allPassed && receipt.phases.length === 3) { outcome = 'passed'; reason = 'fixed-command-exit-zero'; }
    }
  } catch (error) { outcome = 'unknown'; reason = (error as Error).message || 'SUPERVISOR_ERROR'; }
  if (!intentEstablished) {
    const result: CodeRuntimeResult = { outcome: 'unknown', reason, phases: [], stopConfirmed: false, finishedAt: new Date().toISOString(), resources: { containers: [], volumes: [] } };
    emit({ v: 1, type: 'result', result }); finished = true; process.exitCode = 2; process.stdin.destroy(); return;
  }
  try { confirmed = await cleanup(); } catch { confirmed = false; }
  if (!confirmed) { outcome = 'unknown'; reason = reason || 'cleanup-unconfirmed'; }
  receipt.stopConfirmed = confirmed; receipt.finishedAt = new Date().toISOString();
  try { await persist(confirmed ? 'finished' : 'cleanup-unconfirmed'); } catch { confirmed = false; receipt.stopConfirmed = false; outcome = 'unknown'; reason = 'receipt-write-failed'; }
  const result: CodeRuntimeResult = { outcome, ...(reason ? { reason } : {}), phases: receipt.phases, stopConfirmed: confirmed, finishedAt: receipt.finishedAt, resources: resources(), isolation: { network: 'none', readOnlyRoot: true, fixedStages: true, nodePermission: true, privateVolumes: true } };
  emit({ v: 1, type: 'result', result }); finished = true; process.exitCode = confirmed ? 0 : 2; process.stdin.destroy();
}
let launched = false;
process.stdout.on('error', () => stop('application-output-closed'));
process.stdin.on('data', (chunk: Buffer) => {
  input += inputDecoder.write(chunk);
  if (Buffer.byteLength(input) > 2 * 1024 * 1024) { stop('control-frame-limit', 'failed'); return; }
  for (;;) {
    const end = input.indexOf('\n'); if (end < 0) break; const line = input.slice(0, end); input = input.slice(end + 1);
    try {
      const value = JSON.parse(line);
      if (!launched) { launched = true; void start(value).catch(() => { emit({ v: 1, type: 'result', result: { outcome: 'unknown', reason: 'invalid-launch-or-receipt', phases: [], stopConfirmed: false, finishedAt: new Date().toISOString(), resources: { containers: [], volumes: [] } } }); finished = true; process.exitCode = 2; process.stdin.destroy(); }); continue; }
      if (value?.v !== 1) throw Error('control');
      if (value.type === 'heartbeat' && !stopping) lastBeat = performance.now();
      else if (value.type === 'stop') stop(typeof value.reason === 'string' ? value.reason : 'stopped');
      else throw Error('control');
    } catch { stop('invalid-control', 'failed'); }
  }
});
process.stdin.on('end', () => { if (!launched) { finished = true; process.exit(0); } stop('application-closed'); });
process.on('SIGTERM', () => { if (!launched) process.exit(0); stop('supervisor-terminated'); });
process.on('SIGINT', () => { if (!launched) process.exit(0); stop('supervisor-terminated'); });
setInterval(() => {
  if (!launched || stopping || finished) return;
  if (performance.now() - lastBeat > 15000) stop('foreground-heartbeat-expired');
  else if (performance.now() - started > 90000) stop('run-deadline', 'failed');
}, 250).unref();
