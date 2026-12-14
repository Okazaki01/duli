import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createStore } from '../server/storage';
import { gatewayService, type ChatStreamEvent, type ModelRun, type StoredProvider } from '../server/modules/model-gateway';
import { safePost, type PostOptions } from '../server/modules/model-gateway/security';
import type { ChatModelInput } from '../server/modules/model-gateway/chat-wire';

const key = 'synthetic-credential-cross-chunks';
const config = { name: 'synthetic', type: 'openai-chat' as const, baseUrl: 'https://example.com/v1', model: 'synthetic', apiKey: key, enabled: true, dailyLimit: 100, maxOutputTokens: 128, thinking: 'enabled' as const };
const chat: ChatModelInput = { messages: [{ role: 'user', content: '原创合成测试' }], tools: [{ type: 'function', function: { name: 'session_info', description: 'session', parameters: { type: 'object' } } }] };
const event = (delta: object, finish: string | null = null) => ({ id: 'synthetic-id', model: 'synthetic', choices: [{ index: 0, delta, finish_reason: finish }] });
const usage = { choices: [], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } };
const frame = (value: unknown) => Buffer.from(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\r\n\r\n`);
function setup(transport: typeof safePost) {
  const store = createStore(':memory:'), providers = store.scope<StoredProvider>('model_gateway.providers'), runs = store.scope<ModelRun>('model_gateway.runs'), gateway = gatewayService(providers, runs, randomBytes(32), store, { transport });
  const provider = gateway.save(config);
  return { store, gateway, runs, provider, close: () => { gateway.close(); store.close(); } };
}
function emit(control: PostOptions | undefined, value: unknown) { control?.onStreamChunk?.(frame(value)); }
function text(events: ChatStreamEvent[], kind: 'text' | 'reasoning') { return events.filter((e): e is Extract<ChatStreamEvent, { type: 'text' | 'reasoning' }> => e.type === kind).map(e => e.delta).join(''); }

test('P4.3 streaming delivers actual UTF-8 deltas before completion and redacts split secrets in text and reasoning', async () => {
  let release!: () => void, started!: () => void, outbound: any;
  const gate = new Promise<void>(r => release = r), ready = new Promise<void>(r => started = r), events: ChatStreamEvent[] = [];
  const f = setup(async (_a, _b, _c, _d, body, _s, control) => {
    control?.beforeDispatch?.(); outbound = body;
    const bytes = frame(event({ role: 'assistant', content: '你好，实时输出。' }));
    for (const byte of bytes) control?.onStreamChunk?.(Buffer.from([byte]));
    started(); await gate;
    emit(control, event({ content: '正文 ' + key.slice(0, 12), reasoning_content: '思考 ' + key.slice(0, 17) }));
    emit(control, event({ content: key.slice(12) + ' 完成', reasoning_content: key.slice(17) + ' sk-abcdefghijklmnop 结束' }));
    emit(control, event({}, 'stop')); emit(control, usage); emit(control, '[DONE]');
  });
  try {
    const preview = f.gateway.previewChatRequest(f.provider.id, chat, 128, { stream: true });
    const pending = f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, onStreamEvent: e => events.push(e), maxOutputTokens: 128, expectedRequestHash: preview.requestHash });
    await ready;
    assert.equal(text(events, 'text'), '你好，实时输出。');
    assert.equal(JSON.stringify(outbound), preview.bodyJson);
    assert.equal(outbound.stream, true); assert.deepEqual(outbound.stream_options, { include_usage: true }); assert.deepEqual(outbound.thinking, { type: 'enabled' });
    release(); const result = await pending;
    assert.equal(text(events, 'text'), '你好，实时输出。正文 [REDACTED] 完成');
    assert.equal(text(events, 'reasoning'), '思考 [REDACTED] [REDACTED] 结束');
    assert.equal(result.text, text(events, 'text'));
    assert.equal(result.chatResponse!.choices[0].message.reasoning_content, text(events, 'reasoning'));
    assert.equal(result.usage!.totalTokens, 40); assert.equal(f.runs.all()[0].status, 'SUCCEEDED');
    assert.ok(!JSON.stringify(events).includes(key));
  } finally { release(); f.close(); }
});

test('P4.3 tool receiving state is live, decoded arguments appear only after validation, and reasoning can round-trip', async () => {
  const events: ChatStreamEvent[] = [], f = setup(async (_a, _b, _c, _d, _body, _s, control) => {
    control?.beforeDispatch?.();
    emit(control, event({ reasoning_content: '真实思考', tool_calls: [{ index: 0, id: 'call_one', type: 'function', function: { name: 'session_', arguments: '{"query":' } }] }));
    emit(control, event({ tool_calls: [{ index: 0, function: { name: 'info', arguments: '"合成"}' } }] }));
    emit(control, event({}, 'tool_calls')); emit(control, usage); emit(control, '[DONE]');
  });
  try {
    const result = await f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, onStreamEvent: e => events.push(e), maxOutputTokens: 128 });
    assert.deepEqual(events.filter(e => e.type === 'tool-call').map(e => e.phase), ['started', 'complete']);
    assert.equal(events.find(e=>e.type==='tool-call'&&e.phase==='complete')?.delta,'{"query":"合成"}');
    const message = result.chatResponse!.choices[0].message;
    assert.equal(message.reasoning_content, '真实思考'); assert.equal(message.tool_calls![0].function.arguments, '{"query":"合成"}');
    const next: ChatModelInput = { ...chat, messages: [...chat.messages, message, { role: 'tool', tool_call_id: 'call_one', content: 'ok' }] };
    const preview = JSON.parse(f.gateway.previewChatRequest(f.provider.id, next, 128, { stream: true }).bodyJson);
    assert.equal(preview.messages[1].reasoning_content, '真实思考');
  } finally { f.close(); }
});

test('P4.3 missing usage retains UNKNOWN; a dropped stream is UNKNOWN and cannot be resent', async () => {
  let calls = 0;
  const f = setup(async (_a, _b, _c, _d, _body, _s, control) => { calls++; control?.beforeDispatch?.(); emit(control, event({ content: 'partial' })); emit(control, event({}, 'stop')); if (calls === 1) emit(control, '[DONE]'); });
  try {
    const firstId = randomUUID(), result = await f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, operationId: firstId, maxOutputTokens: 128 });
    assert.equal(result.budgetStatus, 'unknown-reserved'); assert.equal(f.runs.all()[0].status, 'UNKNOWN');
    assert.equal((await f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, operationId: firstId, maxOutputTokens: 128 })).reused, true);
    const secondId = randomUUID();
    await assert.rejects(() => f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, operationId: secondId, maxOutputTokens: 128 }), /PROVIDER_STREAM_INCOMPLETE/);
    await assert.rejects(() => f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, operationId: secondId, maxOutputTokens: 128 }), /PROVIDER_RESULT_UNKNOWN/);
    assert.equal(calls, 2); assert.equal(f.runs.all().filter(r => r.status === 'UNKNOWN').length, 2);
  } finally { f.close(); }
});

test('P4.3 cancellation and callback exceptions stop streaming and preserve sent reservations', async () => {
  for (const action of ['abort', 'throw'] as const) {
    const controller = new AbortController(), events: ChatStreamEvent[] = [];
    const f = setup(async (_a, _b, _c, _d, _body, _s, control) => { control?.beforeDispatch?.(); emit(control, event({ content: 'first' })); emit(control, event({ content: 'must not arrive' })); });
    try {
      await assert.rejects(() => f.gateway.generate(f.provider.id, '', controller.signal, { harnessChat: chat, stream: true, maxOutputTokens: 128, onStreamEvent: e => { events.push(e); if (action === 'abort') controller.abort(); else throw Error('sensitive callback details'); } }), action === 'abort' ? /REQUEST_CANCELLED/ : /PROVIDER_STREAM_CALLBACK_FAILED/);
      assert.equal(events.length, 1); assert.equal(f.runs.all()[0].status, 'UNKNOWN');
    } finally { f.close(); }
  }
});

test('P4.3 sensitive tool arguments are withheld across chunks and rejected before completion', async () => {
  const events: ChatStreamEvent[] = [], f = setup(async (_a, _b, _c, _d, _body, _s, control) => {
    control?.beforeDispatch?.();
    emit(control, event({ tool_calls: [{ index: 0, id: 'call_one', type: 'function', function: { name: 'session_info', arguments: '{"value":"' + key.slice(0, 14) } }] }));
    emit(control, event({ tool_calls: [{ index: 0, function: { arguments: key.slice(14) + '"}' } }] }));
    emit(control, event({}, 'tool_calls')); emit(control, usage); emit(control, '[DONE]');
  });
  try {
    await assert.rejects(() => f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, maxOutputTokens: 128, onStreamEvent: e => events.push(e) }), /HARNESS_TOOL_SENSITIVE_OUTPUT_BLOCKED/);
    const args = events.filter(e => e.type === 'tool-call' && e.phase === 'arguments').map(e => e.type === 'tool-call' ? e.delta : '').join('');
    assert.equal(args, ''); assert.ok(!JSON.stringify(events).includes(key));
    assert.equal(events.some(e => e.type === 'tool-call' && e.phase === 'complete'), false); assert.equal(f.runs.all()[0].status, 'UNKNOWN');
  } finally { f.close(); }
});

test('P4.3 transport capacity and malformed UTF-8 reject invalid streams', async () => {
  const inputs: { chunk: Buffer; error: RegExp }[] = [
    { chunk: Buffer.from('data: ' + 'a'.repeat(64 * 1024 * 1024)), error: /PROVIDER_STREAM_FRAME_TOO_LARGE/ },
    { chunk: Buffer.from([0xff]), error: /PROVIDER_STREAM_INVALID/ },
  ];
  for (const input of inputs) {
    const f = setup(async (_a, _b, _c, _d, _body, _s, control) => { control?.beforeDispatch?.(); control?.onStreamChunk?.(input.chunk); });
    try {
      await assert.rejects(() => f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, maxOutputTokens: 128 }), input.error);
      assert.equal(f.runs.all()[0].status, 'UNKNOWN');
    } finally { f.close(); }
  }
});

test('long response and thinking survive previous length and event-count limits',async()=>{
  const content='答'.repeat(60000),reasoning='思'.repeat(60000),events:ChatStreamEvent[]=[];
  const f=setup(async(_a,_b,_c,_d,_body,_s,control)=>{
    control?.beforeDispatch?.();control?.onStreamChunk?.(Buffer.from(':\n\n'.repeat(16385)));
    emit(control,event({content,reasoning_content:reasoning}));emit(control,event({},'stop'));emit(control,usage);emit(control,'[DONE]');
  });
  try{
    const r=await f.gateway.generate(f.provider.id,'',undefined,{harnessChat:chat,stream:true,maxOutputTokens:128,onStreamEvent:e=>events.push(e)});
    assert.equal(r.text,content);assert.equal(r.chatResponse?.choices[0].message.reasoning_content,reasoning);
    assert.equal(text(events,'text'),content);assert.equal(text(events,'reasoning'),reasoning);
  }finally{f.close();}
});

test('P4.3 injected legacy JSON mock remains compatible without synthesizing stream deltas', async () => {
  const events: ChatStreamEvent[] = [], f = setup(async (_a, _b, _c, _d, _body, _s, control) => {
    control?.beforeDispatch?.(); return { id: 'mock', model: 'synthetic', choices: [{ index: 0, message: { role: 'assistant', content: 'mock' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  });
  try {
    const result = await f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, maxOutputTokens: 128, onStreamEvent: e => events.push(e) });
    assert.equal(result.text, 'mock'); assert.deepEqual(events, []); assert.equal(f.runs.all()[0].status, 'SUCCEEDED');
  } finally { f.close(); }
});

test('P4.3 malformed completion and invalid tools cannot complete or bypass preflight', async () => {
  const cases = [
    [event({ tool_calls: [{ index: 0, id: 'bad', type: 'function', function: { name: 'session_info', arguments: '{' } }] }), event({}, 'tool_calls'), usage, '[DONE]'],
    [event({ content: 'text' }), '[DONE]'],
    [event({ content: 'text' }, 'stop'), '[DONE]', event({ content: 'after' })],
    [event({ content: 'text' }, 'stop'), { choices: [], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 99 } }, '[DONE]'],
  ];
  for (let index = 0; index < cases.length; index++) {
    const events: ChatStreamEvent[] = [], f = setup(async (_a, _b, _c, _d, _body, _s, control) => { control?.beforeDispatch?.(); for (const value of cases[index]) emit(control, value); });
    try {
      if (index === 3) {
        const result = await f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, maxOutputTokens: 128, onStreamEvent: e => events.push(e) });
        assert.equal(result.budgetStatus, 'unknown-reserved');
      } else await assert.rejects(() => f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, maxOutputTokens: 128, onStreamEvent: e => events.push(e) }));
      assert.equal(f.runs.all()[0].status, 'UNKNOWN');
      assert.equal(events.some(e => e.type === 'tool-call' && e.phase === 'complete'), false);
    } finally { f.close(); }
  }
  let dispatched = false; const f = setup(async (_a, _b, _c, _d, _body, _s, control) => { control?.beforeDispatch?.(); dispatched = true; });
  try {
    await assert.rejects(() => f.gateway.generate(f.provider.id, '', undefined, { harnessChat: chat, stream: true, maxOutputTokens: 128, beforeDispatch: () => { throw Error('PREVIEW_REVOKED'); } }), /PREVIEW_REVOKED/);
    assert.equal(dispatched, false); assert.equal(f.runs.all()[0].status, 'FAILED_NOT_SENT');
  } finally { f.close(); }
});

test('P4.3 safePost receives a real local SSE response incrementally using its existing pinned local path', async t => {
  let received!: () => void, release!: () => void;
  const ready = new Promise<void>(r => received = r), gate = new Promise<void>(r => release = r);
  const server = createServer(async (req, res) => {
    if(req.url==='/api/diagnostic'){res.writeHead(400,{'content-type':'application/json','x-request-id':'req_1234567890abcdef'});res.end(JSON.stringify({error:{code:'unsupported_value',param:'reasoning_effort',message:'private-error-echo'}}));return;}
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' }); res.write(frame(event({ content: 'live' }))); await gate; res.end(frame('[DONE]'));
  });
  try { server.listen(11434, '127.0.0.1'); await once(server, 'listening'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') { t.skip('local Ollama port is already in use'); return; } throw error; }
  try {
    let dispatched = false; const chunks: Buffer[] = [];
    const pending = safePost('http://127.0.0.1:11434/api', 'ollama', '/chat', {}, { stream: true }, undefined, { beforeDispatch: () => dispatched = true, onStreamChunk: chunk => { chunks.push(chunk); received(); } });
    await ready; assert.equal(dispatched, true); assert.ok(Buffer.concat(chunks).toString().includes('live'));
    release(); await pending; assert.ok(Buffer.concat(chunks).toString().includes('[DONE]'));
    await assert.rejects(safePost('http://127.0.0.1:11434/api','ollama','/diagnostic',{},{}),(error:any)=>{
      assert.equal(error.message,'PROVIDER_HTTP_400');assert.deepEqual(error.issue,{parameter:'reasoning_effort',category:'unsupported_value',requestId:'req_1234567890abcdef'});
      return !JSON.stringify(error).includes('private-error-echo');
    });
  } finally { release(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
