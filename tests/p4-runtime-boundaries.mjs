import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {_electron} from 'playwright';
const root=resolve('work/tasks/duli-p4-readtools-20261107'),evidence=join(root,'evidence');await mkdir(evidence,{recursive:true});
const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.DULI_RECOVERY_CLIENT_CONFIG;
const exe=resolve('软件本体（成品）/独砺-0.9.0-P4本机只读工具/win-unpacked/独砺.exe');let desktop;
const facts=[];
try{
 desktop=await _electron.launch({executablePath:exe,args:['--data-dir='+join(root,'tmp/boundaries-'+randomUUID())],env});
 const page=await desktop.firstWindow();await page.getByRole('button',{name:'年度内容',exact:true}).waitFor();
 const payload=Buffer.from('P4 ordinary private local material; no public publication.');
 const spec={operationId:randomUUID(),filename:'p4-private.txt',name:'P4私人导入验证',size:payload.length,sha256:createHash('sha256').update(payload).digest('hex'),mime:'text/plain',category:'document',space:'private',sourceType:'private',rights:'private-use'};
 const result=await page.evaluate(async({spec,bytes})=>{
  const call=async(path,method='GET',body,binary=false)=>{const r=await fetch('/api/v2/hub/local'+path,{method,headers:{'X-Duli-Client':'AssetCenter',...(body===undefined?{}:{'Content-Type':binary?'application/octet-stream':'application/json'})},body:body===undefined?undefined:binary?new Uint8Array(body):JSON.stringify(body)});return {status:r.status,body:await r.json()};};
  const session=await call('/session','POST',{}),opened=await call('/imports','POST',spec);if(opened.status!==200)return {session,opened};
  const uploaded=await call('/imports/'+opened.body.id+'/parts/1','PUT',bytes,true),finished=await call('/imports/'+opened.body.id+'/finish','POST');
  const archive=await call('/task-artifacts/00000000-0000-4000-8000-000000000000/archive','POST',{});
  const enable=await call('/tasks/enable','POST',{});const tasks=await call('/tasks');
  const state=await fetch('/api/state').then(r=>r.json());return {session,opened,uploaded,finished,archive,enable,tasks,learningAvailable:!!state.profile&&!!state.p2};
 },{spec,bytes:[...payload]});
 await writeFile(join(evidence,'runtime-boundary-responses.json'),JSON.stringify(result,null,2));
 assert.equal(result.finished.status,200,JSON.stringify(result));assert.equal(result.archive.body.code,'TASK_ARCHIVE_SAFETY_FROZEN');assert.equal(result.learningAvailable,true);
 assert.notEqual(result.tasks.status,200,JSON.stringify(result.tasks));assert.equal(result.enable.body.code,'INDEPENDENT_RECOVERY_WITNESS_REQUIRED');assert.match(result.enable.body.message,/未配置独立/);
 facts.push({case:'packaged-private-import-success-archive-frozen-learning-independent',status:'PASS',finishedStatus:result.finished.status,archiveCode:result.archive.body.code,taskEnable:result.enable,taskRead:result.tasks});
 await page.getByRole('button',{name:'任务中心',exact:true}).click();await page.getByRole('button',{name:'启用本机任务中心',exact:true}).click();await page.getByRole('alert').waitFor({timeout:15000});
 const taskError=await page.getByRole('alert').innerText();assert.match(taskError,/未配置独立 Recovery Witness/);facts.push({case:'packaged-missing-witness-visible-error',status:'PASS',message:taskError});
 await page.screenshot({path:join(evidence,'windows-task-unavailable.png')});
 await desktop.close();desktop=null;
 const portable=resolve('软件本体（成品）/独砺-0.9.0-P4本机只读工具/Duli-0.9.0-Portable.exe');
 const report=join(evidence,'portable-startup.json');
 await new Promise((yes,no)=>{const child=spawn(portable,['--self-test','--data-dir='+join(root,'tmp/portable-'+randomUUID()),'--report='+report],{env,windowsHide:true,stdio:'ignore'});const timer=setTimeout(()=>no(Error('Portable startup exceeded 60s; inspect owned process before stopping')),60000);child.once('error',e=>{clearTimeout(timer);no(e);});child.once('exit',code=>{clearTimeout(timer);code===0?yes():no(Error('Portable exit '+code));});});
 const identity=JSON.parse(await readFile(report,'utf8'));assert.equal(identity.ok,true);assert.equal(identity.version,'0.9.0');assert.equal(identity.packaged,true);facts.push({case:'portable-wrapper-actual-startup',status:'PASS',version:identity.version,packaged:identity.packaged,unauthorizedApiStatus:identity.unauthorizedApiStatus});
 await writeFile(join(evidence,'runtime-boundaries.json'),JSON.stringify({facts,userDataUsed:false},null,2));console.log(JSON.stringify(facts,null,2));
}catch(error){await writeFile(join(evidence,'boundary-failure.json'),JSON.stringify({message:error.message,facts},null,2));throw error;}
finally{await desktop?.close();}
