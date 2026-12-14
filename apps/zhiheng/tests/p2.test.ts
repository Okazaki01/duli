import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from '../server/app.js';
import { createStore } from '../server/storage.js';
import { learningService } from '../server/modules/learning/index.js';
import { p2Service } from '../server/modules/p2/index.js';
import { representativePack } from '../server/modules/p2/seed.js';
import type { EnrollmentInput } from '../shared/p2-contracts.js';

const headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318'};
async function harness(dataPath=':memory:') {
  const app=await createApp({dataPath,vaultKey:randomBytes(32),port:4318,accountBaseUrl:'http://127.0.0.1:53071'});
  const call=(method:any,url:string,payload?:any)=>app.inject({method,url,headers,payload});
  const state=()=>call('GET','/api/state').then(r=>r.json());
  return {app,call,state};
}
function enrollment(profile:any,revision=0):EnrollmentInput {return {profile:{...profile,targetYear:2027,subjects:['accounting']},revision,startDate:'2026-11-06',days:7,setup:{foundation:'unspecified',occupation:'working',studiedSubjects:[],passedSubjects:[],yearsToComplete:3,weekdayMinutes:50,weekendMinutes:100,unavailableWeekdays:[0],annualSubjects:['accounting'],annualPapers:[]}};}

test('P2 baseline retains all original IDs and models six subjects plus two separate papers with honest gaps',async()=>{
 const h=await harness();try{const s=await h.state();assert.equal(s.questions.length,12);assert.equal(s.studyHub.lessons.length,12);assert.equal(s.p2.packs.length,2);assert.equal(s.p2.verifiedPackKeys.length,0);assert.equal(s.p2.setup.completed,false);const p=s.p2.packs.find((p:any)=>p.pack.id==='DULI-FOUNDATION-2026').pack;assert.equal(p.coverage.length,8);assert.equal(p.lessons.length,8);assert.ok(p.coverage.every((c:any)=>c.gaps.length));assert.equal(p.review.status,'unreviewed');}finally{await h.app.close();}
});
test('P2 content import previews without writing, rejects bad source/cross-system/duplicates and never overwrites immutable version',async()=>{
 const h=await harness();try{const p=structuredClone(representativePack);p.id='import-fixture';const r=await h.call('POST','/api/learning/content/preview',p);assert.equal(r.statusCode,200);const v=r.json();assert.equal((await h.state()).p2.packs.length,2);
 const input={pack:p,digest:v.digest,acknowledge:true};assert.equal((await h.call('POST','/api/learning/content/import',input)).statusCode,200);assert.equal((await h.call('POST','/api/learning/content/import',input)).json().reused,true);
 const changed=structuredClone(p);changed.lessons[0].body='changed';assert.equal((await h.call('POST','/api/learning/content/preview',changed)).json().error,'CONTENT_VERSION_CONFLICT');
 for(const bad of [{...p,source:{...p.source,rightsStatement:''}},{...p,systemId:'US_CPA'},{...p,lessons:[p.lessons[0],p.lessons[0]]}])assert.equal((await h.call('POST','/api/learning/content/preview',bad)).statusCode,400);
 assert.equal((await h.call('POST','/api/learning/content/import',{...input,digest:'0'.repeat(64)})).json().error,'CONTENT_PREVIEW_CHANGED');assert.equal((await h.state()).p2.packs.length,3);
 }finally{await h.app.close();}
});
test('P2 practice requires explicit acknowledgement and versioned drafts remain separate after content revision',async()=>{
 const h=await harness();try{const key='DULI-FOUNDATION-2026@v1';const input={packKey:key,lessonId:'paper1-foundation-01',draft:'分步作答一：差额10万元',completed:true,acknowledgePractice:false};assert.equal((await h.call('PUT','/api/learning/content/progress',input)).json().error,'CONTENT_PRACTICE_ACK_REQUIRED');assert.equal((await h.call('PUT','/api/learning/content/progress',{...input,acknowledgePractice:true})).statusCode,200);
 const p={...representativePack,version:'v2'},v=(await h.call('POST','/api/learning/content/preview',p)).json();await h.call('POST','/api/learning/content/import',{pack:p,digest:v.digest,acknowledge:true});await h.call('PUT','/api/learning/content/progress',{...input,packKey:'DULI-FOUNDATION-2026@v2',draft:'新版本草稿',acknowledgePractice:true});const s=await h.state();assert.equal(s.p2.progress.length,2);assert.equal(s.p2.progress.find((p:any)=>p.packKey===key).draft,input.draft);
 }finally{await h.app.close();}
});
test('P2 enrollment preview is read-only, respects time constraints and rejects stale budgets before atomic confirmation',async()=>{
 const h=await harness();try{const old=await h.state(),input=enrollment(old.profile);await h.call('POST','/api/tasks',{title:'保留已有待办',subject:'tax',minutes:45,dueDate:'2026-11-06'});const p=(await h.call('POST','/api/learning/enrollment/preview',input)).json();assert.equal(p.items[0].minutes,5);assert.ok(!p.items.some((i:any)=>i.dueDate==='2026-11-08'));assert.match(p.notices.join(' '),/2027 年暂无内容包/);assert.equal((await h.state()).p2.setup.revision,0);
 await h.call('POST','/api/tasks',{title:'变化',subject:'tax',minutes:5,dueDate:'2026-11-06'});assert.equal((await h.call('POST','/api/learning/enrollment/confirm',{input,fingerprint:p.fingerprint,operationId:randomUUID()})).json().error,'PLAN_CHANGED');assert.equal((await h.state()).p2.setup.revision,0);
 const fresh=(await h.call('POST','/api/learning/enrollment/preview',input)).json(),confirm={input,fingerprint:fresh.fingerprint,operationId:randomUUID()};assert.equal((await h.call('POST','/api/learning/enrollment/confirm',confirm)).statusCode,200);const replay=(await h.call('POST','/api/learning/enrollment/confirm',confirm)).json();assert.equal(replay.reused,true);assert.equal((await h.state()).tasks.length,2+fresh.items.length);assert.equal((await h.call('POST','/api/learning/enrollment/preview',input)).json().error,'PROFILE_CHANGED');
 assert.equal((await h.call('POST','/api/learning/enrollment/confirm',{...confirm,input:{...input,days:1}})).json().error,'IDEMPOTENCY_CONFLICT');
 }finally{await h.app.close();}
});
test('P2 transaction failure rolls back profile, setup and all generated tasks together',()=>{
 const store=createStore(':memory:'),learning=learningService(store.scope('learning.profiles'),store.scope('learning.tasks'));let n=0;const p2=p2Service(store,{...learning,addTask:(input)=>{if(++n===2)throw Error('injected-write-failure');return learning.addTask(input);}});
 try{const old=learning.profile(),input=enrollment(old),p=p2.previewEnrollment(input);assert.throws(()=>p2.confirmEnrollment({input,fingerprint:p.fingerprint,operationId:randomUUID()}),/injected/);assert.deepEqual(learning.profile(),old);assert.equal(p2.snapshot().setup.revision,0);assert.equal(learning.tasks().length,0);}finally{store.close();}
});
test('P2 reset only resets the extended dossier, preserves learning data and prevents stale resets',async()=>{
 const h=await harness();try{const input=enrollment((await h.state()).profile),p=(await h.call('POST','/api/learning/enrollment/preview',input)).json();await h.call('POST','/api/learning/enrollment/confirm',{input,fingerprint:p.fingerprint,operationId:randomUUID()});const s=await h.state();assert.equal((await h.call('POST','/api/learning/enrollment/reset',{revision:0})).json().error,'PROFILE_CHANGED');await h.call('POST','/api/learning/enrollment/reset',{revision:1});const next=await h.state();assert.deepEqual(next.tasks,s.tasks);assert.equal(next.p2.setup.completed,false);assert.equal(next.p2.setup.revision,2);}finally{await h.app.close();}
});
test('P2 validates annual exam choices and dates without certifying eligibility or inventing future syllabus',async()=>{
 const h=await harness();try{const input=enrollment((await h.state()).profile);for(const bad of [{...input,setup:{...input.setup,annualSubjects:[]}},{...input,setup:{...input.setup,passedSubjects:[{subject:'accounting',year:2026}]}},{...input,setup:{...input.setup,examDate:'2028-01-01'}}])assert.equal((await h.call('POST','/api/learning/enrollment/preview',bad)).statusCode,400);
 const comp={...input,profile:{...input.profile,stage:'comprehensive'},setup:{...input.setup,annualSubjects:[],annualPapers:['paper1','paper2']}};const p=(await h.call('POST','/api/learning/enrollment/preview',comp)).json();assert.ok(p.items.some((i:any)=>i.subject==='paper1'));assert.ok(p.items.some((i:any)=>i.subject==='paper2'));assert.match(p.notices.join(' '),/资格/);
 }finally{await h.app.close();}
});
test('P2 backup v3 round trip restores drafts and dossier, older imports preserve them and invalid content restores nothing',async()=>{
 const a=await harness(),b=await harness();try{const input=enrollment((await a.state()).profile),p=(await a.call('POST','/api/learning/enrollment/preview',input)).json();await a.call('POST','/api/learning/enrollment/confirm',{input,fingerprint:p.fingerprint,operationId:randomUUID()});await a.call('PUT','/api/learning/content/progress',{packKey:'DULI-FOUNDATION-2026@v1',lessonId:'paper2-foundation-01',completed:false,draft:'保留这个跨科草稿',acknowledgePractice:true});await a.call('POST','/api/notes',{title:'旧笔记',content:'原笔记正文',subject:'general'});const exported=(await a.call('GET','/api/export')).json();assert.equal(exported.formatVersion,4);
 const bad=structuredClone(exported);bad.p2Data.packs[0].lessons[0].body='篡改相同版本';assert.equal((await b.call('POST','/api/import',bad)).statusCode,400);assert.equal((await b.state()).notes.length,0);assert.equal((await b.call('POST','/api/import',exported)).statusCode,200);const s=await b.state();assert.equal(s.p2.progress[0].draft,'保留这个跨科草稿');assert.equal(s.p2.setup.completed,true);assert.equal(s.notes.length,1);
 const legacy={...exported,formatVersion:1};delete legacy.p2Data;assert.equal((await b.call('POST','/api/import',legacy)).statusCode,200);assert.deepEqual((await b.state()).p2.progress,s.p2.progress);assert.equal((await b.state()).tasks.length,s.tasks.length);
 }finally{await a.app.close();await b.app.close();}
});
test('P2 actual SQLite restart retains content identity, drafts and prior question history without account service',async()=>{
 const root=resolve(import.meta.dirname,'../../../work/tasks/duli-p2-foundation-20261106/tmp/persistence-'+randomUUID());mkdirSync(root,{recursive:true});const path=resolve(root,'study.db');let h=await harness(path);let digest:string;
 try{digest=(await h.state()).p2.packs[1].digest;await h.call('PUT','/api/learning/content/progress',{packKey:'DULI-FOUNDATION-2026@v1',lessonId:'paper1-foundation-01',completed:true,draft:'重启保留',acknowledgePractice:true});await h.call('POST','/api/attempts',{questionId:'acc-01-v1',systemId:'CN_CPA',packVersion:'CN-DEMO-2026-v1',choice:1,idempotencyKey:randomUUID()});}finally{await h.app.close();}
 h=await harness(path);try{const s=await h.state();assert.equal(s.p2.packs[1].digest,digest!);assert.equal(s.p2.progress[0].draft,'重启保留');assert.equal(s.attempts.length,1);assert.equal(s.providers.length,0);}finally{await h.app.close();rmSync(root,{recursive:true,force:true});}
});
test('P2 backup confirmation rejects a changed local state and preserves a completed local dossier',async()=>{
 const a=await harness(),b=await harness();try{
 const exported=(await a.call('GET','/api/export')).json();exported.profile.displayName='备份中的旧称呼';
 const before=(await b.call('POST','/api/import/preview',exported)).json();await b.call('POST','/api/notes',{title:'预览后的编辑',content:'不可覆盖',subject:'general'});
 assert.equal((await b.call('POST','/api/import/confirm',{backup:exported,fingerprint:before.fingerprint})).json().error,'BACKUP_PREVIEW_CHANGED');
 const input=enrollment((await b.state()).profile),p=(await b.call('POST','/api/learning/enrollment/preview',input)).json();await b.call('POST','/api/learning/enrollment/confirm',{input,fingerprint:p.fingerprint,operationId:randomUUID()});
 const fresh=(await b.call('POST','/api/import/preview',exported)).json();assert.equal(fresh.profileKept,true);assert.equal((await b.call('POST','/api/import/confirm',{backup:exported,fingerprint:fresh.fingerprint})).statusCode,200);assert.equal((await b.state()).profile.displayName,input.profile.displayName);assert.equal((await b.state()).notes[0].content,'不可覆盖');
 const incomplete={...exported};delete incomplete.p2Data;assert.equal((await b.call('POST','/api/import/preview',incomplete)).statusCode,400);
 }finally{await a.app.close();await b.app.close();}
});
test('P2 stale draft saves cannot overwrite another window and same-version learning remains recoverable',async()=>{
 const h=await harness();try{
 const draft={packKey:'DULI-FOUNDATION-2026@v1',lessonId:'paper1-foundation-01',completed:false,draft:'窗口一的草稿',acknowledgePractice:true,expectedRevision:0};
 assert.equal((await h.call('PUT','/api/learning/content/progress',draft)).json().revision,1);
 assert.equal((await h.call('PUT','/api/learning/content/progress',{...draft,draft:'迟到旧草稿'})).json().error,'CONTENT_DRAFT_CHANGED');
 assert.equal((await h.state()).p2.progress[0].draft,draft.draft);
 assert.equal((await h.call('PUT','/api/learning/content/progress',{...draft,draft:'读取新版本后的修改',expectedRevision:1})).json().revision,2);
 }finally{await h.app.close();}
});
test('P2 content coverage cannot advertise chapters absent from the package',async()=>{
 const h=await harness();try{const p=structuredClone(representativePack);p.id='coverage-check';p.coverage[0].covered.push('不存在的完整章节');assert.equal((await h.call('POST','/api/learning/content/preview',p)).statusCode,400);const q=structuredClone(representativePack);q.lessons[0].chapter='未列入覆盖的章节';assert.equal((await h.call('POST','/api/learning/content/preview',q)).statusCode,400);}finally{await h.app.close();}
});
test('P2 constraints also govern the existing home and plan recommendation API',async()=>{
 const h=await harness();try{const input=enrollment((await h.state()).profile);input.profile.targetYear=2026;input.setup.weekdayMinutes=0;input.setup.weekendMinutes=30;input.setup.unavailableWeekdays=[0];const p=(await h.call('POST','/api/learning/enrollment/preview',input)).json();await h.call('POST','/api/learning/enrollment/confirm',{input,fingerprint:p.fingerprint,operationId:randomUUID()});
 for(const id of (await h.state()).tasks.map((t:any)=>t.id))await h.call('DELETE','/api/tasks/'+id);
 const friday=(await h.call('POST','/api/study/plan/preview',{startDate:'2026-11-06',days:1})).json();assert.deepEqual(friday.items,[]);
 const sunday=(await h.call('POST','/api/study/plan/preview',{startDate:'2026-11-08',days:1})).json();assert.deepEqual(sunday.items,[]);
 const saturday=(await h.call('POST','/api/study/plan/preview',{startDate:'2026-11-07',days:1})).json();assert.ok(saturday.items.length);assert.ok(saturday.items.reduce((n:number,t:any)=>n+t.minutes,0)<=30);
 await h.call('PUT','/api/profile',{...input.profile,targetYear:2027});assert.deepEqual((await h.call('POST','/api/study/plan/preview',{startDate:'2026-11-07',days:1})).json().items,[]);
 }finally{await h.app.close();}
});
