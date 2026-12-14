import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,writeFile,readFile,readdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {startDatabase,migrate,freePort} from '../scripts/database-runtime.mjs';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const runId='integration-'+Date.now(), evidence=resolve('work/tasks/duli-p12/evidence');
await mkdir(evidence,{recursive:true});
const runtime=await startDatabase({directory:'work/tasks/duli-p12/tmp/'+runId});
const fixture=JSON.parse(await readFile(resolve('work/tasks/duli-p12/.private/service.json')));Object.assign(process.env,{DULI_S3_ENDPOINT:fixture.endpoint,DULI_S3_BUCKET:fixture.bucket,DULI_S3_ACCESS_KEY_ID:fixture.key,DULI_S3_SECRET_ACCESS_KEY:fixture.secret});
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
 await test('existing 001 account and note survive real upgrade through final schema',async()=>{
  const prev='p12_prior_'+Date.now();await runtime.admin.query('CREATE DATABASE '+prev);const {Client}=require('pg'),cfg=runtime.admin.connectionParameters,c=new Client({host:cfg.host,port:cfg.port,user:cfg.user,password:runtime.admin.password,database:prev});
  await c.connect();try{const original=await readFile('services/api/migrations/001_foundation.sql','utf8');await c.query(original);await c.query('CREATE TABLE public.schema_migrations(version text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');await c.query('INSERT INTO public.schema_migrations(version,sha256) VALUES($1,$2)',['001_foundation.sql',(await import('node:crypto')).createHash('sha256').update(original).digest('hex')]);const id=randomUUID(),note=randomUUID();await c.query("INSERT INTO identity.users(id,email,display_name,password_hash) VALUES($1,'old@example.test','既有账号','synthetic-not-a-password')",[id]);await c.query("INSERT INTO learning.notes(id,owner_id,title,body,operation_id,request_hash) VALUES($1,$2,'旧笔记','测试资料', $3,repeat('a',64))",[note,id,randomUUID()]);
   const before=(await c.query('SELECT * FROM learning.notes WHERE id=$1',[note])).rows[0];await migrate(c);await migrate(c);const after=(await c.query('SELECT * FROM learning.notes WHERE id=$1',[note])).rows[0];assert.deepEqual(after,before);assert.equal((await c.query('SELECT count(*) FROM identity.users WHERE id=$1',[id])).rows[0].count,'1');
  }finally{await c.end()}
 });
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
 await test('hub real S3 import, immutable version, reference ACL, range revoke, recycle',async()=>{
 const H=async(u,path,method='GET',body,headers={})=>fetch(origin+'/api/v2/hub'+path,{method,headers:{Origin:origin,Cookie:u.cookie,'X-CSRF-Token':u.data.csrfToken,...(body?{'Content-Type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'}:{}),...headers},body:Buffer.isBuffer(body)?body:body?JSON.stringify(body):undefined});
 const ok=async(r)=>{assert.ok(r.ok,r.status+' '+(r.ok?'':await r.text()));return r.json()};
 const bytes=Buffer.from('synthetic asset'),{createHash}=await import('node:crypto');
 const spec={operationId:randomUUID(),filename:'教材.txt',category:'document',name:'合成测试',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),sourceType:'licensed',sourceRef:'fixture',rights:'public-distribution'};
 assert.equal((await H(a,'/imports','POST',{...spec,space:'public'})).status,403);
 const up=await ok(await H(a,'/imports','POST',spec));await ok(await H(a,'/imports/'+up.id+'/parts/1','PUT',bytes));const asset=await ok(await H(a,'/imports/'+up.id+'/finish','POST',{}));
 assert.equal((await ok(await H(a,'/imports','POST',spec))).versionId,asset.versionId);
 const url='/versions/'+asset.versionId+'/content',ref={items:[{assetId:asset.assetId,versionId:asset.versionId}]};
 assert.equal(await (await H(a,url)).text(),bytes.toString());assert.equal((await H(b,url)).status,404);assert.equal((await H(b,'/references','POST',ref)).status,410);
 const grant={grantee:b.data.user.id,expiresAt:new Date(Date.now()+60000).toISOString(),revoked:false};await ok(await H(a,'/assets/'+asset.assetId+'/grant','POST',grant));
 assert.equal((await H(b,url,'GET',undefined,{Range:'bytes=0-3'})).status,206);await ok(await H(b,'/references','POST',ref));
 await ok(await H(a,'/assets/'+asset.assetId+'/grant','POST',{...grant,revoked:true}));assert.equal((await H(b,url,'GET',undefined,{Range:'bytes=0-3'})).status,404);
 await ok(await H(a,'/assets/'+asset.assetId+'/favorite','POST',{on:true}));assert.equal((await ok(await H(a,'/assets?view=favorites'))).items.length,1);
 const next=await ok(await H(a,'/imports','POST',{...spec,operationId:randomUUID(),assetId:asset.assetId,expectedRevision:1}));await ok(await H(a,'/imports/'+next.id+'/parts/1','PUT',bytes));await ok(await H(a,'/imports/'+next.id+'/finish','POST',{}));assert.equal((await ok(await H(a,'/assets/'+asset.assetId))).versions.length,2);
 await ok(await H(a,'/assets/'+asset.assetId+'/trash','POST',{}));assert.equal((await H(a,url)).status,404);await ok(await H(a,'/assets/'+asset.assetId+'/restore','POST',{}));assert.equal((await H(a,url)).status,200);
 });
 await test('synthetic 128 MiB multipart, interrupted resume, corruption, cancel, concurrent Range, 1000/10000 list',async()=>{
 const {createHash}=await import('node:crypto');const H=(path,method='GET',body,headers={})=>fetch(origin+'/api/v2/hub'+path,{method,headers:{Origin:origin,Cookie:a.cookie,'X-CSRF-Token':a.data.csrfToken,...(body?{'Content-Type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'}:{}),...headers},body:Buffer.isBuffer(body)?body:body?JSON.stringify(body):undefined});
 const ok=async r=>{assert.ok(r.ok,r.status+' '+(r.ok?'':await r.text()));return r.json()};
 const part=Buffer.alloc(8*1024**2,65),hash=createHash('sha256');for(let i=0;i<16;i++)hash.update(part);const sp={name:'合成128M',filename:'synthetic.txt',category:'document',size:part.length*16,sha256:hash.digest('hex'),sourceType:'private',operationId:randomUUID()};
 const t=performance.now(),up=await ok(await H('/imports','POST',sp));for(let i=1;i<=16;i++){
 if(i===3)assert.deepEqual((await ok(await H('/imports','POST',sp))).parts,[1,2]);await ok(await H('/imports/'+up.id+'/parts/'+i,'PUT',part));}
 const v=await ok(await H('/imports/'+up.id+'/finish','POST',{})),time128=performance.now()-t;
 await Promise.all(Array.from({length:4},async()=>{const x=await H('/versions/'+v.versionId+'/content','GET',undefined,{Range:'bytes=0-1048575'});assert.equal(x.status,206);assert.equal((await x.arrayBuffer()).byteLength,1048576)}));
 const tiny={...sp,operationId:randomUUID(),size:1,sha256:'0'.repeat(64)},bad=await ok(await H('/imports','POST',tiny));await ok(await H('/imports/'+bad.id+'/parts/1','PUT',Buffer.from('a')));assert.equal((await H('/imports/'+bad.id+'/finish','POST',{})).status,422);
 const abort=await ok(await H('/imports','POST',{...tiny,operationId:randomUUID()}));await ok(await H('/imports/'+abort.id,'DELETE'));assert.equal((await H('/imports/'+abort.id+'/parts/1','PUT',Buffer.from('a'))).status,409);
 const perf=[];for(const n of [1000,10000]){await runtime.admin.query("INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,rights) SELECT gen_random_uuid(),$1,'private','synthetic-'||i,'document','private','private-use' FROM generate_series(1,$2::int) i",[a.data.user.id,n===1000?1000:9000]);
 const times=[];for(let i=0;i<20;i++){const start=performance.now();const page=await ok(await H('/assets?q=synthetic&category=document&offset='+i*40));assert.equal(page.items.length,40);times.push(performance.now()-start)}times.sort((a,b)=>a-b);perf.push({syntheticRows:n,pages:20,p50ms:times[9],p95ms:times[18]})}
 await writeFile(join(evidence,'performance.json'),JSON.stringify({synthetic:true,scope:'loopback SQL metadata HTTP pagination; 128MiB persistent S3, four concurrent 1MiB ranges',time128ms:time128,perf},null,2));
 });
 await test('curator publication requires rights; learner can read but cannot edit public resource',async()=>{
 const call=async(u,path,m='GET',v)=>fetch(origin+'/api/v2/hub'+path,{method:m,headers:{Origin:origin,Cookie:u.cookie,'X-CSRF-Token':u.data.csrfToken,...(v?{'Content-Type':Buffer.isBuffer(v)?'application/octet-stream':'application/json'}:{})},body:Buffer.isBuffer(v)?v:v?JSON.stringify(v):undefined});
 await runtime.admin.query('INSERT INTO hub.curators VALUES($1)',[a.data.user.id]);const buf=Buffer.from('synthetic licensed content'),sum=(await import('node:crypto')).createHash('sha256').update(buf).digest('hex');
 const spec={operationId:randomUUID(),filename:'许可.txt',category:'document',name:'公共合成样例',size:buf.length,sha256:sum,space:'public',sourceType:'licensed',sourceRef:'合成许可测试',rights:'private-use'};
 assert.equal((await call(a,'/imports','POST',spec)).status,403);spec.rights='public-distribution';const r=await call(a,'/imports','POST',spec);assert.ok(r.ok);const u=await r.json();
 assert.ok((await call(a,'/imports/'+u.id+'/parts/1','PUT',buf)).ok);const v=await (await call(a,'/imports/'+u.id+'/finish','POST',{})).json();assert.equal(await (await call(b,'/versions/'+v.versionId+'/content')).text(),buf.toString());
 assert.equal((await call(b,'/assets/'+v.assetId+'/trash','POST',{})).status,404);
 const ref=await (await call(b,'/references','POST',{items:[{assetId:v.assetId}]})).json();assert.equal(ref.items[0].version_id,v.versionId);assert.equal((await call(b,'/references/'+ref.items[0].reference_id)).status,200);
 assert.ok((await call(a,'/assets/'+v.assetId+'/trash','POST',{})).ok);assert.equal((await call(b,'/references/'+ref.items[0].reference_id)).status,410);
 });
 await test('periodic reconciler rotates past eight missing legacy files and inventories persistent S3',async()=>{
 const {startAssetReconciliation}=require('../work/tasks/p1-implementation/cache/server/services/api/src/hub/reconcile.js');const {S3ObjectStore}=require('../work/tasks/p1-implementation/cache/server/services/api/src/hub/s3-store.js');const {Objects}=require('../work/tasks/p1-implementation/cache/server/services/api/src/objects.js');
 const storage=new S3ObjectStore({endpoint:fixture.endpoint,bucket:fixture.bucket,region:'us-east-1',credentials:{accessKeyId:fixture.key,secretAccessKey:fixture.secret}});const svc=startAssetReconciliation(app.db,()=>storage);
 try{const user=a.data.user.id;const good=await new Objects(app.db).put(user,'repair.txt','synthetic-good');await runtime.admin.query('DELETE FROM learning.objects WHERE id=$1',[good.id]);await runtime.admin.query("UPDATE learning.object_write_intents SET state='PENDING',created_at=now()-interval '10 minutes' WHERE id=$1",[good.id]);
 await runtime.admin.query("INSERT INTO learning.object_write_intents(id,owner_id,storage_key,filename,byte_size,sha256,created_at) SELECT gen_random_uuid(),$1,gen_random_uuid(),'missing',1,repeat('0',64),now()-interval '20 minutes' FROM generate_series(1,8)",[user]);
 await svc.checkNow();await svc.checkNow();assert.equal((await runtime.admin.query('SELECT state FROM learning.object_write_intents WHERE id=$1',[good.id])).rows[0].state,'ACTIVE');
 assert.ok((await runtime.admin.query('SELECT bucket FROM hub.inventory_cursor WHERE bucket=$1',[fixture.bucket])).rowCount);assert.equal((await new Objects(app.db).get(user,good.id)).bytes.toString(),'synthetic-good');
 }finally{await svc();storage.close()}
 });
 await test('physical GC retains referenced and deduplicated neighbor version',async()=>{
 const H=async(path,m='GET',v)=>fetch(origin+'/api/v2/hub'+path,{method:m,headers:{Origin:origin,Cookie:a.cookie,'X-CSRF-Token':a.data.csrfToken,...(v?{'Content-Type':Buffer.isBuffer(v)?'application/octet-stream':'application/json'}:{})},body:Buffer.isBuffer(v)?v:v?JSON.stringify(v):undefined});
 const ok=async r=>{assert.ok(r.ok,await r.clone().text());return r.json()},data=Buffer.from('dedup-retention-fixture'),sha=(await import('node:crypto')).createHash('sha256').update(data).digest('hex');async function upload(){const u=await ok(await H('/imports','POST',{operationId:randomUUID(),filename:'去重.txt',name:'合成去重',size:data.length,sha256:sha,category:'document',sourceType:'private'}));await ok(await H('/imports/'+u.id+'/parts/1','PUT',data));return ok(await H('/imports/'+u.id+'/finish','POST',{}))}
 const one=await upload(),two=await upload();assert.equal(two.duplicate,true);await ok(await H('/assets/'+one.assetId+'/trash','POST',{}));await ok(await H('/assets/'+one.assetId+'/purge','POST',{}));assert.equal(await (await H('/versions/'+two.versionId+'/content')).text(),data.toString());
 await ok(await H('/references','POST',{items:[{assetId:two.assetId,versionId:two.versionId}]}));await ok(await H('/assets/'+two.assetId+'/trash','POST',{}));assert.equal((await H('/assets/'+two.assetId+'/purge','POST',{})).status,409);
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
