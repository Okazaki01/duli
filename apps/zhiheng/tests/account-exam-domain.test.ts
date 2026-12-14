import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID}from 'node:crypto';
import {createStore}from '../server/storage';
import {learningService}from '../server/modules/learning';
import {p2Service}from '../server/modules/p2';
import {cpaLearningService}from '../server/modules/cpa-learning';
import {accountExamAttemptId}from '../../../packages/contracts/src/exam-identity';
import type{AccountExamState}from '../../../packages/contracts/src/account-exams';
function fixture(){const store=createStore(':memory:'),learning=learningService(store.scope('learning.profiles'),store.scope('learning.tasks')),p2=p2Service(store,learning);let time=new Date('2026-11-10T00:00:00Z');const core=cpaLearningService(store,{...learning,setup:()=>p2.snapshot().setup},{now:()=>time});return{store,core,later(){time=new Date(time.valueOf()+120000);},close(){core.close();store.close();}};}
const binding={origin:'https://exam.example.test',accountId:randomUUID(),generation:randomUUID()};
test('rejected account publication pauses the frozen exam and allows a new independent timer',()=>{
 const f=fixture();try{const exam=f.core.startExam({unit:'accounting',year:2026,durationMinutes:1,operationId:randomUUID(),allowReferenceYear:true}).exam;f.core.freezeAccountExam(exam.id,binding);const paused=f.core.pauseRejectedAccountExam(exam.id,binding);assert.equal(paused.authority?.phase,'RESTORED_PAUSED');const restarted=f.core.restartRestoredExam(exam.id,{operationId:randomUUID(),allowReferenceYear:true,confirmNewTimer:true});assert.notEqual(restarted.exam.id,exam.id);}finally{f.close();}
});
test('publication carries only question references and freezes the original local timer before cloud sending',()=>{
 const f=fixture();try{const exam=f.core.startExam({unit:'accounting',year:2026,durationMinutes:1,operationId:randomUUID(),allowReferenceYear:true}).exam;
 const publication=f.core.accountExamPublication(exam.id);assert.equal('material'in publication.questions[0],false);f.core.freezeAccountExam(exam.id,binding);f.later();
 assert.equal(f.core.snapshot().exams.find(item=>item.id===exam.id)?.status,'draft');assert.equal(f.core.exportData().attempts.length,0);assert.throws(()=>f.core.submitExam(exam.id,{expectedRevision:exam.revision}),/CORE_EXAM_ACCOUNT_MANAGED/);
 const backup=f.core.exportData();assert.equal(backup.exams.length,0);assert.equal(backup.omittedAccountExams?.length,1);
 }finally{f.close();}
});
test('two devices materialize exactly the same server terminal attempts and preserve later local review state',()=>{
 const a=fixture(),b=fixture();try{const initial=a.core.startExam({unit:'accounting',year:2026,durationMinutes:1,operationId:randomUUID(),allowReferenceYear:true}).exam,p=a.core.accountExamPublication(initial.id);a.core.freezeAccountExam(p.id,binding);
 const draft:AccountExamState={id:p.id,revision:1,document:{publication:p,status:'draft',answers:{},submittedAt:null,attemptIds:[]}};b.core.applyAccountExamState(draft,binding);b.later();assert.equal(b.core.snapshot().attempts.length,0);
 const final:AccountExamState={id:p.id,revision:2,document:{...draft.document,status:'submitted',submittedAt:p.deadline,attemptIds:p.questions.map(q=>accountExamAttemptId(p.id,q.version,q.id))}};
 a.core.applyAccountExamState(final,binding);b.core.applyAccountExamState(final,binding);assert.deepEqual(a.core.exportData().attempts.map(item=>item.id),b.core.exportData().attempts.map(item=>item.id));
 const attempt=a.core.exportData().attempts[0];a.core.review(attempt.id,{reason:'保留后续复习',rating:'good',expectedRevision:0});a.core.applyAccountExamState(final,binding);
 assert.equal(a.core.exportData().attempts.length,p.questions.length);assert.equal(a.core.exportData().attempts[0].wrongReason,'保留后续复习');assert.equal(a.core.accountHistorySnapshot().metadata.excluded.length,0);
 }finally{a.close();b.close();}
});
test('restored active local exams pause rather than creating a second final result, and a new timer requires a new intent',()=>{
 const a=fixture(),b=fixture();try{const exam=a.core.startExam({unit:'accounting',year:2026,durationMinutes:1,operationId:randomUUID(),allowReferenceYear:true}).exam;const backup=a.core.exportData();b.core.restoreData(b.core.validateImport(backup));b.later();
 const restored=b.core.snapshot().exams.find(item=>item.id===exam.id)!;assert.equal(restored.status,'draft');assert.equal(restored.authority?.phase,'RESTORED_PAUSED');assert.equal(b.core.exportData().attempts.length,0);
 const next=b.core.restartRestoredExam(exam.id,{operationId:randomUUID(),allowReferenceYear:true,confirmNewTimer:true}).exam;assert.notEqual(next.id,exam.id);assert.equal(next.authority,undefined);assert.equal(next.status,'draft');
 }finally{a.close();b.close();}
});
test('source, cross-account and backwards remote state are rejected before local changes',()=>{
 const f=fixture();try{const exam=f.core.startExam({unit:'accounting',year:2026,durationMinutes:1,operationId:randomUUID(),allowReferenceYear:true}).exam,p=f.core.accountExamPublication(exam.id);f.core.freezeAccountExam(exam.id,binding);
 const state:AccountExamState={id:p.id,revision:4,document:{publication:p,status:'draft',answers:{},submittedAt:null,attemptIds:[]}};f.core.applyAccountExamState(state,binding);
 assert.throws(()=>f.core.applyAccountExamState({...state,revision:3},binding),/CORE_EXAM_RECOVERY_REQUIRED/);
 assert.throws(()=>f.core.applyAccountExamState(state,{...binding,accountId:randomUUID()}),/CORE_EXAM_ACCOUNT_CHANGED/);
 const bad=structuredClone(state);bad.document.publication.questions[0].sha256='f'.repeat(64);assert.throws(()=>f.core.applyAccountExamState(bad,binding),/CORE_HISTORY_QUESTION_MISMATCH/);
 assert.equal(f.core.exportData().attempts.length,0);
 }finally{f.close();}
});
