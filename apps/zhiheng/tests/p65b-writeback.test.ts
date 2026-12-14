import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {linkSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApp} from '../server/app';
import {seal,unseal} from '../server/modules/model-gateway/security';
import {createStore} from '../server/storage';
import {originalWritebackService} from '../server/modules/original-writeback';
import {byteHash,nativeFileFactory,NativeWriteError} from '../server/modules/original-writeback/native';
import type {WritebackCandidate} from '../shared/original-writeback';

const base=resolve(fileURLToPath(new URL('../../../work/tasks/duli-p65b-20261108/tmp/',import.meta.url)));
const prod=resolve(fileURLToPath(new URL('../.desktop/writeback-helper/Duli.Writeback.exe',import.meta.url)));
const testing=join(base,'native-test/Duli.Writeback.exe');
const prodHash='d94364c428cfd5af79e43d8703a58446c99475ff07fd1fcbc09688fe7c7256e0';
const testHash='09a5eb852cc269ca86e1e2488e9c8678fa635047ab48dcd1f746ce45ceefe20e';
const large=(letter:string)=>Buffer.from('{"payload":"'+letter.repeat(150000)+'"}\n');
const confirm=(payloadHash:string,operationId=randomUUID(),acknowledgeConflict?:boolean)=>
 ({operationId,payloadHash,acknowledge:true as const,...(acknowledgeConflict===undefined?{}:{acknowledgeConflict})});

function fixture(before=large('A'),after=large('B')) {
 mkdirSync(base,{recursive:true});const dir=resolve(mkdtempSync(join(base,'writeback-service-')));assert.ok(dir.startsWith(base+sep));
 const sources=join(dir,'source'),backupDir=join(dir,'backups');mkdirSync(sources);mkdirSync(backupDir);
 const file=join(sources,'original.json'),db=join(dir,'study.db'),key=randomBytes(32),active=new Set<string>();writeFileSync(file,before);
 let allowed=true,candidateAvailable=true,keyAvailable=true,picked:string|null=file;
 const candidate:WritebackCandidate={workRunId:randomUUID(),workspaceId:randomUUID(),workspaceRevision:1,proposalId:randomUUID(),ticketId:randomUUID(),
  ticketRevision:1,decisionRevision:1,contentHash:'c'.repeat(64),filename:'original.json',sourceHash:byteHash(before),afterHash:byteHash(after),
  afterBase64:after.toString('base64'),validatorVersion:'p65-test'};
 const stores:ReturnType<typeof createStore>[]=[],services:ReturnType<typeof originalWritebackService>[]=[];
 function service(options:{beforeOpen?:()=>Promise<void>;readerAvailable?:()=>boolean;available?:()=>{available:boolean;reason:string};pause?:'after-first-chunk'|'after-flush';beforeCommit?:()=>Promise<void>;afterCommit?:()=>Promise<void>;backup?:string}={}) {
  const store=createStore(db),sessionId=randomUUID();stores.push(store);active.add(sessionId);
  const helperPath=options.pause?testing:prod,expectedHash=options.pause?testHash:prodHash;
  const openFile=nativeFileFactory({helperPath,expectedHash,denyRoots:[],...(options.pause?{testArgs:['--test-pause-'+options.pause],
   onTestPause:(phase:string,terminate:()=>void)=>{assert.equal(phase,options.pause);terminate();}}:{})});
  const s=originalWritebackService(store,key,{sessionId,sessionActive:id=>active.has(id),backupDir:options.backup??backupDir,
   available:options.available??(()=>({available:true,reason:''})),readerAvailable:options.readerAvailable,pickFile:async()=>picked,openFile:async(path,signal)=>{await options.beforeOpen?.();return openFile(path,signal);},keyPersistent:()=>keyAvailable,
   candidate:id=>{if(!candidateAvailable||id!==candidate.workRunId)throw Error('unavailable');return candidate;},
   authorize:()=>{if(!allowed)throw Error('FOUNDER_SESSION_REQUIRED');},beforeCommit:options.beforeCommit,afterCommit:options.afterCommit});
  services.push(s);return {service:s,sessionId,store};
 }
 return {dir,file,db,key,backupDir,before,after,candidate,service,active,
  allow:(v:boolean)=>allowed=v,candidateAvailable:(v:boolean)=>candidateAvailable=v,keyAvailable:(v:boolean)=>keyAvailable=v,pick:(v:string|null)=>picked=v,
  async close(){for(const s of services)await s.close();for(const store of stores)store.close();key.fill(0);assert.ok(resolve(dir).startsWith(base+sep));rmSync(dir,{recursive:true,force:true});}};
}
async function newPreview(s:ReturnType<typeof originalWritebackService>,workRunId:string) {
 const c=await s.preview({workRunId,operationId:randomUUID()});assert.ok(!('cancelled' in c));return c;
}
async function recover(s:ReturnType<typeof originalWritebackService>,id:string) {
 const c=await s.restorePreview(id,{operationId:randomUUID()});assert.ok(!('cancelled' in c));return c;
}

test('real helper: independent backup, exact write, single-use and idempotency',async()=>{
 assert.equal(byteHash(readFileSync(prod)),prodHash);const f=fixture();try{
  const s=f.service().service,c=await newPreview(s,f.candidate.workRunId);assert.equal(c.beforeHash,byteHash(f.before));assert.equal(c.afterHash,byteHash(f.after));
  await assert.rejects(()=>s.preview({workRunId:f.candidate.workRunId,operationId:randomUUID(),path:f.file}),/WRITEBACK_INPUT_INVALID/);
  const request=confirm(c.payloadHash),op=await s.execute(c.id,request);assert.equal(op.id,request.operationId);assert.equal(op.status,'succeeded');assert.equal(op.applied,true);
  assert.deepEqual(readFileSync(f.file),f.after);assert.deepEqual(s.downloadBackup(op.id).bytes,f.before);
  const ciphertext=readFileSync(join(f.backupDir,op.id,'before.enc'),'utf8');assert.ok(!ciphertext.includes('payload'));assert.ok(!ciphertext.includes(f.before.toString('base64')));
  for(const databaseFile of [join(f.dir,'study.db'),join(f.dir,'study.db-wal')]) {
   const database=readFileSync(databaseFile);assert.equal(database.includes(Buffer.from(f.file)),false);assert.equal(database.includes(Buffer.from(f.before.toString('base64'))),false);
  }
  assert.deepEqual(await s.execute(c.id,request),op);await assert.rejects(()=>s.execute(c.id,confirm(c.payloadHash)),/WRITEBACK_ALREADY_EXECUTED/);
  await assert.rejects(()=>s.execute(c.id,{...request,payloadHash:'0'.repeat(64)}),/WRITEBACK_IDEMPOTENCY_CONFLICT/);
  assert.equal(s.state(f.candidate.workRunId).operations.find(x=>x.id===op.id)?.backupAvailable,true);
 }finally{await f.close();}
});

test('preview rechecks raw bytes and identity; missing backup root blocks before writing',async()=>{
 const f=fixture();try{
  const s=f.service().service,c=await newPreview(s,f.candidate.workRunId);writeFileSync(f.file,'external edit');
  const changed=await s.execute(c.id,confirm(c.payloadHash));assert.equal(changed.status,'failed');assert.equal(changed.error,'WRITEBACK_SOURCE_CHANGED');assert.equal(readFileSync(f.file,'utf8'),'external edit');
  writeFileSync(f.file,f.before);const c2=await newPreview(s,f.candidate.workRunId);unlinkSync(f.file);writeFileSync(f.file,f.before);
  const replaced=await s.execute(c2.id,confirm(c2.payloadHash));assert.equal(replaced.status,'failed');assert.equal(replaced.error,'WRITEBACK_SOURCE_CHANGED');assert.deepEqual(readFileSync(f.file),f.before);
  const s2=f.service({backup:join(f.dir,'missing-root')}).service,c3=await newPreview(s2,f.candidate.workRunId);
  const failed=await s2.execute(c3.id,confirm(c3.payloadHash));assert.equal(failed.status,'failed');assert.equal(failed.error,'WRITEBACK_BACKUP_UNAVAILABLE');assert.equal(failed.applied,false);assert.deepEqual(readFileSync(f.file),f.before);
 }finally{await f.close();}
});

test('authorization, revocation and stop are checked after backup before any commit',async()=>{
 const f=fixture();let release!:()=>void;try{
  let entered!:()=>void;const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const s=f.service({beforeCommit:async()=>{entered();await gate;}}).service,c=await newPreview(s,f.candidate.workRunId),request=confirm(c.payloadHash),pending=s.execute(c.id,request);
  await started;f.allow(false);release();const denied=await pending;assert.equal(denied.status,'failed');assert.equal(denied.error,'FOUNDER_SESSION_REQUIRED');assert.equal(denied.applied,false);assert.deepEqual(readFileSync(f.file),f.before);
  f.allow(true);let release2!:()=>void,entered2!:()=>void;const gate2=new Promise<void>(r=>release2=r),started2=new Promise<void>(r=>entered2=r);
  const s2=f.service({beforeCommit:async()=>{entered2();await gate2;}}).service,c2=await newPreview(s2,f.candidate.workRunId),req2=confirm(c2.payloadHash),pending2=s2.execute(c2.id,req2);
  await started2;f.allow(false);const stopResult=s2.stop(req2.operationId);assert.equal(stopResult.status,'cancelled');assert.deepEqual(Object.keys(stopResult).sort(),['applied','id','status']);release2();const stopped=await pending2;assert.equal(stopped.status,'cancelled');assert.equal(stopped.applied,false);assert.deepEqual(readFileSync(f.file),f.before);
  f.allow(true);let release3!:()=>void,entered3!:()=>void;const gate3=new Promise<void>(r=>release3=r),started3=new Promise<void>(r=>entered3=r);
  const s3=f.service({beforeCommit:async()=>{entered3();await gate3;}}).service,c3=await newPreview(s3,f.candidate.workRunId),req3=confirm(c3.payloadHash),pending3=s3.execute(c3.id,req3);
  await started3;f.allow(false);const revokeResult=s3.revoke(c3.id);assert.equal(revokeResult.status,'revoked');assert.deepEqual(Object.keys(revokeResult).sort(),['id','status']);release3();assert.equal((await pending3).status,'cancelled');assert.deepEqual(readFileSync(f.file),f.before);
 }finally{release?.();await f.close();}
});

test('real first-chunk kill remains UNKNOWN, survives restart, CAS rejects later edits and explicit restore uses raw backup',async()=>{
 assert.equal(byteHash(readFileSync(testing)),testHash);const f=fixture();try{
  const old=f.service({pause:'after-first-chunk'}),s=old.service,c=await newPreview(s,f.candidate.workRunId),op=await s.execute(c.id,confirm(c.payloadHash));
  assert.equal(op.status,'unknown');assert.equal(op.applied,null);const partial=readFileSync(f.file);assert.notDeepEqual(partial,f.before);assert.notDeepEqual(partial,f.after);
  assert.equal(partial[100],f.after[100]);assert.equal(partial[70000],f.before[70000]);assert.deepEqual(s.downloadBackup(op.id).bytes,f.before);
  f.active.delete(old.sessionId);const fresh=f.service().service;f.candidateAvailable(false);assert.equal(fresh.state(f.candidate.workRunId).operations.find(x=>x.id===op.id)?.status,'unknown');
  const r1=await recover(fresh,op.id);assert.equal(r1.observation,'diverged');await assert.rejects(()=>fresh.execute(r1.id,confirm(r1.payloadHash)),/WRITEBACK_CONFLICT_ACK_REQUIRED/);
  writeFileSync(f.file,Buffer.from([0xff,0x00,0x0a,0x80]));const changed=await fresh.execute(r1.id,confirm(r1.payloadHash,randomUUID(),true));assert.equal(changed.status,'failed');assert.equal(changed.error,'WRITEBACK_SOURCE_CHANGED');
  const r2=await recover(fresh,op.id);assert.equal(r2.beforeText,null);assert.equal(r2.observation,'diverged');
  const restored=await fresh.execute(r2.id,confirm(r2.payloadHash,randomUUID(),true));assert.equal(restored.status,'succeeded');assert.deepEqual(readFileSync(f.file),f.before);
  assert.deepEqual(fresh.downloadBackup(restored.id).bytes,Buffer.from([0xff,0x00,0x0a,0x80]));assert.equal(fresh.state(f.candidate.workRunId).operations.find(x=>x.id===op.id)?.status,'unknown');
 }finally{await f.close();}
});

test('interrupted restoration retains both backups and another same-group restore succeeds',async()=>{
 const f=fixture();try{
  const kill=f.service({pause:'after-first-chunk'}).service,c=await newPreview(kill,f.candidate.workRunId),first=await kill.execute(c.id,confirm(c.payloadHash));assert.equal(first.status,'unknown');
  const observed=readFileSync(f.file);const r1=await recover(kill,first.id);assert.equal(r1.observation,'diverged');
  const second=await kill.execute(r1.id,confirm(r1.payloadHash,randomUUID(),true));assert.equal(second.status,'unknown');assert.equal(second.groupId,first.groupId);
  assert.deepEqual(kill.downloadBackup(first.id).bytes,f.before);assert.deepEqual(kill.downloadBackup(second.id).bytes,observed);
  const good=f.service().service;f.candidateAvailable(false);const r2=await recover(good,first.id);
  const final=await good.execute(r2.id,confirm(r2.payloadHash,randomUUID(),true));assert.equal(final.status,'succeeded');assert.deepEqual(readFileSync(f.file),f.before);
  const history=good.state(f.candidate.workRunId).operations;assert.equal(history.find(x=>x.id===first.id)?.status,'unknown');assert.equal(history.find(x=>x.id===second.id)?.status,'unknown');
  assert.deepEqual(good.downloadBackup(first.id).bytes,f.before);assert.deepEqual(good.downloadBackup(second.id).bytes,observed);
 }finally{await f.close();}
});

test('availability and key state gate before requesting management authorization',async()=>{
 const f=fixture();try{const s=f.service().service;f.keyAvailable(false);f.allow(false);const state=s.state(f.candidate.workRunId);assert.equal(state.available,false);assert.equal(state.reason,'WRITEBACK_KEY_NOT_PERSISTENT');
  f.keyAvailable(true);assert.throws(()=>s.state(f.candidate.workRunId),/FOUNDER_SESSION_REQUIRED/);
 }finally{await f.close();}
});

test('backup junction and an existing hard-linked backup are refused without modifying either file',async()=>{
 const f=fixture();try{
  const junction=join(f.dir,'backup-junction');symlinkSync(f.backupDir,junction,'junction');const s=f.service({backup:junction}).service;
  const c=await newPreview(s,f.candidate.workRunId),result=await s.execute(c.id,confirm(c.payloadHash));
  assert.equal(result.status,'failed');assert.equal(result.error,'WRITEBACK_BACKUP_UNAVAILABLE');assert.deepEqual(readFileSync(f.file),f.before);
  const normal=f.service().service,c2=await newPreview(normal,f.candidate.workRunId),request=confirm(c2.payloadHash);
  const planted=join(f.backupDir,request.operationId);mkdirSync(planted);const other=join(f.dir,'other.enc');writeFileSync(other,'do-not-touch');linkSync(other,join(planted,'before.enc'));
  const blocked=await normal.execute(c2.id,request);assert.equal(blocked.status,'failed');assert.equal(blocked.error,'WRITEBACK_BACKUP_UNAVAILABLE');
  assert.equal(readFileSync(other,'utf8'),'do-not-touch');assert.deepEqual(readFileSync(f.file),f.before);
 }finally{await f.close();}
});

test('failed recovery restores the prior UNKNOWN claim; a different apply cannot steal it',async()=>{
 const f=fixture();try{
  const killer=f.service({pause:'after-first-chunk'}).service,c=await newPreview(killer,f.candidate.workRunId),first=await killer.execute(c.id,confirm(c.payloadHash));assert.equal(first.status,'unknown');
  const partial=readFileSync(f.file);f.candidate.sourceHash=byteHash(partial);
  const normal=f.service().service,another=await newPreview(normal,f.candidate.workRunId);
  await assert.rejects(()=>normal.execute(another.id,confirm(another.payloadHash)),/WRITEBACK_BUSY/);
  const restoration=await recover(normal,first.id),request=confirm(restoration.payloadHash,randomUUID(),true);mkdirSync(join(f.backupDir,request.operationId));
  const failed=await normal.execute(restoration.id,request);assert.equal(failed.status,'failed');assert.equal(failed.error,'WRITEBACK_BACKUP_UNAVAILABLE');
  await assert.rejects(()=>normal.execute(another.id,confirm(another.payloadHash)),/WRITEBACK_BUSY/);
  const retry=await recover(normal,first.id),success=await normal.execute(retry.id,confirm(retry.payloadHash,randomUUID(),true));assert.equal(success.status,'succeeded');
  assert.deepEqual(readFileSync(f.file),f.before);assert.equal(normal.state(f.candidate.workRunId).operations.find(o=>o.id===first.id)?.status,'unknown');
 }finally{await f.close();}
});

test('dead preparation is known not dispatched, preserves backup and releases its own claim',async()=>{
 const f=fixture();let release!:()=>void;try{
  let entered!:()=>void;const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const old=f.service({beforeCommit:async()=>{entered();await gate;}}),c=await newPreview(old.service,f.candidate.workRunId),request=confirm(c.payloadHash),pending=old.service.execute(c.id,request);
  await started;f.active.delete(old.sessionId);const fresh=f.service().service;assert.equal(fresh.state(f.candidate.workRunId).operations.find(o=>o.id===request.operationId)?.status,'failed');
  release();assert.equal((await pending).status,'failed');assert.deepEqual(readFileSync(f.file),f.before);assert.deepEqual(fresh.downloadBackup(request.operationId).bytes,f.before);
 }finally{release?.();await f.close();}
});

test('writing cannot be stopped or revoked; a post-receipt failure remains UNKNOWN',async()=>{
 const f=fixture();let release!:()=>void;try{
  let entered!:()=>void;const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const s=f.service({afterCommit:async()=>{entered();await gate;throw new NativeWriteError('WRITEBACK_INJECTED',true);}}).service,c=await newPreview(s,f.candidate.workRunId),request=confirm(c.payloadHash),pending=s.execute(c.id,request);
  await started;assert.equal(s.stop(request.operationId).status,'writing');assert.throws(()=>s.revoke(c.id),/WRITEBACK_TOO_LATE/);release();
  const uncertain=await pending;assert.equal(uncertain.status,'unknown');assert.equal(uncertain.applied,null);assert.deepEqual(readFileSync(f.file),f.after);assert.deepEqual(s.downloadBackup(uncertain.id).bytes,f.before);
 }finally{release?.();await f.close();}
});

test('actual lock proof expiry before dispatch fails safely, after receipt remains UNKNOWN',async()=>{
 const before=fixture(),after=fixture();try{
  const delay=()=>new Promise<void>(resolve=>setTimeout(resolve,25100));
  const a=before.service({beforeCommit:delay}).service,b=after.service({afterCommit:delay}).service;
  const [ca,cb]=await Promise.all([newPreview(a,before.candidate.workRunId),newPreview(b,after.candidate.workRunId)]);
  const [pre,post]=await Promise.all([a.execute(ca.id,confirm(ca.payloadHash)),b.execute(cb.id,confirm(cb.payloadHash))]);
  assert.equal(pre.status,'failed');assert.equal(pre.error,'WRITEBACK_LOCK_UNCONFIRMED');assert.equal(pre.applied,false);assert.deepEqual(readFileSync(before.file),before.before);
  assert.equal(post.status,'unknown');assert.equal(post.error,'WRITEBACK_LOCK_UNCONFIRMED');assert.equal(post.applied,null);assert.deepEqual(readFileSync(after.file),after.after);
  assert.deepEqual(b.downloadBackup(post.id).bytes,after.before);
 }finally{await before.close();await after.close();}
});

test('dead reservation before backup releases the unused claim without requiring a nonexistent backup',async()=>{
 const f=fixture();let release!:()=>void;try{
  let hold=false,entered!:()=>void;const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const old=f.service({beforeOpen:async()=>{if(hold){entered();await gate;throw new NativeWriteError('WRITEBACK_PARENT_ENDED',true);}}}),c=await newPreview(old.service,f.candidate.workRunId);
  hold=true;const request=confirm(c.payloadHash),pending=old.service.execute(c.id,request);await started;f.active.delete(old.sessionId);
  const fresh=f.service().service,orphan=fresh.state(f.candidate.workRunId).operations.find(o=>o.id===request.operationId)!;
  assert.equal(orphan.status,'failed');assert.equal(orphan.applied,false);assert.equal(orphan.backupAvailable,false);assert.deepEqual(readFileSync(f.file),f.before);
  release();assert.equal((await pending).status,'failed');const next=await newPreview(fresh,f.candidate.workRunId);assert.equal((await fresh.execute(next.id,confirm(next.payloadHash))).status,'succeeded');
 }finally{release?.();await f.close();}
});

test('desktop instance ownership ignores recycled legacy PID; ordinary Web cannot export original backups',async()=>{
 const f=fixture(Buffer.from('{"value":1}'),Buffer.from('{"value":2}'));try{
  const old=f.service(),c=await newPreview(old.service,f.candidate.workRunId),op=await old.service.execute(c.id,confirm(c.payloadHash));
  const web=await createApp({dataPath:f.db,vaultKey:f.key,port:4318});try{const denied=await web.inject({url:'/api/original-writeback/operations/'+op.id+'/backup',headers:{host:'127.0.0.1:4318'}});assert.equal(denied.json().error,'WRITEBACK_UNAVAILABLE');assert.ok(!denied.body.includes('contentBase64'));}finally{await web.close();}
  const rows=old.store.scope<any>('p65b.private.runs'),envelope=rows.get(op.id)!,record=JSON.parse(unseal(envelope.encrypted,f.key,'p65b.private.runs:'+op.id));record.status='writing';record.applied=null;delete record.finishedAt;rows.put(op.id,{id:op.id,encrypted:seal(JSON.stringify(record),f.key,'p65b.private.runs:'+op.id)});
  const claim={id:record.claimId,operationId:op.id,groupId:record.groupId};old.store.scope<any>('p65b.private.claims').put(claim.id,{id:claim.id,encrypted:seal(JSON.stringify(claim),f.key,'p65b.private.claims:'+claim.id)});
  old.store.scope<any>('model_gateway.instances').put(old.sessionId,{id:old.sessionId,pid:process.pid,active:true});
  const desktop=await createApp({dataPath:f.db,vaultKey:f.key,port:4318,desktopToken:'synthetic-owner',originalWriteback:{exclusiveDesktopOwner:true,helperPath:prod,helperHash:prodHash,backupDir:f.backupDir,denyRoots:[],available:()=>true,keyPersistent:()=>true,pickFile:async()=>f.file}});
  try{const result=await desktop.inject({url:'/api/original-writeback/state?workRunId='+f.candidate.workRunId,headers:{host:'127.0.0.1:4318','x-desktop-session':'synthetic-owner'}});assert.equal(result.statusCode,200,result.body);assert.equal(result.json().operations.find((o:any)=>o.id===op.id).status,'unknown');assert.equal(old.store.scope<any>('model_gateway.instances').get(old.sessionId).pid,process.pid);assert.deepEqual(readFileSync(f.file),f.after);}finally{await desktop.close();}
 }finally{await f.close();}
});

test('desktop reader can export validated history when the helper is unavailable, but still requires management authority',async()=>{
 const f=fixture(Buffer.from('{"value":1}'),Buffer.from('{"value":2}'));try{
  let supported=true;const s=f.service({available:()=>({available:supported,reason:'helper missing'}),readerAvailable:()=>true}).service,c=await newPreview(s,f.candidate.workRunId),op=await s.execute(c.id,confirm(c.payloadHash));supported=false;
  const state=s.state(f.candidate.workRunId);assert.equal(state.available,false);assert.equal(state.operations[0].backupAvailable,true);assert.deepEqual(s.downloadBackup(op.id).bytes,f.before);
  f.allow(false);assert.throws(()=>s.state(f.candidate.workRunId),/FOUNDER_SESSION_REQUIRED/);assert.throws(()=>s.downloadBackup(op.id),/FOUNDER_SESSION_REQUIRED/);
 }finally{await f.close();}
});
