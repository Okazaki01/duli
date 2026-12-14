import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {createApp} from '../server/app';
import {providerIssue} from '../server/modules/model-gateway/security';
import {projectHarnessLog} from '../server/modules/harness/log';

test('HTTP failure diagnostics retain recognized fields while dropping unknown text, body and credentials',()=>{
 const marker='SYNTHETIC_PRIVATE_CONTENT',requestId='req_1234567890abcdef';
   assert.deepEqual(providerIssue({error:{type:'invalid_request_error',code:'unsupported_value',param:'reasoning_effort',message:marker}},requestId),{parameter:'reasoning_effort',category:'unsupported_value',requestId});
   assert.deepEqual(providerIssue({error:{param:'tools[0].'+marker,code:marker,message:marker}},'Bearer '+marker),{});
   const rows=projectHarnessLog({id:randomUUID(),engine:'dsh',sdkVersion:'1',createdAt:new Date().toISOString(),endedAt:new Date().toISOString(),status:'failed',mode:'live',toolCalls:0,stopConfirmed:true,error:'PROVIDER_HTTP_400'},{
     steps:[{id:'step',number:1,status:'failed',estimatedInputTokens:1,maxOutputTokens:null,estimatedCostMicros:null,requestHash:'sha',expiresAt:'',runId:'12345678-1234-1234-1234-123456789012',bodyJson:JSON.stringify({messages:[{content:marker}],tools:[],reasoning_effort:'medium'}),completedAt:new Date().toISOString(),error:'PROVIDER_HTTP_400'}],
     events:[{kind:'tool',message:marker,at:new Date().toISOString()}],activity:[]},
     new Map([['12345678-1234-1234-1234-123456789012',{id:requestId,parameter:'reasoning_effort',category:'unsupported_value'}]]));
   assert(!JSON.stringify(rows).includes(marker));assert(JSON.stringify(rows).includes('reasoning_effort'));assert(rows.rows.some(r=>r.http===400));
});

test('preflight errors persist across restart, are scoped by engine and conversation, and paginate without exposing input',async()=>{
 const root=resolve(import.meta.dirname,'../../../work/tasks/duli-harness-fix-20261122/tmp/log-tests');await mkdir(root,{recursive:true});const dir=await mkdtemp(join(root,'profile-')),key=randomBytes(32);
 const options={port:4318,dataPath:join(dir,'study.db'),vaultKey:key,desktopToken:'test-only-session'};
 let app=await createApp(options);
 const headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318','x-desktop-session':options.desktopToken};
 const post=(url:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url,headers,payload});
 try{
   const create=async()=>{const r=await post('/api/harness/conversations',{title:'private conversation title',projectId:null,operationId:randomUUID(),engine:'dsh',mode:'live'});assert.equal(r.statusCode,200);return r.json().id;};
   const id=await create(),other=await create(),path='/api/harness/logs?engine=dsh&conversationId='+id;
   for(let i=0;i<13;i++){
      const r=await post('/api/harness/previews',{prompt:'private question never log',engine:'dsh',mode:'live',providerId:randomUUID(),maxOutputTokens:null,acceptUnknownPricing:true,conversationId:id});
      assert(r.statusCode>=400);
   }
   await app.close();app=await createApp(options);
   assert.equal((await app.inject({url:path,headers:{host:headers.host}})).statusCode,401);
   const first=await app.inject({url:path,headers});assert.equal(first.statusCode,200);const p=first.json();
   assert(!first.body.includes('private question'));assert(!first.body.includes('private conversation title'));assert.equal(p.groups.length,12);
   const next=(await app.inject({url:path+'&before='+encodeURIComponent(p.next),headers})).json();assert.equal(next.groups.length,1);
   assert.equal(new Set([...p.groups,...next.groups].map((g:any)=>g.id)).size,13);
   assert.equal((await app.inject({url:'/api/harness/logs?engine=dsh&conversationId='+other,headers})).json().groups.length,0);
   assert.equal((await app.inject({url:'/api/harness/logs?engine=openhands&conversationId='+id,headers})).json().error,'HARNESS_CONVERSATION_ENGINE');
 }finally{await app.close();if(dirname(resolve(dir))!==root)throw Error('Unexpected test profile');await rm(dir,{recursive:true,force:true});}
});

