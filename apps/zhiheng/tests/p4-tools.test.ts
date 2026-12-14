import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFixture, grantInput, searchCall } from './p4-fixture';
import { localToolService } from '../server/modules/local-tools';
import { localReaderId } from '../shared/local-tools';

test('P4 preview never reads through a tool; grant binds scope, unique call identity and encrypted result', async () => {
  const f = readFixture(); try {
    const p = await f.service.preview(grantInput); assert.equal(f.source.controls.searchCalls, 0);
    const confirmation = { previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledgeLocal: true };
    const issued = await f.service.issue(confirmation), repeated = await f.service.issue(confirmation);
    assert.equal(repeated.grant.id, issued.grant.id); assert.equal(repeated.capability, issued.capability);
    assert.ok(!JSON.stringify(f.service.snapshot()).includes(issued.capability));
    const request = searchCall(issued.grant), a = await f.service.invoke(request, issued.capability), b = await f.service.invoke(request, issued.capability);
    assert.equal(a.call.status, 'succeeded'); assert.deepEqual(b.data, a.data); assert.equal(b.replayed, true); assert.equal(f.source.controls.searchCalls, 1);
    assert.deepEqual(f.source.controls.seenScopes[0], p.scopes);
    assert.equal(f.service.snapshot().grants[0].callsUsed, 1);
    assert.equal(a.call.outputChars, Array.from(JSON.stringify(a.data)).length);
    assert.ok(!JSON.stringify(f.store.scope('p4.private.calls').all()).includes('资产等于'));
    await assert.rejects(() => f.service.invoke({ ...request, arguments: { ...request.arguments, query: '不同问题' } }, issued.capability), /IDEMPOTENCY_CONFLICT/);
  } finally { await f.close(); }
});

test('P4 wrong actor, owner injection, capability, tool, year and physical page are denied before tool execution', async () => {
  const f = readFixture(); try {
    await assert.rejects(() => f.service.preview({ ...grantInput, year: 2027 }), /READ_YEAR_UNAVAILABLE/);
    await assert.rejects(() => f.service.preview({ ...grantInput, allowReferenceYear: false }), /READ_REFERENCE_YEAR_REQUIRED/);
    await assert.rejects(() => f.service.preview({ ...grantInput, ownerId: 'forged' }));
    await assert.rejects(() => f.service.preview({ ...grantInput, scopes: [{ bookId: 'accounting', fromPage: 2, toPage: 1 }] }), /READ_SCOPE_INVALID/);
    await assert.rejects(() => f.service.preview({ ...grantInput, scopes: [...grantInput.scopes, ...grantInput.scopes] }), /READ_SCOPE_INVALID/);
    const { grant, capability } = await f.issue({ tools: ['knowledge.search'] }); const base = searchCall(grant);
    await assert.rejects(() => f.service.invoke(base, 'duli-read.' + 'x'.repeat(43)), /READ_CAPABILITY_INVALID/);
    await assert.rejects(() => f.service.invoke({ ...base, agentId: 'other' }, capability));
    await assert.rejects(() => f.service.invoke({ ...base, arguments: { ...base.arguments, year: 2027 } }, capability), /READ_OUT_OF_SCOPE/);
    await assert.rejects(() => f.service.invoke({ ...base, arguments: { ...base.arguments, bookIds: ['tax'] } }, capability), /READ_OUT_OF_SCOPE/);
    await assert.rejects(() => f.service.invoke({ ...base, tool: 'shell', arguments: { command: 'anything' } }, capability));
    await assert.rejects(() => f.service.invoke({ ...base, arguments: { ...base.arguments, path: 'C:/private' } }, capability));
    await assert.rejects(() => f.service.invoke({ ...base, tool: 'knowledge.read', arguments: { bookId: 'accounting', year: 2026, page: 1 } }, capability), /READ_TOOL_NOT_ALLOWED/);
    const allowed = await f.issue();
    await assert.rejects(() => f.service.invoke({ ...searchCall(allowed.grant), tool: 'knowledge.read', arguments: { bookId: 'accounting', year: 2026, page: 2 } }, allowed.capability), /READ_OUT_OF_SCOPE/);
    assert.equal(f.source.controls.searchCalls + f.source.controls.readCalls, 0); assert.equal(f.service.snapshot().calls.length, 0);
  } finally { await f.close(); }
});

test('P4 concurrent different previews cannot mint two grants with the same confirmation operation', async () => {
  const f = readFixture(); let release!: () => void; const held = new Promise<void>(r => release = r);
  try {
    const a = await f.service.preview(grantInput), b = await f.service.preview({ ...grantInput, purpose: '另一份预览' });
    const operationId = randomUUID(), request = { previewId: a.id, payloadHash: a.payloadHash, operationId, acknowledgeLocal: true };
    f.source.controls.captureHook = () => held; const first = f.service.issue(request);
    await assert.rejects(() => f.service.issue({ previewId: b.id, payloadHash: b.payloadHash, operationId, acknowledgeLocal: true }), /IDEMPOTENCY_CONFLICT/);
    release(); const one = await first; assert.equal(f.service.snapshot().grants.length, 1);
    const replay = await f.service.issue(request); assert.equal(replay.grant.id, one.grant.id); assert.equal(replay.capability, one.capability);
  } finally { release?.(); await f.close(); }
});

test('P4 concurrent duplicate is a receipt, different requests cannot overspend one admitted call', async () => {
  const f = readFixture(); let release!: () => void; const held = new Promise<void>(r => release = r);
  f.source.controls.searchHook = () => held;
  try {
    const { grant, capability } = await f.issue({ maxCalls: 1 }), request = searchCall(grant), first = f.service.invoke(request, capability);
    const duplicate = await f.service.invoke(request, capability); assert.equal(duplicate.call.status, 'running');
    await assert.rejects(() => f.service.invoke(searchCall(grant), capability), /READ_CALL_LIMIT/);
    release(); assert.equal((await first).call.status, 'succeeded'); assert.equal(f.source.controls.searchCalls, 1);
    assert.equal(f.service.snapshot().grants[0].callsUsed, 1);
  } finally { release(); await f.close(); }
});

test('P4 concurrent output reservations and complete JSON character limits cannot exceed grant total', async () => {
  const f = readFixture(); let release!: () => void; const held = new Promise<void>(r => release = r); f.source.controls.searchHook = () => held;
  try {
    const { grant, capability } = await f.issue({ maxOutputChars: 1600, maxCharsPerCall: 1600 });
    const first = f.service.invoke(searchCall(grant), capability);
    await assert.rejects(() => f.service.invoke(searchCall(grant), capability), /READ_OUTPUT_LIMIT/);
    release(); const r = await first; assert.equal(r.call.status, 'succeeded'); assert.ok(r.call.outputChars <= 1600);
    assert.ok(!/[\uD800-\uDBFF]$/.test(r.data!.items[0].text));
    assert.equal(f.service.snapshot().grants[0].outputCharsReserved, 0); assert.equal(f.service.snapshot().grants[0].outputCharsUsed, r.call.outputChars);
  } finally { release(); await f.close(); }
});

test('P4 revoke blocks delayed delivery and cached result replay without returning content', async () => {
  const f = readFixture(); let release!: () => void; const held = new Promise<void>(r => release = r);
  try {
    const one = await f.issue(), oldRequest = searchCall(one.grant); assert.equal((await f.service.invoke(oldRequest, one.capability)).call.status, 'succeeded');
    f.service.revoke(one.grant.id, one.grant.revision); await assert.rejects(() => f.service.invoke(oldRequest, one.capability), /READ_GRANT_INACTIVE/);
    const two = await f.issue(); f.source.controls.searchHook = () => held;
    const running = f.service.invoke(searchCall(two.grant), two.capability); await new Promise(r => setImmediate(r));
    f.service.revoke(two.grant.id, two.grant.revision); release(); const stopped = await running;
    assert.equal(stopped.call.status, 'cancelled'); assert.equal(stopped.data, undefined);
    assert.equal(f.service.snapshot().grants.find(g => g.id === two.grant.id)!.outputCharsUsed, 0);
  } finally { release?.(); await f.close(); }
});

test('P4 a cancellation arriving before admission prevents the delayed request and a later explicit operation remains possible', async () => {
  const f = readFixture(); try {
    const { grant, capability } = await f.issue(), request = searchCall(grant);
    f.service.cancel(grant.id, request.operationId); await assert.rejects(() => f.service.invoke(request, capability), /READ_CALL_CANCELLED/);
    assert.equal(f.service.snapshot().grants[0].callsUsed, 0);
    assert.equal((await f.service.invoke(searchCall(grant), capability)).call.status, 'succeeded');
  } finally { await f.close(); }
});

test('P4 source drift invalidates new calls, old cached results and pending previews', async () => {
  const f = readFixture(); try {
    const { grant, capability } = await f.issue(), request = searchCall(grant); await f.service.invoke(request, capability);
    const preview = await f.service.preview(grantInput); f.source.controls.mutate();
    await assert.rejects(() => f.service.issue({ previewId: preview.id, payloadHash: preview.payloadHash, operationId: randomUUID(), acknowledgeLocal: true }), /READ_SOURCE_CHANGED/);
    await assert.rejects(() => f.service.invoke(request, capability), /READ_SOURCE_CHANGED/);
    const failed = await f.service.invoke(searchCall(grant), capability); assert.equal(failed.call.error, 'READ_SOURCE_CHANGED'); assert.equal(failed.data, undefined);
  } finally { await f.close(); }
});

test('P4 source drift during a read and a corrupted source adapter result are rejected before release', async () => {
  const f = readFixture(); try {
    const one = await f.issue(); f.source.controls.searchHook = async () => { f.source.controls.mutate(); };
    const result = await f.service.invoke(searchCall(one.grant), one.capability); assert.equal(result.call.error, 'READ_SOURCE_CHANGED'); assert.equal(result.data, undefined);
    f.source.controls.searchHook = undefined; const two = await f.issue(); f.source.controls.outOfScope = true;
    const invalid = await f.service.invoke(searchCall(two.grant), two.capability); assert.equal(invalid.call.error, 'READ_INVALID_RESULT'); assert.equal(invalid.data, undefined);
  } finally { await f.close(); }
});

test('P4 expired grants cannot replay; elapsed calls discard late output and still consume admitted count', async () => {
  const f = readFixture({ timeoutMs: 15 }); try {
    const { grant, capability } = await f.issue({ ttlMinutes: 1 });
    f.source.controls.searchHook = () => new Promise(r => setTimeout(r, 35));
    const timed = await f.service.invoke(searchCall(grant), capability); assert.equal(timed.call.error, 'READ_TIMEOUT'); assert.equal(timed.data, undefined);
    assert.equal(f.service.snapshot().grants[0].callsUsed, 1); assert.equal(f.service.snapshot().grants[0].outputCharsReserved, 0);
    f.advance(61000); await assert.rejects(() => f.service.invoke(searchCall(grant), capability), /READ_GRANT_EXPIRED/);
  } finally { await f.close(); }
});

test('P4 revoke-all while confirmation is pending cannot issue a grant after the barrier', async () => {
  const f = readFixture(); let release!: () => void; const held = new Promise<void>(r => release = r);
  try {
    const p = await f.service.preview(grantInput); f.source.controls.captureHook = () => held;
    const confirming = f.service.issue({ previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledgeLocal: true });
    f.service.revokeAll(); release(); await assert.rejects(() => confirming, /READ_PREVIEW_CHANGED/); assert.equal(f.service.snapshot().grants.length, 0);
  } finally { release?.(); await f.close(); }
});

test('P4 a second live instance does not revive or close the other instance grant; old capability cannot cross the instance', async () => {
  const f = readFixture(); let second: ReturnType<typeof localToolService> | undefined;
  try {
    const { grant, capability } = await f.issue(); const other = randomUUID(); f.live.add(other);
    second = localToolService(f.store, f.key, { source: f.source.port, sessionId: other, sessionActive: id => f.live.has(id), targetYear: () => 2027, now: f.now });
    assert.equal(second.snapshot().grants[0].status, 'active'); assert.equal(second.snapshot().grants[0].currentSession, false);
    await assert.rejects(() => second!.invoke(searchCall(grant), capability), /READ_GRANT_SESSION_CHANGED/);
    await second.close(); assert.equal(f.service.snapshot().grants[0].status, 'active');
    await f.service.close(); await assert.rejects(() => f.service.invoke(searchCall(grant), capability), /READ_GRANT_SESSION_CHANGED/);
  } finally { await second?.close(); await f.close(); }
});

test('P4 page reading preserves offsets and provenance while truncation supports a next chunk', async () => {
  const f = readFixture(); try {
    const { grant, capability } = await f.issue({ maxCharsPerCall: 1200 });
    const result = await f.service.invoke({ grantId: grant.id, revision: 1, agentId: localReaderId, operationId: randomUUID(), tool: 'knowledge.read', arguments: { bookId: 'accounting', year: 2026, page: 1, offset: 0, length: 6000 } }, capability);
    assert.equal(result.call.status, 'succeeded'); const item = result.data!.items[0]; assert.equal(item.text, f.source.text('accounting', 1).slice(item.startOffset, item.endOffset));
    assert.equal(result.data!.nextOffset, item.endOffset); assert.ok(result.data!.truncated); assert.ok(result.call.outputChars <= 1200);
  } finally { await f.close(); }
});
