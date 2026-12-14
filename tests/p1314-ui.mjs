import assert from 'node:assert/strict';
import {writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {chromium,_electron} from 'playwright';
import {startTaskEnvironment} from './fixtures/p1312-environment.mjs';
const env=await startTaskEnvironment('work/tasks/duli-p1314');
const facts=[];let desktop,browser;
async function login(page){
  await page.getByRole('button',{name:'账号与设备',exact:true}).click();
  await page.locator('input[name=email]').fill(env.email);await page.locator('input[name=password]').fill(env.password);
  await page.locator('form button[type=submit]').filter({hasText:'登录'}).click();
  await page.getByText(env.email,{exact:true}).first().waitFor({timeout:10000});
}
async function create(page,title){
  await page.getByRole('button',{name:'创建任务',exact:true}).first().click();
  await page.getByLabel('待校验文本',{exact:false}).fill(title+'\nPRIVATE_UI_CONTENT_NEVER_EXPORT');
  await page.getByRole('button',{name:'创建任务',exact:true}).last().click();
  await page.getByRole('button',{name:new RegExp(title)}).click();
  await page.locator('.tc-detail .tc-succeeded').waitFor({timeout:25000});
  return (await page.locator('.tc-detail .tc-id').innerText()).trim();
}
async function diagnose(page,task){
  await page.getByRole('button',{name:'开发者诊断',exact:true}).click();
  await page.getByRole('heading',{name:'诊断中心',exact:true}).waitFor();
  await page.getByLabel('任务 UUID',{exact:true}).fill(task);
  await page.getByRole('button',{name:'查询',exact:true}).click();
  await page.locator('.dc-trace').getByText(task,{exact:true}).waitFor({timeout:15000});
}
async function downloadJson(page,name,file){
  const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name,exact:true}).click()]);
  await download.saveAs(file);return JSON.parse(await readFile(file,'utf8'));
}
try{
  const launchEnv={...process.env,CPA_VAULT_KEY:env.master.toString('base64'),CPA_ACCOUNT_PORT:String(env.port)};delete launchEnv.ELECTRON_RUN_AS_NODE;
  desktop=await _electron.launch({executablePath:resolve('软件本体（成品）/独砺-0.5.4-诊断中心/win-unpacked/独砺.exe'),args:['--data-dir='+join(env.root,'desktop')],env:launchEnv});
  assert.deepEqual(await desktop.evaluate(({app})=>({version:app.getVersion(),packaged:app.isPackaged})),{version:'0.5.4',packaged:true});
  const win=await desktop.firstWindow();win.on('dialog',d=>d.accept());
  await win.getByRole('button',{name:'开发者诊断',exact:true}).click();
  await win.getByRole('heading',{name:'任务诊断尚未启用',exact:true}).waitFor();
  await win.getByRole('button',{name:'检查本机数据库完整性',exact:true}).click();
  await win.getByText('本机数据库 quick_check 通过。',{exact:true}).waitFor();
  await win.getByRole('button',{name:'任务中心',exact:true}).click();
  await win.getByRole('button',{name:'启用本机任务中心',exact:true}).click();
  const localTask=await create(win,'P1314本机真实任务');
  await diagnose(win,localTask);
  await win.locator('.dc-metric').filter({hasText:'已成功'}).getByText('1',{exact:true}).waitFor();
  assert.equal(await win.getByRole('button',{name:'本机空间',exact:true}).count(),1);
  await win.evaluate(()=>window.scrollTo(0,0));
  await win.screenshot({path:'work/tasks/duli-p1314/evidence/windows-diagnostics.png'});
  facts.push({packaged:true,version:'0.5.4',uninitializedSafe:true,localIntegrityCheck:true,localActualTaskTrace:true});
  await login(win);await win.getByRole('button',{name:'任务中心',exact:true}).click();
  await win.getByRole('button',{name:'账号任务',exact:true}).click();const cloudTask=await create(win,'P1314云端真实任务');
  browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1450,height:1000},acceptDownloads:true});
  await page.goto(env.webOrigin);await login(page);await diagnose(page,cloudTask);
  assert.equal(await page.getByRole('button',{name:'本机空间',exact:true}).count(),0);
  assert.equal(await page.getByRole('button',{name:'检查本机数据库完整性',exact:true}).count(),0);
  const report=await downloadJson(page,'导出报告','work/tasks/duli-p1314/evidence/exported-report.json');
  assert.equal(report.snapshot.ownerId,env.owner);assert.equal(report.snapshot.metrics.succeeded,1);assert.equal(report.resources,null);
  assert.ok(report.checks.some(c=>c.id==='s3'&&c.state==='OK'));assert.equal(report.gates.productionSecurity,'NOT READY');
  const trace=await downloadJson(page,'导出已加载追踪','work/tasks/duli-p1314/evidence/exported-trace.json');
  assert.equal(trace.taskId,cloudTask);assert.ok(trace.sampledAt);assert.equal(trace.executions[0].status,'SUCCEEDED');
  assert.equal(trace.resources.workerCpuMs,null);
  for(const secret of ['PRIVATE_UI_CONTENT_NEVER_EXPORT',env.s3.credentials.secretAccessKey,env.master.toString('base64'),'input_text','token_hash','session_hash'])assert.ok(!JSON.stringify({report,trace}).includes(secret));
  await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:'work/tasks/duli-p1314/evidence/web-diagnostics.png'});
  // Revoke via the real Windows control; a fresh report must clear the open trace.
  await win.getByRole('button',{name:'撤销执行授权',exact:true}).click();
  await win.getByText('权限失效，无法读取审批记录。',{exact:true}).waitFor();
  await page.getByRole('button',{name:'刷新',exact:true}).click();
  await page.getByText('任务不存在或访问权限已失效，旧追踪已清除。',{exact:true}).waitFor({timeout:15000});
  assert.equal(await page.locator('.dc-trace').count(),0);
  assert.ok(await page.getByRole('button',{name:'导出已加载追踪',exact:true}).isDisabled());
  facts.push({webAccountOnly:true,reportDownloadRedacted:true,traceDownloadRedacted:true,revokedOpenTraceCleared:true});
  // Real pause/resume produces a state change between loading and exporting a trace.
  const nodeLogin=await fetch(env.origin+'/api/v1/auth/login',{method:'POST',headers:{Origin:env.origin,'Content-Type':'application/json'},body:JSON.stringify({email:env.email,password:env.password})});
  assert.equal(nodeLogin.status,200);const nodeCsrf=(await nodeLogin.json()).csrfToken,nodeCookie=nodeLogin.headers.get('set-cookie').split(';')[0];
  const cloudApi=async(path,method='GET',body)=>{const r=await fetch(env.origin+'/api/v2/hub'+path,{method,headers:{Origin:env.origin,Cookie:nodeCookie,'X-CSRF-Token':nodeCsrf,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,value:await r.json()};};
  let pausedTask;
  for(let attempt=0;attempt<3&&!pausedTask;attempt++){
    const id=randomUUID();assert.equal((await cloudApi('/tasks','POST',{taskId:id,requestId:randomUUID(),capability:'summarize',input:'x'.repeat(65000)})).status,200);
    for(let i=0;i<10;i++){
      const d=(await cloudApi('/tasks/'+id)).value;
      if(d.status==='SUCCEEDED')break;
      if(d.canPause){const r=await cloudApi('/tasks/'+id+'/pause','POST',{requestId:randomUUID(),expectedRevision:d.revision});if(r.status===200)break;}
    }
    for(let i=0;i<100;i++){const d=(await cloudApi('/tasks/'+id)).value;if(d.status==='PAUSED'){pausedTask=d;break;}if(d.status==='SUCCEEDED')break;await new Promise(r=>setTimeout(r,100));}
  }
  assert.ok(pausedTask,'ordinary task could not be paused in bounded real process attempts');
  await page.getByLabel('任务 UUID',{exact:true}).fill(pausedTask.taskId);await page.getByRole('button',{name:'查询',exact:true}).click();
  await page.locator('.dc-trace-meta strong').filter({hasText:'PAUSED'}).waitFor();
  assert.equal((await cloudApi('/tasks/'+pausedTask.taskId+'/resume','POST',{requestId:randomUUID(),expectedRevision:pausedTask.revision})).status,200);
  let resumed;
  for(let i=0;i<150;i++){resumed=(await cloudApi('/tasks/'+pausedTask.taskId)).value;if(resumed.status==='SUCCEEDED')break;await new Promise(r=>setTimeout(r,100));}
  assert.equal(resumed.status,'SUCCEEDED');
  const oldSnapshot=await downloadJson(page,'导出已加载追踪','work/tasks/duli-p1314/evidence/exported-paused-snapshot.json');
  assert.equal(oldSnapshot.status,'PAUSED');assert.equal(oldSnapshot.revision,pausedTask.revision);
  assert.ok(!oldSnapshot.executions.some(x=>x.status==='SUCCEEDED'));
  facts.push({realPauseResume:true,exportPreservesLoadedSnapshotAfterTaskChanges:true});
  // Real account proxy logout while this page remains open. Subsequent refresh clears the report.
  const logout=await page.evaluate(async(owner)=>{const r=await fetch('/api/account/logout',{method:'POST',headers:{'Content-Type':'application/json','X-Account-Id':owner},body:'{}'});return r.status;},env.owner);
  assert.equal(logout,200);
  await page.getByRole('button',{name:'刷新',exact:true}).click();
  await page.locator('.dc-metrics').waitFor({state:'detached',timeout:10000});
  assert.ok(await page.getByRole('button',{name:'导出报告',exact:true}).isDisabled());
  facts.push({loggedOutIdentityClearsReport:true});
  // Reload packaged application in the same synthetic directory; diagnostics remains read-only and persistent tasks remain.
  await desktop.close();desktop=undefined;
  desktop=await _electron.launch({executablePath:resolve('软件本体（成品）/独砺-0.5.4-诊断中心/win-unpacked/独砺.exe'),args:['--data-dir='+join(env.root,'desktop')],env:launchEnv});
  const again=await desktop.firstWindow();await diagnose(again,localTask);
  facts.push({packagedRestartPreservesTaskAndDiagnostics:true});
  console.log(JSON.stringify(facts));
}finally{await desktop?.close();await browser?.close();await env.close();await writeFile('work/tasks/duli-p1314/evidence/ui.json',JSON.stringify({root:env.root,facts},null,2));}
