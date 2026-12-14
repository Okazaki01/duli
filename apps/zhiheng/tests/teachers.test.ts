import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createStore} from '../server/storage';
import {teacherService} from '../server/modules/ai-tutor/teachers';
import {aiTutorService,type RetrievalPort} from '../server/modules/ai-tutor';
import {gatewayService,type StoredProvider,type ModelRun} from '../server/modules/model-gateway';
import {createApp} from '../server/app';
import {teacherPresets,type TeacherInput} from '../shared/teachers';
import type {AiPreview} from '../shared/ai-contracts';

const custom:TeacherInput={name:'合成税法白话老师',description:'用例子拆解学习目标。',instructions:'TEACHER_STYLE_SYNTHETIC 先举例，再让学习者复述。',mode:'planner',providerId:null,enabled:true};
function setup(){
  const store=createStore(':memory:'),key=randomBytes(32),wire:unknown[]=[],controls:{pause?:Promise<void>}={};
  const gateway=gatewayService(store.scope<StoredProvider>('model_gateway.providers'),store.scope<ModelRun>('model_gateway.runs'),key,store,{transport:async(_url,_type,_path,_headers,body,_signal,control)=>{
    await controls.pause;control?.beforeDispatch?.();wire.push(body);
    return {choices:[{message:{content:JSON.stringify({summary:'合成讲解已生成。',steps:[],limitations:['合成验收数据。'],followUp:'请复述本周目标。',planSuggestion:null})},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:40,total_tokens:140}};
  }});
  const provider=gateway.save({name:'合成模型',type:'openai-chat',baseUrl:'https://teacher.example/v1',model:'teacher-synthetic',apiKey:'SYNTHETIC_ONLY',enabled:true,jsonOutput:true,maxOutputTokens:null});
  const teachers=teacherService(store,key,id=>gateway.list().some(model=>model.id===id));
  const retrieval:RetrievalPort={status:()=>({available:false,sourceVersion:'synthetic',recordCount:0,corpusSha256:null,vectorReady:false,embeddingModel:'synthetic',embeddingModelSha256:null,dimension:0,indexPathConfigured:false,building:false,progress:{completed:0,total:0},notice:'synthetic only'}),
    build:async()=>retrieval.status(),search:async()=>{throw Error('NOT_USED');},resolve:async()=>[],verify:async()=>{},dispose:async()=>{}};
  const tutor=aiTutorService(store,key,{gateway,resolveTeacher:teachers.binding,retrieval:()=>retrieval,
    profileContext:()=>({profile:{displayName:'PRIVATE_NAME_NOT_SELECTED',stage:'professional',subjects:['accounting'],targetYear:2026,dailyMinutes:60}}),
    sourceBinding:()=> 'synthetic',verifySourceSync:()=>{},previewPlan:()=>null,saveNote:()=>null});
  const input={question:'请安排一周学习目标。',year:2026,mode:'planner' as const,providerId:provider.id,fallbackProviderIds:[],evidenceIds:[],profileFields:['subjects','availableTime'] as ('subjects'|'availableTime')[],maxOutputTokens:null,allowReferenceYear:false,acceptUnknownPricing:true};
  return {store,key,gateway,teachers,tutor,input,provider,wire,controls};
}
const request=(preview:AiPreview)=>({previewId:preview.id,revision:preview.revision,payloadHash:preview.payloadHash,operationId:randomUUID()});

test('teachers seed editable presets, encrypt configurations, preserve IDs and replay operations without resurrection',()=>{
  const f=setup();
  try{
    assert.equal(f.teachers.list().length,4);
    const op=randomUUID(),created=f.teachers.create({...custom,providerId:f.provider.id,operationId:op});
    assert.equal(f.teachers.create({...custom,providerId:f.provider.id,operationId:op}).id,created.id);
    assert.ok(!JSON.stringify(f.store.scope('ai.private.teachers').all()).includes(custom.instructions));
    const update={...custom,name:'更新的教师',providerId:f.provider.id,revision:created.revision,operationId:randomUUID()};
    const changed=f.teachers.update(created.id,update);
    assert.equal(f.teachers.update(created.id,update).revision,changed.revision);
    assert.throws(()=>f.teachers.update(created.id,{...update,operationId:randomUUID()}),/AI_TEACHER_CHANGED/);
    const removed=f.teachers.archive(created.id,{revision:changed.revision,operationId:randomUUID()});
    assert.equal(f.teachers.list().some(profile=>profile.id===created.id),false);
    assert.equal(f.teachers.create({...custom,providerId:f.provider.id,operationId:op}).archived,true);
    const restored=f.teachers.restore(created.id,{revision:removed.revision,operationId:randomUUID()});
    assert.equal(restored.archived,false);assert.equal(restored.name,'更新的教师');
    const reopened=teacherService(f.store,f.key,()=>true);
    assert.equal(reopened.list().length,5);assert.equal(reopened.list().find(profile=>profile.id===created.id)?.name,'更新的教师');
    assert.throws(()=>teacherService(f.store,randomBytes(32),()=>true).list(),/AI_TEACHER_STATE_INVALID/);
  }finally{f.gateway.close();f.store.close();}
});

test('teacher requirements enter the exact approved model request and result snapshot with no extra profile fields',async()=>{
  const f=setup();
  try{
    const teacher=f.teachers.create({...custom,operationId:randomUUID()});
    const preview=await f.tutor.preview({...f.input,teacherId:teacher.id,teacherRevision:teacher.revision});
    assert.equal(preview.teacher?.name,custom.name);assert.ok(preview.outboundSystem.includes(custom.instructions));
    const body=JSON.parse(preview.outboundBodies[0].bodyJson);
    assert.ok(body.messages[0].content.includes(custom.instructions));
    assert.equal(preview.outboundPrompt.includes('PRIVATE_NAME_NOT_SELECTED'),false);
    assert.deepEqual(Object.keys(preview.profile),['subjects','availableTime']);
    assert.equal(preview.input.maxOutputTokens,null);
    const result=await f.tutor.generate(request(preview));
    assert.equal(result.status,'succeeded');assert.equal(result.teacher?.name,custom.name);assert.equal(f.wire.length,1);
    assert.ok(JSON.stringify(f.wire[0]).includes(custom.instructions));
    assert.equal(f.tutor.result(result.id).teacher?.revision,teacher.revision);
  }finally{await f.tutor.close();f.gateway.close();f.store.close();}
});

test('editing, disabling or archiving a teacher invalidates its unsent consent snapshot',async()=>{
  for(const action of ['edit','disable','archive'] as const){
    const f=setup();
    try{
      const teacher=f.teachers.create({...custom,operationId:randomUUID()});
      const preview=await f.tutor.preview({...f.input,teacherId:teacher.id,teacherRevision:teacher.revision});
      if(action==='archive')f.teachers.archive(teacher.id,{revision:teacher.revision,operationId:randomUUID()});
      else f.teachers.update(teacher.id,{...custom,enabled:action!=='disable',name:'已修改',revision:teacher.revision,operationId:randomUUID()});
      await assert.rejects(f.tutor.generate(request(preview)),/AI_TEACHER_CHANGED|AI_TEACHER_UNAVAILABLE/);
      assert.equal(f.wire.length,0);
    }finally{await f.tutor.close();f.gateway.close();f.store.close();}
  }
});

test('the final dispatch check catches a teacher change after gateway admission and preserves unrelated teachers',async()=>{
  const f=setup();let release=()=>{};
  try{
    const teacher=f.teachers.create({...custom,operationId:randomUUID()});
    const preview=await f.tutor.preview({...f.input,teacherId:teacher.id,teacherRevision:teacher.revision});
    f.controls.pause=new Promise<void>(accept=>{release=accept;});
    const generating=f.tutor.generate(request(preview));await new Promise(accept=>setImmediate(accept));
    f.teachers.update(teacher.id,{...custom,instructions:'新的教学要求',revision:teacher.revision,operationId:randomUUID()});release();
    const result=await generating;
    assert.notEqual(result.status,'succeeded');assert.equal(f.wire.length,0);
    f.controls.pause=undefined;
    const preset=f.teachers.list().find(profile=>profile.id===teacherPresets[3].id)!;
    const unaffected=await f.tutor.preview({...f.input,teacherId:preset.id,teacherRevision:preset.revision});
    assert.equal((await f.tutor.generate(request(unaffected))).status,'succeeded');
  }finally{release();await f.tutor.close();f.gateway.close();f.store.close();}
});

test('teacher configuration rejects missing model bindings and pasted connection keys',()=>{
  const f=setup();
  try{
    assert.throws(()=>f.teachers.create({...custom,providerId:randomUUID(),operationId:randomUUID()}),/AI_TEACHER_MODEL_NOT_FOUND/);
    assert.throws(()=>f.teachers.create({...custom,instructions:'sk-SYNTHETIC-SECRET-EXAMPLE-123456',operationId:randomUUID()}),/AI_TEACHER_SENSITIVE_INPUT/);
    const preset=f.teachers.list()[0];
    const changed=f.teachers.update(preset.id,{...custom,revision:preset.revision,operationId:randomUUID()});
    assert.equal(changed.presetId,preset.presetId);assert.equal(changed.name,custom.name);
  }finally{f.gateway.close();f.store.close();}
});

test('teacher HTTP entry points retain desktop and origin guards and stay outside ordinary learning backups',async()=>{
  const token='SYNTHETIC_TEACHER_DESKTOP',app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:54421,desktopToken:token});
  const headers={host:'127.0.0.1:54421',origin:'http://127.0.0.1:54421','x-desktop-session':token};
  try{
    assert.equal((await app.inject('/api/ai/teachers')).statusCode,401);
    const payload={...custom,operationId:randomUUID()};
    assert.equal((await app.inject({method:'POST',url:'/api/ai/teachers',headers:{...headers,origin:'https://other.example'},payload})).statusCode,403);
    const response=await app.inject({method:'POST',url:'/api/ai/teachers',headers,payload});
    assert.equal(response.statusCode,200);const teacher=response.json();
    assert.equal(teacher.name,custom.name);assert.equal((await app.inject({url:'/api/ai/teachers',headers})).json().length,5);
    const backup=(await app.inject({url:'/api/export',headers})).body;
    assert.equal(backup.includes(custom.instructions),false);assert.equal(backup.includes(custom.name),false);
    assert.equal((await app.inject({method:'DELETE',url:'/api/ai/teachers/'+teacher.id,headers,payload:{revision:teacher.revision,operationId:randomUUID()}})).statusCode,200);
    assert.equal((await app.inject({url:'/api/ai/teachers?archived=1',headers})).json().length,5);
  }finally{await app.close();}
});
