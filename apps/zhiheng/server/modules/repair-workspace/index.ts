import {createHash,randomUUID} from 'node:crypto';
import {constants,closeSync,fstatSync,fsyncSync,ftruncateSync,lstatSync,mkdirSync,openSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,parse as parsePath,resolve} from 'node:path';
import {TextDecoder} from 'node:util';
import {z} from 'zod';
import type {createStore} from '../../storage';
import {fingerprint} from '../harness/protocol';
import {seal,unseal} from '../model-gateway/security';
import {repairValidatorVersion,repairCreateSchema,repairPreviewSchema,repairConfirmSchema,repairRollbackSchema,
 type RepairAssertion,type RepairContract,type RepairOperation,type RepairRun,type RepairState,type RepairWorkspace} from '../../../shared/repair-workspace';
import type {WritebackCandidate} from '../../../shared/original-writeback';
import type {FeedbackProposal,FeedbackTicket} from '../../../shared/feedback';

export const repairMessages:Record<string,string>={
 REPAIR_INPUT_INVALID:'工作副本输入或操作参数无效。',
 REPAIR_FILENAME_INVALID:'文件名不安全，请选择普通 JSON 文件名。',
 REPAIR_CONTENT_INVALID:'文件必须是有效 UTF-8 JSON，且不超过 256 KiB。',
 REPAIR_SOURCE_CHANGED:'上传内容的 SHA-256 不一致。',
 REPAIR_NOT_FOUND:'找不到该工作副本、合同或运行记录。',
 REPAIR_CHANGED:'反馈、候选、工作副本或文件版本已变化，请重新预览。',
 REPAIR_APPROVAL_REQUIRED:'请先批准当前预览合同。',
 REPAIR_FORBIDDEN:'需要本机管理授权。',
 REPAIR_EXPIRED:'预览合同已过期，请重新预览。',
 REPAIR_POINTER_INVALID:'JSON Pointer 无效、指向禁止的名称，或替换目标不是已有标量。',
 REPAIR_IDEMPOTENCY_CONFLICT:'该操作标识已用于不同请求。',
 REPAIR_ALREADY_EXECUTED:'该合同已有执行记录，不能再次执行。',
 REPAIR_BUSY:'工作副本已有运行或结果未明，不能再次写入。',
 REPAIR_FILE_UNSAFE:'私有文件不可读取或身份不安全；不会自动恢复或覆盖。',
 REPAIR_TOO_LATE:'写入已开始，不能声称已撤销。',
 REPAIR_ROLLBACK_UNAVAILABLE:'当前状态不允许回退，或副本已发生后续修改。',
 REPAIR_OPERATION_FAILED:'工作副本操作失败，请查看运行记录。',
 REPAIR_SESSION_ENDED:'应用会话已结束，运行结果保持未知。',
 REPAIR_CLOSED:'工作副本服务已关闭。',
};

type Ports={dataDir:string;sessionId:string;sessionActive:(id:string)=>boolean;
 proposal:(id:string)=>FeedbackProposal;ticket:(id:string)=>FeedbackTicket;authorize?:(target?:string)=>void;
 now?:()=>number;beforeCommit?:()=>Promise<void>;afterWrite?:()=>Promise<void>};
type Envelope={id:string;encrypted:string};
type StoredRun=RepairRun&{ownerSession:string;workspaceRevision:number};
type Claim={id:string;runId:string;ownerSession:string;workspaceRevision:number};
type Receipt={id:string;hash:string;kind:'create'|'preview'|'approve'|'execute'|'rollback';targetId:string};
const MAX_BYTES=256*1024;
const TTL=10*60*1000;
const idSchema=z.string().uuid();
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const parse=<T>(schema:z.ZodType<T>,raw:unknown):T=>{const result=schema.safeParse(raw);if(!result.success)throw Error('REPAIR_INPUT_INVALID');return result.data;};
const errCode=(error:unknown)=>{const code=error instanceof Error?error.message:'';return /^[A-Z][A-Z_0-9]{0,127}$/.test(code)?code:'REPAIR_OPERATION_FAILED';};
const publicRun=({ownerSession:_,workspaceRevision:__,...run}:StoredRun):RepairRun=>run;

function safeFilename(name:string):void {
 const stem=name.replace(/\.json$/i,'');
 if(!/\.json$/i.test(name)||!stem||/[\x00-\x1f<>:"/\\|?*]/.test(name)||/[. ]$/.test(stem)||
  /^\.{1,2}$/.test(stem)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)||
  /(credential|vault|password|secret|token|api[-_ ]?key|private[-_ ]?key)/i.test(name))throw Error('REPAIR_FILENAME_INVALID');
}
function decodeInput(base64:string,sourceHash:string):string {
 if(!base64||base64.length%4!==0||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64))throw Error('REPAIR_CONTENT_INVALID');
 const bytes=Buffer.from(base64,'base64');
 if(bytes.length>MAX_BYTES||bytes.toString('base64')!==base64)throw Error('REPAIR_CONTENT_INVALID');
 if(sha(bytes)!==sourceHash)throw Error('REPAIR_SOURCE_CHANGED');
 try {const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);JSON.parse(text);return text;}
 catch {throw Error('REPAIR_CONTENT_INVALID');}
}
function pointerSegments(pointer:string):string[] {
 if(pointer==='')return [];
 if(!pointer.startsWith('/'))throw Error('REPAIR_POINTER_INVALID');
 return pointer.slice(1).split('/').map(raw=>{
  if(/~(?:[^01]|$)/.test(raw))throw Error('REPAIR_POINTER_INVALID');
  const segment=raw.replace(/~1/g,'/').replace(/~0/g,'~');
  if(['__proto__','prototype','constructor'].includes(segment))throw Error('REPAIR_POINTER_INVALID');
  return segment;
 });
}
function locate(root:unknown,pointer:string):{exists:boolean;value:unknown;parent?:any;key?:string} {
 const segments=pointerSegments(pointer);let value:any=root;
 if(!segments.length)return {exists:true,value};
 for(let i=0;i<segments.length;i++){
  const segment=segments[i];
  if(value===null||typeof value!=='object')return {exists:false,value:undefined};
  if(Array.isArray(value)&&(!/^(0|[1-9]\d*)$/.test(segment)||!Number.isSafeInteger(Number(segment))))throw Error('REPAIR_POINTER_INVALID');
  if(!Object.hasOwn(value,segment))return {exists:false,value:undefined};
  const parent=value;value=value[segment];
  if(i===segments.length-1)return {exists:true,value,parent,key:segment};
 }
 return {exists:false,value:undefined};
}
function scalar(value:unknown):boolean {return value===null||typeof value==='string'||typeof value==='number'||typeof value==='boolean';}
function patchJson(text:string,operations:RepairOperation[]):string {
 let root:unknown=JSON.parse(text);
 for(const operation of operations){
  const found=locate(root,operation.pointer);
  if(!found.exists||!scalar(found.value))throw Error('REPAIR_POINTER_INVALID');
  if(operation.pointer==='')root=operation.value;else found.parent[found.key!]=operation.value;
 }
 const result=JSON.stringify(root,null,2)+'\n';
 if(Buffer.byteLength(result,'utf8')>MAX_BYTES)throw Error('REPAIR_CONTENT_INVALID');
 return result;
}
function testAssertions(text:string,assertions:RepairAssertion[]):RepairRun['tests'] {
 const root:unknown=JSON.parse(text);
 return assertions.map(assertion=>{
  const found=locate(root,assertion.pointer);
  const type=found.value===null?'null':Array.isArray(found.value)?'array':typeof found.value;
  const passed=assertion.kind==='exists'?found.exists:assertion.kind==='equals'?found.exists&&Object.is(found.value,assertion.expected):found.exists&&type===assertion.expected;
  return {pointer:assertion.pointer,kind:assertion.kind,passed,message:passed?'通过':'断言未通过'};
 });
}

// These checks guard accidental substitution and links, not hostile same-user processes.
function checkDirectories(path:string,create:boolean):void {
 const absolute=resolve(path),root=parsePath(absolute).root;
 const relative=absolute.slice(root.length).split(/[\\/]+/).filter(Boolean);
 let cursor=root;
 for(const part of relative){
  cursor=join(cursor,part);
  try {if(create){try{mkdirSync(cursor,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}}
   const stat=lstatSync(cursor);if(stat.isSymbolicLink()||!stat.isDirectory())throw Error();
  }catch{throw Error('REPAIR_FILE_UNSAFE');}
 }
}
function openChecked(path:string,flags:number,create=false):number {
 try {
  checkDirectories(dirname(path),false);
  const before=create?undefined:lstatSync(path);
  if(before&&(before.isSymbolicLink()||!before.isFile()||before.nlink!==1))throw Error();
  const fd=openSync(path,flags|(constants.O_NOFOLLOW||0),0o600);
  try {
   const actual=fstatSync(fd),after=lstatSync(path);
   if(!actual.isFile()||actual.nlink!==1||after.isSymbolicLink()||!after.isFile()||after.nlink!==1||
      actual.dev!==after.dev||actual.ino!==after.ino||
      (before&&(actual.dev!==before.dev||actual.ino!==before.ino)))throw Error();
   return fd;
  }catch(e){closeSync(fd);throw e;}
 }catch{throw Error('REPAIR_FILE_UNSAFE');}
}
function writeEncrypted(path:string,text:string,key:Buffer,aad:string,create=false):void {
 const bytes=Buffer.from(seal(text,key,aad),'utf8');
 const fd=openChecked(path,create?constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL:constants.O_RDWR,create);
 try {writeFileSync(fd,bytes);ftruncateSync(fd,bytes.length);fsyncSync(fd);}catch{throw Error('REPAIR_FILE_UNSAFE');}finally{closeSync(fd);}
}
function readEncrypted(path:string,key:Buffer,aad:string):string {
 const fd=openChecked(path,constants.O_RDONLY);
 try {const data=readFileSync(fd);if(data.length>MAX_BYTES*2)throw Error();return unseal(data.toString('utf8'),key,aad);}
 catch{throw Error('REPAIR_FILE_UNSAFE');}finally{closeSync(fd);}
}

export function repairWorkspaceService(store:ReturnType<typeof createStore>,key:Buffer,ports:Ports) {
 const root=resolve(ports.dataDir);let closed=false;
 const time=()=>ports.now?.()??Date.now(),date=()=>new Date(time()).toISOString();
 function secure<T extends {id:string}>(namespace:string){
  const repo=store.scope<Envelope>(namespace);
  const decode=(row:Envelope):T=>JSON.parse(unseal(row.encrypted,key,namespace+':'+row.id)) as T;
  return {get:(id:string)=>{const row=repo.get(id);return row?decode(row):undefined;},all:()=>repo.all().map(decode),
   put:(value:T)=>repo.put(value.id,{id:value.id,encrypted:seal(JSON.stringify(value),key,namespace+':'+value.id)}),remove:(id:string)=>repo.remove(id)};
 }
 const workspaces=secure<RepairWorkspace>('p65.private.workspaces');
 const contracts=secure<RepairContract>('p65.private.contracts');
 const runs=secure<StoredRun>('p65.private.runs');
 const claims=secure<Claim>('p65.private.claims');
 const receipts=secure<Receipt>('p65.private.operations');
 const assertOpen=()=>{if(closed)throw Error('REPAIR_CLOSED');};
 const authorize=(target:string)=>{if(!ports.authorize)throw Error('REPAIR_FORBIDDEN');ports.authorize(target);};
 const workspace=(id:string)=>{const value=workspaces.get(parse(idSchema,id));if(!value)throw Error('REPAIR_NOT_FOUND');return value;};
 const contract=(id:string)=>{const value=contracts.get(parse(idSchema,id));if(!value)throw Error('REPAIR_NOT_FOUND');return value;};
 const run=(id:string)=>{const value=runs.get(parse(idSchema,id));if(!value)throw Error('REPAIR_NOT_FOUND');return value;};
 const path=(id:string,which:'baseline'|'current')=>join(root,id,which+'.enc');
 const aad=(id:string,which:'baseline'|'current')=>'p65.private.file:'+id+':'+which;
 function read(id:string,which:'baseline'|'current') {return readEncrypted(path(id,which),key,aad(id,which));}
 function binding(w:RepairWorkspace):void {
  const p=ports.proposal(w.proposalId),t=ports.ticket(w.ticketId);
  if(p.id!==w.proposalId||p.ticketId!==w.ticketId||p.ticketRevision!==w.ticketRevision||p.decision!=='approved'||
   p.decisionRevision!==w.decisionRevision||p.contentHash!==w.contentHash||t.id!==w.ticketId||t.status!=='open'||t.revision!==w.ticketRevision)throw Error('REPAIR_CHANGED');
 }
 function checkFile(w:RepairWorkspace):string {
  const text=read(w.id,'current');if(sha(Buffer.from(text,'utf8'))!==w.currentHash)throw Error('REPAIR_CHANGED');return text;
 }
 function checkContract(c:RepairContract,w:RepairWorkspace,required:'preview'|'approved') {
  binding(w);
  if(c.validatorVersion!==repairValidatorVersion)throw Error('REPAIR_CHANGED');
  if(c.status!==required)throw Error(required==='approved'?'REPAIR_APPROVAL_REQUIRED':'REPAIR_CHANGED');
  if(time()>=Date.parse(c.expiresAt))throw Error('REPAIR_EXPIRED');
  if(c.workspaceId!==w.id||c.proposalId!==w.proposalId||c.workspaceRevision!==w.revision||c.beforeHash!==w.currentHash)throw Error('REPAIR_CHANGED');
  if(checkFile(w)!==c.beforeText||sha(Buffer.from(c.afterText,'utf8'))!==c.afterHash)throw Error('REPAIR_CHANGED');
 }
 function receipt(id:string,hash:string,kind:Receipt['kind']):Receipt|undefined {
  const previous=receipts.get(id);
  if(previous&&(previous.hash!==hash||previous.kind!==kind))throw Error('REPAIR_IDEMPOTENCY_CONFLICT');
  return previous;
 }
 function record(id:string,hash:string,kind:Receipt['kind'],targetId:string){receipts.put({id,hash,kind,targetId});}
 function noClaim(id:string){if(claims.get(id))throw Error('REPAIR_BUSY');}
 function finishFailure(id:string,error:unknown,writing:boolean):StoredRun {
  return store.transaction(()=>{
   const current=run(id);if(current.status==='cancelled'||current.status==='unknown')return current;
   const value:StoredRun={...current,status:writing?'unknown':'failed',applied:writing?null:false,error:errCode(error),finishedAt:date()};
   runs.put(value);if(!writing)claims.remove(current.workspaceId);return value;
  });
 }
 // Never resume writes from a dead session; unknown claims deliberately remain held.
 store.transaction(()=>{for(const r of runs.all())if((r.status==='preparing'||r.status==='writing')&&r.ownerSession!==ports.sessionId&&!ports.sessionActive(r.ownerSession)){
  runs.put({...r,status:'unknown',applied:null,error:'REPAIR_SESSION_ENDED',finishedAt:date()});
 }});

 async function create(raw:unknown):Promise<RepairWorkspace> {
  assertOpen();const input=parse(repairCreateSchema,raw);safeFilename(input.filename);
  const text=decodeInput(input.contentBase64,input.sourceHash),hash=fingerprint({kind:'create',input});
  return store.transaction(()=>{
   const previous=receipt(input.operationId,hash,'create');if(previous)return workspace(previous.targetId);
   const p=ports.proposal(input.proposalId),t=ports.ticket(p.ticketId);
   const w:RepairWorkspace={id:randomUUID(),revision:1,proposalId:p.id,ticketId:p.ticketId,ticketRevision:p.ticketRevision,
    decisionRevision:input.decisionRevision,contentHash:input.contentHash,filename:input.filename,sourceHash:input.sourceHash,currentHash:input.sourceHash,createdAt:date()};
   if(t.id!==p.ticketId)throw Error('REPAIR_CHANGED');binding(w);
   checkDirectories(root,true);const dir=join(root,w.id);
   try {mkdirSync(dir,{mode:0o700});}catch{throw Error('REPAIR_FILE_UNSAFE');}
   checkDirectories(dir,false);
   writeEncrypted(path(w.id,'baseline'),text,key,aad(w.id,'baseline'),true);
   writeEncrypted(path(w.id,'current'),text,key,aad(w.id,'current'),true);
   if(read(w.id,'baseline')!==text||read(w.id,'current')!==text)throw Error('REPAIR_FILE_UNSAFE');
   workspaces.put(w);record(input.operationId,hash,'create',w.id);return w;
  });
 }
 async function preview(id:string,raw:unknown):Promise<RepairContract> {
  assertOpen();const input=parse(repairPreviewSchema,raw),hash=fingerprint({kind:'preview',id,input});
  return store.transaction(()=>{
   const previous=receipt(input.operationId,hash,'preview');if(previous)return contract(previous.targetId);
   const w=workspace(id);binding(w);noClaim(w.id);if(w.revision!==input.revision)throw Error('REPAIR_CHANGED');
   const beforeText=checkFile(w),afterText=patchJson(beforeText,input.operations);
   // Validate every assertion pointer before a contract can be approved.
   testAssertions(afterText,input.assertions);
   const beforeHash=sha(Buffer.from(beforeText,'utf8')),afterHash=sha(Buffer.from(afterText,'utf8'));
   const payloadHash=fingerprint({validatorVersion:repairValidatorVersion,workspaceId:w.id,workspaceRevision:w.revision,beforeHash,afterHash,operations:input.operations,assertions:input.assertions});
   const now=time(),c:RepairContract={validatorVersion:repairValidatorVersion,id:randomUUID(),workspaceId:w.id,proposalId:w.proposalId,workspaceRevision:w.revision,payloadHash,beforeHash,afterHash,
    beforeText,afterText,operations:input.operations,assertions:input.assertions,status:'preview',createdAt:new Date(now).toISOString(),expiresAt:new Date(now+TTL).toISOString()};
   contracts.put(c);record(input.operationId,hash,'preview',c.id);return c;
  });
 }
 function approve(id:string,raw:unknown):RepairContract {
  assertOpen();const input=parse(repairConfirmSchema,raw),hash=fingerprint({kind:'approve',id,input});
  return store.transaction(()=>{
   authorize(id);const previous=receipt(input.operationId,hash,'approve');if(previous)return contract(previous.targetId);
   const c=contract(id),w=workspace(c.workspaceId);noClaim(w.id);checkContract(c,w,'preview');
   if(input.payloadHash!==c.payloadHash)throw Error('REPAIR_CHANGED');
   const next:RepairContract={...c,status:'approved'};contracts.put(next);record(input.operationId,hash,'approve',c.id);return next;
  });
 }
 function revoke(id:string):RepairContract {
  assertOpen();return store.transaction(()=>{
   const c=contract(id),claim=claims.get(c.workspaceId),active=claim?run(claim.runId):undefined;
   if(c.status==='revoked')return c;
   if(c.status==='consumed'){
    if(!active||active.contractId!==c.id||active.status!=='preparing')throw Error('REPAIR_TOO_LATE');
    runs.put({...active,status:'cancelled',applied:false,finishedAt:date()});claims.remove(c.workspaceId);
   }
   const next:RepairContract={...c,status:'revoked'};contracts.put(next);return next;
  });
 }
 function stop(id:string):RepairRun {
  assertOpen();return store.transaction(()=>{
   const current=run(id);if(current.status!=='preparing')return publicRun(current);
   const value:StoredRun={...current,status:'cancelled',applied:false,finishedAt:date()};runs.put(value);claims.remove(current.workspaceId);return publicRun(value);
  });
 }
 async function execute(id:string,raw:unknown):Promise<RepairRun> {
  assertOpen();const input=parse(repairConfirmSchema,raw),hash=fingerprint({kind:'execute',id,input});
  const reserved=store.transaction(()=>{
   authorize(id);const previous=receipt(input.operationId,hash,'execute');if(previous)return {existing:run(previous.targetId)};
   const c=contract(id),w=workspace(c.workspaceId);
   if(runs.all().some(r=>r.contractId===c.id&&!r.rollbackOf))throw Error('REPAIR_ALREADY_EXECUTED');
   noClaim(w.id);checkContract(c,w,'approved');if(input.payloadHash!==c.payloadHash)throw Error('REPAIR_CHANGED');
   const value:StoredRun={id:randomUUID(),contractId:c.id,workspaceId:w.id,proposalId:w.proposalId,status:'preparing',applied:false,
    beforeHash:c.beforeHash,afterHash:c.afterHash,createdAt:date(),tests:[],ownerSession:ports.sessionId,workspaceRevision:w.revision};
   runs.put(value);claims.put({id:w.id,runId:value.id,ownerSession:ports.sessionId,workspaceRevision:w.revision});
   contracts.put({...c,status:'consumed'});record(input.operationId,hash,'execute',value.id);return {created:value};
  });
  if(reserved.existing)return publicRun(reserved.existing);
  const value=reserved.created!;let writing=false;
  try {
   await ports.beforeCommit?.();
   const plan=store.transaction(()=>{
    const current=run(value.id);if(current.status==='cancelled'||current.status==='unknown')return undefined;
    assertOpen();authorize(id);const c=contract(id),w=workspace(c.workspaceId),claim=claims.get(w.id);
    if(c.status!=='consumed'||!claim||claim.runId!==current.id||claim.workspaceRevision!==w.revision||w.revision!==c.workspaceRevision||w.currentHash!==c.beforeHash)throw Error('REPAIR_CHANGED');
    binding(w);if(time()>=Date.parse(c.expiresAt))throw Error('REPAIR_EXPIRED');
    if(checkFile(w)!==c.beforeText||sha(Buffer.from(c.afterText,'utf8'))!==c.afterHash)throw Error('REPAIR_CHANGED');
    runs.put({...current,status:'writing',applied:null});return {c,w};
   });
   if(!plan)return publicRun(run(value.id));
   writing=true;writeEncrypted(path(plan.w.id,'current'),plan.c.afterText,key,aad(plan.w.id,'current'));
   await ports.afterWrite?.();
   const actual=read(plan.w.id,'current');
   if(actual!==plan.c.afterText||sha(Buffer.from(actual,'utf8'))!==plan.c.afterHash)throw Error('REPAIR_FILE_UNSAFE');
   const tests=testAssertions(actual,plan.c.assertions);
   return publicRun(store.transaction(()=>{
    const current=run(value.id),w=workspace(plan.w.id),claim=claims.get(w.id);
    if(current.status!=='writing'||!claim||claim.runId!==current.id||w.revision!==plan.w.revision)throw Error('REPAIR_CHANGED');
    const done:StoredRun={...current,status:tests.every(t=>t.passed)?'passed':'failed',applied:true,tests,finishedAt:date()};
    workspaces.put({...w,revision:w.revision+1,currentHash:plan.c.afterHash});runs.put(done);claims.remove(w.id);return done;
   }));
  }catch(error){return publicRun(finishFailure(value.id,error,writing));}
 }
 async function rollback(id:string,raw:unknown):Promise<RepairRun> {
  assertOpen();const input=parse(repairRollbackSchema,raw),hash=fingerprint({kind:'rollback',id,input});
  const reserved=store.transaction(()=>{
   authorize(id);const previous=receipt(input.operationId,hash,'rollback');if(previous)return {existing:run(previous.targetId)};
   const original=run(id),c=contract(original.contractId),w=workspace(original.workspaceId);
   noClaim(w.id);
   if(original.rollbackOf||original.applied!==true||w.revision!==original.workspaceRevision+1||original.afterHash!==c.afterHash||w.currentHash!==original.afterHash||input.currentHash!==w.currentHash||checkFile(w)!==c.afterText)throw Error('REPAIR_ROLLBACK_UNAVAILABLE');
   const value:StoredRun={id:randomUUID(),contractId:c.id,workspaceId:w.id,proposalId:w.proposalId,status:'preparing',applied:false,
    beforeHash:original.afterHash,afterHash:original.beforeHash,createdAt:date(),tests:[],rollbackOf:original.id,ownerSession:ports.sessionId,workspaceRevision:w.revision};
   runs.put(value);claims.put({id:w.id,runId:value.id,ownerSession:ports.sessionId,workspaceRevision:w.revision});record(input.operationId,hash,'rollback',value.id);return {created:value};
  });
  if(reserved.existing)return publicRun(reserved.existing);
  const value=reserved.created!;let writing=false;
  try {
   await ports.beforeCommit?.();
   const plan=store.transaction(()=>{
    const current=run(value.id);if(current.status==='cancelled'||current.status==='unknown')return undefined;
    assertOpen();authorize(id);const original=run(id),c=contract(current.contractId),w=workspace(current.workspaceId),claim=claims.get(w.id);
    if(!claim||claim.runId!==current.id||claim.workspaceRevision!==w.revision||original.applied!==true||w.revision!==original.workspaceRevision+1||w.currentHash!==original.afterHash||checkFile(w)!==c.afterText||sha(Buffer.from(c.beforeText,'utf8'))!==original.beforeHash)throw Error('REPAIR_ROLLBACK_UNAVAILABLE');
    runs.put({...current,status:'writing',applied:null});return {c,w};
   });
   if(!plan)return publicRun(run(value.id));
   writing=true;writeEncrypted(path(plan.w.id,'current'),plan.c.beforeText,key,aad(plan.w.id,'current'));
   await ports.afterWrite?.();
   const actual=read(plan.w.id,'current');if(actual!==plan.c.beforeText||sha(Buffer.from(actual,'utf8'))!==value.afterHash)throw Error('REPAIR_FILE_UNSAFE');
   return publicRun(store.transaction(()=>{
    const current=run(value.id),w=workspace(plan.w.id),claim=claims.get(w.id);
    if(current.status!=='writing'||!claim||claim.runId!==current.id||w.revision!==plan.w.revision)throw Error('REPAIR_CHANGED');
    const done:StoredRun={...current,status:'passed',applied:true,finishedAt:date()};
    workspaces.put({...w,revision:w.revision+1,currentHash:value.afterHash});runs.put(done);claims.remove(w.id);return done;
   }));
  }catch(error){return publicRun(finishFailure(value.id,error,writing));}
 }
 function download(id:string,baseline=false):{bytes:Buffer;filename:string} {
  assertOpen();const w=workspace(id),which=baseline?'baseline':'current',text=read(w.id,which),digest=sha(Buffer.from(text,'utf8'));
  const pending=runs.all().filter(r=>r.workspaceId===w.id&&(r.status==='unknown'||r.status==='writing'));
  if(baseline?digest!==w.sourceHash:digest!==w.currentHash&&!pending.some(r=>r.beforeHash===digest||r.afterHash===digest))throw Error('REPAIR_FILE_UNSAFE');
  return {bytes:Buffer.from(text,'utf8'),filename:w.filename.replace(/\.json$/i,baseline?'-baseline.json':'-repaired.json')};
 }
 return {
  deliveryRuns(proposalId:string){parse(idSchema,proposalId);return runs.all().filter(r=>r.proposalId===proposalId&&!r.rollbackOf).map(publicRun);},
  deliveryEvidence(id:string){
   assertOpen();const r=run(id),w=workspace(r.workspaceId),c=contract(r.contractId);noClaim(w.id);
   if(r.status!=='passed'||r.applied!==true||r.rollbackOf||!r.tests.length||r.tests.some(t=>!t.passed)||w.revision!==r.workspaceRevision+1||w.currentHash!==r.afterHash||checkFile(w)!==c.afterText)throw Error('DELIVERY_EVIDENCE_CHANGED');
   return {run:publicRun(r),workspace:w,contract:c};
  },
  deliveryObservation(id:string){const r=run(id),w=workspace(r.workspaceId);return {
   workspaceRevision:w.revision,currentHash:w.currentHash,claim:claims.get(w.id)?.runId,status:r.status,applied:r.applied,
   rollbacks:runs.all().filter(value=>value.rollbackOf===id).map(value=>({id:value.id,status:value.status,applied:value.applied})),
  };},
  state(proposalId:string):RepairState {assertOpen();parse(idSchema,proposalId);const relevant=runs.all().filter(r=>r.proposalId===proposalId);return {workspaces:workspaces.all().filter(w=>w.proposalId===proposalId).map(w=>{
   let fileError:string|undefined;try{download(w.id,true);download(w.id);}catch(error){fileError=errCode(error);}
   return {...w,status:relevant.some(r=>r.workspaceId===w.id&&r.status==='unknown')?'unknown':'ready',...(fileError?{fileError}:{})};
  }),contracts:contracts.all().filter(c=>c.proposalId===proposalId),runs:relevant.map(publicRun)};},
  writebackCandidate(id:string):WritebackCandidate {assertOpen();const r=run(id),w=workspace(r.workspaceId),c=contract(r.contractId);binding(w);noClaim(w.id);
   if(r.status!=='passed'||r.applied!==true||r.rollbackOf||!r.tests.length||r.tests.some(t=>!t.passed)||w.revision!==r.workspaceRevision+1||w.currentHash!==r.afterHash||c.afterHash!==r.afterHash||c.validatorVersion!==repairValidatorVersion)throw Error('REPAIR_CHANGED');
   const actual=checkFile(w);if(actual!==c.afterText)throw Error('REPAIR_CHANGED');
   return {workRunId:r.id,workspaceId:w.id,workspaceRevision:w.revision,proposalId:w.proposalId,ticketId:w.ticketId,ticketRevision:w.ticketRevision,decisionRevision:w.decisionRevision,contentHash:w.contentHash,filename:w.filename,sourceHash:w.sourceHash,afterHash:r.afterHash,afterBase64:Buffer.from(actual,'utf8').toString('base64'),validatorVersion:c.validatorVersion};
  },
  create,preview,approve,execute,revoke,stop,rollback,download:(id:string)=>download(id),downloadBaseline:(id:string)=>download(id,true),
  async close(){if(closed)return;closed=true;store.transaction(()=>{for(const r of runs.all())if(r.ownerSession===ports.sessionId&&(r.status==='preparing'||r.status==='writing'))runs.put({...r,status:'unknown',applied:null,error:'REPAIR_SESSION_ENDED',finishedAt:date()});});},
 };
}
