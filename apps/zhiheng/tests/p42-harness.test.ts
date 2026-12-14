import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { harnessFixture, rawModel, modelResponse, until } from './p42-fixture';
import { ProviderTransportError } from '../server/modules/model-gateway/security';
import { runtimeTools } from '../server/modules/harness/protocol';

async function pending(f: ReturnType<typeof harnessFixture>, s: Awaited<ReturnType<typeof f.start>>, body = rawModel(), id = 'model-one') {
  f.emit({ v: 1, type: 'request', kind: 'model', requestId: id, payload: body });
  await until(() => f.service.session(s.session.id, s.pageToken).status === 'awaiting-confirmation');
  return f.service.session(s.session.id, s.pageToken).steps.at(-1)!;
}
const confirm = (step: { id: string; requestHash: string }, operationId = randomUUID()) => ({ stepId: step.id, requestHash: step.requestHash, operationId, acknowledgeOutbound: true });

test('P4.2 no outbound request before page-bound exact confirmation; retries share gateway receipt and hide credentials', async () => {
  const f = harnessFixture(); try {
    const s = await f.start(), step = await pending(f, s); assert.equal(f.transmitted.length, 0);
    assert.ok(!JSON.stringify(f.launches).includes('SYNTHETIC_PRIVATE_CREDENTIAL')); assert.ok(!JSON.stringify(await f.service.state()).includes(s.pageToken));
    assert.equal((await f.service.state()).sessions[0].steps[0].bodyJson, undefined);
    await assert.rejects(() => f.service.confirm(s.session.id, 'duli-page.' + 'x'.repeat(43), confirm(step)), /PAGE_REQUIRED/);
    await assert.rejects(() => f.service.confirm(s.session.id, s.pageToken, { ...confirm(step), requestHash: 'f'.repeat(64) }), /STEP_CHANGED/);
    const request = confirm(step); await f.service.confirm(s.session.id, s.pageToken, request); await f.service.confirm(s.session.id, s.pageToken, request);
    assert.equal(f.transmitted.length, 1); assert.equal(JSON.stringify(f.transmitted[0]), step.bodyJson);
    f.emit({ v: 1, type: 'request', kind: 'model', requestId: 'same-model-retry', payload: rawModel() });
    await until(() => f.responses.some(r => r.requestId === 'same-model-retry')); assert.equal(f.gateway.runs().length, 1);
    f.emit({ v: 1, type: 'request', kind: 'model', requestId: 'cache-hint-retry', payload: { ...rawModel(), system: [{ type: 'text', text: rawModel().system, cache_control: { type: 'ephemeral' } }] } });
    await until(() => f.responses.some(r => r.requestId === 'cache-hint-retry')); assert.equal(f.transmitted.length, 1);
    f.emit({ v: 1, type: 'final', text: 'P42_SYNTHETIC_OK', sessionId: s.session.id });
    await until(() => f.service.session(s.session.id, s.pageToken).status === 'succeeded');
    assert.equal(f.service.session(s.session.id, s.pageToken).stopConfirmed, true);
  } finally { await f.close(); }
});

test('P4.2 a real-shaped tool cycle preserves response and tool result linkage, with separate approval for each model step', async () => {
  let sent = 0; const f = harnessFixture({ transport: async (_a, _b, _c, _d, _body, _s, control) => { control?.beforeDispatch?.(); return modelResponse(++sent === 1); } });
  try {
    const s = await f.start(), first = await pending(f, s); await f.service.confirm(s.session.id, s.pageToken, confirm(first));
    const response = f.responses.find(r => r.requestId === 'model-one').data;
    f.emit({ v: 1, type: 'request', kind: 'tool', requestId: 'tool-one', payload: { name: 'session_info', arguments: {} } });
    await until(() => f.responses.some(r => r.requestId === 'tool-one'));
    const data = f.responses.find(r => r.requestId === 'tool-one').data; assert.match(data.content[0].text, /"textbookAccess":false/);
    const second = await pending(f, s, rawModel([{ role: 'assistant', content: response.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_info', content: data.content }] }]), 'model-two');
    assert.equal(sent, 1); await f.service.confirm(s.session.id, s.pageToken, confirm(second)); assert.equal(sent, 2);
    f.emit({ v: 1, type: 'final', text: 'P42_SYNTHETIC_OK', sessionId: s.session.id }); await until(() => f.service.session(s.session.id, s.pageToken).status === 'succeeded');
    assert.equal(f.service.session(s.session.id, s.pageToken).toolCalls, 1);
  } finally { await f.close(); }
});

test('P4.2 live mode cannot take textbook scopes or publish knowledge tools; local rehearsal cannot confirm a real provider send', async () => {
  const f = harnessFixture(); try {
    await assert.rejects(() => f.start({ scopes: [{ bookId: 'accounting', fromPage: 1, toPage: 1 }] }));
    const s = await f.start(); f.emit({ v: 1, type: 'request', kind: 'tool', requestId: 'forged', payload: { name: 'knowledge_read', arguments: { bookId: 'accounting', year: 2026, page: 1 } } });
    await until(() => f.service.session(s.session.id, s.pageToken).status === 'failed'); assert.equal(f.source.controls.readCalls, 0); assert.equal(f.transmitted.length, 0);
    const r = await f.start({ mode: 'local-rehearsal', providerId: undefined, acceptUnknownPricing: undefined, scopes: [{ bookId: 'accounting', fromPage: 1, toPage: 1 }], year: 2026, query: '资产', allowReferenceYear: true });
    await assert.rejects(() => f.service.confirm(r.session.id, r.pageToken, { stepId: randomUUID(), requestHash: 'a'.repeat(64), operationId: randomUUID(), acknowledgeOutbound: true }), /REHEARSAL_ONLY/);
  } finally { await f.close(); }
});

test('P4.2 stopping during pre-send processing prevents dispatch and releases only known-unsent reservations', async () => {
  let release!: () => void; const gate = new Promise<void>(r => release = r); let sent = 0;
  const f = harnessFixture({ transport: async (_a, _b, _c, _d, _e, _signal, control) => { await gate; control?.beforeDispatch?.(); sent++; return modelResponse(); } });
  try {
    const s = await f.start(), step = await pending(f, s), sending = f.service.confirm(s.session.id, s.pageToken, confirm(step));
    await new Promise(r => setImmediate(r)); await f.service.stop(s.session.id); release(); await sending;
    assert.equal(sent, 0); assert.equal(f.gateway.runs()[0].status, 'CANCELLED_NOT_SENT'); assert.equal(f.gateway.getBudget(f.provider.id).inputTokens, 0);
    assert.equal(f.service.session(s.session.id, s.pageToken).status, 'cancelled');
  } finally { release?.(); await f.close(); }
});

test('P4.2 sent timeout or missing usage stops the conversation, retains UNKNOWN, and never retries automatically', async () => {
  for (const missingUsage of [false, true]) {
    let sent = 0; const f = harnessFixture({ transport: async (_a, _b, _c, _d, _e, _s, control) => { control?.beforeDispatch?.(); sent++; if (missingUsage) return modelResponse(false, false); throw new ProviderTransportError('PROVIDER_TIMEOUT', true); } });
    try {
      const s = await f.start(), step = await pending(f, s); await f.service.confirm(s.session.id, s.pageToken, confirm(step));
      await until(() => f.service.session(s.session.id, s.pageToken).status === 'failed'); assert.equal(sent, 1); assert.equal(f.gateway.runs()[0].status, 'UNKNOWN');
      assert.equal(f.gateway.getBudget(f.provider.id).inputTokens,null);assert.ok(f.gateway.runs()[0].reservedInput! > 0); assert.ok(!f.responses.some(r => r.type === 'response' && r.ok));
    } finally { await f.close(); }
  }
});

test('P4.2 provider edits, stale foreground leases and supervisor stopping invalidate pending confirmations', async () => {
  for (const change of ['provider', 'lease', 'supervisor']) {
    const f = harnessFixture(); try {
      const s = await f.start(), step = await pending(f, s);
      if (change === 'provider') f.gateway.update(f.provider.id, { name: 'changed', type: 'openai-chat', baseUrl: 'https://synthetic.example/v1', model: 'other', enabled: true, dailyLimit: 30, thinking: 'disabled' });
      if (change === 'lease') f.advance(16000);
      if (change === 'supervisor') f.lifecycle('stopping');
      if (change === 'provider') await f.service.confirm(s.session.id, s.pageToken, confirm(step));
      else await assert.rejects(() => f.service.confirm(s.session.id, s.pageToken, confirm(step)), /INACTIVE|FOREGROUND/);
      assert.equal(f.transmitted.length, 0);
    } finally { await f.close(); }
  }
});

test('P4.2 unconfirmed container stop is never reported as completed and page-hidden requests stop', async () => {
  const f = harnessFixture({ stopConfirmed: false }); try {
    const s = await f.start(); f.service.heartbeat(s.session.id, s.pageToken, false);
    await until(() => f.service.session(s.session.id, s.pageToken).status === 'stop-unconfirmed');
    const result = f.service.session(s.session.id, s.pageToken); assert.equal(result.stopConfirmed, false); assert.equal(result.result, undefined);
    await assert.rejects(() => f.start(), /HARNESS_BUSY/);
  } finally { await f.close(); }
});

test('P4.2 revoked local grants block cached tool delivery and never reach the real provider', async () => {
  const f = harnessFixture(); try {
    const s = await f.start({ mode: 'local-rehearsal', providerId: undefined, acceptUnknownPricing: undefined, scopes: [{ bookId: 'accounting', fromPage: 1, toPage: 1 }], year: 2026, query: '资产', allowReferenceYear: true });
    f.emit({ v: 1, type: 'request', kind: 'model', requestId: 'rehearsal-model', payload: rawModel([], runtimeTools(true)) });
    await until(() => f.responses.some(r => r.requestId === 'rehearsal-model'));
    const tool = f.responses.find(r => r.requestId === 'rehearsal-model').data.content[0];
    const request = { v: 1, type: 'request', kind: 'tool', requestId: 'rehearsal-tool', payload: { name: 'knowledge_search', arguments: tool.input } };
    f.emit(request); await until(() => f.responses.some(r => r.requestId === 'rehearsal-tool'));
    const grant = f.readTools.snapshot().grants[0]; f.readTools.revoke(grant.id, grant.revision); f.emit(request);
    await until(() => f.service.session(s.session.id, s.pageToken).status === 'failed');
    assert.equal(f.responses.filter(r => r.requestId === 'rehearsal-tool').length, 1); assert.equal(f.transmitted.length, 0);
  } finally { await f.close(); }
});

test('P4.2 concurrent starts cannot create two active supervised sessions', async () => {
  let hold = false, release!: () => void; const gate = new Promise<void>(r => release = r);
  const f = harnessFixture({ requireInstalled: async () => { if (hold) await gate; } });
  try {
    const input = { mode: 'live', prompt: '原创并发启动验证', providerId: f.provider.id, maxOutputTokens: 128, acceptUnknownPricing: true };
    const a = await f.service.preview(input), b = await f.service.preview(input); hold = true;
    const one = f.service.start({ previewId: a.id, payloadHash: a.payloadHash, operationId: randomUUID(), acknowledge: true });
    const two = f.service.start({ previewId: b.id, payloadHash: b.payloadHash, operationId: randomUUID(), acknowledge: true });
    release(); const result = await Promise.allSettled([one, two]);
    assert.equal(result.filter(r => r.status === 'fulfilled').length, 1); assert.equal(f.launches.length, 1);
    assert.equal((await f.service.state()).sessions.filter(s => s.status === 'starting').length, 1);
  } finally { release?.(); await f.close(); }
});
