import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import pg from 'pg';
import {startDatabase,freePort} from '../scripts/database-runtime.mjs';
const task=resolve('work/tasks/duli-server-s62-20261110'),fixture=join(task,'tmp/pg-'+randomUUID());
const {createApplication}=createRequire(import.meta.url)(join(task,'tmp/api-build/services/api/src/main.js'));
let database,runtime,origin,generation=randomUUID();const results=[];
async function check(name,work){try{await work();results.push({name,status:'PASS'});console.log('PASS '+name);}catch(error){results.push({name,status:'FAIL',detail:String(error.message).split('\n')[0].slice(0,160)});throw error;}}
async function call(path,{user,token,body,method='GET',owner=user?.id,gen=generation}={}){const response=await fetch(origin+'/api/v1'+path,{method,headers:{Origin:origin,...(body?{'Content-Type':'application/json'}:{}),...(user?{Cookie:user.cookie,'X-CSRF-Token':user.csrf}:{}),...(owner?{'X-Account-Id':owner}:{}),...(gen?{'X-Duli-Generation':gen}:{}),...(token?{'X-Duli-Control-Token':token}:{})},body:body?JSON.stringify(body):undefined});return{status:response.status,data:await response.json().catch(()=>null),cookie:response.headers.get('set-cookie')?.split(';')[0]};}
function expect(result,status,code){assert.equal(result.status,status,JSON.stringify({actual:result.status,code:result.data?.code}));if(code)assert.equal(result.data.code,code);return result.data;}
async function register(label){const credentials={email:randomUUID()+'@example.test',password:'Synthetic-'+randomUUID()},response=await call('/auth/register',{method:'POST',body:{...credentials,displayName:label}}),data=expect(response,201);return{id:data.user.id,cookie:response.cookie,csrf:data.csrfToken,credentials};}
async function login(user){const response=await call('/auth/login',{method:'POST',body:user.credentials}),data=expect(response,200);return{...user,cookie:response.cookie,csrf:data.csrfToken};}
const content={title:'合成反馈标题',description:'S62_SYNTHETIC_PRIVATE_DESCRIPTION',steps:'合成重现步骤',expected:'合成预期',actual:'合成实际'};
const create=(id=randomUUID())=>({kind:'create',operationId:randomUUID(),ticketId:id,content,policyVersion:'feedback-text-v1',confirmSelectedText:true});
const command=(user,body,token)=>call('/feedback/commands',{user,body,token,method:'POST'});
const ticket=async(user,id,token)=>expect(await call('/feedback/tickets/'+id,{user,token}),200).ticket;
try{
 await mkdir(fixture,{recursive:true});database=await startDatabase({directory:fixture});const port=await freePort();origin='http://127.0.0.1:'+port;
 const generationFile=join(fixture,'generation');await writeFile(generationFile,generation);Object.assign(process.env,database.env,{PUBLIC_ORIGIN:origin,NODE_ENV:'test',DISABLE_WORKER:'1',SCHEDULER_DATABASE_URL:'',DULI_CONTROL_SCOPE:'account-learning',DULI_SYNC_GENERATION_FILE:generationFile});
 runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');let a=await register('反馈甲'),b=await register('反馈乙');let adminToken;
 await check('feedback starts empty, preserves account isolation and requires explicit consent',async()=>{
  assert.equal(expect(await call('/feedback/tickets',{user:a}),200).items.length,0);
  expect(await call('/feedback/tickets',{user:a,owner:b.id}),409,'ACCOUNT_CHANGED');
  expect(await command(b,{...create(),confirmSelectedText:false}),400);
  expect(await call('/feedback/tickets?all=1',{user:a}),403,'CONTROL_SESSION_REQUIRED');
 });
 await check('runtime roles cannot directly read or modify feedback tables',async()=>{
  const client=new pg.Client({connectionString:database.env.IDENTITY_DATABASE_URL});await client.connect();try{
   for(const table of ['tickets','operations','events'])await assert.rejects(()=>client.query('SELECT * FROM feedback.'+table),error=>error.code==='42501');
   await assert.rejects(()=>client.query('SELECT feedback.expire_one($1)',[randomUUID()]),error=>error.code==='42501');
  }finally{await client.end();}
 });
 const original=create();let current;
 await check('submission is idempotent and historical receipts contain metadata only',async()=>{
  const first=expect(await command(b,original),200);assert.equal(first.status,'APPLIED');assert.equal(first.revision,1);
  assert.deepEqual(expect(await command(b,original),200),first);
  expect(await command(b,{...original,content:{...content,title:'不同的标题'}}),403,'IDEMPOTENCY_CONFLICT');
  current=await ticket(b,original.ticketId);assert.deepEqual(current.content,content);assert.equal(current.seenRevision,1);
  assert.equal(JSON.stringify(first).includes(content.description),false);
  expect(await call('/feedback/tickets/'+original.ticketId,{user:a}),404,'NOT_FOUND');
  expect(await call('/feedback/operations/'+original.operationId,{user:a}),404,'OPERATION_NOT_FOUND');
 });
 await check('only a current platform management session can process selected feedback',async()=>{
  await database.admin.query('SELECT governance.operator_command($1,$2,NULL,$3,$4)',[a.id,'bootstrap-admin','合成反馈管理员',randomUUID()]);
  adminToken=expect(await call('/governance/reauth',{user:a,method:'POST',body:{password:a.credentials.password,scope:'platform-admin'}}),200).token;
  const processing={kind:'process',operationId:randomUUID(),ticketId:original.ticketId,expectedRevision:1,status:'processing',reply:'S62_SYNTHETIC_REPLY'};
  assert.equal(expect(await command(a,processing),200).code,'CONTROL_SESSION_REQUIRED');
  assert.equal(expect(await command(a,{...processing,operationId:randomUUID()},adminToken),200).revision,2);
  current=await ticket(b,original.ticketId);assert.equal(current.status,'processing');assert.equal(current.reply,processing.reply);assert.equal(current.seenRevision,1);
  assert.equal(expect(await call('/feedback/tickets?all=1',{user:a,token:adminToken}),200).items.length,1);
 });
 await check('owner read acknowledgement binds the exact state revision',async()=>{
  const ack={kind:'acknowledge',operationId:randomUUID(),ticketId:original.ticketId,expectedRevision:2};
  assert.equal(expect(await command(b,ack),200).revision,2);assert.equal((await ticket(b,original.ticketId)).seenRevision,2);
  assert.equal(expect(await command(b,ack),200).revision,2);
  assert.equal(expect(await command(a,{...ack,operationId:randomUUID()}),200).code,'NOT_FOUND');
 });
 await check('resolved feedback reopens only with a new explicit text selection',async()=>{
  assert.equal(expect(await command(a,{kind:'process',operationId:randomUUID(),ticketId:original.ticketId,expectedRevision:2,status:'resolved',reply:'合成处理结果'},adminToken),200).revision,3);
  assert.equal(expect(await command(b,{kind:'acknowledge',operationId:randomUUID(),ticketId:original.ticketId,expectedRevision:2}),200).code,'VERSION_CONFLICT');
  const reopened={...create(original.ticketId),kind:'reopen',expectedRevision:3,content:{...content,description:'重新明确选择的合成反馈正文'}};
  assert.equal(expect(await command(b,reopened),200).revision,4);current=await ticket(b,original.ticketId);assert.equal(current.status,'open');assert.equal(current.reply,null);
 });
 await check('withdrawal erases current text and reply without plaintext surviving in receipts or event history',async()=>{
  assert.equal(expect(await command(b,{kind:'withdraw',operationId:randomUUID(),ticketId:original.ticketId,expectedRevision:4}),200).revision,5);
  current=await ticket(b,original.ticketId);assert.equal(current.content,null);assert.equal(current.reply,null);assert.equal(current.source,null);assert.equal(current.status,'withdrawn');
  const replay=expect(await command(b,original),200);assert.equal(replay.phase,'open');assert.equal((await ticket(b,original.ticketId)).content,null);
  const history=expect(await call('/feedback/tickets/'+original.ticketId,{user:b}),200);assert.equal(JSON.stringify(history.events).includes('S62_SYNTHETIC'),false);
  const receipts=(await database.admin.query('SELECT receipt FROM feedback.operations WHERE actor_id=$1',[b.id])).rows;assert.equal(JSON.stringify(receipts).includes('S62_SYNTHETIC'),false);
  const blocked=expect(await command(a,{kind:'process',operationId:randomUUID(),ticketId:original.ticketId,expectedRevision:5,status:'resolved',reply:'迟到处理'},adminToken),200);assert.equal(blocked.code,'TICKET_TERMINAL');
 });
 await check('concurrent processing and withdrawal cannot overwrite a later ticket revision',async()=>{
  const fresh=create();expect(await command(b,fresh),200);
  const actions=await Promise.all([command(b,{kind:'withdraw',operationId:randomUUID(),ticketId:fresh.ticketId,expectedRevision:1}),command(a,{kind:'process',operationId:randomUUID(),ticketId:fresh.ticketId,expectedRevision:1,status:'processing',reply:'合成并发处理'},adminToken)]);
  assert.equal(actions.filter(response=>response.data.status==='APPLIED').length,1);
  const state=await ticket(b,fresh.ticketId);if(state.status!=='withdrawn')expect(await command(b,{kind:'withdraw',operationId:randomUUID(),ticketId:fresh.ticketId,expectedRevision:state.revision}),200);
  assert.equal((await ticket(b,fresh.ticketId)).content,null);
 });
 await check('receipt insertion fault rolls back a new ticket and its event',async()=>{
  const input=create();await database.admin.query(`CREATE FUNCTION public.s62_fault() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.operation_id='${input.operationId}'::uuid THEN RAISE EXCEPTION 'synthetic receipt fault';END IF;RETURN NEW;END$$;CREATE TRIGGER s62_fault BEFORE INSERT ON feedback.operations FOR EACH ROW EXECUTE FUNCTION public.s62_fault()`);
  try{expect(await command(b,input),500);assert.equal((await database.admin.query('SELECT count(*) n FROM feedback.tickets WHERE id=$1',[input.ticketId])).rows[0].n,'0');assert.equal((await database.admin.query('SELECT count(*) n FROM feedback.events WHERE ticket_id=$1',[input.ticketId])).rows[0].n,'0');}finally{await database.admin.query('DROP TRIGGER s62_fault ON feedback.operations;DROP FUNCTION public.s62_fault()');}
  assert.equal(expect(await command(b,input),200).revision,1);
 });
 await check('ticket lists use stable cursor pagination and exclude all unselected text',async()=>{
  for(let i=0;i<51;i++)expect(await command(b,create()),200);
  const first=expect(await call('/feedback/tickets',{user:b}),200);assert.equal(first.items.length,50);assert.ok(first.nextCursor);assert.equal(JSON.stringify(first.items).includes(content.description),false);
  const next=expect(await call('/feedback/tickets?before='+first.nextCursor,{user:b}),200);assert.ok(next.items.length);assert.equal(next.items.some(item=>first.items.some(old=>old.id===item.id)),false);
  expect(await call('/feedback/tickets?before=invalid',{user:b}),400);expect(await call('/feedback/tickets?before=9999999999999999999',{user:b}),400);
 });
 await check('retention expiry removes text on reads and cleanup is bounded',async()=>{
  const input=create();expect(await command(b,input),200);await database.admin.query("UPDATE feedback.tickets SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[input.ticketId]);
  const expired=await ticket(b,input.ticketId);assert.equal(expired.status,'expired');assert.equal(expired.content,null);assert.equal(expired.revision,2);
  await database.admin.query("UPDATE feedback.tickets SET expires_at=clock_timestamp()-interval '1 second' WHERE content IS NOT NULL");
  const count=Number((await runtime.db.identity.query('SELECT feedback.expire_text(2) n')).rows[0].n);assert.equal(count,2);
  const page=expect(await call('/feedback/tickets',{user:b}),200);assert.ok(page.items.every(item=>item.title===null));
 });
 await check('expired or revoked management authorization cannot read other feedback or process it',async()=>{
  await database.admin.query("UPDATE governance.control_sessions SET revoked_at=clock_timestamp() WHERE owner_id=$1",[a.id]);
  expect(await call('/feedback/tickets?all=1',{user:a,token:adminToken}),403,'CONTROL_SESSION_REQUIRED');
  expect(await call('/feedback/tickets/'+original.ticketId,{user:a,token:adminToken}),404,'NOT_FOUND');
  const denied={kind:'process',operationId:randomUUID(),ticketId:original.ticketId,expectedRevision:5,status:'resolved',reply:'无授权的原处理请求'};
  const receipt=expect(await command(a,denied,adminToken),200);assert.equal(receipt.status,'REJECTED');
  assert.deepEqual(expect(await call('/feedback/operations/'+denied.operationId,{user:a}),200),receipt);
 });
 await check('generation recovery fences old requests while a fresh login can query its historical receipt',async()=>{
  await runtime.close();generation=randomUUID();await writeFile(generationFile,generation);runtime=await createApplication();await runtime.app.listen(port,'127.0.0.1');
  expect(await call('/feedback/tickets',{user:b}),401,'SESSION_GENERATION_EXPIRED');b=await login(b);
  expect(await call('/feedback/operations/'+original.operationId,{user:b}),200);
  expect(await command(b,{kind:'withdraw',operationId:randomUUID(),ticketId:original.ticketId,expectedRevision:5}),200);
  expect(await call('/feedback/commands',{user:b,method:'POST',body:create(),gen:randomUUID()}),409,'RECOVERY_GENERATION_CHANGED');
 });
}catch(error){console.error('S62_FAILED '+String(error.message).split('\n')[0]);process.exitCode=1;}
finally{await runtime?.close().catch(()=>{});await database?.stop().catch(()=>{});await writeFile(join(task,'evidence/feedback-postgres.json'),JSON.stringify({status:process.exitCode?'FAIL':'PASS',at:new Date().toISOString(),results,fixturePreserved:true,secretsIncluded:false},null,2));}
