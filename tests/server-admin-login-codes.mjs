import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import http from 'node:http';
import pg from 'pg';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const task=resolve('work/tasks/admin-login-backend'), fixture=join(task,'tmp','postgres-'+randomUUID());
const require=createRequire(import.meta.url),build=join(task,'cache/api-build');
const {createApplication}=require(join(build,'services/api/src/main.js'));
const {Identity}=require(join(build,'services/api/src/identity.js'));
const {AdminLoginCodes}=require(join(build,'services/api/src/admin-login-codes.js'));
let database,runtime,base,origin,generation=randomUUID();
let pipe, secret, generationFile, admin, ordinary;
async function check(name,work){await work();console.log('PASS '+name);}
async function socket(path,{method='GET',value,auth=secret,raw}={}){
 const content=raw??(value===undefined?undefined:JSON.stringify(value));
 return new Promise((yes,no)=>{const req=http.request({socketPath:pipe,path,method,headers:{...(auth?{Authorization:'Bearer '+auth}:{}),...(content===undefined?{}:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(content)})}},res=>{
  const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{let data;try{data=JSON.parse(Buffer.concat(chunks).toString());}catch{}yes({status:res.statusCode,data,headers:res.headers});});
 });req.on('error',no);if(content!==undefined)req.write(content);req.end();});
}
async function request(path,{user,token,method='GET',body}={}){
 const response=await fetch(origin+'/api/v1'+path,{method,headers:{Origin:origin,...(body===undefined?{}:{'Content-Type':'application/json'}),
  ...(user?{Cookie:user.cookie,'X-CSRF-Token':user.csrf,'X-Account-Id':user.id}:{}),'X-Duli-Generation':generation,...(token?{'X-Duli-Control-Token':token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 return{status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
}
function expect(result,status,code){assert.equal(result.status,status,JSON.stringify(result.data));if(code)assert.equal(result.data.code,code);return result.data;}
async function register(name){const credentials={email:randomUUID()+'@example.test',password:'Synthetic-'+randomUUID()};const r=await request('/auth/register',{method:'POST',body:{...credentials,displayName:name}});const d=expect(r,201);return{id:d.user.id,cookie:r.cookie,csrf:d.csrfToken,credentials};}
async function login(user,code){const r=await request('/auth/login',{method:'POST',body:{...user.credentials,...(code?{adminCode:code}:{})}});if(r.status!==200)return r;return{...r,user:{...user,cookie:r.cookie,csrf:r.data.csrfToken}};}
async function reauth(user,scope='platform-admin'){return request('/governance/reauth',{user,method:'POST',body:{password:user.credentials.password,scope}});}
async function status(){return expect(await socket('/v1/status'),200);}
async function codeIssue(owner,code='12345678'){const s=await status(),a=s.admins.find(x=>x.id===owner);assert.ok(a);const value={ownerId:owner,challengeId:randomUUID(),code,expectedSettingsRevision:a.settingsRevision};return{value,result:await socket('/v1/issue',{method:'POST',value})};}
async function forceExpired(owner){await base.query("UPDATE governance.admin_login_challenges SET expires_at=clock_timestamp()-interval '1 second' WHERE owner_id=$1 AND state IN ('active','locked','reserved')",[owner]);}
async function operator(target,command,newHash=null){return base.query('SELECT governance.operator_command($1,$2,$3,$4,$5)',[target,command,newHash,'合成管理员验证码验证',randomUUID()]);}

try {
 await mkdir(join(task,'tmp'),{recursive:true});await mkdir(fixture,{recursive:true});
 database=await startDatabase({directory:fixture});
 await check('all migrations including 045 apply in the full chain',async()=>{
  const row=(await database.admin.query("SELECT count(*) n FROM public.schema_migrations WHERE version='045_admin_login_challenges.sql'")).rows[0];assert.equal(row.n,'1');
 });
 // The deployed database deliberately omits 041-044. Build that chain separately in the same disposable cluster.
 const dbName='admin_test_'+randomUUID().replaceAll('-','');
 await database.admin.query(`CREATE DATABASE ${dbName}`);
 base=new pg.Client({...database.admin.connectionParameters,password:database.admin.password,database:dbName});await base.connect();
 for(const name of (await readdir(resolve('services/api/migrations'))).filter(n=>n.endsWith('.sql')).sort()){
  if(name>='041'&&name<'045')continue;
  await base.query(await readFile(resolve('services/api/migrations',name),'utf8'));
 }
 await check('001-040 plus 045 apply without S4 041-044',async()=>{
  const result=await base.query("SELECT to_regclass('governance.admin_login_challenges') t,to_regclass('hub.publication_projections') s");assert.ok(result.rows[0].t);assert.equal(result.rows[0].s,null);
 });
 const urls={};for(const [key,value] of Object.entries(database.env)){if(key.endsWith('_DATABASE_URL')){const u=new URL(value);u.pathname='/'+dbName;urls[key]=u.toString();}else urls[key]=value;}
 const port=await freePort();origin='http://127.0.0.1:'+port;generationFile=join(fixture,'generation');await writeFile(generationFile,generation);
 secret=randomBytes(32).toString('hex');const keyFile=join(fixture,'admin.key');await writeFile(keyFile,secret);
 pipe=process.platform==='win32'?'\\\\.\\pipe\\duli-admin-test-'+randomUUID():join(fixture,'control.sock');
 Object.assign(process.env,urls,{PUBLIC_ORIGIN:origin,NODE_ENV:'test',DISABLE_WORKER:'1',SCHEDULER_DATABASE_URL:'',DULI_CONTROL_SCOPE:'account-learning',DULI_SYNC_GENERATION_FILE:generationFile,DULI_ADMIN_CONTROL_SOCKET:pipe,DULI_ADMIN_CONTROL_KEY_FILE:keyFile});
 runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');
 admin=await register('管理员测试');ordinary=await register('普通账号测试');
 await operator(admin.id,'bootstrap-admin');
 if(process.env.DULI_ADMIN_FOCUSED==='1'){
  expect(await socket('/v1/activate',{method:'POST',value:{generation,operationId:randomUUID()}}),200);
  await check('wall-clock rollback keeps the latest issued code and its lock authoritative',async()=>{
   const first=await codeIssue(admin.id,'10101010');expect(first.result,200);
   await base.query("UPDATE governance.admin_login_challenges SET issued_at=clock_timestamp()+interval '2 hours' WHERE id=$1",[first.value.challengeId]);
   const second=await codeIssue(admin.id,'20202020');expect(second.result,200);
   const rows=await base.query('SELECT id,issued_at,issued_sequence,state FROM governance.admin_login_challenges WHERE id=ANY($1::uuid[])',[ [first.value.challengeId,second.value.challengeId] ]);
   const a=rows.rows.find(x=>x.id===first.value.challengeId),b=rows.rows.find(x=>x.id===second.value.challengeId);
   assert.ok(a.issued_at>b.issued_at);assert.ok(BigInt(a.issued_sequence)<BigInt(b.issued_sequence));assert.equal(a.state,'superseded');
   let challenge=(await status()).admins.find(x=>x.id===admin.id).challenge;
   assert.equal(challenge.id,second.value.challengeId);assert.equal(challenge.status,'ACTIVE');assert.equal(challenge.available,true);
   for(let i=0;i<5;i++)expect(await login(admin,'90909090'),401,'ADMIN_CODE_INVALID');
   challenge=(await status()).admins.find(x=>x.id===admin.id).challenge;assert.equal(challenge.status,'LOCKED');
   assert.equal((await codeIssue(admin.id,'30303030')).result.data.code,'ADMIN_CHALLENGE_BUSY');
  });
  let firstChange;
  await check('replaying an older settings receipt preserves a newer active code',async()=>{
   firstChange={ownerId:admin.id,intervalSeconds:45,expectedSettingsRevision:1,operationId:randomUUID()};
   const first=expect(await socket('/v1/settings',{method:'POST',value:firstChange}),200);assert.equal(first.settingsRevision,2);
   const next={ownerId:admin.id,intervalSeconds:60,expectedSettingsRevision:2,operationId:randomUUID()};
   assert.equal(expect(await socket('/v1/settings',{method:'POST',value:next}),200).settingsRevision,3);
   const issued=await codeIssue(admin.id,'30303030');expect(issued.result,200);
   assert.deepEqual(expect(await socket('/v1/settings',{method:'POST',value:firstChange}),200),first);
   const a=(await status()).admins.find(x=>x.id===admin.id);assert.equal(a.settingsRevision,3);
   assert.equal(a.challenge.id,issued.value.challengeId);assert.equal(a.challenge.status,'ACTIVE');assert.equal(a.challenge.available,true);
   assert.equal((await login(admin,'30303030')).status,200);
  });
  await check('replaying an older settings receipt preserves a newer pending deadline',async()=>{
   let tick=1000,uncertain=2;const real=runtime.db.identity;
   const proxy={identity:{query:async(sql,values)=>{const result=await real.query(sql,values);
    if(sql.includes('admin_login_issue')&&uncertain>0){uncertain--;throw Error('SYNTHETIC_COMMIT_UNKNOWN');}return result;}}};
   const codes=new AdminLoginCodes(proxy,generation,Buffer.from(secret,'hex'),{monotonic:()=>tick});
   const input={ownerId:admin.id,challengeId:randomUUID(),code:'40404040',expectedSettingsRevision:3};
   await assert.rejects(()=>codes.issue(input));assert.equal(uncertain,0);
   tick+=10000;assert.equal((await codes.settings(firstChange)).settingsRevision,2);
   const issued=await codes.issue(input);assert.equal(issued.available,true);assert.ok(issued.remainingMs<=50000);
   tick+=50001;assert.equal((await codes.status()).admins.find(x=>x.id===admin.id).challenge.status,'EXPIRED');
  });
 } else {
 let oldControl=expect(await reauth(admin),200).token;
 await check('socket authorization, strict input, body limit and no-store',async()=>{
  assert.equal((await socket('/v1/status',{auth:'0'.repeat(64)})).status,401);
  const s=await socket('/v1/status');assert.equal(s.status,200);assert.equal(s.headers['cache-control'],'no-store');
  assert.equal((await socket('/v1/status',{method:'POST',value:{}})).status,404);
  assert.equal((await socket('/v1/issue',{method:'POST',value:{junk:true}})).status,400);
  assert.equal((await socket('/v1/issue',{method:'POST',raw:'x'.repeat(4097)})).status,413);
 });
 await check('activation revokes old controls and ordinary login remains compatible',async()=>{
  const op={generation,operationId:randomUUID()};expect(await socket('/v1/activate',{method:'POST',value:op}),200);
  assert.deepEqual(expect(await socket('/v1/activate',{method:'POST',value:op}),200),{enforced:true});
  expect(await reauth(admin),403,'ADMIN_LOGIN_REQUIRED');
  expect(await request('/governance/accounts/'+ordinary.id,{user:admin,token:oldControl}),403,'CONTROL_SESSION_REQUIRED');
  expect(await request('/auth/me',{user:ordinary}),200);
  assert.equal((await login(ordinary)).status,200);expect(await login(admin),401,'ADMIN_CODE_UNAVAILABLE');
  const passwordHash=(await base.query('SELECT password_hash FROM identity.users WHERE id=$1',[admin.id])).rows[0].password_hash;
  await assert.rejects(()=>base.query('SELECT governance.confirm_login($1,$2)',[admin.id,passwordHash]),e=>e.message==='ADMIN_CODE_REQUIRED');
 });
 await check('failed attempts commit, lock the code, and cannot rotate early',async()=>{
  const {result}=await codeIssue(admin.id);expect(result,200);for(let i=0;i<4;i++)expect(await login(admin,'87654321'),401,'ADMIN_CODE_INVALID');
  expect(await login(admin),401,'ADMIN_CODE_INVALID');const a=(await status()).admins.find(x=>x.id===admin.id);assert.equal(a.challenge.status,'LOCKED');
  assert.equal((await base.query('SELECT failures FROM governance.admin_login_challenges WHERE id=$1',[a.challenge.id])).rows[0].failures,5);
  const records=(await base.query("SELECT row_to_json(c)::text challenge,(SELECT json_agg(row_to_json(x))::text FROM (SELECT action,reason FROM governance.audit WHERE action='ADMIN_LOGIN') x) audit FROM governance.admin_login_challenges c WHERE id=$1",[a.challenge.id])).rows[0];
  assert.equal(records.challenge.includes('12345678'),false);assert.equal(records.audit.includes('12345678'),false);assert.equal(records.audit.includes('87654321'),false);
  assert.equal((await codeIssue(admin.id)).result.data.code,'ADMIN_CHALLENGE_BUSY');
  expect(await login(admin,'12345678'),401,'ADMIN_CODE_UNAVAILABLE');await forceExpired(admin.id);
 });
 await check('one code admits exactly one concurrent login and old codes fail',async()=>{
  expect((await codeIssue(admin.id)).result,200);
  const results=await Promise.all([login(admin,'12345678'),login(admin,'12345678')]);assert.equal(results.filter(x=>x.status===200).length,1);assert.equal(results.filter(x=>x.status!==200).length,1);
  admin=results.find(x=>x.status===200).user;assert.equal((await status()).admins.find(x=>x.id===admin.id).challenge.status,'CONSUMED');
  expect(await login(admin,'12345678'),401,'ADMIN_CODE_UNAVAILABLE');
 });
 await check('settings compare-and-swap is idempotent and invalidates the prior code',async()=>{
  const issued=await codeIssue(admin.id,'22222222');expect(issued.result,200);const a=(await status()).admins.find(x=>x.id===admin.id);
  const change={ownerId:admin.id,intervalSeconds:60,expectedSettingsRevision:a.settingsRevision,operationId:randomUUID()};
  const first=expect(await socket('/v1/settings',{method:'POST',value:change}),200);assert.equal(first.intervalSeconds,60);assert.equal(first.settingsRevision,a.settingsRevision+1);
  assert.deepEqual(expect(await socket('/v1/settings',{method:'POST',value:change}),200),first);
  assert.equal((await socket('/v1/settings',{method:'POST',value:{...change,operationId:randomUUID()}})).data.code,'ADMIN_VERSION_CONFLICT');
  expect(await login(admin,'22222222'),401,'ADMIN_CODE_UNAVAILABLE');
  expect((await codeIssue(admin.id,'99999999')).result,200);
  assert.deepEqual(expect(await socket('/v1/settings',{method:'POST',value:change}),200),first);
  assert.equal((await status()).admins.find(x=>x.id===admin.id).challenge.status,'ACTIVE');
 });
 await check('a pre-grant ordinary session cannot gain platform administration',async()=>{
  const token=expect(await reauth(admin),200).token;
  const role=await request('/governance/roles',{user:admin,token,method:'POST',body:{operationId:randomUUID(),targetId:ordinary.id,active:true,expectedRevision:0,reason:'合成角色变化'}});assert.equal(expect(role,200).status,'APPLIED');
  expect(await reauth(ordinary),403,'ADMIN_LOGIN_REQUIRED');
  const issued=await codeIssue(ordinary.id,'33333333');expect(issued.result,200);const next=await login(ordinary,'33333333');assert.equal(next.status,200);ordinary=next.user;
  const own=expect(await reauth(ordinary),200).token;
  assert.equal(expect(await request('/governance/roles',{user:admin,token,method:'POST',body:{operationId:randomUUID(),targetId:ordinary.id,active:false,expectedRevision:1,reason:'合成角色变化'}}),200).status,'APPLIED');
  expect(await request('/governance/accounts/'+admin.id,{user:ordinary,token:own}),403,'CONTROL_SESSION_REQUIRED');
  assert.equal(expect(await request('/governance/roles',{user:admin,token,method:'POST',body:{operationId:randomUUID(),targetId:ordinary.id,active:true,expectedRevision:2,reason:'合成角色变化'}}),200).status,'APPLIED');
  expect(await reauth(ordinary),403,'ADMIN_LOGIN_REQUIRED');
 });
 await check('password revision invalidates previously issued challenge',async()=>{
  expect((await codeIssue(admin.id,'44444444')).result,200);
  const newPassword='Synthetic-new-'+randomUUID(), encoded=await new Identity(runtime.db,generation).passwordHash(newPassword);
  await operator(admin.id,'reset-password',encoded);admin.credentials.password=newPassword;
  assert.equal((await status()).admins.find(x=>x.id===admin.id).challenge.status,'STALE');
  expect(await login(admin,'44444444'),401,'ADMIN_CODE_UNAVAILABLE');
 });
 await check('restart and recovery generation invalidate retained database challenges',async()=>{
  expect((await codeIssue(admin.id,'55555555')).result,200);const first=await status();await runtime.close();runtime=undefined;
  runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');const second=await status();assert.notEqual(first.bootId,second.bootId);
  assert.equal(second.admins.find(x=>x.id===admin.id).challenge.status,'STALE');expect(await login(admin,'55555555'),401,'ADMIN_CODE_UNAVAILABLE');
  expect((await codeIssue(admin.id,'66666666')).result,200);await runtime.close();runtime=undefined;generation=randomUUID();await writeFile(generationFile,generation);
  runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');assert.equal((await status()).admins.find(x=>x.id===admin.id).challenge.status,'STALE');
  expect(await login(admin,'66666666'),401,'ADMIN_CODE_UNAVAILABLE');
 });
 await check('preflight errors avoid fences, reservations block rotation, and monotonic expiry never revives',async()=>{
  let tick=1000, enteredResolve, releaseResolve;const entered=new Promise(r=>enteredResolve=r),release=new Promise(r=>releaseResolve=r);
  const codes=new AdminLoginCodes(runtime.db,generation,Buffer.from(secret,'hex'),{monotonic:()=>tick});
  const identity=new Identity(runtime.db,generation,codes);let fences=0;
  identity.setProtectionFence(async()=>{fences++;enteredResolve();await release;});
  const req={cookies:{[identity.cookieName]:ordinary.cookie.split('=')[1]},get:()=>''};
  const res={cookie(){},setHeader(){}};const a=(await codes.status()).admins.find(x=>x.id===admin.id);
  const id=randomUUID();await codes.issue({ownerId:admin.id,challengeId:id,code:'77777777',expectedSettingsRevision:a.settingsRevision});
  await assert.rejects(()=>identity.login({...admin.credentials,adminCode:'00000000'},req,res));assert.equal(fences,0);
  await assert.rejects(()=>identity.login(admin.credentials,req,res));assert.equal(fences,0);
  const pending=identity.login({...admin.credentials,adminCode:'77777777'},req,res);await entered;
  const reserved=(await codes.status()).admins.find(x=>x.id===admin.id).challenge;assert.equal(reserved.status,'RESERVED');assert.equal(reserved.available,false);
  await assert.rejects(()=>codes.issue({ownerId:admin.id,challengeId:randomUUID(),code:'88888888',expectedSettingsRevision:a.settingsRevision}),e=>e.message==='ADMIN_CHALLENGE_BUSY');
  tick+=61000;assert.equal((await codes.status()).admins.find(x=>x.id===admin.id).challenge.status,'EXPIRED');
  releaseResolve();await assert.rejects(()=>pending);assert.equal(fences,1);tick+=1000;
  assert.equal((await codes.status()).admins.find(x=>x.id===admin.id).challenge.status,'EXPIRED');
  const audit=(await base.query("SELECT reason FROM governance.audit WHERE action='ADMIN_LOGIN_POST_RESERVATION' ORDER BY id DESC LIMIT 1")).rows[0];
  assert.equal(audit.reason,'EXPIRED:PROTECTION_CONFIRMED');
 });
 await check('a failed external fence is reported separately from an expired reservation',async()=>{
  await forceExpired(admin.id);const codes=new AdminLoginCodes(runtime.db,generation,Buffer.from(secret,'hex'));
  const identity=new Identity(runtime.db,generation,codes);identity.setProtectionFence(async()=>{throw Error('SYNTHETIC_FENCE_UNCONFIRMED');});
  const a=(await codes.status()).admins.find(x=>x.id===admin.id);
  await codes.issue({ownerId:admin.id,challengeId:randomUUID(),code:'12121212',expectedSettingsRevision:a.settingsRevision});
  const req={cookies:{[identity.cookieName]:ordinary.cookie.split('=')[1]},get:()=>''},res={cookie(){},setHeader(){}};
  await assert.rejects(()=>identity.login({...admin.credentials,adminCode:'12121212'},req,res));
  const audit=(await base.query("SELECT reason FROM governance.audit WHERE action='ADMIN_LOGIN_POST_RESERVATION' ORDER BY id DESC LIMIT 1")).rows[0];
  assert.equal(audit.reason,'FENCE_UNCONFIRMED:PROTECTION_UNCONFIRMED');
 });
 await check('expiry uses database time after waiting for the login lock',async()=>{
  await forceExpired(admin.id);let fences=0;const codes=new AdminLoginCodes(runtime.db,generation,Buffer.from(secret,'hex'));
  const identity=new Identity(runtime.db,generation,codes);identity.setProtectionFence(async()=>{fences++;});
  const a=(await codes.status()).admins.find(x=>x.id===admin.id);
  await codes.issue({ownerId:admin.id,challengeId:randomUUID(),code:'43214321',expectedSettingsRevision:a.settingsRevision});
  await base.query('BEGIN');await base.query('SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE');
  await base.query("UPDATE governance.admin_login_challenges SET expires_at=clock_timestamp()+interval '250 milliseconds' WHERE owner_id=$1 AND state='active'",[admin.id]);
  const req={cookies:{[identity.cookieName]:ordinary.cookie.split('=')[1]},get:()=>''},res={cookie(){},setHeader(){}};
  const pending=identity.login({...admin.credentials,adminCode:'43214321'},req,res).then(()=>false,()=>true);
  await new Promise(r=>setTimeout(r,450));await base.query('COMMIT');assert.equal(await pending,true);assert.equal(fences,0);
 });
 await check('unknown issue and settings commits reconcile by stable operation identifier',async()=>{
  await forceExpired(admin.id);const real=runtime.db.identity;let issueFault=true,settingsFault=true;
  const proxy={identity:{query:async(sql,values)=>{const result=await real.query(sql,values);
   if(sql.includes('admin_login_issue')&&issueFault){issueFault=false;throw Error('SYNTHETIC_COMMIT_UNKNOWN');}
   if(sql.includes('admin_login_settings_set')&&settingsFault){settingsFault=false;throw Error('SYNTHETIC_COMMIT_UNKNOWN');}
   return result;}}};
  const codes=new AdminLoginCodes(proxy,generation,Buffer.from(secret,'hex'));const a=(await codes.status()).admins.find(x=>x.id===admin.id);
  const issued=await codes.issue({ownerId:admin.id,challengeId:randomUUID(),code:'24682468',expectedSettingsRevision:a.settingsRevision});assert.equal(issued.available,true);assert.equal(issueFault,false);
  const changed=await codes.settings({ownerId:admin.id,intervalSeconds:30,expectedSettingsRevision:a.settingsRevision,operationId:randomUUID()});assert.equal(changed.settingsRevision,a.settingsRevision+1);assert.equal(settingsFault,false);
 });
 await check('missing secret fails closed for administrators without blocking ordinary accounts',async()=>{
  await runtime.close();runtime=undefined;process.env.DULI_ADMIN_CONTROL_KEY_FILE=join(fixture,'missing-key');delete process.env.DULI_ADMIN_CONTROL_SOCKET;
  runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');
  expect(await login(admin,'24682468'),401,'ADMIN_CODE_UNAVAILABLE');const learner=await register('无密钥普通账号');assert.equal((await login(learner)).status,200);
  const identity=new Identity(runtime.db,generation);identity.setProtectionFence(async()=>{});
  const req={cookies:{[identity.cookieName]:learner.cookie.split('=')[1]},get:()=>''},res={cookie(){},setHeader(){}};
  await Promise.race([Promise.all(Array.from({length:8},()=>identity.login(learner.credentials,req,res))),new Promise((_,reject)=>setTimeout(()=>reject(Error('POOL_STARVATION')),5000).unref())]);
 });
 }
 console.log('PASS complete admin login PostgreSQL integration');
} finally {if(runtime)await runtime.close();if(base)await base.end();if(database)await database.stop();}
