import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createApp} from '../server/app';
const headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318'};
test('P4.3 real API persists project/conversation changes and excludes private workspace from learning backup',async()=>{
 const app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318});const call=(method:any,url:string,payload?:any)=>app.inject({method,url,payload,headers});
 try{const p=(await call('POST','/api/harness/projects',{name:'PRIVATE_PROJECT_P43',operationId:randomUUID()})).json();assert.ok(p.id);const input={title:'PRIVATE_CHAT_P43',projectId:p.id,mode:'live',operationId:randomUUID()},c=(await call('POST','/api/harness/conversations',input)).json();assert.equal((await call('POST','/api/harness/conversations',input)).json().id,c.id);
 const renamed=await call('PATCH','/api/harness/conversations/'+c.id,{title:'更名',revision:c.revision});assert.equal(renamed.statusCode,200);assert.notEqual((await call('PATCH','/api/harness/conversations/'+c.id,{title:'旧修订',revision:c.revision})).statusCode,200);
 const snapshot=(await call('GET','/api/harness/workspace')).json();assert.equal(snapshot.projects.length,1);assert.equal(snapshot.conversations[0].title,'更名');const history=(await call('GET','/api/harness/conversations/'+c.id)).json();assert.equal(history.turns.length,0);
 const backup=await call('GET','/api/export');assert.ok(!backup.body.includes(p.id));assert.ok(!backup.body.includes(c.id));assert.ok(!backup.body.includes('PRIVATE_PROJECT_P43'));assert.equal(backup.json().formatVersion,4);
 assert.notEqual((await call('POST','/api/harness/conversations',{...input,operationId:randomUUID(),ownerId:'other'})).statusCode,200);
 }finally{await app.close();}
});
test('P4.3 projects, history, candidate reads and stream keep desktop session and Origin gates',async()=>{
 const token='isolated-desktop-owner-p43',app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318,desktopToken:token});try{
 for(const path of ['/api/harness/workspace','/api/harness/history/'+randomUUID(),'/api/harness/candidates/'+randomUUID(),'/api/harness/sessions/'+randomUUID()+'/stream'])assert.equal((await app.inject({method:'GET',url:path,headers})).statusCode,401);
 const denied=await app.inject({method:'POST',url:'/api/harness/projects',headers:{...headers,'x-desktop-session':token,origin:'https://attacker.example'},payload:{name:'不应创建',operationId:randomUUID()}});assert.equal(denied.statusCode,403);
 const allowed=await app.inject({method:'GET',url:'/api/harness/workspace',headers:{...headers,'x-desktop-session':token}});assert.equal(allowed.statusCode,200);
 const stream=await app.inject({method:'GET',url:'/api/harness/sessions/'+randomUUID()+'/stream',headers:{...headers,'x-desktop-session':token}});assert.equal(stream.json().error,'HARNESS_PAGE_REQUIRED');
 }finally{await app.close();}
});
