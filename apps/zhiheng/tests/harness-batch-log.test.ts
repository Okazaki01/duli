import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ChatStreamCollector,type ChatStreamEvent} from '../server/modules/model-gateway/stream-chat';
import {normalizeChatGeneration,validateChatInput,maxChatToolCalls} from '../server/modules/model-gateway/chat-wire';
import {runtimeTools,translateModelRequest,toMessagesResponse} from '../server/modules/harness/protocol';
import {harnessFixture,rawModel,modelResponse,until} from './p42-fixture';

const frame=(s:ChatStreamCollector,x:unknown)=>s.push(Buffer.from('data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n'));
const delta=(d:unknown,finish:string|null=null)=>({choices:[{index:0,delta:d,finish_reason:finish}]});
const tools=runtimeTools(false,true),spec=translateModelRequest(rawModel([],tools),tools,128);
const name='mcp__duli__draft_create';
const args={title:'仅供功能验证',content:'private-test-content-never-in-logs'};
function calls(count:number){return Array.from({length:count},(_,i)=>({id:'call_'+i,type:'function',function:{name,arguments:JSON.stringify(args)}}));}

test('interleaved tool deltas keep the correct IDs and argument buffers across all frames',()=>{
  const events:ChatStreamEvent[]=[],s=new ChatStreamCollector(undefined,e=>events.push(e));
  frame(s,delta({reasoning_content:'test-private-reasoning'}));
  frame(s,delta({tool_calls:[{index:1,id:'call_b',type:'function',function:{name,arguments:'{"title":'}},{index:0,id:'call_a',type:'function',function:{name:'mcp__duli__session_info',arguments:'{'}}]}));
  frame(s,delta({tool_calls:[{index:0,function:{arguments:'}'}},{index:1,function:{arguments:'"B","content":"LOCAL"}'}}]}));
  frame(s,delta({tool_calls:[]},'tool_calls'));frame(s,{choices:[],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});frame(s,'[DONE]');
  const result=normalizeChatGeneration(s.finish(),spec),planned=result.chatResponse.choices[0].message.tool_calls!;
  for(const c of planned)s.toolComplete(c.id,c.function.name,c.function.arguments);
  assert.deepEqual(planned.map(c=>[c.id,JSON.parse(c.function.arguments)]),[['call_a',{}],['call_b',{title:'B',content:'LOCAL'}]]);
  assert.deepEqual(events.filter(e=>e.type==='tool-call'&&e.phase==='complete').map(e=>e.type==='tool-call'&&e.index),[0,1]);
  assert.equal(result.usage?.totalTokens,30);
});

test('all validated calls must have exactly one matching tool result, including the maximum legal history',()=>{
  const all=calls(maxChatToolCalls),response={...modelResponse(),choices:[{index:0,message:{role:'assistant',content:'先查记录',tool_calls:all},finish_reason:'tool_calls'}]};
  const content=toMessagesResponse(normalizeChatGeneration(response,spec).chatResponse).content;
  const replies=all.toReversed().map(call=>({type:'tool_result',tool_use_id:call.id,content:'{"ok":true}'}));
  const raw=rawModel([{role:'assistant',content},{role:'user',content:replies}],tools);
  const decoded=translateModelRequest(raw,tools,128);assert.equal(decoded.messages.filter(m=>m.role==='tool').length,20);
  assert.throws(()=>validateChatInput({...decoded,messages:decoded.messages.slice(0,-1)}),/TOOL_PROTOCOL/);
  assert.throws(()=>validateChatInput({...decoded,messages:[...decoded.messages,decoded.messages.at(-1)]}),/TOOL_PROTOCOL/);
  const duplicate=structuredClone(response);duplicate.choices[0].message.tool_calls[19].id=all[0].id;
  assert.throws(()=>normalizeChatGeneration(duplicate,spec),/TOOL_PROTOCOL_INVALID_ID/);
  const unregistered=structuredClone(response);unregistered.choices[0].message.tool_calls[19].function.name='not_registered';
  assert.throws(()=>normalizeChatGeneration(unregistered,spec),/TOOL_PROTOCOL_INVALID_NAME/);
  const length=normalizeChatGeneration({choices:[{message:{role:'assistant',content:null,reasoning_content:'draft'},finish_reason:'length'}],usage:{prompt_tokens:2,completion_tokens:1200,total_tokens:1202}},spec);
  assert.equal(length.usage?.outputTokens,1200);assert.throws(()=>toMessagesResponse(length.chatResponse),/TRUNCATED/);
  const multistep:any[]=[{role:'system',content:'合成环境'},{role:'user',content:'test'}];
  for(let turn=0,offset=0;turn<11;turn++){const group=all.slice(offset,offset+(turn<9?2:1));offset+=group.length;
    multistep.push({role:'assistant',content:null,tool_calls:group},...group.map(c=>({role:'tool',tool_call_id:c.id,content:'done'})));}
  assert.equal(multistep.length,33);assert.equal(validateChatInput({...spec,messages:multistep}).messages.length,33);
});

test('two identical proposed writes are bound to separate call IDs and retries do not re-execute them',async()=>{
  const raw={...modelResponse(),choices:[{index:0,message:{role:'assistant',content:null,tool_calls:calls(2)},finish_reason:'tool_calls'}]};
  const f=harnessFixture({taskName:'duli-harness-fix-20261122',transport:async(_a,_b,_c,_d,_e,_signal,opt)=>{opt?.beforeDispatch?.();return raw;}});
  try{
    const {session,pageToken}=await f.start({candidateExtension:true});
    f.emit({v:1,type:'request',kind:'model',requestId:'m',payload:rawModel([],tools)});
    await until(()=>f.service.session(session.id,pageToken).status==='awaiting-confirmation');
    const step=f.service.session(session.id,pageToken).steps[0];
    await f.service.confirm(session.id,pageToken,{stepId:step.id,requestHash:step.requestHash,operationId:randomUUID(),acknowledgeOutbound:true});
    const send=(requestId:string,callId:string)=>f.emit({v:1,type:'request',kind:'tool',requestId,payload:{name:'draft_create',arguments:args,callId}});
    send('second','call_1');send('first','call_0');send('retry-first','call_0');
    await until(()=>f.responses.some(r=>r.requestId==='retry-first'));
    const ids=['second','first','retry-first'].map(k=>JSON.parse(f.responses.find(r=>r.requestId===k).data.content[0].text).id);
    assert.notEqual(ids[0],ids[1]);assert.equal(ids[1],ids[2]);
    assert.equal(f.service.session(session.id,pageToken).toolCalls,2);assert.equal(f.service.workspace.snapshot().candidates.length,2);
    const logs=await f.service.logs({engine:'dsh',sessionId:session.id});
    assert(!JSON.stringify(logs).includes(args.content));assert(!JSON.stringify(logs).includes(args.title));
    assert.equal(logs.groups[0].rows.filter(r=>r.message.includes('工具执行已返回')).length,2);
    await assert.rejects(f.service.logs({engine:'openhands',sessionId:session.id}),/NOT_FOUND/);
    send('unapproved','call_foreign');await until(()=>f.service.session(session.id,pageToken).status==='failed');
    assert.equal(f.service.workspace.snapshot().candidates.length,2);
  }finally{await f.close();}
});

test('a per-run unlimited request yields identical preview and outbound bytes without touching the model preference',async()=>{
 const f=harnessFixture({taskName:'duli-harness-fix-20261122'});
 try{
   for(const omit of [false,true]){
     const input={stream:false,...(omit?{omitOutputLimit:true}:{}),harnessEngine:'dsh' as const};
     const preview=f.gateway.previewChatRequest(f.provider.id,spec,null,input),body=JSON.parse(preview.bodyJson);
     assert.equal(body.max_tokens,omit?undefined:128);
     await f.gateway.generate(f.provider.id,'',undefined,{...input,harnessChat:spec,maxOutputTokens:null,expectedRequestHash:preview.requestHash,operationId:randomUUID()});
     assert.deepEqual(f.transmitted.at(-1),body);
   }
   assert.equal(f.gateway.binding(f.provider.id).provider.maxOutputTokens,128);
   await assert.rejects(f.service.preview({engine:'dsh',mode:'live',providerId:f.provider.id,prompt:'sk-never-store-this-synthetic',maxOutputTokens:null,acceptUnknownPricing:true}),/SENSITIVE/);
   const page=await f.service.logs({engine:'dsh'});assert(page.groups.some(g=>g.rows.some(r=>r.code==='SENSITIVE_INPUT_BLOCKED')));
   assert(!JSON.stringify(page).includes('never-store'));assert.deepEqual((await f.service.logs({engine:'openhands'})).groups,[]);
 }finally{await f.close();}
});

