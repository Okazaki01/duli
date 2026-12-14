import type { ProviderInput } from '../../../shared/contracts';
import {validateReasoning} from '../../../shared/reasoning';
import {harnessTransportBytes} from '../../../shared/harness-transport';
import {validateChatInput,normalizeChatGeneration,type ChatModelInput} from './chat-wire';

export type PreviousResponse={callId:string;output:unknown[]};
type Provider=Pick<ProviderInput,'type'|'model'|'thinking'> & Partial<Pick<ProviderInput,'baseUrl'|'reasoning'|'reasoningEffort'>>;
type RawItem=Record<string,unknown>;

function isObject(value:unknown):value is RawItem{return !!value&&typeof value==='object'&&!Array.isArray(value);}
function stable(value:unknown):string{
  if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
  if(isObject(value))return '{'+Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+stable(v)).join(',')+'}';
  return JSON.stringify(value);
}
function outputs(raw:unknown){
  if(!Array.isArray(raw)||raw.length>16)throw Error('HARNESS_MODEL_RESPONSE_INVALID');
  if(Buffer.byteLength(JSON.stringify(raw),'utf8')>harnessTransportBytes)throw Error('RESPONSE_TOO_LARGE');
  let text='',reasoning='';const calls:{id:string;type:'function';function:{name:string;arguments:string}}[]=[];
  for(const item of raw){
    if(!isObject(item)||typeof item.type!=='string')throw Error('HARNESS_MODEL_RESPONSE_INVALID');
    if(item.type==='reasoning'){
      if(item.encrypted_content!=null&&typeof item.encrypted_content!=='string')throw Error('HARNESS_MODEL_RESPONSE_INVALID');
      if(item.summary!=null&&!Array.isArray(item.summary))throw Error('HARNESS_MODEL_RESPONSE_INVALID');
      for(const part of item.summary??[])if(isObject(part)&&part.type==='summary_text'&&typeof part.text==='string')reasoning+=part.text;else throw Error('HARNESS_MODEL_RESPONSE_UNSUPPORTED');
    }else if(item.type==='message'){
      if(item.role!=='assistant'||!Array.isArray(item.content))throw Error('HARNESS_MODEL_RESPONSE_INVALID');
      for(const part of item.content)if(isObject(part)&&part.type==='output_text'&&typeof part.text==='string')text+=part.text;else throw Error('HARNESS_MODEL_RESPONSE_UNSUPPORTED');
    }else if(item.type==='function_call'){
      if(typeof item.call_id!=='string'||typeof item.name!=='string'||typeof item.arguments!=='string')throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
      calls.push({id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}});
    }else throw Error('HARNESS_MODEL_RESPONSE_UNSUPPORTED');
  }
  if(calls.length>1)throw Error('HARNESS_MODEL_RESPONSE_INVALID');
  return {text,reasoning,calls};
}

export function buildResponsesRequest(provider:Provider,input:unknown,maxTokens:number|null,key?:string,stream=false,effort?:string,previousResponses:PreviousResponse[]=[]){
  const chat=validateChatInput(input),inputItems:unknown[]=[],used=new Set<string>();
  for(const m of chat.messages){
    if(m.role==='tool'){inputItems.push({type:'function_call_output',call_id:m.tool_call_id,output:m.content});continue;}
    if(m.role==='assistant'&&m.tool_calls?.length){
      if(m.tool_calls.length!==1)throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
      const call=m.tool_calls[0],matches=previousResponses.filter(p=>p.callId===call.id),prior=matches[0];
      if(matches.length!==1||used.has(call.id))throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
      const value=outputs(prior.output),old=value.calls[0];
      if(value.calls.length!==1||old.id!==call.id||old.function.name!==call.function.name||(value.text||'')!==(m.content??''))throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
      let a,b;try{a=JSON.parse(old.function.arguments);b=JSON.parse(call.function.arguments);}catch{throw Error('HARNESS_TOOL_PROTOCOL_INVALID');}
      if(stable(a)!==stable(b))throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
      used.add(call.id);inputItems.push(...prior.output);
      continue;
    }
    inputItems.push({role:m.role,content:m.content??''});
  }
  const {profile,value:selected}=validateReasoning(provider,effort);
  const tools=chat.tools.map(t=>({type:'function',name:t.function.name,description:t.function.description,parameters:t.function.parameters,strict:false}));
  const headers:Record<string,string>=key?{Authorization:'Bearer '+key}:{};
  return {path:'/responses',headers,body:{
    model:provider.model,input:inputItems,...(tools.length?{tools,tool_choice:'auto',parallel_tool_calls:false}:{}),
    ...(profile?{reasoning:{...(selected?{effort:selected==='off'?'none':selected}:{}),...(selected==='off'?{}:{summary:'auto'})}}:{}),
    include:['reasoning.encrypted_content'],store:false,stream,
    ...(maxTokens===null?{}:{max_output_tokens:maxTokens}),
  }};
}

export function normalizeResponses(body:unknown,chat:ChatModelInput){
  if(!isObject(body)||typeof body.id!=='string'||typeof body.model!=='string')throw Error('HARNESS_MODEL_RESPONSE_INVALID');
  const decoded=outputs(body.output);
  if(body.status!=='completed'&&body.status!=='incomplete')throw Error('HARNESS_MODEL_RESPONSE_INVALID');
  if(body.status==='incomplete'&&(!isObject(body.incomplete_details)||body.incomplete_details.reason!=='max_output_tokens'))throw Error('HARNESS_MODEL_RESPONSE_INVALID');
  const usage=isObject(body.usage)?{prompt_tokens:body.usage.input_tokens,completion_tokens:body.usage.output_tokens,total_tokens:body.usage.total_tokens}:undefined;
  const finish=body.status==='incomplete'?'length':decoded.calls.length?'tool_calls':'stop';
  const shaped={id:body.id,model:body.model,choices:[{index:0,message:{role:'assistant',content:decoded.text||null,...(decoded.reasoning?{reasoning_content:'【模型思考摘要】\n'+decoded.reasoning}:{}),...(decoded.calls.length?{tool_calls:decoded.calls}:{})},finish_reason:finish}],usage};
  const result=normalizeChatGeneration(shaped,chat);
  return {...result,chatResponse:{...result.chatResponse,responsesOutput:body.output as unknown[]}};
}

