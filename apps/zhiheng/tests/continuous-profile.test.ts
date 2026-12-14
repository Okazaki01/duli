import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID,createHash } from 'node:crypto';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { knowledgeService } from '../server/modules/knowledge';
import { accountService } from '../server/modules/account';
import { cloudProfileService } from '../server/modules/account/cloud-profile';
import { continuousSync,type SyncExchange } from '../server/modules/account/continuous-sync';
import { accountProfileWriteSchema } from '../../../packages/contracts/src/learning-profile';
import type {SyncDomain}from '../shared/continuous-sync';

test('actual profile exchange supports automatic single-side save and stop at its real health boundary',async()=>{
 const store=createStore(':memory:'),learning=learningService(store.scope('learning.profiles'),store.scope('learning.tasks')),p2=p2Service(store,learning);
 const user={id:randomUUID(),email:'sync@example.test',displayName:'合成用户'},generation=randomUUID();let document:unknown,revision=1,writes=0,block=false,release!:()=>void,started!:()=>void;
 const waiting=new Promise<void>(resolve=>{started=resolve;});
 const json=(value:unknown,headers={})=>new Response(JSON.stringify(value),{status:200,headers});
 const transport:typeof fetch=async(input,init)=>{
  const path=new URL(String(input)).pathname.replace('/api/v1','');
  if(path==='/health'){if(block){block=false;started();await new Promise<void>(resolve=>{release=resolve;});}return json({examSystem:'CN_CPA',phase:'P1',syncGeneration:generation,capabilities:['learning-profile-v1','learning-sync-v1']});}
  if(path==='/auth/login')return json({user,csrfToken:'b'.repeat(64)},{'set-cookie':'cpa_session='+'a'.repeat(64)});
  if(path==='/learning-profile/head')return json({revision,deleted:false});
  if(path==='/learning-profile'&&init?.method==='PUT'){
   assert.equal(new Headers(init.headers).get('x-duli-generation'),generation);writes++;const request=accountProfileWriteSchema.parse({...JSON.parse(String(init.body)),kind:'save'});
   if(request.kind!=='save')throw Error('wrong kind');document=request.document;revision++;return json({operationId:request.operationId,revision,deleted:false,updatedAt:new Date().toISOString()});
  }
  if(path==='/learning-profile')return json({revision,deleted:false,document,updatedAt:new Date().toISOString()});
  throw Error('unexpected path');
 };
 const account=accountService(store,knowledgeService(store.scope('knowledge.notes')),'https://sync.example.test','web',{transport});
 const profile=cloudProfileService(store,account,{snapshot:p2.accountSnapshot,adopt:p2.adoptAccountProfile});document=profile.localDocument();
 let arm=false;
 const guarded={...profile,preview:async(...args:Parameters<typeof profile.preview>)=>{const p=await profile.preview(...args);if(arm){arm=false;block=true;}return p;}};
 const exchanges:Record<SyncDomain,SyncExchange>={profile:guarded,plan:guarded,reading:guarded,history:guarded};
 const service=continuousSync(store,account,exchanges);
 try{
  await account.login({email:user.email,password:'synthetic-profile-password'});
  const p=await service.previewEnable({domain:'profile'},user.id);await service.enable({id:p.id,fingerprint:p.fingerprint,allowFutureChanges:true},user.id);
  learning.saveProfile({...learning.profile(),displayName:'第一次变化'});await service.tick();assert.equal(writes,1);
  learning.saveProfile({...learning.profile(),displayName:'停止前的变化'});arm=true;const run=service.tick();await waiting;service.disable({domain:'profile'},user.id);release();await run;
  assert.equal(writes,1);assert.equal((await profile.overview(user.id)).pending,undefined);assert.equal(service.overview(user.id).domains[0].enabled,false);
 }finally{await service.close();store.close();}
});
