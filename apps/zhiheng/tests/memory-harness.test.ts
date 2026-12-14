import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createStore} from '../server/storage';
import {learningMemory} from '../server/modules/neurons/learning';
import {nativeToolService} from '../server/modules/harness/native-tools';
import {agentPresetLibrary} from '../server/modules/harness/presets';
import {harnessFixture,rawModel,until} from './p42-fixture';
import {registeredToolName} from '../shared/harness-tools';
import type {LearningMemoryEvent} from '../shared/neurons';

const past:LearningMemoryEvent={kind:'classroom',ownerId:'test-course',turnId:'m:2',title:'长期股权投资',subject:'accounting',
  at:'2026-11-22T08:00:00Z',activity:'answer',question:'权益法现金股利怎样核算？',
  user:'我计入投资收益。',assistant:'当时错误在于把现金股利再次计入收益。'};

test('classroom recall is exact, requires consent before sending, and a finished Harness answer becomes a memory',async()=>{
  const db=createStore(':memory:'),key=randomBytes(32),memory=learningMemory(':memory:',db,key);
  memory.record(past);
  const f=harnessFixture({taskName:'duli-memory-gpt-20261122',memory,presets:agentPresetLibrary(null),nativeTools:{invoke:async()=>({})}});
  const c=f.service.workspace.createConversation({mode:'live',title:'合成验收',operationId:randomUUID()});
  const input={mode:'live',conversationId:c.id,prompt:'权益法现金股利我上次错在哪？',providerId:f.provider.id,sendPolicy:'direct',acceptUnknownPricing:true,maxOutputTokens:128};
  const start=(p:Awaited<ReturnType<typeof f.service.preview>>,allow=false)=>f.service.start({previewId:p.id,payloadHash:p.payloadHash,operationId:randomUUID(),acknowledge:true,...(allow?{allowRecall:true}:{})});
  try{
    const p=await f.service.preview(input);
    assert.equal(p.reviewMemories,true);assert.equal(p.memories?.[0].turnId,'m:2');
    await assert.rejects(start(p),/MEMORY_SHARE_REQUIRED/);assert.equal(f.launches.length,0);
    const skipped=await f.service.preview({...input,skipMemory:true});assert(!skipped.memories);assert(!skipped.context?.runtimePrompt.includes('再次计入收益'));
    const pref=f.service.memorySharing(f.provider.id);f.service.setMemorySharing(f.provider.id,{binding:pref.binding,enabled:true});
    const automatic=await f.service.preview(input);assert.equal(automatic.reviewMemories,false);
    f.service.setMemorySharing(f.provider.id,{binding:pref.binding,enabled:false});
    await assert.rejects(start(automatic),/MEMORY_SHARE_REQUIRED/);
    const {session,pageToken}=await start(p,true),tools=f.launches[0].runtime.tools;
    f.emit({v:1,type:'catalog',tools:tools.map((t:any)=>({...t,name:registeredToolName(t.name)}))});
    const wire=rawModel([],tools);
    wire.tools=tools.map((t:any)=>({name:registeredToolName(t.name),description:t.description,input_schema:t.inputSchema}));
    f.emit({v:1,type:'request',kind:'model',requestId:'a',payload:wire});
    await until(()=>f.responses.some(v=>v.requestId==='a'));
    assert(f.transmitted[0].messages.at(-1).content.includes('再次计入收益'));
    f.emit({v:1,type:'final',text:'P42_SYNTHETIC_OK'});
    await until(()=>f.service.session(session.id,pageToken).stopConfirmed);
    assert.equal(memory.read('chat:'+c.id,session.id)?.assistant,'P42_SYNTHETIC_OK');
    assert.equal(f.service.session(session.id,pageToken).memorySources?.[0].turnId,'m:2');
  }finally{await f.close();db.close();key.fill(0);}
});

test('the three native tools search, open a returned turn only, and mark literal user text idempotently',async()=>{
  const db=createStore(':memory:'),key=randomBytes(32),memory=learningMemory(':memory:',db,key);
  memory.record(past);memory.record({...past,kind:'harness',ownerId:'private-chat',project:'other-project'});
  const tools=nativeToolService(db,key,{memory,workflows:()=>{throw Error('UNUSED');},study:()=>{throw Error('UNUSED');}});
  const ev:LearningMemoryEvent={...past,kind:'harness',ownerId:'current',turnId:'current-turn',user:'请记住我想复习权益法现金股利',assistant:''};
  const ctx={memoryEvent:ev,memoryHits:new Set<string>(),sessionId:'s',invocationId:'i',projectId:null,assertActive(){}};
  try{
    const result=await tools.invoke('duli_memory_search',{query:'现金股利'},ctx) as {items:{id:string;turnId:string}[]};
    assert.equal(result.items.length,1);const {id,turnId}=result.items[0];
    assert.equal((await tools.invoke('duli_memory_read',{id,turnId},ctx) as any).item.user,past.user);
    await assert.rejects(tools.invoke('duli_memory_read',{id:'chat:private-chat',turnId},ctx),/LEARNING_MEMORY_SCOPE/);
    await assert.rejects(tools.invoke('duli_memory_remember',{quote:'编造的偏好'},ctx),/LEARNING_MEMORY_QUOTE/);
    for(let i=0;i<2;i++)await tools.invoke('duli_memory_remember',{quote:'复习权益法现金股利'},ctx);
    memory.record({...ev,assistant:'已完成。'});
    assert.deepEqual(memory.read('chat:current',ev.turnId)?.highlights,['复习权益法现金股利']);
  }finally{db.close();key.fill(0);}
});
