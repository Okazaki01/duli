import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import pg from 'pg';
import {startDatabase,freePort} from '../scripts/database-runtime.mjs';
const task=resolve('work/tasks/duli-server-s63-20261110'),fixture=join(task,'tmp/pg-'+randomUUID());
const{createApplication}=createRequire(import.meta.url)(join(task,'tmp/api-build/services/api/src/main.js'));
let database,runtime,origin,generation=randomUUID();const results=[];
async function check(name,work){try{await work();results.push({name,status:'PASS'});console.log('PASS '+name);}catch(error){results.push({name,status:'FAIL',detail:String(error.message).split('\n')[0].slice(0,180)});throw error;}}
async function call(path,{user,token,method='GET',body,owner=user?.id,gen=generation}={}){const response=await fetch(origin+'/api/v1'+path,{method,headers:{Origin:origin,...(body?{'Content-Type':'application/json'}:{}),...(user?{Cookie:user.cookie,'X-CSRF-Token':user.csrf}:{}),...(owner?{'X-Account-Id':owner}:{}),...(token?{'X-Duli-Control-Token':token}:{}),...(gen?{'X-Duli-Generation':gen}:{})},body:body?JSON.stringify(body):undefined});return{status:response.status,data:await response.json().catch(()=>null),cookie:response.headers.get('set-cookie')?.split(';')[0]};}
function expect(response,status,code){assert.equal(response.status,status,JSON.stringify({status:response.status,code:response.data?.code}));if(code)assert.equal(response.data.code,code);return response.data;}
async function register(label){const credentials={email:randomUUID()+'@example.test',password:'Synthetic-'+randomUUID()},response=await call('/auth/register',{method:'POST',body:{...credentials,displayName:label}}),data=expect(response,201);return{id:data.user.id,cookie:response.cookie,csrf:data.csrfToken,credentials};}
const command=(user,body,token)=>call('/feedback/commands',{user,body,method:'POST',token});
const state=async(user,id,token,before)=>expect(await call('/feedback/tickets/'+id+'/projection'+(before?'?before='+before:''),{user,token}),200);
const source={ticketId:randomUUID(),revision:1},proposalId=randomUUID(),deliveryId=randomUUID();
function snapshot(){return{source,localTicket:{id:source.ticketId,revision:1,status:'open'},approval:{id:proposalId,revision:3,decision:'approved',ticketRevision:1,contentHash:'a'.repeat(64),verification:{result:'passed',version:'synthetic-verification',at:new Date().toISOString(),source:'user-recorded'}},delivery:{id:deliveryId,revision:1,status:'active',proposalId,proposalRevision:3,ticketRevision:1,contentHash:'a'.repeat(64),factsHash:'b'.repeat(64),kind:'json',runId:randomUUID(),beforeHash:'c'.repeat(64),afterHash:'d'.repeat(64),evidenceStatus:'current',targetVersion:'0.99.0',adoption:null},runtime:{version:'0.41.0',packaged:true,edition:'desktop',startedAt:new Date().toISOString()},observationHash:'e'.repeat(64),observedAt:new Date().toISOString(),publication:'gated'};}
const publish=(ticketId,value,expectedRevision,expectedContentRevision=1)=>({kind:'publish-projection',operationId:randomUUID(),ticketId,expectedRevision,expectedContentRevision,snapshot:value,policyVersion:'feedback-projection-v1',confirmMetadata:true});
const content={title:'合成状态投影工单',description:'用于状态投影测试的合成正文。',steps:'',expected:'',actual:''};
const create=(ticketId=randomUUID())=>({kind:'create',operationId:randomUUID(),ticketId,content,source,policyVersion:'feedback-text-v1',confirmSelectedText:true});
try{
 await mkdir(fixture,{recursive:true});database=await startDatabase({directory:fixture});const port=await freePort();origin='http://127.0.0.1:'+port;const generationFile=join(fixture,'generation');await writeFile(generationFile,generation);
 Object.assign(process.env,database.env,{PUBLIC_ORIGIN:origin,NODE_ENV:'test',DISABLE_WORKER:'1',SCHEDULER_DATABASE_URL:'',DULI_CONTROL_SCOPE:'account-learning',DULI_SYNC_GENERATION_FILE:generationFile});runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');
 const a=await register('投影甲'),b=await register('投影乙'),created=create();expect(await command(b,created),200);const id=created.ticketId;let currentSnapshot=snapshot(),adminToken,revision=0;
 await check('projection defaults to empty and runtime roles have no direct storage access',async()=>{
  const initial=await state(b,id);assert.equal(initial.status,'empty');assert.equal(initial.contentRevision,1);assert.equal(initial.canPublish,true);
  expect(await call('/feedback/tickets/'+id+'/projection',{user:a}),404,'NOT_FOUND');expect(await call('/feedback/tickets/'+id+'/projection',{user:b,owner:a.id}),409,'ACCOUNT_CHANGED');
  const client=new pg.Client({connectionString:database.env.IDENTITY_DATABASE_URL});await client.connect();try{for(const table of ['projections','projection_versions','projection_events'])await assert.rejects(()=>client.query('SELECT * FROM feedback.'+table),error=>error.code==='42501');}finally{await client.end();}
 });
 let first;
 await check('an approval-only report can initialize a fresh projection',async()=>{
  const fresh=create();expect(await command(b,fresh),200);const value=snapshot();value.delivery=null;value.approval.decision='pending';value.approval.revision=1;value.approval.verification=null;
  const response=await command(b,publish(fresh.ticketId,value,0));
  if(response.status!==200){const sid=(await database.admin.query('SELECT id FROM identity.sessions WHERE owner_id=$1 AND revoked_at IS NULL LIMIT 1',[b.id])).rows[0].id;await runtime.db.identity.query('SELECT feedback.projection_command($1,$2,1,$3,$4,$5,0,1,$6,$7,$8,true)',[b.id,sid,generation,'publish-projection',fresh.ticketId,value,randomUUID(),'a'.repeat(64)]);}
  assert.equal(expect(response,200).status,'APPLIED');
 });
 await check('owner-confirmed snapshot is structurally checked and its original receipt is idempotent',async()=>{
  expect(await command(b,{...publish(id,currentSnapshot,0),confirmMetadata:false}),400);
  const bad=structuredClone(currentSnapshot);bad.localTicket.id=randomUUID();expect(await command(b,publish(id,bad,0)),400);
  const wrong=structuredClone(currentSnapshot);wrong.source.revision=2;wrong.localTicket.revision=2;assert.equal(expect(await command(b,publish(id,wrong,0)),200).code,'PROJECTION_SCOPE_CHANGED');
  first=publish(id,currentSnapshot,0);const receipt=expect(await command(b,first),200);assert.equal(receipt.status,'APPLIED');revision=receipt.revision;assert.equal(revision,1);
  assert.deepEqual(expect(await command(b,first),200),receipt);expect(await command(b,{...first,snapshot:{...currentSnapshot,observedAt:new Date().toISOString()}}),403,'IDEMPOTENCY_CONFLICT');
  const next=await state(b,id);assert.equal(next.reporter,'owner-reported');assert.deepEqual(next.snapshot,currentSnapshot);assert.notEqual(next.snapshot.delivery.targetVersion,next.snapshot.runtime.version);
 });
 await check('administrators can inspect authorized reports but cannot publish for their owner',async()=>{
  await database.admin.query('SELECT governance.operator_command($1,$2,NULL,$3,$4)',[a.id,'bootstrap-admin','合成投影管理员',randomUUID()]);adminToken=expect(await call('/governance/reauth',{user:a,method:'POST',body:{password:a.credentials.password,scope:'platform-admin'}}),200).token;
  assert.equal((await state(a,id,adminToken)).canPublish,false);
  assert.equal(expect(await command(a,publish(id,currentSnapshot,revision),adminToken),200).code,'NOT_FOUND');
 });
 await check('projection acknowledgement is separate from feedback and local adoption',async()=>{
  expect(await command(b,{kind:'acknowledge-projection',operationId:randomUUID(),ticketId:id,expectedRevision:revision}),200);
  assert.equal((await state(b,id)).seenRevision,revision);assert.equal((await state(b,id)).snapshot.delivery.adoption,null);
  assert.equal(expect(await call('/feedback/tickets/'+id,{user:b}),200).ticket.revision,1);
 });
 await check('stale observations and conflicting same-version source facts cannot replace known history',async()=>{
  const conflict=structuredClone(currentSnapshot);conflict.approval.decision='rejected';assert.equal(expect(await command(b,publish(id,conflict,revision)),200).code,'PROJECTION_SOURCE_CONFLICT');
  currentSnapshot=structuredClone(currentSnapshot);currentSnapshot.approval.revision=4;currentSnapshot.approval.decision='rejected';currentSnapshot.delivery.evidenceStatus='changed';
  revision=expect(await command(b,publish(id,currentSnapshot,revision)),200).revision;
  const old=structuredClone(currentSnapshot);old.approval.revision=3;assert.equal(expect(await command(b,publish(id,old,revision)),200).code,'PROJECTION_SOURCE_REGRESSION');
  const replaced=structuredClone(currentSnapshot);replaced.approval.contentHash='f'.repeat(64);replaced.delivery=null;replaced.approval.revision=5;
  assert.equal(expect(await command(b,publish(id,replaced,revision)),200).code,'PROJECTION_SOURCE_CONFLICT');
 });
 await check('changing only live evidence availability is accepted without forging a new delivery revision',async()=>{
  currentSnapshot=structuredClone(currentSnapshot);currentSnapshot.delivery.evidenceStatus='unavailable';currentSnapshot.observationHash='f'.repeat(64);revision=expect(await command(b,publish(id,currentSnapshot,revision)),200).revision;
  assert.equal((await state(b,id)).snapshot.delivery.evidenceStatus,'unavailable');
 });
 await check('source high-water survives switching candidates and withdrawing the online snapshot',async()=>{
  const other=structuredClone(currentSnapshot);other.approval={...other.approval,id:randomUUID(),revision:1,decision:'pending',verification:null};other.delivery=null;
  revision=expect(await command(b,publish(id,other,revision)),200).revision;
  expect(await command(b,{kind:'withdraw-projection',operationId:randomUUID(),ticketId:id,expectedRevision:revision}),200);revision++;
  assert.equal((await state(b,id)).snapshot,null);
  const old=structuredClone(currentSnapshot);old.approval.revision=3;assert.equal(expect(await command(b,publish(id,old,revision)),200).code,'PROJECTION_SOURCE_REGRESSION');
  revision=expect(await command(b,publish(id,currentSnapshot,revision)),200).revision;
 });
 await check('a failed receipt insert rolls back snapshot, source high-water and event together',async()=>{
  const next=structuredClone(currentSnapshot);next.approval.revision=5;const input=publish(id,next,revision);
  await database.admin.query(`CREATE FUNCTION public.s63_fault() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.operation_id='${input.operationId}'::uuid THEN RAISE EXCEPTION 'synthetic projection receipt fault';END IF;RETURN NEW;END$$;CREATE TRIGGER s63_fault BEFORE INSERT ON feedback.operations FOR EACH ROW EXECUTE FUNCTION public.s63_fault()`);
  try{expect(await command(b,input),500);assert.equal((await state(b,id)).revision,revision);assert.equal((await database.admin.query("SELECT revision FROM feedback.projection_versions WHERE ticket_id=$1 AND kind='proposal' AND source_id=$2",[id,proposalId])).rows[0].revision,'4');}finally{await database.admin.query('DROP TRIGGER s63_fault ON feedback.operations;DROP FUNCTION public.s63_fault()');}
  revision=expect(await command(b,input),200).revision;currentSnapshot=next;
 });
 await check('feedback processing keeps content scope while reopening invalidates its old projection',async()=>{
  expect(await command(a,{kind:'process',operationId:randomUUID(),ticketId:id,expectedRevision:1,status:'resolved',reply:'合成处理记录'},adminToken),200);
  assert.equal((await state(b,id)).revision,revision);assert.equal((await state(b,id)).contentRevision,1);
  expect(await command(b,{...create(id),kind:'reopen',expectedRevision:2}),200);
  const changed=await state(b,id);assert.equal(changed.contentRevision,2);assert.equal(changed.snapshot,null);assert.equal(changed.status,'scope-changed');revision=changed.revision;
  assert.equal(expect(await command(b,publish(id,currentSnapshot,revision,1)),200).code,'PROJECTION_SCOPE_CHANGED');
  revision=expect(await command(b,publish(id,currentSnapshot,revision,2)),200).revision;
 });
 await check('withdrawal clears projection atomically and old published receipts cannot revive it',async()=>{
  expect(await command(b,{kind:'withdraw',operationId:randomUUID(),ticketId:id,expectedRevision:3}),200);
  const cleared=await state(b,id);assert.equal(cleared.snapshot,null);assert.equal(cleared.status,'scope-changed');assert.equal(cleared.canPublish,false);
  assert.equal(expect(await command(b,first),200).phase,'reported');assert.equal((await state(b,id)).snapshot,null);
  assert.equal((await database.admin.query('SELECT snapshot IS NULL removed FROM feedback.projections WHERE ticket_id=$1',[id])).rows[0].removed,true);
 });
 await check('retention erasure also clears projections and events expose metadata only',async()=>{
  const fresh=create();expect(await command(b,fresh),200);expect(await command(b,publish(fresh.ticketId,snapshot(),0)),200);
  await database.admin.query("UPDATE feedback.tickets SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[fresh.ticketId]);
  await runtime.db.identity.query('SELECT feedback.expire_text(100)');assert.equal((await state(b,fresh.ticketId)).snapshot,null);
  const events=(await state(b,id)).events;assert.ok(events.some(event=>event.kind==='FEEDBACK_SCOPE_CHANGED'));assert.equal(JSON.stringify(events).includes('synthetic-verification'),false);
 });
 await check('projection event pagination and recovery generations follow the existing account contract',async()=>{
  for(let i=0;i<52;i++)await database.admin.query("INSERT INTO feedback.projection_events(ticket_id,revision,kind) VALUES($1,1,'SYNTHETIC_PAGE')",[id]);
  const page=await state(b,id);assert.equal(page.events.length,50);assert.ok(page.nextCursor);assert.ok((await state(b,id,undefined,page.nextCursor)).events.every(row=>BigInt(row.id)<BigInt(page.nextCursor)));
  expect(await call('/feedback/tickets/'+id+'/projection?before=invalid',{user:b}),400);
  expect(await call('/feedback/commands',{user:b,method:'POST',body:publish(id,currentSnapshot,revision),gen:randomUUID()}),409,'RECOVERY_GENERATION_CHANGED');
 });
}catch(error){console.error('S63_FAILED '+String(error.message).split('\n')[0]);process.exitCode=1;}
finally{await runtime?.close().catch(()=>{});await database?.stop().catch(()=>{});await writeFile(join(task,'evidence/projection-postgres.json'),JSON.stringify({status:process.exitCode?'FAIL':'PASS',at:new Date().toISOString(),results,fixturePreserved:true,secretsIncluded:false},null,2));}
