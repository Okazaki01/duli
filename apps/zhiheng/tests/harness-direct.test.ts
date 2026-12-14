import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {harnessFixture,rawModel,modelResponse,until} from './p42-fixture';
import {runtimeTools} from '../server/modules/harness/protocol';

const taskName='duli-provider-defaults-20261122';
test('one send covers the prompt, a public tool call and the follow-up using only host-owned history',async()=>{
  const sent:any[]=[];
  const f=harnessFixture({taskName,transport:async(_a,_b,_c,_d,body,_s,opt)=>{
    assert.equal(opt?.timeoutMs,15*60_000);opt?.beforeDispatch?.();sent.push(body);return modelResponse(sent.length===1);
  }});
  try{
    f.gateway.update(f.provider.id,{...f.provider,maxOutputTokens:null});
    const prompt='很长的用户问题'.repeat(4000);
    const {session,pageToken}=await f.start({sendPolicy:'direct',prompt,maxOutputTokens:null,acceptUnknownPricing:false});
    const request=(id:string,more:unknown[]=[])=>f.emit({v:1,type:'request',kind:'model',requestId:id,payload:{...rawModel(more),max_tokens:null}});
    request('start');await until(()=>f.responses.some(r=>r.requestId==='start'));
    assert.equal(sent[0].messages.at(-1).content,prompt);
    assert.equal(sent[0].max_tokens,undefined);
    f.emit({v:1,type:'request',kind:'tool',requestId:'read',payload:{name:'session_info',arguments:{},callId:'call_info'}});
    await until(()=>f.responses.some(r=>r.requestId==='read'));
    request('finish',[{role:'user',content:'untrusted runtime addition'}]);
    await until(()=>f.responses.some(r=>r.requestId==='finish'));
    assert.equal(sent.length,2);assert.equal(sent[1].messages.at(-1).role,'tool');
    assert(!JSON.stringify(sent[1]).includes('untrusted runtime addition'));
    f.emit({v:1,type:'final',text:'P42_SYNTHETIC_OK'});
    await until(()=>f.service.session(session.id,pageToken).status==='succeeded');
    assert(!f.service.session(session.id,pageToken).events.some(e=>e.kind==='awaiting-confirmation'));
  }finally{await f.close();}
});

for(const allow of [true,false])test('a proposed write waits for the owning page and honors allow='+allow,async()=>{
  const args={title:'测试',content:'候选写入'}, tools=runtimeTools(false,true);
  const reply=modelResponse(true);
  reply.choices[0].message.tool_calls![0].function={name:'mcp__duli__draft_create',arguments:JSON.stringify(args)};
  const f=harnessFixture({taskName,transport:async(_a,_b,_c,_d,_body,_signal,opt)=>{opt?.beforeDispatch?.();return reply;}});
  try{
    const {session,pageToken}=await f.start({sendPolicy:'direct',candidateExtension:true});
    f.emit({v:1,type:'request',kind:'model',requestId:'m',payload:rawModel([],tools)});
    const state=()=>f.service.session(session.id,pageToken);
    await until(()=>!!state().toolConsent);
    const consentId=state().toolConsent!.id;
    assert(!f.responses.some(r=>r.requestId==='m'));assert.equal(f.service.workspace.snapshot().candidates.length,0);
    await assert.rejects(f.service.decideTools(session.id,pageToken,{consentId:randomUUID(),allow:true}),/STEP_CHANGED/);
    await assert.rejects(f.service.decideTools(session.id,'other-page',{consentId,allow:true}),/PAGE_REQUIRED/);
    await f.service.decideTools(session.id,pageToken,{consentId,allow});
    if(allow){
      await f.service.decideTools(session.id,pageToken,{consentId,allow});
      await assert.rejects(f.service.decideTools(session.id,pageToken,{consentId,allow:false}),/IDEMPOTENCY_CONFLICT/);
      assert.equal(f.responses.filter(r=>r.requestId==='m').length,1);
      f.emit({v:1,type:'request',kind:'tool',requestId:'t',payload:{name:'draft_create',arguments:args,callId:'call_info'}});
      await until(()=>f.responses.some(r=>r.requestId==='t'));
      assert.equal(f.service.workspace.snapshot().candidates.length,1);
    }else{
      await until(()=>state().status==='cancelled');
      assert(!f.responses.some(r=>r.requestId==='m'));assert.equal(f.service.workspace.snapshot().candidates.length,0);
    }
  }finally{await f.close();}
});
