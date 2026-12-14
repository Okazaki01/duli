import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {chromium,_electron as electron} from 'playwright';
import {startDatabase,freePort} from '../scripts/database-runtime.mjs';
import {createApp} from '../apps/zhiheng/server/app.ts';

// Run with: node --import tsx tests/p12-assets-ui.mjs [--web-only|--desktop-only]
// Only synthetic files and account data are used. The fixture must remain loopback.
const require=createRequire(import.meta.url);
const onlyWeb=process.argv.includes('--web-only'),onlyDesktop=process.argv.includes('--desktop-only');
assert.ok(!(onlyWeb&&onlyDesktop));
const root=resolve('work/tasks/duli-p12/ui-evidence');
const evidence=join(root,'run-'+Date.now()+'-'+randomUUID().slice(0,8));
await mkdir(evidence,{recursive:true});
const report={startedAt:new Date().toISOString(),scope:'isolated synthetic PostgreSQL, SQLite, account and files; loopback services',results:[],errors:[]};
const fixture=JSON.parse(await readFile(resolve('work/tasks/duli-p12/.private/service.json'),'utf8'));
const fixtureUrl=new URL(fixture.endpoint);
assert.equal(fixtureUrl.hostname,'127.0.0.1','S3 test endpoint must be loopback');
Object.assign(process.env,{DULI_S3_ENDPOINT:fixture.endpoint,DULI_S3_BUCKET:fixture.bucket,DULI_S3_ACCESS_KEY_ID:fixture.key,DULI_S3_SECRET_ACCESS_KEY:fixture.secret});
let database,account,local,browser,desktop,currentPage,stage='setup';
function pass(client,step){report.results.push({client,step,status:'passed'});console.log('PASS '+client+' '+step);}
async function screenshot(page,name){await page.screenshot({path:join(evidence,name+'.png'),fullPage:true});}
async function upload(page,button,filename,body){
 const [chooser]=await Promise.all([page.waitForEvent('filechooser'),button.click()]);
 await chooser.setFiles({name:filename,mimeType:'text/plain',buffer:Buffer.from(body)});
 const job=page.locator('.ac-job').filter({hasText:filename}).last();
 await job.getByRole('button',{name:'开始上传',exact:true}).click();
 await job.getByText('已接收',{exact:true}).waitFor({timeout:60000});
}
async function downloadAndCheck(page,detail,expected,name,electronApp){
 const target=join(evidence,name+'.txt');
 if(electronApp){
  const previous=await electronApp.evaluate(()=>globalThis.__p12Downloads.length);
  await detail.getByRole('link',{name:'下载这一版',exact:true}).click();
  let record;
  for(let i=0;i<300;i++){
   record=await electronApp.evaluate((_electron,index)=>globalThis.__p12Downloads[index],previous);
   if(record&&record.state!=='started')break;
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.ok(record,'Electron did not emit will-download');assert.equal(record.state,'completed');
  await copyFile(record.path,target);
 }else{
  const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),detail.getByRole('link',{name:'下载这一版',exact:true}).click()]);
  await download.saveAs(target);
 }
 assert.equal(await readFile(target,'utf8'),expected);
}
async function flow(page,client,electronApp){
 currentPage=page;page.setDefaultTimeout(15000);
 const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('dialog',dialog=>dialog.accept());
 const id=randomUUID().slice(0,8),password='Synthetic-P12-'+randomUUID();
 const filename=`${client}-${id}-初版.txt`,nextFilename=`${client}-${id}-新版.txt`;
 const first=`合成资料 ${client} 初版 ${id}\n`,second=`合成资料 ${client} 新版 ${id}\n`;
 stage=client+' anonymous';
 await page.getByRole('button',{name:'资产中心',exact:true}).click();
 await page.getByRole('button',{name:'私人资料',exact:true}).click();
 await page.getByRole('alert').getByText(/请先在账号与设备登录/).waitFor();
 await screenshot(page,client+'-01-login-required');pass(client,'anonymous account asset access requires login');

 stage=client+' registration';
 await page.getByRole('button',{name:'账号与设备',exact:true}).first().click();
 await page.getByRole('button',{name:'注册',exact:true}).click();
 await page.locator('input[name=displayName]').fill('合成验证 '+client);
 await page.locator('input[name=email]').fill(`p12-${client.toLowerCase()}-${id}@example.test`);
 await page.locator('input[name=password]').fill(password);
 await page.getByRole('button',{name:'注册并登录',exact:true}).click();
 await page.getByRole('heading',{name:'合成验证 '+client,exact:true}).waitFor();
 pass(client,'register and sign in through account UI');

 stage=client+' upload';
 await page.getByRole('button',{name:'资产中心',exact:true}).click();
 await page.getByRole('button',{name:'私人资料',exact:true}).click();
 await page.getByRole('heading',{name:'这里还没有匹配的资料',exact:true}).waitFor();
 const intake=page.locator('.ac-intake');
 const [chooser]=await Promise.all([page.waitForEvent('filechooser'),intake.getByRole('button',{name:'选文件',exact:true}).click()]);
 await chooser.setFiles({name:filename,mimeType:'text/plain',buffer:Buffer.from(first)});
 await intake.getByLabel('科目',{exact:true}).fill('会计');
 await intake.getByLabel('标签（逗号分隔）',{exact:true}).fill('合成测试');
 const job=page.locator('.ac-job').filter({hasText:filename});
 await job.getByRole('button',{name:'开始上传',exact:true}).click();
 await job.getByText('已接收',{exact:true}).waitFor({timeout:60000});
 const item=page.locator('.ac-open').filter({hasText:filename});await item.waitFor({timeout:20000});
 await screenshot(page,client+'-02-uploaded');pass(client,'upload synthetic text through asset intake and real S3');

 stage=client+' search and filtering';
 const search=page.getByRole('textbox',{name:'搜索资产',exact:true});
 await search.fill('does-not-exist-'+id);await page.getByRole('heading',{name:'这里还没有匹配的资料',exact:true}).waitFor();
 await search.fill(id);await item.waitFor();
 await page.getByLabel('资产分类',{exact:true}).selectOption('image');await page.getByRole('heading',{name:'这里还没有匹配的资料',exact:true}).waitFor();
 await page.getByLabel('资产分类',{exact:true}).selectOption('document');await item.waitFor();
 await search.fill('');await item.waitFor();pass(client,'search and category filter include and exclude the asset');

 stage=client+' favorite';
 await page.locator('article').filter({has: item}).getByRole('button',{name:'切换收藏'}).click();
 await page.getByRole('button',{name:'我的收藏',exact:true}).click();await item.waitFor();
 await screenshot(page,client+'-03-favorite');pass(client,'favorite appears in favorites');
 await page.getByRole('button',{name:'全部资产',exact:true}).click();await item.waitFor();

 stage=client+' version one preview and download';
 await item.click();const detail=page.getByLabel('资产详情',{exact:true});await detail.waitFor();
 await detail.locator('pre').getByText(first.trim(),{exact:true}).waitFor();
 await downloadAndCheck(page,detail,first,client+'-v1-download',electronApp);
 await screenshot(page,client+'-04-preview-v1');pass(client,'preview and download preserve original bytes');

 stage=client+' new version';
 await upload(page,detail.getByRole('button',{name:'上传新版',exact:true}),nextFilename,second);
 await detail.getByRole('button',{name:'关闭详情',exact:true}).click();await item.waitFor();await item.click();
 const versions=detail.locator('select');
 await versions.locator('option').nth(1).waitFor({state:'attached'});
 assert.equal(await versions.locator('option').count(),2);
 assert.match(await versions.locator('option:checked').innerText(),/^v2 /);
 await detail.locator('pre').getByText(second.trim(),{exact:true}).waitFor();
 await downloadAndCheck(page,detail,second,client+'-v2-download',electronApp);
 const oldValue=await versions.locator('option').nth(1).getAttribute('value');assert.ok(oldValue);await versions.selectOption(oldValue);
 await detail.locator('pre').getByText(first.trim(),{exact:true}).waitFor();
 await downloadAndCheck(page,detail,first,client+'-old-version-download',electronApp);
 await screenshot(page,client+'-05-version-history');pass(client,'new version and old version remain separately previewable and downloadable');

 stage=client+' trash and restore';
 await detail.getByRole('button',{name:'移入回收站',exact:true}).click();await detail.waitFor({state:'hidden'});
 await page.getByRole('heading',{name:'这里还没有匹配的资料',exact:true}).waitFor();
 await page.getByRole('button',{name:'回收站',exact:true}).click();await item.waitFor();
 await screenshot(page,client+'-06-trash');await item.click();
 await page.getByText('已恢复',{exact:true}).waitFor();
 await page.getByRole('button',{name:'全部资产',exact:true}).click();await item.waitFor();
 pass(client,'move to trash and restore through asset UI');

 stage=client+' logout';
 await page.getByRole('button',{name:'账号与设备',exact:true}).click();
 await page.getByRole('button',{name:'退出登录',exact:true}).click();
 await page.getByRole('heading',{name:'登录你的账号',exact:true}).waitFor();
 await page.getByRole('button',{name:'资产中心',exact:true}).click();
 await page.getByRole('button',{name:'私人资料',exact:true}).click();
 await page.getByRole('alert').getByText(/请先在账号与设备登录/).waitFor();
 assert.equal(await page.locator('.ac-open').count(),0);
 await screenshot(page,client+'-07-logout');pass(client,'logout revokes asset access in the current session');
 assert.deepEqual(errors,[]);pass(client,'no uncaught renderer errors');
}
try{
 database=await startDatabase({directory:join(evidence,'postgres')});
 const port=await freePort(),accountOrigin=`http://127.0.0.1:${port}`;
 Object.assign(process.env,database.env,{PUBLIC_ORIGIN:accountOrigin,DISABLE_WORKER:'1',NODE_ENV:'test'});
 const {createApplication}=require('../work/tasks/p1-implementation/cache/server/services/api/src/main.js');
 account=await createApplication();await account.app.listen(port,'127.0.0.1');
 if(!onlyDesktop){
  stage='Web startup';
  local=await createApp({dataPath:join(evidence,'web-study.db'),vaultKey:randomBytes(32),port:0,staticDir:resolve('apps/zhiheng/dist'),accountBaseUrl:accountOrigin});
  const origin=await local.listen({host:'127.0.0.1',port:0});
  browser=await chromium.launch({channel:'msedge',headless:true});const page=await browser.newPage({viewport:{width:1440,height:1000},acceptDownloads:true});
  await page.goto(origin);await page.getByRole('button',{name:'资产中心',exact:true}).waitFor();await flow(page,'Web');
  await browser.close();browser=undefined;await local.close();local=undefined;
 }
 if(!onlyWeb){
  stage='Electron startup';
  desktop=await electron.launch({executablePath:process.env.P12_PACKAGED_EXE??require('electron'),args:[...(process.env.P12_PACKAGED_EXE?[]:[resolve('apps/zhiheng/.desktop/main.cjs')]),'--data-dir='+join(evidence,'desktop-data')],env:{...process.env,CPA_ACCOUNT_PORT:String(port)},timeout:45000});
  const page=await desktop.firstWindow();await page.getByRole('button',{name:'资产中心',exact:true}).waitFor({timeout:45000});
  // Electron owns the native download flow; provide a test destination without
  // displaying the operating-system save dialog, then inspect completed bytes.
  await desktop.evaluate(({BrowserWindow},directory)=>{
   globalThis.__p12Downloads=[];
   const session=BrowserWindow.getAllWindows()[0].webContents.session;
   session.on('will-download',(_event,item)=>{
    const record={path:directory+'/electron-native-'+globalThis.__p12Downloads.length+'.txt',state:'started'};
    globalThis.__p12Downloads.push(record);item.setSavePath(record.path);
    item.on('done',(_event,state)=>{record.state=state;});
   });
  },evidence);
  await flow(page,'Electron',desktop);await desktop.close();desktop=undefined;
 }
 report.completed=true;
}catch(error){
 report.completed=false;report.errors.push({stage,message:String(error?.message??error).slice(0,2500)});
 console.error('FAIL '+stage+': '+String(error?.message??error).slice(0,1200));
 if(currentPage)await screenshot(currentPage,'failure-'+stage.replace(/[^\w-]+/g,'-')).catch(()=>{});
 process.exitCode=1;
}finally{
 if(browser)await browser.close().catch(()=>{});if(desktop)await desktop.close().catch(()=>{});
 if(local)await local.close().catch(()=>{});if(account)await account.close().catch(()=>{});if(database)await database.stop().catch(()=>{});
 report.finishedAt=new Date().toISOString();await writeFile(join(evidence,'results.json'),JSON.stringify(report,null,2));
 console.log('Evidence: '+evidence);
}
