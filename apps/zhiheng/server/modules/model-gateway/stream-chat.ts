import { TextDecoder } from 'node:util';
import { maxChatToolCalls } from './chat-wire';
import {harnessTransportBytes} from '../../../shared/harness-transport';

export type ChatStreamEvent =
  | { type: 'text' | 'reasoning'; delta: string }
  | { type: 'tool-call'; index: number; phase: 'started' | 'arguments' | 'complete'; delta?: string; id?: string; name?: string };

// Hold only a possible credential prefix; an sk- token already recognized as
// sensitive is suppressed until its end, without buffering an unbounded token.
class StreamingRedactor {
  private pending = '';
  private suppressToken = false;
  constructor(private readonly secret?: string) {}
  push(value: string, final = false) {
    this.pending += value;
    let out = '';
    while (this.pending) {
      if (this.suppressToken) {
        const match = /^[A-Za-z0-9-]+/.exec(this.pending);
        if (match) this.pending = this.pending.slice(match[0].length);
        if (!this.pending && !final) break;
        this.suppressToken = false;
        continue;
      }
      if (this.secret) {
        if (this.pending.startsWith(this.secret)) { out += '[REDACTED]'; this.pending = this.pending.slice(this.secret.length); continue; }
        if (!final && this.secret.startsWith(this.pending)) break;
      }
      if (!final && 'sk-'.startsWith(this.pending)) break;
      if (this.pending.startsWith('sk-')) {
        const match = /^sk-([A-Za-z0-9-]*)/.exec(this.pending)!;
        const atEnd = match[0].length === this.pending.length;
        if (match[1].length >= 12) {
          out += '[REDACTED]'; this.pending = this.pending.slice(match[0].length);
          this.suppressToken = atEnd && !final;
          continue;
        }
        if (atEnd && !final) break;
      }
      // Keep a high surrogate with its low surrogate if a provider splits it.
      if (!final && this.pending.length === 1 && /[\uD800-\uDBFF]/.test(this.pending)) break;
      out += this.pending[0]; this.pending = this.pending.slice(1);
    }
    return out;
  }
}

export class ChatStreamCollector {
  private decoder = new TextDecoder('utf-8', { fatal: true });
  private buffer = '';
  private data: string[] = [];
  private frameSize = 0;
  private totalBytes = 0;
  private frames = 0;
  private done = false;
  private finished = false;
  private finishReason?: string;
  private id?: string;
  private model?: string;
  private usage: unknown;
  private text = '';
  private textBytes = 0;
  private reasoning = '';
  private reasoningBytes = 0;
  private argumentBytes = 0;
  private hasReasoning = false;
  private tools = new Map<number,{ id?: string; type?: string; name: string; arguments: string }>();
  private redactors: Record<'text' | 'reasoning' | 'arguments', StreamingRedactor>;
  constructor(private readonly signal?: AbortSignal, private readonly callback?: (event: ChatStreamEvent) => void, secret?: string) {
    this.redactors = { text: new StreamingRedactor(secret), reasoning: new StreamingRedactor(secret), arguments: new StreamingRedactor(secret) };
  }
  get hasChunks() { return this.totalBytes > 0; }
  private emit(event: ChatStreamEvent) {
    if (this.signal?.aborted) throw Error('REQUEST_CANCELLED');
    try { this.callback?.(event); } catch { throw Error(this.signal?.aborted ? 'REQUEST_CANCELLED' : 'PROVIDER_STREAM_CALLBACK_FAILED'); }
    if (this.signal?.aborted) throw Error('REQUEST_CANCELLED');
  }
  private delta(kind: 'text' | 'reasoning' | 'arguments', value: string, final = false) {
    const delta = this.redactors[kind].push(value, final);
    if (!delta) return;
    if (kind === 'arguments') this.emit({ type: 'tool-call', index: 0, phase: 'arguments', delta });
    else this.emit({ type: kind, delta });
  }
  push(chunk: Buffer) {
    if (this.finished) throw Error('PROVIDER_STREAM_INVALID');
    if (this.signal?.aborted) throw Error('REQUEST_CANCELLED');
    this.totalBytes += chunk.length;
    try { this.buffer += this.decoder.decode(chunk, { stream: true }); } catch { throw Error('PROVIDER_STREAM_INVALID'); }
    this.lines(false);
  }
  private lines(final: boolean) {
    for (;;) {
      const m = /[\r\n]/.exec(this.buffer);
      if (!m) break;
      const at = m.index;
      if (!final && this.buffer[at] === '\r' && at === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, at), n = this.buffer[at] === '\r' && this.buffer[at + 1] === '\n' ? 2 : 1;
      this.buffer = this.buffer.slice(at + n);
      this.frameSize += Buffer.byteLength(line, 'utf8') + n;
      if (this.frameSize > harnessTransportBytes) throw Error('PROVIDER_STREAM_FRAME_TOO_LARGE');
      if (!line) {
        this.frames++;
        if (this.data.length) this.frame(this.data.join('\n'));
        this.data = []; this.frameSize = 0;
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':'), field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'data') this.data.push(value);
      }
    }
    if (Buffer.byteLength(this.buffer, 'utf8') + this.frameSize > harnessTransportBytes) throw Error('PROVIDER_STREAM_FRAME_TOO_LARGE');
  }
  private frame(data: string) {
    if (this.done) throw Error('PROVIDER_STREAM_INVALID');
    if (data === '[DONE]') { this.done = true; return; }
    let body: any;
    try { body = JSON.parse(data); } catch { throw Error('PROVIDER_STREAM_INVALID'); }
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.error) throw Error('PROVIDER_STREAM_INVALID');
    for (const field of ['id', 'model'] as const) {
      const value = body[field];
      if (value != null) {
        if (typeof value !== 'string' || value.length > (field === 'id' ? 160 : 120) || (this[field] !== undefined && this[field] !== value)) throw Error('PROVIDER_STREAM_INVALID');
        this[field] = value;
      }
    }
    if (body.usage != null) {
      if (this.usage !== undefined) throw Error('PROVIDER_STREAM_INVALID');
      this.usage = body.usage;
    }
    if (!Array.isArray(body.choices) || body.choices.length > 1) throw Error('PROVIDER_STREAM_INVALID');
    if (!body.choices.length) return;
    const choice = body.choices[0], delta = choice?.delta;
    if (choice?.index !== 0 || !delta || typeof delta !== 'object' || Array.isArray(delta) || this.finishReason !== undefined) throw Error('PROVIDER_STREAM_INVALID');
    if (delta.role != null && delta.role !== 'assistant') throw Error('PROVIDER_STREAM_INVALID');
    if (delta.refusal || delta.audio || delta.function_call) throw Error('HARNESS_MODEL_RESPONSE_UNSUPPORTED');
    for (const [field, kind] of [['content', 'text'], ['reasoning_content', 'reasoning']] as const) {
      const value = delta[field];
      if (value == null) continue;
      if (typeof value !== 'string') throw Error('PROVIDER_STREAM_INVALID');
      if (kind === 'text') {
        this.text += value; this.textBytes += Buffer.byteLength(value, 'utf8');
        if (this.textBytes > harnessTransportBytes) throw Error('PROVIDER_STREAM_TEXT_TOO_LARGE');
      } else {
        this.hasReasoning = true; this.reasoning += value; this.reasoningBytes += Buffer.byteLength(value, 'utf8');
        if (this.reasoningBytes > harnessTransportBytes) throw Error('PROVIDER_STREAM_REASONING_TOO_LARGE');
      }
      this.delta(kind, value);
    }
    if (delta.tool_calls != null && (!Array.isArray(delta.tool_calls) || delta.tool_calls.length>maxChatToolCalls)) throw Error('HARNESS_TOOL_PROTOCOL_INVALID_INDEX');
    for (const call of delta.tool_calls??[]) {
      if (!call || !Number.isInteger(call.index) || call.index<0 || call.index>=maxChatToolCalls) throw Error('HARNESS_TOOL_PROTOCOL_INVALID_INDEX');
      let tool=this.tools.get(call.index);
      if(!tool){
        tool={name:'',arguments:''};this.tools.set(call.index,tool);
        this.emit({type:'tool-call',index:call.index,phase:'started'});
      }
      if (call.id != null) {
        if (typeof call.id !== 'string' || call.id.length > 128 || (tool.id !== undefined && tool.id !== call.id)) throw Error('HARNESS_TOOL_PROTOCOL_INVALID_ID');
        tool.id = call.id;
      }
      if (call.type != null) {
        if (call.type !== 'function') throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
        tool.type = call.type;
      }
      if (call.function != null) {
        if (typeof call.function !== 'object' || Array.isArray(call.function)) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
        if (call.function.name != null) {
          if (typeof call.function.name !== 'string') throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
          tool.name += call.function.name;
          if (tool.name.length > 64) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
        }
        if (call.function.arguments != null) {
          if (typeof call.function.arguments !== 'string') throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
          tool.arguments += call.function.arguments; this.argumentBytes += Buffer.byteLength(call.function.arguments, 'utf8');
          if (this.argumentBytes > harnessTransportBytes) throw Error('HARNESS_TOOL_PROTOCOL_INVALID_ARGUMENTS');
          // JSON escapes can conceal a credential until the full argument object is
          // decoded. Show only the receiving state until semantic validation passes.
        }
      }
    }
    if (choice.finish_reason != null) {
      if (typeof choice.finish_reason !== 'string') throw Error('PROVIDER_STREAM_INVALID');
      this.finishReason = choice.finish_reason;
    }
  }
  finish() {
    if (this.signal?.aborted) throw Error('REQUEST_CANCELLED');
    if (this.finished) throw Error('PROVIDER_STREAM_INVALID');
    this.finished = true;
    try { this.buffer += this.decoder.decode(); } catch { throw Error('PROVIDER_STREAM_INVALID'); }
    this.lines(true);
    if (this.buffer || this.data.length || !this.done || this.finishReason === undefined) throw Error('PROVIDER_STREAM_INCOMPLETE');
    this.delta('text', '', true); this.delta('reasoning', '', true);
    const calls=Array.from({length:this.finishReason==='length'?0:this.tools.size},(_,i)=>{
      const tool=this.tools.get(i);
      if(!tool)throw Error('HARNESS_TOOL_PROTOCOL_INVALID_INDEX');
      return {id:tool.id,type:tool.type,function:{name:tool.name,arguments:tool.arguments}};
    });
    return { id: this.id, model: this.model, choices: [{ index: 0, message: { role: 'assistant', content: this.text || null,
      ...(this.hasReasoning ? { reasoning_content: this.reasoning } : {}),
      ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: this.finishReason }], usage: this.usage };
  }
  toolComplete(id: string, name: string, argumentsJson: string) {
    const index=[...this.tools].find(([,tool])=>tool.id===id)?.[0]??0;
    this.emit({ type: 'tool-call', index, phase: 'complete', id, name, delta: argumentsJson });
  }
}
