import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createServer} from 'node:http';
import {Worker} from 'node:worker_threads';
import {createStore} from '../server/storage';
import {gatewayService,type StoredProvider} from '../server/modules/model-gateway';
import {modelSupplierService} from '../server/modules/model-gateway/suppliers';
import {safeGet,unseal} from '../server/modules/model-gateway/security';
import {harnessFixture,rawModel,until} from './p42-fixture';
import {createApp} from '../server/app';
import {groupProviders,providerSupportsHarness,type SupplierInput} from '../shared/model-suppliers';

const token='SYNTHETIC_SUPPLIER_TOKEN_28374';
const answer={choices:[{message:{content:'SYNTHETIC_OK'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}};
const root=resolve('work/tasks/duli-model-suppliers-20261116/tmp/unit');mkdirSync(root,{recursive:true});
const directory=()=>mkdtempSync(join(root,'case-'));
const input=(patch:Partial<SupplierInput>={})=>({name:'演示供应商',identifier:'synthetic',type:'openai-chat' as const,baseUrl:'https://synthetic.example/v1',
  apiKey:token,enabled:true,publicDns:false,harnesses:['dsh'] as 'dsh'[],...patch});
function fixture(options:{transport?:typeof safeGet;path?:string;key?:Buffer;post?:Parameters<typeof gatewayService>[4]}={}){
  const store=createStore(options.path??':memory:'),key=options.key??randomBytes(32),providers=store.scope<StoredProvider>('ai.private.providers');
  const gateway=gatewayService(providers,store.scope('model_gateway.runs'),key,store,options.post??{transport:async(_a,_b,_c,_d,_e,_s,control)=>{control?.beforeDispatch?.();return answer;}});
  const suppliers=modelSupplierService(store,providers,key,gateway,{transport:options.transport});
  return {store,key,providers,gateway,suppliers,close(){gateway.close();store.close();}};
}
function create(f:ReturnType<typeof fixture>,patch:Partial<SupplierInput>={}){
  return f.suppliers.create({...input(patch),operationId:randomUUID()});
}
// API updates use only the declared connection fields.
function changeRequest(supplier:ReturnType<typeof create>,patch:Partial<SupplierInput>={}){
  const {models,hasKey,createdAt,id,...connection}=supplier;
  return {...connection,...patch,operationId:randomUUID()};
}

test('supplier owns multiple models, encrypts each key with its own identity and preserves model settings',()=>{
  const f=fixture();
  try{
    let supplier=create(f);
    const request={revision:supplier.revision,operationId:randomUUID(),models:['model-a','model-b','model-a']};
    supplier=f.suppliers.addModels(supplier.id,request);
    assert.equal(supplier.models.length,2);assert.equal(f.suppliers.addModels(supplier.id,request).models.length,2);
    const [first,second]=supplier.models;
    assert.notEqual(first.id,second.id);assert.equal(first.maxOutputTokens,null);
    const a=f.providers.get(first.id)!,b=f.providers.get(second.id)!;
    assert.equal(unseal(a.encryptedKey!,f.key,a.id),token);assert.equal(unseal(b.encryptedKey!,f.key,b.id),token);
    assert.throws(()=>unseal(b.encryptedKey!,f.key,a.id));
    supplier=f.suppliers.saveModel(supplier.id,first.id,{revision:supplier.revision,operationId:randomUUID(),model:{
      name:'详细讲解',model:'model-a',enabled:false,maxOutputTokens:null,jsonOutput:true,thinking:'auto',
      pricing:{inputPerMillionUsd:1,outputPerMillionUsd:2,source:'原创合成费率',checkedAt:new Date().toISOString(),status:'user-estimate'}}});
    supplier=f.suppliers.addModels(supplier.id,{revision:supplier.revision,operationId:randomUUID(),models:['model-a','model-c']});
    const saved=supplier.models.find(model=>model.id===first.id)!;
    assert.equal(saved.modelEnabled,false);assert.equal(saved.jsonOutput,true);assert.equal(saved.pricing!.inputPerMillionUsd,1);
    assert.equal(supplier.models.length,3);
    const publicData=JSON.stringify(f.suppliers.snapshot());assert.equal(publicData.includes(token),false);assert.equal(publicData.includes('encryptedKey'),false);
    assert.equal(JSON.stringify(f.store.scope('model_suppliers.private.connections').all()).includes(token),false);
  }finally{f.close();}
});

test('shared changes invalidate bindings, keep independent model enable flags and roll back incompatible batches',()=>{
  const f=fixture();
  try{
    let supplier=create(f);supplier=f.suppliers.addModels(supplier.id,{revision:1,operationId:randomUUID(),models:['model-a','model-b']});
    const first=supplier.models[0],second=supplier.models[1],binding=f.gateway.binding(first.id).configHash;
    supplier=f.suppliers.saveModel(supplier.id,second.id,{revision:supplier.revision,operationId:randomUUID(),model:{
      name:'reasoned',model:'model-b',enabled:true,reasoning:{adapter:'chat-effort',levels:[{value:'high',label:'高'}],defaultEffort:'high',canDisable:false}}});
    const before=JSON.stringify(f.providers.all());
    assert.throws(()=>f.suppliers.update(supplier.id,changeRequest(supplier,{type:'openai-responses'})),/REASONING_PROTOCOL_MISMATCH/);
    assert.equal(JSON.stringify(f.providers.all()),before);
    supplier=f.suppliers.update(supplier.id,changeRequest(supplier,{name:'已重命名',apiKey:'REPLACEMENT_SYNTHETIC_TOKEN',enabled:false,harnesses:['dsh']}));
    assert.ok(supplier.models.every(model=>!model.enabled&&model.modelEnabled));
    assert.throws(()=>f.gateway.binding(first.id),/PROVIDER_UNAVAILABLE/);
    supplier=f.suppliers.update(supplier.id,changeRequest(supplier,{enabled:true}));
    assert.notEqual(f.gateway.binding(first.id).configHash,binding);
    assert.equal(f.gateway.binding(first.id).provider.supplierName,'已重命名');
    assert.equal(unseal(f.providers.get(first.id)!.encryptedKey!,f.key,first.id),'REPLACEMENT_SYNTHETIC_TOKEN');
    assert.throws(()=>f.gateway.assertHarness(first.id,'openhands'),/PROVIDER_HARNESS_UNAVAILABLE/);
    assert.equal(f.gateway.assertHarness(first.id,'dsh').id,first.id);
  }finally{f.close();}
});

test('old model IDs and encrypted keys survive migration and restart without merging distinct connections',()=>{
  const path=join(directory(),'study.db'),key=randomBytes(32);let store=createStore(path);
  let providers=store.scope<StoredProvider>('ai.private.providers'),gateway=gatewayService(providers,store.scope('runs'),key,store);
  const a=gateway.save({name:'DeepSeek原连接',type:'openai-chat',baseUrl:'https://api.deepseek.com',model:'deepseek-flash',apiKey:token,enabled:true,thinking:'enabled',maxOutputTokens:512});
  const b=gateway.save({name:'另一个密钥',type:'openai-chat',baseUrl:'https://api.deepseek.com',model:'deepseek-flash',apiKey:'OTHER_SYNTHETIC_TOKEN',enabled:false});
  const encrypted=providers.get(a.id)!.encryptedKey;
  let suppliers=modelSupplierService(store,providers,key,gateway);
  assert.equal(suppliers.snapshot().suppliers.length,2);assert.equal(providers.get(a.id)!.encryptedKey,encrypted);
  assert.equal(gateway.list().find(model=>model.id===a.id)!.maxOutputTokens,512);
  assert.equal(gateway.list().find(model=>model.id===b.id)!.enabled,false);
  assert.equal(suppliers.snapshot().suppliers[0].presetId,'deepseek');
  const sameNames=gateway.list().map((model,index)=>({...model,supplierName:'同名供应商',supplierIdentifier:index?'second':'first'}));
  assert.deepEqual(groupProviders(sameNames).map(group=>group.name),['同名供应商 · first','同名供应商 · second']);
  const digest=gateway.binding(a.id).configHash;gateway.close();store.close();
  store=createStore(path);providers=store.scope('ai.private.providers');gateway=gatewayService(providers,store.scope('runs'),key,store);
  suppliers=modelSupplierService(store,providers,key,gateway);
  try{assert.equal(gateway.binding(a.id).configHash,digest);assert.equal(groupProviders(gateway.list()).length,2);}finally{gateway.close();store.close();}
});

test('repeated addition cannot resurrect removed models and connection edits require the shared entry',()=>{
  const f=fixture();
  try{
    let supplier=create(f),request={revision:1,operationId:randomUUID(),models:['model-a']};
    supplier=f.suppliers.addModels(supplier.id,request);const model=supplier.models[0];
    assert.throws(()=>f.gateway.update(model.id,{name:model.name,type:model.type,baseUrl:model.baseUrl,model:model.model,enabled:true,apiKey:'DIFFERENT_SYNTHETIC_KEY'}),/SUPPLIER_CONNECTION_MANAGED/);
    supplier=f.suppliers.removeModel(supplier.id,model.id,{revision:supplier.revision,operationId:randomUUID(),acknowledge:true});
    assert.equal(f.suppliers.addModels(supplier.id,request).models.length,0);
    assert.throws(()=>f.suppliers.addModels(supplier.id,{...request,models:['other']}),/IDEMPOTENCY_CONFLICT/);
  }finally{f.close();}
});

test('model discovery uses fixed protocol endpoints, encodes pagination and removes credential echoes',async()=>{
  const calls:{type:string;path:string;headers:Record<string,string>}[]=[];
  const f=fixture({transport:async(_base,type,path,headers,_signal,control)=>{
    control?.beforeDispatch?.();calls.push({type,path,headers});
    if(type==='ollama')return {models:[{name:'local-model'}]};
    if(type==='anthropic')return path.includes('after_id=')?{data:[{id:'claude-b'}],has_more:false}:
      {data:[{id:'claude&next'}],has_more:true,last_id:'claude&next'};
    return {data:[{id:'model-a'},{id:'model-a'},{id:token},{id:'bad\nline'},{id:'model-b'}]};
  }});
  try{
    const chat=create(f),listed=await f.suppliers.discover(chat.id,{revision:1});assert.deepEqual(listed.models,['model-a','model-b']);
    assert.equal(calls[0].path,'/models');assert.equal(calls[0].headers.Authorization,'Bearer '+token);
    const spaced=create(f,{identifier:'spaced-key',apiKey:' '+token+' '});
    const saved=f.store.scope<{encryptedKey:string}>('model_suppliers.private.connections').get(spaced.id)!;
    assert.equal(unseal(saved.encryptedKey,f.key,'supplier:'+spaced.id),' '+token+' ');
    assert.deepEqual((await f.suppliers.discover(spaced.id,{revision:1})).models,['model-a','model-b']);
    const anthropic=create(f,{identifier:'anthropic-test',type:'anthropic',baseUrl:'https://anthropic.example'});
    assert.deepEqual((await f.suppliers.discover(anthropic.id,{revision:1})).models,['claude&next','claude-b']);
    assert.equal(calls[2].path,'/v1/models?limit=1000');assert.equal(calls[3].path,'/v1/models?limit=1000&after_id=claude%26next');
    assert.equal(calls[2].headers['x-api-key'],token);
    const local=create(f,{identifier:'local-test',type:'ollama',baseUrl:'http://127.0.0.1:11434/api',apiKey:undefined});
    assert.deepEqual((await f.suppliers.discover(local.id,{revision:1})).models,['local-model']);
    assert.equal(calls.at(-1)!.path,'/tags');assert.deepEqual(calls.at(-1)!.headers,{});
    assert.equal(JSON.stringify(listed).includes(token),false);
  }finally{f.close();}
});

test('pending model discovery refuses a changed supplier snapshot',async()=>{
  let arrived!:()=>void,release!:()=>void;const ready=new Promise<void>(yes=>arrived=yes),gate=new Promise<void>(yes=>release=yes);
  const f=fixture({transport:async(_a,_b,_c,_d,_s,control)=>{control?.beforeDispatch?.();arrived();await gate;return {data:[{id:'model-a'}]};}});
  try{
    const supplier=create(f),pending=f.suppliers.discover(supplier.id,{revision:1});await ready;
    f.suppliers.update(supplier.id,changeRequest(supplier,{harnesses:[]}));release();await assert.rejects(pending,/SUPPLIER_CHANGED/);
  }finally{release?.();f.close();}
});

test('Harness refuses models excluded by supplier scope before start and before actual sending',async()=>{
  const f=harnessFixture({taskName:'duli-model-suppliers-20261116'});
  const suppliers=modelSupplierService(f.store,f.store.scope('ai.private.providers'),f.key,f.gateway);
  try{
    let supplier=suppliers.snapshot().suppliers[0];
    supplier=suppliers.update(supplier.id,changeRequest(supplier,{harnesses:['dsh']}));
    assert.equal(providerSupportsHarness(supplier.models[0],'dsh'),true);
    assert.equal(providerSupportsHarness(supplier.models[0],'openhands'),false);
    await assert.rejects(f.service.preview({mode:'live',engine:'openhands',prompt:'不允许发送',providerId:f.provider.id,acceptUnknownPricing:true}),/invalid_value/);
    const session=await f.start();f.emit({v:1,type:'request',kind:'model',requestId:'scope',payload:rawModel()});
    await until(()=>f.service.session(session.session.id,session.pageToken).steps.length===1);
    const step=f.service.session(session.session.id,session.pageToken).steps[0];
    suppliers.update(supplier.id,changeRequest(supplier,{harnesses:[]}));
    await assert.rejects(f.service.confirm(session.session.id,session.pageToken,{stepId:step.id,requestHash:step.requestHash,operationId:randomUUID(),acknowledgeOutbound:true}),/PROVIDER_HARNESS_UNAVAILABLE/);
    assert.equal(f.transmitted.length,0);
    assert.equal((await f.gateway.generate(f.provider.id,'普通教学仍按独立入口使用',undefined,{operationId:randomUUID(),maxOutputTokens:128})).text,'P42_SYNTHETIC_OK');
  }finally{await f.close();}
});

test('supplier API preserves desktop, origin and private-backup boundaries',async()=>{
  const dir=directory(),app=await createApp({dataPath:join(dir,'study.db'),vaultKey:randomBytes(32),port:4318,desktopToken:'supplier-test-owner',
    supplierModelTransport:async(_a,_b,_c,_d,_s,control)=>{control?.beforeDispatch?.();return {data:[{id:'model-a'},{id:'model-b'}]};}});
  const headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318','x-desktop-session':'supplier-test-owner'};
  try{
    assert.equal((await app.inject({url:'/api/model-suppliers',headers:{host:headers.host}})).statusCode,401);
    const denied=await app.inject({method:'POST',url:'/api/model-suppliers',headers:{...headers,origin:'https://other.invalid'},payload:{...input(),operationId:randomUUID()}});
    assert.equal(denied.statusCode,403);
    const created=await app.inject({method:'POST',url:'/api/model-suppliers',headers,payload:{...input(),operationId:randomUUID()}});
    assert.equal(created.statusCode,200,created.body);const supplier=created.json();
    const response=await app.inject({method:'POST',url:'/api/model-suppliers/'+supplier.id+'/discover',headers,payload:{revision:1}});
    assert.deepEqual(response.json().models,['model-a','model-b']);
    const backup=(await app.inject({url:'/api/export',headers})).body;
    assert.equal(backup.includes(token),false);assert.equal(backup.includes('model_suppliers'),false);
  }finally{await app.close();}
});

test('safe model-list GET performs real loopback GET and rejects redirects and oversized responses',async t=>{
  const seen:string[]=[];let mode='normal';
  const server=createServer((request,response)=>{
    seen.push(request.method+' '+request.url);
    if(mode==='redirect'){response.writeHead(302,{location:'https://other.invalid/models'}).end();return;}
    response.setHeader('content-type','application/json');
    response.end(mode==='large'?JSON.stringify({data:'x'.repeat(1024*1024+1)}):JSON.stringify({models:[{name:'local-model'}]}));
  });
  try{
    await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(11434,'127.0.0.1',yes);});
  }catch(error){if((error as NodeJS.ErrnoException).code==='EADDRINUSE'){t.skip('Existing local Ollama owns port11434');return;}throw error;}
  try{
    assert.deepEqual(await safeGet('http://127.0.0.1:11434/api','ollama','/tags',{}),{models:[{name:'local-model'}]});
    mode='redirect';await assert.rejects(safeGet('http://127.0.0.1:11434/api','ollama','/tags',{}),/PROVIDER_HTTP_302/);
    mode='large';await assert.rejects(safeGet('http://127.0.0.1:11434/api','ollama','/tags',{}),/RESPONSE_TOO_LARGE/);
    assert.deepEqual(seen,['GET /api/tags','GET /api/tags','GET /api/tags']);
    await assert.rejects(safeGet('https://127.0.0.1','openai-chat','/models',{}),/PRIVATE_ADDRESS_BLOCKED/);
  }finally{server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));}
});

test('provider dispatch rechecks configuration after waiting for a competing SQLite write',async()=>{
  const path=join(directory(),'study.db');let worker:Worker|undefined,dispatched=0,modelId='';
  let f!:ReturnType<typeof fixture>;
  f=fixture({path,post:{transport:async(_a,_b,_c,_d,_e,_signal,control)=>{
    const changed={...f.providers.get(modelId)!,harnesses:['openhands']};
    worker=new Worker(`const {parentPort,workerData}=require('node:worker_threads');const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(workerData.path);db.exec('PRAGMA busy_timeout=5000;BEGIN IMMEDIATE');db.prepare('UPDATE records SET value=? WHERE namespace=? AND id=?').run(workerData.value,'ai.private.providers',workerData.id);parentPort.postMessage('locked');setTimeout(()=>{db.exec('COMMIT');db.close();},350);`,
      {eval:true,workerData:{path,id:modelId,value:JSON.stringify(changed)}});
    await new Promise<void>((yes,no)=>{worker!.once('message',()=>yes());worker!.once('error',no);});
    control?.beforeDispatch?.();dispatched++;return answer;
  }}});
  try{
    let supplier=create(f);supplier=f.suppliers.addModels(supplier.id,{revision:1,operationId:randomUUID(),models:['model-a']});
    modelId=supplier.models[0].id;
    await assert.rejects(f.gateway.generate(modelId,'原创合成请求',undefined,{operationId:randomUUID()}),/PROVIDER_CONFIG_CHANGED/);
    assert.equal(dispatched,0);assert.equal(f.gateway.runs()[0].status,'FAILED_NOT_SENT');
  }finally{await worker?.terminate();f.close();}
});

test('legacy HTTP model edits and deletion advance supplier revision before newer forms can overwrite',async()=>{
  const dir=directory(),app=await createApp({dataPath:join(dir,'study.db'),vaultKey:randomBytes(32),port:4318});
  const headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318'};
  const call=(method:any,url:string,payload?:unknown)=>app.inject({method,url:'/api'+url,headers,payload:payload as any});
  try{
    const created=(await call('POST','/model-suppliers',{...input(),operationId:randomUUID()})).json();
    const supplier=(await call('POST','/model-suppliers/'+created.id+'/models',{revision:1,operationId:randomUUID(),models:['model-a']})).json();
    const model=supplier.models[0];
    const changed=await call('PUT','/providers/'+model.id,{name:'legacy-edited-name',model:model.model,type:model.type,baseUrl:model.baseUrl,enabled:true,maxOutputTokens:null});
    assert.equal(changed.statusCode,200,changed.body);
    const stale=await call('PUT','/model-suppliers/'+supplier.id+'/models/'+model.id,{revision:supplier.revision,operationId:randomUUID(),model:{name:'stale-overwrite',model:model.model,enabled:true,maxOutputTokens:null}});
    assert.equal(stale.json().error,'SUPPLIER_CHANGED');
    const fresh=(await call('GET','/model-suppliers')).json().suppliers.find((item:any)=>item.id===supplier.id);
    assert.equal(fresh.models[0].name,'legacy-edited-name');assert.equal(fresh.revision,supplier.revision+1);
    assert.equal((await call('DELETE','/providers/'+model.id)).statusCode,200);
    const after=(await call('GET','/model-suppliers')).json().suppliers.find((item:any)=>item.id===supplier.id);
    assert.equal(after.revision,fresh.revision+1);assert.equal(after.models.length,0);
  }finally{await app.close();}
});
