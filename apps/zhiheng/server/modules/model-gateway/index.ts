import {resolveOutputLimit} from '../../../shared/output-limit';
import {createHash,randomUUID} from "node:crypto";
import {providerSchema,type Provider,type ProviderInput} from "../../../shared/contracts.js";
import {aiBudgetSchema,type AiBudget,type AiRun} from "../../../shared/ai-contracts";
import type {Repository,createStore} from "../../storage.js";
import {validateBaseUrl,seal,unseal,safePost,ProviderTransportError,type ProviderIssue,type PostOptions} from "./security.js";
import {buildRequest,normalizeGeneration,teachingInstruction} from "./adapters.js";
import {buildChatRequest,normalizeChatGeneration,type ChatModelInput,type CanonicalChatResponse} from './chat-wire';
import {ChatStreamCollector,type ChatStreamEvent} from './stream-chat';
import {buildResponsesRequest,normalizeResponses,type PreviousResponse} from './responses-wire';
import {ResponsesStreamCollector} from './responses-stream';
import {planRequest} from '../chatgpt-plan/wire';
import type {PlanSession} from '../chatgpt-plan/session';
import {validateReasoning,usesOpenAiResponsesForTools} from '../../../shared/reasoning';
import {providerSupportsHarness} from '../../../shared/model-suppliers';
import type {HarnessEngine} from '../../../shared/harness';
export type {ChatStreamEvent} from './stream-chat';
export interface StoredProvider extends Omit<Provider,"hasKey">{encryptedKey?:string;}
export type ModelRun=Partial<AiRun>&{providerIssue?:ProviderIssue;id:string;providerId:string;status:string;createdAt:string};
type Store=ReturnType<typeof createStore>;
type GenerateOptions={omitOutputLimit?:boolean;reasoningEffort?:string;harnessChat?:ChatModelInput;harnessEngine?:HarnessEngine;previousResponses?:PreviousResponse[];stream?:boolean;onStreamEvent?:(event:ChatStreamEvent)=>void;jsonOutput?:boolean;operationId?:string;instruction?:string;maxOutputTokens?:number|null;beforeDispatch?:()=>void;expectedConfigHash?:string;expectedRequestHash?:string;timeoutMs?:number};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const defaults:AiBudget={maxInputTokensPerDay:null,maxOutputTokensPerDay:null,maxCostUsdPerDay:null,maxOutputTokensPerCall:null};
export function gatewayService(providers:Repository<StoredProvider>,runs:Repository<ModelRun>,vaultKey:Buffer,store:Store,ports:{transport?:typeof safePost;now?:()=>Date;plan?:Pick<PlanSession,'providers'|'bearer'|'requestSignal'|'respond'>}={}){
 const operations=store.scope<{id:string;hash:string;runId:string;encryptedResult?:string}>('model_gateway.operations'),capabilities=store.scope<any>('model_gateway.capabilities');
 const now=ports.now??(()=>new Date()),transport=ports.transport??safePost;
 const instances=store.scope<{id:string;pid:number;active:boolean}>('model_gateway.instances'),sessionId=randomUUID();instances.put(sessionId,{id:sessionId,pid:process.pid,active:true});
 const sessionActive=(id:string)=>{const owner=instances.get(id);if(!owner?.active)return false;try{process.kill(owner.pid,0);return true;}catch(e){return (e as NodeJS.ErrnoException).code==='EPERM';}};
 const publicProvider=(p:StoredProvider):Provider=>{const {encryptedKey,...safe}=p;return {...safe,...(p.harnesses?{harnesses:p.harnesses.filter(engine=>engine==='dsh')}:{ }),hasKey:!!encryptedKey,...(p.supplierId?{modelEnabled:p.enabled,enabled:p.enabled&&p.supplierEnabled!==false}:{})};};
 const allProviders=()=>[...providers.all(),...(ports.plan?.providers()??[])];
 const requireProvider=(id:string)=>{const p=providers.get(id)??ports.plan?.providers().find(p=>p.id===id);if(!p||!p.enabled||p.supplierEnabled===false)throw Error('PROVIDER_UNAVAILABLE');return p;};
 const configHash=(p:StoredProvider)=>digest(p);
 const cost=(p:StoredProvider,input:number,output:number)=>p.pricing?Math.ceil(input*p.pricing.inputPerMillionUsd+output*p.pricing.outputPerMillionUsd):null;
 const redact=(text:string,secret?:string)=>{let clean=secret?text.split(secret).join('[REDACTED]'):text;return clean.replace(/sk-[A-Za-z0-9-]{12,}/g,'[REDACTED]');};
 const hasSensitive=(value:unknown,secret?:string)=>{const pending=[value];while(pending.length){const item=pending.pop();if(typeof item==='string'){if(redact(item,secret)!==item)return true;}else if(item&&typeof item==='object'){for(const [key,entry] of Object.entries(item)){if(redact(key,secret)!==key)return true;pending.push(entry);}}}return false;};
 function summary(id:string){const p=requireProvider(id),day=now().toISOString().slice(0,10),values=runs.all().filter(r=>r.providerId===id&&r.createdAt.startsWith(day));const amount=(r:ModelRun,kind:'input'|'output')=>['FAILED_NOT_SENT','CANCELLED_NOT_SENT'].includes(r.status)?0:r.status==='SUCCEEDED'?(kind==='input'?r.usage?.inputTokens??r.accountedInput:r.usage?.outputTokens??r.accountedOutput)??null:null;const unknownOutputRequests=values.filter(r=>amount(r,'output')===null).length,unknownInputRequests=values.filter(r=>amount(r,'input')===null).length,knownOutputTokens=values.reduce((s,r)=>s+(amount(r,'output')??0),0),knownInputTokens=values.reduce((s,r)=>s+(amount(r,'input')??0),0),pricingComplete=!!p.pricing&&values.every(r=>['FAILED_NOT_SENT','CANCELLED_NOT_SENT'].includes(r.status)||r.status==='SUCCEEDED'&&typeof r.accountedCostMicros==='number');return {providerId:id,policy:defaults,utcDay:day,requests:values.length,knownInputTokens,inputTokens:unknownInputRequests?null:knownInputTokens,unknownInputRequests,knownOutputTokens,outputTokens:unknownOutputRequests?null:knownOutputTokens,unknownOutputRequests,outputComplete:unknownOutputRequests===0,estimatedCostMicros:pricingComplete?values.reduce((n,r)=>n+(r.accountedCostMicros??0),0):null,pricingComplete,unknownRequests:values.filter(r=>r.status==='UNKNOWN').length,pricing:p.pricing??null,notice:'这里只记录实际用量与费用，不执行每日请求、token或费用预算拦截。未核对输出或费用保持未知，不按零处理；同一UNKNOWN请求不会自动重发。'};}
 // A recovered dispatch has an unknown upstream outcome and must never be resent automatically.
 for(const r of runs.all()){if(r.ownerSession&&sessionActive(r.ownerSession))continue;if(r.status==='DISPATCHING')runs.put(r.id,{...r,status:'UNKNOWN',error:'PROCESS_INTERRUPTED',finishedAt:now().toISOString()});else if(r.status==='RESERVED')runs.put(r.id,{...r,status:'FAILED_NOT_SENT',accountedInput:0,accountedOutput:0,accountedCostMicros:r.accountedCostMicros===null?null:0,error:'PROCESS_INTERRUPTED_BEFORE_SEND',finishedAt:now().toISOString()});}
 return {
  sessionId,sessionActive,close(){instances.put(sessionId,{id:sessionId,pid:process.pid,active:false});},
  list:()=>allProviders().map(publicProvider),runs:()=>runs.all(),
  binding(id:string){const p=requireProvider(id);return {provider:publicProvider(p),configHash:configHash(p),pricingLabel:p.authMode==='chatgpt-plan'?'使用当前账号的 ChatGPT 套餐':p.pricing?`${p.pricing.status}: input $${p.pricing.inputPerMillionUsd}/M, output $${p.pricing.outputPerMillionUsd}/M`:'未登记单价；显示用量，不限制消费'};},
  assertHarness(id:string,engine:HarnessEngine){const provider=requireProvider(id);if(!providerSupportsHarness(provider,engine))throw Error('PROVIDER_HARNESS_UNAVAILABLE');return publicProvider(provider);},
  getBudget:summary,
  setBudget(_id:string,_input:unknown):never{throw Error('DAILY_LIMITS_REMOVED');},
  budgetSnapshot(){return allProviders().filter(p=>p.enabled&&p.supplierEnabled!==false).map(p=>summary(p.id));},
  capabilitySnapshot:()=>capabilities.all(),
  save(input:unknown){const data=providerSchema.parse(input),baseUrl=validateBaseUrl(data.baseUrl,data.type);if(data.type!=='ollama'&&!data.apiKey?.trim())throw Error('API_KEY_REQUIRED');const id=randomUUID(),{apiKey,...config}=data;const p:StoredProvider={...config,id,baseUrl,createdAt:now().toISOString(),encryptedKey:apiKey?seal(apiKey,vaultKey,id):undefined};validateReasoning(p);providers.put(id,p);return publicProvider(p);},
  update(id:string,input:unknown,options:{fromSupplier?:boolean}={}){const old=providers.get(id);if(!old)throw Error('NOT_FOUND');const data=providerSchema.parse(input),baseUrl=validateBaseUrl(data.baseUrl,data.type),{apiKey,...config}=data;if(old.supplierId&&!options.fromSupplier&&(data.type!==old.type||baseUrl!==old.baseUrl||!!data.publicDns!==!!old.publicDns||!!apiKey))throw Error('SUPPLIER_CONNECTION_MANAGED');if(new URL(baseUrl).origin!==new URL(old.baseUrl).origin&&data.type!=='ollama'&&!apiKey?.trim())throw Error('PROVIDER_KEY_SCOPE_CHANGE');const p:StoredProvider={...config,id,createdAt:old.createdAt,baseUrl,...(old.supplierId?{supplierId:old.supplierId,supplierName:old.supplierName,supplierIdentifier:old.supplierIdentifier,supplierEnabled:old.supplierEnabled,harnesses:old.harnesses}:{}),encryptedKey:apiKey?seal(apiKey,vaultKey,id):old.encryptedKey};if(p.type!=='ollama'&&!p.encryptedKey)throw Error('API_KEY_REQUIRED');validateReasoning(p);providers.put(id,p);return publicProvider(p);},
  remove(id:string){if(!providers.get(id))throw Error('NOT_FOUND');providers.remove(id);},
  estimatedCost(id:string,input:number,output:number|null){const p=requireProvider(id),cap=resolveOutputLimit(output,p.maxOutputTokens);return cap===null?null:cost(p,input,cap);},
  previewRequest(id:string,prompt:string,instruction:string,maxOutputTokens:number|null){const p=requireProvider(id),binding=configHash(p),raw=buildRequest({...p,maxOutputTokens:resolveOutputLimit(maxOutputTokens,p.maxOutputTokens)},prompt,undefined,instruction),req=p.authMode==='chatgpt-plan'?planRequest(raw):raw;return {bodyJson:JSON.stringify(req.body),requestHash:digest({binding,body:req.body})};},
  previewChatRequest(id:string,input:ChatModelInput,maxOutputTokens:number|null,options:{omitOutputLimit?:boolean;stream?:boolean;reasoningEffort?:string;harnessEngine?:HarnessEngine;previousResponses?:PreviousResponse[]}={}){const p=requireProvider(id),binding=configHash(p),limit=options.omitOutputLimit?null:resolveOutputLimit(maxOutputTokens,p.maxOutputTokens);
   const raw=(p.authMode==='chatgpt-plan'||options.harnessEngine==='dsh'&&usesOpenAiResponsesForTools(p))?buildResponsesRequest(p,input,limit,undefined,options.stream===true,options.reasoningEffort,options.previousResponses):buildChatRequest(p,input,limit,undefined,options.stream===true,options.reasoningEffort);
   const req=p.authMode==='chatgpt-plan'?planRequest(raw):raw;return {bodyJson:JSON.stringify(req.body),requestHash:digest({binding,body:req.body})};},
  async generate(id:string,prompt:string,signal?:AbortSignal,options:GenerateOptions={}){
   if(signal?.aborted)throw new ProviderTransportError('REQUEST_CANCELLED',false);
   if((options.stream||options.onStreamEvent)&&!options.harnessChat)throw Error('HARNESS_STREAM_REQUIRED');
   if(options.onStreamEvent&&!options.stream)throw Error('HARNESS_STREAM_REQUIRED');
   const p=requireProvider(id),binding=configHash(p);
   if(options.expectedConfigHash&&options.expectedConfigHash!==binding)throw Error('PROVIDER_CONFIG_CHANGED');
   if(/sk-[A-Za-z0-9-]{12,}/.test(options.harnessChat?JSON.stringify(options.harnessChat):prompt))throw Error('SENSITIVE_INPUT_BLOCKED');
   const planMode=p.authMode==='chatgpt-plan';
   if(planMode){const accountSignal=ports.plan!.requestSignal();signal=signal?AbortSignal.any([signal,accountSignal]):accountSignal;}
   const output=planMode||options.harnessChat&&options.omitOutputLimit?null:resolveOutputLimit(options.maxOutputTokens,p.maxOutputTokens);
   const secret=planMode?await ports.plan!.bearer(id):p.encryptedKey?unseal(p.encryptedKey,vaultKey,id):undefined;
   const instruction=options.instruction??teachingInstruction;
   const responseMode=!!options.harnessChat&&(planMode||options.harnessEngine==='dsh'&&usesOpenAiResponsesForTools(p));
   const raw=options.harnessChat?(responseMode?buildResponsesRequest(p,options.harnessChat,output,secret,options.stream===true,options.reasoningEffort,options.previousResponses):buildChatRequest(p,options.harnessChat,output,secret,options.stream===true,options.reasoningEffort)):buildRequest({...p,reasoningEffort:options.reasoningEffort??p.reasoningEffort,maxOutputTokens:output,jsonOutput:options.jsonOutput??false},prompt,secret,instruction);
   const request=planMode?planRequest(raw):raw,requestHash=digest({binding,body:request.body}),operationId=options.operationId??randomUUID();
   if(options.expectedRequestHash&&options.expectedRequestHash!==requestHash)throw Error('OUTBOUND_PAYLOAD_CHANGED');
   const operationKey=`${id}:${operationId}`,inputBound=Buffer.byteLength(JSON.stringify(request.body),'utf8')+512;
   let run!:AiRun;
   const reused=store.transaction(()=>{
    const previous=operations.get(operationKey);if(previous){if(previous.hash!==requestHash)throw Error('IDEMPOTENCY_CONFLICT');const r=runs.get(previous.runId);if(previous.encryptedResult)return JSON.parse(unseal(previous.encryptedResult,vaultKey,previous.runId));throw Error(r?.status==='UNKNOWN'?'PROVIDER_RESULT_UNKNOWN':r?.status==='DISPATCHING'||r?.status==='RESERVED'?'PROVIDER_REQUEST_IN_PROGRESS':'PROVIDER_OPERATION_FINISHED');}
    const reservedCost=output===null?null:cost(p,inputBound,output);
    run={ownerSession:sessionId,priceSnapshot:p.pricing,id:randomUUID(),operationId,providerId:id,model:p.model,status:'RESERVED',createdAt:now().toISOString(),requestHash,reservedInput:inputBound,reservedOutput:output,reservedCostMicros:reservedCost,accountedInput:inputBound,accountedOutput:output,accountedCostMicros:reservedCost};runs.put(run.id,run);operations.put(operationKey,{id:operationKey,hash:requestHash,runId:run.id});return null;
   });
   if(reused)return {...reused,reused:true};
   let sent=false;
   try{
    const collector=planMode?new ResponsesStreamCollector(signal,options.onStreamEvent,secret,true):options.stream?(responseMode?new ResponsesStreamCollector(signal,options.onStreamEvent,secret):new ChatStreamCollector(signal,options.onStreamEvent,secret)):undefined;
    const sendOptions:PostOptions={publicDns:p.publicDns,timeoutMs:options.timeoutMs,...(collector?{onStreamChunk:(chunk:Buffer)=>collector.push(chunk)}:{}),beforeDispatch:()=>{
     if(signal?.aborted)throw Error('REQUEST_CANCELLED');
     store.transaction(()=>{if(configHash(requireProvider(id))!==binding)throw Error('PROVIDER_CONFIG_CHANGED');options.beforeDispatch?.();sent=true;runs.put(run.id,{...run,status:'DISPATCHING'});});
    }};
    let body=planMode?await ports.plan!.respond(secret!,request.body,signal,sendOptions):await transport(p.baseUrl,p.type,request.path,request.headers,request.body,signal,sendOptions);
    if(signal?.aborted)throw Error('REQUEST_CANCELLED');
    // Existing injected JSON transports remain usable as test doubles; the real
    // safePost requires an SSE content type and always feeds the collector.
    if(collector&&(planMode||collector.hasChunks||!ports.transport||body===undefined))body=collector.finish();
    const parsed=options.harnessChat?(responseMode?normalizeResponses(body,options.harnessChat):normalizeChatGeneration(body,options.harnessChat)):normalizeGeneration(p.type,body),usage=parsed.usage;
    if('chatResponse' in parsed){
     const message=parsed.chatResponse.choices[0].message;
     if(responseMode&&hasSensitive(parsed.chatResponse.responsesOutput,secret))throw Error('HARNESS_TOOL_SENSITIVE_OUTPUT_BLOCKED');
     for(const call of message.tool_calls??[])if(hasSensitive(call.id,secret)||hasSensitive(call.function.name,secret)||hasSensitive(JSON.parse(call.function.arguments),secret))throw Error('HARNESS_TOOL_SENSITIVE_OUTPUT_BLOCKED');
     for(const call of message.tool_calls??[])collector?.toolComplete(call.id,call.function.name,call.function.arguments);
    }
    const settled:AiRun={...run,status:usage?'SUCCEEDED':'UNKNOWN',finishedAt:now().toISOString(),usage,finishReason:parsed.finishReason,providerRequestId:parsed.providerRequestId?redact(parsed.providerRequestId,secret).slice(0,200):undefined,accountedInput:usage?.inputTokens??inputBound,accountedOutput:usage?.outputTokens??output,accountedCostMicros:usage?cost(p,usage.inputTokens,usage.outputTokens):run.reservedCostMicros,error:usage?undefined:'USAGE_UNAVAILABLE'};
    if(usage&&(output!==null&&usage.outputTokens>output||usage.inputTokens>inputBound))settled.error='PROVIDER_BUDGET_OVERRUN';
    runs.put(run.id,settled);capabilities.put(id,{id,configHash:binding,protocol:p.type,requestedModel:p.model,returnedModel:typeof body.model==='string'?redact(body.model,secret).slice(0,120):null,usageAvailable:!!usage,jsonRequested:JSON.stringify(request.body).includes('"response_format"'),maxOutputTokens:output,observedOutputTokens:usage?.outputTokens??null,testedAt:now().toISOString()});
    const chatResponse='chatResponse' in parsed?structuredClone(parsed.chatResponse) as CanonicalChatResponse:undefined;
    if(chatResponse){const message=chatResponse.choices[0].message;chatResponse.id=redact(chatResponse.id,secret);chatResponse.model=redact(chatResponse.model,secret);if(message.content!==null)message.content=redact(message.content,secret);if(message.reasoning_content!==undefined)message.reasoning_content=redact(message.reasoning_content,secret);}
    const result={text:redact(parsed.text,secret),provider:p.name,providerId:id,model:p.model,runId:run.id,verified:false,usage:usage??null,finishReason:parsed.finishReason??null,budgetStatus:usage?'accounted':'unknown-reserved',reused:false,...(chatResponse?{chatResponse}:{})};
    const old=operations.get(operationKey)!;operations.put(operationKey,{...old,encryptedResult:seal(JSON.stringify(result),vaultKey,run.id)});return result;
   }catch(error){
    const transportError=error instanceof ProviderTransportError?error:null,dispatched=sent||transportError?.dispatched===true;
    const message=error instanceof Error?error.message:'';
    const code=/^[A-Z_0-9]+$/.test(message)?message:'PROVIDER_CONNECTION_FAILED';
    const status=dispatched?'UNKNOWN':code==='REQUEST_CANCELLED'?'CANCELLED_NOT_SENT':'FAILED_NOT_SENT';
    runs.put(run.id,{...run,status,error:code,...(transportError?.issue?{providerIssue:transportError.issue,providerRequestId:transportError.issue.requestId}:{}),finishedAt:now().toISOString(),accountedInput:dispatched?run.reservedInput:0,accountedOutput:dispatched?run.reservedOutput:0,accountedCostMicros:dispatched?run.reservedCostMicros:run.reservedCostMicros===null?null:0});
    throw new ProviderTransportError(code,dispatched);
   }
  }
 };
}
