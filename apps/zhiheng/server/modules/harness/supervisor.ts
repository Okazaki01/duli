import {maxHarnessTools} from '../../../shared/harness-tools';
// Independent trusted host process. It receives no model key or reading capability.
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { resolve, dirname, isAbsolute, basename } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { StringDecoder } from 'node:string_decoder';
import {harnessTransportBytes} from '../../../shared/harness-transport';
const endpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine';

const launchSchema = z.strictObject({ v: z.literal(1), type: z.literal('launch'), dockerPath: z.string().min(1).max(2048),
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/), containerName: z.string().regex(/^duli-p42-[a-f0-9-]{36}$/),
  ownerId: z.string().uuid(), componentHash: z.string().regex(/^[a-f0-9]{64}$/), receiptRoot: z.string().max(2048),
  runtime: z.strictObject({ v: z.literal(1), type: z.literal('start'), sessionId: z.string().uuid(), mode: z.enum(['live', 'local-rehearsal']),
    presetInstructions:z.string().max(8000).optional(), prompt: z.string().min(1), maxTokens: z.number().int().min(1).max(1000000).nullable(), tools: z.array(z.record(z.string(), z.unknown())).min(1).max(maxHarnessTools) }) });
type Launch = z.infer<typeof launchSchema>;
let config: Launch | undefined, attached: ChildProcessWithoutNullStreams | undefined;
let createAttempted = false, createSettled = false, createSucceeded = false, containerId = '', stopping = false, finished = false;
let lastBeat = performance.now(), started = performance.now(), cause = 'application-closed';
let stopPromise: Promise<void> | undefined, createPromise: Promise<void> | undefined;
let isolation: Record<string, unknown> | undefined;
let inputBuffer = '', outputBuffer = '', stderrBytes = 0;
const inputDecoder = new StringDecoder('utf8'), outputDecoder = new StringDecoder('utf8');
function send(message: unknown) { if (process.stdout.writable) process.stdout.write(JSON.stringify(message) + '\n'); }
function cli(args: string[], timeout = 15000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolveResult => {
    execFile(config!.dockerPath, ['--host', endpoint, ...args], { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolveResult({ code: error ? typeof error.code === 'number' ? error.code : -1 : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}
async function receipt(value: Record<string, unknown>) {
  if (!config) return;
  const path = resolve(config.receiptRoot, config.runtime.sessionId + '.json');
  await mkdir(dirname(path), { recursive: true }); const temporary = path + '.pending';
  await writeFile(temporary, JSON.stringify({ schemaVersion: 1, sessionId: config.runtime.sessionId, containerName: config.containerName,
    ownerId: config.ownerId, componentHash: config.componentHash, imageId: config.imageId, containerId, isolation, at: new Date().toISOString(), ...value }), { encoding: 'utf8', flush: true });
  await rename(temporary, path);
}
async function inspect() {
  const r = await cli(['inspect', containerId || config!.containerName, '--format', '{{json .}}']);
  if (r.code !== 0) return { missing: /No such (object|container)/i.test(r.stderr), unknown: true } as const;
  try {
    const value = JSON.parse(r.stdout), labels = value.Config?.Labels;
    if (labels?.['cn.duli.session'] !== config!.runtime.sessionId || labels?.['cn.duli.owner'] !== config!.ownerId || value.Image !== config!.imageId || !/^[a-f0-9]{64}$/.test(value.Id ?? '')) throw Error('identity');
    return { missing: false, unknown: false, value } as const;
  } catch { return { missing: false, unknown: true } as const; }
}
function writeRuntime(value: unknown) {
  if (attached?.stdin.writable && !finished) attached.stdin.write(JSON.stringify(value) + '\n');
}
async function stop(reason: string) {
  if (stopPromise) return stopPromise;
  stopping = true; cause = reason;
  stopPromise = (async () => {
    send({ v: 1, type: 'lifecycle', phase: 'stopping', reason });
    writeRuntime({ v: 1, type: 'stop', reason });
    await createPromise?.catch(() => {});
    let proof: Record<string, unknown> = { confirmed: false, reason, createSettled, createSucceeded };
    if (config) {
      const current = await inspect();
      if (!current.unknown) {
        if (current.value.State?.Running) await cli(['kill', current.value.Id]);
        const afterKill = await inspect();
        const wasStopped = !afterKill.unknown && afterKill.value.State?.Running === false && afterKill.value.State?.Pid === 0;
        const removed = await cli(['rm', '--force', current.value.Id]);
        const absent = await inspect();
        if (removed.code === 0 && absent.missing) proof = { confirmed: true, reason, removed: true, observedStoppedBeforeRemoval: wasStopped, pid: 0 };
      } else if (current.missing && !createAttempted) proof = { confirmed: true, reason, neverCreated: true, pid: 0 };
      else if (current.missing && createSettled && !createSucceeded) {
        // A create error may have an unknown daemon outcome; do not certify disappearance as a completed stop.
        proof = { confirmed: false, reason, createOutcomeUnknown: true };
      } else if (current.missing && createSucceeded) proof = { confirmed: true, reason, removed: true, pid: 0 };
      await receipt({ status: proof.confirmed ? 'stopped' : 'stop-unconfirmed', stopProof: proof }).catch(() => {});
    }
    finished = true; attached?.stdin.end(); attached?.kill();
    send({ v: 1, type: 'lifecycle', phase: proof.confirmed ? 'stopped' : 'stop-unconfirmed', proof });
    setTimeout(() => process.exit(proof.confirmed ? 0 : 2), 50);
  })();
  return stopPromise;
}
function consumeOutput(chunk: Buffer) {
  outputBuffer += outputDecoder.write(chunk);
  for (;;) {
    const end = outputBuffer.indexOf('\n'); if (end < 0) break;
    const line = outputBuffer.slice(0, end); outputBuffer = outputBuffer.slice(end + 1); if (!line.trim()) continue;
    if(Buffer.byteLength(line)>harnessTransportBytes){void stop('runtime-frame-limit');return;}
    try {
      const frame = JSON.parse(line); if (!frame || frame.v !== 1 || typeof frame.type !== 'string') throw Error('frame');
      // Container output is never allowed to impersonate a trusted lifecycle receipt.
      send({ v: 1, type: 'runtime', frame });
    } catch { void stop('runtime-protocol-invalid'); }
  }
  if(Buffer.byteLength(outputBuffer)>harnessTransportBytes)void stop('runtime-frame-limit');
}
async function launch(value: unknown) {
  config = launchSchema.parse(value);
  if (!isAbsolute(config.dockerPath) || basename(config.dockerPath).toLowerCase() !== 'docker.exe' || !isAbsolute(config.receiptRoot)) throw Error('SUPERVISOR_CONFIG_INVALID');
  lastBeat = performance.now(); started = performance.now();
  await receipt({ status: 'creating', stopProof: { confirmed: false } });
  if (stopping) return;
  createAttempted = true;
  createPromise = (async () => {
    const created = await cli(['create', '--interactive', '--name', config!.containerName, '--label', 'cn.duli.component=p42',
      '--label', 'cn.duli.session=' + config!.runtime.sessionId, '--label', 'cn.duli.owner=' + config!.ownerId,
      '--network=none', '--read-only', '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--memory=768m', '--memory-swap=768m', '--cpus=1', '--pids-limit=96', '--restart=no', '--log-driver=none',
      '--tmpfs', '/state:rw,noexec,nosuid,nodev,size=32m,uid=1000,gid=1000,mode=1777',
      '--tmpfs', '/work:rw,noexec,nosuid,nodev,size=8m,uid=1000,gid=1000,mode=1777',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=1777', config!.imageId], 30000);
    createSettled = true;
    if (created.code !== 0 || !/^[a-f0-9]{64}$/.test(created.stdout.trim())) throw Error('HARNESS_CONTAINER_CREATE_FAILED');
    containerId = created.stdout.trim(); createSucceeded = true;
  })();
  try { await createPromise; } catch { void stop('container-create-failed'); return; }
  if (stopping) return;
  const observed = await inspect();
  if (observed.unknown) { void stop('container-inspection-failed'); return; }
  const c = observed.value, h = c.HostConfig;
  if (h.NetworkMode !== 'none' || h.Privileged || !h.ReadonlyRootfs || c.Config?.User !== '1000:1000' ||
      (h.Binds?.length ?? 0) !== 0 || (h.Mounts?.length ?? 0) !== 0 || h.Memory !== 768 * 1024 * 1024 || h.MemorySwap !== h.Memory ||
      h.PidsLimit !== 96 || h.NanoCpus !== 1000000000 || !h.CapDrop?.includes('ALL') || h.CapAdd?.length ||
      !h.SecurityOpt?.some((s: string) => s === 'no-new-privileges' || s === 'no-new-privileges:true') || h.RestartPolicy?.Name !== 'no' || h.LogConfig?.Type !== 'none') {
    void stop('container-policy-mismatch'); return;
  }
  const paths = Object.keys(h.Tmpfs ?? {}).sort();
  if (JSON.stringify(paths) !== JSON.stringify(['/state', '/tmp', '/work'])) { void stop('container-mount-mismatch'); return; }
  isolation = { network: h.NetworkMode, readonlyRoot: h.ReadonlyRootfs, user: c.Config.User, capabilitiesDropped: h.CapDrop,
    noNewPrivileges: true, memoryBytes: h.Memory, memorySwapBytes: h.MemorySwap, pidsLimit: h.PidsLimit, cpuCount: 1,
    hostBinds: 0, restart: h.RestartPolicy.Name, logDriver: h.LogConfig.Type, tmpfs: h.Tmpfs };
  await receipt({ status: 'starting', stopProof: { confirmed: false } });
  if (stopping) return;
  attached = spawn(config.dockerPath, ['--host', endpoint, 'start', '--attach', '--interactive', containerId], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  attached.stdout.on('data', consumeOutput);
  attached.stderr.on('data', b => { stderrBytes += b.length; if (stderrBytes > 32768) void stop('runtime-stderr-limit'); });
  attached.on('error', () => { void stop('container-attach-failed'); });
  attached.on('exit', () => { if (!stopping) void stop('runtime-exited'); });
  attached.stdin.on('error', () => { if (!stopping) void stop('runtime-input-closed'); });
  writeRuntime(config.runtime);
  send({ v: 1, type: 'lifecycle', phase: 'started', containerId });
}
process.stdout.on('error', () => { void stop('application-output-closed'); });
process.stdin.on('data', chunk => {
  inputBuffer += inputDecoder.write(chunk);
  for (;;) {
    const end = inputBuffer.indexOf('\n'); if (end < 0) break;
    const line = inputBuffer.slice(0, end); inputBuffer = inputBuffer.slice(end + 1);
    if(Buffer.byteLength(line)>harnessTransportBytes){void stop('control-frame-limit');return;}
    try {
      const data = JSON.parse(line);
      if (!config) { void launch(data).catch(() => stop('invalid-launch')); continue; }
      if (data.v !== 1) throw Error('version');
      if (data.type === 'heartbeat' && !stopping) { lastBeat = performance.now(); writeRuntime({ v: 1, type: 'heartbeat' }); }
      else if (data.type === 'response' && !stopping) writeRuntime(data);
      else if (data.type === 'stop') void stop(typeof data.reason === 'string' ? data.reason.slice(0, 80) : 'stopped');
      else throw Error('control');
    } catch { void stop('invalid-control'); }
  }
  if(Buffer.byteLength(inputBuffer)>harnessTransportBytes)void stop('control-frame-limit');
});
process.stdin.on('end', () => { void stop('application-closed'); });
process.on('SIGTERM', () => { void stop('supervisor-terminated'); });
process.on('SIGINT', () => { void stop('supervisor-terminated'); });
setInterval(() => {
  if (stopping || finished) return;
  if (performance.now() - lastBeat > 15000) void stop('foreground-heartbeat-expired');
  else if (performance.now() - started > 15 * 60000) void stop('session-deadline');
}, 500).unref();
