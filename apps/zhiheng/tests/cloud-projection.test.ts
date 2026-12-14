import test from'node:test';
import assert from'node:assert/strict';
import{randomBytes,randomUUID,createHash}from'node:crypto';
import{resolve,join}from'node:path';
import{createLocalProjectionFixture}from'../../../tests/fixtures/s63-local';
import{accountService}from'../server/modules/account';
import{knowledgeService}from'../server/modules/knowledge';
import{cloudFeedbackClient}from'../server/modules/account/cloud-feedback';
import{feedbackCommandSchema}from'../../../packages/contracts/src/cloud-feedback';

test('real JSON evidence is projected as selected metadata and later verification is reported separately',async()=>{
 const f=await createLocalProjectionFixture(join(resolve('work/tasks/duli-server-s63-20261110/tmp'),'unit-local-'+randomUUID()),randomBytes(32));
 try{
  const snapshot=f.projection.capture({ticketId:f.ticket.id,revision:1},f.proposalId,f.deliveryId);
  assert.equal(snapshot.delivery?.evidenceStatus,'current');assert.equal(snapshot.approval.verification?.result,'passed');assert.notEqual(snapshot.delivery?.targetVersion,snapshot.runtime.version);
  assert.equal(f.projection.capture(snapshot.source,f.proposalId).delivery,null);
  const encoded=JSON.stringify(snapshot);for(const marker of ['S63_PRIVATE_','/theme','synthetic-settings.json','diagnosis','notes','workspaceId'])assert.equal(encoded.includes(marker),false);
  f.failVerification();const changed=f.projection.capture(snapshot.source,f.proposalId,f.deliveryId);assert.equal(changed.approval.verification?.result,'failed');assert.equal(changed.delivery?.evidenceStatus,'changed');assert.notEqual(changed.observationHash,snapshot.observationHash);
 }finally{await f.close();}
});
test('confirmation recaptures local evidence before persisting and recovery retains the original confirmed snapshot',async()=>{
 const f=await createLocalProjectionFixture(join(resolve('work/tasks/duli-server-s63-20261110/tmp'),'unit-transport-'+randomUUID()),randomBytes(32));
 const user={id:randomUUID(),email:'projection@example.test',displayName:'合成投影用户'},generation=randomUUID(),cloudId=randomUUID();let sends=0,drop=false;const receipts=new Map<string,unknown>();
 const json=(value:unknown,headers={})=>new Response(JSON.stringify(value),{status:200,headers});
 const account=accountService(f.store,knowledgeService(f.store.scope('knowledge.notes')),'https://projection.example.test','desktop',{transport:async(input,init)=>{
  const path=new URL(String(input)).pathname.replace('/api/v1','');
  if(path==='/health')return json({examSystem:'CN_CPA',phase:'P1',syncGeneration:generation,capabilities:['account-feedback-v1','feedback-projection-v1']});
  if(path==='/auth/login')return json({user,csrfToken:'b'.repeat(64)},{'set-cookie':'cpa_session='+'a'.repeat(64)});
  if(path.endsWith('/projection'))return json({ticketId:cloudId,ownerId:user.id,revision:0,contentRevision:1,source:{ticketId:f.ticket.id,revision:1},canPublish:true,status:'empty',snapshot:null,seenRevision:0,reportedAt:null,reporter:'owner-reported',events:[],nextCursor:null});
  if(path==='/feedback/tickets')return json({items:[],nextCursor:null});
  if(path==='/feedback/commands'){sends++;const command=feedbackCommandSchema.parse(JSON.parse(String(init?.body)));const receipt={operationId:command.operationId,ticketId:cloudId,requestHash:createHash('sha256').update(JSON.stringify(command)).digest('hex'),status:'APPLIED',revision:1,phase:'reported'};receipts.set(command.operationId,receipt);if(drop)throw Error('synthetic lost response');return json(receipt);}
  if(path.startsWith('/feedback/operations/'))return json(receipts.get(path.split('/').at(-1)!));throw Error('Unexpected synthetic endpoint');
 }});
 const service=cloudFeedbackClient(f.store,account,f.feedback,f.key,()=>({}),f.projection),client=randomUUID();
 try{
  await account.login({email:user.email,password:'Synthetic-projection-password'});
  const first=await service.projectionPreview(client,{ticketId:cloudId,proposalId:f.proposalId,deliveryId:f.deliveryId},user.id);assert.equal(sends,0);
  f.failVerification();await assert.rejects(()=>service.confirm(client,{id:first.id,fingerprint:first.fingerprint,confirmSelectedText:true},user.id),error=>(error as{code?:string}).code==='PROJECTION_SOURCE_CHANGED');assert.equal(sends,0);
  const next=await service.projectionPreview(client,{ticketId:cloudId,proposalId:f.proposalId,deliveryId:f.deliveryId},user.id);drop=true;
  await assert.rejects(()=>service.confirm(client,{id:next.id,fingerprint:next.fingerprint,confirmSelectedText:true},user.id));
  const response=await service.reconcile(client,{operationId:next.command.operationId,retry:false},user.id);assert.equal(response.status,'SETTLED');assert.equal(sends,1);
  const state=await service.state(client,{},user.id);assert.equal(state.pending?.command.kind,'publish-projection');
  await service.received(client,{operationId:next.command.operationId},user.id);assert.equal((await service.state(client,{},user.id)).pending,null);
 }finally{service.closeLocal();await f.close();}
});
