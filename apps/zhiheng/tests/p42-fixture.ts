import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../server/storage';
import { gatewayService } from '../server/modules/model-gateway';
import { localToolService } from '../server/modules/local-tools';
import { harnessService } from '../server/modules/harness';
import { runtimeTools } from '../server/modules/harness/protocol';
import { syntheticReadSource } from './p4-fixture';
import { extensionService } from '../server/modules/extensions';
import type { launchHarnessHost, HostMessage } from '../server/modules/harness/host';
import type { safePost } from '../server/modules/model-gateway/security';

export const fixtureTools = runtimeTools(false);
export const rawModel = (extraMessages: unknown[] = [], tools = fixtureTools) => ({ model: 'deepseek-v4-flash', stream: true, max_tokens: 128, thinking: { type: 'disabled' }, system: '合成协议验证，仅使用获准工具。',
  messages: [{ role: 'user', content: '读取会话信息，然后简短回答。' }, ...extraMessages], tools: tools.map(t => ({ name: 'mcp__duli__' + t.name, description: t.description, input_schema: t.inputSchema })) });
export const modelResponse = (tool = false, usage = true) => ({ id: 'synthetic-response', model: 'synthetic-harness', choices: [{ index: 0, message: { role: 'assistant', content: tool ? null : 'P42_SYNTHETIC_OK', ...(tool ? { tool_calls: [{ id: 'call_info', type: 'function', function: { name: 'mcp__duli__session_info', arguments: '{}' } }] } : {}) }, finish_reason: tool ? 'tool_calls' : 'stop' }], ...(usage ? { usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } } : {}) });
export async function until(predicate: () => boolean | Promise<boolean>, message = 'condition not reached') { for (let i = 0; i < 200; i++) { if (await predicate()) return; await new Promise(r => setTimeout(r, 5)); } throw Error(message); }

export function harnessFixture(options: { memory?:Parameters<typeof harnessService>[2]['memory'];presets?:Parameters<typeof harnessService>[2]['presets'];transport?: typeof safePost; stopConfirmed?: boolean;deferStopProof?:boolean; requireInstalled?: () => Promise<void>; assignment?:Parameters<typeof harnessService>[2]['assignment'];resources?:Parameters<typeof harnessService>[2]['resources'];nativeTools?:Parameters<typeof harnessService>[2]['nativeTools'];taskName?:string;engine?:'dsh' } = {}) {
  const task = join(fileURLToPath(new URL('../../../', import.meta.url)), 'work/tasks',options.taskName??'duli-p42-harness-20261107','tmp/unit'); mkdirSync(task, { recursive: true });
  const dataDir = mkdtempSync(join(task, 'case-')), store = createStore(':memory:'), key = randomBytes(32); let time = 1000;
  const extensions = extensionService(store, key, { version: 'test', desktop: true, authorize() {} });
  const transmitted: any[] = [], gateway = gatewayService(store.scope('ai.private.providers'), store.scope('model_gateway.runs'), key, store, {
    transport: options.transport ?? (async (_a, _b, _c, _d, body, _s, control) => { control?.beforeDispatch?.(); transmitted.push(body); return modelResponse(); }),
  });
  const provider = gateway.save({ name: 'Synthetic Harness Provider', type: 'openai-chat', baseUrl: 'https://synthetic.example/v1', model: 'synthetic-harness', apiKey: 'SYNTHETIC_PRIVATE_CREDENTIAL', dailyLimit: 30, enabled: true, thinking: 'disabled', maxOutputTokens: 128 });
  const source = syntheticReadSource(), readTools = localToolService(store, key, { source: source.port, sessionId: gateway.sessionId, sessionActive: gateway.sessionActive, targetYear: () => 2027 });
  let callback: ((m: HostMessage) => void) | undefined, exit: (() => void) | undefined;
  const responses: any[] = [], launches: any[] = [], stops: string[] = [];
  const launcher: typeof launchHarnessHost = config => {
    callback = config.onMessage; launches.push(config.launch); const exited = new Promise<void>(r => exit = r);
    return { write: message => responses.push(message), heartbeat: () => {}, stop: reason => { stops.push(reason); queueMicrotask(() => { callback?.({ v: 1, type: 'lifecycle', phase: 'stopping', reason }); if(options.deferStopProof)return;callback?.({ v: 1, type: 'lifecycle', phase: options.stopConfirmed === false ? 'stop-unconfirmed' : 'stopped', proof: { confirmed: options.stopConfirmed !== false } }); exit?.(); }); }, exited };
  };
  const component = { componentDir: '', supervisorPath: '/synthetic-supervisor', dataDir, status: async () => ({ available: true, installed: true, installing: false, sdkVersion: '0.2.1-rc.5', componentHash: 'a'.repeat(64), imageId: 'sha256:' + 'b'.repeat(64), message: 'test-only' }),
    requireInstalled: async () => { await options.requireInstalled?.(); return { available: true, installed: true, installing: false, sdkVersion: '0.2.1-rc.5', componentHash: 'a'.repeat(64), imageId: 'sha256:' + 'b'.repeat(64), message: 'test-only', dockerPath: 'C:/synthetic/docker.exe' }; }, install: async () => ({ accepted: true }), waitInstall: async () => {} };
  const service = harnessService(store, key, { memory:options.memory,presets:options.presets,resources:options.resources, nativeTools:options.nativeTools, extensions, gateway, readTools, component, dataDir, launcher, nowMono: () => time,assignment:options.assignment });
  return { store, key, extensions, gateway, readTools, service, provider, source, transmitted, responses, launches, stops,
    finishStop:()=>{callback?.({v:1,type:'lifecycle',phase:'stopped',proof:{confirmed:true}});exit?.();},
    advance: (ms: number) => { time += ms; },
    emit: (frame: unknown) => callback?.({ v: 1, type: 'runtime', frame }),
    lifecycle: (phase: string, proof?: { confirmed: boolean }) => callback?.({ v: 1, type: 'lifecycle', phase, proof }),
    async start(input: any = {}) {
      const raw = { mode: 'live', engine:options.engine, prompt: '这是原创合成测试，请读取会话信息后简短回答。', providerId: provider.id, maxOutputTokens: 128, acceptUnknownPricing: true, ...input };
      for (const name of Object.keys(raw)) if (raw[name] === undefined) delete raw[name];
      const p = await service.preview(raw);
      return service.start({ previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledge: true });
    },
    async close() { extensions.close(); await service.close(); await readTools.close(); gateway.close(); store.close(); key.fill(0); },
  };
}
