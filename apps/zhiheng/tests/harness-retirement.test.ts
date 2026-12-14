import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {harnessFixture} from './p42-fixture';
import {seal} from '../server/modules/model-gateway/security';
import {extensionDigest,parseExtension} from '../server/modules/extensions/parse';
import {modelSupplierService} from '../server/modules/model-gateway/suppliers';
import {workforceService} from '../server/modules/workforce';
import type {StoredProvider} from '../server/modules/model-gateway';

test('retired sessions remain readable and cannot be continued through DSH or started directly',async()=>{
 const f=harnessFixture({taskName:'duli-remove-openhands-20261211'}),conversationId=randomUUID(),runId=randomUUID(),now=new Date().toISOString();
 try{
  const conversation={id:conversationId,title:'历史会话',engine:'openhands',mode:'live',projectId:null,revision:1,archived:false,createdAt:now,updatedAt:now};
  f.store.scope('p43.private.conversations').put(conversationId,{id:conversationId,encrypted:seal(JSON.stringify(conversation),f.key,conversationId)});
  const preview={input:{engine:'openhands',prompt:'之前的问题'},tools:[],scopes:[]};
  f.store.scope('p42.private.sessions').put(runId,{id:runId,conversationId,ownerSession:'old',ownerId:'old',engine:'openhands',mode:'live',status:'succeeded',createdAt:now,sdkVersion:'old',imageId:'sha256:'+'a'.repeat(64),modelSteps:1,toolCalls:0,message:'已完成',containerName:'duli-p61-'+runId,stopConfirmed:true,encrypted:seal(JSON.stringify({steps:[],events:[],preview,result:'之前的答案'}),f.key,runId)});
  const history=await f.service.conversationHistory(conversationId);
  assert.equal(history.conversation.engine,'openhands');
  assert.equal(history.turns[0].prompt,'之前的问题');
  assert.equal(history.turns[0].result,'之前的答案');
  assert.throws(()=>f.service.workspace.updateConversation(conversationId,{revision:1,archived:false}),/HARNESS_RETIRED/);
  await assert.rejects(f.service.preview({mode:'live',engine:'dsh',conversationId,prompt:'继续',providerId:f.provider.id,acceptUnknownPricing:true}),/HARNESS_RETIRED/);
  await assert.rejects(f.service.preview({mode:'live',engine:'openhands',prompt:'不允许启动',providerId:f.provider.id,acceptUnknownPricing:true}),/invalid_value/);
  assert.equal(f.launches.length,0);
 }finally{await f.close();}
});

test('old extensions keep existing DSH scope without turning OpenHands-only scopes into DSH',async()=>{
 const f=harnessFixture({taskName:'duli-remove-openhands-20261211'});
 try{
  const base={format:'DULI_EXTENSION_PACKAGE',formatVersion:1,kind:'skill',name:'测试',description:'合成技能',author:'测试',skills:[{id:'s',name:'技能',description:'测试',instructions:'测试'}],mcpServers:[]};
  for(const [id,engines] of [['both',['dsh','openhands']],['retired',['openhands']]] as const){
   const value={...base,id,version:'v1',engines},key=id+'@v1';
   f.store.scope('extensions.private.packages').put(key,{key,hash:extensionDigest(value),enabled:true,removed:false,revision:1,installedAt:new Date().toISOString(),probes:[],encrypted:seal(JSON.stringify(value),f.key,key)});
  }
  const snapshot=f.extensions.snapshot();
  assert.deepEqual(snapshot.items.find(item=>item.id==='both')?.engines,['dsh']);
  assert.deepEqual(snapshot.items.find(item=>item.id==='retired')?.engines,[]);
  assert.deepEqual(f.extensions.skillOptions('dsh').map(s=>s.packageKey),['both@v1']);
  assert.throws(()=>parseExtension('legacy.json',JSON.stringify({...base,id:'other',version:'v1',engines:['openhands']})));
  assert.throws(()=>parseExtension('unknown.json',JSON.stringify({...base,id:'other',version:'v1',engines:['dsh','unknown']})));
 }finally{await f.close();}
});

test('legacy provider only granted the retired engine does not receive DSH access',async()=>{
 const f=harnessFixture({taskName:'duli-remove-openhands-20261211'});
 try{
  const repo=f.store.scope<StoredProvider>('ai.private.providers'),p=repo.get(f.provider.id)!;
  repo.put(p.id,{...p,harnesses:['openhands']});
  const suppliers=modelSupplierService(f.store,repo,f.key,f.gateway);
  assert.deepEqual(suppliers.snapshot().suppliers[0].harnesses,[]);
  assert.deepEqual(f.gateway.list().find(model=>model.id===p.id)?.harnesses,[]);
  assert.throws(()=>f.gateway.assertHarness(p.id,'dsh'),/PROVIDER_HARNESS_UNAVAILABLE/);
 }finally{await f.close();}
});

test('retired agent profiles cannot be changed to DSH through the service API',async()=>{
 const f=harnessFixture({taskName:'duli-remove-openhands-20261211'}),id=randomUUID(),now=new Date().toISOString();
 try{
  const agent={id,name:'历史智能体',engine:'openhands',responsibility:'历史资料整理',mode:'live',providerId:f.provider.id,
    enabled:true,candidateExtension:false,maxOutputTokens:128,location:'local-foreground',revision:1,createdAt:now,updatedAt:now};
  f.store.scope('p50.private.agents').put(id,{id,encrypted:seal(JSON.stringify(agent),f.key,id)});
  const workforce=workforceService(f.store,f.key,{gateway:f.gateway,harness:f.service});
  const snapshot=await workforce.snapshot();
  const retained=snapshot.agents.find(item=>item.id===id)!;
  assert.equal(retained.engine,'openhands');
  assert.equal(retained.availability.available,false);
  await assert.rejects(workforce.updateAgent(id,{engine:'dsh',revision:1,name:agent.name,responsibility:agent.responsibility,
    mode:'live',providerId:agent.providerId,enabled:true,candidateExtension:false,maxOutputTokens:128,location:'local-foreground'}),/HARNESS_RETIRED/);
  assert.equal((await workforce.snapshot()).agents.find(item=>item.id===id)?.engine,'openhands');
 }finally{await f.close();}
});
