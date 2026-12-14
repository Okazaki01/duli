import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createApp } from '../server/app';
import { grantInput, searchCall, syntheticReadSource } from './p4-fixture';

const headers = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318' };
test('P4 real HTTP contract requires normal app controls plus capability; strict tools cannot dispatch arbitrary actions', async () => {
  const source = syntheticReadSource(); let providerCalls = 0;
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, localReadSource: source.port,
    gatewayTransport: async () => { providerCalls++; throw Error('must not call provider'); } });
  const call = (method: any, url: string, payload?: any, extra: Record<string, string> = {}) => app.inject({ method, url, payload, headers: { ...headers, ...extra } });
  try {
    assert.equal((await call('POST', '/api/local-tools/previews', grantInput, { origin: 'https://attacker.example' })).statusCode, 403);
    assert.equal((await call('POST', '/api/local-tools/previews', { ...grantInput, ownerId: 'other' })).json().error, 'INVALID_INPUT');
    const p = (await call('POST', '/api/local-tools/previews', grantInput)).json();
    const confirmation = { previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledgeLocal: true };
    const issued = (await call('POST', '/api/local-tools/grants', confirmation)).json(); const request = searchCall(issued.grant);
    assert.equal((await call('POST', '/api/local-tools/invoke', request)).json().error, 'READ_CAPABILITY_INVALID');
    const capability = { 'x-duli-read-capability': issued.capability };
    const a = await call('POST', '/api/local-tools/invoke', request, capability); assert.equal(a.json().call.status, 'succeeded');
    const b = await call('POST', '/api/local-tools/invoke', request, capability); assert.equal(b.json().replayed, true); assert.equal(source.controls.searchCalls, 1);
    assert.equal((await call('POST', '/api/local-tools/invoke', { ...request, tool: 'model.generate' }, capability)).json().error, 'INVALID_INPUT');
    const s = (await call('GET', '/api/local-tools/state')).json(); assert.ok(!JSON.stringify(s).includes(issued.capability));
    assert.ok(!JSON.stringify(s).includes('资产等于')); assert.equal(s.grants[0].callsUsed, 1);
    await call('POST', '/api/local-tools/grants/' + issued.grant.id + '/revoke', { revision: 1 });
    assert.equal((await call('POST', '/api/local-tools/invoke', request, capability)).json().error, 'READ_GRANT_INACTIVE');
    assert.equal(providerCalls, 0);
  } finally { await app.close(); }
});

test('P4 desktop capability does not replace the desktop owner-session requirement', async () => {
  const source = syntheticReadSource(), desktopToken = 'p4-isolated-desktop-test-only';
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, desktopToken, localReadSource: source.port });
  try {
    const r = await app.inject({ method: 'POST', url: '/api/local-tools/invoke', headers: { ...headers, 'x-duli-read-capability': 'duli-read.' + 'a'.repeat(43) }, payload: {} });
    assert.equal(r.statusCode, 401); assert.equal(r.json().error, 'DESKTOP_SESSION_REQUIRED');
    const state = await app.inject({ method: 'GET', url: '/api/local-tools/state', headers: { ...headers, 'x-desktop-session': desktopToken } });
    assert.equal(state.statusCode, 200); assert.equal(state.json().agent.kind, 'deterministic');
  } finally { await app.close(); }
});

test('P4 learning backups exclude grants, capabilities, raw tool results and control counters', async () => {
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, localReadSource: syntheticReadSource().port });
  const call = (method: any, url: string, payload?: any, extra = {}) => app.inject({ method, url, payload, headers: { ...headers, ...extra } });
  try {
    const p = (await call('POST', '/api/local-tools/previews', grantInput)).json();
    const issued = (await call('POST', '/api/local-tools/grants', { previewId: p.id, payloadHash: p.payloadHash, operationId: randomUUID(), acknowledgeLocal: true })).json();
    await call('POST', '/api/local-tools/invoke', searchCall(issued.grant), { 'x-duli-read-capability': issued.capability });
    const backup = (await call('GET', '/api/export')).json(); assert.equal(backup.formatVersion, 4);
    const serialized = JSON.stringify(backup); for (const secret of [issued.grant.id, issued.capability, 'p4.private', '合成本机工具合同验证', '授权第一页']) assert.ok(!serialized.includes(secret));
    await call('POST', '/api/local-tools/grants/' + issued.grant.id + '/revoke', { revision: 1 });
    assert.equal((await call('POST', '/api/import', backup)).statusCode, 200);
    const after = (await call('GET', '/api/local-tools/state')).json(); assert.equal(after.grants[0].status, 'revoked'); assert.equal(after.grants[0].callsUsed, 1);
  } finally { await app.close(); }
});
