import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createApp} from '../server/app';
import {releaseInformation} from '../shared/release';

test('release information uses actual runtime version and keeps distribution and backup scope explicit', () => {
  const value = releaseInformation('0.55.0', 'desktop');
  assert.equal(value.version, '0.55.0');
  assert.equal(value.channel, 'internal-preview');
  assert.equal(value.distribution, 'unsigned');
  assert.match(value.data.backupExcludes, /模型密钥/);
  assert.equal(value.features.length, 4);
  assert.ok(value.pending.includes('Windows 发布者签名与正式可信分发'));
});

test('release API is read-only and guarded by the existing desktop session', async () => {
  const token = randomBytes(32).toString('hex');
  const app = await createApp({dataPath: ':memory:', vaultKey: randomBytes(32), port: 54393,
    desktopToken: token, runtimeInfo: {version: '0.55.0', packaged: true}});
  try {
    assert.equal((await app.inject('/api/release')).statusCode, 401);
    const reply = await app.inject({url: '/api/release', headers: {'x-desktop-session': token, host: '127.0.0.1:54393'}});
    assert.equal(reply.statusCode, 200);
    assert.equal(reply.json().version, '0.55.0');
    assert.equal(reply.json().mode, 'desktop');
    assert.equal(JSON.stringify(reply.json()).includes(token), false);
    assert.equal((await app.inject({method: 'POST', url: '/api/release', headers: {'x-desktop-session': token, host: '127.0.0.1:54393', origin: 'http://127.0.0.1:54393'}})).statusCode, 404);
  } finally { await app.close(); }
});
