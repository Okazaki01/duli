// Isolated real PostgreSQL + real Web UI. All accounts and metadata are synthetic.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const task = resolve('work/tasks/duli-server-s63-20261110');
const fixture = join(task, 'tmp', 's63-ui-pg-' + randomUUID());
const evidence = join(task, 'evidence', 's63-ui-results.json');
const { createApplication } = createRequire(import.meta.url)(join(task, 'tmp/api-build/services/api/src/main.js'));
const results = [], errors = [], sent = [], dropped = [], secrets = [];
let database, runtime, browser, ownerContext, adminContext, ownerPage, adminPage;
let origin, generation = randomUUID(), active = 'setup', action = 'setup', dropKind = '';

async function step(name, fn) { active = action = name; await fn(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise(done => setTimeout(done, 100)); }
  throw Error(label + ' timed out');
}
async function call(path, { user, token, method = 'GET', body } = {}) {
  const response = await fetch(origin + '/api/v1' + path, { method, headers: { Origin: origin,
    ...(body ? { 'Content-Type': 'application/json' } : {}), ...(user ? { Cookie: user.cookie, 'X-CSRF-Token': user.csrf, 'X-Account-Id': user.id, 'X-Duli-Generation': generation } : {}),
    ...(token ? { 'X-Duli-Control-Token': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, data: await response.json().catch(() => null), cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
function expect(response, status) { assert.equal(response.status, status, 'unexpected API status'); return response.data; }
async function register(label) {
  const input = { displayName: label, email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  secrets.push(input.password);
  const response = await call('/auth/register', { method: 'POST', body: input }), result = expect(response, 201);
  return { id: result.user.id, cookie: response.cookie, csrf: result.csrfToken, input };
}
async function command(user, body, token) { return expect(await call('/feedback/commands', { user, token, method: 'POST', body }), 200); }
async function projectionState(user, id) { return expect(await call('/feedback/tickets/' + id + '/projection', { user }), 200); }
const content = title => ({ title, description: '隔离 UI 验收使用的合成反馈正文，不包含真实用户内容。', steps: '打开合成步骤。', expected: '看到合成预期。', actual: '看到合成结果。' });
function snapshot(source) {
  const proposalId = randomUUID();
  return { source, localTicket: { id: source.ticketId, revision: 2, status: 'open' },
    approval: { id: proposalId, revision: 3, decision: 'approved', ticketRevision: 1, contentHash: 'a'.repeat(64),
      verification: { result: 'passed', version: '用户核验-0.88', at: '2026-01-02T03:04:05.000Z', source: 'user-recorded' } },
    delivery: { id: randomUUID(), revision: 2, status: 'active', proposalId, proposalRevision: 3, ticketRevision: 1,
      contentHash: 'a'.repeat(64), factsHash: 'b'.repeat(64), kind: 'json', runId: randomUUID(), beforeHash: 'c'.repeat(64),
      afterHash: 'd'.repeat(64), evidenceStatus: 'current', targetVersion: '目标-9.8.7', adoption: 'user-adopted' },
    runtime: { version: '实际-0.41.0', packaged: true, edition: 'desktop', startedAt: '2026-01-03T04:05:06.000Z' },
    observationHash: 'e'.repeat(64), observedAt: '2026-01-04T05:06:07.000Z', publication: 'gated' };
}
async function seed(user, title, evidenceStatus = 'current') {
  const id = randomUUID(), source = { ticketId: randomUUID(), revision: 1 }, value = snapshot(source);
  value.delivery.evidenceStatus = evidenceStatus;
  const created = await command(user, { kind: 'create', operationId: randomUUID(), ticketId: id, content: content(title), source,
    policyVersion: 'feedback-text-v1', confirmSelectedText: true }); assert.equal(created.status, 'APPLIED');
  const published = await command(user, { kind: 'publish-projection', operationId: randomUUID(), ticketId: id, expectedRevision: 0,
    expectedContentRevision: 1, snapshot: value, policyVersion: 'feedback-projection-v1', confirmMetadata: true });
  assert.equal(published.status, 'APPLIED'); return { id, source, snapshot: value, title };
}
const button = (root, name) => root.getByRole('button', { name, exact: true });
const panel = page => page.locator('.cloud-feedback');
const list = page => panel(page).locator('.cloud-feedback-list');
const detail = page => panel(page).locator('.cloud-feedback-detail');
const projection = page => detail(page).locator('.feedback-projection');
const recovery = page => panel(page).locator('.cloud-feedback-recovery');
const form = page => panel(page).locator('.cloud-feedback-form');
const textPreview = page => panel(page).locator('.cloud-feedback-preview').filter({ hasText: '请核对本次提交的完整文字' });
async function login(page, input) {
  action = 'log in to real Web';
  await page.getByRole('heading', { name: '继续你的学习旅程' }).waitFor();
  await page.getByLabel('邮箱', { exact: true }).fill(input.email); await page.getByLabel('密码', { exact: true }).fill(input.password);
  await button(page, '登录').click(); await button(page, '学习计划').waitFor();
}
async function openAccount(page) { action = 'open account feedback'; await button(page, '账号与设备').click(); await page.getByRole('heading', { name: '云端文字反馈' }).waitFor(); }
async function select(page, title) { action = 'open feedback ' + title; await list(page).locator('button').filter({ hasText: title }).click();
  await detail(page).getByRole('heading', { name: title, exact: true }).waitFor(); await projection(page).getByText('已有上报快照', { exact: false }).waitFor(); }
async function receive(page) {
  action = 'inspect and acknowledge original receipt'; await recovery(page).getByText('已应用', { exact: true }).waitFor();
  await button(recovery(page), '已收到回执').click(); await recovery(page).waitFor({ state: 'hidden' });
}
async function observe(page, actor) {
  await page.addInitScript(() => {
    const NativeURL = window.URL; window.__s63Paths = [];
    window.URL = new Proxy(NativeURL, { construct(target, args, newTarget) {
      if (typeof args[0] === 'string' && args[0].includes('/account/feedback/')) window.__s63Paths.push(args[0]);
      return Reflect.construct(target, args, newTarget);
    } });
  });
  page.on('dialog', dialog => void dialog.accept());
  page.on('pageerror', error => errors.push({ actor, type: error.name }));
  await page.route('**/api/v1/feedback/commands', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const command = route.request().postDataJSON(); sent.push({ actor, command });
    if (command.kind !== dropKind) return route.continue();
    dropKind = ''; const response = await route.fetch(), value = await response.json().catch(() => null);
    dropped.push({ kind: command.kind, operationId: command.operationId, ticketId: command.ticketId, http: response.status(), status: value?.status });
    await route.abort('failed');
  });
}
async function row(page, name) {
  return projection(page).locator('dl > div').filter({ has: page.locator('dt').getByText(name, { exact: true }) }).first().locator('dd').innerText();
}
async function assertReadable(page) {
  const result = await projection(page).evaluate(root => ({
    lists: [...root.querySelectorAll('dl')].filter(dl => dl.getClientRects().length).map(dl => getComputedStyle(dl).gridTemplateColumns),
    overflow: [...root.querySelectorAll('dd')].filter(dd => dd.getClientRects().length && dd.scrollWidth > dd.clientWidth + 1).length,
    hashes: [...root.querySelectorAll('code')].filter(node => node.getClientRects().length && (node.textContent?.length ?? 0) >= 36).length,
    width: root.getBoundingClientRect().width,
  }));
  assert.ok(result.lists.length >= 2 && result.lists.every(columns => columns.trim().split(/\s+/).length === 1), 'each definition list must use one column');
  assert.equal(result.overflow, 0, 'metadata must wrap within values'); assert.ok(result.hashes >= 7, 'visible long identifiers');
  assert.ok(result.width > 150, 'panel should remain usable');
}
async function fillText(page, value) {
  for (const [label, key] of [['问题标题','title'],['问题描述','description'],['复现步骤','steps'],['预期结果','expected'],['实际结果','actual']]) await form(page).getByLabel(label).fill(value[key]);
}
async function submitText(page) {
  await button(form(page), '预览完整文字').click(); await textPreview(page).waitFor();
  await textPreview(page).getByLabel('我已核对以上全部文字，同意按上述用途和保留规则提交。').check();
  await button(textPreview(page), '确认提交文字').click();
}

try {
  await mkdir(join(task, 'evidence'), { recursive: true }); await mkdir(fixture, { recursive: true });
  database = await startDatabase({ directory: fixture });
  const port = await freePort(); origin = 'http://127.0.0.1:' + port; const generationFile = join(fixture, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '',
    DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 's63-ui-isolated', DULI_SYNC_GENERATION_FILE: generationFile, WEB_DIRECTORY: join(task, 'tmp', 'web-public') });
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  const owner = await register('投影验收本人'), admin = await register('投影验收管理员');
  const boot = (await database.admin.query('SELECT governance.operator_command($1,$2,NULL,$3,$4) result', [admin.id, 'bootstrap-admin', '隔离投影 UI 验收', randomUUID()])).rows[0].result;
  assert.equal(boot.status, 'APPLIED');
  const adminGrant = expect(await call('/governance/reauth', { user: admin, method: 'POST', body: { password: admin.input.password, scope: 'platform-admin' } }), 200).token;
  const main = await seed(owner, '合成投影：展示与恢复'), reopen = await seed(owner, '合成投影：反馈重开'), withdraw = await seed(owner, '合成投影：反馈撤回');
  const changed = await seed(owner, '合成投影：证据已变化', 'changed'), unavailable = await seed(owner, '合成投影：证据不可用', 'unavailable');
  const resolved = await command(admin, { kind: 'process', operationId: randomUUID(), ticketId: reopen.id, expectedRevision: 1,
    status: 'resolved', reply: '隔离验收处理回复。' }, adminGrant); assert.equal(resolved.status, 'APPLIED');
  await database.admin.query("INSERT INTO feedback.projection_events(ticket_id,revision,kind) SELECT $1,1,'SYNTHETIC_PAGE' FROM generate_series(1,55)", [main.id]);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  ownerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); adminContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  ownerPage = await ownerContext.newPage(); adminPage = await adminContext.newPage();
  ownerPage.setDefaultTimeout(15000); adminPage.setDefaultTimeout(15000); await observe(ownerPage, 'owner'); await observe(adminPage, 'admin');

  await step('owner sees independent reported snapshot fields and Web has no local capture control', async () => {
    assert.equal((await ownerPage.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' }))?.status(), 200);
    await login(ownerPage, owner.input); await openAccount(ownerPage); await select(ownerPage, main.title);
    assert.match(await row(ownerPage, '上报性质'), /本人确认的设备快照/);
    assert.match(await row(ownerPage, '批准决定'), /已批准/); assert.match(await row(ownerPage, '用户人工验证'), /通过.*用户核验-0\.88/);
    assert.match(await row(ownerPage, '采样时交付证据'), /一致.*current/); assert.match(await row(ownerPage, '用户采用'), /用户已采用/);
    assert.equal(await row(ownerPage, '标注目标版本'), '目标-9.8.7'); assert.match(await row(ownerPage, '实际运行版本'), /实际-0\.41\.0/);
    assert.notEqual(await row(ownerPage, '设备采样时间'), await row(ownerPage, '服务端接收时间'));
    assert.match(await row(ownerPage, '本机当前核对'), /尚未核对/); assert.match(await row(ownerPage, '发布状态'), /受控.*gated/);
    assert.equal(await projection(ownerPage).getByLabel('选择本机批准记录').count(), 0);
    assert.equal(await button(projection(ownerPage), '预览所选元数据').count(), 0);
    const paths = await ownerPage.evaluate(() => window.__s63Paths);
    assert.ok(paths.some(path => path.includes('/projection-options?')), 'Web checked its local capability');
    assert.equal(paths.some(path => path.includes('/projection-preview?')), false);
    await projection(ownerPage).locator('summary').filter({ hasText: '查看完整上报元数据' }).click();
    await assertReadable(ownerPage); await projection(ownerPage).screenshot({ path: join(task, 'evidence', 's63-ui-owner.png') });
    await ownerPage.setViewportSize({ width: 480, height: 950 }); await assertReadable(ownerPage);
    await projection(ownerPage).screenshot({ path: join(task, 'evidence', 's63-ui-owner-narrow.png') });
    await ownerPage.setViewportSize({ width: 1440, height: 1000 });
  });
  await step('reported current, changed and unavailable evidence remain distinct', async () => {
    await select(ownerPage, changed.title); assert.match(await row(ownerPage, '采样时交付证据'), /已变化.*changed/);
    await select(ownerPage, unavailable.title); assert.match(await row(ownerPage, '采样时交付证据'), /不可用.*unavailable/);
    await select(ownerPage, main.title); assert.match(await row(ownerPage, '采样时交付证据'), /一致.*current/);
  });
  await step('administrator sees another owner read-only without local enumeration', async () => {
    await adminPage.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' }); await login(adminPage, admin.input); await openAccount(adminPage);
    const area = panel(adminPage).locator('.cloud-feedback-admin'); await area.getByLabel('账号密码').fill(admin.input.password);
    await button(area, '开启 10 分钟处理授权').click(); await area.getByText(/管理授权至/).waitFor();
    await button(area, '查看全平台反馈').click(); await panel(adminPage).getByRole('heading', { name: '全平台反馈' }).waitFor();
    const before = await adminPage.evaluate(() => window.__s63Paths.length); await select(adminPage, main.title);
    await projection(adminPage).getByText('此反馈属于其他账号，仅可查看上报内容。').waitFor();
    for (const name of ['撤回投影', '标记投影已阅', '预览所选元数据']) assert.equal(await button(projection(adminPage), name).count(), 0);
    const paths = await adminPage.evaluate(start => window.__s63Paths.slice(start), before);
    assert.ok(paths.some(path => path.includes('/projection-state?'))); assert.equal(paths.some(path => path.includes('/projection-options?')), false);
    await projection(adminPage).screenshot({ path: join(task, 'evidence', 's63-ui-admin.png') });
  });
  await step('projection acknowledgement remains separate and shared pending blocks feedback writes', async () => {
    const before = (await database.admin.query('SELECT seen_revision,revision FROM feedback.tickets WHERE id=$1', [main.id])).rows[0];
    await button(projection(ownerPage), '标记投影已阅').click(); await recovery(ownerPage).getByText('已应用', { exact: true }).waitFor();
    assert.equal(await button(panel(ownerPage), '新建文字反馈').isDisabled(), true);
    assert.equal(await button(projection(ownerPage), '撤回投影').isDisabled(), true);
    const after = (await database.admin.query('SELECT t.seen_revision,t.revision,p.seen_revision AS projection_seen,p.revision AS projection_revision,p.snapshot FROM feedback.tickets t JOIN feedback.projections p ON p.ticket_id=t.id WHERE t.id=$1', [main.id])).rows[0];
    assert.equal(after.seen_revision, before.seen_revision); assert.equal(after.revision, before.revision);
    assert.equal(after.projection_seen, after.projection_revision); assert.equal(after.snapshot.delivery.adoption, 'user-adopted');
    await receive(ownerPage);
  });
  await step('feedback pending blocks projection transition', async () => {
    await button(panel(ownerPage), '新建文字反馈').click(); await fillText(ownerPage, content('合成独立反馈待回执')); await submitText(ownerPage);
    await recovery(ownerPage).getByText('已应用', { exact: true }).waitFor();
    assert.equal(await button(projection(ownerPage), '撤回投影').isDisabled(), true); await receive(ownerPage);
  });
  await step('lost projection withdrawal survives reload and recovers its single receipt', async () => {
    await until(async () => await button(projection(ownerPage), '撤回投影').isEnabled(), 'projection action');
    dropKind = 'withdraw-projection'; await button(projection(ownerPage), '撤回投影').click();
    await until(() => dropped.some(item => item.kind === 'withdraw-projection'), 'withdrawal response loss');
    const loss = dropped.find(item => item.kind === 'withdraw-projection'); assert.equal(loss.http, 200); assert.equal(loss.status, 'APPLIED');
    await recovery(ownerPage).getByRole('heading', { name: '原请求待核对' }).waitFor();
    assert.equal(await button(panel(ownerPage), '新建文字反馈').isDisabled(), true);
    await ownerPage.reload({ waitUntil: 'domcontentloaded' }); await button(ownerPage, '账号与设备').waitFor(); await openAccount(ownerPage);
    await recovery(ownerPage).getByRole('heading', { name: '原请求待核对' }).waitFor();
    await button(recovery(ownerPage), '查询原请求结果').click(); await recovery(ownerPage).getByText('已应用', { exact: true }).waitFor();
    assert.equal(sent.filter(item => item.command.operationId === loss.operationId).length, 1);
    assert.equal(Number((await database.admin.query('SELECT count(*) n FROM feedback.operations WHERE actor_id=$1 AND operation_id=$2', [owner.id, loss.operationId])).rows[0].n), 1);
    await receive(ownerPage); const state = await projectionState(owner, main.id); assert.equal(state.status, 'projection-withdrawn'); assert.equal(state.snapshot, null);
  });
  await step('feedback reopen clears the previous projection snapshot', async () => {
    await select(ownerPage, reopen.title); await button(detail(ownerPage), '重开并重新预览文字').click();
    await fillText(ownerPage, content('合成投影：已重新打开')); await submitText(ownerPage); await receive(ownerPage);
    const state = await projectionState(owner, reopen.id); assert.equal(state.status, 'scope-changed'); assert.equal(state.snapshot, null); assert.equal(state.contentRevision, 2);
    await list(ownerPage).locator('button').filter({ hasText: '合成投影：已重新打开' }).click();
    await projection(ownerPage).getByText('反馈范围已变化，投影已清除', { exact: false }).waitFor();
  });
  await step('feedback withdrawal clears the previous projection snapshot', async () => {
    await select(ownerPage, withdraw.title); await button(detail(ownerPage), '撤回并清除在线正文').click(); await receive(ownerPage);
    const state = await projectionState(owner, withdraw.id); assert.equal(state.status, 'scope-changed'); assert.equal(state.snapshot, null);
    assert.equal((await database.admin.query('SELECT snapshot IS NULL cleared FROM feedback.projections WHERE ticket_id=$1', [withdraw.id])).rows[0].cleared, true);
  });
  await step('projection event pages are navigable in the actual Web interface', async () => {
    await list(ownerPage).locator('button').filter({ hasText: main.title }).click();
    const events = projection(ownerPage).locator('.cloud-feedback-events'); await events.waitFor();
    await events.locator('summary').click();
    await until(async () => await events.locator('article').count() === 50, 'first projection event page');
    await button(events, '加载更早投影记录').click(); await until(async () => await events.locator('article').count() > 55, 'second projection event page');
  });
  await step('no browser errors or synthetic credentials are visible', async () => {
    assert.deepEqual(errors, []); for (const page of [ownerPage, adminPage]) { const text = await page.locator('body').innerText();
      for (const secret of secrets) assert.equal(text.includes(secret), false); }
  });
} catch (error) {
  let safe = String(error?.message ?? error).split('\n')[0].slice(0, 250); for (const secret of secrets) safe = safe.split(secret).join('[redacted]');
  const location = String(error?.stack ?? '').split('\n').find(line => line.includes('server-s63-ui.mjs:'))?.trim();
  results.push({ name: active, status: 'FAIL', action, detail: safe, ...(location ? { location } : {}) });
  console.error('FAIL ' + active + ' (' + action + '): ' + safe + (location ? ' ' + location : ''));
  try { if (ownerPage && !ownerPage.isClosed()) await ownerPage.screenshot({ path: join(task, 'evidence', 's63-ui-failure.png') }); } catch {}
} finally {
  let shutdown;
  try { await ownerContext?.close(); } catch { shutdown = 'owner context'; }
  try { await adminContext?.close(); } catch { shutdown = 'admin context'; }
  try { await browser?.close(); } catch { shutdown = 'browser'; }
  try { await runtime?.close(); } catch { shutdown = 'API runtime'; }
  try { await database?.stop(); } catch { shutdown = 'isolated PostgreSQL'; }
  if (shutdown) results.push({ name: 'fixture shutdown', status: 'FAIL', detail: shutdown });
  const status = results.length && results.every(item => item.status === 'PASS') ? 'PASS' : 'FAIL';
  await mkdir(join(task, 'evidence'), { recursive: true });
  await writeFile(evidence, JSON.stringify({ status, checkedAt: new Date().toISOString(), browser: 'Playwright Edge headless', database: 'isolated real PostgreSQL',
    fixture, fixturePreserved: true, credentialsRetainedInEvidence: false, browserErrors: errors, results }, null, 2));
  console.log(`S63 UI ${status}: ${results.filter(item => item.status === 'PASS').length}/${results.length} checks`); if (status !== 'PASS') process.exitCode = 1;
}
