import test from 'node:test';
import assert from 'node:assert/strict';
import {buildResponsesRequest,normalizeResponses} from '../server/modules/model-gateway/responses-wire';
import {ResponsesStreamCollector} from '../server/modules/model-gateway/responses-stream';
import type {ChatModelInput} from '../server/modules/model-gateway/chat-wire';
const provider={type:'openai-chat' as const,model:'gpt-6.2-astra',baseUrl:'https://api.openai.com/v1',reasoning:{adapter:'chat-effort' as const,levels:[{value:'medium',label:'中等'}],defaultEffort:'medium',canDisable:false}};
const tool={type:'function' as const,function:{name:'mcp__duli__session_info',description:'测试',parameters:{type:'object',properties:{},additionalProperties:false}}};
const first:ChatModelInput={messages:[{role:'user',content:'查看信息'}],tools:[tool]};
const prior=[{type:'reasoning',id:'rs_1',encrypted_content:'opaque-encrypted',summary:[]},{type:'function_call',id:'fc_1',call_id:'call_1',name:'mcp__duli__session_info',arguments:'{}'}];
const complete={id:'resp_1',model:provider.model,status:'completed',output:prior,usage:{input_tokens:20,output_tokens:10,total_tokens:30}};
test('Responses request carries selected effort, exact tool and encrypted prior reasoning',()=>{
  const r=buildResponsesRequest(provider,first,null,undefined,true,'medium');
  assert.equal(r.path,'/responses');assert.deepEqual(r.body.reasoning,{effort:'medium',summary:'auto'});
  assert.equal(r.body.store,false);assert.equal(r.body.parallel_tool_calls,false);assert.deepEqual(r.body.include,['reasoning.encrypted_content']);
  const next:ChatModelInput={...first,messages:[...first.messages,{role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:tool.function.name,arguments:'{}'}}]},{role:'tool',tool_call_id:'call_1',content:'{"ok":true}'}]};
  const pending=buildResponsesRequest(provider,next,null,undefined,true,'medium',[{callId:'call_1',output:prior}]);
  assert.deepEqual(pending.body.input.slice(1,3),prior);
  assert.throws(()=>buildResponsesRequest(provider,next,null,undefined,true,'medium',[]),/HARNESS_TOOL_PROTOCOL_INVALID/);
  const replaced=[{...prior[0]},{...prior[1],name:'changed'}];
  assert.throws(()=>buildResponsesRequest(provider,next,null,undefined,true,'medium',[{callId:'call_1',output:replaced}]),/HARNESS_TOOL_PROTOCOL_INVALID/);
  assert.throws(()=>buildResponsesRequest(provider,next,null,undefined,true,'medium',[{callId:'call_1',output:prior},{callId:'call_1',output:prior}]),/HARNESS_TOOL_PROTOCOL_INVALID/);
  const decoded=normalizeResponses(complete,first);assert.equal(decoded.chatResponse.choices[0].message.tool_calls?.[0].id,'call_1');assert.deepEqual(decoded.chatResponse.responsesOutput,prior);
});
test('Responses SSE forwards text and validated tool calls while retaining completed response',()=>{
  const events:any[]=[],collector=new ResponsesStreamCollector(undefined,e=>events.push(e));
  const frames=[
    {type:'response.created',response:{id:'resp_1'}},
    {type:'response.output_item.added',item:prior[1]},
    {type:'response.function_call_arguments.delta',delta:'{'},
    {type:'response.function_call_arguments.delta',delta:'}'},
    {type:'response.completed',response:complete},
  ];
  const wire=Buffer.from(frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join(''));
  for(let i=0;i<wire.length;i+=7)collector.push(wire.subarray(i,i+7));
  const result=collector.finish();assert.equal(result.id,'resp_1');assert.equal(events[0].type,'tool-call');
  const bad=new ResponsesStreamCollector();bad.push(Buffer.from('data: '+JSON.stringify({...frames[4],response:{...complete,output:[{...prior[1],arguments:'{"tampered":true}'}]}})+'\n\n'));assert.throws(()=>bad.finish(),/PROVIDER_STREAM_INVALID/);
});
test('truncated stream or unsupported output cannot be presented as a valid tool response',()=>{
  const c=new ResponsesStreamCollector();c.push(Buffer.from('data: '+JSON.stringify({type:'response.created'})+'\n\n'));assert.throws(()=>c.finish(),/PROVIDER_STREAM_INCOMPLETE/);
  assert.throws(()=>normalizeResponses({...complete,output:[{type:'computer_call'}]},first),/HARNESS_MODEL_RESPONSE_UNSUPPORTED/);
});

