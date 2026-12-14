import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createStore} from '../server/storage';
import {gatewayService,type StoredProvider,type ModelRun} from '../server/modules/model-gateway';
import {productAssistant} from '../server/modules/product-assistant';
import {offlineAction,directOpen} from '../shared/product-assistant';

test('assistant keeps lookup, study, diagnosis and explicit delegation distinct',()=>{
  for(const q of ['护眼强度在哪调','怎么调色温','在哪关夜灯'])assert.equal(offlineAction(q),'eye');
  assert.equal(offlineAction('在哪看错题'),'review');assert.equal(offlineAction('这道题为什么选 B'),'teach');
  assert.equal(offlineAction('PDF 导入失败'),'diagnose');assert.equal(offlineAction('把文件分类并列出重复文件'),'delegate');
  assert.equal(directOpen('请帮我打开资产中心'),true);assert.equal(directOpen('怎么打开资产中心'),false);
});
test('assistant validates model decisions, keeps local diagnostics out of outbound requests and checks receipts',async()=>{
  const db=createStore(':memory:'),key=randomBytes(32),id=randomUUID(),sessionId=randomUUID(),conversationId=randomUUID();
  const providers=db.scope<StoredProvider>('p');
  let sent='',calls=0,action='run_shell';
  const gateway=gatewayService(providers,db.scope<ModelRun>('r'),key,db,{transport:async(_url,_type,_path,_headers,body,_signal,options)=>{
    options?.beforeDispatch?.();calls++;sent=JSON.stringify(body);
    return {choices:[{message:{content:JSON.stringify({answer:'执行任意命令',action})},finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:10},model:'fixture'};
  }});
  try{
    const p=gateway.save({name:'本机验证',model:'fixture',baseUrl:'https://api.openai.com/v1',type:'openai-chat',enabled:true,apiKey:'fixture-secret'});
    const assistant=productAssistant(db,key,gateway,{executionStatus:()=>({conversationId,status:'awaiting-confirmation',stopConfirmed:false})});
    assistant.model({providerId:p.id});
    const input={id,epoch:assistant.state().epoch,providerId:p.id,origin:'dashboard',text:'我卡住了',context:{failure:{name:'PRIVATE_TEST.pdf',message:'internal detail'}}};
    const t=await assistant.ask(input);
    assert.equal(t.action,'none');assert(!t.answer.includes('执行任意命令'));assert(!sent.includes('PRIVATE_TEST')&&!sent.includes('internal detail'));
    assert.deepEqual(await assistant.ask(input),t);assert.equal(calls,1);
    action='diagnose';
    const enriched=await assistant.ask({...input,id:randomUUID()});assert(enriched.answer.includes('PRIVATE_TEST'));
    await assistant.ask({...input,id:randomUUID(),previous:enriched.id});assert(!sent.includes('PRIVATE_TEST')&&!sent.includes('internal detail'));
    await assert.rejects(assistant.ask({...input,text:'另一条问题'}),/IDEMPOTENCY_CONFLICT/);
    const task=await assistant.ask({...input,id:randomUUID(),text:'请委派给 Harness 核对文稿'});
    const receipt=assistant.receipt({taskId:task.id,sessionId,conversationId,phase:'succeeded'});
    assert.equal(receipt.phase,'awaiting-confirmation');
    assert.throws(()=>assistant.receipt({taskId:task.id,sessionId,conversationId:randomUUID(),phase:'succeeded'}),/MISMATCH/);
    assert.equal(assistant.clear().turns.length,0);await assert.rejects(assistant.ask(input),/HISTORY_CHANGED/);
  }finally{gateway.close();db.close();}
});
