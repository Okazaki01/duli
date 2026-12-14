import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {linkSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createStore} from '../server/storage';
import {repairWorkspaceService} from '../server/modules/repair-workspace';
import type {FeedbackProposal,FeedbackTicket} from '../shared/feedback';

const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const base=resolve(fileURLToPath(new URL('../../../work/tasks/duli-p65-20261108/tmp/',import.meta.url)));
const text='{"name":"before","n":1,"arr":[true],"a/b":{"~key":"original"}}\n';
const createInput=(proposal:FeedbackProposal,content=text)=>({operationId:randomUUID(),proposalId:proposal.id,decisionRevision:proposal.decisionRevision,contentHash:proposal.contentHash,filename:'sample.json',contentBase64:Buffer.from(content).toString('base64'),sourceHash:sha(Buffer.from(content))});
const previewInput=(revision:number)=>({operationId:randomUUID(),revision,operations:[{pointer:'/name',value:'after'},{pointer:'/a~1b/~0key',value:'fixed'}],assertions:[{pointer:'/name',kind:'equals' as const,expected:'after'},{pointer:'/arr',kind:'type' as const,expected:'array' as const},{pointer:'/n',kind:'exists' as const}]});
const confirmation=(payloadHash:string,operationId=randomUUID())=>({payloadHash,operationId,acknowledge:true as const});
const rollbackInput=(currentHash:string,operationId=randomUUID())=>({currentHash,operationId,acknowledge:true as const});

function fixture(){
 mkdirSync(base,{recursive:true});const dir=resolve(mkdtempSync(join(base,'repair-')));assert.ok(dir.startsWith(base+sep));
 const dataDir=join(dir,'private'),db=join(dir,'study.db'),key=randomBytes(32),active=new Set<string>(),stores:ReturnType<typeof createStore>[]=[],services:ReturnType<typeof repairWorkspaceService>[]=[];
 const ticket:FeedbackTicket={id:randomUUID(),revision:1,title:'问题',description:'描述',steps:'',expected:'',actual:'',status:'open',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
 const proposal:FeedbackProposal={id:randomUUID(),ticketId:ticket.id,ticketRevision:1,binding:{ticketId:ticket.id,ticketRevision:1,grantId:randomUUID(),sourceDigest:'a'.repeat(64),documentHash:'b'.repeat(64)},content:{title:'方案',diagnosis:'说明',changes:[],validationPlan:'验证',risks:''},contentHash:'c'.repeat(64),decision:'approved',decisionRevision:2,createdAt:new Date().toISOString(),execution:'not-executed',publication:'not-published'};
 let allowed=true,clock=Date.now();
 function service(options:{beforeCommit?:()=>Promise<void>;afterWrite?:()=>Promise<void>;sessionId?:string}={}){
  const store=createStore(db),sessionId=options.sessionId??randomUUID();stores.push(store);active.add(sessionId);
  const value=repairWorkspaceService(store,key,{dataDir,sessionId,sessionActive:id=>active.has(id),proposal:id=>{assert.equal(id,proposal.id);return proposal;},ticket:id=>{assert.equal(id,ticket.id);return ticket;},authorize(){if(!allowed)throw Error('REPAIR_FORBIDDEN');},now:()=>clock,...options});
  services.push(value);return {service:value,sessionId,store};
 }
 return {dir,dataDir,ticket,proposal,active,service,deny:()=>allowed=false,allow:()=>allowed=true,advance:(ms:number)=>clock+=ms,
  async close(){for(const s of services)await s.close();for(const s of stores)s.close();key.fill(0);assert.ok(resolve(dir).startsWith(base+sep));rmSync(dir,{recursive:true,force:true});}};
}

test('real encrypted files, exact previews, post-write assertion failure and exact rollback',async()=>{
 const f=fixture();try{
  const {service:s}=f.service();const input=createInput(f.proposal),w=await s.create(input);
  assert.deepEqual(await s.create(input),w);await assert.rejects(()=>s.create({...input,filename:'different.json'}),/REPAIR_IDEMPOTENCY_CONFLICT/);
  const dir=join(f.dataDir,w.id);for(const name of ['baseline.enc','current.enc']){const ciphertext=readFileSync(join(dir,name),'utf8');assert.ok(!ciphertext.includes('before'));assert.notEqual(ciphertext,text);}
  const draft=previewInput(w.revision);draft.assertions[0].expected='incorrect';
  const c=await s.preview(w.id,draft);assert.equal(c.beforeText,text);assert.equal(c.beforeHash,sha(text));assert.equal(c.afterHash,sha(c.afterText));assert.match(c.afterText,/"name": "after"/);assert.ok(c.afterText.endsWith('\n'));
  const approved=s.approve(c.id,confirmation(c.payloadHash));assert.equal(approved.status,'approved');
  const execute=confirmation(c.payloadHash),r=await s.execute(c.id,execute);assert.equal(r.status,'failed');assert.equal(r.applied,true);assert.deepEqual(r.tests.map(v=>v.passed),[false,true,true]);
  assert.equal(s.download(w.id).bytes.toString(),c.afterText);assert.equal(s.downloadBaseline(w.id).bytes.toString(),text);
  assert.deepEqual(await s.execute(c.id,execute),r);await assert.rejects(()=>s.execute(c.id,confirmation(c.payloadHash)),/REPAIR_ALREADY_EXECUTED/);
  await assert.rejects(()=>s.execute(c.id,{...execute,payloadHash:'0'.repeat(64)}),/REPAIR_IDEMPOTENCY_CONFLICT/);
  const request=rollbackInput(c.afterHash),back=await s.rollback(r.id,request);assert.equal(back.status,'passed');assert.equal(back.applied,true);assert.equal(back.rollbackOf,r.id);assert.equal(back.afterHash,sha(text));
  assert.deepEqual(await s.rollback(r.id,request),back);assert.equal(s.download(w.id).bytes.toString(),text);assert.equal(s.state(f.proposal.id).workspaces[0].revision,3);
  await assert.rejects(()=>s.rollback(r.id,rollbackInput(c.afterHash)),/REPAIR_ROLLBACK_UNAVAILABLE/);
  assert.equal(s.state(f.proposal.id).runs.find(item=>item.id===r.id)?.tests[0].passed,false);
 }finally{await f.close();}
});

test('zero assertions are rejected by service and user feedback changes do not lock out historical rollback',async()=>{
 const f=fixture();try{
  const s=f.service().service,w=await s.create(createInput(f.proposal));
  await assert.rejects(()=>s.preview(w.id,{...previewInput(w.revision),assertions:[]}),/REPAIR_INPUT_INVALID/);
  const c=await s.preview(w.id,previewInput(w.revision));s.approve(c.id,confirmation(c.payloadHash));
  const r=await s.execute(c.id,confirmation(c.payloadHash));assert.equal(r.status,'passed');
  f.proposal.decisionRevision++;f.proposal.verification={result:'failed',version:'manual-v2',notes:'用户记录失败',at:new Date().toISOString(),source:'user-recorded'};
  f.ticket.status='withdrawn';f.ticket.revision++;
  const restored=await s.rollback(r.id,rollbackInput(c.afterHash));assert.equal(restored.status,'passed');assert.equal(s.download(w.id).bytes.toString(),text);
  await assert.rejects(()=>s.preview(w.id,previewInput(3)),/REPAIR_CHANGED/);
 }finally{await f.close();}
});

test('approval, expiration, changing proposal and authorization are rechecked',async()=>{
 const f=fixture();try{
  let release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const {service:s}=f.service({beforeCommit:async()=>{entered();await gate;}}),w=await s.create(createInput(f.proposal));
  const c=await s.preview(w.id,previewInput(w.revision));f.deny();assert.throws(()=>s.approve(c.id,confirmation(c.payloadHash)),/REPAIR_FORBIDDEN/);f.allow();s.approve(c.id,confirmation(c.payloadHash));
  const pending=s.execute(c.id,confirmation(c.payloadHash));await started;f.proposal.decision='rejected';release();
  const r=await pending;assert.equal(r.status,'failed');assert.equal(r.applied,false);assert.equal(r.error,'REPAIR_CHANGED');assert.equal(s.download(w.id).bytes.toString(),text);
  f.proposal.decision='approved';const fresh=await s.preview(w.id,previewInput(w.revision));f.advance(10*60*1000);assert.throws(()=>s.approve(fresh.id,confirmation(fresh.payloadHash)),/REPAIR_EXPIRED/);
  const second=await s.preview(w.id,previewInput(w.revision));s.approve(second.id,confirmation(second.payloadHash));f.deny();await assert.rejects(()=>s.execute(second.id,confirmation(second.payloadHash)),/REPAIR_FORBIDDEN/);
 }finally{await f.close();}
});

test('authorization is rechecked after waiting, before any file write',async()=>{
 const f=fixture();try{
  let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const s=f.service({beforeCommit:async()=>{entered();await gate;}}).service,w=await s.create(createInput(f.proposal));
  const c=await s.preview(w.id,previewInput(w.revision));s.approve(c.id,confirmation(c.payloadHash));
  const pending=s.execute(c.id,confirmation(c.payloadHash));await started;f.deny();release();
  const r=await pending;assert.equal(r.status,'failed');assert.equal(r.error,'REPAIR_FORBIDDEN');assert.equal(r.applied,false);assert.equal(s.download(w.id).bytes.toString(),text);
 }finally{await f.close();}
});

test('cancel before commit guarantees no write; competing contracts are fenced across store instances',async()=>{
 const f=fixture();try{
  let release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const a=f.service({beforeCommit:async()=>{entered();await gate;}}).service,b=f.service().service,w=await a.create(createInput(f.proposal));
  const first=await a.preview(w.id,previewInput(w.revision)),second=await b.preview(w.id,previewInput(w.revision));
  a.approve(first.id,confirmation(first.payloadHash));b.approve(second.id,confirmation(second.payloadHash));
  const request=confirmation(first.payloadHash),pending=a.execute(first.id,request);await started;
  const pendingRun=await b.execute(first.id,request);assert.equal(pendingRun.status,'preparing');
  await assert.rejects(()=>b.execute(first.id,confirmation(first.payloadHash)),/REPAIR_ALREADY_EXECUTED/);
  await assert.rejects(()=>b.execute(second.id,confirmation(second.payloadHash)),/REPAIR_BUSY/);
  assert.equal(b.stop(pendingRun.id).status,'cancelled');release();const cancelled=await pending;
  assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.applied,false);assert.equal(a.download(w.id).bytes.toString(),text);
  const completed=await b.execute(second.id,confirmation(second.payloadHash));assert.equal(completed.status,'passed');
  await assert.rejects(()=>a.execute(first.id,confirmation(first.payloadHash)),/REPAIR_ALREADY_EXECUTED/);
 }finally{await f.close();}
});

test('after-write uncertainty is durable, visible, downloadable, and never retransmitted after restart',async()=>{
 const f=fixture();try{
  let writes=0;const original=f.service({afterWrite:async()=>{writes++;throw Error('injected failure');}}),s=original.service;
  const w=await s.create(createInput(f.proposal)),c=await s.preview(w.id,previewInput(w.revision));s.approve(c.id,confirmation(c.payloadHash));
  const request=confirmation(c.payloadHash),r=await s.execute(c.id,request);assert.equal(r.status,'unknown');assert.equal(r.applied,null);assert.equal(writes,1);
  assert.equal(s.download(w.id).bytes.toString(),c.afterText);assert.equal(s.state(f.proposal.id).workspaces[0].status,'unknown');
  f.active.delete(original.sessionId);const restarted=f.service(),other=restarted.service;
  assert.equal((await other.execute(c.id,request)).status,'unknown');assert.equal(writes,1);
  await assert.rejects(()=>other.execute(c.id,confirmation(c.payloadHash)),/REPAIR_ALREADY_EXECUTED/);
  await assert.rejects(()=>other.preview(w.id,previewInput(w.revision)),/REPAIR_BUSY/);
  await assert.rejects(()=>other.rollback(r.id,rollbackInput(c.afterHash)),/REPAIR_BUSY/);
  assert.equal(other.download(w.id).bytes.toString(),c.afterText);assert.equal(other.downloadBaseline(w.id).bytes.toString(),text);
 }finally{await f.close();}
});

test('dead-session preparation is marked UNKNOWN, with no automatic write',async()=>{
 const f=fixture();let release!:()=>void;try{
  let entered!:()=>void;const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const old=f.service({beforeCommit:async()=>{entered();await gate;}}),s=old.service,w=await s.create(createInput(f.proposal)),c=await s.preview(w.id,previewInput(w.revision));
  s.approve(c.id,confirmation(c.payloadHash));const pending=s.execute(c.id,confirmation(c.payloadHash));await started;
  f.active.delete(old.sessionId);const fresh=f.service().service;assert.equal(fresh.state(f.proposal.id).runs[0].status,'unknown');
  release();assert.equal((await pending).status,'unknown');assert.equal(fresh.download(w.id).bytes.toString(),text);
 }finally{release?.();await f.close();}
});

test('a writing run cannot be cancelled or revoked, and a rollback cannot overwrite a later same-hash revision',async()=>{
 const f=fixture();try{
  let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);let hold=true;
  const s=f.service({afterWrite:async()=>{if(hold){entered();await gate;}}}).service,w=await s.create(createInput(f.proposal));
  const c=await s.preview(w.id,previewInput(w.revision));s.approve(c.id,confirmation(c.payloadHash));const pending=s.execute(c.id,confirmation(c.payloadHash));await started;
  const during=s.state(f.proposal.id),writing=during.runs[0];assert.equal(writing.status,'writing');assert.equal(during.workspaces[0].fileError,undefined);assert.equal(s.stop(writing.id).status,'writing');assert.throws(()=>s.revoke(c.id),/REPAIR_TOO_LATE/);
  hold=false;release();const first=await pending;assert.equal(first.status,'passed');
  const next=await s.preview(w.id,{operationId:randomUUID(),revision:2,operations:[{pointer:'/name',value:'after'}],assertions:[{pointer:'/name',kind:'equals',expected:'after'}]});
  assert.equal(next.beforeHash,next.afterHash);s.approve(next.id,confirmation(next.payloadHash));const same=await s.execute(next.id,confirmation(next.payloadHash));assert.equal(same.status,'passed');
  await assert.rejects(()=>s.rollback(first.id,rollbackInput(first.afterHash)),/REPAIR_ROLLBACK_UNAVAILABLE/);
  assert.equal((await s.rollback(same.id,rollbackInput(same.afterHash))).status,'passed');
  await assert.rejects(()=>s.rollback(same.id,rollbackInput(same.afterHash)),/REPAIR_ROLLBACK_UNAVAILABLE/);
 }finally{await f.close();}
});

test('paths, noncanonical pointers, dangerous segments, malformed bytes and commands are rejected',async()=>{
 const f=fixture();try{
  const {service:s}=f.service(),input=createInput(f.proposal);
  for(const filename of ['../sample.json','C:sample.json','dir\\sample.json','CON.json','vault.json','credentials.json'])await assert.rejects(()=>s.create({...input,operationId:randomUUID(),filename}),/REPAIR_FILENAME_INVALID/);
  for(const invalid of ['%%%','YQ','/w=='])await assert.rejects(()=>s.create({...input,operationId:randomUUID(),contentBase64:invalid,sourceHash:sha(Buffer.from(invalid,'base64'))}),/REPAIR_CONTENT_INVALID/);
  await assert.rejects(()=>s.create({...input,operationId:randomUUID(),sourceHash:'0'.repeat(64)}),/REPAIR_SOURCE_CHANGED/);
  await assert.rejects(()=>s.create({...input,operationId:randomUUID(),path:'C:\\user.json'}),/REPAIR_INPUT_INVALID/);
  const w=await s.create(input);
  for(const pointer of ['name','/arr/00','/arr/-','/constructor','/__proto__/x','/a~2b','/missing'])await assert.rejects(()=>s.preview(w.id,{...previewInput(w.revision),operations:[{pointer,value:'x'}]}),/REPAIR_POINTER_INVALID/);
  await assert.rejects(()=>s.preview(w.id,{...previewInput(w.revision),command:'echo unsafe'}),/REPAIR_INPUT_INVALID/);
  const original=await s.preview(w.id,previewInput(w.revision));assert.match(original.afterText,/"~key": "fixed"/);
 }finally{await f.close();}
});

test('actual artifact hard links and symbolic links are refused',async(t)=>{
 const f=fixture();try{
  const {service:s}=f.service(),w=await s.create(createInput(f.proposal)),dir=join(f.dataDir,w.id),current=join(dir,'current.enc'),baseline=join(dir,'baseline.enc'),outside=join(f.dir,'other.enc');
  unlinkSync(current);writeFileSync(outside,'test');linkSync(outside,current);assert.throws(()=>s.download(w.id),/REPAIR_FILE_UNSAFE/);assert.equal(s.state(f.proposal.id).workspaces[0].fileError,'REPAIR_FILE_UNSAFE');unlinkSync(current);
  try{symlinkSync(baseline,current,'file');}catch(e){if(['EPERM','EACCES','ENOSYS'].includes((e as NodeJS.ErrnoException).code??'')){t.diagnostic('File symlink creation unavailable; symlink runtime check could not be exercised.');return;}throw e;}
  assert.throws(()=>s.download(w.id),/REPAIR_FILE_UNSAFE/);
 }finally{await f.close();}
});
