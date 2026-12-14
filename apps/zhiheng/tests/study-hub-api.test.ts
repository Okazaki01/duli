import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createApp} from '../server/app.js';
const headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318'};
test('Plan confirmation rejects a stale preview and preserves existing tasks',async()=>{
 const app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318});
 const call=(method:any,url:string,payload?:any)=>app.inject({method,url,headers,payload});
 try{
  const preview=(await call('POST','/api/study/plan/preview',{startDate:'2026-11-03',days:1})).json();assert.ok(preview.items.length>0);
  await call('POST','/api/tasks',{title:'已有学习任务',subject:'accounting',minutes:60,dueDate:'2026-11-03'});
  const stale=await call('POST','/api/study/plan/apply',{startDate:preview.startDate,days:1,fingerprint:preview.fingerprint,operationId:randomUUID()});
  assert.equal(stale.statusCode,409);assert.equal(stale.json().error,'PLAN_CHANGED');assert.equal((await call('GET','/api/state')).json().tasks.length,1);
  const fresh=(await call('POST','/api/study/plan/preview',{startDate:'2026-11-04',days:1})).json(),operationId=randomUUID();
  const input={startDate:fresh.startDate,days:1,fingerprint:fresh.fingerprint,operationId};const first=(await call('POST','/api/study/plan/apply',input)).json();
  const again=(await call('POST','/api/study/plan/apply',input)).json();assert.equal(again.reused,true);assert.deepEqual(again.taskIds,first.taskIds);
  assert.equal((await call('POST','/api/study/plan/apply',{...input,fingerprint:'0'.repeat(64)})).statusCode,409);
  assert.equal((await call('POST','/api/study/plan/apply',{startDate:fresh.startDate,days:1,operationId:randomUUID()})).statusCode,400);
 }finally{await app.close();}
});
test('Deleted generated tasks can be planned again, while retrying old operation never resurrects them',async()=>{
 const app=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318});
 const call=(method:any,url:string,payload?:any)=>app.inject({method,url,headers,payload});
 try{
  const preview=(await call('POST','/api/study/plan/preview',{startDate:'2026-11-05',days:1})).json();
  const input={startDate:preview.startDate,days:1,fingerprint:preview.fingerprint,operationId:randomUUID()};
  const first=(await call('POST','/api/study/plan/apply',input)).json();
  for(const id of first.taskIds)await call('DELETE','/api/tasks/'+id);
  const replay=(await call('POST','/api/study/plan/apply',input)).json();assert.equal(replay.reused,true);assert.equal((await call('GET','/api/state')).json().tasks.length,0);
  const fresh=(await call('POST','/api/study/plan/preview',{startDate:preview.startDate,days:1})).json();assert.equal(fresh.items.length,preview.items.length);
  const recreated=(await call('POST','/api/study/plan/apply',{...input,operationId:randomUUID(),fingerprint:fresh.fingerprint})).json();assert.equal(recreated.added,preview.items.length);
 }finally{await app.close();}
});
test('Study progress backup restores atomically; malformed progress cannot partially import',async()=>{
 const a=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318}),b=await createApp({dataPath:':memory:',vaultKey:randomBytes(32),port:4318});
 const call=(app:typeof a,method:any,url:string,payload?:any)=>app.inject({method,url,headers,payload});
 try{
  const first=(await call(a,'GET','/api/study')).json().lessons[0].id;
  await call(a,'PATCH','/api/study/lessons/'+first,{completed:true,bookmarked:true});
  await call(a,'POST','/api/notes',{title:'备份中的笔记',content:'不应该部分写入',subject:'accounting'});
  const exported=(await call(a,'GET','/api/export')).json();assert.equal(exported.studyProgress.progress.length,1);
  const bad=structuredClone(exported);bad.studyProgress.progress[0].lessonId='unknown';
  assert.equal((await call(b,'POST','/api/import',bad)).statusCode,400);assert.equal((await call(b,'GET','/api/state')).json().notes.length,0);
  assert.equal((await call(b,'POST','/api/import',exported)).statusCode,200);let state=(await call(b,'GET','/api/state')).json();assert.equal(state.studyHub.completedLessons,1);
  await call(b,'PATCH','/api/study/lessons/'+first,{completed:false});delete exported.studyProgress;
  await call(b,'POST','/api/import',exported);state=(await call(b,'GET','/api/state')).json();assert.equal(state.studyHub.completedLessons,0);assert.equal(state.notes.length,1);
 }finally{await a.close();await b.close();}
});
