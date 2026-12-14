import {maxHarnessTools} from '../../../shared/harness-tools';
import { z } from 'zod';
import type { ProviderInput } from '../../../shared/contracts';
import {reasoningFields,chatOutputLimit,validateReasoningTools} from '../../../shared/reasoning';
import type { AiUsage } from '../../../shared/ai-contracts';
import {harnessTransportBytes} from '../../../shared/harness-transport';

export const maxChatToolCalls = 20;
const functionCallSchema = z.strictObject({ id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/), type: z.literal('function'), function: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), arguments: z.string() }) });
const messageSchema = z.discriminatedUnion('role', [
  z.strictObject({ role: z.literal('system'), content: z.string() }),
  z.strictObject({ role: z.literal('user'), content: z.string() }),
  z.strictObject({ role: z.literal('assistant'), content: z.string().nullable(), reasoning_content: z.string().optional(), tool_calls: z.array(functionCallSchema).max(maxChatToolCalls).optional() }),
  z.strictObject({ role: z.literal('tool'), tool_call_id: z.string().min(1).max(128), content: z.string() }),
]);
const toolSchema = z.strictObject({ type: z.literal('function'), function: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), description: z.string().max(3000), parameters: z.record(z.string(), z.unknown()) }) });
export const chatModelInputSchema = z.strictObject({ messages: z.array(messageSchema).min(1), tools: z.array(toolSchema).max(maxHarnessTools) });
export type ChatModelInput = z.infer<typeof chatModelInputSchema>;
export type ChatToolCall = z.infer<typeof functionCallSchema>;
export type CanonicalChatResponse = {
  /** Provider continuation, held by the supervised host and never returned to the container. */
  responsesOutput?: unknown[];
  id: string; model: string; choices: [{ index: 0; message: { role: 'assistant'; content: string | null; reasoning_content?: string; tool_calls?: ChatToolCall[] }; finish_reason: string }];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

export function validateChatInput(raw: unknown): ChatModelInput {
  const input = chatModelInputSchema.parse(raw);
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > harnessTransportBytes) throw Error('HARNESS_CONTEXT_TOO_LARGE');
  const names = new Set(input.tools.map(t => t.function.name));
  if (names.size !== input.tools.length) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
  const used = new Set<string>(), pending = new Set<string>();
  for (const m of input.messages) {
    if (m.role === 'tool') {
      if (!pending.delete(m.tool_call_id)) throw Error('HARNESS_TOOL_PROTOCOL_INVALID_PAIR');
      continue;
    }
    if (pending.size) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
    for (const call of m.role==='assistant' ? m.tool_calls??[] : []) {
      if (used.has(call.id) || !names.has(call.function.name)) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
      let args: unknown; try { args = JSON.parse(call.function.arguments); } catch { throw Error('HARNESS_TOOL_PROTOCOL_INVALID'); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
      used.add(call.id); pending.add(call.id);
    }
  }
  if (pending.size) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
  return input;
}

export function buildChatRequest(provider: Pick<ProviderInput, 'type' | 'model' | 'thinking'> & Partial<Pick<ProviderInput,'baseUrl'|'reasoning'|'reasoningEffort'>>, input: unknown, maxTokens: number|null, key?: string, stream = false, reasoningEffort?:string) {
  if (provider.type !== 'openai-chat') throw Error('HARNESS_PROVIDER_UNSUPPORTED');
  const value = validateChatInput(input);
  if(value.tools.length)validateReasoningTools(provider,reasoningEffort);
  const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
  return { path: '/chat/completions', headers,
    body: { model: provider.model, messages: value.messages, ...(value.tools.length ? { tools: value.tools, tool_choice: 'auto' } : {}), ...chatOutputLimit(provider,maxTokens),...reasoningFields(provider,reasoningEffort), stream, ...(stream ? { stream_options: { include_usage: true } } : {}) } };
}

export function normalizeChatGeneration(body: any, request: ChatModelInput) {
  if (!Array.isArray(body?.choices) || body.choices.length !== 1) throw Error('HARNESS_MODEL_RESPONSE_INVALID');
  const choice = body.choices[0], raw = choice?.message;
  if (!raw || raw.role !== 'assistant' || (raw.content != null && typeof raw.content !== 'string')) throw Error('HARNESS_MODEL_RESPONSE_INVALID');
  if (raw.refusal || raw.audio || (raw.reasoning_content != null && typeof raw.reasoning_content !== 'string')) throw Error('HARNESS_MODEL_RESPONSE_UNSUPPORTED');
  // A provider may exhaust its output budget while still thinking or emitting
  // partial tool JSON. Keep its usage receipt; incomplete calls cannot run.
  const truncated=choice.finish_reason==='length';
  const decoded=z.array(functionCallSchema).max(maxChatToolCalls).safeParse(truncated?[]:raw.tool_calls??[]);
  if(!decoded.success){
    const path=decoded.error.issues[0]?.path??[];
    const field=path.at(-1);
    throw Error(field==='id'?'HARNESS_TOOL_PROTOCOL_INVALID_ID':field==='arguments'?'HARNESS_TOOL_PROTOCOL_INVALID_ARGUMENTS':'HARNESS_TOOL_PROTOCOL_INVALID');
  }
  const toolCalls=decoded.data.length?decoded.data:undefined;
  const seen=new Set(request.messages.flatMap(m=>m.role==='assistant'?m.tool_calls?.map(c=>c.id)??[]:[]));
  for (const call of toolCalls??[]) {
    if(seen.has(call.id))throw Error('HARNESS_TOOL_PROTOCOL_INVALID_ID');
    if(!request.tools.some(t=>t.function.name===call.function.name))throw Error('HARNESS_TOOL_PROTOCOL_INVALID_NAME');
    seen.add(call.id);
    let args: unknown; try { args = JSON.parse(call.function.arguments); } catch { throw Error('HARNESS_TOOL_PROTOCOL_INVALID'); }
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
  }
  const text = raw.content ?? '';
  if (!truncated&&!text.trim() && !toolCalls) throw Error('PROVIDER_EMPTY_RESPONSE');
  if (!['stop', 'tool_calls', 'length'].includes(choice.finish_reason)) throw Error('HARNESS_MODEL_RESPONSE_UNSUPPORTED');
  if ((toolCalls && choice.finish_reason !== 'tool_calls') || (!toolCalls && choice.finish_reason === 'tool_calls')) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
  const valid = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
  const u = body.usage;
  const usage: AiUsage | undefined = valid(u?.prompt_tokens) && valid(u?.completion_tokens) && (!valid(u?.total_tokens) || u.total_tokens === u.prompt_tokens + u.completion_tokens)
    ? { inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens, totalTokens: u.prompt_tokens + u.completion_tokens, source: 'provider' } : undefined;
  const chatResponse: CanonicalChatResponse = { id: typeof body.id === 'string' ? body.id.slice(0, 160) : 'provider-response', model: typeof body.model === 'string' ? body.model.slice(0, 120) : 'unreported',
    choices: [{ index: 0, message: { role: 'assistant', content: raw.content ?? null, ...(typeof raw.reasoning_content === 'string' ? { reasoning_content: raw.reasoning_content } : {}), ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: choice.finish_reason }],
    ...(usage ? { usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, total_tokens: usage.totalTokens } } : {}) };
  return { text, usage, finishReason: choice.finish_reason as string, providerRequestId: chatResponse.id, chatResponse };
}
