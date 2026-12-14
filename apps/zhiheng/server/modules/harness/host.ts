import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { safeHostEnvironment } from './component';
import { StringDecoder } from 'node:string_decoder';
import {harnessTransportBytes} from '../../../shared/harness-transport';

export type HostMessage = { v: 1; type: 'runtime'; frame: any } | { v: 1; type: 'lifecycle'; phase: string; containerId?: string; proof?: { confirmed: boolean; [key: string]: unknown }; reason?: string };
export type HarnessHost = { write(message: unknown): void; heartbeat(): void; stop(reason: string): void; pid?: number; exited: Promise<void> };

export function launchHarnessHost(options: {
  supervisorPath: string; launch: unknown; onMessage(message: HostMessage): void; onExit(code: number | null): void;
}): HarnessHost {
  const env = { ...safeHostEnvironment(), ELECTRON_RUN_AS_NODE: '1' };
  const p: ChildProcessWithoutNullStreams = spawn(process.execPath, [options.supervisorPath], { env, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '', ended = false;
  const decoder = new StringDecoder('utf8');
  const write = (value: unknown) => { if (!ended && p.stdin.writable) p.stdin.write(JSON.stringify(value) + '\n'); };
  p.stdin.on('error', () => {});
  p.stdout.on('data', b => {
    buffer += decoder.write(b);
    for (;;) {
      const i = buffer.indexOf('\n'); if (i < 0) break;
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (!line.trim()) continue;
      if(Buffer.byteLength(line)>harnessTransportBytes){write({v:1,type:'stop',reason:'host-protocol-limit'});return;}
      try { const value = JSON.parse(line); if (value.v !== 1 || !['runtime', 'lifecycle'].includes(value.type)) throw Error('protocol'); options.onMessage(value); }
      catch { write({ v: 1, type: 'stop', reason: 'host-protocol-invalid' }); }
    }
    if(Buffer.byteLength(buffer)>harnessTransportBytes)write({v:1,type:'stop',reason:'host-protocol-limit'});
  });
  // Never propagate raw runtime stderr to a UI, report, or model.
  p.stderr.on('data', () => {});
  const exited = new Promise<void>(yes => { p.once('exit', code => { ended = true; options.onExit(code); yes(); }); p.once('error', () => { ended = true; options.onExit(-1); yes(); }); });
  write(options.launch);
  return { write, heartbeat: () => write({ v: 1, type: 'heartbeat' }), stop: reason => write({ v: 1, type: 'stop', reason }), pid: p.pid, exited };
}
