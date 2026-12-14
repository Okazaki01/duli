import assert from 'node:assert/strict';
import { randomUUID, scryptSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const task = resolve('work/tasks/duli-server-s64-20261110');
const fixture = join(task, 'tmp/pg-' + randomUUID());
const { createApplication } = createRequire(import.meta.url)(join(task, 'tmp/api-build/services/api/src/main.js'));
let database, runtime, origin;
const generation = randomUUID(), results = [];
async function check(name, work) {
  try { await work(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
  catch (error) { results.push({ name, status: 'FAIL', detail: String(error.message).split('\n')[0].slice(0, 180) }); throw error; }
}
async function call(path, { user, method = 'GET', body, owner = user?.id, gen = generation, token } = {}) {
  const response = await fetch(origin + '/api/v1' + path, { method, headers: { Origin: origin,
    ...(body ? { 'Content-Type': 'application/json' } : {}), ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf } : {}),
    ...(owner ? { 'X-Account-Id': owner } : {}), ...(gen ? { 'X-Duli-Generation': gen } : {}), ...(token ? { 'X-Duli-Control-Token': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, data: await response.json().catch(() => null), cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
function expect(response, status, code) {
  assert.equal(response.status, status, JSON.stringify({ status: response.status, code: response.data?.code }));
  if (code) assert.equal(response.data.code, code);
  return response.data;
}
async function register(label) {
  const credentials = { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  const response = await call('/auth/register', { method: 'POST', body: { ...credentials, displayName: label } });
  const value = expect(response, 201);
  return { id: value.user.id, cookie: response.cookie, csrf: value.csrfToken, credentials };
}
const command = (user, body, token) => call('/feedback/commands', { user, method: 'POST', body, token });
const inbox = async (user, query = '') => expect(await call('/notifications' + query, { user }), 200);
const read = (user, id, gen = generation) => call('/notifications/' + id + '/read', { user, method: 'PUT', body: { generation: gen } });
const content = { title: '合成通知测试', description: 'synthetic-private-note-marker', steps: '', expected: '', actual: '' };
const create = (id = randomUUID()) => ({ kind: 'create', operationId: randomUUID(), ticketId: id, content, policyVersion: 'feedback-text-v1', confirmSelectedText: true });
try {
  await mkdir(fixture, { recursive: true });
  database = await startDatabase({ directory: fixture });
  origin = 'http://127.0.0.1:' + await freePort();
  const generationFile = join(fixture, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '', DULI_CONTROL_SCOPE: 'account-learning', DULI_SYNC_GENERATION_FILE: generationFile });
  runtime = await createApplication(); await runtime.app.listen(Number(new URL(origin).port), '127.0.0.1');
  const admin = await register('合成管理员'), owner = await register('通知本人'), other = await register('通知其他人');
  await database.admin.query('SELECT governance.operator_command($1,$2,NULL,$3,$4)', [admin.id, 'bootstrap-admin', 'Synthetic notification test', randomUUID()]);
  const token = expect(await call('/governance/reauth', { user: admin, method: 'POST', body: { password: admin.credentials.password, scope: 'platform-admin' } }), 200).token;
  const ticket = create(); expect(await command(owner, ticket), 200);
  let first, second;
  const processTicket = async (id, revision, status = 'processing') => expect(await command(admin, { kind: 'process', operationId: randomUUID(), ticketId: id, expectedRevision: revision, status, reply: 'synthetic-private-reply-marker' }, token), 200);
  await check('capability, empty inbox and authentication are enforced', async () => {
    assert.ok(expect(await call('/health'), 200).capabilities.includes('account-notifications-v1'));
    assert.equal((await inbox(owner)).items.length, 0);
    expect(await call('/notifications'), 401);
    expect(await call('/notifications', { user: owner, owner: other.id }), 409, 'ACCOUNT_CHANGED');
    expect(await call('/notifications?before=9223372036854775808', { user: owner }), 400);
  });
  await check('processing commits exactly one metadata notification with its source version', async () => {
    await processTicket(ticket.ticketId, 1);
    const page = await inbox(owner); first = page.items[0];
    assert.equal(page.items.length, 1); assert.equal(page.unreadCount, 1);
    assert.equal(first.kind, 'PROCESSING'); assert.equal(first.sourceRevision, 2); assert.equal(first.currentStatus, 'processing');
    assert.equal(first.readAt, null);
    assert.ok(!JSON.stringify(page).includes('synthetic-private'));
    assert.deepEqual(Object.keys(first).sort(), ['id','ticketId','source','sourceRevision','kind','createdAt','readAt','currentStatus'].sort());
  });
  await check('ordinary users and administrators cannot read another account inbox entry', async () => {
    assert.equal((await inbox(other)).items.length, 0); assert.equal((await inbox(admin)).items.length, 0);
    expect(await read(other, first.id), 404, 'NOT_FOUND'); expect(await read(admin, first.id), 404, 'NOT_FOUND');
    expect(await read(owner, randomUUID()), 404, 'NOT_FOUND');
    expect(await read(owner, first.id, randomUUID()), 409, 'NOTIFICATION_GENERATION_CHANGED');
  });
  await check('an old notification stays historical while a new version remains independently unread', async () => {
    await processTicket(ticket.ticketId, 2, 'resolved'); second = (await inbox(owner)).items[0];
    const receipts = await Promise.all([read(owner, first.id), read(owner, first.id)]);
    assert.deepEqual(expect(receipts[0], 200), expect(receipts[1], 200));
    assert.equal((await inbox(owner)).unreadCount, 1);
    const page = await inbox(owner); assert.equal(page.items.find(item => item.id === first.id).sourceRevision, 2);
    assert.equal(page.items.find(item => item.id === first.id).currentStatus, 'resolved');
    assert.equal(page.items.find(item => item.id === second.id).readAt, null);
    assert.equal((await database.admin.query("SELECT count(*)::int n FROM governance.audit WHERE action='NOTIFICATION_READ' AND reason=$1", [first.id])).rows[0].n, 1);
    const detail = expect(await call('/feedback/tickets/' + ticket.ticketId, { user: owner }), 200).ticket;
    assert.equal(detail.seenRevision, 1); assert.equal(detail.revision, 3);
  });
  await check('a lost read response is recoverable by refresh and an identical retry preserves first read time', async () => {
    const committed = expect(await read(owner, second.id), 200);
    assert.equal((await inbox(owner)).unreadCount, 0);
    assert.deepEqual(expect(await read(owner, second.id), 200), committed);
    assert.equal((await inbox(owner, '?unread=1')).items.length, 0);
  });
  await check('an audit failure rolls back the read flag', async () => {
    const created = create(); expect(await command(owner, created), 200); await processTicket(created.ticketId, 1);
    const notification = (await inbox(owner)).items[0];
    await database.admin.query(`CREATE FUNCTION public.s64_read_fault() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.action='NOTIFICATION_READ' AND NEW.reason='${notification.id}' THEN RAISE EXCEPTION 'synthetic read failure';END IF;RETURN NEW;END$$;CREATE TRIGGER s64_read_fault BEFORE INSERT ON governance.audit FOR EACH ROW EXECUTE FUNCTION public.s64_read_fault()`);
    try { expect(await read(owner, notification.id), 500); assert.equal((await inbox(owner)).items[0].readAt, null); }
    finally { await database.admin.query('DROP TRIGGER s64_read_fault ON governance.audit;DROP FUNCTION public.s64_read_fault()'); }
    expect(await read(owner, notification.id), 200);
  });
  await check('a notification capture failure rolls back the feedback reply, source event and receipt', async () => {
    const created = create(); expect(await command(owner, created), 200);
    await database.admin.query(`CREATE FUNCTION public.s64_capture_fault() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.ticket_id='${created.ticketId}'::uuid THEN RAISE EXCEPTION 'synthetic capture failure';END IF;RETURN NEW;END$$;CREATE TRIGGER s64_capture_fault BEFORE INSERT ON notifications.inbox FOR EACH ROW EXECUTE FUNCTION public.s64_capture_fault()`);
    const input = { kind: 'process', operationId: randomUUID(), ticketId: created.ticketId, expectedRevision: 1, status: 'processing', reply: '合成事务故障' };
    try {
      expect(await command(admin, input, token), 500);
      assert.equal(expect(await call('/feedback/tickets/' + created.ticketId, { user: owner }), 200).ticket.revision, 1);
      assert.equal((await database.admin.query('SELECT count(*)::int n FROM notifications.inbox WHERE ticket_id=$1', [created.ticketId])).rows[0].n, 0);
      expect(await call('/feedback/operations/' + input.operationId, { user: admin }), 404, 'OPERATION_NOT_FOUND');
    } finally { await database.admin.query('DROP TRIGGER s64_capture_fault ON notifications.inbox;DROP FUNCTION public.s64_capture_fault()'); }
    const receipt = expect(await command(admin, input, token), 200);
    assert.deepEqual(expect(await command(admin, input, token), 200), receipt);
    assert.equal((await database.admin.query('SELECT count(*)::int n FROM notifications.inbox WHERE ticket_id=$1', [created.ticketId])).rows[0].n, 1);
  });
  await check('withdrawal preserves only historical metadata and the detail no longer exposes text', async () => {
    expect(await command(owner, { kind: 'withdraw', operationId: randomUUID(), ticketId: ticket.ticketId, expectedRevision: 3 }), 200);
    const item = (await inbox(owner)).items.find(item => item.id === first.id);
    assert.equal(item.currentStatus, 'withdrawn'); assert.equal(item.sourceRevision, 2);
    assert.equal(expect(await call('/feedback/tickets/' + ticket.ticketId, { user: owner }), 200).ticket.content, null);
  });
  await check('background expiry produces a notice and projection scope change is captured atomically', async () => {
    const created = create(); created.source = { ticketId: randomUUID(), revision: 1 }; expect(await command(owner, created), 200);
    const snapshot = { source: created.source, localTicket: { id: created.source.ticketId, revision: 1, status: 'open' }, approval: { id: randomUUID(), revision: 1, decision: 'pending', ticketRevision: 1, contentHash: 'a'.repeat(64), verification: null }, delivery: null, runtime: { version: '0.42.0', packaged: false, edition: 'desktop', startedAt: new Date().toISOString() }, observationHash: 'b'.repeat(64), observedAt: new Date().toISOString(), publication: 'gated' };
    expect(await command(owner, { kind: 'publish-projection', operationId: randomUUID(), ticketId: created.ticketId, expectedRevision: 0, expectedContentRevision: 1, snapshot, policyVersion: 'feedback-projection-v1', confirmMetadata: true }), 200);
    await database.admin.query("UPDATE feedback.tickets SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [created.ticketId]);
    await runtime.db.identity.query('SELECT feedback.expire_text(100)');
    const notices = (await inbox(owner)).items.filter(item => item.ticketId === created.ticketId);
    assert.deepEqual(notices.map(item => item.kind).sort(), ['FEEDBACK_SCOPE_CHANGED', 'TEXT_EXPIRED']);
    assert.ok(notices.every(item => item.currentStatus === 'expired'));
  });
  await check('stable cursor pages include every event and a newer notification does not change old pages', async () => {
    const created = create(); expect(await command(owner, created), 200);
    for (let revision = 1; revision <= 55; revision++) await processTicket(created.ticketId, revision);
    const firstPage = await inbox(owner); assert.equal(firstPage.items.length, 50); assert.ok(firstPage.nextCursor);
    await processTicket(created.ticketId, 56);
    const next = await inbox(owner, '?before=' + firstPage.nextCursor);
    assert.equal(new Set([...firstPage.items, ...next.items].map(item => item.id)).size, firstPage.items.length + next.items.length);
    assert.equal([...firstPage.items, ...next.items].filter(item => item.ticketId === created.ticketId).length, 55);
  });
  await check('runtime roles cannot insert notices, assign login aliases or directly edit read state', async () => {
    const client = new pg.Client({ connectionString: database.env.IDENTITY_DATABASE_URL }); await client.connect();
    try {
      await assert.rejects(() => client.query('SELECT * FROM notifications.inbox'), error => error.code === '42501');
      await assert.rejects(() => client.query('UPDATE notifications.inbox SET read_at=now()'), error => error.code === '42501');
      await assert.rejects(() => client.query("INSERT INTO identity.login_names(login_name,owner_id) VALUES('fakeadmin',$1)", [other.id]), error => error.code === '42501');
    } finally { await client.end(); }
  });
  await check('host-assigned login names and an existing short initial password use normal authentication and reauthentication', async () => {
    const name = 'synthetic_' + randomBytes(4).toString('hex'), password = 'Initial-11!';
    const salt = randomBytes(16).toString('hex'), encoded = salt + ':' + scryptSync(password, salt, 64).toString('hex');
    await database.admin.query('INSERT INTO identity.login_names(login_name,owner_id) VALUES($1,$2)', [name, other.id]);
    await database.admin.query('UPDATE identity.users SET password_hash=$1 WHERE id=$2', [encoded, other.id]);
    const response = await call('/auth/login', { method: 'POST', body: { email: name.toUpperCase(), password } });
    const value = expect(response, 200), current = { id: value.user.id, cookie: response.cookie, csrf: value.csrfToken };
    assert.equal(current.id, other.id);
    expect(await call('/governance/reauth', { user: current, method: 'POST', body: { password, scope: 'account-security' } }), 200);
    expect(await call('/auth/register', { method: 'POST', body: { email: name, password: 'Synthetic-registration', displayName: '无权自行注册别名' } }), 400);
    expect(await call('/auth/register', { method: 'POST', body: { email: randomUUID() + '@example.test', password, displayName: '注册密码仍须12位' } }), 400);
    expect(await call('/auth/login', { method: 'POST', body: { email: name, password: 'incorrect' } }), 401, 'INVALID_CREDENTIALS');
  });
  await check('notifications expire after ninety days and bounded pruning removes only expired metadata', async () => {
    await database.admin.query("UPDATE notifications.inbox SET created_at=clock_timestamp()-interval '91 days' WHERE id=$1", [first.id]);
    assert.ok(!(await inbox(owner)).items.some(item => item.id === first.id)); expect(await read(owner, first.id), 404, 'NOT_FOUND');
    assert.equal((await runtime.db.identity.query('SELECT notifications.prune(1) count')).rows[0].count, 1);
    assert.equal((await database.admin.query('SELECT count(*)::int n FROM notifications.inbox WHERE id=$1', [first.id])).rows[0].n, 0);
  });
  await check('revoked sessions cannot read or acknowledge notifications', async () => {
    await call('/auth/logout', { user: owner, method: 'POST' });
    expect(await call('/notifications', { user: owner }), 401); expect(await read(owner, second.id), 401);
  });
} finally {
  await writeFile(join(task, 'evidence/notifications-postgres.json'), JSON.stringify({ status: results.some(item => item.status === 'FAIL') ? 'FAIL' : 'PASS', results }, null, 2));
  await runtime?.close(); await database?.stop();
}
