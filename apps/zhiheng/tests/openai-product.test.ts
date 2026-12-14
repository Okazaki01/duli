import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createStore} from '../server/storage';
import {gatewayService,type StoredProvider} from '../server/modules/model-gateway';
import {modelSupplierService} from '../server/modules/model-gateway/suppliers';
import {buildResponsesRequest} from '../server/modules/model-gateway/responses-wire';
import {resolveProviderAddresses} from '../server/modules/model-gateway/security';
import {providerSupportsHarness,supplierPresets} from '../shared/model-suppliers';
import {reasoningCapabilities,supportsTextConversation,usesOpenAiResponsesForTools,validateReasoning} from '../shared/reasoning';
import type {ChatModelInput} from '../server/modules/model-gateway/chat-wire';

const official='https://api.openai.com/v1';
const tool={type:'function' as const,function:{name:'session_info',description:'Synthetic tool',parameters:{type:'object',properties:{},additionalProperties:false}}};
const first:ChatModelInput={messages:[{role:'user',content:'Read the session.'}],tools:[tool]};
const prior=[{type:'reasoning',id:'rs_1',summary:[],encrypted_content:'opaque-reasoning'},
  {type:'function_call',id:'fc_1',call_id:'call_1',name:'session_info',arguments:'{}'}];
const response=(output:unknown[])=>({id:'resp_1',model:'gpt-6.2-sol',status:'completed',output,usage:{input_tokens:15,output_tokens:8,total_tokens:23}});

test('official preset and existing Chat GPT use Responses only for the supported engine and origin',()=>{
  const preset=supplierPresets.find(item=>item.id==='openai')!;
  assert.equal(preset.type,'openai-responses');assert.equal(preset.baseUrl,official);
  const responses={type:'openai-responses' as const,baseUrl:official,model:'gpt-6.2-sol',harnesses:['dsh' as const]};
  assert.equal(providerSupportsHarness(responses,'dsh'),true);
  assert.equal(providerSupportsHarness({...responses,harnesses:['openhands']},'openhands'),false);
  assert.equal(providerSupportsHarness({...responses,baseUrl:'https://proxy.example/v1'},'dsh'),false);
  assert.equal(usesOpenAiResponsesForTools(responses),true);
  assert.equal(usesOpenAiResponsesForTools({...responses,type:'openai-chat'}),true);
  assert.equal(usesOpenAiResponsesForTools({...responses,type:'openai-chat',baseUrl:'https://proxy.example/v1'}),false);
  assert.equal(usesOpenAiResponsesForTools({...responses,type:'openai-chat',baseUrl:'https://api.openai.com.evil.example/v1'}),false);
  assert.equal(usesOpenAiResponsesForTools({...responses,type:'openai-chat',model:'other-model'}),false);
});

test('reasoning levels follow verified official models without inventing settings for unknown GPTs',()=>{
  const p={type:'openai-responses' as const,baseUrl:official,model:'gpt-6.2-sol'};
  assert.deepEqual(reasoningCapabilities(p).profile?.levels.map(level=>level.value),['low','medium','high','xhigh','max']);
  assert.throws(()=>validateReasoning(p,'off'),/REASONING_OFF_UNSUPPORTED/);
  const known={...p,model:'gpt-6.1-terra'};
  assert.equal(validateReasoning(known,'off').value,'off');
  assert.deepEqual(buildResponsesRequest(known,first,null,undefined,false,'off').body.reasoning,{effort:'none'});
  for(const model of ['gpt-5.6','gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna'])assert.equal(validateReasoning({...p,model},'off').value,'off');
  const unknown=buildResponsesRequest({...p,model:'gpt-4.1'},first,null);
  assert.equal('reasoning' in unknown.body,false);
  assert.equal('max_output_tokens' in unknown.body,false);
});

test('official specialized models do not appear as text providers while proxy names remain untouched',()=>{
  for(const model of ['gpt-image-2.6-preview','text-embedding-3-large','gpt-4o-realtime-preview','gpt-live-1.1','gpt-4o-mini-transcribe','gpt-4o-audio-preview','tts-1','omni-moderation-latest','whisper-1','dall-e-3','sora-2','computer-use-preview']){
    const provider={type:'openai-chat' as const,baseUrl:official,model,harnesses:['dsh' as const]};
    assert.equal(supportsTextConversation(provider),false,model);
    assert.equal(providerSupportsHarness(provider,'dsh'),false,model);
    assert.equal(supportsTextConversation({...provider,baseUrl:'https://proxy.example/v1'}),true,model);
  }
  assert.equal(supportsTextConversation({baseUrl:official,model:'gpt-6.2-sol'}),true);
  assert.equal(supportsTextConversation({baseUrl:official,model:'unknown-future-model'}),true);
});

test('official DNS fallback happens before dispatch and never accepts a private candidate',async()=>{
  let publicCalls=0;
  const good=[{address:'1.1.1.1',family:4}],bad=[{address:'127.0.0.1',family:4}];
  const resolvers={system:async(_host:string)=>bad,public:async(host:string)=>{publicCalls++;assert.equal(host,'api.openai.com');return good;}};
  assert.deepEqual(await resolveProviderAddresses(new URL(official),'openai-responses',undefined,false,resolvers),good);
  assert.equal(publicCalls,1);
  const broken={...resolvers,system:async()=>{throw Error('synthetic DNS failure');}};
  assert.deepEqual(await resolveProviderAddresses(new URL(official),'openai-chat',undefined,false,broken),good);
  const poisoned={...resolvers,public:async()=>[...good,...bad]};
  await assert.rejects(resolveProviderAddresses(new URL(official),'openai-responses',undefined,false,poisoned),/PRIVATE_ADDRESS_BLOCKED/);
  const mixed={...resolvers,system:async()=>[...good,...bad]};
  await assert.rejects(resolveProviderAddresses(new URL(official),'openai-chat',undefined,false,mixed),/PRIVATE_ADDRESS_BLOCKED/);
  const before=publicCalls;
  await assert.rejects(resolveProviderAddresses(new URL('https://proxy.example/v1'),'openai-chat',undefined,false,resolvers),/PRIVATE_ADDRESS_BLOCKED/);
  assert.equal(publicCalls,before);
  const controller=new AbortController();controller.abort();
  await assert.rejects(resolveProviderAddresses(new URL(official),'openai-chat',controller.signal,false,resolvers),/REQUEST_CANCELLED/);
});

test('supplier discovery to two Responses turns preserves roles, tool results and encrypted reasoning',async()=>{
  const store=createStore(':memory:'),key=randomBytes(32),providers=store.scope<StoredProvider>('ai.private.providers');
  const requests:{path:string;body:any}[]=[];
  const gateway=gatewayService(providers,store.scope('model_gateway.runs'),key,store,{transport:async(_base,_type,path,_headers,body,_signal,control)=>{
    control?.beforeDispatch?.();requests.push({path,body});
    return requests.length===1?response(prior):response([{type:'message',role:'assistant',content:[{type:'output_text',text:'Synthetic answer'}]}]);
  }});
  const suppliers=modelSupplierService(store,providers,key,gateway,{transport:async(_base,_type,path,_headers,_signal,control)=>{
    control?.beforeDispatch?.();assert.equal(path,'/models');return {data:[{id:'gpt-6.2-sol'}]};
  }});
  try{
    const preset=supplierPresets.find(item=>item.id==='openai')!;
    let supplier=suppliers.create({name:preset.name,identifier:preset.identifier,presetId:preset.id,type:preset.type,baseUrl:preset.baseUrl,
      apiKey:'SYNTHETIC_CREDENTIAL',enabled:true,publicDns:false,harnesses:['dsh'],operationId:randomUUID()});
    const found=await suppliers.discover(supplier.id,{revision:supplier.revision});
    supplier=suppliers.addModels(supplier.id,{revision:supplier.revision,operationId:randomUUID(),models:found.models});
    const provider=supplier.models[0];assert.equal(provider.maxOutputTokens,null);gateway.assertHarness(provider.id,'dsh');
    const preview=gateway.previewChatRequest(provider.id,first,null,{harnessEngine:'dsh',reasoningEffort:'high'});
    const firstResult=await gateway.generate(provider.id,'',undefined,{harnessChat:first,harnessEngine:'dsh',reasoningEffort:'high',expectedRequestHash:preview.requestHash});
    assert.equal(requests[0].path,'/responses');assert.deepEqual(requests[0].body.reasoning,{effort:'high',summary:'auto'});
    assert.equal(requests[0].body.max_output_tokens,undefined);
    const second:ChatModelInput={...first,messages:[...first.messages,{role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'session_info',arguments:'{}'}}]},
      {role:'tool',tool_call_id:'call_1',content:'{"ok":true}'}]};
    const result=await gateway.generate(provider.id,'',undefined,{harnessChat:second,harnessEngine:'dsh',reasoningEffort:'high',
      previousResponses:[{callId:'call_1',output:firstResult.chatResponse!.responsesOutput!}]});
    assert.deepEqual(requests[1].body.input.slice(1,3),prior);
    assert.deepEqual(requests[1].body.input[3],{type:'function_call_output',call_id:'call_1',output:'{"ok":true}'});
    assert.equal(result.chatResponse?.choices[0].message.content,'Synthetic answer');assert.equal(result.budgetStatus,'accounted');
  }finally{gateway.close();store.close();key.fill(0);}
});

test('legacy official Chat GPT routes to Responses, third party Chat keeps Chat and unknown results are not resent',async()=>{
  const store=createStore(':memory:'),key=randomBytes(32),providers=store.scope<StoredProvider>('ai.private.providers');
  const paths:string[]=[];let fail=false;
  const gateway=gatewayService(providers,store.scope('model_gateway.runs'),key,store,{transport:async(_base,_type,path,_headers,_body,_signal,control)=>{
    control?.beforeDispatch?.();paths.push(path);if(fail)throw Error('SYNTHETIC_DISCONNECT');
    return path==='/responses'?response([{type:'message',role:'assistant',content:[{type:'output_text',text:'Response'}]}]):
      {id:'chat_1',model:'proxy',choices:[{index:0,message:{role:'assistant',content:'Chat'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}};
  }});
  try{
    const legacy=gateway.save({name:'Legacy',type:'openai-chat',baseUrl:official,model:'gpt-6.2-sol',apiKey:'SYNTHETIC_CREDENTIAL',enabled:true});
    const proxy=gateway.save({name:'Proxy',type:'openai-chat',baseUrl:'https://proxy.example/v1',model:'gpt-6.2-sol',apiKey:'SYNTHETIC_CREDENTIAL',enabled:true});
    const plain:ChatModelInput={messages:[{role:'system',content:'System'},{role:'user',content:'Question'}],tools:[]};
    await gateway.generate(legacy.id,'',undefined,{harnessChat:plain,harnessEngine:'dsh',reasoningEffort:'medium'});
    await gateway.generate(proxy.id,'',undefined,{harnessChat:plain,harnessEngine:'dsh'});
    assert.deepEqual(paths,['/responses','/chat/completions']);
    fail=true;const operationId=randomUUID();
    await assert.rejects(gateway.generate(legacy.id,'',undefined,{harnessChat:plain,harnessEngine:'dsh',operationId}),/SYNTHETIC_DISCONNECT/);
    await assert.rejects(gateway.generate(legacy.id,'',undefined,{harnessChat:plain,harnessEngine:'dsh',operationId}),/PROVIDER_RESULT_UNKNOWN/);
    assert.equal(paths.length,3);
  }finally{gateway.close();store.close();key.fill(0);}
});
