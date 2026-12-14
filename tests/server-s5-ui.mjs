// Real browser and isolated PostgreSQL integration. No browser storage state is exported.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const task = resolve('work/tasks/duli-server-s5-complete-20261109');
const fixture = resolve(process.env.DULI_S5_TEST_FIXTURE ?? join(task, 'tmp', 's5-pg-b6ffaa9a-f462-4873-93dd-c316c5501b8e'));
if (!fixture.startsWith(join(task, 'tmp', 's5-pg-'))) throw Error('invalid isolated S5 fixture path');
const build = resolve(process.env.DULI_S5_TEST_BUILD ?? join(task, 'tmp/api-build'));
const evidence = join(task, 'evidence/server-s5-ui.json');
const screenshot = join(task, 'evidence/server-s5-ui-notes.png');
const require = createRequire(import.meta.url);
const { createApplication } = require(join(build, 'services/api/src/main.js'));
const results = [], browserErrors = [];
let database, runtime, browser, context, page, currentStep = 'setup', currentAction = 'setup';

async function step(name, work) {
  currentStep = name; currentAction = name; await work(); results.push({ name, status: 'PASS' }); console.log('PASS ' + name);
}
async function waitUntil(check, description, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if (await check()) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error(description + ' timed out');
}
function observe(page) {
  page.on('dialog', dialog => { void dialog.accept(); });
  page.on('pageerror', error => { browserErrors.push({ type: error.name }); });
}
function button(page, name) { return page.getByRole('button', { name, exact: true }); }
async function register(page, user) {
  currentAction = 'open registration';
  await button(page, '创建新账号').click();
  currentAction = 'fill registration';
  await page.getByLabel('称呼', { exact: true }).fill(user.label);
  await page.getByLabel('邮箱', { exact: true }).fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  await button(page, '创建账号').click();
  currentAction = 'workspace after registration';
  await button(page, '学习计划').waitFor({ state: 'visible' });
}
async function login(page, user) {
  currentAction = 'fill login';
  if (await button(page, '已有账号，返回登录').count()) await button(page, '已有账号，返回登录').click();
  await page.getByLabel('邮箱', { exact: true }).fill(user.email);
  await page.getByLabel('密码', { exact: true }).fill(user.password);
  await button(page, '登录').click();
  currentAction = 'workspace after login';
  await button(page, '学习计划').waitFor({ state: 'visible' });
}
async function signOut(page) {
  currentAction = 'open account';
  await button(page, '账号与设备').click();
  currentAction = 'sign out';
  await button(page, '退出账号').click();
  await page.getByRole('heading', { name: '继续你的学习旅程' }).waitFor({ state: 'visible' });
}

try {
  await mkdir(join(task, 'evidence'), { recursive: true });
  database = await startDatabase({ directory: fixture });
  const port = await freePort(), origin = 'http://127.0.0.1:' + port, generation = randomUUID();
  const generationFile = join(fixture, 'generation'); await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, { PUBLIC_ORIGIN: origin, NODE_ENV: 'test', DISABLE_WORKER: '1', SCHEDULER_DATABASE_URL: '',
    DULI_CONTROL_SCOPE: 'account-learning', DULI_RELEASE_ID: 's5-ui-isolated', DULI_SYNC_GENERATION_FILE: generationFile, WEB_DIRECTORY: join(task, 'tmp/web-public') });
  runtime = await createApplication(); await runtime.app.listen(port, '127.0.0.1');
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage(); page.setDefaultTimeout(10000); observe(page);
  const a = { label: 'UI测试甲', email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  const b = { label: 'UI测试乙', email: randomUUID() + '@example.test', password: 'Synthetic-' + randomUUID() };
  let ownerA, ownerB;

  await step('browser registration and subsequent login reach the account workspace', async () => {
    currentAction = 'open learning page';
    const document = await page.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' });
    assert.equal(document?.status(), 200, 'learning document HTTP');
    await page.getByRole('heading', { name: '继续你的学习旅程' }).waitFor();
    await register(page, a);
    ownerA = (await database.admin.query('SELECT id FROM identity.users WHERE email=$1', [a.email])).rows[0]?.id; assert.ok(ownerA);
    await signOut(page); await login(page, a);
    await page.getByText('账号学习空间', { exact: true }).first().waitFor();
  });

  await step('browser previews and confirms enrollment into profile and plan', async () => {
    await page.locator('button.profile-button').click();
    const dialog = page.getByRole('dialog', { name: '你的学习档案' }); await dialog.waitFor();
    await dialog.getByLabel('称呼', { exact: true }).fill('UI学习甲');
    await dialog.getByLabel('目标考试年度').fill('2026');
    await button(dialog, '预览学习计划').click();
    await dialog.getByRole('heading', { name: '确认你的学习计划' }).waitFor();
    assert.ok(await dialog.locator('.p2-plan-list > div').count() > 0);
    await button(dialog, '确认并保存').click(); await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: /UI学习甲/ }).waitFor();
    const saved = await database.admin.query('SELECT (SELECT revision FROM learning.account_profiles WHERE owner_id=$1) AS profile, (SELECT revision FROM learning.account_plans WHERE owner_id=$1) AS plan', [ownerA]);
    assert.equal(Number(saved.rows[0].profile), 1); assert.equal(Number(saved.rows[0].plan), 1);
    await page.screenshot({ path: join(task, 'evidence/server-s5-ui-enrollment.png'), fullPage: false });
  });

  await step('browser plan and reading changes persist', async () => {
    await button(page, '学习计划').click();
    await page.getByRole('heading', { name: '已有学习待办' }).waitFor();
    const firstTask = page.locator('.lc-task-list input[type="checkbox"]').first(); await firstTask.waitFor();
    await firstTask.click(); await waitUntil(() => firstTask.isChecked(), 'plan completion');
    await button(page, '教材与课程').click();
    await page.getByRole('heading', { name: '教材目录与阅读进度' }).waitFor();
    await button(page, '标记本章已阅读').click(); await button(page, '标记为尚未完成').waitFor();
    const reading = await database.admin.query('SELECT document FROM learning.account_reading WHERE owner_id=$1', [ownerA]);
    assert.ok(reading.rows[0].document.records.some(record => record.completed));
  });

  await step('browser saves a real practice draft and submits it for scoring', async () => {
    await button(page, '题库练习').click(); await page.getByRole('heading', { name: '基础训练' }).waitFor();
    const answer = page.locator('.lc-practice-layout .lc-part input[type="radio"]').first(); await answer.waitFor(); await answer.check();
    await button(page, '保存答题草稿').click();
    await page.getByText('答题草稿已保存。', { exact: true }).waitFor();
    await button(page, '提交并查看解析').click();
    await page.getByRole('heading', { name: '记录错因与复习节奏' }).waitFor();
    const history = await database.admin.query('SELECT document FROM learning.account_history WHERE owner_id=$1', [ownerA]);
    assert.ok(history.rows[0].document.drafts.length > 0); assert.ok(history.rows[0].document.attempts.length > 0);
  });

  await step('browser previews, publishes, saves and submits an account exam', async () => {
    await button(page, '账号模考').click();
    await page.getByRole('heading', { name: '新建账号场次' }).waitFor();
    await page.getByLabel('科目或试卷').selectOption('accounting');
    await page.getByLabel('演练分钟').fill('10');
    await button(page, '预览账号场次').click();
    await button(page, '确认发布并开始').waitFor(); await button(page, '确认发布并开始').click();
    const editor = page.locator('.account-exam-editor'); await editor.waitFor();
    const answer = editor.locator('.lc-part input[type="radio"]').first(); await answer.waitFor(); await answer.check();
    await button(editor, '保存答卷').click();
    await waitUntil(async () => await button(editor, '确认交卷').isEnabled(), 'saved exam');
    await button(editor, '确认交卷').click();
    await editor.getByText('已交卷，作答记录可在错题与复习中查看。').waitFor();
    const exams = await database.admin.query("SELECT document FROM learning.account_exams WHERE owner_id=$1 AND document->>'status'='submitted'", [ownerA]);
    assert.equal(exams.rowCount, 1); assert.ok(Object.keys(exams.rows[0].document.answers).length > 0);
  });

  await step('browser creates 21 notes and loads the next page', async () => {
    await button(page, '我的知识库').click(); await page.getByRole('heading', { name: '写一条学习笔记' }).waitFor();
    const title = page.locator('input[name="title"]'), content = page.locator('textarea[name="content"]');
    for (let index = 0; index < 21; index++) {
      await title.fill('UI测试笔记 ' + String(index).padStart(2, '0'));
      await content.fill('隔离测试正文 ' + index);
      await button(page, '保存笔记').click();
      await waitUntil(async () => (await title.inputValue()) === '', 'note save');
    }
    await button(page, '加载更多笔记').waitFor();
    await waitUntil(async () => await page.locator('.note-list .note-card').count() === 20, 'first notes page');
    await button(page, '加载更多笔记').click();
    await waitUntil(async () => await page.locator('.note-list .note-card').count() === 21, 'second notes page');
    const notes = await database.admin.query('SELECT count(*) FROM learning.notes WHERE owner_id=$1 AND deleted_at IS NULL', [ownerA]);
    assert.equal(Number(notes.rows[0].count), 21);
    await page.screenshot({ path: screenshot, fullPage: false });
  });

  await step('a second tab changing accounts clears the first tab and does not transfer notes or drafts', async () => {
    await page.locator('input[name="title"]').fill('甲未提交草稿');
    await page.locator('textarea[name="content"]').fill('这段草稿只属于甲');
    const other = await context.newPage(); observe(other);
    await other.goto(origin + '/learn/', { waitUntil: 'domcontentloaded' });
    await button(other, '账号与设备').waitFor(); await signOut(other); await register(other, b);
    ownerB = (await database.admin.query('SELECT id FROM identity.users WHERE email=$1', [b.email])).rows[0]?.id; assert.ok(ownerB); assert.notEqual(ownerA, ownerB);
    await waitUntil(async () => await page.locator('.note-list .note-card').count() === 0, 'old account view cleared');
    await page.reload({ waitUntil: 'domcontentloaded' }); await button(page, '我的知识库').waitFor(); await button(page, '我的知识库').click();
    await page.getByRole('heading', { name: '写一条学习笔记' }).waitFor();
    assert.equal(await page.locator('.note-list .note-card').count(), 0);
    assert.equal(await page.locator('input[name="title"]').inputValue(), '');
    const notes = await database.admin.query('SELECT count(*) FROM learning.notes WHERE owner_id=$1 AND deleted_at IS NULL', [ownerB]);
    assert.equal(Number(notes.rows[0].count), 0);
    await other.close();
  });
  await step('browser has no uncaught page errors', async () => { assert.equal(browserErrors.length, 0); });
} catch (error) {
  // Do not serialize browser request bodies, passwords, cookies, CSRF tokens, or HTML.
  if (page && currentAction === 'open learning page') {
    await page.screenshot({ path: join(task, 'evidence/server-s5-ui-startup.png'), fullPage: false }).catch(() => {});
    const headings = await page.locator('h1,h2,[role="alert"]').allTextContents().catch(() => []);
    console.error('UI startup indicators: ' + JSON.stringify(headings.map(value => value.slice(0, 100))));
  }
  const detail = String(error?.message ?? error).split('\n')[0].slice(0, 200);
  const location = String(error?.stack ?? '').split('\n').find(line => line.includes('server-s5-ui.mjs:'))?.trim();
  results.push({ name: currentStep, status: 'FAIL', action: currentAction, detail, ...(location ? { location } : {}) });
  console.error('FAIL ' + currentStep + ' (' + currentAction + '): ' + detail + (location ? ' ' + location : ''));
} finally {
  let cleanupFailure;
  try { if (context) await context.close(); } catch { cleanupFailure = 'browser context'; }
  try { if (browser) await browser.close(); } catch { cleanupFailure = 'browser'; }
  try { if (runtime) await runtime.close(); } catch { cleanupFailure = 'API runtime'; }
  try { if (database) await database.stop(); } catch { cleanupFailure = 'isolated PostgreSQL'; }
  if (cleanupFailure) results.push({ name: 'fixture shutdown', status: 'FAIL', detail: cleanupFailure });
  const status = results.length && results.every(item => item.status === 'PASS') ? 'PASS' : 'FAIL';
  await mkdir(join(task, 'evidence'), { recursive: true });
  await writeFile(evidence, JSON.stringify({ status, checkedAt: new Date().toISOString(), browser: 'Playwright Edge headless', database: 'isolated real PostgreSQL',
    fixturePreserved: true, credentialsRetainedInEvidence: false, browserErrors, results }, null, 2));
  console.log(`S5 UI ${status}: ${results.filter(item => item.status === 'PASS').length}/${results.length} checks`);
  if (status !== 'PASS') process.exitCode = 1;
}
