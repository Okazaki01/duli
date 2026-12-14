import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createStore} from '../server/storage';
import {feedbackService} from '../server/modules/feedback';
import {fingerprint} from '../server/modules/harness/protocol';
import {unseal} from '../server/modules/model-gateway/security';
import {createApp} from '../server/app';
import type {FeedbackBinding,FeedbackProposal,FeedbackTicket} from '../shared/feedback';

const ticketInput=()=>({operationId:randomUUID(),title:'无法保存反馈',description:'这是用于验证的本机反馈正文。',steps:'打开页面后点击保存',expected:'保存成功',actual:'显示失败'});
const inputFor=(binding:FeedbackBinding,operationId=randomUUID())=>({operationId,snapshotHash:binding.documentHash,title:'排查与修复建议',diagnosis:'需要先检查触发条件和保存流程。',changes:[{area:'反馈页面',description:'核对保存按钮的请求与错误处理。'}],validationPlan:'由用户重新执行原有步骤并记录结果。',risks:'当前尚未执行任何修改。'});
const decision=(p:FeedbackProposal,choice:'approved'|'rejected'='approved',operationId=randomUUID())=>({operationId,revision:p.decisionRevision,contentHash:p.contentHash,decision:choice,note:'用户已阅读候选'});
const verification=(p:FeedbackProposal,result:'passed'|'failed'|'unknown',operationId=randomUUID())=>({operationId,revision:p.decisionRevision,contentHash:p.contentHash,result,version:'0.26.0',notes:'用户手工检查',acknowledge:true as const});
function fixture() {
 const store=createStore(':memory:'),key=randomBytes(32);
 let authorized=true,sourceCurrent=true,gate:(()=>Promise<void>)|undefined;
 const service=feedbackService(store,key,{
  authorizeDecision(){if(!authorized)throw Error('FEEDBACK_FORBIDDEN');},
  async checkBinding(){await gate?.();},
  checkBindingSync(){if(!sourceCurrent)throw Error('FEEDBACK_BINDING_CHANGED');},
 });
 function bind(t:FeedbackTicket,grantId:string=randomUUID()):FeedbackBinding {
  return {ticketId:t.id,ticketRevision:t.revision,grantId,sourceDigest:fingerprint({diagnostics:'source'}),documentHash:fingerprint({diagnostics:'confirmed document'})};
 }
 return {store,key,service,bind,setAuthorized:(v:boolean)=>authorized=v,setSourceCurrent:(v:boolean)=>sourceCurrent=v,hold:(v?:(()=>Promise<void>))=>gate=v,
  make(t:FeedbackTicket,grantId?:string){const binding=bind(t,grantId);return service.createProposal(binding,inputFor(binding),()=>{});},
  close(){store.close();key.fill(0);},
 };
}

test('creation, snapshots and proposal retries enforce idempotency, authentication and limits',()=>{
 const f=fixture();try {
  const raw=ticketInput(),t=f.service.create(raw);assert.deepEqual(f.service.create(raw),t);
  assert.throws(()=>f.service.create({...raw,title:'不同的标题'}),/FEEDBACK_IDEMPOTENCY_CONFLICT/);
  const snap=f.service.capture(t.id,t.revision);f.service.assertSnapshot(snap);
  assert.throws(()=>f.service.assertSnapshot({...snap,ticket:{...snap.ticket,title:'篡改'}}),/FEEDBACK_CHANGED/);
  const b=f.bind(t),v=inputFor(b);let authorizations=0;
  const p=f.service.createProposal(b,v,()=>authorizations++);
  assert.deepEqual(f.service.createProposal(b,v,()=>authorizations++),p);assert.equal(authorizations,2);
  assert.throws(()=>f.service.createProposal(b,{...v,title:'不同候选'},()=>{}),/FEEDBACK_IDEMPOTENCY_CONFLICT/);
  assert.throws(()=>f.service.createProposal(b,v,()=>{throw Error('FEEDBACK_FORBIDDEN');}),/FEEDBACK_FORBIDDEN/);
  assert.throws(()=>f.service.createProposal(b,{...v,snapshotHash:'0'.repeat(64)},()=>{}),/FEEDBACK_BINDING_CHANGED/);
  assert.throws(()=>f.service.createProposal(b,{...inputFor(b),risks:'测'.repeat(17000)},()=>{}),/FEEDBACK_PROPOSAL_TOO_LARGE/);
  assert.throws(()=>f.service.createProposal(b,{...inputFor(b),extra:'no'},()=>{}),/FEEDBACK_INPUT_INVALID/);
  assert.equal(p.execution,'not-executed');assert.equal(p.publication,'not-published');
  const edited=f.service.update(t.id,{revision:t.revision,title:t.title,description:t.description+' 已修改。',steps:t.steps,expected:t.expected,actual:t.actual});
  assert.equal(edited.revision,2);assert.throws(()=>f.service.assertSnapshot(snap),/FEEDBACK_CHANGED/);
  assert.throws(()=>f.service.createProposal(b,v,()=>{}),/FEEDBACK_CHANGED/);
 } finally {f.close();}
});

test('per-grant candidate quota is three and retries do not consume another slot',()=>{
 const f=fixture();try {
  const t=f.service.create(ticketInput()),b=f.bind(t),v=inputFor(b),first=f.service.createProposal(b,v,()=>{});
  assert.deepEqual(f.service.createProposal(b,v,()=>{}),first);
  f.service.createProposal(b,inputFor(b),()=>{});f.service.createProposal(b,inputFor(b),()=>{});
  assert.throws(()=>f.service.createProposal(b,inputFor(b),()=>{}),/FEEDBACK_PROPOSAL_LIMIT/);
  const other=f.bind(t);assert.ok(f.service.createProposal(other,inputFor(other),()=>{}));
  assert.equal(f.service.detail(t.id).proposals.length,4);
 } finally {f.close();}
});

test('verification records are user supplied, latest result gates resolution and history is retained',async()=>{
 const f=fixture();try {
  let t=f.service.create(ticketInput()),p=f.make(t);
  assert.throws(()=>f.service.transition(t.id,{revision:t.revision,operationId:randomUUID(),action:'resolve'}),/FEEDBACK_VERIFICATION_REQUIRED/);
  assert.throws(()=>f.service.verify(p.id,verification(p,'passed')),/FEEDBACK_APPROVAL_REQUIRED/);
  const approve=decision(p);p=await f.service.decide(p.id,approve);
  assert.equal(p.decisionRevision,2);assert.deepEqual(await f.service.decide(p.id,approve),p);
  const v=verification(p,'passed');p=f.service.verify(p.id,v);assert.equal(p.decisionRevision,3);assert.equal(p.verification?.source,'user-recorded');
  assert.deepEqual(f.service.verify(p.id,v),p);
  assert.throws(()=>f.service.verify(p.id,{...v,result:'failed'}),/FEEDBACK_IDEMPOTENCY_CONFLICT/);
  for(const outcome of ['failed','unknown'] as const) {
   p=f.service.verify(p.id,verification(p,outcome));
   assert.throws(()=>f.service.transition(t.id,{revision:t.revision,operationId:randomUUID(),action:'resolve'}),/FEEDBACK_VERIFICATION_REQUIRED/);
  }
  p=f.service.verify(p.id,verification(p,'passed'));assert.equal(p.decisionRevision,6);
  const action={revision:t.revision,operationId:randomUUID(),action:'resolve' as const};t=f.service.transition(t.id,action);
  assert.equal(t.status,'resolved');assert.equal(t.revision,2);assert.deepEqual(f.service.transition(t.id,action),t);
  const persisted=f.service.detail(t.id);assert.equal(persisted.proposals[0].verification?.result,'passed');
  const rows=f.store.scope<{id:string;encrypted:string}>('p64.private.history').all();
  const events=rows.map(row=>JSON.parse(unseal(row.encrypted,f.key,'p64.private.history:'+row.id)));
  assert.deepEqual(events.filter(e=>e.action==='verification').map(e=>e.value.verification.result),['passed','failed','unknown','passed']);
  assert.ok(events.some(e=>e.action==='approved'));assert.ok(events.some(e=>e.action==='resolve'));
  t=f.service.transition(t.id,{revision:t.revision,operationId:randomUUID(),action:'withdraw'});
  assert.equal(t.status,'withdrawn');assert.equal(f.service.detail(t.id).proposals[0].verification?.result,'passed');
 } finally {f.close();}
});

test('changing a decision clears current verification while preserving its history',async()=>{
 const f=fixture();try {
  const t=f.service.create(ticketInput());let p=f.make(t);
  p=await f.service.decide(p.id,decision(p));
  assert.throws(()=>f.service.verify(p.id,{...verification(p,'passed'),acknowledge:false}),/FEEDBACK_INPUT_INVALID/);
  p=f.service.verify(p.id,verification(p,'passed'));
  p=await f.service.decide(p.id,decision(p,'rejected'));assert.equal(p.verification,undefined);
  assert.throws(()=>f.service.transition(t.id,{revision:t.revision,operationId:randomUUID(),action:'resolve'}),/FEEDBACK_VERIFICATION_REQUIRED/);
  p=await f.service.decide(p.id,decision(p));assert.equal(p.verification,undefined);
  assert.throws(()=>f.service.transition(t.id,{revision:t.revision,operationId:randomUUID(),action:'resolve'}),/FEEDBACK_VERIFICATION_REQUIRED/);
  const rows=f.store.scope<{id:string;encrypted:string}>('p64.private.history').all();
  const events=rows.map(row=>JSON.parse(unseal(row.encrypted,f.key,'p64.private.history:'+row.id)));
  assert.ok(events.some(e=>e.action==='verification'&&e.value.verification.result==='passed'));
 } finally {f.close();}
});

test('withdraw or reopen invalidates old candidates without removing their records',async()=>{
 const f=fixture();try {
  let t=f.service.create(ticketInput()),p=f.make(t);p=await f.service.decide(p.id,decision(p));p=f.service.verify(p.id,verification(p,'passed'));
  t=f.service.transition(t.id,{revision:t.revision,operationId:randomUUID(),action:'withdraw'});
  assert.equal(t.status,'withdrawn');assert.throws(()=>f.service.capture(t.id,t.revision),/FEEDBACK_NOT_OPEN/);
  t=f.service.transition(t.id,{revision:t.revision,operationId:randomUUID(),action:'reopen'});
  assert.equal(t.revision,3);assert.equal(f.service.detail(t.id).proposals[0].id,p.id);
  assert.throws(()=>f.service.verify(p.id,verification(p,'passed')),/FEEDBACK_CHANGED/);
  await assert.rejects(()=>f.service.decide(p.id,decision(p)),/FEEDBACK_CHANGED/);
  assert.throws(()=>f.service.transition(t.id,{revision:t.revision,operationId:randomUUID(),action:'resolve'}),/FEEDBACK_VERIFICATION_REQUIRED/);
  const fresh=f.make(t);assert.equal(fresh.ticketRevision,3);
 } finally {f.close();}
});

test('approval rechecks management authorization, issue and decision version after an async source check',async()=>{
 for(const change of ['authorization','ticket','decision','source'] as const) {
  const f=fixture();let release!:()=>void;let started!:()=>void;
  try {
   const t=f.service.create(ticketInput()),p=f.make(t),waiting=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
   f.hold(async()=>{started();await waiting;});
   const pending=f.service.decide(p.id,decision(p));await entered;
   if(change==='authorization')f.setAuthorized(false);
   if(change==='ticket')f.service.update(t.id,{revision:t.revision,title:t.title,description:t.description+' 修改',steps:t.steps,expected:t.expected,actual:t.actual});
   if(change==='decision')await f.service.decide(p.id,decision(p,'rejected'));
   if(change==='source')f.setSourceCurrent(false);
   release();await assert.rejects(()=>pending,/FEEDBACK_FORBIDDEN|FEEDBACK_CHANGED|FEEDBACK_BINDING_CHANGED/);
   const actual=f.service.detail(t.id).proposals[0];assert.notEqual(actual.decision,'approved');
  } finally {release?.();f.close();}
 }
});

test('rejection needs no management unlock, but approval requires both source-check ports',async()=>{
 const f=fixture();try {
  const t=f.service.create(ticketInput()),p=f.make(t);f.setAuthorized(false);
  const rejected=await f.service.decide(p.id,decision(p,'rejected'));assert.equal(rejected.decision,'rejected');
  await assert.rejects(()=>f.service.decide(p.id,decision(rejected)),/FEEDBACK_FORBIDDEN/);
  const incomplete=feedbackService(f.store,f.key,{});
  await assert.rejects(()=>incomplete.decide(p.id,decision(rejected)),/FEEDBACK_BINDING_UNAVAILABLE/);
 } finally {f.close();}
});

test('failed operation receipt rolls back proposal and its history in the same transaction',()=>{
 const f=fixture();try {
  const t=f.service.create(ticketInput()),b=f.bind(t),before=f.store.scope('p64.private.history').all().length;
  const failingStore={...f.store,scope<T>(namespace:string){const repo=f.store.scope<T>(namespace);return namespace==='p64.private.operations'?{...repo,put(){throw Error('INJECTED_RECEIPT_FAILURE');}}:repo;}};
  const failing=feedbackService(failingStore,f.key,{});
  assert.throws(()=>failing.createProposal(b,inputFor(b),()=>{}),/INJECTED_RECEIPT_FAILURE/);
  assert.equal(f.service.detail(t.id).proposals.length,0);assert.equal(f.store.scope('p64.private.history').all().length,before);
 } finally {f.close();}
});

test('feedback records are encrypted in separate namespaces and absent from the actual learning backup',async()=>{
 const base=resolve(fileURLToPath(new URL('../../../work/tasks/duli-p64-20261108/tmp/',import.meta.url)));
 mkdirSync(base,{recursive:true});const dir=resolve(mkdtempSync(join(base,'feedback-')));
 assert.ok(dir.startsWith(base+sep));
 const db=join(dir,'study.db'),key=randomBytes(32),store=createStore(db);
 let app:Awaited<ReturnType<typeof createApp>>|undefined;
 try {
  const feedback=feedbackService(store,key,{}),t=feedback.create({...ticketInput(),title:'PRIVATE_FEEDBACK_TITLE'}),binding:FeedbackBinding={ticketId:t.id,ticketRevision:t.revision,grantId:randomUUID(),sourceDigest:'a'.repeat(64),documentHash:'b'.repeat(64)};
  feedback.createProposal(binding,{...inputFor(binding),diagnosis:'PRIVATE_PROPOSAL_DIAGNOSIS'},()=>{});
  for(const name of ['p64.private.tickets','p64.private.proposals','p64.private.operations','p64.private.history']) {
   const rows=store.scope<{id:string;encrypted:string}>(name).all();assert.ok(rows.length>0);
   const text=JSON.stringify(rows);assert.ok(!text.includes('PRIVATE_FEEDBACK_TITLE'));assert.ok(!text.includes('PRIVATE_PROPOSAL_DIAGNOSIS'));
   assert.throws(()=>unseal(rows[0].encrypted,key,'another.namespace:'+rows[0].id));
  }
  app=await createApp({dataPath:db,vaultKey:key,port:4318});
  const backup=await app.inject({url:'/api/export',headers:{host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318'}});
  assert.equal(backup.statusCode,200);assert.ok(!backup.body.includes('PRIVATE_FEEDBACK_TITLE'));assert.ok(!backup.body.includes('PRIVATE_PROPOSAL_DIAGNOSIS'));assert.ok(!backup.body.includes(t.id));
 } finally {await app?.close();store.close();key.fill(0);rmSync(dir,{recursive:true,force:true});}
});
