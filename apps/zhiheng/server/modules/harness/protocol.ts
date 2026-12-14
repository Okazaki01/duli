import {maxHarnessTools} from '../../../shared/harness-tools';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { validateChatInput, type ChatModelInput, type CanonicalChatResponse } from '../model-gateway/chat-wire';
import type { ReadScope } from '../../../shared/local-tools';
import { duliNativeTools, registeredToolName } from '../../../shared/harness-tools';
import {harnessTransportBytes} from '../../../shared/harness-transport';

export type RuntimeTool = { name: string; description: string; inputSchema: Record<string, unknown> };
export const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, value]) => JSON.stringify(k) + ':' + canonical(value)).join(',') + '}';
  return JSON.stringify(v);
};
export const fingerprint = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
const prefix = 'mcp__duli__';
export function runtimeTools(privateTools: boolean, candidateExtension = false, nativeTools = false): RuntimeTool[] {
  const info: RuntimeTool = { name: 'session_info', description: '读取当前独砺受控会话的模式、工具权限与运行版本；不读取文件或个人资料。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } };
  if (!privateTools) {
    const tools: RuntimeTool[] = [info];
    if (candidateExtension) tools.push({ name: 'draft_create', description: '创建一份本机会话候选Markdown文稿。仅新增候选，不覆盖文件、不写正式笔记/课程、不上传或发布。返回候选ID，供用户阅读或下载。', inputSchema: { type: 'object', properties: { title: {type:'string',minLength:1,maxLength:100}, content: {type:'string',minLength:1,maxLength:12000} }, required:['title','content'], additionalProperties:false } });
    if (nativeTools) tools.push(...duliNativeTools.map(({name, description, inputSchema}) => ({name, description, inputSchema})));
    return tools;
  }
  return [info,
    { name: 'knowledge_search', description: '只在用户本次授权的教材物理页范围内查找原文。返回OCR片段与来源，不能扩展授权。', inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 2, maxLength: 200 }, year: { type: 'integer', enum: [2026] }, bookIds: { type: 'array', items: { type: 'string', enum: ['accounting', 'audit', 'finance', 'strategy', 'law', 'tax'] }, minItems: 1, maxItems: 6 }, limit: { type: 'integer', minimum: 1, maximum: 6 }, strategy: { type: 'string', enum: ['lexical', 'hybrid', 'vector'] } }, required: ['query', 'year'], additionalProperties: false } },
    { name: 'knowledge_read', description: '读取本次授权中的指定书籍物理页OCR片段；没有任意路径或整本文件访问权限。', inputSchema: { type: 'object', properties: { bookId: { type: 'string', enum: ['accounting', 'audit', 'finance', 'strategy', 'law', 'tax'] }, year: { type: 'integer', enum: [2026] }, page: { type: 'integer', minimum: 1, maximum: 10000 }, offset: { type: 'integer', minimum: 0, maximum: 200000 }, length: { type: 'integer', minimum: 1, maximum: 6000 } }, required: ['bookId', 'year', 'page'], additionalProperties: false } },
  ];
}
const cache = z.strictObject({ type: z.literal('ephemeral'), ttl: z.enum(['5m', '1h']).optional() });
const text = z.strictObject({ type: z.literal('text'), text: z.string(), cache_control: cache.optional() });
const toolUse = z.strictObject({ type: z.literal('tool_use'), id: z.string().min(1).max(128), name: z.string().max(64), input: z.record(z.string(), z.unknown()), cache_control: cache.optional() });
const toolResult = z.strictObject({ type: z.literal('tool_result'), tool_use_id: z.string().min(1).max(128), content: z.union([z.string(), z.array(text).max(8)]), is_error: z.boolean().optional(), cache_control: cache.optional() });
const incoming = z.strictObject({
  model: z.string().max(120), max_tokens: z.number().int().positive().max(1000000).nullable(), stream: z.literal(true),
  system: z.union([z.string(), z.array(text).max(16)]).optional(),
  messages: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), content: z.union([z.string(), z.array(z.union([text, toolUse, toolResult])).max(32)]) })).min(1),
  tools: z.array(z.strictObject({ name: z.string().max(64), description: z.string().max(3000).optional(), input_schema: z.record(z.string(), z.unknown()), cache_control: cache.optional() })).max(maxHarnessTools),
  thinking: z.strictObject({ type: z.literal('disabled') }).optional(),
});

export function translateModelRequest(raw: unknown, expected: RuntimeTool[], maxTokens: number|null): ChatModelInput {
  let body: z.infer<typeof incoming>;
  try { body = incoming.parse(raw); } catch { throw Error('HARNESS_MODEL_PROTOCOL_UNSUPPORTED'); }
  if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > harnessTransportBytes) throw Error('HARNESS_CONTEXT_TOO_LARGE');
  if (body.max_tokens !== maxTokens) throw Error('HARNESS_MODEL_PROTOCOL_UNSUPPORTED');
  const expectedNames = expected.map(t => registeredToolName(t.name)).sort(), actualNames = body.tools.map(t => t.name).sort();
  if (canonical(expectedNames) !== canonical(actualNames)) throw Error('HARNESS_TOOLSET_MISMATCH');
  for (const t of body.tools) {
    const spec = expected.find(e => registeredToolName(e.name) === t.name)!;
    if (canonical(t.input_schema) !== canonical(spec.inputSchema) || t.description !== spec.description) throw Error('HARNESS_TOOLSET_MISMATCH');
  }
  const messages: ChatModelInput['messages'] = [];
  const system = typeof body.system === 'string' ? body.system : body.system?.map(t => t.text).join('\n');
  if (system) messages.push({ role: 'system', content: system });
  for (const m of body.messages) {
    if (typeof m.content === 'string') { messages.push({ role: m.role, content: m.content }); continue; }
    if (m.role === 'assistant') {
      if (m.content.some(c => c.type === 'tool_result')) throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
      const uses = m.content.filter(c => c.type === 'tool_use');
      const content = m.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
      messages.push({ role: 'assistant', content: content || null, ...(uses.length ? { tool_calls: uses.map(c => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: canonical(c.input) } })) } : {}) });
    } else {
      let normal = '';
      for (const c of m.content) {
        if (c.type === 'tool_use') throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
        if (c.type === 'text') normal += (normal ? '\n' : '') + c.text;
        else {
          if (normal) { messages.push({ role: 'user', content: normal }); normal = ''; }
          const value = typeof c.content === 'string' ? c.content : c.content.map(v => v.text).join('\n');
          messages.push({ role: 'tool', tool_call_id: c.tool_use_id, content: c.is_error ? JSON.stringify({ error: true, content: value }) : value });
        }
      }
      if (normal) messages.push({ role: 'user', content: normal });
    }
  }
  // Cache-control is an explicit transport-only hint; text and tool semantics are retained.
  return validateChatInput({ messages, tools: expected.map(t => ({ type: 'function', function: { name: registeredToolName(t.name), description: t.description, parameters: t.inputSchema } })) });
}

export function toMessagesResponse(response: CanonicalChatResponse) {
  if (!response.usage) throw Error('PROVIDER_RESULT_UNKNOWN');
  const choice = response.choices[0], content: unknown[] = [];
  if (choice.finish_reason === 'length') throw Error('HARNESS_MODEL_OUTPUT_TRUNCATED');
  if (choice.message.content) content.push({ type: 'text', text: choice.message.content });
  for (const c of choice.message.tool_calls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.function.name, input: JSON.parse(c.function.arguments) });
  return { id: response.id, type: 'message', role: 'assistant', model: response.model, content, stop_reason: choice.message.tool_calls?.length ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: response.usage.prompt_tokens, output_tokens: response.usage.completion_tokens } };
}

export function rehearsalResponse(step: number, scopes: ReadScope[], query: string, page?: { bookId: string; pdfPage: number }): CanonicalChatResponse {
  const id = `local_rehearsal_${step}`;
  const call = step === 1 ? { name: prefix + 'knowledge_search', arguments: canonical({ query, year: 2026, bookIds: [...new Set(scopes.map(s => s.bookId))], limit: 2, strategy: 'lexical' }) }
    : step === 2 ? { name: prefix + 'knowledge_read', arguments: canonical({ bookId: page?.bookId ?? scopes[0].bookId, year: 2026, page: page?.pdfPage ?? scopes[0].fromPage, offset: 0, length: 600 }) } : null;
  return { id, model: 'LOCAL_SYNTHETIC_RESPONSE', choices: [{ index: 0, message: { role: 'assistant', content: call ? null : '本机资料链路演练完成：真实 DSH 已通过受控工具进行检索和页文字读取。这里使用固定模拟响应，没有调用外部模型，也没有生成经过专业审定的教学答案。', ...(call ? { tool_calls: [{ id: `rehearsal_tool_${step}`, type: 'function', function: call }] } : {}) }, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
}
