import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createStore } from '../server/storage';
import { knowledgeService } from '../server/modules/knowledge';
import { accountService } from '../server/modules/account';
import { cloudNotifications } from '../server/modules/account/notifications';

async function fixture() {
  const store = createStore(':memory:');
  const user = { id: randomUUID(), email: 'synthetic@example.test', displayName: '合成通知用户' };
  const generation = randomUUID(), id = randomUUID(), ticketId = randomUUID(), clientId = randomUUID();
  let sends = 0, wrongReceipt = false;
  const now = new Date().toISOString();
  const account = accountService(store, knowledgeService(store.scope('knowledge.notes')), 'https://notifications.example.test', 'desktop', {
    transport: async (input, init) => {
      const path = new URL(String(input)).pathname.replace('/api/v1', '');
      const json = (value: unknown, headers = {}) => new Response(JSON.stringify(value), { status: 200, headers });
      if (path === '/health') return json({ examSystem: 'CN_CPA', phase: 'P1', syncGeneration: generation, capabilities: ['account-notifications-v1'] });
      if (path === '/auth/login') return json({ user, csrfToken: 'b'.repeat(64) }, { 'set-cookie': 'cpa_session=' + 'a'.repeat(64) });
      if (path === '/notifications') return json({ items: [{ id, ticketId, source: 'feedback', sourceRevision: 2, kind: 'PROCESSING', createdAt: now, readAt: null, currentStatus: 'processing' }], nextCursor: null, unreadCount: 1 });
      if (path === '/notifications/' + id + '/read') {
        sends++; assert.equal(init?.method, 'PUT'); assert.deepEqual(JSON.parse(String(init?.body)), { generation });
        return json({ id: wrongReceipt ? randomUUID() : id, read: true, readAt: now, sourceRevision: 2 });
      }
      throw Error('Unexpected notification test endpoint');
    },
  });
  await account.login({ email: 'synthetic_login', password: 'Initial-11!' });
  return { store, account, service: cloudNotifications(account), user, generation, id, clientId, sends: () => sends, wrong() { wrongReceipt = true; } };
}

test('notification transport binds account, origin, generation and the exact immutable notification', async () => {
  const f = await fixture();
  try {
    const page = await f.service.state(f.clientId, {}, f.user.id);
    assert.equal(page.accountId, f.user.id); assert.equal(page.generation, f.generation); assert.equal(page.origin, 'https://notifications.example.test');
    const receipt = await f.service.read(f.clientId, f.id, { generation: f.generation }, f.user.id);
    assert.equal(receipt.id, f.id); assert.equal(f.sends(), 1);
    f.wrong(); await assert.rejects(() => f.service.read(f.clientId, f.id, { generation: f.generation }, f.user.id), error => (error as { code?: string }).code === 'NOTIFICATION_RECEIPT_INVALID');
  } finally { f.store.close(); }
});

test('notification transport rejects a stale recovery generation and another account before sending', async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.service.read(f.clientId, f.id, { generation: randomUUID() }, f.user.id), error => (error as { code?: string }).code === 'NOTIFICATION_GENERATION_CHANGED');
    await assert.rejects(() => f.service.read(f.clientId, f.id, { generation: f.generation }, randomUUID()), error => (error as { code?: string }).code === 'ACCOUNT_CHANGED');
    assert.equal(f.sends(), 0);
  } finally { f.store.close(); }
});
