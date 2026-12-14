import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';
import {TextDecoder} from 'node:util';
import {z} from 'zod';
import type {createStore} from '../../storage';
import {fingerprint} from '../harness/protocol';
import {seal,unseal} from '../model-gateway/security';
import type {FileIdentity,FileParent,OriginalContract,OriginalOperation,OriginalState,WritebackCandidate} from '../../../shared/original-writeback';
import {createBackup,readBackup} from './backups';
import {byteHash,NativeWriteError,type NativeFileFactory,type NativeFileSession,type NativeSnapshot} from './native';

export const writebackMessages:Record<string,string>={
 WRITEBACK_NATIVE_ACCESS:'无法排他打开原件，请关闭占用文件的程序后重新选择。',
 WRITEBACK_NATIVE_PATH:'路径不在支持范围，请选择普通本机JSON；系统、敏感或应用目录不能写回。',
 WRITEBACK_NATIVE_VOLUME:'当前只支持本机固定NTFS卷上的普通JSON文件。',
 WRITEBACK_NATIVE_ATTRIBUTES:'文件或目录含链接、压缩、离线等未支持属性，已拒绝处理。',
 WRITEBACK_NATIVE_IDENTITY:'文件或父目录身份不匹配，请重新核对。',
 WRITEBACK_NATIVE_HASH:'原件内容或输出摘要不匹配，请重新预览。',
 WRITEBACK_NATIVE_SIZE:'原件超过支持的256 KiB范围。',
 WRITEBACK_NATIVE_TIMEOUT:'原生文件核对已超时，是否发生写入请查看操作记录。',
 WRITEBACK_HELPER_CHANGED:'随包原生助手校验失败，请使用完整应用包。',
 WRITEBACK_LOCK_UNCONFIRMED:'无法继续确认原件锁，结果以操作记录为准，不自动重试。',
 WRITEBACK_PREPARATION_ENDED:'上次会话在提交前结束，本次没有写入原件。',
 WRITEBACK_INPUT_INVALID:'原件写回请求无效。',WRITEBACK_NOT_FOUND:'找不到写回合同或运行记录。',
 WRITEBACK_FORBIDDEN:'需要当前本机管理授权。',WRITEBACK_UNAVAILABLE:'原件写回当前不可用。',
 WRITEBACK_KEY_NOT_PERSISTENT:'加密密钥无法持久保存，不能写回原件。',WRITEBACK_DURABILITY:'本机记录库未启用 WAL 与 FULL 同步。',
 WRITEBACK_CANDIDATE_UNAVAILABLE:'工作副本或通过的修复结果不可用。',WRITEBACK_CANDIDATE_CHANGED:'工作副本或修复提案已变化，请重新预览。',
 WRITEBACK_SOURCE_CHANGED:'原件内容、路径或文件身份已变化，请重新选择并预览。',WRITEBACK_RECOVERY_CHANGED:'选择的文件与备份原件身份不一致。',
 WRITEBACK_CONFLICT_ACK_REQUIRED:'原件与历史前后版本均不同，须明确同意按当前观察版本恢复。',
 WRITEBACK_IDEMPOTENCY_CONFLICT:'此操作标识已用于不同请求。',WRITEBACK_ALREADY_EXECUTED:'合同已有执行记录，不能再次执行。',
 WRITEBACK_BUSY:'该原件已有运行或未知结果，需先处理已有记录。',WRITEBACK_EXPIRED:'写回预览已过期，请重新预览。',
 WRITEBACK_SESSION_CHANGED:'写回合同不属于当前有效会话。',WRITEBACK_CHANGED:'写回合同或文件状态已变化。',
 WRITEBACK_CANCELLED:'写回在提交前已取消。',WRITEBACK_TOO_LATE:'写入已开始，不能声称已经取消。',
 WRITEBACK_BACKUP_UNAVAILABLE:'独立备份不可用或校验失败，不会开始写入。',WRITEBACK_RECORD_UNREADABLE:'加密写回记录不可读取，已停止操作。',
 WRITEBACK_SESSION_ENDED:'先前会话已结束，结果保持未知。',WRITEBACK_OPERATION_FAILED:'写回未完成，请查看状态与独立备份。',
 WRITEBACK_CLOSED:'写回服务已关闭。',WRITEBACK_RECEIPT_INVALID:'原生写回回执不匹配，结果保持未知。',
};

type Ports={readerAvailable?:()=>boolean;sessionId:string;sessionActive:(id:string)=>boolean;backupDir:string;available:()=>{available:boolean;reason:string};
 pickFile:()=>Promise<string|null>;openFile:NativeFileFactory;keyPersistent:()=>boolean;candidate:(workRunId:string)=>WritebackCandidate;
 authorize:(target?:string)=>void;now?:()=>number;beforeCommit?:()=>Promise<void>;afterCommit?:()=>Promise<void>};
type Envelope={id:string;encrypted:string};
type Contract=OriginalContract&{ownerSession:string;parents:FileParent[];candidate?:WritebackCandidate;groupId?:string};
type Operation=OriginalOperation&{ownerSession:string;parents:FileParent[];beforeSize:number;requestHash:string;claimId:string};
type Claim={id:string;operationId:string;groupId:string;previous?:Claim};
type Receipt={id:string;hash:string;kind:'preview'|'restore-preview'|'execute';targetId:string};
type Running={controller:AbortController;task:Promise<OriginalOperation>;session?:NativeFileSession};
const uuid=z.string().uuid(),hash=z.string().regex(/^[a-f0-9]{64}$/);
const previewSchema=z.strictObject({workRunId:uuid,operationId:uuid});
const restoreSchema=z.strictObject({operationId:uuid});
const executeSchema=z.strictObject({operationId:uuid,payloadHash:hash,acknowledge:z.literal(true),acknowledgeConflict:z.boolean().optional()});
const candidateSchema=z.strictObject({workRunId:uuid,workspaceId:uuid,workspaceRevision:z.number().int().nonnegative(),proposalId:uuid,ticketId:uuid,
 ticketRevision:z.number().int().nonnegative(),decisionRevision:z.number().int().nonnegative(),contentHash:hash,filename:z.string().min(1).max(4096),
 sourceHash:hash,afterHash:hash,afterBase64:z.string().max(349528),validatorVersion:z.string().min(1).max(256)});
const identitySchema=z.strictObject({volumeSerialNumber:z.string().regex(/^[a-f0-9]{16}$/),fileId:z.string().regex(/^[a-f0-9]{32}$/)});
const snapshotSchema=z.strictObject({path:z.string().min(3).max(4096),identity:identitySchema,
 parents:z.array(z.strictObject({path:z.string().min(3).max(4096),identity:identitySchema})).min(1).max(128),
 sha256:hash,contentBase64:z.string().max(349528),size:z.number().int().min(0).max(262144)});
const parse=<T>(schema:z.ZodType<T>,raw:unknown):T=>{const r=schema.safeParse(raw);if(!r.success)throw Error('WRITEBACK_INPUT_INVALID');return r.data;};
const errorCode=(error:unknown)=>{const code=error instanceof Error?error.message:'';return code==='FOUNDER_SESSION_REQUIRED'||/^WRITEBACK_[A-Z0-9_]{1,110}$/.test(code)?code:'WRITEBACK_OPERATION_FAILED';};
const bytes=(value:string)=>{const b=Buffer.from(value,'base64');if(b.length>262144||b.toString('base64')!==value)throw Error('WRITEBACK_CHANGED');return b;};
const text=(value:Buffer)=>{try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(value);}catch{return null;}};
const sameIdentity=(a:FileIdentity,b:FileIdentity)=>a.volumeSerialNumber===b.volumeSerialNumber&&a.fileId===b.fileId;
const samePath=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
const sameParents=(a:FileParent[],b:FileParent[])=>a.length===b.length&&a.every((p,i)=>samePath(p.path,b[i].path)&&sameIdentity(p.identity,b[i].identity));
const claimKey=(identity:FileIdentity)=>byteHash(Buffer.from(identity.volumeSerialNumber+':'+identity.fileId,'ascii'));

export function originalWritebackService(store:ReturnType<typeof createStore>,key:Buffer,ports:Ports) {
 let closed=false;const active=new Map<string,Running>(),pending=new Map<string,Promise<OriginalContract|{cancelled:true}>>(),previewControllers=new Set<AbortController>();
 const time=()=>ports.now?.()??Date.now(),date=()=>new Date(time()).toISOString();
 function secure<T extends {id:string}>(namespace:string) {
  const repo=store.scope<Envelope>(namespace);
  const decode=(row:Envelope):T=>{try{return JSON.parse(unseal(row.encrypted,key,namespace+':'+row.id)) as T;}catch{throw Error('WRITEBACK_RECORD_UNREADABLE');}};
  return {get:(id:string)=>{const row=repo.get(id);return row?decode(row):undefined;},all:()=>repo.all().map(decode),
   put:(value:T)=>repo.put(value.id,{id:value.id,encrypted:seal(JSON.stringify(value),key,namespace+':'+value.id)}),remove:(id:string)=>repo.remove(id)};
 }
 const contracts=secure<Contract>('p65b.private.contracts'),operations=secure<Operation>('p65b.private.runs'),
  claims=secure<Claim>('p65b.private.claims'),receipts=secure<Receipt>('p65b.private.receipts');
 const assertOpen=()=>{if(closed)throw Error('WRITEBACK_CLOSED');};
 const authorize=(target?:string)=>{try{ports.authorize(target);}catch(error){if(error instanceof Error&&error.message==='FOUNDER_SESSION_REQUIRED')throw error;throw Error('WRITEBACK_FORBIDDEN');}};
 const durability=()=>{const d=store.durability();if(d.journalMode.toLowerCase()!=='wal'||d.synchronous<2)throw Error('WRITEBACK_DURABILITY');};
 const available=()=>{const a=ports.available();if(!a.available)throw Error('WRITEBACK_UNAVAILABLE');if(!ports.keyPersistent())throw Error('WRITEBACK_KEY_NOT_PERSISTENT');durability();};
 const validSession=()=>{if(!ports.sessionActive(ports.sessionId))throw Error('WRITEBACK_SESSION_CHANGED');};
 const contract=(id:string)=>{const x=contracts.get(parse(uuid,id));if(!x)throw Error('WRITEBACK_NOT_FOUND');return x;};
 const operation=(id:string)=>{const x=operations.get(parse(uuid,id));if(!x)throw Error('WRITEBACK_NOT_FOUND');return x;};
 function candidate(id:string):WritebackCandidate {
  let value:WritebackCandidate;try{value=parse(candidateSchema,ports.candidate(id));}catch{throw Error('WRITEBACK_CANDIDATE_UNAVAILABLE');}
  try{if(value.workRunId!==id||byteHash(bytes(value.afterBase64))!==value.afterHash)throw Error();}
  catch{throw Error('WRITEBACK_CANDIDATE_UNAVAILABLE');}
  return value;
 }
 function snap(raw:NativeSnapshot):NativeSnapshot {
  let value:NativeSnapshot;try{value=parse(snapshotSchema,raw);const b=bytes(value.contentBase64);if(b.length!==value.size||byteHash(b)!==value.sha256)throw Error();}
  catch{throw Error('WRITEBACK_CHANGED');}return value;
 }
 const publicContract=({ownerSession:_,parents:__,candidate:___,groupId:____,...value}:Contract):OriginalContract=>value;
 function publicOperation({ownerSession:_,parents:__,beforeSize,requestHash:___,claimId:____,...value}:Operation):OriginalOperation {
  let backupAvailable=false;try{readBackup(ports.backupDir,value.id,key,value.beforeHash,beforeSize);backupAvailable=true;}catch{}
  return {...value,backupAvailable};
 }
 function receipt(id:string,requestHash:string,kind:Receipt['kind']) {
  const r=receipts.get(id);if(r&&(r.hash!==requestHash||r.kind!==kind))throw Error('WRITEBACK_IDEMPOTENCY_CONFLICT');return r;
 }
 function sweep() {
  for(const op of operations.all())if((op.status==='preparing'||op.status==='writing')&&!ports.sessionActive(op.ownerSession)){
   if(op.status==='preparing'){operations.put({...op,status:'failed',applied:false,error:'WRITEBACK_PREPARATION_ENDED',finishedAt:date()});releaseClaim(op);}
   else operations.put({...op,status:'unknown',applied:null,error:'WRITEBACK_SESSION_ENDED',finishedAt:date()});
  }
 }
 function releaseClaim(op:Operation) {
  const current=claims.get(op.claimId);if(current?.operationId!==op.id)return;
  if(current.previous)claims.put(current.previous);else claims.remove(op.claimId);
 }
 function readOriginalBackup(op:Operation) {return readBackup(ports.backupDir,op.id,key,op.beforeHash,op.beforeSize);}
 function checkSnapshot(c:Contract,s:NativeSnapshot) {
  if(!samePath(c.targetPath,s.path)||!sameIdentity(c.identity,s.identity)||!sameParents(c.parents,s.parents)||
   c.beforeHash!==s.sha256||c.beforeBase64!==s.contentBase64||bytes(c.beforeBase64).length!==s.size)throw Error('WRITEBACK_SOURCE_CHANGED');
 }
 function checkContract(c:Contract,status:'preview'|'consumed') {
  validSession();if(c.ownerSession!==ports.sessionId)throw Error('WRITEBACK_SESSION_CHANGED');
  if(time()>=Date.parse(c.expiresAt))throw Error('WRITEBACK_EXPIRED');
  if(c.status!==status)throw Error(c.status==='consumed'?'WRITEBACK_ALREADY_EXECUTED':'WRITEBACK_CHANGED');
  const after=bytes(c.afterBase64),before=bytes(c.beforeBase64);
  if(byteHash(before)!==c.beforeHash||byteHash(after)!==c.afterHash)throw Error('WRITEBACK_CHANGED');
  if(c.mode==='apply'){
   if(!c.candidate||fingerprint(candidate(c.workRunId))!==fingerprint(c.candidate))throw Error('WRITEBACK_CANDIDATE_CHANGED');
  }else {
   if(!c.recoveryOf||!c.groupId)throw Error('WRITEBACK_CHANGED');
   const old=operation(c.recoveryOf),backup=readOriginalBackup(old);
   if(old.groupId!==c.groupId||!samePath(old.targetPath,c.targetPath)||!sameIdentity(old.identity,c.identity)||
    !sameParents(old.parents,c.parents)||!backup.equals(after))throw Error('WRITEBACK_RECOVERY_CHANGED');
  }
 }
 function makeContract(snapshot:NativeSnapshot,workRunId:string,mode:'apply'|'restore',after:Buffer,extra:{candidate?:WritebackCandidate;recoveryOf?:string;groupId?:string;observation?:OriginalContract['observation']}):Contract {
  const before=bytes(snapshot.contentBase64),created=time();
  const material={workRunId,mode,path:snapshot.path,identity:snapshot.identity,parents:snapshot.parents,beforeHash:snapshot.sha256,
   afterHash:byteHash(after),candidate:extra.candidate??null,recoveryOf:extra.recoveryOf??null,groupId:extra.groupId??null,
   observation:extra.observation??null,ownerSession:ports.sessionId,createdAt:created};
  return {id:randomUUID(),workRunId,mode,...(extra.recoveryOf?{recoveryOf:extra.recoveryOf}:{}),targetPath:snapshot.path,
   identity:snapshot.identity,parents:snapshot.parents,beforeHash:snapshot.sha256,afterHash:byteHash(after),beforeText:text(before),afterText:text(after),
   beforeBase64:before.toString('base64'),afterBase64:after.toString('base64'),...(extra.observation?{observation:extra.observation}:{}),
   payloadHash:fingerprint(material),status:'preview',createdAt:new Date(created).toISOString(),expiresAt:new Date(created+600000).toISOString(),
   ownerSession:ports.sessionId,...(extra.candidate?{candidate:extra.candidate}:{}),...(extra.groupId?{groupId:extra.groupId}:{})};
 }
 async function lockedPick(signal:AbortSignal):Promise<NativeFileSession|null> {
  const selected=await ports.pickFile();if(selected===null)return null;
  assertOpen();if(signal.aborted)throw Error('WRITEBACK_CANCELLED');
  if(typeof selected!=='string'||!selected)throw Error('WRITEBACK_INPUT_INVALID');
  const session=await ports.openFile(selected,signal);
  try{if(!samePath(selected,snap(session.snapshot).path))throw Error('WRITEBACK_SOURCE_CHANGED');return session;}
  catch(error){await session.close();throw error;}
 }
 function coalesce(id:string,requestHash:string,kind:Receipt['kind'],create:(signal:AbortSignal)=>Promise<OriginalContract|{cancelled:true}>) {
  const existing=receipt(id,requestHash,kind);if(existing)return Promise.resolve(publicContract(contract(existing.targetId)));
  const inFlight=pending.get(id);if(inFlight)throw Error('WRITEBACK_BUSY');
  const controller=new AbortController();previewControllers.add(controller);
  const task=create(controller.signal).finally(()=>{pending.delete(id);previewControllers.delete(controller);});pending.set(id,task);return task;
 }
 async function preview(raw:unknown):Promise<OriginalContract|{cancelled:true}> {
  assertOpen();const input=parse(previewSchema,raw),requestHash=fingerprint({kind:'preview',input});available();authorize(input.workRunId);validSession();
  const original=candidate(input.workRunId);
  return coalesce(input.operationId,requestHash,'preview',async signal=>{
   const session=await lockedPick(signal);if(!session)return {cancelled:true};
   try{
    assertOpen();authorize(input.workRunId);available();validSession();
    if(fingerprint(candidate(input.workRunId))!==fingerprint(original))throw Error('WRITEBACK_CANDIDATE_CHANGED');
    const snapshot=snap(session.snapshot);if(snapshot.sha256!==original.sourceHash)throw Error('WRITEBACK_SOURCE_CHANGED');
    const value=makeContract(snapshot,input.workRunId,'apply',bytes(original.afterBase64),{candidate:original});
    return store.transaction(()=>{const previous=receipt(input.operationId,requestHash,'preview');if(previous)return publicContract(contract(previous.targetId));
     contracts.put(value);receipts.put({id:input.operationId,hash:requestHash,kind:'preview',targetId:value.id});return publicContract(value);});
   }finally{await session.close();}
  });
 }
 async function restorePreview(id:string,raw:unknown):Promise<OriginalContract|{cancelled:true}> {
  assertOpen();const input=parse(restoreSchema,raw),requestHash=fingerprint({kind:'restore-preview',id,input});
  available();authorize(id);validSession();const old=operation(id),backup=readOriginalBackup(old);
  return coalesce(input.operationId,requestHash,'restore-preview',async signal=>{
   const session=await lockedPick(signal);if(!session)return {cancelled:true};
   try{
    assertOpen();authorize(id);available();validSession();const current=operation(id),snapshot=snap(session.snapshot);
    if(!samePath(current.targetPath,snapshot.path)||!sameIdentity(current.identity,snapshot.identity)||!sameParents(current.parents,snapshot.parents)||
      current.groupId!==old.groupId||!readOriginalBackup(current).equals(backup))throw Error('WRITEBACK_RECOVERY_CHANGED');
    const observation=snapshot.sha256===current.beforeHash?'matches-before':snapshot.sha256===current.afterHash?'matches-after':'diverged';
    const value=makeContract(snapshot,current.workRunId,'restore',backup,{recoveryOf:current.id,groupId:current.groupId,observation});
    return store.transaction(()=>{const previous=receipt(input.operationId,requestHash,'restore-preview');if(previous)return publicContract(contract(previous.targetId));
     contracts.put(value);receipts.put({id:input.operationId,hash:requestHash,kind:'restore-preview',targetId:value.id});return publicContract(value);});
   }finally{await session.close();}
  });
 }
 function finishFailure(id:string,error:unknown,unknown:boolean):OriginalOperation {
  return store.transaction(()=>{const current=operation(id);if(current.status==='cancelled'||current.status==='unknown'||current.status==='succeeded')return publicOperation(current);
   const value:Operation={...current,status:unknown?'unknown':'failed',applied:unknown?null:false,error:errorCode(error),finishedAt:date()};
   operations.put(value);if(!unknown)releaseClaim(current);return publicOperation(value);});
 }
 async function execute(id:string,raw:unknown):Promise<OriginalOperation> {
  assertOpen();const input=parse(executeSchema,raw),requestHash=fingerprint({kind:'execute',id,input});available();authorize(id);
  const reserved=store.transaction(()=>{
   sweep();const previous=receipt(input.operationId,requestHash,'execute');if(previous)return {existing:operation(previous.targetId)};
   available();const c=contract(id);checkContract(c,'preview');
   if(c.payloadHash!==input.payloadHash)throw Error('WRITEBACK_CHANGED');
   if(c.mode==='restore'&&c.observation==='diverged'&&input.acknowledgeConflict!==true)throw Error('WRITEBACK_CONFLICT_ACK_REQUIRED');
   if(operations.all().some(o=>o.contractId===c.id))throw Error('WRITEBACK_ALREADY_EXECUTED');
   const claimId=claimKey(c.identity),old=claims.get(claimId),groupId=c.mode==='apply'?input.operationId:c.groupId!;
   if(old){const previousOperation=operation(old.operationId);
    if(c.mode!=='restore'||old.groupId!==groupId||previousOperation.status!=='unknown')throw Error('WRITEBACK_BUSY');}
   const value:Operation={id:input.operationId,contractId:c.id,workRunId:c.workRunId,mode:c.mode,...(c.recoveryOf?{recoveryOf:c.recoveryOf}:{}),groupId,
    targetPath:c.targetPath,identity:c.identity,beforeHash:c.beforeHash,afterHash:c.afterHash,status:'preparing',applied:false,createdAt:date(),backupAvailable:false,
    ownerSession:ports.sessionId,parents:c.parents,beforeSize:bytes(c.beforeBase64).length,requestHash,claimId};
   operations.put(value);claims.put({id:claimId,operationId:value.id,groupId,...(old?{previous:old}:{})});
   contracts.put({...c,status:'consumed'});receipts.put({id:input.operationId,hash:requestHash,kind:'execute',targetId:value.id});return {created:value};
  });
  if(reserved.existing)return publicOperation(reserved.existing);
  const op=reserved.created!,controller=new AbortController();let running!:Running;
  const work=(async():Promise<OriginalOperation>=>{
   let session:NativeFileSession|undefined,maySend=false,receiptReceived=false;
   try {
    session=await ports.openFile(op.targetPath,controller.signal);running.session=session;
    let c=contract(op.contractId);checkSnapshot(c,snap(session.snapshot));
    if(controller.signal.aborted)throw Error('WRITEBACK_CANCELLED');
    if(!ports.keyPersistent())throw Error('WRITEBACK_KEY_NOT_PERSISTENT');
    createBackup(ports.backupDir,op.id,key,bytes(session.snapshot.contentBase64));
    await ports.beforeCommit?.();
    session.assertHeld();
    const after=store.transaction(()=>{
     const current=operation(op.id);if(current.status==='cancelled'||current.status==='unknown')return undefined;
     assertOpen();authorize(op.contractId);available();c=contract(op.contractId);checkContract(c,'consumed');
     if(controller.signal.aborted)throw Error('WRITEBACK_CANCELLED');
     const claim=claims.get(current.claimId);
     if(!claim||claim.operationId!==current.id||claim.groupId!==current.groupId||current.status!=='preparing')throw Error('WRITEBACK_CHANGED');
     checkSnapshot(c,snap(session!.snapshot));
     if(!readOriginalBackup(current).equals(bytes(c.beforeBase64)))throw Error('WRITEBACK_BACKUP_UNAVAILABLE');
     const next=bytes(c.afterBase64);
     session!.assertHeld();
     operations.put({...current,status:'writing',applied:null});return next;
    });
    if(!after)return publicOperation(operation(op.id));
    maySend=true;const sent=session.commit(after);const result=await sent;receiptReceived=true;
    if(!sameIdentity(result.identity,c.identity)||result.sha256!==c.afterHash||result.size!==after.length)throw Error('WRITEBACK_RECEIPT_INVALID');
    await ports.afterCommit?.();
    const done=store.transaction(()=>{
     const current=operation(op.id),claim=claims.get(current.claimId);
     if(current.status!=='writing'||!claim||claim.operationId!==current.id)throw Error('WRITEBACK_CHANGED');
     session!.assertHeld();
     const value:Operation={...current,status:'succeeded',applied:true,finishedAt:date()};operations.put(value);claims.remove(current.claimId);
     session!.assertHeld();return value;
    });
    return publicOperation(done);
   }catch(error){return finishFailure(op.id,error,maySend&&(receiptReceived||!(error instanceof NativeWriteError&&error.noWrite)));}
   finally{if(session)try{await session.close();}catch{} }
  })();
  running={controller,task:work};active.set(op.id,running);
  try{return await work;}finally{active.delete(op.id);}
 }
 function cancel(current:Operation):Operation {
  if(current.status!=='preparing')return current;
  const value:Operation={...current,status:'cancelled',applied:false,error:'WRITEBACK_CANCELLED',finishedAt:date()};
  operations.put(value);releaseClaim(current);return value;
 }
 function stop(id:string):Pick<OriginalOperation,'id'|'status'|'applied'> {
  assertOpen();const value=store.transaction(()=>cancel(operation(id)));
  if(value.status==='cancelled')active.get(value.id)?.controller.abort();return {id:value.id,status:value.status,applied:value.applied};
 }
 function revoke(id:string):Pick<OriginalContract,'id'|'status'> {
  assertOpen();let cancelled:string|undefined;
  const value=store.transaction(()=>{
   const c=contract(id);if(c.status==='revoked')return c;
   if(c.status==='consumed'){
    const current=operations.all().find(o=>o.contractId===id);if(!current||current.status!=='preparing')throw Error('WRITEBACK_TOO_LATE');
    cancel(current);cancelled=current.id;
   }
   const next:Contract={...c,status:'revoked'};contracts.put(next);return next;
  });
  if(cancelled)active.get(cancelled)?.controller.abort();return {id:value.id,status:value.status};
 }
 function downloadBackup(id:string):{bytes:Buffer;filename:string} {
  assertOpen();authorize(id);const op=operation(id),content=readOriginalBackup(op);
  return {bytes:content,filename:basename(op.targetPath).replace(/\.json$/i,'')+'-before.json'};
 }
 function state(workRunId:string):OriginalState {
  assertOpen();parse(uuid,workRunId);
  const raw=ports.available(),reader=ports.readerAvailable?.()??false;if(!raw.available&&!reader)return {available:false,reason:raw.reason,canPreview:false,contracts:[],operations:[]};
  const persistent=ports.keyPersistent();if(!persistent&&!reader)return {available:false,reason:'WRITEBACK_KEY_NOT_PERSISTENT',canPreview:false,contracts:[],operations:[]};
  authorize(workRunId);store.transaction(sweep);let reason=persistent?raw.reason:'WRITEBACK_KEY_NOT_PERSISTENT',canPreview=raw.available&&persistent;
  if(canPreview){try{durability();validSession();candidate(workRunId);}catch(error){canPreview=false;reason=errorCode(error);}}
  return {available:raw.available&&persistent,reason,canPreview,contracts:contracts.all().filter(c=>c.workRunId===workRunId).map(publicContract),
   operations:operations.all().filter(o=>o.workRunId===workRunId).map(publicOperation)};
 }
 async function close():Promise<void> {
  if(closed)return;closed=true;
  store.transaction(()=>{for(const op of operations.all())if(op.ownerSession===ports.sessionId&&op.status==='preparing')cancel(op);});
  for(const controller of previewControllers)controller.abort();
  for(const running of active.values())running.controller.abort();
  let timeout:ReturnType<typeof setTimeout>|undefined;
  const done=Promise.allSettled([...active.values()].map(v=>v.task));
  const finished=await Promise.race([done.then(()=>true),new Promise<boolean>(resolve=>{timeout=setTimeout(()=>resolve(false),42000);})]);
  if(timeout)clearTimeout(timeout);
  if(!finished){
   store.transaction(()=>{for(const op of operations.all())if(op.ownerSession===ports.sessionId&&op.status==='writing')
    operations.put({...op,status:'unknown',applied:null,error:'WRITEBACK_SESSION_ENDED',finishedAt:date()});});
   await Promise.allSettled([...active.values()].map(v=>v.session?.close()));
  }
 }
 if(ports.available().available&&ports.keyPersistent())store.transaction(sweep);
 return {state,preview,execute,revoke,stop,restorePreview,downloadBackup,close};
}
