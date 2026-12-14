import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { _electron, chromium } from 'playwright';
import { run } from '../work/tasks/duli-server-s64-20261110/tmp/ops.mjs';

const task = resolve('work/tasks/duli-server-s64-20261110');
const runId = randomUUID(), prefix = 'duli-s64-' + runId, results = [], applications = [], users = [], tickets = [];
const executable = resolve('软件本体（成品）/独砺-0.42.0-云端通知与管理账号候选/win-unpacked/独砺.exe');
const loginName = process.env.DULI_TEST_ADMIN_NAME;
if (!loginName || !/^[a-z][a-z0-9_-]{2,39}$/i.test(loginName)) throw Error('ADMIN_LOGIN_NAME_REQUIRED');
const env = { ...process.env, DULI_ACCOUNT_ORIGIN: 'https://api.duli-ai.cn' };
for (const key of ['ELECTRON_RUN_AS_NODE', 'CPA_VAULT_KEY', 'CPA_ACCOUNT_PORT']) delete env[key];
let tunnel, browser, currentPage;
const credentials = { email: prefix + '@example.test', password: 'Synthetic-' + randomUUID() };
const button = (root, name) => root.getByRole('button', { name, exact: true });
const notices = page => page.locator('.cloud-notifications');
async function saveRun() {
  const data = JSON.stringify({ runId, prefix, users, tickets }, null, 2);
  await writeFile(join(task, 'evidence/native-owned-data.json'), data);
  await writeFile(join(task, 'evidence/native-owned-data-' + runId + '.json'), data);
}
async function pass(name) { results.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
async function hiddenPassword() {
  if (!process.stdin.isTTY) throw Error('HIDDEN_TTY_INPUT_REQUIRED');
  process.stdout.write('Approved administrator password (hidden): '); process.stdin.setRawMode(true); process.stdin.resume();
  return new Promise((yes, no) => {
    let value = '';
    const input = chunk => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\u0003') { process.stdin.off('data', input); process.stdin.setRawMode(false); process.stdin.pause(); no(Error('CANCELLED')); return; }
        if (character === '\r' || character === '\n') { process.stdin.off('data', input); process.stdin.setRawMode(false); process.stdin.pause(); process.stdout.write('\n'); yes(value); return; }
        if (character === '\u007f' || character === '\b') value = value.slice(0, -1); else value += character;
      }
    };
    process.stdin.on('data', input);
  });
}
async function provision(password) {
  const file = join(task, 'tmp/admin-operation.json'); let operationId;
  try { operationId = JSON.parse(await readFile(file, 'utf8')).operationId; }
  catch { operationId = randomUUID(); await writeFile(file, JSON.stringify({ operationId })); }
  const command = 'sudo -n python3 /srv/duli/control/releases/s64-20261110-01/provision-admin.py --login-name ' + loginName + ' --operation-id ';
  async function invoke(op, input) {
    const result = await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'duli', command + op], input);
    const line = result.stdout.split(/\r?\n/).find(line => line.startsWith('{"status"'));
    if (!line) throw Error('ADMIN_PROVISION_RESULT_MISSING');
    return { exit: result.code, ...JSON.parse(line) };
  }
  const first = await invoke(operationId, password + '\n'); assert.equal(first.status, 'APPLIED');
  const repeat = await invoke(operationId, ''); assert.equal(repeat.status, 'APPLIED'); assert.equal(repeat.reused, true); assert.equal(repeat.accountId, first.accountId);
  const conflict = await invoke(randomUUID(), ''); assert.equal(conflict.status, 'REJECTED'); assert.notEqual(conflict.exit, 0);
  await writeFile(join(task, 'evidence/admin-provision-' + runId + '.json'), JSON.stringify({ status: 'PASS', first, repeat, conflict, passwordPersistedInArtifact: false }, null, 2));
  return first.accountId;
}
async function listening() { return new Promise(done => { const socket = createConnection({ host: '127.0.0.1', port: 443 }); socket.once('connect', () => { socket.destroy(); done(true); }); socket.once('error', () => done(false)); }); }
async function open(profile) {
  const app = await _electron.launch({ executablePath: executable, args: ['--data-dir=' + profile, '--host-resolver-rules=MAP api.duli-ai.cn 127.0.0.1', '--no-proxy-server'], env, timeout: 45000 });
  applications.push(app); const page = await app.firstWindow(); currentPage = page; page.setDefaultTimeout(25000); page.on('dialog', dialog => dialog.accept());
  await button(page, '账号与设备').click(); await page.getByText('s64-20261110-01', { exact: true }).waitFor(); return { app, page };
}
async function call(page, path, method = 'GET', body, owner) {
  return page.evaluate(async ({ path, method, body, owner }) => {
    const response = await fetch('/api' + path, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(owner ? { 'X-Account-Id': owner } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }, { path, method, body, owner });
}
async function login(page, input, register = false) {
  await page.locator('.account-tabs').getByRole('button', { name: register ? '注册' : '登录', exact: true }).click();
  if (register) await page.locator('input[name=displayName]').fill('合成通知成品用户');
  await page.locator('input[name=email]').fill(input.email); await page.locator('input[name=password]').fill(input.password);
  await page.locator('form').filter({ has: page.locator('input[name=email]') }).getByRole('button', { name: register ? '注册并登录' : '登录', exact: true }).click();
  await button(page, '退出登录').waitFor(); return (await call(page, '/account/status')).data.user.id;
}
try {
  await saveRun(); const password = await hiddenPassword(); const adminId = await provision(password);
  await pass('host provisions the approved administrator, reuses its original operation and rejects a conflicting initializer');
  assert.equal(await listening(), false, 'the test must own its HTTPS tunnel');
  tunnel = spawn('ssh', ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-L', '127.0.0.1:443:127.0.0.1:18443', 'duli'], { windowsHide: true, stdio: 'ignore' });
  for (let i = 0; !await listening(); i++) { if (i > 30) throw Error('TUNNEL_NOT_READY'); await new Promise(done => setTimeout(done, 500)); }
  const ownerProfile = join(task, 'tmp/native-' + runId + '-owner'), adminProfile = join(task, 'tmp/native-' + runId + '-admin');
  await mkdir(ownerProfile, { recursive: true }); await mkdir(adminProfile, { recursive: true });
  let ownerApp = await open(ownerProfile); const ownerId = await login(ownerApp.page, credentials, true); users.push(ownerId); await saveRun();
  const content = { title: '合成通知成品-' + runId.slice(0, 8), description: 'S64_SYNTHETIC_SELECTED_TEXT', steps: '', expected: '', actual: '' }, clientId = randomUUID();
  const preview = (await call(ownerApp.page, '/account/feedback/preview?clientId=' + clientId, 'POST', { kind: 'create', content }, ownerId)).data;
  const result = await call(ownerApp.page, '/account/feedback/confirm?clientId=' + clientId, 'POST', { id: preview.id, fingerprint: preview.fingerprint, confirmSelectedText: true }, ownerId);
  assert.equal(result.status, 200); assert.equal(result.data.receipt.status, 'APPLIED'); tickets.push(preview.command.ticketId); await saveRun();
  await call(ownerApp.page, '/account/feedback/received?clientId=' + clientId, 'POST', { operationId: preview.command.operationId }, ownerId);
  const adminApp = await open(adminProfile); assert.equal(await login(adminApp.page, { email: loginName, password }), adminId);
  const feedback = adminApp.page.locator('.cloud-feedback'); await feedback.getByLabel('账号密码', { exact: true }).fill(password);
  await button(feedback, '开启 10 分钟处理授权').click(); await button(feedback, '查看全平台反馈').click();
  await feedback.locator('.cloud-feedback-list button').filter({ hasText: content.title }).click();
  await feedback.getByLabel('文字回复', { exact: true }).fill('合成验收，已完成通知与状态回看。'); await feedback.locator('.cloud-feedback-process select').selectOption('resolved');
  await button(feedback, '提交处理状态与回复').click(); await feedback.locator('.cloud-feedback-recovery').getByText('已应用', { exact: true }).waitFor();
  await button(feedback, '已收到回执').click(); await pass('packaged client logs in with the chosen administrator name and existing initial password, reauthenticates and resolves synthetic feedback');
  await button(notices(ownerApp.page), '刷新通知').click(); await notices(ownerApp.page).getByText('未读 1 条', { exact: true }).waitFor();
  assert.ok(!(await notices(ownerApp.page).innerText()).includes('S64_SYNTHETIC_'));
  await button(notices(ownerApp.page), '查看对应反馈').click(); await ownerApp.page.locator('.cloud-feedback-detail').getByRole('heading', { name: content.title, exact: true }).waitFor();
  assert.equal((await call(ownerApp.page, '/account/notifications/state?clientId=' + randomUUID(), 'GET', undefined, ownerId)).data.unreadCount, 1);
  await notices(ownerApp.page).screenshot({ path: join(task, 'evidence/notifications-native.png') });
  await pass('independent packaged user receives actual server metadata and opens the correct feedback without automatically reading the notice');
  currentPage = ownerApp.page;
  // Preserve Electron's normal request authentication while discarding only the received response.
  await ownerApp.page.evaluate(() => {
    const ordinaryFetch = window.fetch.bind(window); let drop = true;
    window.fetch = async (...args) => {
      const response = await ordinaryFetch(...args);
      if (drop && args[1]?.method === 'PUT' && /\/account\/notifications\/[^/]+\/read\?/.test(String(args[0]))) {
        drop = false;
        if (!response.ok) throw Error('SYNTHETIC_READ_DID_NOT_COMMIT');
        throw new TypeError('Synthetic lost response after a successful real request');
      }
      return response;
    };
  });
  await button(notices(ownerApp.page), '标记通知已阅').click(); await notices(ownerApp.page).getByRole('alert').filter({ hasText: '标记结果尚未确认' }).waitFor();
  await button(notices(ownerApp.page), '刷新通知').click();
  await notices(ownerApp.page).getByText('未读 0 条', { exact: true }).waitFor();
  const data = (await call(ownerApp.page, '/account/notifications/state?clientId=' + randomUUID(), 'GET', undefined, ownerId)).data;
  assert.ok(data.items[0].readAt); await pass('a dropped packaged read response is recovered through server refresh with an independently persisted read flag');
  await ownerApp.app.close(); applications.splice(applications.indexOf(ownerApp.app), 1); ownerApp = await open(ownerProfile); await login(ownerApp.page, credentials);
  await notices(ownerApp.page).getByText('未读 0 条', { exact: true }).waitFor();
  await pass('application restart and ordinary login preserve server notification read status');
  browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--host-resolver-rules=MAP api.duli-ai.cn 127.0.0.1', '--no-proxy-server'] });
  const web = await browser.newPage(); await web.goto('https://api.duli-ai.cn/learn/');
  await web.getByLabel('邮箱或登录名', { exact: true }).fill(loginName); await web.getByLabel('密码', { exact: true }).fill(password);
  await button(web, '登录').click(); await button(web, '账号与设备').click(); await notices(web).getByRole('heading', { name: '云端通知' }).waitFor();
  await button(web, '退出账号').click(); await button(adminApp.page, '退出登录').click();
  await pass('the deployed account Web accepts the same administrator login over verified domain TLS');
  await writeFile(join(task, 'evidence/notifications-native.json'), JSON.stringify({ status: 'PASS', version: '0.42.0', releaseId: 's64-20261110-01', realTLS: true, channel: 'owned SSH loopback tunnel', samePhysicalHost: true, runId, results }, null, 2));
} catch (error) {
  await currentPage?.screenshot({ path: join(task, 'evidence/native-failure-' + runId + '.png') }).catch(() => {});
  await writeFile(join(task, 'evidence/native-failure-' + runId + '.json'), JSON.stringify({ status: 'FAIL', message: error.message, runId, results }, null, 2)); throw error;
} finally {
  await browser?.close(); for (const app of applications.reverse()) await app.close().catch(() => {}); tunnel?.kill();
}
