// Isolated real PostgreSQL and Edge acceptance. All accounts and feedback below are synthetic.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const task = resolve('work/tasks/duli-server-s62-20261110');
const fixture = join(task, 'tmp', 's62-ui-pg-' + randomUUID());
const build = join(task, 'tmp', 'api-build');
const evidence = join(task, 'evidence', 's62-ui-results.json');
const require = createRequire(import.meta.url);
const { createApplication } = require(join(build, 'services/api/src/main.js'));
const results = [], browserErrors = [], sent = [], drops = [], secrets = [];
let database, runtime, browser, contextA, contextB, pageA, pageB;
let currentStep = 'setup', currentAction = 'setup';
let dropKind = '';

async function step(name, work) {
  currentStep = name; currentAction = name;
  await work(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name);
}
async function waitUntil(check, description, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { if (await check()) return; } catch {} await new Promise(done => setTimeout(done, 100)); }
  throw Error(description + ' timed out');
}
const button = (root, name) => root.getByRole('button', { name, exact: true });
const panel = page => page.locator('.cloud-feedback');
const recovery = page => panel(page).locator('.cloud-feedback-recovery');
const list = page => panel(page).locator('.cloud-feedback-list');
const detail = page => panel(page).locator('.cloud-feedback-detail');
const form = page => panel(page).locator('.cloud-feedback-form');
const preview = page => panel(page).locator('.cloud-feedback-preview');
async function openAccount(page) {
  currentAction = 'open feedback panel';
  await button(page, '账号与设备').click();
  await page.getByRole('heading', { name: '云端文字反馈' }).waitFor();
  await waitUntil(async () => await button(panel(page), '新建文字反馈').isEnabled(), 'feedback state');
}
async function register(page, user) {
  currentAction = 'register synthetic account';
  await page.getByRole('heading', { name: '继续你的学习旅程' }).waitFor();
  await button(page, '创建新账号').click();
  await page.getByLabel('称呼', { exact: true }).fill(user.label);
  await page.getByLabel('邮箱', { exact: true }).fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  await button(page, '创建账号').click();
  await button(page, '学习计划').waitFor();
}
async function login(page, user) {
  currentAction = 'login synthetic account';
  await page.getByRole('heading', { name: '继续你的学习旅程' }).waitFor();
  if (await button(page, '已有账号，返回登录').count()) await button(page, '已有账号，返回登录').click();
  await page.getByLabel('邮箱', { exact: true }).fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  await button(page, '登录').click(); await button(page, '学习计划').waitFor();
}
async function observe(page, actor) {
  page.on('dialog', dialog => void dialog.accept());
  page.on('pageerror', error => browserErrors.push({ actor, type: error.name }));
  await page.route('**/api/v1/feedback/commands', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const command = route.request().postDataJSON();
    sent.push({ actor, command });
    if (dropKind !== command.kind) return route.continue();
    dropKind = '';
    const response = await route.fetch();
    const result = await response.json().catch(() => null);
    drops.push({ actor, kind: command.kind, operationId: command.operationId, ticketId: command.ticketId, status: response.status(), resultStatus: result?.status, code: result?.code });
    await route.abort('failed');
  });
}
async function fillDraft(page, value) {
  await form(page).getByLabel('问题标题').fill(value.title);
  await form(page).getByLabel('问题描述').fill(value.description);
  await form(page).getByLabel('复现步骤').fill(value.steps);
  await form(page).getByLabel('预期结果').fill(value.expected);
  await form(page).getByLabel('实际结果').fill(value.actual);
}
async function makePreview(page, value) {
  currentAction = 'preview full chosen feedback';
  await button(form(page), '预览完整文字').click(); await preview(page).waitFor();
  const text = await preview(page).innerText();
  for (const field of Object.values(value)) assert.ok(text.includes(field), 'preview must display every selected field');
  assert.equal(await button(preview(page), '确认提交文字').isDisabled(), true);
}
async function confirmPreview(page) {
  currentAction = 'consent and submit preview';
  await preview(page).getByLabel('我已核对以上全部文字，同意按上述用途和保留规则提交。').check();
  await button(preview(page), '确认提交文字').click();
}
async function receive(page) {
  currentAction = 'inspect and receive feedback receipt';
  await recovery(page).getByRole('heading', { name: '操作回执待确认' }).waitFor();
  await recovery(page).getByText('已应用', { exact: true }).waitFor();
  assert.equal(await button(panel(page), '新建文字反馈').isDisabled(), true);
  await button(recovery(page), '已收到回执').click();
  await recovery(page).waitFor({ state: 'hidden' });
}
async function selectTitle(page, title) {
  currentAction = 'open feedback detail';
  const row = list(page).locator('button').filter({ hasText: title });
  await row.waitFor(); await row.click();
  await detail(page).getByRole('heading', { name: title, exact: true }).waitFor();
}
async function reloadAccount(page) {
  currentAction = 'reload browser and reopen account';
  await page.reload({ waitUntil: 'domcontentloaded' }); await button(page, '账号与设备').waitFor();
  await button(page, '账号与设备').click();
  await page.getByRole('heading', { name: '云端文字反馈' }).waitFor();
  await recovery(page).waitFor();
}
async function assertLayout(card) {
  const layout = await card.evaluate(root => {
    const dl = root.querySelector(':scope > dl');
    const items = Array.from(root.querySelectorAll('dl > div')).map(item => {
      const dt = item.querySelector('dt')?.getBoundingClientRect(), dd = item.querySelector('dd')?.getBoundingClientRect();
      return dt && dd ? { dtRight: dt.right, ddLeft: dd.left, ddWidth: dd.width, ddHeight: dd.height } : null;
    });
    const ids = Array.from(root.querySelectorAll('code')).filter(code => /^[a-f0-9-]{36}$/i.test(code.textContent ?? '')).map(code => {
      const box = code.getBoundingClientRect(); return { width: box.width, height: box.height };
    });
    return { columns: dl ? getComputedStyle(dl).gridTemplateColumns : '', items, ids };
  });
  assert.equal(layout.columns.trim().split(/\s+/).length, 1, 'outer dl must use one grid column');
  assert.ok(layout.items.length >= 5 && layout.items.every(item => item && item.ddWidth > 150 && item.ddLeft >= item.dtRight - 1), 'labels and values must have usable nonoverlapping space');
  assert.ok(layout.ids.length >= 2 && layout.ids.every(id => id.width >= 150 && id.height <= 45), 'UUIDs must remain readable');
}

try {
  await mkdir(join(task, 'evidence'), { recursive: true });
  database = await startDatabase({ directory: fixture });
  const port = await freePort(), origin = 'http://127.0.0.1:' + port, generation = randomUUID();
  const generationFile = join(fixture, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '',
    DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 's62-ui-isolated', DULI_SYNC_GENERATION_FILE: generationFile, WEB_DIRECTORY: join(task, 'tmp', 'web-public') });
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  contextA = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  contextB = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  pageA = await contextA.newPage(); pageB = await contextB.newPage();
  pageA.setDefaultTimeout(15000); pageB.setDefaultTimeout(15000); await observe(pageA, 'owner'); await observe(pageB, 'admin');
  const a = { label: '反馈测试甲', email: randomUUID() + '@example.test', password: 'Synthetic-A-' + randomUUID() };
  const b = { label: '反馈测试乙', email: randomUUID() + '@example.test', password: 'Synthetic-B-' + randomUUID() };
  secrets.push(a.password, b.password);
  const original = { title: '合成反馈：课程进度显示', description: '这是隔离验收中用于测试的课程进度描述。', steps: '打开课程页，然后切换章节。', expected: '显示所选章节的进度。', actual: '页面仍显示上一章节的进度。' };
  const reopened = { title: '合成反馈：重新核对进度', description: '重新打开后明确填写的隔离验收反馈描述。', steps: '重新进入课程并切换章节。', expected: '显示本次所选章节。', actual: '进度仍未按预期更新。' };
  const reply = '隔离验收处理回复：已记录问题并完成本轮排查。';
  let ownerA, ownerB, ticketId, createOperation, withdrawOperation;

  await step('synthetic users register, sign out and log in; feedback starts empty', async () => {
    assert.equal((await pageA.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' }))?.status(), 200);
    await register(pageA, a); await openAccount(pageA);
    await panel(pageA).getByText('还没有云端反馈。').waitFor();
    await button(pageA, '退出账号').click(); await login(pageA, a); await openAccount(pageA);
    await pageB.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' }); await register(pageB, b);
    ownerA = (await database.admin.query('SELECT id FROM identity.users WHERE email=$1', [a.email])).rows[0]?.id;
    ownerB = (await database.admin.query('SELECT id FROM identity.users WHERE email=$1', [b.email])).rows[0]?.id;
    assert.ok(ownerA && ownerB && ownerA !== ownerB);
    const boot = (await database.admin.query('SELECT governance.operator_command($1,$2,$3,$4,$5) result', [ownerB, 'bootstrap-admin', null, '隔离反馈 UI 验收', randomUUID()])).rows[0].result;
    assert.equal(boot.status, 'APPLIED'); await openAccount(pageB);
    await panel(pageB).getByText('还没有云端反馈。').waitFor();
  });
  await step('ten revisions preview all fields without sending; explicit consent gates create', async () => {
    await button(panel(pageA), '新建文字反馈').click(); await fillDraft(pageA, original);
    for (let round = 0; round < 10; round++) {
      await makePreview(pageA, original); assert.equal(sent.length, 0);
      await button(preview(pageA), '返回修改').click(); await form(pageA).waitFor();
    }
    await makePreview(pageA, original); assert.equal(sent.length, 0);
    await preview(pageA).screenshot({ path: join(task, 'evidence', 's62-ui-preview.png') });
    dropKind = 'create'; await confirmPreview(pageA);
    await waitUntil(() => drops.some(item => item.kind === 'create'), 'successful create response dropped');
    const dropped = drops.find(item => item.kind === 'create'); assert.equal(dropped.status, 200);
    ticketId = dropped.ticketId; createOperation = dropped.operationId;
    assert.deepEqual(sent.find(item => item.command.operationId === createOperation).command.content, original);
    await recovery(pageA).getByRole('heading', { name: '原请求待核对' }).waitFor();
    assert.equal(await button(panel(pageA), '新建文字反馈').isDisabled(), true);
    assert.equal(await recovery(pageA).locator('details').first().getAttribute('open'), null);
    await recovery(pageA).locator('summary').first().click(); await assertLayout(recovery(pageA));
    await recovery(pageA).screenshot({ path: join(task, 'evidence', 's62-ui-pending.png') });
  });
  await step('lost create survives reload and retrieves its original receipt without another ticket', async () => {
    assert.equal(Number((await database.admin.query('SELECT count(*) n FROM feedback.tickets WHERE owner_id=$1', [ownerA])).rows[0].n), 1);
    await reloadAccount(pageA); await recovery(pageA).getByRole('heading', { name: '原请求待核对' }).waitFor();
    await button(recovery(pageA), '查询原请求结果').click(); await recovery(pageA).getByText('已应用', { exact: true }).waitFor();
    assert.equal(sent.filter(item => item.command.operationId === createOperation).length, 1);
    assert.equal(Number((await database.admin.query('SELECT count(*) n FROM feedback.operations WHERE actor_id=$1 AND operation_id=$2', [ownerA, createOperation])).rows[0].n), 1);
    assert.equal(Number((await database.admin.query('SELECT count(*) n FROM feedback.tickets WHERE owner_id=$1', [ownerA])).rows[0].n), 1);
    await receive(pageA); await selectTitle(pageA, original.title);
    assert.ok((await detail(pageA).innerText()).includes(original.description));
    await detail(pageA).getByText(/提交 · 待处理/).waitFor();
  });
  await step('a different account cannot list or directly read the owners feedback', async () => {
    assert.equal(await list(pageB).getByText(original.title).count(), 0);
    const response = await contextB.request.get(origin + '/api/v1/feedback/tickets/' + ticketId, { headers: { 'X-Account-Id': ownerB } });
    assert.equal(response.status(), 404); assert.equal((await response.text()).includes(original.description), false);
  });
  await step('administrator explicitly authorizes all-platform view and resolves with a reply', async () => {
    const admin = panel(pageB).locator('.cloud-feedback-admin'); await admin.waitFor();
    assert.equal(await button(admin, '查看全平台反馈').isDisabled(), true);
    await admin.getByLabel('账号密码').fill(b.password); await button(admin, '开启 10 分钟处理授权').click();
    await admin.getByText(/管理授权至/).waitFor();
    assert.equal(await admin.locator('input[type=password]').count(), 0);
    await button(admin, '查看全平台反馈').click(); await panel(pageB).getByRole('heading', { name: '全平台反馈' }).waitFor();
    await selectTitle(pageB, original.title);
    const processing = detail(pageB).locator('.cloud-feedback-process');
    await processing.getByLabel('状态').selectOption('resolved'); await processing.getByLabel('文字回复').fill(reply);
    await button(processing, '提交处理状态与回复').click(); await receive(pageB);
    const record = (await database.admin.query('SELECT status,reply,revision FROM feedback.tickets WHERE id=$1', [ticketId])).rows[0];
    assert.equal(record.status, 'resolved'); assert.equal(record.reply, reply); assert.equal(Number(record.revision), 2);
    await detail(pageB).screenshot({ path: join(task, 'evidence', 's62-ui-admin-detail.png') });
  });
  await step('owner sees the response and separately marks the processing state as read', async () => {
    await button(panel(pageA), '刷新').click(); await selectTitle(pageA, original.title);
    await detail(pageA).getByText(reply, { exact: true }).waitFor();
    await button(detail(pageA), '标记处理状态已阅').click(); await receive(pageA);
    const record = (await database.admin.query('SELECT seen_revision,revision FROM feedback.tickets WHERE id=$1', [ticketId])).rows[0];
    assert.equal(Number(record.seen_revision), Number(record.revision));
    assert.equal(await button(detail(pageA), '标记处理状态已阅').isDisabled(), true);
  });
  await step('lost withdrawal recovers once, clears online text and requires new preview for reopening', async () => {
    dropKind = 'withdraw'; await button(detail(pageA), '撤回并清除在线正文').click();
    await waitUntil(() => drops.some(item => item.kind === 'withdraw'), 'successful withdrawal response dropped');
    const dropped = drops.find(item => item.kind === 'withdraw'); assert.equal(dropped.status, 200); withdrawOperation = dropped.operationId;
    await recovery(pageA).getByRole('heading', { name: '原请求待核对' }).waitFor(); await reloadAccount(pageA);
    await button(recovery(pageA), '查询原请求结果').click(); await recovery(pageA).getByText('已应用', { exact: true }).waitFor(); await receive(pageA);
    assert.equal(sent.filter(item => item.command.operationId === withdrawOperation).length, 1);
    const record = (await database.admin.query('SELECT status,content,source,reply FROM feedback.tickets WHERE id=$1', [ticketId])).rows[0];
    assert.deepEqual(record, { status: 'withdrawn', content: null, source: null, reply: null });
    await list(pageA).getByText('已撤回的反馈').click();
    await detail(pageA).getByText('当前在线正文已清除或已过期。').waitFor();
    assert.equal((await detail(pageA).innerText()).includes(reply), false);
    await button(detail(pageA), '重开并重新预览文字').click();
    assert.equal(await form(pageA).getByLabel('问题标题').inputValue(), '');
    assert.equal(await form(pageA).getByLabel('问题描述').inputValue(), '');
    await fillDraft(pageA, reopened); const count = sent.length; await makePreview(pageA, reopened); assert.equal(sent.length, count);
    await confirmPreview(pageA); await receive(pageA);
    const reopenedRow = (await database.admin.query('SELECT status,content,revision FROM feedback.tickets WHERE id=$1', [ticketId])).rows[0];
    assert.equal(reopenedRow.status, 'open'); assert.deepEqual(reopenedRow.content, reopened); assert.equal(Number(reopenedRow.revision), 4);
  });
  await step('list and event cursors load additional synthetic records through the interface', async () => {
    const ids = Array.from({ length: 52 }, () => randomUUID()), titles = ids.map((_, index) => '分页合成反馈 ' + String(index + 1).padStart(2, '0'));
    await database.admin.query(`INSERT INTO feedback.tickets(id,owner_id,revision,status,content,seen_revision,expires_at)
      SELECT entry.id,$1,1,'open',jsonb_build_object('title',entry.title,'description','用于反馈列表分页的隔离合成文字。','steps','','expected','','actual',''),1,clock_timestamp()+interval '90 days'
      FROM unnest($2::uuid[],$3::text[]) AS entry(id,title)`, [ownerA, ids, titles]);
    await database.admin.query(`INSERT INTO feedback.events(ticket_id,actor_id,kind,revision,status)
      SELECT $1,$2,'TEST_EVENT_' || n,4,'open' FROM generate_series(1,55) AS n`, [ticketId, ownerA]);
    await button(panel(pageA), '刷新').click();
    await waitUntil(async () => await list(pageA).locator('button:not(.cloud-feedback-more)').count() === 50, 'first feedback page');
    await button(list(pageA), '加载更多反馈').click();
    await waitUntil(async () => await list(pageA).locator('button:not(.cloud-feedback-more)').count() === 53, 'second feedback page');
    await selectTitle(pageA, reopened.title);
    await waitUntil(async () => await detail(pageA).locator('.cloud-feedback-events article').count() === 50, 'first event page');
    await button(detail(pageA), '加载更多事件').click();
    await waitUntil(async () => await detail(pageA).locator('.cloud-feedback-events article').count() > 55, 'second event page');
  });
  await step('revoked administrator recovers the rejected process receipt and can create ordinary feedback', async () => {
    await button(panel(pageB), '刷新').click();
    await button(list(pageB), '加载更多反馈').click(); await selectTitle(pageB, reopened.title);
    const processing = detail(pageB).locator('.cloud-feedback-process');
    await processing.getByLabel('状态').selectOption('processing');
    await processing.getByLabel('文字回复').fill('隔离验收：失权后此回复不应被应用。');
    // Synthetic fixture injection preserves the base login and removes only the privileged role/session.
    await database.admin.query('BEGIN');
    try {
      await database.admin.query('UPDATE governance.role_grants SET active=false,revision=revision+1,updated_at=clock_timestamp() WHERE owner_id=$1', [ownerB]);
      await database.admin.query('UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE owner_id=$1 AND revoked_at IS NULL', [ownerB]);
      await database.admin.query('COMMIT');
    } catch (problem) { await database.admin.query('ROLLBACK'); throw problem; }
    dropKind = 'process'; await button(processing, '提交处理状态与回复').click();
    await waitUntil(() => drops.some(item => item.kind === 'process'), 'rejected process response dropped');
    const dropped = drops.find(item => item.kind === 'process');
    assert.equal(dropped.status, 200); assert.equal(dropped.resultStatus, 'REJECTED');
    assert.ok(['CONTROL_SESSION_REQUIRED', 'PLATFORM_ADMIN_REQUIRED'].includes(dropped.code));
    const receipt = (await database.admin.query('SELECT receipt FROM feedback.operations WHERE actor_id=$1 AND operation_id=$2', [ownerB, dropped.operationId])).rows[0]?.receipt;
    assert.equal(receipt?.status, 'REJECTED'); assert.equal(receipt?.code, dropped.code);
    await waitUntil(async () => await button(panel(pageB), '刷新').isEnabled(), 'refresh after privilege loss');
    await button(panel(pageB), '刷新').click(); await recovery(pageB).waitFor();
    await button(recovery(pageB), '查询原请求结果').click(); await recovery(pageB).getByText('未应用', { exact: true }).waitFor();
    assert.equal(sent.filter(item => item.command.operationId === dropped.operationId).length, 1);
    await button(recovery(pageB), '已收到回执').click(); await recovery(pageB).waitFor({ state: 'hidden' });
    await waitUntil(async () => await button(panel(pageB), '新建文字反馈').isEnabled(), 'ordinary feedback available again');
    const unchanged = (await database.admin.query('SELECT status,revision,reply FROM feedback.tickets WHERE id=$1', [ticketId])).rows[0];
    assert.deepEqual({ status: unchanged.status, revision: Number(unchanged.revision), reply: unchanged.reply }, { status: 'open', revision: 4, reply: null });
    const ordinary = { title: '失权后普通反馈', description: '隔离验收中管理员失权后重新提交的普通反馈。', steps: '', expected: '', actual: '' };
    await button(panel(pageB), '新建文字反馈').click(); await fillDraft(pageB, ordinary); await makePreview(pageB, ordinary); await confirmPreview(pageB); await receive(pageB);
    assert.equal(Number((await database.admin.query('SELECT count(*) n FROM feedback.tickets WHERE owner_id=$1 AND content->>\'title\'=$2', [ownerB, ordinary.title])).rows[0].n), 1);
  });
  await step('browser has no uncaught errors and synthetic passwords are absent from visible text', async () => {
    assert.deepEqual(browserErrors, []);
    for (const page of [pageA, pageB]) {
      const text = await page.locator('body').innerText(); for (const secret of secrets) assert.equal(text.includes(secret), false);
    }
  });
} catch (error) {
  const safe = String(error?.message ?? error).split('\n')[0].slice(0, 250);
  let detail = safe; for (const secret of secrets) if (secret) detail = detail.split(secret).join('[redacted]');
  const location = String(error?.stack ?? '').split('\n').find(line => line.includes('server-s62-ui.mjs:'))?.trim();
  results.push({ name: currentStep, status: 'FAIL', action: currentAction, detail, ...(location ? { location } : {}) });
  console.error('FAIL ' + currentStep + ' (' + currentAction + '): ' + detail + (location ? ' ' + location : ''));
  try { if (pageA && !pageA.isClosed()) await pageA.screenshot({ path: join(task, 'evidence', 's62-ui-failure.png') }); } catch {}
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
    fixture, fixturePreserved: true, credentialsRetainedInEvidence: false, browserErrors, results }, null, 2));
  console.log(`S62 UI ${status}: ${results.filter(item => item.status === 'PASS').length}/${results.length} checks`);
  if (status !== 'PASS') process.exitCode = 1;
}
