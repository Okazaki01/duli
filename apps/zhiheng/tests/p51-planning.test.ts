import test from 'node:test';import assert from 'node:assert/strict';import {randomBytes,randomUUID} from 'node:crypto';
import {createStore} from '../server/storage';import {gatewayService} from '../server/modules/model-gateway';import {ProviderTransportError} from '../server/modules/model-gateway/security';import {workflowPlanningService,parseWorkflowPlan} from '../server/modules/workflows/planning';import {createApp} from '../server/app';import type {AgentProfile} from '../shared/workforce';
const graph={nodes:[{key:'write',title:'整理原创说明',kind:'agent',instruction:'根据用户输入整理三点说明。',output:'response'},{key:'review',title:'人工核验',kind:'human-review',instruction:'逐条核对说明后决定是否批准。',output:'response'}],edges:[{from:'write',to:'review',source:'response'}]};
const response=(text=JSON.stringify(graph),usage=true,finish='stop')=>({id:'synthetic-planning',model:'synthetic',choices:[{index:0,message:{role:'assistant',content:text,reasoning_content:'合成思考可见内容'},finish_reason:finish}],...(usage?{usage:{prompt_tokens:100,completion_tokens:200,total_tokens:300}}:{})});
function fixture(transport?:NonNullable<Parameters<typeof gatewayService>[4]>['transport']){
 const store=createStore(':memory:'),key=randomBytes(32),requests:any[]=[];let clock=Date.now();
 const gateway=gatewayService(store.scope('test.providers'),store.scope('model_gateway.runs'),key,store,{now:()=>new Date(clock),transport:transport??(async(_a,_b,_c,_d,body,_s,control)=>{requests.push(body);control?.beforeDispatch?.();return response();})});
 const provider=gateway.save({name:'规划合成模型',type:'openai-chat',baseUrl:'https://synthetic.example/v1',model:'synthetic',apiKey:'SYNTHETIC_PRIVATE',dailyLimit:20,enabled:true,thinking:'disabled'});
 let agent:AgentProfile={id:randomUUID(),revision:1,name:'原创整理员',responsibility:'只整理用户明确输入的原创内容。',mode:'live',providerId:provider.id,enabled:true,candidateExtension:false,maxOutputTokens:500,location:'local-foreground',createdAt:new Date(clock).toISOString(),updatedAt:new Date(clock).toISOString()};
 const workforce={agent:(id:string)=>{assert.equal(id,agent.id);return agent;}};
 const planner=workflowPlanningService(store,key,{gateway,workforce,now:()=>new Date(clock)}),input={title:'原创说明流程',goal:'先整理说明，再由我核对。',sourceText:'PRIVATE_USER_BACKGROUND',providerId:provider.id,agentIds:[agent.id],maxOutputTokens:1000};
 return {store,key,gateway,workforce,planner,provider,input,requests,get agent(){return agent;},changeAgent(){agent={...agent,revision:agent.revision+1,responsibility:'已改变的职责'};},advance(){clock+=610000;},preview(){return planner.preview(input);},send(id:string,hash:string,signal?:AbortSignal){return planner.generate(id,{payloadHash:hash,acknowledge:true,acceptUnknownPricing:true},signal);},async close(){await planner.close();gateway.close();store.close();}};
}

test('P5.1-R1 planner parses tasks only, forbids authority fields, malformed graphs and unsupported candidates',()=>{
 const preview={input:{title:'规划标题',goal:'验证规划草案',sourceText:'仅手填背景',providerId:randomUUID(),agentIds:[],maxOutputTokens:1000},agents:[]};
 const result=parseWorkflowPlan(JSON.stringify(graph),preview);assert.equal(result.nodes[0].selection,'auto');assert.equal(result.nodes[0].agentId,null);assert.equal(result.projectId,null);assert.equal(result.mode,'live');assert.equal(result.nodes[1].x,360);
 assert.equal(result.edges[0].maxChars,1000);
 const branched={nodes:[graph.nodes[0],{...graph.nodes[0],key:'check',title:'审查说明'},graph.nodes[1]],edges:[{from:'write',to:'check',source:'response'},graph.edges[0],{from:'check',to:'review',source:'response'}]};
 const joined=parseWorkflowPlan(JSON.stringify(branched),preview);assert.deepEqual(joined.edges.map(e=>e.maxChars),[1000,500,500]);
 assert.throws(()=>parseWorkflowPlan(JSON.stringify({...graph,edges:graph.edges.map(e=>({...e,maxChars:800}))}),preview));
 for(const invalid of [{...graph,tools:['shell']},{...graph,nodes:graph.nodes.map(n=>({...n,agentId:randomUUID()}))},{...graph,edges:[...graph.edges,{from:'review',to:'write',source:'response'}]},{...graph,nodes:graph.nodes.map(n=>({...n,kind:'agent'}))},{...graph,nodes:graph.nodes.map(n=>({...n,output:'candidates'}))},{...graph,edges:[{...graph.edges[0],from:'missing'}]}])assert.throws(()=>parseWorkflowPlan(JSON.stringify(invalid),preview));
});

test('P5.1-R1 exact request preview, selected metadata privacy, single send, encrypted history and no workflow creation',async()=>{const f=fixture();try{
 const p=f.preview();assert.equal(f.requests.length,0);assert.ok(p.preview.bodyJson.includes(f.agent.name));assert.ok(!p.preview.bodyJson.includes(f.agent.id));assert.ok(!p.preview.bodyJson.includes(f.provider.id));assert.ok(!p.preview.bodyJson.includes('SYNTHETIC_PRIVATE'));assert.ok(!('tools' in JSON.parse(p.preview.bodyJson)));
 const r=await f.send(p.state.id,p.preview.payloadHash);assert.equal(r.state.status,'ready');assert.equal(r.state.gatewayStatus,'SUCCEEDED');assert.deepEqual(f.requests[0],JSON.parse(p.preview.bodyJson));assert.equal(f.store.scope('p51.private.definitions').all().length,0);
 assert.equal((await f.send(p.state.id,p.preview.payloadHash)).state.proposalHash,r.state.proposalHash);assert.equal(f.requests.length,1);
 const draft=f.planner.draft(p.state.id,{proposalHash:r.state.proposalHash,acknowledge:true});assert.equal(draft.goal,f.input.goal);assert.equal(draft.nodes[0].agentId,null);
 assert.ok(!JSON.stringify(f.store.scope('p51.private.planning').all()).includes('PRIVATE_USER_BACKGROUND'));assert.ok(!JSON.stringify(f.planner.history()).includes('PRIVATE_USER_BACKGROUND'));
 f.changeAgent();assert.throws(()=>f.planner.draft(p.state.id,{proposalHash:r.state.proposalHash,acknowledge:true}),/PLAN_CHANGED/);
}finally{await f.close();}});

test('P5.1-R1 cancellation, expiry, price acknowledgement and provider/source revision prevent dispatch',async()=>{const f=fixture();try{
 let p=f.preview();await assert.rejects(()=>f.planner.generate(p.state.id,{payloadHash:p.preview.payloadHash,acknowledge:true,acceptUnknownPricing:false}),/PLAN_PRICING/);
 f.planner.cancel(p.state.id);await assert.rejects(()=>f.send(p.state.id,p.preview.payloadHash),/PLAN_CANCELLED/);
 p=f.preview();f.advance();await assert.rejects(()=>f.send(p.state.id,p.preview.payloadHash),/PLAN_EXPIRED/);
 p=f.preview();f.changeAgent();await assert.rejects(()=>f.send(p.state.id,p.preview.payloadHash),/PLAN_CHANGED/);
 p=f.preview();f.gateway.update(f.provider.id,{...f.provider,apiKey:'SYNTHETIC_REPLACEMENT',name:'新配置'});await assert.rejects(()=>f.send(p.state.id,p.preview.payloadHash),/PLAN_CHANGED/);assert.equal(f.requests.length,0);
}finally{await f.close();}});

test('P5.1-R1 precreated previews cannot race or bypass UNKNOWN; in-flight cancel preserves unknown accounting',async()=>{
 let release!:()=>void;const gate=new Promise<void>(r=>release=r);let calls=0;const f=fixture(async(_a,_b,_c,_d,_body,_signal,c)=>{calls++;c?.beforeDispatch?.();await gate;throw new ProviderTransportError('PROVIDER_HTTP_500',true);});
 try{const p=f.preview(),q=f.preview(),job=f.send(p.state.id,p.preview.payloadHash);assert.equal(f.planner.detail(p.state.id).state.status,'running');await assert.rejects(()=>f.send(q.state.id,q.preview.payloadHash),/IN_FLIGHT/);await f.send(p.state.id,p.preview.payloadHash);f.planner.cancel(p.state.id);release();const r=await job;assert.equal(r.state.status,'unknown');assert.equal(r.state.cancelRequested,true);assert.equal(r.state.gatewayStatus,'UNKNOWN');assert.throws(()=>f.preview(),/PLAN_UNKNOWN/);await assert.rejects(()=>f.send(q.state.id,q.preview.payloadHash),/PLAN_UNKNOWN/);assert.throws(()=>f.planner.draft(p.state.id,{proposalHash:'a'.repeat(64),acknowledge:true}),/NOT_READY/);assert.equal(calls,1);}finally{release();await f.close();}
});

test('P5.1-R1 invalid JSON, truncation and missing usage never become usable graphs or trigger repair calls',async()=>{
 for(const [body,status]of [[response('{broken'),'invalid'],[response(JSON.stringify(graph),true,'length'),'invalid'],[response(JSON.stringify(graph),false),'unknown']] as const){let count=0;const f=fixture(async(_a,_b,_c,_d,_body,_s,c)=>{count++;c?.beforeDispatch?.();return body;});try{const p=f.preview(),r=await f.send(p.state.id,p.preview.payloadHash);assert.equal(r.state.status,status);assert.equal(r.state.proposal,undefined);await f.send(p.state.id,p.preview.payloadHash);assert.equal(count,1);}finally{await f.close();}}
});

test('P5.1-R1 streams real event fields and rechecks source both before dispatch and after response',async()=>{
 let release!:()=>void;const gate=new Promise<void>(r=>release=r);let f:ReturnType<typeof fixture>;
 f=fixture(async(_a,_b,_c,_d,_body,_s,c)=>{await gate;c?.beforeDispatch?.();return response();});try{const p=f.preview(),job=f.send(p.state.id,p.preview.payloadHash);f.changeAgent();release();assert.equal((await job).state.gatewayStatus,'FAILED_NOT_SENT');}finally{release();await f.close();}
 let finish!:()=>void;const hold=new Promise<void>(r=>finish=r);
 f=fixture(async(_a,_b,_c,_d,_body,_s,c)=>{c?.beforeDispatch?.();const delta={id:'stream',model:'synthetic',choices:[{index:0,delta:{reasoning_content:'VISIBLE_REASONING',content:JSON.stringify(graph)},finish_reason:null}]};c?.onStreamChunk?.(Buffer.from('data: '+JSON.stringify(delta)+'\n\n'));await hold;c?.onStreamChunk?.(Buffer.from('data: '+JSON.stringify({id:'stream',model:'synthetic',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:200,total_tokens:300}})+'\n\ndata: [DONE]\n\n'));return undefined;});
 try{const p=f.preview(),job=f.send(p.state.id,p.preview.payloadHash);assert.match(f.planner.detail(p.state.id).state.reasoning,/VISIBLE/);f.changeAgent();finish();const r=await job;assert.equal(r.state.status,'invalid');assert.equal(r.state.gatewayStatus,'SUCCEEDED');assert.equal(r.state.error,'WORKFLOW_PLAN_CHANGED');}finally{finish();await f.close();}
});

test('P5.1-R1 old previews expire on restart, completed proposals remain readable without dispatch',async()=>{const f=fixture();try{const unused=f.preview(),p=f.preview();await f.send(p.state.id,p.preview.payloadHash);await f.planner.close();const secondGateway=gatewayService(f.store.scope('test.providers'),f.store.scope('model_gateway.runs'),f.key,f.store,{transport:async()=>{throw Error('must not send');}});const second=workflowPlanningService(f.store,f.key,{gateway:secondGateway,workforce:f.workforce});assert.equal(second.detail(unused.state.id).state.status,'expired');assert.equal(second.detail(p.state.id).state.status,'ready');await assert.rejects(()=>second.generate(unused.state.id,{payloadHash:unused.preview.payloadHash,acknowledge:true,acceptUnknownPricing:true}),/EXPIRED/);await second.close();secondGateway.close();assert.equal(f.requests.length,1);}finally{await f.close();}});

test('P5.1-R1 API requires local desktop identity and excludes planner data from learning backups',async()=>{
 const app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318,desktopToken:'planner-owner'}),headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318','x-desktop-session':'planner-owner'};
 try{assert.equal((await app.inject({url:'/api/workflow-planner/history',headers:{host:headers.host}})).statusCode,401);const p=(await app.inject({method:'POST',url:'/api/providers',headers,payload:{name:'备份验证模型',type:'openai-chat',baseUrl:'https://synthetic.example/v1',model:'synthetic',apiKey:'SYNTHETIC_PRIVATE',dailyLimit:10,enabled:true}})).json();const plan=await app.inject({method:'POST',url:'/api/workflow-planner/previews',headers,payload:{title:'私人规划标题',goal:'核对我的原创内容',sourceText:'PLANNER_PRIVATE_BACKGROUND',providerId:p.id,agentIds:[],maxOutputTokens:1000}});assert.equal(plan.statusCode,200);const exported=await app.inject({url:'/api/export',headers});assert.ok(!exported.body.includes('PLANNER_PRIVATE_BACKGROUND'));assert.ok(!exported.body.includes(plan.json().state.id));}finally{await app.close();}
});
