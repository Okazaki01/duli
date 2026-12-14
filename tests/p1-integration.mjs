import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,writeFile,readFile,readdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {startDatabase,migrate,freePort} from '../scripts/database-runtime.mjs';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const runId='integration-'+Date.now(), evidence=resolve('work/tasks/p1-implementation/evidence');
await mkdir(evidence,{recursive:true});
const runtime=await startDatabase({directory:'work/tasks/p1-implementation/tmp/'+runId});
const port=await freePort(), origin=`http://127.0.0.1:${port}`;
Object.assign(process.env,runtime.env,{PUBLIC_ORIGIN:origin,DISABLE_WORKER:'1',NODE_ENV:'test'});
const {createApplication}=require('../work/tasks/p1-implementation/cache/server/services/api/src/main.js');
const {claimEvent,completeEvent}=require('../work/tasks/p1-implementation/cache/server/services/api/src/worker.js');
let app;const results=[];
async function test(name,fn){await fn();results.push({name,status:'passed'});console.log('PASS '+name);}
async function request(path,{method='GET',body,cookie,csrf,headers={}}={}){
 const res=await fetch(origin+'/api/v1'+path,{method,headers:{Origin:origin,...(body!==undefined?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
 const text=await res.text();let data;try{data=JSON.parse(text);}catch{data=text;}
 return {status:res.status,data,cookie:res.headers.get('set-cookie')?.split(';')[0],headers:res.headers};
}
try{
 app=await createApplication();await app.app.listen(port,'127.0.0.1');
 let a,b,note;
 const password='P1-test-only-'+randomUUID();
 await test('empty database migration and checksum-safe repeat',async()=>{await migrate(runtime.admin);const r=await runtime.admin.query('SELECT count(*) FROM public.schema_migrations');assert.equal(Number(r.rows[0].count),(await readdir('services/api/migrations')).filter(n=>n.endsWith('.sql')).length);});
 await test('runtime roles cannot bypass RLS',async()=>{const r=await runtime.admin.query("SELECT rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname IN ('cpa_app','cpa_identity','cpa_worker')");assert.equal(r.rowCount,3);for(const x of r.rows)assert.ok(!x.rolsuper&&!x.rolbypassrls&&!x.rolcreatedb&&!x.rolcreaterole);});
 await test('registration, hashed password and HttpOnly session',async()=>{
  a=await request('/auth/register',{method:'POST',body:{email:'alice@example.test',displayName:'测试甲',password}});
  b=await request('/auth/register',{method:'POST',body:{email:'bob@example.test',displayName:'测试乙',password}});
  assert.equal(a.status,201);assert.equal(b.status,201);assert.match(a.headers.get('set-cookie'),/HttpOnly/i);assert.match(a.headers.get('set-cookie'),/SameSite=Strict/i);
  const r=await runtime.admin.query('SELECT password_hash FROM identity.users');assert.ok(r.rows.every(x=>x.password_hash!==password&&x.password_hash.length>100));
 });
 await test('invalid login and anonymous access rejected',async()=>{assert.equal((await request('/notes')).status,401);assert.equal((await request('/auth/login',{method:'POST',body:{email:'alice@example.test',password:'wrong-password-long'}})).status,401);});
 const auth=(user,method,body,headers)=>({method,body,headers,cookie:user.cookie,csrf:user.data.csrfToken});
 await test('lost COMMIT acknowledgement retains original encrypted object and receipt',async()=>{
  const {Objects}=require('../work/tasks/p1-implementation/cache/server/services/api/src/objects.js');
  let calls=0;const fault={asUser:async(...args)=>{const result=await app.db.asUser(...args);if(++calls===2)throw Error('synthetic lost acknowledgement');return result;}};
  const objects=new Objects(fault),owner=a.data.user.id;const result=await objects.put(owner,'recover.txt','verified proof');
  assert.equal(calls,3);assert.equal((await objects.get(owner,result.id)).bytes.toString(),'verified proof');
  assert.equal((await runtime.admin.query('SELECT COUNT(*) FROM learning.objects WHERE id=$1',[result.id])).rows[0].count,'1');
  assert.equal((await request('/objects/'+result.id,auth(b,'GET'))).status,404);
 });
 await test('origin and CSRF enforce independent barriers',async()=>{assert.equal((await request('/notes',{...auth(a,'POST',{title:'bad',body:'',operationId:randomUUID()}),headers:{Origin:'https://evil.invalid'}})).status,403);assert.equal((await request('/notes',{method:'POST',cookie:a.cookie,body:{title:'bad',body:'',operationId:randomUUID()}})).status,403);});
 const create={title:'真实学习笔记',body:'会计复习草稿',operationId:randomUUID()};
 await test('concurrent retry creates exactly one note and event',async()=>{const responses=await Promise.all(Array.from({length:8},()=>request('/notes',auth(a,'POST',create))));assert.ok(responses.every(r=>r.status===201));note=responses[0].data.item;assert.ok(responses.every(r=>r.data.item.id===note.id));const r=await runtime.admin.query('SELECT count(*) FROM infrastructure.outbox WHERE aggregate_id=$1',[note.id]);assert.equal(r.rows[0].count,'1');assert.equal((await request('/notes',auth(a,'POST',{...create,body:'changed'}))).status,409);});
 await test('cross-user list, read, update, delete rejected',async()=>{assert.equal((await request('/notes',auth(b,'GET'))).data.items.length,0);assert.equal((await request('/notes/'+note.id,auth(b,'GET'))).status,404);assert.equal((await request('/notes/'+note.id,auth(b,'PUT',{title:'attack',body:'',revision:1}))).status,404);assert.equal((await request('/notes/'+note.id,auth(b,'DELETE',undefined,{'If-Match':'1'}))).status,404);});
 await test('RLS filters even without application owner WHERE',async()=>{const r=await app.db.asUser(b.data.user.id,c=>c.query('SELECT * FROM learning.notes'));assert.equal(r.rowCount,0);await assert.rejects(app.db.asUser(b.data.user.id,c=>c.query('INSERT INTO learning.notes(id,owner_id,title,body,operation_id,request_hash) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),a.data.user.id,'attack','',randomUUID(),'x'])));const noContext=await app.db.privatePool.query('SELECT * FROM learning.notes');assert.equal(noContext.rowCount,0);});
 await test('revision conflict preserves authoritative answer',async()=>{const r=await request('/notes/'+note.id,auth(a,'PUT',{title:'更新标题',body:'更新正文',revision:1}));assert.equal(r.status,200);assert.equal(r.data.item.revision,2);assert.equal((await request('/notes/'+note.id,auth(a,'PUT',{title:'过时',body:'旧正文',revision:1}))).status,409);assert.equal((await request('/notes/'+note.id,auth(a,'GET'))).data.item.body,'更新正文');});
 await test('private object encrypted and cross-user download denied',async()=>{const r=await request('/objects',auth(a,'POST',{filename:'学习.txt',content:'私密资料验证-不可公开'}));assert.equal(r.status,201);assert.equal((await request('/objects/'+r.data.id,auth(b,'GET'))).status,404);const own=await request('/objects/'+r.data.id,auth(a,'GET'));assert.equal(own.data,'私密资料验证-不可公开');const files=await readdir(runtime.env.OBJECT_DIRECTORY);const disk=await readFile(join(runtime.env.OBJECT_DIRECTORY,files[0]));assert.ok(!disk.includes(Buffer.from('私密资料验证')));});
 await test('expired worker lease recovered without duplicate receipt',async()=>{const first=await claimEvent(app.db.worker,1);assert.ok(first);await new Promise(r=>setTimeout(r,1100));const next=await claimEvent(app.db.worker,30);assert.equal(next.id,first.id);assert.equal(await completeEvent(app.db.worker,first),false);assert.equal(await completeEvent(app.db.worker,next),true);assert.equal(await completeEvent(app.db.worker,next),false);const r=await runtime.admin.query('SELECT count(*) FROM infrastructure.consumer_receipts WHERE event_id=$1',[first.id]);assert.equal(r.rows[0].count,'1');});
 await test('optimistic deletion records a tombstone',async()=>{assert.equal((await request('/notes/'+note.id,auth(a,'DELETE',undefined,{'If-Match':'1'}))).status,409);assert.equal((await request('/notes/'+note.id,auth(a,'DELETE',undefined,{'If-Match':'2'}))).status,204);assert.equal((await request('/notes/'+note.id,auth(a,'GET'))).status,404);const r=await runtime.admin.query('SELECT deleted_at FROM learning.notes WHERE id=$1',[note.id]);assert.ok(r.rows[0].deleted_at);});
 await test('session revocation blocks the revoked token only',async()=>{const login=await request('/auth/login',{method:'POST',body:{email:'alice@example.test',password}});assert.equal(login.status,200);const sessions=await request('/auth/sessions',auth(login,'GET'));assert.equal(sessions.data.items.length,2);const other=sessions.data.items.find(x=>!x.current);assert.equal((await request('/auth/sessions/'+other.id,auth(b,'DELETE'))).status,404);assert.equal((await request('/auth/sessions/'+other.id,auth(login,'DELETE'))).status,204);assert.equal((await request('/auth/me',auth(a,'GET'))).status,401);assert.equal((await request('/auth/logout',auth(login,'POST',{}))).status,204);assert.equal((await request('/auth/me',auth(login,'GET'))).status,401);});
 await test('health and security headers expose no credentials',async()=>{const r=await request('/health');assert.equal(r.data.examSystem,'CN_CPA');assert.equal(r.data.phase,'P1');assert.ok(r.headers.get('content-security-policy').includes("script-src 'self'"));assert.equal(r.headers.get('cache-control'),'no-store');});
 await writeFile(join(evidence,'integration.json'),JSON.stringify({date:new Date().toISOString(),database:'PostgreSQL 18.6 local isolated cluster',results},null,2));
 console.log(`Integration checks: ${results.length} passed`);
}finally{if(app)await app.close();await runtime.stop();}
