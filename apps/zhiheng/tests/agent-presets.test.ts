import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {agentPresetLibrary} from '../server/modules/harness/presets';
import {registeredToolName} from '../shared/harness-tools';
import {harnessFixture,rawModel,until} from './p42-fixture';

test('a session pins the selected home file across edits, gateway dispatch, restarts and new sessions',async()=>{
  const base=resolve(import.meta.dirname,'../../../work/tasks/duli-teaching-20261122/tmp');mkdirSync(base,{recursive:true});
  const dir=mkdtempSync(join(base,'presets-')), library=agentPresetLibrary(dir);
  const custom=library.save({name:'核对员',description:'测试',instructions:'只核对指明的问题。',tools:['session_info']});
  library.setDefault(custom.id);
  const f=harnessFixture({taskName:'duli-teaching-20261122',presets:library,nativeTools:{invoke:async()=>({})}});
  try{
    const newChat=()=>f.service.workspace.createConversation({title:'合成会话',mode:'live',operationId:randomUUID()});
    const chat=newChat(),input={mode:'live',providerId:f.provider.id,conversationId:chat.id,sendPolicy:'direct',prompt:'你好',acceptUnknownPricing:true};
    const preview=await f.service.preview(input);
    assert.deepEqual(preview.tools,['session_info']);assert.equal(preview.preset?.digest,custom.digest);
    const edited={...JSON.parse(readFileSync(join(dir,custom.id+'.json'),'utf8')),instructions:'变更后的工作方式'};
    writeFileSync(join(dir,custom.id+'.json'),JSON.stringify(edited)); // An external editor may retain the numeric revision.
    await assert.rejects(f.service.start({previewId:preview.id,payloadHash:preview.payloadHash,operationId:randomUUID(),acknowledge:true}),/PRESET_CHANGED/);
    const {session,pageToken}=await f.start({...input,maxOutputTokens:128});
    const tools=f.launches.at(-1).runtime.tools;
    const stored=f.service.workspace.conversation(chat.id).preset!;
    assert.equal(stored.instructions,edited.instructions);assert.equal(tools.length,1);
    f.emit({v:1,type:'catalog',tools:tools.map((t:any)=>({...t,name:registeredToolName(t.name)}))});
    f.emit({v:1,type:'request',kind:'model',requestId:'m',payload:rawModel([],tools)});
    await until(()=>f.responses.some(r=>r.requestId==='m'));
    assert(f.transmitted[0].messages[0].content.includes(edited.instructions));
    assert.deepEqual(f.transmitted[0].tools.map((t:any)=>t.function.name),['mcp__duli__session_info']);
    f.emit({v:1,type:'final',text:'P42_SYNTHETIC_OK'});await until(()=>f.service.session(session.id,pageToken).stopConfirmed);
    library.save({name:'修改',description:'',instructions:'第二次修改',tools:['session_info','duli_lesson_read'],expectedDigest:stored.digest},custom.id);
    const pinned=await f.service.preview(input);assert.equal(pinned.preset?.digest,stored.digest);
    await assert.rejects(f.service.preview({...input,presetId:'question-analysis'}),/PRESET_LOCKED/);
    assert.throws(()=>f.service.updateConversation(chat.id,{revision:f.service.workspace.conversation(chat.id).revision,presetId:'question-analysis'}),/PRESET_LOCKED/);
    const next=await f.service.preview({...input,conversationId:newChat().id});
    assert(next.tools.includes('duli_lesson_read'));assert.notEqual(next.preset?.digest,stored.digest);
    assert.equal(agentPresetLibrary(dir).default().digest,next.preset?.digest);
  }finally{await f.close();}
});
