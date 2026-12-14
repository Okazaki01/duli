import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {createStore} from '../server/storage';
import {knowledgeService} from '../server/modules/knowledge';
import {accountService} from '../server/modules/account';
import {feedbackService} from '../server/modules/feedback';
import {cloudFeedbackClient} from '../server/modules/account/cloud-feedback';
import {feedbackCommandSchema,feedbackListQuerySchema} from '../../../packages/contracts/src/cloud-feedback';
const content={title:'合成反馈标题',description:'S62_PRIVATE_SELECTED_DESCRIPTION',steps:'合成步骤',expected:'合成预期',actual:'合成现象'};
async function fixture(){
 const store=createStore(':memory:'),key=randomBytes(32),user={id:randomUUID(),email:'feedback@example.test',displayName:'合成反馈用户'},generation=randomUUID();
 const local=feedbackService(store,key,{}),source=local.create({operationId:randomUUID(),...content});
 let sends=0,drop=false,deny=false,failWrite=false;const receipts=new Map<string,unknown>();
 const json=(value:unknown,headers={})=>new Response(JSON.stringify(value),{status:200,headers});
 const account=accountService(store,knowledgeService(store.scope('knowledge.notes')),'https://feedback.example.test','desktop',{transport:async(input,init)=>{
  const path=new URL(String(input)).pathname.replace('/api/v1','');
  if(path==='/health')return json({examSystem:'CN_CPA',phase:'P1',syncGeneration:generation,capabilities:['account-feedback-v1']});
  if(path==='/auth/login')return json({user,csrfToken:'b'.repeat(64)},{'set-cookie':'cpa_session='+'a'.repeat(64)});
  if(path==='/feedback/tickets')return json({items:[],nextCursor:null});
  if(path==='/feedback/commands'){
   sends++;const command=feedbackCommandSchema.parse(JSON.parse(String(init?.body))),requestHash=createHash('sha256').update(JSON.stringify(command)).digest('hex');
   const receipt={operationId:command.operationId,ticketId:command.ticketId,requestHash,...(deny?{status:'REJECTED',code:'PLATFORM_ADMIN_REQUIRED'}:{status:'APPLIED',revision:1,phase:'open'})};receipts.set(command.operationId,receipt);
   if(drop){drop=false;throw Error('synthetic lost reply');}return json(receipt);
  }
  if(path.startsWith('/feedback/operations/')){const value=receipts.get(path.split('/').at(-1)!);return value?json(value):new Response(JSON.stringify({code:'OPERATION_NOT_FOUND'}),{status:404});}
  throw Error('Unexpected synthetic endpoint');
 }});
 const observed={...store,scope:<T,>(namespace:string)=>{const repository=store.scope<T>(namespace);return namespace==='account.cloud_feedback_pending'?{...repository,put:(id:string,value:T)=>{if(failWrite)throw Error('synthetic local storage failure');repository.put(id,value);}}:repository;}};
 const service=cloudFeedbackClient(observed,account,local,key,()=>({}));await account.login({email:user.email,password:'Synthetic-feedback-password'});
 return{store,account,local,source,service,user,client:randomUUID(),sends:()=>sends,drop(){drop=true;},deny(){deny=true;},failWrite(){failWrite=true;},close(){service.closeLocal();store.close();}};
}
test('selected local feedback is previewed without external transmission and source changes invalidate confirmation',async()=>{
 const f=await fixture();try{
  const draft=await f.service.localDraft(f.client,{ticketId:f.source.id,revision:1},f.user.id);assert.deepEqual(draft.content,content);
  const preview=await f.service.preview(f.client,{kind:'create',...draft},f.user.id);assert.equal(f.sends(),0);
  f.local.update(f.source.id,{revision:1,...content,title:'更新后的本机反馈'});
  await assert.rejects(()=>f.service.confirm(f.client,{id:preview.id,fingerprint:preview.fingerprint,confirmSelectedText:true},f.user.id),error=>(error as{code?:string}).code==='FEEDBACK_SOURCE_CHANGED');assert.equal(f.sends(),0);
 }finally{f.close();}
});
test('pending selected text is sealed before sending and lost replies settle by original receipt',async()=>{
 const f=await fixture();try{
  const preview=await f.service.preview(f.client,{kind:'create',content},f.user.id);f.drop();
  await assert.rejects(()=>f.service.confirm(f.client,{id:preview.id,fingerprint:preview.fingerprint,confirmSelectedText:true},f.user.id));
  const raw=f.store.scope<{encrypted:string}>('account.cloud_feedback_pending').all();assert.equal(JSON.stringify(raw).includes(content.description),false);assert.equal(raw.length,1);
  const state=await f.service.state(f.client,{},f.user.id);assert.equal(state.pending?.command.operationId,preview.command.operationId);
  const settled=await f.service.reconcile(f.client,{operationId:preview.command.operationId,retry:false},f.user.id);assert.equal(settled.status,'SETTLED');assert.equal(f.sends(),1);
  await f.service.received(f.client,{operationId:preview.command.operationId},f.user.id);assert.equal((await f.service.state(f.client,{},f.user.id)).pending,null);
 }finally{f.close();}
});
test('a page can replace its preview repeatedly and another panel cannot confirm it',async()=>{
 const f=await fixture();try{
  let preview=await f.service.preview(f.client,{kind:'create',content},f.user.id);const first=preview;
  for(let i=0;i<10;i++)preview=await f.service.preview(f.client,{kind:'create',content},f.user.id);
  await assert.rejects(()=>f.service.confirm(f.client,{id:first.id,fingerprint:first.fingerprint,confirmSelectedText:true},f.user.id));
  await assert.rejects(()=>f.service.confirm(randomUUID(),{id:preview.id,fingerprint:preview.fingerprint,confirmSelectedText:true},f.user.id));
  assert.equal((await f.service.confirm(f.client,{id:preview.id,fingerprint:preview.fingerprint,confirmSelectedText:true},f.user.id)).status,'SETTLED');assert.equal(f.sends(),1);
 }finally{f.close();}
});
test('a rejected processing command can be acknowledged without retaining an unusable pending slot',async()=>{
 const f=await fixture();try{
  f.deny();const command={kind:'process',operationId:randomUUID(),ticketId:randomUUID(),expectedRevision:1,status:'processing',reply:'合成失权处理'};
  const result=await f.service.command(f.client,command,f.user.id);assert.equal(result.receipt.status,'REJECTED');
  await f.service.received(f.client,{operationId:command.operationId},f.user.id);assert.equal((await f.service.state(f.client,{},f.user.id)).pending,null);
  assert.ok(await f.service.preview(f.client,{kind:'create',content},f.user.id));
 }finally{f.close();}
});
test('feedback inputs exclude attachments and invalid cursors fail through validation',()=>{
 assert.equal(feedbackCommandSchema.safeParse({kind:'create',ticketId:randomUUID(),operationId:randomUUID(),content,confirmSelectedText:true,policyVersion:'feedback-text-v1',attachments:['private.pdf']}).success,false);
 for(const before of ['invalid','0','9999999999999999999'])assert.equal(feedbackListQuerySchema.safeParse({before}).success,false);
});
test('failure to save the original prevents cloud transmission with an explicit unsent result',async()=>{
 const f=await fixture();try{const preview=await f.service.preview(f.client,{kind:'create',content},f.user.id);f.failWrite();await assert.rejects(()=>f.service.confirm(f.client,{id:preview.id,fingerprint:preview.fingerprint,confirmSelectedText:true},f.user.id),error=>(error as{code?:string}).code==='FEEDBACK_STORAGE_UNAVAILABLE');assert.equal(f.sends(),0);}finally{f.close();}
});
