import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import pg from 'pg';
import { startDatabase, freePort } from '../scripts/database-runtime.mjs';

const task=resolve(process.env.DULI_SERVER_TEST_TASK ?? 'work/tasks/duli-server-s61-20261110'),fixture=join(task,'tmp/postgres-'+randomUUID());
const require=createRequire(import.meta.url),build=join(task,'tmp/api-build');
const {createApplication}=require(join(build,'services/api/src/main.js'));
const {Identity}=require(join(build,'services/api/src/identity.js'));
const results=[];let database,runtime,origin,generation=randomUUID();
async function check(name,work){try{await work();results.push({name,status:'PASS'});console.log('PASS '+name);}catch(error){results.push({name,status:'FAIL',detail:String(error.message).split('\n')[0].slice(0,180)});console.error('FAIL '+name);throw error;}}
async function request(path,{user,token,method='GET',body,owner=user?.id,gen=generation,csrf=true}={}){
 const response=await fetch(origin+'/api/v1'+path,{method,headers:{Origin:origin,...(body===undefined?{}:{'Content-Type':'application/json'}),...(user?{Cookie:user.cookie,...(csrf?{'X-CSRF-Token':user.csrf}:{})}:{}),...(owner?{'X-Account-Id':owner}:{}),...(gen?{'X-Duli-Generation':gen}:{}),...(token?{'X-Duli-Control-Token':token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 const data=await response.json().catch(()=>null);return{status:response.status,data,cookie:response.headers.get('set-cookie')?.split(';')[0]};
}
function expect(result,status,code){assert.equal(result.status,status,JSON.stringify({actual:result.status,code:result.data?.code}));if(code)assert.equal(result.data.code,code);return result.data;}
async function register(label){const credentials={email:randomUUID()+'@example.test',password:'Synthetic-'+randomUUID()};const result=await request('/auth/register',{method:'POST',body:{...credentials,displayName:label}});const data=expect(result,201);return{id:data.user.id,cookie:result.cookie,csrf:data.csrfToken,credentials};}
async function login(user){const result=await request('/auth/login',{method:'POST',body:user.credentials});const data=expect(result,200);return{...user,cookie:result.cookie,csrf:data.csrfToken};}
async function reauth(user,scope='platform-admin',password=user.credentials.password){return request('/governance/reauth',{user,method:'POST',body:{password,scope}});}
async function state(user,token){return expect(await request('/governance/state',{user,token}),200);}
async function role(user,token,targetId,active,expectedRevision,operationId=randomUUID()){
 const command={operationId,targetId,active,expectedRevision,reason:'合成角色验证'};
 return{command,result:await request('/governance/roles',{user,token,method:'POST',body:command})};
}
async function operator(target,command,passwordHash=null){return(await database.admin.query('SELECT governance.operator_command($1,$2,$3,$4,$5) result',[target,command,passwordHash,'合成受控运维验证',randomUUID()])).rows[0].result;}
async function waitForBlockedLogin(){for(let i=0;i<100;i++){await database.admin.query('SELECT pg_stat_clear_snapshot()');const row=(await database.admin.query("SELECT count(*) n FROM pg_stat_activity WHERE query LIKE 'SELECT governance.confirm_login%' AND wait_event_type='Lock'")).rows[0];if(Number(row.n)>0)return;await new Promise(done=>setTimeout(done,20));}throw Error('LOGIN_DID_NOT_REACH_CONTROLLED_LOCK');}

try{
 await mkdir(join(task,'evidence'),{recursive:true});await mkdir(fixture,{recursive:true});
 database=await startDatabase({directory:fixture});
 const port=await freePort();origin='http://127.0.0.1:'+port;
 const generationFile=join(fixture,'generation');await writeFile(generationFile,generation);
 Object.assign(process.env,database.env,{PUBLIC_ORIGIN:origin,NODE_ENV:'test',DISABLE_WORKER:'1',SCHEDULER_DATABASE_URL:'',DULI_CONTROL_SCOPE:'account-learning',DULI_SYNC_GENERATION_FILE:generationFile});
 runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');
 let a=await register('治理甲'),b=await register('治理乙'),c=await register('治理丙');
 let adminToken,bToken,securityToken;
 await check('existing authentication remains compatible and defaults to ordinary accounts',async()=>{
  assert.equal((await state(a)).role.active,false);assert.equal((await state(a)).initialized,false);a=await login(a);
  expect(await request('/notes',{user:a}),200);
  expect(await request('/governance/state',{user:a,owner:b.id}),409,'ACCOUNT_CHANGED');
 });
 await check('runtime database roles cannot bypass governance tables or operator functions',async()=>{
  const identity=new pg.Client({connectionString:database.env.IDENTITY_DATABASE_URL}),app=new pg.Client({connectionString:database.env.APP_DATABASE_URL});await identity.connect();await app.connect();
  try{
   for(const sql of ['SELECT * FROM governance.role_grants',`SELECT governance.operator_command('${a.id}','bootstrap-admin',NULL,'invalid',gen_random_uuid())`,`UPDATE identity.users SET password_hash='invalid' WHERE id='${a.id}'`])await assert.rejects(()=>identity.query(sql),error=>error.code==='42501');
   await assert.rejects(()=>app.query('SELECT * FROM governance.audit'),error=>error.code==='42501');
   await assert.rejects(()=>identity.query("SELECT governance.denied(NULL,NULL,NULL,'X','X',NULL)"),error=>error.code==='42501');
  }finally{await identity.end();await app.end();}
 });
 await check('ordinary users cannot obtain admin scope and password failures are audited',async()=>{
  expect(await reauth(a),403,'PLATFORM_ADMIN_REQUIRED');
  expect(await reauth(a,'account-security','Synthetic-wrong-password'),403,'INVALID_CREDENTIALS');
  const audit=expect(await request('/governance/audit',{user:a}),200);assert.ok(audit.items.some(row=>row.reason==='INVALID_CREDENTIALS'));
  expect(await request('/governance/roles',{user:a,method:'POST',body:{operationId:randomUUID(),targetId:b.id,active:true,expectedRevision:0,reason:'拒绝提权'}}),403,'CONTROL_SESSION_REQUIRED');
 });
 await check('bootstrap is single-use even under two concurrent operator connections',async()=>{
  const other=new pg.Client(database.admin.connectionParameters);await other.connect();
  try{const output=await Promise.allSettled([operator(a.id,'bootstrap-admin'),other.query('SELECT governance.operator_command($1,$2,$3,$4,$5)',[a.id,'bootstrap-admin',null,'合成并发初始化',randomUUID()])]);assert.equal(output.filter(x=>x.status==='fulfilled').length,1);assert.equal(output.filter(x=>x.status==='rejected').length,1);}finally{await other.end();}
  assert.equal((await state(a)).role.active,true);assert.equal((await state(b)).role.active,false);
 });
 await check('operator operation retries reuse their original audit fact without another role change',async()=>{
  const previous=(await database.admin.query("SELECT operation_id,reason FROM governance.audit WHERE actor_id IS NULL AND action='BOOTSTRAP_ADMIN' AND subject_id=$1",[a.id])).rows[0];
  const receipt=(await database.admin.query('SELECT governance.operator_command($1,$2,$3,$4,$5) result',[a.id,'bootstrap-admin',null,previous.reason,previous.operation_id])).rows[0].result;
  assert.equal(receipt.reused,true);assert.equal((await state(a)).role.revision,1);
  await assert.rejects(()=>database.admin.query('SELECT governance.operator_command($1,$2,$3,$4,$5)',[b.id,'bootstrap-admin',null,previous.reason,previous.operation_id]),error=>error.message==='OPERATOR_IDEMPOTENCY_CONFLICT');
 });
 await check('short authorization is bound to scope, account, base session, CSRF and generation',async()=>{
  expect(await request('/governance/reauth',{user:a,method:'POST',body:{password:a.credentials.password,scope:'platform-admin'},csrf:false}),403,'CSRF_REJECTED');
  expect(await request('/governance/reauth',{user:a,method:'POST',body:{password:a.credentials.password,scope:'platform-admin'},gen:randomUUID()}),409,'RECOVERY_GENERATION_CHANGED');
  adminToken=expect(await reauth(a),200).token;assert.match(adminToken,/^[a-f0-9]{64}$/);
  const active=await state(a,adminToken);assert.equal(active.controlSession.scope,'platform-admin');assert.ok(Date.parse(active.controlSession.expiresAt)-Date.now()<=600000);
  expect(await request('/governance/accounts/'+c.id,{user:b,token:adminToken}),403,'CONTROL_SESSION_REQUIRED');
  securityToken=expect(await reauth(a,'account-security'),200).token;
  expect(await request('/governance/accounts/'+c.id,{user:a,token:securityToken}),403,'CONTROL_SESSION_REQUIRED');
  const found=expect(await request('/governance/accounts/'+c.id,{user:a,token:adminToken}),200);assert.equal(found.id,c.id);assert.equal('password_hash'in found,false);
 });
 await check('last administrator protection, stable operation replay and conflicting payload rejection',async()=>{
  const last=await role(a,adminToken,a.id,false,1);assert.equal(expect(last.result,200).code,'LAST_ADMIN_REQUIRED');
  const granted=await role(a,adminToken,b.id,true,0);const receipt=expect(granted.result,200);assert.equal(receipt.status,'APPLIED');assert.equal(receipt.revision,1);
  const replay=expect(await request('/governance/roles',{user:a,token:adminToken,method:'POST',body:granted.command}),200);assert.deepEqual(replay,receipt);
  expect(await request('/governance/roles',{user:a,token:adminToken,method:'POST',body:{...granted.command,active:false}}),403,'IDEMPOTENCY_CONFLICT');
  expect(await request('/governance/operations/'+granted.command.operationId,{user:b}),404,'OPERATION_NOT_FOUND');
  assert.deepEqual(expect(await request('/governance/operations/'+granted.command.operationId,{user:a}),200),receipt);
 });
 await check('revocation and regrant preserve monotonic role revisions and invalidate old authorizations',async()=>{
  bToken=expect(await reauth(b),200).token;
  assert.equal(expect((await role(a,adminToken,b.id,false,1)).result,200).revision,2);
  expect(await request('/governance/accounts/'+c.id,{user:b,token:bToken}),403,'CONTROL_SESSION_REQUIRED');
  assert.equal(expect((await role(a,adminToken,b.id,true,2)).result,200).revision,3);
  expect(await request('/governance/accounts/'+c.id,{user:b,token:bToken}),403,'CONTROL_SESSION_REQUIRED');
  bToken=expect(await reauth(b),200).token;expect(await request('/governance/accounts/'+c.id,{user:b,token:bToken}),200);
 });
 await check('platform administrators remain subject to personal learning ownership and account-header guards',async()=>{
  const created=expect(await request('/notes',{user:b,method:'POST',body:{title:'乙的合成私人笔记',body:'仅用于账号隔离检查',operationId:randomUUID()}}),201);
  expect(await request('/notes/'+created.item.id,{user:a,token:adminToken}),404,'NOT_FOUND');
  expect(await request('/notes/'+created.item.id,{user:a,token:adminToken,owner:b.id}),409,'ACCOUNT_CHANGED');
 });
 await check('governance audit insertion failure rolls back role and operation receipt',async()=>{
  const op=randomUUID();
  await database.admin.query(`CREATE FUNCTION public.s61_audit_fault() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.operation_id='${op}'::uuid THEN RAISE EXCEPTION 'synthetic audit insert failure';END IF;RETURN NEW;END$$;CREATE TRIGGER s61_audit_fault BEFORE INSERT ON governance.audit FOR EACH ROW EXECUTE FUNCTION public.s61_audit_fault()`);
  try{
   expect((await role(a,adminToken,c.id,true,0,op)).result,500);
   assert.equal((await database.admin.query('SELECT count(*) n FROM governance.role_grants WHERE owner_id=$1',[c.id])).rows[0].n,'0');
   assert.equal((await database.admin.query('SELECT count(*) n FROM governance.operations WHERE operation_id=$1',[op])).rows[0].n,'0');
  }finally{await database.admin.query('DROP TRIGGER s61_audit_fault ON governance.audit;DROP FUNCTION public.s61_audit_fault()');}
  assert.equal(expect((await role(a,adminToken,c.id,true,0,op)).result,200).status,'APPLIED');
 });
 await check('explicit close and real database expiry reject subsequent privileged reads',async()=>{
  expect(await request('/governance/close',{user:b,token:bToken,method:'POST',body:{}}),200);
  expect(await request('/governance/accounts/'+c.id,{user:b,token:bToken}),403,'CONTROL_SESSION_REQUIRED');
  bToken=expect(await reauth(b),200).token;
  await database.admin.query("UPDATE governance.control_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE owner_id=$1",[b.id]);
  expect(await request('/governance/accounts/'+c.id,{user:b,token:bToken}),403,'CONTROL_SESSION_REQUIRED');
 });
 await check('audit is cursor-paged, owner-filtered and append-only for runtime identity',async()=>{
  for(let i=0;i<52;i++)await database.admin.query("INSERT INTO governance.audit(actor_id,subject_id,action,outcome,reason) VALUES($1,$1,'TEST','ALLOW','合成分页')",[c.id]);
  const page=expect(await request('/governance/audit?all=1',{user:a,token:adminToken}),200);assert.equal(page.items.length,50);assert.ok(page.nextCursor);
  const next=expect(await request('/governance/audit?all=1&before='+page.nextCursor,{user:a,token:adminToken}),200);assert.ok(next.items.every(row=>BigInt(row.id)<BigInt(page.nextCursor)));
  const own=expect(await request('/governance/audit',{user:b}),200);assert.ok(own.items.every(row=>row.actorId===b.id||row.subjectId===b.id));
  const permissions=await database.admin.query("SELECT has_table_privilege('cpa_identity','governance.audit','UPDATE') u,has_table_privilege('cpa_identity','governance.audit','DELETE') d");assert.deepEqual(permissions.rows[0],{u:false,d:false});
 });
 await check('own password change revokes every base session and excludes admin scope from password authority',async()=>{
  const another=await login(a),oldToken=adminToken,newPassword='Synthetic-new-'+randomUUID();
  const freshAdmin=expect(await reauth(another),200).token;
  expect(await request('/governance/password',{user:another,token:freshAdmin,method:'POST',body:{operationId:randomUUID(),newPassword}}),403,'CONTROL_SESSION_REQUIRED');
  const security=expect(await reauth(another,'account-security'),200).token;
  const changed=expect(await request('/governance/password',{user:another,token:security,method:'POST',body:{operationId:randomUUID(),newPassword}}),200);assert.equal(changed.status,'APPLIED');
  expect(await request('/auth/me',{user:a}),401);expect(await request('/auth/me',{user:another}),401);
  expect(await request('/auth/login',{method:'POST',body:a.credentials}),401,'INVALID_CREDENTIALS');
  a.credentials.password=newPassword;a=await login(a);expect(await request('/governance/accounts/'+b.id,{user:a,token:oldToken}),403,'CONTROL_SESSION_REQUIRED');
  assert.equal((await state(a)).credentialRevision,2);adminToken=expect(await reauth(a),200).token;
 });
 await check('a password recovery racing an old-password login fences the delayed login before session creation',async()=>{
  const encoded=await new Identity(runtime.db,generation).passwordHash('Synthetic-recovered-'+c.id);
  await database.admin.query('BEGIN');await database.admin.query('SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE');
  let delayed;
  try{
   delayed=request('/auth/login',{method:'POST',body:c.credentials});await waitForBlockedLogin();
   await database.admin.query('SELECT governance.operator_command($1,$2,$3,$4,$5)',[c.id,'reset-password',encoded,'合成旧登录竞争验证',randomUUID()]);
   await database.admin.query('COMMIT');
  }catch(error){await database.admin.query('ROLLBACK');throw error;}
  expect(await delayed,409,'LOGIN_CREDENTIAL_CHANGED');c.credentials.password='Synthetic-recovered-'+c.id;c=await login(c);
  assert.equal((await state(c)).credentialRevision,2);
 });
 await check('a queued privileged action rechecks revocation under the common lock',async()=>{
  const token=expect(await reauth(c),200).token;
  await database.admin.query('BEGIN');await database.admin.query('SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE');
  const pending=request('/governance/accounts/'+a.id,{user:c,token});await new Promise(done=>setTimeout(done,50));
  await database.admin.query('UPDATE governance.role_grants SET active=false,revision=revision+1 WHERE owner_id=$1',[c.id]);await database.admin.query('COMMIT');
  expect(await pending,403,'PLATFORM_ADMIN_REQUIRED');
 });
 await check('operator role recovery is distinct from password recovery and invalidates old sessions',async()=>{
  await operator(c.id,'recover-admin');expect(await request('/auth/me',{user:c}),401);c=await login(c);
  assert.equal((await state(c)).role.active,true);assert.equal((await state(c)).credentialRevision,2);
 });
 await check('a new recovery generation fences old base sessions and retained short tokens',async()=>{
  await runtime.close();generation=randomUUID();await writeFile(generationFile,generation);
  runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');
  expect(await request('/auth/me',{user:a}),401,'SESSION_GENERATION_EXPIRED');
  a=await login(a);expect(await request('/governance/accounts/'+b.id,{user:a,token:adminToken}),403,'CONTROL_SESSION_REQUIRED');
 });
 await check('reauthentication path aliases share the same rate counter',async()=>{
  const variants=['/governance/reauth','/governance/reauth/','/GoVeRnAnCe/ReAuTh'];
  for(let i=0;i<31;i++){
   const response=await request(variants[i%variants.length],{user:a,method:'POST',body:{password:'Synthetic-wrong-password',scope:'account-security'}});
   expect(response,i<30?403:429,i<30?'INVALID_CREDENTIALS':'RATE_LIMIT');
  }
 });
}catch(error){console.error('S61_GOVERNANCE_TEST_FAILED '+String(error.message).split('\n')[0]);process.exitCode=1;}
finally{
 await runtime?.close().catch(()=>{});await database?.stop().catch(()=>{});
 await writeFile(join(task,'evidence/governance-postgres.json'),JSON.stringify({status:process.exitCode?'FAIL':'PASS',at:new Date().toISOString(),database:'isolated real PostgreSQL',results,fixturePreserved:true,secretsIncluded:false},null,2));
}
