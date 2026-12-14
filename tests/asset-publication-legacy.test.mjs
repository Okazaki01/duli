import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createR2Environment } from './fixtures/p1315-r2-environment.mjs';

test('default witness preserves legacy decision identity and refuses the asset extension', async () => {
  const env = await createR2Environment({ temporaryBase: resolve('work/tasks/duli-server-s42-20261110/tmp/legacy') });
  try {
    const scope = { authority: 'authority-test', owner: 'owner-test', device: 'device-test', recoveryEpoch: 1 };
    await env.admin.call('bootstrap', { ...scope, mode: 'cloud', snapshot: { tasks: [], effects: [], executions: [] } });
    const decisionId = randomUUID();
    await env.admin.call('decision.authorize', { ...scope, decisionId, businessRoot: randomUUID(), payloadHash: 'a'.repeat(64), target: 'synthetic', budget: 1 });
    const first = await env.client.call('intent.register', { ...scope, decisionId });
    const second = await env.client.call('intent.register', { ...scope, decisionId });
    assert.equal(first.intentId, second.intentId);
    await assert.rejects(() => env.client.call('asset.register', { realm: randomUUID(), owner: randomUUID(), decisionId }));
    const state = await env.admin.call('inspect', {});
    assert.equal(state.assets, undefined); assert.equal(Object.keys(state.intents).length, 1);
  } finally { await env.close(); }
});

test('default witness restart retains the existing recovery fence and requires explicit readmission', async () => {
  const env = await createR2Environment({ temporaryBase: resolve('work/tasks/duli-server-s42-20261110/tmp/legacy') });
  try {
    const scope = { authority: 'authority-test', owner: 'owner-test', device: 'device-test', recoveryEpoch: 1 };
    await env.admin.call('bootstrap', { ...scope, mode: 'cloud', snapshot: { tasks: [], effects: [], executions: [] } });
    await env.stopWitness(); await env.startWitness();
    await assert.rejects(() => env.client.call('inspect', scope), error => error.code === 'RECOVERY_FENCED');
    await env.admin.call('authority.recover', { ...scope, expectedEpoch: 1, device: 'recovered-device' });
    const recovered = await env.clients.recovered.call('inspect', { ...scope, device: 'recovered-device', recoveryEpoch: 2 });
    assert.equal(recovered.authority.recoveryEpoch, 2);
    await assert.rejects(() => env.client.call('inspect', scope), error => error.code === 'RECOVERY_FENCED');
  } finally { await env.close(); }
});
