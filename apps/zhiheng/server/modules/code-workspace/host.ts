import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { safeHostEnvironment } from '../harness/component';
import type { CodeRuntimeResult } from '../../../shared/code-workspace';

export type CodeHostEvent =
  | { v: 1; type: 'phase'; phase: 'loading' | 'compiling' | 'testing' | 'cleaning' }
  | { v: 1; type: 'log'; phase: 'load' | 'compile' | 'test'; stream: 'stdout' | 'stderr'; text: string }
  | { v: 1; type: 'result'; result: CodeRuntimeResult };

export function launchCodeHost(options: { supervisorPath: string; launch: unknown; deferred?: boolean; onEvent(event: CodeHostEvent): void; onExit(code: number | null): void }) {
  const processHost = spawn(process.execPath, [options.supervisorPath], { env: { ...safeHostEnvironment(), ELECTRON_RUN_AS_NODE: '1' }, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let ended = false, started = false, stopped = false, buffer = '', total = 0; const decoder = new StringDecoder('utf8');
  const write = (value: unknown) => { if (!ended && processHost.stdin.writable) processHost.stdin.write(JSON.stringify(value) + '\n'); };
  processHost.stdin.on('error', () => {});
  processHost.stdout.on('data', (chunk: Buffer) => {
    total += chunk.length; buffer += decoder.write(chunk);
    if (total > 4 * 1024 * 1024 || Buffer.byteLength(buffer) > 1024 * 1024) { write({ v: 1, type: 'stop', reason: 'host-protocol-limit' }); return; }
    for (;;) {
      const end = buffer.indexOf('\n'); if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try {
        const value = JSON.parse(line);
        if (value?.v !== 1 || !['phase', 'log', 'result'].includes(value.type)) throw Error('protocol');
        options.onEvent(value as CodeHostEvent);
      } catch { write({ v: 1, type: 'stop', reason: 'host-protocol-invalid' }); }
    }
  });
  processHost.stderr.on('data', () => {});
  const exited = new Promise<void>(resolve => {
    const finish = (code: number | null) => { if (ended) return; ended = true; options.onExit(code); resolve(); };
    processHost.once('exit', finish); processHost.once('error', () => finish(-1));
  });
  const start = () => { if (!started && !stopped && !ended) { started = true; write(options.launch); } };
  const stop = (reason: string) => {
    if (stopped || ended) return; stopped = true;
    if (started) write({ v: 1, type: 'stop', reason: String(reason).slice(0, 80) });
    else processHost.stdin.end();
  };
  if (!options.deferred) start();
  return { start, heartbeat: () => { if (started && !stopped) write({ v: 1, type: 'heartbeat' }); }, stop, pid: processHost.pid, exited };
}
