import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { launchPrivateRuntime } from './launch.mjs';

test('launcher validates identities and protects per-account local keys', { skip: process.platform !== 'win32' }, async () => {
  const root = resolve('work/tasks/duli-native-kb-20261210/tmp');
  const directory = await mkdtemp(join(root, 'adapter-test-'));
  const options = { directory, role: 'contributor', userId: 'synthetic-account', runtimeDirectory: join(directory, 'missing') };
  try {
    await assert.rejects(launchPrivateRuntime({ ...options, role: 'administrator' }), /权限无效/);
    await assert.rejects(launchPrivateRuntime({ ...options, modelBridge: { baseUrl: 'http://192.0.2.4:1234/v1', apiKey: 'synthetic' } }), /回环地址/);
    await assert.rejects(launchPrivateRuntime(options), /未能启动/);
    const original = await readFile(join(directory, 'runtime-keys.dpapi'));
    assert.ok(original.length > 32);
    await assert.rejects(launchPrivateRuntime(options), /未能启动/);
    assert.deepEqual(await readFile(join(directory, 'runtime-keys.dpapi')), original);
    await assert.rejects(launchPrivateRuntime({ ...options, userId: 'another-account' }), /属于另一个账号/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
