import assert from 'node:assert/strict';
import { randomUUID, randomBytes, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const task = resolve('work/tasks/duli-server-s64-20261110'), fixture = join(task, 'tmp/ui-pg-' + randomUUID());
const { createApplication } = createRequire(import.meta.url)(join(task, 'tmp/api-build/services/api/src/main.js'));
const results = [], errors = [];
let database, runtime, browser, origin, ownerPage;
const generation = randomUUID();
const button = (root, name) => root.getByRole('button', { name, exact: true });
const panel = page => page.locator('.cloud-notifications');
async function step(name, work) { await work(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
async function call(path, { user, token, method = 'GET', body } = {}) {
  const response = await fetch(origin + '/api/v1' + path, { method, headers: { Origin: origin,
    ...(body ? { 'Content-Type': 'application/json' } : {}), ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf, 'X-Account-Id': user.id, 'X-Duli-Generation': generation } : {}),
    ...(token ? { 'X-Duli-Control-Token': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json(); assert.ok(response.ok, JSON.stringify({ status: response.status, code: data.code }));
  return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
async function register(label) {
  const input = { email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID(), displayName: label };
  const response = await call('/auth/register', { method: 'POST', body: input });
  return { id: response.data.user.id, csrf: response.data.csrfToken, cookie: response.cookie, input };
}
async function login(page, input) {
  await page.goto(origin + '/learn/'); await page.getByLabel('邮箱或登录名', { exact: true }).fill(input.email);
  await page.getByLabel('密码', { exact: true }).fill(input.password); await button(page, '登录').click(); await button(page, '账号与设备').click();
  await panel(page).getByRole('heading', { name: '云端通知' }).waitFor();
}
try {
  await mkdir(fixture, { recursive: true }); database = await startDatabase({ directory: fixture });
  origin = 'http://127.0.0.1:' + await freePort(); const generationFile = join(fixture, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '', DULI_CONTROL_SCOPE: 'account-learning',
    DULI_RELEASE_ID: 's64-ui-isolated', DULI_SYNC_GENERATION_FILE: generationFile, WEB_DIRECTORY: join(task, 'tmp/release-context/services/api/deployment') });
  runtime = await createApplication(); await runtime.app.listen(Number(new URL(origin).port), '127.0.0.1');
  const owner = await register('通知本人'), admin = await register('通知管理员'), other = await register('无通知用户');
  await database.admin.query('SELECT governance.operator_command($1,$2,NULL,$3,$4)', [admin.id, 'bootstrap-admin', 'Synthetic S64 Web', randomUUID()]);
  const token = (await call('/governance/reauth', { user: admin, method: 'POST', body: { password: admin.input.password, scope: 'platform-admin' } })).data.token;
  const ticketId = randomUUID(), content = { title: '合成通知工单', description: 'S64_PRIVATE_SELECTED_DESCRIPTION', steps: '', expected: '', actual: '' };
  await call('/feedback/commands', { user: owner, method: 'POST', body: { kind: 'create', operationId: randomUUID(), ticketId, content, policyVersion: 'feedback-text-v1', confirmSelectedText: true } });
  async function progress(revision, status = 'processing') {
    const result = await call('/feedback/commands', { user: admin, token, method: 'POST', body: { kind: 'process', operationId: randomUUID(), ticketId, expectedRevision: revision, status, reply: 'S64_PRIVATE_REPLY' } });
    assert.equal(result.data.status, 'APPLIED');
  }
  await progress(1); await progress(2, 'resolved');
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ownerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  ownerPage = await ownerContext.newPage(); ownerPage.on('pageerror', error => errors.push(error.name));
  const page = ownerPage;
  await step('account Web renders private metadata inbox and viewing a ticket does not acknowledge it', async () => {
    await login(page, owner.input); await panel(page).getByText('未读 2 条', { exact: true }).waitFor();
    assert.ok(!(await panel(page).innerText()).includes('S64_PRIVATE_'));
    await button(panel(page).locator('article').first(), '查看对应反馈').click();
    await page.locator('.cloud-feedback-detail').getByRole('heading', { name: content.title, exact: true }).waitFor();
    assert.equal((await call('/notifications', { user: owner })).data.unreadCount, 2);
    await panel(page).screenshot({ path: join(task, 'evidence/notifications-web.png') });
  });
  await step('narrow inbox wraps identifiers and keeps independent controls available', async () => {
    await page.setViewportSize({ width: 420, height: 950 });
    assert.ok(await panel(page).evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await panel(page).screenshot({ path: join(task, 'evidence/notifications-web-narrow.png') });
    await page.setViewportSize({ width: 1440, height: 1000 });
  });
  await step('only the selected historical notification becomes read and unread filtering remains accurate', async () => {
    await button(panel(page).locator('article').last(), '标记通知已阅').click();
    await panel(page).getByText('未读 1 条', { exact: true }).waitFor();
    await button(panel(page), '仅看未读').click(); await panel(page).locator('article').filter({ hasText: '反馈已解决' }).waitFor();
    assert.equal(await panel(page).locator('article').count(), 1);
    const detail = (await call('/feedback/tickets/' + ticketId, { user: owner })).data.ticket;
    assert.equal(detail.seenRevision, 1);
  });
  await step('a committed read with a dropped response is reconciled by an explicit inbox refresh', async () => {
    await page.route('**/api/v1/notifications/*/read', async route => { await route.fetch(); await route.abort('failed'); });
    await button(panel(page), '标记通知已阅').click();
    await panel(page).getByRole('alert').filter({ hasText: '标记结果尚未确认' }).waitFor();
    assert.equal((await call('/notifications', { user: owner })).data.unreadCount, 0);
    await page.unroute('**/api/v1/notifications/*/read'); await button(panel(page), '刷新通知').click();
    await panel(page).getByText('暂无未读通知。', { exact: true }).waitFor();
  });
  await step('fifty-row pages and previous-page navigation show real server records', async () => {
    const reopened = await call('/feedback/commands', { user: owner, method: 'POST', body: { kind: 'reopen', operationId: randomUUID(), ticketId, expectedRevision: 3, content, policyVersion: 'feedback-text-v1', confirmSelectedText: true } });
    assert.equal(reopened.data.status, 'APPLIED');
    for (let revision = 4; revision < 57; revision++) await progress(revision);
    await button(panel(page), '全部通知').click(); await panel(page).getByText('未读 53 条', { exact: true }).waitFor();
    assert.equal(await panel(page).locator('article').count(), 50);
    await button(panel(page), '下一页').click(); await panel(page).getByText('第 2 页 · 每页最多 50 条', { exact: true }).waitFor();
    assert.equal(await panel(page).locator('article').count(), 5);
    await button(panel(page), '上一页').click(); await panel(page).getByText('第 1 页 · 每页最多 50 条', { exact: true }).waitFor();
  });
  await step('offline mode disables read actions and a new account starts with an empty inbox', async () => {
    await ownerContext.setOffline(true); await panel(page).getByText(/设备当前离线/).waitFor();
    assert.equal(await button(panel(page).locator('article').first(), '标记通知已阅').isDisabled(), true);
    await ownerContext.setOffline(false);
    const otherContext = await browser.newContext(); const otherPage = await otherContext.newPage(); await login(otherPage, other.input);
    await panel(otherPage).getByText('暂无云端通知。', { exact: true }).waitFor(); await otherContext.close();
  });
  await step('a delayed list response after logout cannot repopulate the previous account view', async () => {
    let release, entered;
    const started = new Promise(done => { entered = done; }), held = new Promise(done => { release = done; });
    await page.route('**/api/v1/notifications?*', async route => { const response = await route.fetch(); entered(); await held; await route.fulfill({ response }).catch(() => {}); });
    await button(panel(page), '刷新通知').click(); await started;
    await button(page, '退出账号').click(); release();
    await page.getByRole('heading', { name: '继续你的学习旅程' }).waitFor();
    assert.equal(await page.locator('.cloud-notifications').count(), 0); await page.unroute('**/api/v1/notifications?*');
  });
  await step('a host-assigned login alias accepts an eleven-character initial password in the Web login form', async () => {
    const name = 'synthetic_admin_' + randomBytes(3).toString('hex'), password = 'Initial-11!';
    const salt = randomBytes(16).toString('hex');
    await database.admin.query('UPDATE identity.users SET password_hash=$1 WHERE id=$2', [salt + ':' + scryptSync(password, salt, 64).toString('hex'), other.id]);
    await database.admin.query('INSERT INTO identity.login_names(login_name,owner_id) VALUES($1,$2)', [name, other.id]);
    await login(page, { email: name.toUpperCase(), password }); await panel(page).getByText('暂无云端通知。', { exact: true }).waitFor();
  });
  assert.deepEqual(errors, []);
} catch (error) {
  results.push({ name: 'failed scenario', status: 'FAIL', detail: error.message });
  await ownerPage?.screenshot({ path: join(task, 'evidence/notifications-ui-failure.png'), fullPage: true }).catch(() => {});
  throw error;
} finally {
  await writeFile(join(task, 'evidence/notifications-web.json'), JSON.stringify({ status: results.some(item => item.status === 'FAIL') ? 'FAIL' : 'PASS', results, pageErrors: errors }, null, 2));
  await browser?.close(); await runtime?.close(); await database?.stop();
}
