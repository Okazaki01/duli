import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createApp } from '../server/app';
import { harnessFixture, rawModel, until } from './p42-fixture';
import { runtimeTools } from '../server/modules/harness/protocol';

function install(f: ReturnType<typeof harnessFixture>, name = '讲解核对', body = 'SKILL_CONTEXT_MARKER：先解释术语，再举例。') {
  const preview = f.extensions.preview({ filename: 'SKILL.md', contents: `---\nname: ${name}\ndescription: 合成本机技能\nversion: v1\n---\n${body}` });
  const result = f.extensions.importPackage({ previewId: preview.previewId, fingerprint: preview.fingerprint,
    operationId: randomUUID(), acknowledge: true });
  f.extensions.setEnabled(result.key, { revision: 1, enabled: true, acknowledge: true });
  return f.extensions.skillOptions('dsh').find(skill => skill.packageKey === result.key)!;
}

for (const engine of ['dsh'] as const) {
  test(`selected Skill reaches ${engine} launch, exact request and collapsed-tool trace`, async () => {
    const f = harnessFixture({ engine, taskName: 'duli-assets-extensions-20261116' });
    try {
      const skill = install(f);
      const s = await f.start({ skillIds: [skill.id] });
      const launch = f.launches[0].runtime;
      assert.match(launch.prompt, /SKILL_CONTEXT_MARKER/);
      assert.deepEqual(launch.tools.map((tool: any) => tool.name), ['session_info']);
      const trace = s.session.activity!.find(item => item.toolName === 'skill_read')!;
      assert.equal(trace.kind, 'tool'); assert.equal(trace.status, 'completed');
      assert.match(trace.resultJson!, /SKILL_CONTEXT_MARKER/);
      const payload = engine === 'dsh' ? rawModel() : {
        messages: [{ role: 'user', content: launch.prompt }], max_tokens: 128,
        tools: runtimeTools(false).map(tool => ({ type: 'function', function: {
          name: 'mcp__duli__' + tool.name, description: tool.description, parameters: tool.inputSchema,
        } })),
      };
      if (engine === 'dsh') payload.messages = [{ role: 'user', content: launch.prompt }];
      f.emit({ v: 1, type: 'request', kind: 'model', requestId: 'selected-skill', payload });
      await until(() => f.service.session(s.session.id, s.pageToken).steps.length === 1);
      const step = f.service.session(s.session.id, s.pageToken).steps[0];
      assert.match(step.bodyJson!, /SKILL_CONTEXT_MARKER/); assert.equal(f.transmitted.length, 0);
      await f.service.confirm(s.session.id, s.pageToken, { stepId: step.id, requestHash: step.requestHash,
        operationId: randomUUID(), acknowledgeOutbound: true });
      assert.equal(JSON.stringify(f.transmitted[0]), step.bodyJson);
      assert.equal(f.transmitted[0].tools.length, 1);
      f.emit({ v: 1, type: 'final', text: 'P42_SYNTHETIC_OK' });
      await until(() => f.service.session(s.session.id, s.pageToken).stopConfirmed);
      assert.equal(f.service.session(s.session.id, s.pageToken).status, 'succeeded');
    } finally { await f.close(); }
  });
}

test('changed Skill invalidates pending preview and stops a subsequent model dispatch', async () => {
  const f = harnessFixture({ taskName: 'duli-assets-extensions-20261116' });
  try {
    const skill = install(f);
    const input = { mode: 'live', prompt: '合成技能核验', providerId: f.provider.id,
      acceptUnknownPricing: true, maxOutputTokens: 128, skillIds: [skill.id] };
    const preview = await f.service.preview(input);
    f.extensions.setEnabled(skill.packageKey, { revision: skill.packageRevision, enabled: false, acknowledge: true });
    await assert.rejects(f.service.start({ previewId: preview.id, payloadHash: preview.payloadHash,
      operationId: randomUUID(), acknowledge: true }), /EXTENSION_SELECTION_CHANGED/);
    assert.equal(f.launches.length, 0);
    f.extensions.setEnabled(skill.packageKey, { revision: 3, enabled: true, acknowledge: true });
    const s = await f.start({ skillIds: [skill.id] });
    f.emit({ v: 1, type: 'request', kind: 'model', requestId: 'skill-before-disable', payload: rawModel() });
    await until(() => f.service.session(s.session.id, s.pageToken).steps.length === 1);
    const step = f.service.session(s.session.id, s.pageToken).steps[0];
    f.extensions.remove(skill.packageKey, { revision: 4, acknowledge: true });
    await assert.rejects(f.service.confirm(s.session.id, s.pageToken, { stepId: step.id,
      requestHash: step.requestHash, operationId: randomUUID(), acknowledgeOutbound: true }), /EXTENSION_SELECTION_CHANGED/);
    assert.equal(f.transmitted.length, 0);
  } finally { await f.close(); }
});

test('Skill prompt framing keeps long valid instructions and rejects duplicate choices', async () => {
  const f = harnessFixture({ taskName: 'duli-assets-extensions-20261116' });
  try {
    const a = install(f, '技能一', '一'.repeat(14000)), b = install(f, '技能二', '二'.repeat(14000));
    const input = { mode: 'live', prompt: '合成核验', providerId: f.provider.id, acceptUnknownPricing: true };
    const preview = await f.service.preview({ ...input, skillIds: [a.id, b.id] });
    assert.equal(preview.skills?.length, 2);
    await assert.rejects(f.service.preview({ ...input, skillIds: [a.id, a.id] }), /EXTENSION_SELECTION_CHANGED/);
    assert.equal(f.launches.length, 0);
  } finally { await f.close(); }
});

test('extension API guards installation, enable, restore and network checks when management is locked', async () => {
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318 });
  let cookie = '';
  const headers: Record<string, string> = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318', 'x-duli-management-client': randomUUID() };
  async function call(method: any, url: string, payload?: any) {
    const result = await app.inject({ method, url: '/api' + url, payload, headers: { ...headers, cookie } });
    const set = result.headers['set-cookie']; if (set) cookie = (Array.isArray(set) ? set[0] : set).split(';')[0];
    return result;
  }
  try {
    await call('GET', '/founder/state');
    const setup = await call('POST', '/founder/setup', { revision: 0, password: 'synthetic-management-password', acknowledge: true });
    assert.equal(setup.statusCode, 200, setup.body);
    headers['x-duli-management-token'] = setup.json().token;
    const p = (await call('POST', '/extensions/preview', { filename: 'SKILL.md', contents: '---\nname: 合成技能\ndescription: 测试\n---\n解释概念。' })).json();
    const result = await call('POST', '/extensions/import', { previewId: p.previewId, fingerprint: p.fingerprint, operationId: randomUUID(), acknowledge: true });
    assert.equal(result.statusCode, 200, result.body);
    await call('POST', '/founder/lock', {}); delete headers['x-duli-management-token'];
    const key = encodeURIComponent(result.json().key);
    for (const [method, path, body] of [
      ['POST', '/extensions/import', {}], ['PUT', `/extensions/${key}/enabled`, { enabled: true }],
      ['POST', `/extensions/${key}/restore`, {}], ['POST', `/extensions/${key}/mcp/server/probe`, {}],
    ] as const) assert.equal((await call(method, path, body)).json().error, 'FOUNDER_SESSION_REQUIRED');
    assert.equal((await call('GET', '/extensions')).statusCode, 200);
    assert.equal((await call('DELETE', '/extensions/' + key, { revision: 1, acknowledge: true })).statusCode, 200);
    assert.equal((await call('GET', '/export')).body.includes('extensions.private'), false);
  } finally { await app.close(); }
});
