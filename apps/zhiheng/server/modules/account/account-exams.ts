import {randomUUID}from 'node:crypto';
import {z}from 'zod';
import {accountExamCommandSchema,accountExamReceiptSchema,accountExamStateSchema,type AccountExamCommand,type AccountExamState}from '../../../../../packages/contracts/src/account-exams';
import type{createStore}from '../../storage';
import type{accountService}from './index';
import type{cpaLearningService}from '../cpa-learning';
import {CloudDocumentError}from './cloud-exchange';
import {syncHash}from './continuous-sync';
import type{NoteAccess}from './note-transfers';
type Context=NoteAccess;
type Pending={command:AccountExamCommand;requestHash:string;generation:string;createdAt:string};
type Ticket={id:string;fingerprint:string;operationId:string;kind:'publish'|'connect';state?:AccountExamState;publication?:ReturnType<ReturnType<typeof cpaLearningService>['accountExamPublication']>;localHash:string;origin:string;accountId:string;session:string;generation:string;expiresAt:string};
export function accountExamsService(store:ReturnType<typeof createStore>,account:ReturnType<typeof accountService>,core:ReturnType<typeof cpaLearningService>){
 const pending=store.scope<Pending>('account.exam_pending'),tickets=new Map<string,Ticket>();
 const key=(context:Context)=>context.origin+'|'+context.userId;
 const fail=(code:string,message:string)=>new CloudDocumentError(code,409,message);
 const binding=(context:Context)=>{if(!context.generation)throw fail('EXAM_GENERATION_REQUIRED','当前服务缺少恢复代次，账号模考暂不可用。');return{origin:context.origin,accountId:context.userId,generation:context.generation};};
 const localHash=(id:string)=>syncHash(core.snapshot().exams.find(exam=>exam.id===id)??null);
 const access=<T>(expected:string|undefined,work:(context:Context)=>Promise<T>|T)=>account.serviceAccess('account-exams-v1',expected,async context=>{binding(context);return work(context);});
 function active(context:Context,operationId:string){const record=pending.get(key(context));if(!record||record.command.operationId!==operationId||record.requestHash!==syncHash(record.command))throw fail('EXAM_PENDING_CHANGED','账号模考原请求已变化，请刷新。');return record;}
 async function settle(context:Context,record:Pending,input:unknown){
  const receipt=accountExamReceiptSchema.parse(input);
  if(receipt.operationId!==record.command.operationId||receipt.requestHash!==record.requestHash)throw fail('EXAM_RECEIPT_INVALID','账号模考回执与原请求不符，请保留原请求。');
  const id=record.command.kind==='publish'?record.command.publication.id:record.command.examId;
  if(receipt.status==='APPLIED'&&receipt.examId!==id)throw fail('EXAM_RECEIPT_INVALID','账号模考目标不匹配。');
  const currentState=receipt.status==='APPLIED'?accountExamStateSchema.parse((await context.request('/account-exams/'+id)).data):undefined;
  return store.transaction(()=>{
   context.assertActive();const current=active(context,record.command.operationId);if(current.requestHash!==record.requestHash)throw fail('EXAM_PENDING_CHANGED','账号模考原请求已变化。');
   if(receipt.status==='APPLIED'){
    if(currentState!.id!==id||currentState!.revision<receipt.revision)throw fail('EXAM_RECEIPT_INVALID','账号模考当前状态与回执不符。');
    core.applyAccountExamState(currentState!,binding(context));
   }
   else if(record.command.kind==='publish')core.pauseRejectedAccountExam(id,binding(context));
   store.scope('account.exam_receipts').put(key(context)+'|'+receipt.operationId,{receipt,command:record.command,at:new Date().toISOString()});
   pending.remove(key(context));return{status:'SETTLED' as const,receipt};
  });
 }
 async function send(context:Context,record:Pending){return settle(context,record,(await context.request('/account-exams/commands','POST',record.command)).data);}
 function savePending(context:Context,command:AccountExamCommand){
  const b=binding(context);if(pending.get(key(context)))throw fail('EXAM_RESULT_PENDING','请先核对上一条账号模考请求。');
  const record={command,requestHash:syncHash(command),generation:b.generation,createdAt:new Date().toISOString()};pending.put(key(context),record);return record;
 }
 function remember(context:Context,data:Pick<Ticket,'kind'|'publication'|'state'>){
  for(const[id,ticket]of tickets)if(Date.parse(ticket.expiresAt)<=Date.now()||ticket.session!==context.session)tickets.delete(id);
  if(tickets.size>=8)throw fail('EXAM_PREVIEW_LIMIT','请先完成或取消已有账号模考预览。');
  const id=data.kind==='publish'?data.publication!.id:data.state!.id;
  const values={...data,id:randomUUID(),operationId:randomUUID(),localHash:localHash(id),origin:context.origin,accountId:context.userId,session:context.session,generation:binding(context).generation,expiresAt:new Date(Date.now()+300000).toISOString()};
  const ticket={...values,fingerprint:syncHash(values)};tickets.set(ticket.id,ticket);
  const{session:_session,localHash:_localHash,...preview}=ticket;return preview;
 }
 return{
  overview:(expected?:string,query:unknown={})=>access(expected,async context=>{const{cursor}=z.strictObject({cursor:z.string().max(1000).optional()}).parse(query);return {...(await context.request('/account-exams'+(cursor?'?cursor='+encodeURIComponent(cursor):''))).data,pending:pending.get(key(context))??null,origin:context.origin,accountId:context.userId,generation:context.generation};}),
  preview:(input:unknown,expected?:string)=>access(expected,async context=>{
   const value=z.strictObject({action:z.enum(['publish','connect']),examId:z.string().uuid()}).parse(input);
   if(pending.get(key(context)))throw fail('EXAM_RESULT_PENDING','请先核对上一条账号模考请求。');
   return value.action==='publish'?remember(context,{kind:'publish',publication:core.accountExamPublication(value.examId)}):remember(context,{kind:'connect',state:accountExamStateSchema.parse((await context.request('/account-exams/'+value.examId)).data)});
  }),
  confirm:(input:unknown,expected?:string)=>access(expected,async context=>{
   const value=z.strictObject({id:z.string().uuid(),fingerprint:z.string().length(64),confirmReplaceDraft:z.literal(true)}).parse(input),ticket=tickets.get(value.id);
   if(!ticket||ticket.fingerprint!==value.fingerprint||ticket.session!==context.session||ticket.origin!==context.origin||ticket.accountId!==context.userId||ticket.generation!==context.generation||Date.parse(ticket.expiresAt)<=Date.now())throw fail('EXAM_PREVIEW_EXPIRED','账号模考预览已失效，请重新核对。');
   const id=ticket.kind==='publish'?ticket.publication!.id:ticket.state!.id;
   if(localHash(id)!==ticket.localHash)throw fail('EXAM_LOCAL_CHANGED','本机场次已有变化，请重新预览。');
   if(ticket.kind==='connect'){
    const current=accountExamStateSchema.parse((await context.request('/account-exams/'+id)).data);
    if(syncHash(current)!==syncHash(ticket.state))throw fail('EXAM_REMOTE_CHANGED','账号场次已有变化，请重新预览。');
    const result=store.transaction(()=>{context.assertActive();if(localHash(id)!==ticket.localHash)throw fail('EXAM_LOCAL_CHANGED','本机场次已有变化。');return core.applyAccountExamState(current,binding(context));});tickets.delete(value.id);return{status:'CONNECTED' as const,exam:result};
   }
   const record=store.transaction(()=>{context.assertActive();if(localHash(id)!==ticket.localHash)throw fail('EXAM_LOCAL_CHANGED','本机场次已有变化。');const record=savePending(context,{kind:'publish',operationId:ticket.operationId,publication:ticket.publication!});core.freezeAccountExam(id,binding(context));return record;});
   tickets.delete(value.id);return send(context,record);
  }),
  command:(input:unknown,expected?:string)=>access(expected,async context=>{
   const command=accountExamCommandSchema.parse(input);if(command.kind==='publish')throw fail('EXAM_PREVIEW_REQUIRED','发布本机场次需要先预览确认。');
   core.assertAccountExamBinding(command.examId,binding(context));
   const record=store.transaction(()=>{context.assertActive();return savePending(context,command);});return send(context,record);
  }),
  refresh:(input:unknown,expected?:string)=>access(expected,async context=>{
   const{examId}=z.strictObject({examId:z.string().uuid()}).parse(input);core.assertAccountExamBinding(examId,binding(context));
   const state=accountExamStateSchema.parse((await context.request('/account-exams/'+examId)).data);return{state,exam:core.applyAccountExamState(state,binding(context))};
  }),
  cancelPreview:(input:unknown,expected?:string)=>access(expected,context=>{const{id}=z.strictObject({id:z.string().uuid()}).parse(input);if(tickets.get(id)?.session===context.session)tickets.delete(id);return{cancelled:true};}),
  reconcile:(input:unknown,expected?:string)=>access(expected,async context=>{
   const value=z.strictObject({operationId:z.string().uuid(),retry:z.boolean(),requestHash:z.string().length(64).optional()}).parse(input),record=active(context,value.operationId);
   try{return settle(context,record,(await context.request('/account-exams/operations/'+value.operationId)).data);}catch(error){if((error as{code?:string}).code!=='OPERATION_NOT_FOUND')throw error;}
   if(!value.retry)return{status:'UNKNOWN' as const};
   if(record.generation!==context.generation)throw fail('EXAM_RECOVERY_GENERATION_CHANGED','恢复代次变化，原模考请求不能重发，请先隔离归档。');
   if(value.requestHash!==record.requestHash)throw fail('EXAM_RETRY_CONFIRM_REQUIRED','请核对原请求后确认重试。');return send(context,record);
  }),
  retire:(input:unknown,expected?:string)=>access(expected,context=>{const{operationId,confirmUnknown}=z.strictObject({operationId:z.string().uuid(),confirmUnknown:z.literal(true)}).parse(input);return store.transaction(()=>{context.assertActive();const record=active(context,operationId);if(record.generation===context.generation)throw fail('EXAM_RECOVERY_NOT_FENCED','当前操作仍属于有效恢复代次。');store.scope('account.exam_recovery_archive').put(key(context)+'|'+operationId,{...record,replacementGeneration:context.generation,retiredAt:new Date().toISOString(),status:'UNKNOWN_ARCHIVED'});pending.remove(key(context));return{status:'UNKNOWN_ARCHIVED',operationId,confirmUnknown};});}),
 };
}
