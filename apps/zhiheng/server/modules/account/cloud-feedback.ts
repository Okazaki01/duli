import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { FEEDBACK_POLICY,feedbackCommandSchema,feedbackContentSchema,feedbackSourceSchema,feedbackListQuerySchema,feedbackReceiptSchema,type FeedbackCommand,type FeedbackPending,type FeedbackPreview } from '../../../../../packages/contracts/src/cloud-feedback';
import type { createStore } from '../../storage';
import type { accountService } from './index';
import type { feedbackService } from '../feedback';
import type { NoteAccess } from './note-transfers';
import { seal,unseal } from '../model-gateway/security';
import { CloudDocumentError } from './cloud-exchange';
import{PROJECTION_POLICY,type ProjectionState}from'../../../../../packages/contracts/src/feedback-projection';
import type{deliveryProjectionSource}from'../repair-delivery/projection';

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Ticket={preview:FeedbackPreview;session:string;clientId:string;sourceHash?:string;projectionHash?:string};
export function cloudFeedbackClient(store:ReturnType<typeof createStore>,account:ReturnType<typeof accountService>,local:ReturnType<typeof feedbackService>,key:Buffer,controlHeaders:(id:string,context:NoteAccess)=>Record<string,string>,projection?:ReturnType<typeof deliveryProjectionSource>){
 const pending=store.scope<{encrypted:string}>('account.cloud_feedback_pending'),tickets=new Map<string,Ticket>();
 const unsubscribe=account.observeSessionClear(()=>tickets.clear());
 const scope=(context:NoteAccess)=>context.origin+'|'+context.userId;
 const fail=(code:string,message:string)=>new CloudDocumentError(code,409,message);
 function read(context:NoteAccess):FeedbackPending|null{
  const record=pending.get(scope(context));if(!record)return null;
  const value=JSON.parse(unseal(record.encrypted,key,'cloud-feedback:'+scope(context))) as FeedbackPending;
  const command=feedbackCommandSchema.parse(value.command);
  if(value.requestHash!==digest(command))throw fail('FEEDBACK_PENDING_INVALID','原反馈请求校验失败，请保留原记录。');return value;
 }
 function write(context:NoteAccess,value:FeedbackPending){pending.put(scope(context),{encrypted:seal(JSON.stringify(value),key,'cloud-feedback:'+scope(context))});}
 function source(input:z.infer<typeof feedbackSourceSchema>){const ticket=local.detail(input.ticketId).ticket;if(ticket.revision!==input.revision)throw fail('FEEDBACK_SOURCE_CHANGED','本机反馈已有变化，请重新选择并预览。');return ticket;}
 function access<T>(clientId:string,owner:string|undefined,work:(context:NoteAccess)=>Promise<T>|T,capability='account-feedback-v1'){z.string().uuid().parse(clientId);return account.serviceAccess(capability,owner,async context=>{if(!context.generation)throw fail('FEEDBACK_GENERATION_REQUIRED','当前服务缺少恢复代次。');return work(context);});}
 const request=async(context:NoteAccess,id:string,path:string,method='GET',body?:unknown)=>(await context.request('/feedback/'+path,method,body,controlHeaders(id,context))).data;
 function settle(context:NoteAccess,record:FeedbackPending,input:unknown){
  const receipt=feedbackReceiptSchema.parse(input);
  if(receipt.operationId!==record.command.operationId||receipt.requestHash!==record.requestHash||receipt.ticketId!==record.command.ticketId)throw fail('FEEDBACK_RECEIPT_INVALID','反馈回执与保存的原请求不符。');
  return store.transaction(()=>{context.assertActive();const saved=read(context);if(!saved||saved.command.operationId!==record.command.operationId||saved.requestHash!==record.requestHash)throw fail('FEEDBACK_PENDING_CHANGED','原反馈请求已变化。');if(saved.receipt&&digest(saved.receipt)!==digest(receipt))throw fail('FEEDBACK_RECEIPT_INVALID','同一反馈操作出现不同回执。');write(context,{...saved,receipt});return{status:'SETTLED' as const,receipt};});
 }
 async function send(context:NoteAccess,id:string,record:FeedbackPending){return settle(context,record,await request(context,id,'commands','POST',record.command));}
 function prepare(context:NoteAccess,command:FeedbackCommand){
  context.assertActive();if(read(context))throw fail('FEEDBACK_RESULT_PENDING','请先核对并确认收到上一条反馈操作回执。');
  const record={command,requestHash:digest(command),generation:context.generation!,createdAt:new Date().toISOString()};
  try{write(context,record);}catch{throw fail('FEEDBACK_STORAGE_UNAVAILABLE','无法保存反馈原请求，本次没有发送。');}return record;
 }
 return{
  projectionState:(id:string,target:string,input:unknown,owner?:string)=>access(id,owner,async context=>{
   const query=feedbackListQuerySchema.omit({all:true}).parse(input),params=new URLSearchParams(query as Record<string,string>);
   const state=await request(context,id,'tickets/'+z.string().uuid().parse(target)+'/projection'+(params.size?'?'+params:'')) as ProjectionState;
   state.localEvidenceStatus='not-checked';
   if(projection&&state.ownerId===context.userId&&state.snapshot)try{state.localEvidenceStatus=projection.capture(state.snapshot.source,state.snapshot.approval.id,state.snapshot.delivery?.id).observationHash===state.snapshot.observationHash?'matches':'changed';}catch{state.localEvidenceStatus='unavailable';}
   return state;
  },'feedback-projection-v1'),
  projectionOptions:(id:string,target:string,owner?:string)=>access(id,owner,async context=>{
   const state=await request(context,id,'tickets/'+z.string().uuid().parse(target)+'/projection') as ProjectionState;
   if(!projection||!state.canPublish||state.ownerId!==context.userId||!state.source)return{available:false,reason:'当前反馈缺少可用的本人本机来源。',proposals:[]};
   try{return projection.options(state.source);}catch{return{available:false,reason:'本机来源暂不可读取，请在原本机反馈中核对。',proposals:[]};}
  },'feedback-projection-v1'),
  projectionPreview:(id:string,input:unknown,owner?:string)=>access(id,owner,async context=>{
   const value=z.strictObject({ticketId:z.string().uuid(),proposalId:z.string().uuid(),deliveryId:z.string().uuid().optional()}).parse(input);
   if(!projection)throw fail('PROJECTION_LOCAL_REQUIRED','请在有原始记录的独砺桌面中建立状态投影。');
   if(read(context))throw fail('FEEDBACK_RESULT_PENDING','请先核对上一条反馈操作。');
   const state=await request(context,id,'tickets/'+value.ticketId+'/projection') as ProjectionState;
   if(!state.canPublish||state.ownerId!==context.userId||!state.source)throw fail('PROJECTION_SCOPE_CHANGED','当前反馈来源或在线范围已变化。');
   const snapshot=projection.capture(state.source,value.proposalId,value.deliveryId);
   const command=feedbackCommandSchema.parse({kind:'publish-projection',operationId:randomUUID(),ticketId:value.ticketId,expectedRevision:state.revision,expectedContentRevision:state.contentRevision,snapshot,policyVersion:PROJECTION_POLICY.version,confirmMetadata:true});
   for(const[key,ticket]of tickets)if(ticket.clientId===id||Date.parse(ticket.preview.expiresAt)<=Date.now())tickets.delete(key);if(tickets.size>=8)tickets.delete(tickets.keys().next().value!);
   const fields={id:randomUUID(),command,bytes:Buffer.byteLength(JSON.stringify(command)),expiresAt:new Date(Date.now()+300000).toISOString(),origin:context.origin,accountId:context.userId,generation:context.generation!};
   const preview={...fields,fingerprint:digest({...fields,session:context.session})};tickets.set(preview.id,{preview,session:context.session,clientId:id,projectionHash:snapshot.observationHash});return{...preview,policy:PROJECTION_POLICY};
  },'feedback-projection-v1'),
  state:(id:string,input:unknown,owner?:string)=>access(id,owner,async context=>{const value=feedbackListQuerySchema.parse(input),query=new URLSearchParams(value as Record<string,string>);return{...(await request(context,id,'tickets'+(query.size?'?'+query:''))),origin:context.origin,accountId:context.userId,generation:context.generation,pending:read(context),policy:FEEDBACK_POLICY};}),
  detail:(id:string,target:string,input:unknown,owner?:string)=>access(id,owner,context=>{const value=feedbackListQuerySchema.omit({all:true}).parse(input),query=new URLSearchParams(value as Record<string,string>);return request(context,id,'tickets/'+z.string().uuid().parse(target)+(query.size?'?'+query:''));}),
  localSources:(id:string,owner?:string)=>access(id,owner,()=>({items:local.list().map(ticket=>({id:ticket.id,revision:ticket.revision,title:ticket.title}))})),
  localDraft:(id:string,input:unknown,owner?:string)=>access(id,owner,()=>{const value=feedbackSourceSchema.parse(input),{title,description,steps,expected,actual}=source(value);return{content:feedbackContentSchema.parse({title,description,steps,expected,actual}),source:value};}),
  preview:(id:string,input:unknown,owner?:string)=>access(id,owner,context=>{
   const value=z.strictObject({kind:z.enum(['create','reopen']),content:feedbackContentSchema,source:feedbackSourceSchema.optional(),ticketId:z.string().uuid().optional(),expectedRevision:z.number().int().positive().optional()}).parse(input);
   if(read(context))throw fail('FEEDBACK_RESULT_PENDING','请先核对上一条反馈操作。');
   const sourceHash=value.source?digest(source(value.source)):undefined;
   const command=feedbackCommandSchema.parse({...value,operationId:randomUUID(),ticketId:value.kind==='create'?randomUUID():value.ticketId,policyVersion:FEEDBACK_POLICY.version,confirmSelectedText:true});
   for(const[key,ticket]of tickets)if(ticket.clientId===id||Date.parse(ticket.preview.expiresAt)<=Date.now())tickets.delete(key);
   if(tickets.size>=8)tickets.delete(tickets.keys().next().value!);
   const fields={id:randomUUID(),command,bytes:Buffer.byteLength(JSON.stringify(command)),expiresAt:new Date(Date.now()+300000).toISOString(),origin:context.origin,accountId:context.userId,generation:context.generation!};
   const preview={...fields,fingerprint:digest({...fields,session:context.session,sourceHash})};tickets.set(preview.id,{preview,session:context.session,clientId:id,sourceHash});return preview;
  }),
  confirm:(id:string,input:unknown,owner?:string)=>{
   const value=z.strictObject({id:z.string().uuid(),fingerprint:z.string().length(64),confirmSelectedText:z.literal(true)}).parse(input);
   const capability=tickets.get(value.id)?.preview.command.kind==='publish-projection'?'feedback-projection-v1':'account-feedback-v1';
   return access(id,owner,async context=>{const ticket=tickets.get(value.id),preview=ticket?.preview;
   if(!ticket||!preview||ticket.clientId!==id||preview.fingerprint!==value.fingerprint||ticket.session!==context.session||preview.origin!==context.origin||preview.accountId!==context.userId||preview.generation!==context.generation||Date.parse(preview.expiresAt)<=Date.now())throw fail('FEEDBACK_PREVIEW_EXPIRED','反馈预览已失效，请重新预览。');
   const record=store.transaction(()=>{
    if('source'in preview.command&&preview.command.source&&digest(source(preview.command.source))!==ticket.sourceHash)throw fail('FEEDBACK_SOURCE_CHANGED','本机反馈已变化，请重新预览。');
    if(preview.command.kind==='publish-projection'){
     const snapshot=preview.command.snapshot;
     let matches=false;try{matches=!!projection&&projection.capture(snapshot.source,snapshot.approval.id,snapshot.delivery?.id).observationHash===ticket.projectionHash;}catch{}
     if(!matches)throw fail('PROJECTION_SOURCE_CHANGED','批准、验证、交付或运行环境已变化，请重新预览。');
    }
    return prepare(context,preview.command);
   });tickets.delete(value.id);return send(context,id,record);
  },capability);},
  command:(id:string,input:unknown,owner?:string)=>{const command=feedbackCommandSchema.parse(input);return access(id,owner,async context=>{if(command.kind==='create'||command.kind==='reopen'||command.kind==='publish-projection')throw fail('FEEDBACK_PREVIEW_REQUIRED','提交内容需要先预览并确认。');return send(context,id,store.transaction(()=>prepare(context,command)));},command.kind.endsWith('-projection')?'feedback-projection-v1':'account-feedback-v1');},
  reconcile:(id:string,input:unknown,owner?:string)=>access(id,owner,async context=>{
   const value=z.strictObject({operationId:z.string().uuid(),retry:z.boolean(),requestHash:z.string().length(64).optional()}).parse(input),record=read(context);
   if(!record||record.command.operationId!==value.operationId)throw fail('FEEDBACK_PENDING_CHANGED','原反馈请求已变化。');if(record.receipt)return{status:'SETTLED' as const,receipt:record.receipt};
   try{return settle(context,record,await request(context,id,'operations/'+value.operationId));}catch(error){if((error as{code?:string}).code!=='OPERATION_NOT_FOUND')throw error;}
   if(!value.retry)return{status:'UNKNOWN' as const};
   if(record.generation!==context.generation)throw fail('FEEDBACK_RECOVERY_GENERATION_CHANGED','原请求属于恢复前代次，请核对后隔离保存。');
   if(value.requestHash!==record.requestHash)throw fail('FEEDBACK_RETRY_CONFIRM_REQUIRED','请核对原请求后确认同编号重试。');return send(context,id,record);
  }),
  received:(id:string,input:unknown,owner?:string)=>access(id,owner,context=>{const{operationId}=z.strictObject({operationId:z.string().uuid()}).parse(input);return store.transaction(()=>{context.assertActive();const record=read(context);if(!record?.receipt||record.command.operationId!==operationId)throw fail('FEEDBACK_RECEIPT_REQUIRED','请先核对原请求回执。');store.scope('account.cloud_feedback_receipts').put(scope(context)+'|'+operationId,{receipt:record.receipt,at:new Date().toISOString()});pending.remove(scope(context));return{received:true};});}),
  retire:(id:string,input:unknown,owner?:string)=>access(id,owner,context=>{const{operationId}=z.strictObject({operationId:z.string().uuid(),confirmUnknown:z.literal(true)}).parse(input);return store.transaction(()=>{context.assertActive();const record=read(context);if(!record||record.command.operationId!==operationId||record.generation===context.generation)throw fail('FEEDBACK_RECOVERY_NOT_FENCED','原请求尚未被新恢复代次隔离。');const saved=pending.get(scope(context))!;store.scope('account.cloud_feedback_recovery_archive').put(scope(context)+'|'+operationId,{...saved,retiredAt:new Date().toISOString(),generation:context.generation});pending.remove(scope(context));return{status:'UNKNOWN_ARCHIVED'};});}),
  closeLocal(){tickets.clear();unsubscribe();},
 };
}
