import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createStore} from '../server/storage.js';
import {knowledgeService} from '../server/modules/knowledge/index.js';
import {createApp} from '../server/app.js';
const headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318'};
test('0.2 notes are read as revision 1 without changing their original records',()=>{
 const store=createStore(':memory:');const notes=store.scope<any>('knowledge.notes');
 const old={id:randomUUID(),title:'旧版笔记',content:'旧版正文',subject:'audit',updatedAt:'2026-11-01T00:00:00.000Z'};notes.put(old.id,old);
 const service=knowledgeService(notes,{transaction:store.transaction,operations:store.scope('knowledge.operations'),tombstones:store.scope('knowledge.tombstones'),journal:store.scope('knowledge.events')});
 assert.equal(service.get(old.id)?.revision,1);assert.deepEqual(notes.get(old.id),old);
 const updated=service.save({...old,revision:1},old.id);assert.equal(updated.revision,2);
 assert.throws(()=>service.save({...old,revision:1,content:'stale'},old.id),/VERSION_CONFLICT/);
 assert.equal(service.get(old.id)?.content,'旧版正文');store.close();
});
test('merged local note API deduplicates creation, rejects stale edit/delete and protects tombstones on restore',async()=>{
 const app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318});
 try{
  const input={title:'合并测试',content:'新旧能力合并',subject:'accounting',operationId:randomUUID()};
  const call=(method:any,url:string,payload?:any)=>app.inject({method,url,headers,payload});
  const first=(await call('POST','/api/notes',input)).json();
  assert.equal(first.revision,1);assert.equal((await call('POST','/api/notes',input)).json().id,first.id);
  assert.equal((await call('POST','/api/notes',{...input,title:'不同请求'})).statusCode,409);
  assert.equal((await call('PUT','/api/notes/'+first.id,{...input,revision:1})).json().revision,2);
  assert.equal((await call('PUT','/api/notes/'+first.id,{...input,revision:1})).statusCode,409);
  const backup=(await call('GET','/api/export')).json();
  assert.equal((await call('DELETE','/api/notes/'+first.id,{revision:1})).statusCode,409);
  assert.equal((await call('DELETE','/api/notes/'+first.id,{revision:2})).statusCode,200);
  const restore=(await call('POST','/api/import',backup)).json();assert.equal(restore.added.notes,0);
  assert.equal((await call('GET','/api/state')).json().notes.length,0);
 }finally{await app.close();}
});
test('optional unavailable account service never blocks local learning or exports account credentials',async()=>{
 const app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318,accountBaseUrl:'http://127.0.0.1:65534'});
 try{
  const local=await app.inject({method:'GET',url:'/api/state',headers});assert.equal(local.statusCode,200);assert.equal(local.json().questions.length,12);
  assert.equal((await app.inject({method:'GET',url:'/api/account/status',headers})).json().available,false);
  const backup=(await app.inject({method:'GET',url:'/api/export',headers})).json();assert.equal('account' in backup,false);assert.equal('cookie' in backup,false);
 }finally{await app.close();}
});
