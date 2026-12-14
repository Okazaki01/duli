import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChatRequest, normalizeChatGeneration, validateChatInput } from '../server/modules/model-gateway/chat-wire';
import { translateModelRequest, toMessagesResponse, runtimeTools } from '../server/modules/harness/protocol';
import { rawModel, modelResponse } from './p42-fixture';

test('P4.2 Messages/Chat preserve pure tool calls, result IDs, ordering and real reported usage', () => {
  const input = translateModelRequest(rawModel(), runtimeTools(false), 128);
  const req = buildChatRequest({ type: 'openai-chat', model: 'requested-model', thinking: 'disabled' }, input, 128, 'synthetic-key');
  assert.equal(req.body.model, 'requested-model'); assert.equal(req.body.stream, false);
  const normalized = normalizeChatGeneration(modelResponse(true), input); assert.equal(normalized.text, ''); assert.equal(normalized.usage!.totalTokens, 40);
  const messages = toMessagesResponse(normalized.chatResponse); assert.equal(messages.stop_reason, 'tool_use'); assert.equal((messages.content[0] as any).id, 'call_info');
  const next = translateModelRequest(rawModel([{ role: 'assistant', content: messages.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_info', content: [{ type: 'text', text: 'original session data' }] }] }]), runtimeTools(false), 128);
  assert.equal(next.messages.at(-1)!.role, 'tool'); assert.equal((next.messages.at(-1) as any).tool_call_id, 'call_info');
});

test('P4.2 unknown fields, thinking, files, extra tools, altered schemas, dangling or duplicate tool IDs are rejected', () => {
  const original = rawModel();
  for (const value of [{ ...original, dsh_session_log: {} }, { ...original, thinking: { type: 'enabled' } }, { ...original, max_tokens: 1200 }, { ...original, messages: [{ role: 'user', content: [{ type: 'image', source: {} }] }] }]) assert.throws(() => translateModelRequest(value, runtimeTools(false), 128));
  assert.throws(() => translateModelRequest({ ...original, tools: [...original.tools, { name: 'bash', input_schema: { type: 'object' } }] }, runtimeTools(false), 128), /TOOLSET_MISMATCH/);
  const altered = structuredClone(original); altered.tools[0].input_schema.additionalProperties = true; assert.throws(() => translateModelRequest(altered, runtimeTools(false), 128), /TOOLSET_MISMATCH/);
  const valid = translateModelRequest(original, runtimeTools(false), 128);
  assert.throws(() => validateChatInput({ ...valid, messages: [...valid.messages, { role: 'tool', tool_call_id: 'invented', content: 'forged' }] }), /TOOL_PROTOCOL/);
  const unsupported = modelResponse(true); unsupported.choices[0].message.tool_calls![0].function.name = 'bash'; assert.throws(() => normalizeChatGeneration(unsupported, valid), /TOOL_PROTOCOL/);
  const noUsage = normalizeChatGeneration(modelResponse(false, false), valid); assert.equal(noUsage.usage, undefined); assert.throws(() => toMessagesResponse(noUsage.chatResponse), /PROVIDER_RESULT_UNKNOWN/);
  const truncated = modelResponse(false); truncated.choices[0].finish_reason = 'length'; assert.throws(() => toMessagesResponse(normalizeChatGeneration(truncated, valid).chatResponse), /OUTPUT_TRUNCATED/);
});
