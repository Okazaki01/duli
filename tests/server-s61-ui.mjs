// Isolated real PostgreSQL and Edge acceptance. Synthetic secrets remain in memory.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const task = resolve('work/tasks/duli-server-s61-20261110');
const fixture = join(task, 'tmp', 's61-ui-pg-' + randomUUID());
const build = join(task, 'tmp', 'api-build');
const layoutOnly = process.argv.includes('--layout');
const evidence = join(task, 'evidence', layoutOnly ? 's61-ui-layout-results.json' : 's61-ui-results.json');
const require = createRequire(import.meta.url);
const { createApplication } = require(join(build, 'services/api/src/main.js'));
const results = [], browserErrors = [], dialogs = [], controlTokens = [], rolesSent = [];
const secrets = [];
let database, runtime, browser, contextA, contextB, pageA, pageB;
let currentStep = 'setup', currentAction = 'setup', roleDrop = false, passwordDrop = false, roleDropped, passwordDropped;

async function step(name, work) {
  currentStep = name; currentAction = name;
  await work(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name);
}
async function waitUntil(check, description, timeout = 18000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { if (await check()) return; } catch {} await new Promise(done => setTimeout(done, 100)); }
  throw Error(description + ' timed out');
}
const button = (root, name) => root.getByRole('button', { name, exact: true });
const panel = page => page.locator('.cloud-security');
const block = (page, title) => panel(page).locator('.cloud-security-form').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
async function openAccount(page) {
  currentAction = 'open account security panel';
  await button(page, '账号与设备').click();
  await page.getByRole('heading', { name: '云端账号安全' }).waitFor();
  await waitUntil(async () => await panel(page).locator('.cloud-security-status').count() === 1, 'security status');
}
async function register(page, user) {
  currentAction = 'register synthetic user';
  await page.getByRole('heading', { name: '继续你的学习旅程' }).waitFor();
  await button(page, '创建新账号').click();
  await page.getByLabel('称呼', { exact: true }).fill(user.label);
  await page.getByLabel('邮箱', { exact: true }).fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  await button(page, '创建账号').click();
  await button(page, '学习计划').waitFor();
}
async function login(page, user, password = user.password) {
  currentAction = 'login synthetic user';
  await page.getByRole('heading', { name: '继续你的学习旅程' }).waitFor();
  await page.getByLabel('邮箱', { exact: true }).fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await button(page, '登录').click();
  await button(page, '学习计划').waitFor();
}
async function auth(page, password, scope = 'account-security') {
  currentAction = 'reauthenticate requested scope';
  const form = block(page, '开启短时安全会话');
  await form.getByLabel('会话范围').selectOption(scope);
  await form.getByLabel('当前账号密码').fill(password);
  await button(form, '核验并开启').click();
  const text = scope === 'platform-admin' ? '平台管理 · 已开启' : '账号安全 · 已开启';
  await panel(page).getByText(text, { exact: true }).waitFor();
  assert.equal(await form.getByLabel('当前账号密码').inputValue(), '');
}
async function lookupTarget(page, id) {
  currentAction = 'lookup target account';
  await panel(page).getByLabel('目标账号 ID').fill(id);
  await button(panel(page), '查询目标账号').click();
  const target = panel(page).locator('.cloud-security-target');
  await target.getByRole('heading', { name: '核对角色变更' }).waitFor();
  assert.ok((await target.innerText()).includes(id));
  return target;
}
async function submitRole(page, id, reason, active, expectedRevision) {
  const target = await lookupTarget(page, id);
  const view = await target.innerText();
  assert.ok(view.includes('版本 ' + expectedRevision));
  assert.ok(view.includes(active ? '授予平台管理员' : '撤销平台管理员'));
  await target.getByLabel('变更理由').fill(reason);
  assert.equal(await button(target, '确认角色变更').isDisabled(), true);
  await target.getByLabel('我已核对目标、版本、变更和理由。').check();
  const dialogCount = dialogs.length;
  currentAction = 'confirm role decision';
  await button(target, '确认角色变更').click();
  await waitUntil(() => dialogs.length > dialogCount, 'role confirmation');
  const confirmation = dialogs.at(-1);
  assert.ok(confirmation.includes(id) && confirmation.includes('版本 ' + expectedRevision) && confirmation.includes(reason));
  await waitUntil(() => rolesSent.some(row => row.targetId === id && row.active === active && row.expectedRevision === expectedRevision && row.reason === reason), 'role request observed');
  return rolesSent.find(row => row.targetId === id && row.active === active && row.expectedRevision === expectedRevision && row.reason === reason).operationId;
}
async function secretInspection(page, candidates) {
  return page.evaluate(async values => {
    async function contains(value, seen = new WeakSet()) {
      if (typeof value === 'string') return values.some(secret => secret && value.includes(secret));
      if (value == null || typeof value !== 'object') return false;
      if (seen.has(value)) return false;
      seen.add(value);
      if (value instanceof Blob) return contains(await value.text(), seen);
      if (value instanceof ArrayBuffer) return contains(new TextDecoder().decode(new Uint8Array(value)), seen);
      if (ArrayBuffer.isView(value)) return contains(new TextDecoder().decode(value), seen);
      for (const [key, entry] of Object.entries(value)) if (await contains(key, seen) || await contains(entry, seen)) return true;
      return false;
    }
    const textLeak = await contains(document.documentElement.textContent ?? '');
    let localStorageLeak = false;
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (await contains(key) || await contains(localStorage.getItem(key))) localStorageLeak = true;
    }
    const databases = await indexedDB.databases();
    let indexedDBLeak = false;
    for (const item of databases) {
      if (!item.name) continue;
      const db = await new Promise((yes, no) => {
        const request = indexedDB.open(item.name); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error);
      });
      try {
        const names = Array.from(db.objectStoreNames);
        if (!names.length) continue;
        const transaction = db.transaction(names, 'readonly');
        const requests = names.flatMap(name => [transaction.objectStore(name).getAll(), transaction.objectStore(name).getAllKeys()]);
        const rows = await Promise.all(requests.map(request => new Promise((yes, no) => { request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); })));
        if (await contains(rows)) indexedDBLeak = true;
      } finally { db.close(); }
    }
    return { textLeak, localStorageLeak, indexedDBLeak, databaseCount: databases.length };
  }, candidates);
}
async function observe(page) {
  page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.accept(); });
  page.on('pageerror', error => { browserErrors.push({ type: error.name }); });
  await page.route('**/api/v1/governance/reauth', async route => {
    const response = await route.fetch();
    if (response.ok()) { const value = await response.json(); if (typeof value?.token === 'string') controlTokens.push(value.token); }
    await route.fulfill({ response });
  });
  await page.route('**/api/v1/governance/roles', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const value = route.request().postDataJSON();
    rolesSent.push({ operationId: value.operationId, targetId: value.targetId, active: value.active, expectedRevision: value.expectedRevision, reason: value.reason });
    if (!roleDrop) return route.continue();
    roleDrop = false;
    const response = await route.fetch(); roleDropped = { status: response.status(), operationId: value.operationId };
    await route.abort('failed');
  });
  await page.route('**/api/v1/governance/password', async route => {
    if (!passwordDrop || route.request().method() !== 'POST') return route.continue();
    passwordDrop = false;
    const operationId = route.request().postDataJSON().operationId;
    const response = await route.fetch(); passwordDropped = { status: response.status(), operationId };
    await route.abort('failed');
  });
}
async function databaseReceipt(actor, operationId) {
  return (await database.admin.query('SELECT receipt FROM governance.operations WHERE actor_id=$1 AND operation_id=$2', [actor, operationId])).rows[0]?.receipt;
}
async function assertReadableIds(card, expectedCount) {
  const sizes = await card.locator('dl code').evaluateAll(nodes => nodes.map(node => {
    const box = node.getBoundingClientRect(); return { width: box.width, height: box.height };
  }));
  assert.equal(sizes.length, expectedCount);
  assert.ok(sizes.every(size => size.width >= 150 && size.height <= 40), 'operation IDs must have readable horizontal space');
}

try {
  await mkdir(join(task, 'evidence'), { recursive: true });
  database = await startDatabase({ directory: fixture });
  const port = await freePort(), origin = 'http://127.0.0.1:' + port, generation = randomUUID();
  const generationFile = join(fixture, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '',
    DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 's61-ui-isolated', DULI_SYNC_GENERATION_FILE: generationFile, WEB_DIRECTORY: join(task, 'tmp', 'web-public') });
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  contextA = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  contextB = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  pageA = await contextA.newPage(); pageB = await contextB.newPage();
  pageA.setDefaultTimeout(12000); pageB.setDefaultTimeout(12000); await observe(pageA); await observe(pageB);
  const a = { label: '治理测试甲', email: randomUUID() + '@example.test', password: 'Synthetic-A-' + randomUUID() };
  const b = { label: '治理测试乙', email: randomUUID() + '@example.test', password: 'Synthetic-B-' + randomUUID(), nextPassword: 'Synthetic-next-' + randomUUID() };
  const wrongPassword = 'Synthetic-incorrect-' + randomUUID(); secrets.push(a.password, b.password, b.nextPassword, wrongPassword);
  let ownerA, ownerB, roleOp1, roleOp2, roleOp3, passwordOp;

  if (layoutOnly) {
    await step('isolated accounts prepare the role recovery view', async () => {
      await pageA.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' }); await register(pageA, a);
      await pageB.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' }); await register(pageB, b);
      ownerA = (await database.admin.query('SELECT id FROM identity.users WHERE email=$1', [a.email])).rows[0]?.id;
      ownerB = (await database.admin.query('SELECT id FROM identity.users WHERE email=$1', [b.email])).rows[0]?.id;
      assert.ok(ownerA && ownerB && ownerA !== ownerB);
      const boot = (await database.admin.query('SELECT governance.operator_command($1,$2,$3,$4,$5) result', [ownerA, 'bootstrap-admin', null, '隔离 UI 排版复验', randomUUID()])).rows[0].result;
      assert.equal(boot.status, 'APPLIED'); await openAccount(pageA); await auth(pageA, a.password, 'platform-admin');
    });
    await step('role response-loss card displays complete horizontal IDs and recovers its original receipt', async () => {
      roleDrop = true; roleOp1 = await submitRole(pageA, ownerB, '隔离 UI 排版复验', true, 0);
      await waitUntil(() => roleDropped?.operationId === roleOp1, 'role response dropped'); assert.equal(roleDropped.status, 200);
      await panel(pageA).getByText(/角色操作结果尚未确认/).waitFor();
      const pending = panel(pageA).locator('.cloud-security-pending').filter({ hasText: roleOp1 }); await pending.waitFor();
      await assertReadableIds(pending, 2);
      await pending.screenshot({ path: join(task, 'evidence', 's61-ui-role-pending.png') });
      await pageA.reload({ waitUntil: 'domcontentloaded' }); await button(pageA, '账号与设备').waitFor(); await openAccount(pageA);
      await auth(pageA, a.password, 'platform-admin');
      const recovered = panel(pageA).locator('.cloud-security-pending').filter({ hasText: roleOp1 }); await recovered.waitFor();
      await button(recovered, '查询回执').click(); await recovered.getByText('操作已应用').waitFor();
      await button(recovered, '确认回执').click(); await recovered.waitFor({ state: 'hidden' });
      assert.equal(Number((await database.admin.query('SELECT count(*) n FROM governance.operations WHERE actor_id=$1 AND operation_id=$2', [ownerA, roleOp1])).rows[0].n), 1);
    });
    await step('password recovery card displays the complete horizontal ID and shows the original receipt', async () => {
      await pageB.reload({ waitUntil: 'domcontentloaded' }); await button(pageB, '账号与设备').waitFor(); await openAccount(pageB);
      await auth(pageB, b.password, 'account-security');
      const form = block(pageB, '更改云账号密码');
      await form.getByLabel('新密码', { exact: true }).fill(b.nextPassword); await form.getByLabel('再次输入新密码').fill(b.nextPassword);
      passwordDrop = true; await button(form, '确认更改密码').click();
      await waitUntil(() => !!passwordDropped, 'password response dropped'); assert.equal(passwordDropped.status, 200); passwordOp = passwordDropped.operationId;
      await pageB.reload({ waitUntil: 'domcontentloaded' }); await login(pageB, b, b.nextPassword); await openAccount(pageB);
      const pending = panel(pageB).locator('.cloud-security-pending').filter({ hasText: passwordOp }); await pending.waitFor();
      await button(pending, '查询回执').click(); await pending.getByText('操作已应用').waitFor();
      await assertReadableIds(pending, 1);
      await pending.screenshot({ path: join(task, 'evidence', 's61-ui-password-receipt.png') });
      await button(pending, '确认收到回执').click(); await pending.waitFor({ state: 'hidden' });
      assert.equal(Number((await database.admin.query('SELECT count(*) n FROM governance.operations WHERE actor_id=$1 AND operation_id=$2', [ownerB, passwordOp])).rows[0].n), 1);
    });
    await step('layout verification has no uncaught browser errors', async () => { assert.deepEqual(browserErrors, []); });
  } else {
  await step('isolated users register and ordinary account sees only its own security view', async () => {
    assert.equal((await pageA.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' }))?.status(), 200);
    await register(pageA, a); await pageB.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' }); await register(pageB, b);
    ownerA = (await database.admin.query('SELECT id FROM identity.users WHERE email=$1', [a.email])).rows[0]?.id;
    ownerB = (await database.admin.query('SELECT id FROM identity.users WHERE email=$1', [b.email])).rows[0]?.id;
    assert.ok(ownerA && ownerB && ownerA !== ownerB);
    await openAccount(pageA);
    await panel(pageA).getByText('普通账号', { exact: true }).waitFor();
    assert.equal(await panel(pageA).getByRole('heading', { name: '平台管理员角色' }).count(), 0);
    assert.equal(await button(panel(pageA), '查看全部审计').count(), 0);
    await pageA.getByRole('heading', { name: '云端账号安全' }).scrollIntoViewIfNeeded();
    await pageA.screenshot({ path: join(task, 'evidence', 's61-ui-ordinary.png') });
  });
  await step('incorrect password is cleared and ordinary audit shows the denial', async () => {
    const form = block(pageA, '开启短时安全会话');
    await form.getByLabel('当前账号密码').fill(wrongPassword); await button(form, '核验并开启').click();
    await panel(pageA).getByRole('alert').filter({ hasText: '密码核验失败' }).waitFor();
    assert.equal(await form.getByLabel('当前账号密码').inputValue(), '');
    await button(panel(pageA), '查看本人审计').click();
    await panel(pageA).getByText('当前范围：本人').waitFor();
    await panel(pageA).getByText(/INVALID_CREDENTIALS/).waitFor();
    const rows = await database.admin.query("SELECT actor_id,subject_id FROM governance.audit WHERE reason='INVALID_CREDENTIALS'");
    assert.ok(rows.rows.some(row => row.actor_id === ownerA && row.subject_id === ownerA));
  });
  await step('account-security scope has fixed expiry and explicit close revokes its grant', async () => {
    await auth(pageA, a.password);
    const status = panel(pageA).locator('.cloud-security-status');
    assert.match(await status.innerText(), /固定到期.*剩余\s+\d+:\d{2}/);
    const active = (await database.admin.query("SELECT id,expires_at FROM governance.control_sessions WHERE owner_id=$1 AND scope='account-security' AND revoked_at IS NULL", [ownerA])).rows;
    assert.equal(active.length, 1); const duration = new Date(active[0].expires_at).getTime() - Date.now(); assert.ok(duration > 570000 && duration <= 600000);
    await button(panel(pageA), '关闭短时会话').click();
    await panel(pageA).getByText('未开启', { exact: true }).waitFor();
    await waitUntil(async () => !!(await database.admin.query('SELECT revoked_at FROM governance.control_sessions WHERE id=$1', [active[0].id])).rows[0]?.revoked_at, 'explicit close revocation');
  });
  await step('bootstrap synthetic administrator and grant then revoke the target role with confirmation', async () => {
    const bootstrap = (await database.admin.query('SELECT governance.operator_command($1,$2,$3,$4,$5) result', [ownerA, 'bootstrap-admin', null, '隔离 UI 验收', randomUUID()])).rows[0].result;
    assert.equal(bootstrap.status, 'APPLIED');
    await button(panel(pageA), '刷新').click(); await panel(pageA).getByText('平台管理员', { exact: true }).first().waitFor();
    await auth(pageA, a.password, 'platform-admin');
    assert.equal(await panel(pageA).getByLabel('新密码', { exact: true }).isDisabled(), true);
    await button(panel(pageA), '查看全部审计').click(); await panel(pageA).getByText('当前范围：全部账号').waitFor();
    await pageA.getByRole('heading', { name: '云端账号安全' }).scrollIntoViewIfNeeded();
    await pageA.screenshot({ path: join(task, 'evidence', 's61-ui-admin.png') });
    roleOp1 = await submitRole(pageA, ownerB, '隔离 UI 授予', true, 0);
    const pending1 = panel(pageA).locator('.cloud-security-pending').filter({ hasText: roleOp1 });
    await pending1.getByText('操作已应用').waitFor(); await button(pending1, '确认回执').click(); await pending1.waitFor({ state: 'hidden' });
    const granted = (await database.admin.query('SELECT active,revision FROM governance.role_grants WHERE owner_id=$1', [ownerB])).rows[0];
    assert.equal(granted.active, true); assert.equal(Number(granted.revision), 1);
    roleOp2 = await submitRole(pageA, ownerB, '隔离 UI 撤销', false, 1);
    const pending2 = panel(pageA).locator('.cloud-security-pending').filter({ hasText: roleOp2 });
    await pending2.getByText('操作已应用').waitFor(); await button(pending2, '确认回执').click(); await pending2.waitFor({ state: 'hidden' });
    const revoked = (await database.admin.query('SELECT active,revision FROM governance.role_grants WHERE owner_id=$1', [ownerB])).rows[0];
    assert.equal(revoked.active, false); assert.equal(Number(revoked.revision), 2);
    const history = block(pageA, '查询自己的操作回执');
    await history.getByLabel('操作编号').fill(roleOp1); await button(history, '查询回执').click();
    await history.getByText('操作已应用').waitFor(); assert.ok((await history.innerText()).includes(roleOp1));
  });
  await step('role response loss survives reload and original receipt confirms a single application', async () => {
    roleDrop = true; roleOp3 = await submitRole(pageA, ownerB, '隔离 UI 丢失响应', true, 2);
    await waitUntil(() => roleDropped?.operationId === roleOp3, 'role response dropped'); assert.equal(roleDropped.status, 200);
    await waitUntil(async () => !!(await databaseReceipt(ownerA, roleOp3)), 'role database receipt');
    await panel(pageA).getByText(/角色操作结果尚未确认/).waitFor();
    const pending = panel(pageA).locator('.cloud-security-pending').filter({ hasText: roleOp3 }); await pending.waitFor();
    await pending.scrollIntoViewIfNeeded(); await pageA.screenshot({ path: join(task, 'evidence', 's61-ui-role-pending.png') });
    await pageA.reload({ waitUntil: 'domcontentloaded' }); await button(pageA, '账号与设备').waitFor(); await openAccount(pageA);
    await auth(pageA, a.password, 'platform-admin');
    const recovered = panel(pageA).locator('.cloud-security-pending').filter({ hasText: roleOp3 }); await recovered.waitFor();
    await button(recovered, '查询回执').click(); await recovered.getByText('操作已应用').waitFor();
    await button(recovered, '确认回执').click(); await recovered.waitFor({ state: 'hidden' });
    const role = (await database.admin.query('SELECT active,revision FROM governance.role_grants WHERE owner_id=$1', [ownerB])).rows[0];
    assert.equal(role.active, true); assert.equal(Number(role.revision), 3);
    assert.equal(Number((await database.admin.query('SELECT count(*) n FROM governance.operations WHERE actor_id=$1 AND operation_id=$2', [ownerA, roleOp3])).rows[0].n), 1);
    assert.equal(Number((await database.admin.query("SELECT count(*) n FROM governance.audit WHERE actor_id=$1 AND operation_id=$2 AND action='ROLE_GRANTED'", [ownerA, roleOp3])).rows[0].n), 1);
    assert.equal(rolesSent.filter(row => row.operationId === roleOp3).length, 1);
  });
  await step('unmounting the panel closes the actual short session', async () => {
    const open = (await database.admin.query("SELECT id FROM governance.control_sessions WHERE owner_id=$1 AND scope='platform-admin' AND revoked_at IS NULL", [ownerA])).rows;
    assert.equal(open.length, 1);
    await button(pageA, '学习计划').click();
    await waitUntil(async () => !!(await database.admin.query('SELECT revoked_at FROM governance.control_sessions WHERE id=$1', [open[0].id])).rows[0]?.revoked_at, 'unmount revocation');
  });
  await step('lost password response is recovered after login with the new password', async () => {
    await pageB.reload({ waitUntil: 'domcontentloaded' }); await button(pageB, '账号与设备').waitFor(); await openAccount(pageB);
    await auth(pageB, b.password, 'account-security');
    const form = block(pageB, '更改云账号密码');
    await form.getByLabel('新密码', { exact: true }).fill(b.nextPassword);
    await form.getByLabel('再次输入新密码').fill(b.nextPassword);
    passwordDrop = true; currentAction = 'submit password and drop successful response';
    await button(form, '确认更改密码').click();
    await waitUntil(() => !!passwordDropped, 'password response dropped'); assert.equal(passwordDropped.status, 200); passwordOp = passwordDropped.operationId;
    await waitUntil(async () => !!(await databaseReceipt(ownerB, passwordOp)), 'password database receipt');
    await waitUntil(async () => (await form.getByLabel('新密码', { exact: true }).inputValue()) === '' && (await form.getByLabel('再次输入新密码').inputValue()) === '', 'password fields cleared');
    const metadata = await pageB.evaluate(id => {
      for (let i = 0; i < localStorage.length; i++) { const key = localStorage.key(i); if (key?.startsWith('duli-cloud-password-v1:') && key.endsWith(id)) return JSON.parse(localStorage.getItem(key)); }
      return null;
    }, passwordOp);
    assert.deepEqual(Object.keys(metadata).sort(), ['accountId', 'createdAt', 'operationId', 'origin']); assert.equal(metadata.accountId, ownerB);
    await pageB.reload({ waitUntil: 'domcontentloaded' }); await login(pageB, b, b.nextPassword); await openAccount(pageB);
    const pending = panel(pageB).locator('.cloud-security-pending').filter({ hasText: passwordOp }); await pending.waitFor();
    await button(pending, '查询回执').click(); await pending.getByText('操作已应用').waitFor();
    await pending.scrollIntoViewIfNeeded(); await pageB.screenshot({ path: join(task, 'evidence', 's61-ui-password-receipt.png') });
    await button(pending, '确认收到回执').click(); await pending.waitFor({ state: 'hidden' });
    assert.equal(Number((await database.admin.query('SELECT count(*) n FROM governance.operations WHERE actor_id=$1 AND operation_id=$2', [ownerB, passwordOp])).rows[0].n), 1);
    assert.equal(Number((await database.admin.query('SELECT credential_revision FROM governance.account_security WHERE owner_id=$1', [ownerB])).rows[0].credential_revision), 2);
  });
  await step('synthetic passwords and captured control tokens are absent from DOM text and browser storage', async () => {
    assert.ok(controlTokens.length >= 3);
    const inspectionA = await secretInspection(pageA, [...secrets, ...controlTokens]);
    const inspectionB = await secretInspection(pageB, [...secrets, ...controlTokens]);
    for (const inspection of [inspectionA, inspectionB]) {
      assert.equal(inspection.textLeak, false); assert.equal(inspection.localStorageLeak, false); assert.equal(inspection.indexedDBLeak, false);
    }
  });
  await step('browser pages have no uncaught errors', async () => { assert.deepEqual(browserErrors, []); });
  }
} catch (error) {
  const safe = String(error?.message ?? error).split('\n')[0].slice(0, 200);
  let detail = safe;
  for (const secret of [...secrets, ...controlTokens]) if (secret) detail = detail.split(secret).join('[redacted]');
  const location = String(error?.stack ?? '').split('\n').find(line => line.includes('server-s61-ui.mjs:'))?.trim();
  results.push({ name: currentStep, status: 'FAIL', action: currentAction, detail, ...(location ? { location } : {}) });
  console.error('FAIL ' + currentStep + ' (' + currentAction + '): ' + detail + (location ? ' ' + location : ''));
} finally {
  let cleanupFailure;
  try { if (contextA) await contextA.close(); } catch { cleanupFailure = 'browser context A'; }
  try { if (contextB) await contextB.close(); } catch { cleanupFailure = 'browser context B'; }
  try { if (browser) await browser.close(); } catch { cleanupFailure = 'browser'; }
  try { if (runtime) await runtime.close(); } catch { cleanupFailure = 'API runtime'; }
  try { if (database) await database.stop(); } catch { cleanupFailure = 'isolated PostgreSQL'; }
  if (cleanupFailure) results.push({ name: 'fixture shutdown', status: 'FAIL', detail: cleanupFailure });
  const status = results.length && results.every(item => item.status === 'PASS') ? 'PASS' : 'FAIL';
  await mkdir(join(task, 'evidence'), { recursive: true });
  await writeFile(evidence, JSON.stringify({ status, checkedAt: new Date().toISOString(), browser: 'Playwright Edge headless', database: 'isolated real PostgreSQL',
    fixturePreserved: true, credentialsRetainedInEvidence: false, browserErrors, results }, null, 2));
  console.log(`S61 UI ${status}: ${results.filter(item => item.status === 'PASS').length}/${results.length} checks`);
  if (status !== 'PASS') process.exitCode = 1;
}
