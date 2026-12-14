// Synthetic browser exercise. The fixture communicates its one-use token only
// through an in-memory pipe; nothing contacts the deployment or uses real keys.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const fixture = `
import json, threading
import admin_console as panel
from test_admin_console import FakeAPI
s = panel.State(FakeAPI())
h = panel.Server(('127.0.0.1', 0), s)
def collect(args):
    if args == ['snapshot']:
        return {'resources': {'memoryTotalBytes': 4294967296, 'memoryAvailableBytes': 2147483648, 'diskTotalBytes': 100000000000, 'diskAvailableBytes': 40000000000, 'load': [0.2,0.3,0.4], 'uptimeSeconds': 93600}, 'containers': [{'name': 'duli-control-nonprod-api-1', 'status': 'running', 'health': 'healthy', 'stats': {'CPUPerc': '1%', 'MemUsage': '100MiB / 4GiB'}}], 'maintenance': {'status': 'OK', 'atUtc': 'synthetic', 'issues': []}}
    return {'text': '<script>window.fixtureXss = true</script>\\nSYNTHETIC LOG', 'ok': True, 'truncated': False}
h.collect = collect
print(json.dumps({'port': h.server_port, 'token': s.bootstrap()['bootstrapToken']}), flush=True)
h.serve_forever()
`;
const child = spawn('python', ['-u', '-B', '-c', fixture], {cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe']});
let browser;
try {
  let output = '';
  for await (const chunk of child.stdout) { output += chunk; if (output.includes('\n')) break; }
  const {port, token} = JSON.parse(output.trim());
  browser = await chromium.launch({headless:true, executablePath: process.env.DULI_TEST_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', args:['--host-resolver-rules=MAP duli-admin.localhost 127.0.0.1']});
  const page = await browser.newPage({viewport:{width:1100,height:760}});
  await page.goto(`http://duli-admin.localhost:${port}/#bootstrap=${token}`);
  await page.getByRole('cell',{name:'账号服务',exact:true}).waitFor();
  if (await page.evaluate(() => location.hash)) throw new Error('bootstrap fragment retained');
  const preview = process.env.DULI_UI_PREVIEW ? await page.screenshot() : null;
  await page.getByRole('button',{name:'运行日志'}).click();
  await page.getByRole('button',{name:'读取日志'}).click();
  await page.getByText('SYNTHETIC LOG').waitFor();
  if (await page.evaluate(() => window.fixtureXss)) throw new Error('log rendered as markup');
  await page.getByRole('button',{name:'超级账号'}).click();
  await page.locator('.code').waitFor();
  await page.waitForFunction(() => /^\d{8}$/.test(document.querySelector('.code')?.textContent || ''));
  const old = await page.locator('.code').textContent();
  await page.getByLabel('验证码间隔（秒）').fill('45');
  await page.getByRole('button',{name:'保存间隔'}).click();
  await page.waitForFunction(previous => { const value=document.querySelector('.code')?.textContent || ''; return /^\d{8}$/.test(value) && value!==previous; }, old);
  await page.getByRole('button',{name:'退出面板'}).click();
  await page.getByText('已退出面板。').waitFor();
  if (preview) process.stdout.write('PREVIEW:' + preview.toString('base64') + '\n');
  console.log('PASS: overview, log escaping, code issuance and interval change, logout, bootstrap fragment clearing');
} finally {
  if (browser) await browser.close();
  child.kill();
  if (child.exitCode === null) await once(child, 'exit').catch(()=>{});
}
