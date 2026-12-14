import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {LocalHub} from '../apps/zhiheng/server/modules/assets/local.ts';
import {sendExternal} from '../packages/scheduler/external.mjs';
import {startTaskEnvironment} from './fixtures/p1312-environment.mjs';
const root=resolve('work/tasks/duli-p1315-final'),run=randomUUID();
await mkdir(join(root,'evidence'),{recursive:true});
const paths=['packages/scheduler/src/convergence-policy.ts','packages/scheduler/src/task-api.ts','packages/scheduler/src/recovery-store.ts','packages/scheduler/external.mjs','apps/zhiheng/server/modules/assets/local.ts','apps/zhiheng/server/modules/assets/local-intake.ts','services/api/src/hub/router.ts','services/api/src/hub/uploads.ts','services/api/src/protected/router.ts','scripts/duli-scheduler.mjs','tests/p1315-final-isolation.mjs'];
const sha=b=>createHash('sha256').update(b).digest('hex');
const hashes=async()=>Object.fromEntries(await Promise.all(paths.map(async p=>[p,sha(await readFile(p))])));
const sourceStart=await hashes(),facts=[];let env,local;
let requests=0,calls=0;const target=createServer((_q,r)=>{requests++;r.end('{}');});
await new Promise(y=>target.listen(0,'127.0.0.1',y));
function spec(bytes){return {operationId:randomUUID(),filename:'ordinary.txt',name:'ordinary synthetic asset',size:bytes.length,sha256:sha(bytes),mime:'text/plain',category:'document',space:'private',sourceType:'private',rights:'private-use'};}
try{
  process.env.DULI_EFFECT_ENDPOINT='http://127.0.0.1:'+target.address().port;
  await assert.rejects(()=>sendExternal(async()=>{calls++;},'synthetic',null,null,null),/EXTERNAL_EFFECT_SAFETY_FROZEN/);
  assert.equal(calls,0);assert.equal(requests,0);facts.push({case:'product-send-before-config-budget-or-network',status:'PASS',calls,requests});
  for(const args of [['cloud','health'],['local','run','verify','--external'],['local','approve',randomUUID()]]){
    const child=spawn(process.execPath,['--import','tsx','scripts/duli-scheduler.mjs',...args],{windowsHide:true,env:{...process.env,SCHEDULER_DATABASE_URL:'postgres://invalid.invalid/no-connect'},stdio:['ignore','ignore','pipe']});
    let text='';child.stderr.on('data',b=>text+=b);const [code]=await once(child,'exit');assert.notEqual(code,0);
    assert.match(text,args[0]==='cloud'?/ACCOUNT_TASK_RECOVERY_FROZEN/:/EXTERNAL_EFFECT_SAFETY_FROZEN/);
    facts.push({case:'actual-cli-'+args.join('-'),status:'PASS',exit:code});
  }
  local=new LocalHub(join(root,'tmp',run,'local'),randomBytes(32));
  const localBefore=local.db.prepare('SELECT count(*) n FROM assets').get().n;
  await assert.rejects(()=>local.call({method:'POST',url:'/task-artifacts/'+randomUUID()+'/archive',uiChannel:'desktop'}),/TASK_ARCHIVE_SAFETY_FROZEN/);
  assert.equal(local.db.prepare('SELECT count(*) n FROM assets').get().n,localBefore);
  const bytes=Buffer.from('ordinary offline private learning material\n');
  const opened=(await local.call({method:'POST',url:'/imports',json:spec(bytes)})).json;
  await local.call({method:'PUT',url:'/imports/'+opened.id+'/parts/1',bytes});
  await local.call({method:'POST',url:'/imports/'+opened.id+'/finish'});
  assert.equal(local.db.prepare('SELECT count(*) n FROM assets').get().n,localBefore+1);
  facts.push({case:'real-local-archive-refused-private-import-preserved',status:'PASS'});
  process.env.PROTECTED_DATABASE_URL='postgres://invalid.invalid/blocked-before-init';
  process.env.DULI_PROTECTED_TEST='1';
  env=await startTaskEnvironment('work/tasks/duli-p1315-final');
  const login=await fetch(env.origin+'/api/v1/auth/login',{method:'POST',headers:{Origin:env.origin,'Content-Type':'application/json'},body:JSON.stringify({email:env.email,password:env.password})});
  assert.equal(login.status,200);const auth=await login.json(),cookie=login.headers.get('set-cookie').split(';')[0];
  const headers={Cookie:cookie,Origin:env.origin,'X-CSRF-Token':auth.csrfToken,'Content-Type':'application/json'};
  async function call(path,method='GET',body){const r=await fetch(env.origin+'/api/v2/hub'+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,body:await r.json()};}
  async function counts(){return (await env.db.admin.query('SELECT (SELECT count(*) FROM hub.sched_tasks)::int tasks,(SELECT count(*) FROM hub.sched_workers)::int workers,(SELECT count(*) FROM hub.sched_effects)::int effects,(SELECT count(*) FROM hub.sched_archives)::int archives')).rows[0];}
  const before=await counts();
  await env.db.admin.query('INSERT INTO hub.curators(id) VALUES($1)',[env.owner]);
  const published=await call('/imports','POST',{...spec(bytes),space:'public',rights:'public-distribution',sourceRef:'synthetic authorized source'});
  assert.equal(published.status,503,JSON.stringify(published));assert.equal(published.body.code,'PUBLIC_PUBLICATION_SAFETY_FROZEN');
  const grant=await call('/assets/'+randomUUID()+'/grant','POST',{grantee:randomUUID(),expiresAt:new Date(Date.now()+60000).toISOString(),revoked:false});
  assert.equal(grant.status,503,JSON.stringify(grant));assert.equal(grant.body.code,'CROSS_USER_GRANT_SAFETY_FROZEN');
  facts.push({case:'real-curator-public-publish-and-positive-grant-denied',status:'PASS'});
  const caps=await call('/tasks/capabilities');assert.equal(caps.status,200);assert.equal(caps.body.canCreate,false);assert.equal(caps.body.canControl,false);assert.equal(caps.body.canUseLocalFiles,false);assert.equal(caps.body.unavailableReason,'ACCOUNT_TASK_RECOVERY_FROZEN');
  for(const path of ['/tasks','/scheduling/jobs','/scheduling/jobs/'+randomUUID()+'/resume','/task-artifacts/'+randomUUID()+'/approve','/task-artifacts/'+randomUUID()+'/archive']){
    const r=await call(path,'POST',{});assert.equal(r.status,503,JSON.stringify(r));assert.equal(r.body.code,'ACCOUNT_TASK_RECOVERY_FROZEN');facts.push({case:'real-account-http-'+path.replace(/[a-f0-9-]{36}/g,'ID'),status:'PASS'});
  }
  for(const path of ['/protected/trust','/protected/internal/material','/protected/devices/challenge']){
    const r=await call(path,path.endsWith('trust')?'GET':'POST',path.endsWith('trust')?undefined:{});assert.equal(r.status,503);assert.equal(r.body.code,'PROTECTED_RELEASE_SAFETY_FROZEN');facts.push({case:'real-protected-http-'+path,status:'PASS'});
  }
  await new Promise(y=>setTimeout(y,1300));const after=await counts();assert.deepEqual(after,before);facts.push({case:'actual-pg-no-new-tasks-workers-effects-archives',status:'PASS',before,after});
  const cloudOpened=await call('/imports','POST',spec(bytes));assert.equal(cloudOpened.status,200,JSON.stringify(cloudOpened));
  const part=await fetch(env.origin+'/api/v2/hub/imports/'+cloudOpened.body.id+'/parts/1',{method:'PUT',headers:{...headers,'Content-Type':'application/octet-stream'},body:bytes});assert.equal(part.status,200);
  const finished=await call('/imports/'+cloudOpened.body.id+'/finish','POST',{});assert.equal(finished.status,200,JSON.stringify(finished));
  facts.push({case:'actual-pg-s3-ordinary-private-import-preserved',status:'PASS'});
}catch(e){facts.push({case:'suite',status:'FAIL',error:e.message});process.exitCode=1;}
finally{
  await local?.close();await env?.close();await new Promise(y=>target.close(y));
  const sourceEnd=await hashes(),changedDuringRun=paths.filter(p=>sourceStart[p]!==sourceEnd[p]);if(changedDuringRun.length)process.exitCode=1;
  const path=join(root,'evidence','isolation-'+run+'.json');await writeFile(path,JSON.stringify({utc:new Date().toISOString(),scope:'Current product-entry freeze only; not full recovery/41-case acceptance',sourceStart,sourceEnd,changedDuringRun,facts},null,2));console.log(JSON.stringify({facts,evidence:path}));
}
