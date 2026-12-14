import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {LocalCoordinator} from '../apps/zhiheng/server/modules/assets/coordinator.ts';
import {startTaskEnvironment} from './fixtures/p1312-environment.mjs';
const taskRoot=resolve('work/tasks/duli-p1516');
const admission=JSON.parse(await readFile(join(taskRoot,'evidence/environment-admission.json'),'utf8'));
assert.equal(admission.status,'GRANTED');
const runId=randomUUID(),root=join(taskRoot,'tmp','restricted-audit-'+runId);
await mkdir(root,{recursive:true});
const records=[],failures=[];let fixture,local,ordinaryCloud;
const master=randomBytes(32),data=join(root,'local');
const baseEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(SystemRoot|WINDIR|PATH|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE|COMSPEC)$/i.test(k)));
const cli=async(mode,env,id,request)=>new Promise((yes,no)=>{
 const child=spawn(process.execPath,['--import','tsx','scripts/duli-scheduler.mjs',mode,'enqueue',id,'verify','DULI-MIXED-INPUT:'+id,request],{cwd:resolve('.'),env:{...baseEnv,...env},windowsHide:true,stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
 child.once('error',no);child.once('close',(code,signal)=>{
  let diagnostic=output.replace(/postgres(?:ql)?:\/\/[^\s)]+/gi,'[database URL redacted]').replaceAll(master.toString('base64'),'[synthetic vault key redacted]');
  yes({pid:child.pid,code,signal,rejectionCode:output.match(/MIXED_PREPARATION_REQUIRED|ORDINARY_INPUT_LIMIT|RESTRICTED_MIXED_DISABLED/)?.[0]??null,diagnostic:diagnostic.slice(-1800)});
 });
});
function checkRecord(domain,entry,id,request,owner,counts,audits,response){
 const row={domain,entry,taskId:id,requestId:request,owner,counts,audits:audits.map(a=>({action:a.action,outcome:a.outcome,reason:a.reason,requestId:a.request_id,taskId:a.task_id,owner:a.owner_id,at:Number(a.at_ms)})),response};
 row.rejected=entry==='api'?response.status===409:response.code!==0&&response.rejectionCode!==null;
 row.noBusinessRecords=Object.values(counts).every(n=>Number(n)===0);
 row.correlatedDurableDenial=audits.some(a=>a.request_id===request&&a.owner_id===owner&&a.outcome==='DENY'&&Number(a.at_ms)>0);
 row.status=row.rejected&&row.noBusinessRecords&&row.correlatedDurableDenial?'PASS':'FAIL';
 records.push(row);if(row.status==='FAIL')failures.push(domain+'/'+entry);
}
const localFacts=(db,id,request)=>({counts:{tasks:db.prepare('SELECT count(*) n FROM sched_tasks WHERE id=?').get(id).n,executions:db.prepare('SELECT count(*) n FROM sched_executions WHERE task_id=?').get(id).n,artifacts:db.prepare('SELECT count(*) n FROM sched_artifacts WHERE task_id=?').get(id).n,archives:db.prepare('SELECT count(*) n FROM sched_archives a JOIN sched_artifacts f ON f.id=a.artifact_id WHERE f.task_id=?').get(id).n},audits:db.prepare('SELECT * FROM sched_security_audit WHERE request_id=?').all(request)});
async function cloudFacts(id,request){
 const counts=(await fixture.db.admin.query('SELECT (SELECT count(*) FROM hub.sched_tasks WHERE id=$1) tasks,(SELECT count(*) FROM hub.sched_executions WHERE task_id=$1) executions,(SELECT count(*) FROM hub.sched_artifacts WHERE task_id=$1) artifacts,(SELECT count(*) FROM hub.sched_archives a JOIN hub.sched_artifacts f ON f.id=a.artifact_id WHERE f.task_id=$1) archives',[id])).rows[0];
 const audits=(await fixture.db.admin.query('SELECT * FROM hub.sched_security_audit WHERE request_id=$1',[request])).rows;return{counts,audits};
}
try{
 local=new LocalCoordinator(join(data,'hub'),master,{workerPath:resolve('packages/scheduler/worker.mjs'),processScript:resolve('packages/scheduler/windows-process.ps1')});
 await local.call({trustedDesktop:true,method:'POST',url:'/tasks/enable',json:{}});
 const db=new DatabaseSync(join(data,'hub/hub.db'),{readOnly:true});
 const owner=String(db.prepare("SELECT v FROM meta WHERE k='owner'").get().v);
 const id=randomUUID(),request=randomUUID();let response={status:200};
 try{await local.call({trustedDesktop:true,method:'POST',url:'/tasks',json:{taskId:id,requestId:request,capability:'verify',input:'DULI-MIXED-INPUT:'+id}})}catch(e){response={status:e.status,code:e.code}}
 const facts=localFacts(db,id,request);checkRecord('SQLite','api',id,request,owner,facts.counts,facts.audits,response);
 const cliId=randomUUID(),cliRequest=randomUUID();const exit=await cli('local',{DULI_SCHED_DATA:data,CPA_VAULT_KEY:master.toString('base64')},cliId,cliRequest);
 const cliFacts=localFacts(db,cliId,cliRequest);checkRecord('SQLite','cli',cliId,cliRequest,owner,cliFacts.counts,cliFacts.audits,exit);db.close();
 await local.close();local=null;
 fixture=await startTaskEnvironment(root,{serverEntry:resolve('work/tasks/duli-p1516/cache/server/services/api/src/main.js')});
 const reg=await fetch(fixture.origin+'/api/v1/auth/register',{method:'POST',headers:{Origin:fixture.origin,'Content-Type':'application/json'},body:JSON.stringify({email:randomUUID()+'@p15.invalid',password:'OnlySynthetic-P15-Account!42',displayName:'P15合成用户'})});
 assert.equal(reg.status,201);const body=await reg.json(),cookie=reg.headers.get('set-cookie').split(';')[0];
 const cloudId=randomUUID(),cloudRequest=randomUUID();
 const denied=await fetch(fixture.origin+'/api/v2/hub/tasks',{method:'POST',headers:{Origin:fixture.origin,Cookie:cookie,'X-CSRF-Token':body.csrfToken,'Content-Type':'application/json'},body:JSON.stringify({taskId:cloudId,requestId:cloudRequest,capability:'verify',input:'DULI-MIXED-INPUT:'+cloudId})});
 const error=await denied.json(),cloud=await cloudFacts(cloudId,cloudRequest);
 checkRecord('PostgreSQL','api',cloudId,cloudRequest,body.user.id,cloud.counts,cloud.audits,{status:denied.status,code:error.code});
 const cloudCliId=randomUUID(),cloudCliRequest=randomUUID();
 const cloudExit=await cli('cloud',{SCHEDULER_DATABASE_URL:fixture.db.env.SCHEDULER_DATABASE_URL,DULI_SCHED_OWNER:body.user.id},cloudCliId,cloudCliRequest);
 const cloudCli=await cloudFacts(cloudCliId,cloudCliRequest);
 checkRecord('PostgreSQL','cli',cloudCliId,cloudCliRequest,body.user.id,cloudCli.counts,cloudCli.audits,cloudExit);
 // The new default account-side native adapter must still execute an ordinary
 // authorized task. This does not exercise the stopped rollback path.
 const normalId=randomUUID(),headers={Origin:fixture.origin,Cookie:cookie,'X-CSRF-Token':body.csrfToken,'Content-Type':'application/json'};
 const created=await fetch(fixture.origin+'/api/v2/hub/tasks',{method:'POST',headers,body:JSON.stringify({taskId:normalId,requestId:randomUUID(),capability:'verify',input:'P15 synthetic ordinary native cloud regression'})});
 assert.equal(created.status,200);
 let detail;const due=Date.now()+30000;
 do{const r=await fetch(fixture.origin+'/api/v2/hub/tasks/'+normalId,{headers});assert.equal(r.status,200);detail=await r.json();if(detail.status==='SUCCEEDED')break;await new Promise(r=>setTimeout(r,100));}while(Date.now()<due);
 assert.equal(detail.status,'SUCCEEDED');ordinaryCloud={taskId:normalId,status:detail.status,realAccountWorker:true,noExternalEffect:true};
}finally{
 await local?.close();await fixture?.close();
 const result={runId,utc:new Date().toISOString(),caseId:'P15-F23',scope:'Authenticated SQLite/PostgreSQL API and CLI denial subcases; not entire P15 matrix or Windows/Web UI acceptance',root,records,ordinaryCloud,status:records.length===4&&failures.length===0&&ordinaryCloud?'PASS':'FAIL',failures,restrictedMixedRemainsClosed:true};
 await writeFile(join(root,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
 if(result.status!=='PASS')process.exitCode=1;
}
