import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {createStore} from '../../storage';
import {fingerprint} from '../harness/protocol';
import {seal,unseal} from '../model-gateway/security';
import {
 feedbackCreateSchema,feedbackUpdateSchema,feedbackTransitionSchema,proposalInputSchema,
 feedbackDecisionSchema,feedbackVerificationSchema,
 type FeedbackTicket,type FeedbackSnapshot,type FeedbackBinding,type FeedbackProposal,type FeedbackDetail,type FeedbackHistory,
} from '../../../shared/feedback';

export const feedbackMessages:Record<string,string> = {
 FEEDBACK_INPUT_INVALID:'反馈内容或操作参数无效，请检查后重试。',
 FEEDBACK_NOT_FOUND:'找不到这个反馈。',
 FEEDBACK_PROPOSAL_NOT_FOUND:'找不到这个候选方案。',
 FEEDBACK_CHANGED:'反馈或候选版本已变化，请刷新后重试。',
 FEEDBACK_NOT_OPEN:'反馈未处于开放状态，请先重新打开。',
 FEEDBACK_TRANSITION_INVALID:'当前反馈状态不能执行此操作。',
 FEEDBACK_VERIFICATION_REQUIRED:'请先批准当前反馈版本的候选，并记录用户验证通过。',
 FEEDBACK_APPROVAL_REQUIRED:'请先批准当前版本的候选，再记录用户验证。',
 FEEDBACK_BINDING_CHANGED:'诊断快照绑定已变化，请重新授权并提交候选。',
 FEEDBACK_BINDING_UNAVAILABLE:'无法核验诊断来源，请重新打开开发者通道。',
 FEEDBACK_PROPOSAL_LIMIT:'本次诊断授权最多接收三个候选。',
 FEEDBACK_PROPOSAL_TOO_LARGE:'候选超过 48 KB，请缩小内容后重试。',
 FEEDBACK_IDEMPOTENCY_CONFLICT:'该操作标识已用于不同请求，请使用新的操作标识。',
};

type Ports = {
 authorizeDecision?:(target?:string)=>void;
 checkBinding?:(binding:FeedbackBinding)=>Promise<void>;
 checkBindingSync?:(binding:FeedbackBinding)=>void;
};
type Envelope = {id:string;encrypted:string};
type Operation<T> = {id:string;hash:string;result:T};
type History = FeedbackHistory;
const bindingSchema = z.strictObject({ticketId:z.string().uuid(),ticketRevision:z.number().int().positive(),grantId:z.string().uuid(),sourceDigest:z.string().regex(/^[a-f0-9]{64}$/),documentHash:z.string().regex(/^[a-f0-9]{64}$/)});
const idSchema = z.string().uuid();
const revisionSchema = z.number().int().positive();
function parse<T>(schema:z.ZodType<T>,raw:unknown):T {
 const result=schema.safeParse(raw);
 if(!result.success)throw Error('FEEDBACK_INPUT_INVALID');
 return result.data;
}

export function feedbackService(store:ReturnType<typeof createStore>,key:Buffer,ports:Ports) {
 function secure<T extends {id:string}>(namespace:string) {
  const repo=store.scope<Envelope>(namespace);
  const decode=(row:Envelope):T=>JSON.parse(unseal(row.encrypted,key,namespace+':'+row.id)) as T;
  return {
   get(id:string):T|undefined {const row=repo.get(id);return row?decode(row):undefined;},
   all():T[] {return repo.all().map(decode);},
   put(value:T) {repo.put(value.id,{id:value.id,encrypted:seal(JSON.stringify(value),key,namespace+':'+value.id)});},
  };
 }
 const tickets=secure<FeedbackTicket>('p64.private.tickets');
 const proposals=secure<FeedbackProposal>('p64.private.proposals');
 const operations=secure<Operation<FeedbackTicket|FeedbackProposal>>('p64.private.operations');
 const history=secure<History>('p64.private.history');
 const now=()=>new Date().toISOString();
 function record(entity:History['entity'],action:string,value:History['value']) {
  history.put({id:randomUUID(),at:now(),entity,action,value});
 }
 function ticket(id:string):FeedbackTicket {
  const value=tickets.get(parse(idSchema,id));
  if(!value)throw Error('FEEDBACK_NOT_FOUND');
  return value;
 }
 function proposal(id:string):FeedbackProposal {
  const value=proposals.get(parse(idSchema,id));
  if(!value)throw Error('FEEDBACK_PROPOSAL_NOT_FOUND');
  return value;
 }
 function openVersion(id:string,revision:number):FeedbackTicket {
  const current=ticket(id);
  if(current.status!=='open')throw Error('FEEDBACK_NOT_OPEN');
  if(current.revision!==revision)throw Error('FEEDBACK_CHANGED');
  return current;
 }
 function currentProposal(value:FeedbackProposal,contentHash:string):void {
  openVersion(value.ticketId,value.ticketRevision);
  if(value.contentHash!==contentHash)throw Error('FEEDBACK_CHANGED');
 }
 function receipt<T extends FeedbackTicket|FeedbackProposal>(id:string,hash:string):T|undefined {
  const previous=operations.get(id);
  if(previous&&previous.hash!==hash)throw Error('FEEDBACK_IDEMPOTENCY_CONFLICT');
  return previous?.result as T|undefined;
 }
 function saveReceipt<T extends FeedbackTicket|FeedbackProposal>(id:string,hash:string,result:T) {
  operations.put({id,hash,result});
 }
 function capture(id:string,revision:number):FeedbackSnapshot {
  const current=openVersion(id,parse(revisionSchema,revision));
  return {ticket:current,digest:fingerprint(current)};
 }
 function assertSnapshot(snapshot:FeedbackSnapshot):void {
  if(!snapshot||typeof snapshot!=='object'||!snapshot.ticket||typeof snapshot.digest!=='string'||fingerprint(snapshot.ticket)!==snapshot.digest)throw Error('FEEDBACK_CHANGED');
  const current=capture(snapshot.ticket.id,snapshot.ticket.revision);
  if(current.digest!==snapshot.digest)throw Error('FEEDBACK_CHANGED');
 }
 function create(raw:unknown):FeedbackTicket {
  const {operationId,...body}=parse(feedbackCreateSchema,raw),id='create:'+operationId,hash=fingerprint(body);
  return store.transaction(()=>{
   const previous=receipt<FeedbackTicket>(id,hash);if(previous)return previous;
   const at=now(),value:FeedbackTicket={id:randomUUID(),revision:1,...body,status:'open',createdAt:at,updatedAt:at};
   tickets.put(value);record('ticket','created',value);saveReceipt(id,hash,value);return value;
  });
 }
 function update(id:string,raw:unknown):FeedbackTicket {
  const {revision,...body}=parse(feedbackUpdateSchema,raw);
  return store.transaction(()=>{
   const current=openVersion(id,revision);
   const value:FeedbackTicket={...current,...body,revision:current.revision+1,updatedAt:now()};
   tickets.put(value);record('ticket','updated',value);return value;
  });
 }
 function resolution(current:FeedbackTicket):{proposalId:string;decisionRevision:number}|null {
  if(current.status!=='open')return null;
  const last=history.all().filter(h=>h.entity==='proposal'&&h.action==='verification'&&(h.value as FeedbackProposal).ticketId===current.id&&(h.value as FeedbackProposal).ticketRevision===current.revision).at(-1)?.value as FeedbackProposal|undefined;
  if(!last||last.verification?.result!=='passed')return null;
  const candidate=proposals.get(last.id);
  return candidate?.decision==='approved'&&candidate.decisionRevision===last.decisionRevision&&candidate.verification?.result==='passed'?{proposalId:candidate.id,decisionRevision:candidate.decisionRevision}:null;
 }
 function transition(id:string,raw:unknown):FeedbackTicket {
  const input=parse(feedbackTransitionSchema,raw),op='transition:'+input.operationId,hash=fingerprint({id,input});
  return store.transaction(()=>{
   const previous=receipt<FeedbackTicket>(op,hash);if(previous)return previous;
   const current=ticket(id);if(current.revision!==input.revision)throw Error('FEEDBACK_CHANGED');
   let status:FeedbackTicket['status'];
   if(input.action==='withdraw') {
    if(current.status==='withdrawn')throw Error('FEEDBACK_TRANSITION_INVALID');
    status='withdrawn';
   } else if(input.action==='reopen') {
    if(current.status==='open')throw Error('FEEDBACK_TRANSITION_INVALID');
    status='open';
   } else {
    if(current.status!=='open')throw Error('FEEDBACK_TRANSITION_INVALID');
    if(!resolution(current))throw Error('FEEDBACK_VERIFICATION_REQUIRED');
    status='resolved';
   }
   const value:FeedbackTicket={...current,status,revision:current.revision+1,updatedAt:now()};
   tickets.put(value);record('ticket',input.action,value);saveReceipt(op,hash,value);return value;
  });
 }
 function createProposal(binding:FeedbackBinding,raw:unknown,authorize:()=>void):FeedbackProposal {
  let size:number;
  try {const json=JSON.stringify(raw);if(typeof json!=='string')throw Error();size=Buffer.byteLength(json,'utf8');}
  catch {throw Error('FEEDBACK_INPUT_INVALID');}
  if(size>48*1024)throw Error('FEEDBACK_PROPOSAL_TOO_LARGE');
  const bound=parse(bindingSchema,binding),input=parse(proposalInputSchema,raw);
  const op='proposal:'+bound.grantId+':'+input.operationId,hash=fingerprint({binding:bound,input});
  return store.transaction(()=>{
   authorize();
   capture(bound.ticketId,bound.ticketRevision);
   if(input.snapshotHash!==bound.documentHash)throw Error('FEEDBACK_BINDING_CHANGED');
   const previous=receipt<FeedbackProposal>(op,hash);if(previous)return previous;
   if(proposals.all().filter(p=>p.binding.grantId===bound.grantId).length>=3)throw Error('FEEDBACK_PROPOSAL_LIMIT');
   const {operationId,snapshotHash,...content}=input;
   const value:FeedbackProposal={id:randomUUID(),ticketId:bound.ticketId,ticketRevision:bound.ticketRevision,binding:bound,content,contentHash:fingerprint(content),createdAt:now(),decision:'pending',decisionRevision:1,execution:'not-executed',publication:'not-published'};
   proposals.put(value);record('proposal','created',value);saveReceipt(op,hash,value);return value;
  });
 }
 async function decide(id:string,raw:unknown):Promise<FeedbackProposal> {
  const input=parse(feedbackDecisionSchema,raw),op='decision:'+input.operationId,hash=fingerprint({id,input});
  let checkedBinding:FeedbackBinding|undefined;
  if(input.decision==='approved') {
   ports.authorizeDecision?.();
   const before=proposal(id);currentProposal(before,input.contentHash);
   const previous=receipt<FeedbackProposal>(op,hash);
   if(!previous&&before.decisionRevision!==input.revision)throw Error('FEEDBACK_CHANGED');
   if(!ports.checkBinding||!ports.checkBindingSync)throw Error('FEEDBACK_BINDING_UNAVAILABLE');
   checkedBinding=before.binding;
   await ports.checkBinding(checkedBinding);
  }
  return store.transaction(()=>{
   if(input.decision==='approved') {
    ports.authorizeDecision?.(id);
    ports.checkBindingSync!(checkedBinding!);
   }
   const current=proposal(id);currentProposal(current,input.contentHash);
   if(checkedBinding&&fingerprint(checkedBinding)!==fingerprint(current.binding))throw Error('FEEDBACK_BINDING_CHANGED');
   const previous=receipt<FeedbackProposal>(op,hash);if(previous)return previous;
   if(current.decisionRevision!==input.revision)throw Error('FEEDBACK_CHANGED');
   const {verification,...rest}=current;
   const value:FeedbackProposal={...rest,decision:input.decision,decisionNote:input.note,decisionRevision:current.decisionRevision+1};
   proposals.put(value);record('proposal',input.decision,value);saveReceipt(op,hash,value);return value;
  });
 }
 function verify(id:string,raw:unknown):FeedbackProposal {
  const input=parse(feedbackVerificationSchema,raw),op='verification:'+input.operationId,hash=fingerprint({id,input});
  return store.transaction(()=>{
   ports.authorizeDecision?.(id);
   const current=proposal(id);currentProposal(current,input.contentHash);
   const previous=receipt<FeedbackProposal>(op,hash);if(previous)return previous;
   if(current.decisionRevision!==input.revision)throw Error('FEEDBACK_CHANGED');
   if(current.decision!=='approved')throw Error('FEEDBACK_APPROVAL_REQUIRED');
   const value:FeedbackProposal={...current,decisionRevision:current.decisionRevision+1,verification:{result:input.result,version:input.version,notes:input.notes,at:now(),source:'user-recorded'}};
   proposals.put(value);record('proposal','verification',value);saveReceipt(op,hash,value);return value;
  });
 }
 return {
  executionProposal(id:string):FeedbackProposal {return proposal(id);},
  list():FeedbackTicket[] {return tickets.all().reverse();},
  detail(id:string):FeedbackDetail {const current=ticket(id);return {ticket:current,resolution:resolution(current),proposals:proposals.all().filter(p=>p.ticketId===current.id).reverse(),history:history.all().filter(h=>h.entity==='ticket'?h.value.id===current.id:(h.value as FeedbackProposal).ticketId===current.id).reverse()};},
  create,update,transition,capture,assertSnapshot,createProposal,decide,verify,
 };
}
