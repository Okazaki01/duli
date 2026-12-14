import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {_electron} from 'playwright';
import {localReaderId} from '../apps/zhiheng/shared/local-tools.ts';

const root=resolve('work/tasks/duli-p4-readtools-20261107'),out=join(root,'evidence/ui'),dir=join(root,'tmp','native-'+randomUUID());await mkdir(out,{recursive:true});
const exe=resolve('软件本体（成品）/独砺-0.9.0-P4本机只读工具/win-unpacked/独砺.exe'),env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.DULI_RECOVERY_CLIENT_CONFIG;
let desktop,page;const facts=[],errors=[];
const call=(url,method='GET',body,capability)=>page.evaluate(async({url,method,body,capability})=>{const r=await fetch(url,{method,headers:{...(body?{'Content-Type':'application/json'}:{}),...(capability?{'X-Duli-Read-Capability':capability}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,body:await r.json()};},{url,method,body,capability});
try{
 desktop=await _electron.launch({executablePath:exe,args:['--data-dir='+dir],env});page=await desktop.firstWindow();page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
 const identity=await desktop.evaluate(({app})=>({version:app.getVersion(),packaged:app.isPackaged,name:app.getName()}));assert.deepEqual(identity,{version:'0.9.0',packaged:true,name:'独砺'});
 await page.getByRole('button',{name:'本机资料工具',exact:true}).click();await page.getByLabel(/^使用目的/).fill('Windows成品审计教材限定检索');await page.locator('.lt-scope select').first().selectOption('audit');await page.getByLabel('起始页',{exact:true}).fill('13');await page.getByLabel('结束页',{exact:true}).fill('14');await page.getByRole('checkbox',{name:/同意仅作为基础参考/}).check();
 await page.getByRole('button',{name:'准备授权预览',exact:true}).click();await page.getByRole('checkbox',{name:/我已核对书籍/}).waitFor({timeout:30000});assert.equal((await call('/api/local-tools/state')).body.calls.length,0);await page.getByRole('checkbox',{name:/我已核对书籍/}).check();
 const receipt=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/local-tools/grants'&&r.request().method()==='POST');await page.getByRole('button',{name:'同意并创建授权',exact:true}).click();const issued=await (await receipt).json();
 await page.getByLabel('查找内容',{exact:true}).fill('审计');const resultResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/local-tools/invoke');await page.getByRole('button',{name:'查找资料',exact:true}).click();const result=await (await resultResponse).json();assert.equal(result.call.status,'succeeded');assert.equal(result.data.mode,'hybrid-local-bge');assert.ok(result.data.items.every(i=>i.bookId==='audit'&&i.pdfPage>=13&&i.pdfPage<=14));assert.ok(result.data.items.length);await page.locator('.lt-result').waitFor();
 facts.push({case:'packaged-local-scope-preview-consent-and-real-bge-inference',status:'PASS',...identity,mode:result.data.mode,pages:result.data.items.map(i=>i.pdfPage),outputChars:result.call.outputChars});await page.screenshot({path:join(out,'native-search.png')});
 await page.getByRole('tab',{name:'读取指定页',exact:true}).click();const readResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/local-tools/invoke');await page.getByRole('button',{name:'读取指定页',exact:true}).click();const read=await (await readResponse).json();assert.equal(read.call.status,'succeeded');assert.equal(read.data.items[0].pdfPage,13);assert.equal((await call('/api/ai/runs')).body.length,0);assert.equal((await call('/api/state')).body.providers.length,0);
 facts.push({case:'packaged-fresh-private-page-ocr-without-provider-or-account-service',status:'PASS',pdfPage:13});
 await page.locator('.lt-result').getByRole('button',{name:'查看原页',exact:true}).first().click();await page.getByRole('heading',{name:'六科教材 · 零基础章节路径',exact:true}).waitFor();await page.getByRole('checkbox',{name:/我了解目标为2027/}).check();assert.equal(await page.getByLabel('PDF页码',{exact:true}).inputValue(),'13');await page.waitForFunction(()=>{const c=document.querySelector('.lc-pdf canvas');return c&&c.width>0&&getComputedStyle(c).display!=='none';},{},{timeout:30000});facts.push({case:'packaged-owner-original-pdf-navigation-exact-page',status:'PASS'});await page.screenshot({path:join(out,'native-original-page.png')});
 // Leave a separate, explicit local grant active to check shutdown/restart, with no third-party harness.
 const preview=(await call('/api/local-tools/previews','POST',{...issued.grant.input,purpose:'关闭重启授权不可复活'})).body;
 const restartGrant=(await call('/api/local-tools/grants','POST',{previewId:preview.id,payloadHash:preview.payloadHash,operationId:randomUUID(),acknowledgeLocal:true})).body;
 const request={grantId:restartGrant.grant.id,revision:1,agentId:localReaderId,operationId:randomUUID(),tool:'knowledge.read',arguments:{bookId:'audit',year:2026,page:13,length:800}};
 assert.equal((await call('/api/local-tools/invoke','POST',request,restartGrant.capability)).body.call.status,'succeeded');
 const before=(await call('/api/local-tools/state')).body,runCount=before.calls.length;await desktop.close();desktop=null;
 desktop=await _electron.launch({executablePath:exe,args:['--data-dir='+dir],env});page=await desktop.firstWindow();await page.getByRole('button',{name:'本机资料工具',exact:true}).waitFor();const after=(await call('/api/local-tools/state')).body;
 assert.equal(after.grants.find(g=>g.id===restartGrant.grant.id).status,'closed');assert.equal(after.calls.length,runCount);assert.equal(after.grants.find(g=>g.id===restartGrant.grant.id).callsUsed,1);
 const old=await call('/api/local-tools/invoke','POST',request,restartGrant.capability);assert.equal(old.status,409);assert.match(old.body.error,/READ_GRANT_SESSION_CHANGED|READ_GRANT_INACTIVE/);assert.equal((await call('/api/ai/runs')).body.length,0);
 facts.push({case:'packaged-restart-preserves-receipts-and-budgets-but-rejects-old-capability-no-auto-execution',status:'PASS',callCount:runCount});assert.deepEqual(errors,[]);
 await writeFile(join(out,'native-results.json'),JSON.stringify({facts,errors,dataDir:dir,providerCalls:0,realPrivateSources:true,userDataUsed:false},null,2));console.log(JSON.stringify({facts,errors},null,2));
}catch(e){await page?.screenshot({path:join(out,'native-failure.png')}).catch(()=>{});await writeFile(join(out,'native-failure.json'),JSON.stringify({message:e.message,stack:e.stack,facts,errors,dataDir:dir},null,2));throw e;}
finally{await desktop?.close();}
