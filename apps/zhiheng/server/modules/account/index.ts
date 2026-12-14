import {randomUUID,randomBytes} from 'node:crypto';
import {z} from 'zod';
import type {createStore} from '../../storage.js';
import type {knowledgeService} from '../knowledge/index.js';
import {accountOriginSchema, type AccountStatus} from '../../../shared/account-connection.js';
import type {accountConnection} from './connection.js';
import { noteTransfers, type NoteAccess } from './note-transfers';
import { notePageQuerySchema, notePageSchema } from '../../../../../packages/contracts/src/note-exchange';
import { noteWrites } from './note-writes';

export class AccountError extends Error {
 constructor(public status:number,public code:string,message:string){super(message);}
}
const userSchema=z.object({id:z.string().uuid(),email:z.string().email(),displayName:z.string()});
const remoteNoteSchema=z.object({id:z.string().uuid(),title:z.string().min(1).max(120),body:z.string().max(20000),revision:z.number().int().positive(),updatedAt:z.string()});
import { loginSchema, registerSchema } from '../../../../../packages/contracts/src/index';
type User=z.infer<typeof userSchema>;
type Transfer={operationId:string;noteId?:string;retired?:boolean};
export function accountService(store:ReturnType<typeof createStore>,knowledge:ReturnType<typeof knowledgeService>,base='http://127.0.0.1:4317',clientKind:'desktop'|'web'='web',options:{connection?:ReturnType<typeof accountConnection>;transport?:typeof fetch}={}){
 base=accountOriginSchema.parse(base);
 const transport=options.transport??fetch;
 const connection=()=>options.connection?.snapshot()??{activeOrigin:base,configuredOrigin:base,revision:0,source:'runtime' as const,editable:false,restartRequired:false};
 const serviceLabel=new URL(base).hostname==='127.0.0.1'?'本机账号服务':'远程账号服务';
 const hubSessions=new Map<string,{cookie:string;csrf:string;userId:string}>();
 let cookie='',csrf='',user:User|undefined;
 let loginGeneration=randomUUID();
 let recoveryGeneration:string|undefined;
 let syncSupported=false;
 const identityObservers=new Set<(identity:{origin:string;userId:string})=>void>();
 const sessionClearObservers=new Set<()=>void>();
 const imports=store.scope<Transfer>('account.note_imports'),exports=store.scope<Transfer>('account.note_exports');
 const transfers=noteTransfers(store,knowledge,(status,code,message)=>new AccountError(status,code,message));
 const writes=noteWrites(store,(status,code,message)=>new AccountError(status,code,message));
 let tail:Promise<unknown>=Promise.resolve();
 function serial<T>(fn:()=>Promise<T>):Promise<T>{const next=tail.then(fn,fn);tail=next.catch(()=>{});return next;}
 function clear(){for(const observer of sessionClearObservers)observer();hubSessions.clear();cookie='';csrf='';user=undefined;loginGeneration=randomUUID();recoveryGeneration=undefined;syncSupported=false;}
 function assertConnection(){const state=connection();if(state.restartRequired||state.configurationError){clear();throw new AccountError(409,state.configurationError?'ACCOUNT_CONNECTION_INVALID':'ACCOUNT_CONNECTION_RESTART_REQUIRED',state.configurationError?'账号服务地址配置无效，请修正连接设置。':'服务地址已保存，请重新启动独砺后连接。');}}
 function requireUser(expected?:string){assertConnection();if(!user)throw new AccountError(401,'ACCOUNT_LOGIN_REQUIRED','请先在“账号与设备”中登录；本机学习功能不受影响。');if(expected!==user.id)throw new AccountError(409,'ACCOUNT_CHANGED','账号已变化，本次内容未发送。请先保留草稿，再刷新账号页面或重新登录原账号。');return user;}
 async function responseText(response: Response, plan: boolean) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  const byteLimit = plan ? 9 * 1024 * 1024 : 12 * 1024 * 1024;
  const characterLimit = plan ? Infinity : 3_000_000;
  let bytes = 0, characters = 0;
  try {
   while (true) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > byteLimit) {
     await reader.cancel().catch(() => {});
     throw new AccountError(502, 'ACCOUNT_RESPONSE_INVALID', '账号服务响应过大。');
    }
    const text = decoder.decode(part.value, { stream: true });
    characters += text.length;
    if (characters > characterLimit) {
     await reader.cancel().catch(() => {});
     throw new AccountError(502, 'ACCOUNT_RESPONSE_INVALID', '账号服务响应过大。');
    }
    chunks.push(text);
   }
   const final = decoder.decode();
   if (characters + final.length > characterLimit) throw new AccountError(502, 'ACCOUNT_RESPONSE_INVALID', '账号服务响应过大。');
   chunks.push(final);
   return chunks.join('');
  } finally {
   reader.releaseLock();
  }
 }
 async function request(path:string,method='GET',body?:unknown,headers:Record<string,string>={}){
  assertConnection();
  let response:Response;
  try{response=await transport(base+'/api/v1'+path,{method,redirect:'error',credentials:'omit',signal:AbortSignal.timeout(path==='/public-knowledge/search'?16000:(path.startsWith('/learning-plan')||path.startsWith('/learning-history'))?90000:8000),headers:{Origin:base,...(user?{'X-Account-Id':user.id}:{}),...(recoveryGeneration?{'X-Duli-Generation':recoveryGeneration}:{}),'User-Agent':`DuliCPA/0.42.0 ${clientKind==='desktop'?'Electron':'Web'}`,...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});}
  catch(error){const detail=error as {message?:string;cause?:{code?:string}};if(/CERT_|TLS_|SSL_|CERTIFICATE/.test(String(detail.cause?.code??detail.message??'')))throw new AccountError(503,'ACCOUNT_TLS_INVALID','账号服务的安全连接校验失败，请检查服务地址、主机名与证书。');throw new AccountError(503,'ACCOUNT_SERVICE_UNAVAILABLE',serviceLabel+'暂未连接。请检查服务地址、网络或测试通道，本机学习仍可使用。');}
  if(response.status===401)clear();
  let text:string;try{text=await responseText(response,(path.startsWith('/learning-plan')||path.startsWith('/learning-history')));}catch(error){if(error instanceof AccountError)throw error;throw new AccountError(503,'ACCOUNT_SERVICE_UNAVAILABLE','账号服务响应中断，请查询原操作结果后重试。');}
  assertConnection();
  let data:any;try{data=text?JSON.parse(text):undefined;}catch{throw new AccountError(502,'ACCOUNT_RESPONSE_INVALID','账号服务返回了无法识别的响应。');}
  if(!response.ok){if(response.status===401)clear();throw new AccountError(response.status,data?.code??'ACCOUNT_REQUEST_FAILED',typeof data?.message==='string'?data.message:'账号操作未完成，请稍后重试。');}
  return {data,cookie:response.headers.get('set-cookie')?.split(';')[0]};
 }
 async function compatibleHealth(allowGenerationChange=false){
  const health=await request('/health');if(health.data?.examSystem!=='CN_CPA'||health.data?.phase!=='P1'||(health.data.apiProtocol!==undefined&&health.data.apiProtocol!=='duli-account-v1')){clear();throw new AccountError(503,'ACCOUNT_SERVICE_INCOMPATIBLE','账号服务协议不兼容，请检查服务地址与客户端版本。');}
  const generation=health.data.syncGeneration===undefined?undefined:z.string().uuid().parse(health.data.syncGeneration);
  if(user&&generation!==recoveryGeneration&&!allowGenerationChange){clear();throw new AccountError(409,'ACCOUNT_RECOVERY_REQUIRED','账号服务恢复代次已变化，请重新登录并核对原同步关系。');}
  recoveryGeneration=generation;syncSupported=Array.isArray(health.data.capabilities)&&health.data.capabilities.includes('learning-sync-v1');return health.data;
 }
 function receiptKey(userId:string,noteId:string,revision:number){return base+'|'+userId+':'+noteId+':'+revision;}
 function previousReceipt(repository:ReturnType<typeof store.scope<Transfer>>,key:string,legacy:string){
  const scoped=repository.get(key);if(scoped)return scoped.retired?undefined:scoped;
  const old=repository.get(legacy);
  if(old&&base!=='http://127.0.0.1:4317')throw new AccountError(409,'ACCOUNT_LEGACY_RECEIPT_REVIEW_REQUIRED','这条旧交换记录缺少服务来源，请先核对原账号服务，避免重复复制。');
  return old;
 }
 async function authenticate(input:unknown,register=false){
  const value=(register?registerSchema:loginSchema).parse(input);
  const health=await compatibleHealth(true);
  const r=await request(register?'/auth/register':'/auth/login','POST',value);
  const identity=z.object({user:userSchema,csrfToken:z.string().min(32)}).parse(r.data);
  if(!r.cookie||!/^(?:__Host-)?cpa_session=[a-f0-9]{64}$/.test(r.cookie)){clear();throw new AccountError(502,'ACCOUNT_RESPONSE_INVALID','账号服务未建立有效会话。');}
  clear();cookie=r.cookie;csrf=identity.csrfToken;user=identity.user;recoveryGeneration=health.syncGeneration;syncSupported=Array.isArray(health.capabilities)&&health.capabilities.includes('learning-sync-v1');for(const observer of identityObservers)observer({origin:base,userId:user.id});const token=randomBytes(32).toString('hex');hubSessions.set(token,{cookie,csrf,userId:user.id});return {user,hubSession:token};
 }
 type DocumentWork<T>=(context:{origin:string;userId:string;session:string;generation?:string;request:typeof request;assertActive:()=>void})=>Promise<T>;
 function documentAccess<T>(domain:'profile'|'plan'|'reading'|'history',expected:string|undefined,work:DocumentWork<T>){return serial(async()=>{
   const owner=requireUser(expected), session=loginGeneration;
   const health=await compatibleHealth();
   const label={profile:'档案',plan:'计划',reading:'阅读进度',history:'历史'}[domain],capability='learning-'+domain+'-v1';
   if(!Array.isArray(health.capabilities)||!health.capabilities.includes(capability))throw new AccountError(503,'ACCOUNT_'+domain.toUpperCase()+'_UNAVAILABLE','当前账号服务尚未开放学习'+label+'功能。');
   const assertActive=()=>{assertConnection();if(user?.id!==owner.id||loginGeneration!==session)throw new AccountError(409,'ACCOUNT_CHANGED','登录状态已变化，请重新预览'+label+'。');};
   assertActive();const result=await work({origin:base,userId:owner.id,session,generation:recoveryGeneration,request,assertActive});assertActive();return result;
  });}
 function noteAccess<T>(expected:string|undefined,work:(context:NoteAccess)=>Promise<T>|T,capability='note-exchange-v1'){return serial(async()=>{
  const owner=requireUser(expected),session=loginGeneration;
  if(capability){
   const health=await compatibleHealth();
   if(!Array.isArray(health.capabilities)||!health.capabilities.includes(capability))throw new AccountError(503,'NOTE_EXCHANGE_UNAVAILABLE','当前账号服务尚未开放所需的笔记恢复能力。');
  }
  const assertActive=()=>{assertConnection();if(user?.id!==owner.id||loginGeneration!==session)throw new AccountError(409,'ACCOUNT_CHANGED','登录状态已变化，请重新预览笔记。');};
  assertActive();const result=await work({origin:base,userId:owner.id,session,generation:recoveryGeneration,request,assertActive});assertActive();return result;
 });}
 return {
  serviceAccess:<T>(capability:string,expected:string|undefined,work:(context:NoteAccess)=>Promise<T>|T)=>noteAccess(expected,work,capability),
  syncIdentity:(expected?:string)=>{const current=requireUser(expected??user?.id);return {origin:base,userId:current.id,session:loginGeneration,generation:recoveryGeneration,syncAvailable:syncSupported};},
  observeIdentity:(observer:(identity:{origin:string;userId:string})=>void)=>{identityObservers.add(observer);return ()=>{identityObservers.delete(observer);};},
  observeSessionClear:(observer:()=>void)=>{sessionClearObservers.add(observer);return()=>{sessionClearObservers.delete(observer);};},
  forgetSession:(expected:string,session:string)=>serial(async()=>{if(user?.id===expected&&loginGeneration===session)clear();return{ok:true};}),
  documentHead:(domain:'profile'|'plan'|'reading'|'history',expected?:string)=>documentAccess(domain,expected,async context=>z.strictObject({revision:z.number().int().nonnegative(),deleted:z.boolean()}).parse((await context.request('/learning-'+domain+'/head')).data)),
  noteWriteOverview:(expected?:string)=>noteAccess(expected,context=>writes.overview(context),''),
  writeNote:(input:unknown,expected?:string)=>noteAccess(expected,context=>writes.write(context,input),'note-write-v1'),
  reconcileNoteWrite:(input:unknown,expected?:string)=>noteAccess(expected,context=>writes.reconcile(context,input),'note-write-v1'),
  acknowledgeNoteWrite:(input:unknown,expected?:string)=>noteAccess(expected,context=>writes.acknowledge(context,input),''),
  retireNoteWrite:(input:unknown,expected?:string)=>noteAccess(expected,context=>writes.retireRecoveredRequest(context,input),'note-write-v1'),
  retireNoteTransfer:(input:unknown,expected?:string)=>noteAccess(expected,context=>transfers.retireRecoveredRequest(context,input)),
  notePage:(input:unknown,expected?:string)=>noteAccess(expected,async context=>{const {cursor}=notePageQuerySchema.parse(input);return notePageSchema.parse((await context.request('/notes-page'+(cursor?'?cursor='+encodeURIComponent(cursor):''))).data);}),
  notePending:(expected?:string)=>noteAccess(expected,context=>transfers.list(context)),
  previewNote:(input:unknown,expected?:string)=>noteAccess(expected,context=>transfers.preview(context,input)),
  confirmNote:(input:unknown,expected?:string)=>noteAccess(expected,context=>transfers.confirm(context,input)),
  cancelNote:(input:unknown,expected?:string)=>noteAccess(expected,context=>transfers.cancel(context,input)),
  reconcileNote:(input:unknown,expected?:string)=>noteAccess(expected,context=>transfers.reconcile(context,input)),
  documentAccess,
  profileAccess:<T>(expected:string|undefined,work:DocumentWork<T>)=>documentAccess('profile',expected,work),
  connection,
  configure:(input:unknown)=>serial(async()=>{if(!options.connection)throw new AccountError(403,'ACCOUNT_CONNECTION_MANAGED','连接地址由启动配置管理。');const result=options.connection.save(input);clear();return result;}),
  hubSession:(token:string)=>{if(connection().restartRequired||connection().configurationError){clear();return undefined;}return hubSessions.get(token);},
  nativeSession:()=>{if(connection().restartRequired||connection().configurationError){clear();return undefined;}return cookie&&user?{cookie,csrf,userId:user.id}:undefined;},
  status:()=>serial(async():Promise<AccountStatus>=>{
   try{
    const health=await compatibleHealth();
    if(cookie){try{const r=await request('/auth/me');const i=z.object({user:userSchema,csrfToken:z.string()}).parse(r.data);user=i.user;csrf=i.csrfToken;}catch(e){if(e instanceof AccountError&&e.status===401)clear();else throw e;}}
    return {available:true,authenticated:Boolean(user),user,serviceLabel,connection:connection(),server:{apiProtocol:health.apiProtocol,releaseId:typeof health.releaseId==='string'?health.releaseId.slice(0,100):undefined,generation:health.syncGeneration,scope:typeof health.controlScope==='string'?health.controlScope.slice(0,40):undefined,capabilities:Array.isArray(health.capabilities)?health.capabilities.filter((value:unknown):value is string=>typeof value==='string'&&value.length<80).slice(0,20):[]}};
   }catch(error){return {available:false,authenticated:false,serviceLabel,connection:connection(),code:error instanceof AccountError?error.code:'ACCOUNT_SERVICE_UNAVAILABLE',message:error instanceof AccountError?error.message:'账号服务暂未连接，本机学习仍可使用。'};}
  }),
  register:(input:unknown)=>serial(()=>authenticate(input,true)),
  login:(input:unknown)=>serial(()=>authenticate(input)),
  logout:(expected?:string)=>serial(async()=>{requireUser(expected);try{if(cookie)await request('/auth/logout','POST');}finally{clear();}return {ok:true};}),
  sessions:(expected?:string)=>serial(async()=>{requireUser(expected);return (await request('/auth/sessions')).data;}),
  revoke:(id:string,expected?:string)=>serial(async()=>{requireUser(expected);await request('/auth/sessions/'+z.string().uuid().parse(id),'DELETE');return {ok:true};}),
  notes:(expected?:string)=>serial(async()=>{requireUser(expected);const r=await request('/notes');return z.object({items:z.array(remoteNoteSchema)}).parse(r.data);}),
  createNote:(input:unknown,expected?:string)=>serial(async()=>{const current=requireUser(expected);writes.assertNoActive(base,current.id);const body=z.object({title:z.string().trim().min(1).max(120),body:z.string().max(20000),operationId:z.string().uuid()}).strict().parse(input);return (await request('/notes','POST',body)).data;}),
  updateNote:(id:string,input:unknown,expected?:string)=>serial(async()=>{const current=requireUser(expected);writes.assertNoActive(base,current.id);const body=z.object({title:z.string().trim().min(1).max(120),body:z.string().max(20000),revision:z.number().int().positive()}).strict().parse(input);return (await request('/notes/'+z.string().uuid().parse(id),'PUT',body)).data;}),
  removeNote:(id:string,input:unknown,expected?:string)=>serial(async()=>{
   const current=requireUser(expected);writes.assertNoActive(base,current.id);const {revision}=z.object({revision:z.number().int().positive()}).parse(input);
   // The account service requires the revision in If-Match, never a client owner ID.
   await request('/notes/'+z.string().uuid().parse(id),'DELETE',undefined,{'If-Match':String(revision)});return {ok:true};
  }),
  importNote:(input:unknown,expected?:string)=>serial(async()=>{
   const current=requireUser(expected);const {cloudId,expectedRevision}=z.object({cloudId:z.string().uuid(),expectedRevision:z.number().int().positive()}).parse(input);
   const remote=remoteNoteSchema.parse((await request('/notes/'+cloudId)).data.item);
   if(remote.revision!==expectedRevision)throw new AccountError(409,'VERSION_CONFLICT','账号笔记已更新，请刷新后再复制。');
   const legacy=current.id+':'+remote.id+':'+remote.revision,key=receiptKey(current.id,remote.id,remote.revision);
   let receipt=previousReceipt(imports,key,legacy);
   if(receipt?.noteId){const note=knowledge.get(receipt.noteId);if(!note)throw new AccountError(409,'LOCAL_COPY_REMOVED','此版本曾复制后被本机删除，不会自动恢复。');return {note,created:false};}
   if(!receipt){receipt={operationId:randomUUID()};imports.put(key,receipt);}
   return store.transaction(()=>{
    const note=knowledge.save({title:remote.title,content:remote.body,subject:'general',operationId:receipt!.operationId});
    imports.put(key,{...receipt!,noteId:note.id});return {note,created:true};
   });
  }),
  exportNote:(input:unknown,expected?:string)=>serial(async()=>{
   const current=requireUser(expected);const {localId,revision}=z.object({localId:z.string().uuid(),revision:z.number().int().positive()}).parse(input);
   const local=knowledge.get(localId);if(!local)throw new AccountError(404,'NOT_FOUND','本机笔记不存在。');
   if(local.revision!==revision)throw new AccountError(409,'VERSION_CONFLICT','本机笔记已修改，请刷新后再复制。');
   const legacy=current.id+':'+localId+':'+revision,key=receiptKey(current.id,localId,revision);
   if(store.scope<{scope:string;localId:string;localRevision:number}>('account.note_pending').all().some(item=>item.scope===base+'|'+current.id&&item.localId===localId&&item.localRevision===revision))throw new AccountError(409,'NOTE_RESULT_PENDING','此版本已有未决请求，请从账号页核对或重试原请求。');
   let receipt=previousReceipt(exports,key,legacy);if(!receipt){receipt={operationId:randomUUID()};exports.put(key,receipt);}
   const r=await request('/notes','POST',{title:local.title,body:local.content,operationId:receipt.operationId});
   const item=remoteNoteSchema.parse(r.data.item);exports.put(key,{...receipt,noteId:item.id});return {item};
  }),
 };
}
