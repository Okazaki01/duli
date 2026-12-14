import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import ipaddr from "ipaddr.js";
import {harnessTransportBytes} from '../../../shared/harness-transport';
import {isOfficialOpenAi} from '../../../shared/reasoning';
export function isPublicAddress(address: string) {
  try {
    return (
      ipaddr.process(address.replace(/^\[|\]$/g, "")).range() === "unicast"
    );
  } catch {
    return false;
  }
}
export function validateBaseUrl(value: string, type: string) {
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search)
    throw new Error("URL_UNSAFE");
  if (/\/(chat\/completions|responses|messages|chat)\/?$/.test(url.pathname))
    throw new Error("USE_BASE_URL");
  if (type === "ollama") {
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.port !== "11434" ||
      !["/api", "/api/"].includes(url.pathname)
    )
      throw new Error("LOCAL_URL_NOT_ALLOWED");
  } else {
    if (url.protocol !== "https:" || (url.port && url.port !== "443"))
      throw new Error("HTTPS_REQUIRED");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      (ipaddr.isValid(host) && !isPublicAddress(host))
    )
      throw new Error("PRIVATE_ADDRESS_BLOCKED");
  }
  return url.toString().replace(/\/$/, "");
}
export function seal(secret: string, key: Buffer, aad: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data]
    .map((b) => b.toString("base64"))
    .join(".");
}
export function unseal(value: string, key: Buffer, aad: string) {
  const [iv, tag, data] = value.split(".").map((s) => Buffer.from(s, "base64"));
  const cipher = createDecipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(data), cipher.final()]).toString("utf8");
}
export type ProviderIssue = {parameter?:string;category?:string;requestId?:string};
const knownFields=new Set(['model','messages','role','content','input','type','tools','function','parameters','arguments','name','tool_choice','parallel_tool_calls','reasoning','effort','reasoning_effort','thinking','max_tokens','max_output_tokens','max_completion_tokens','stream','stream_options','include_usage','store','include','text','format','response_format','instructions','temperature','top_p','strict','required','properties','additionalProperties','tool_call_id','tool_calls']);
const knownIssues=new Set(['invalid_request_error','invalid_request','invalid_value','invalid_type','unsupported_value','unsupported_parameter','invalid_api_key','authentication_error','rate_limit_exceeded','insufficient_quota','model_not_found','context_length_exceeded','server_error','permission_error','invalid_function_parameters','missing_required_parameter']);
export function providerIssue(body:unknown,header:unknown):ProviderIssue{
  const e=(body as {error?:{param?:unknown;code?:unknown;type?:unknown}}|null)?.error;
  const category=[e?.code,e?.type].find((v):v is string=>typeof v==='string'&&knownIssues.has(v));
  const param=e?.param,parameter=typeof param==='string'&&param.length<=128&&/^[a-z_][a-z0-9_.\[\]]*$/.test(param)&&param.replace(/\[\d{1,4}\]/g,'').split('.').every(s=>knownFields.has(s))?param:undefined;
  const id=typeof header==='string'&&/^(?:req_[0-9a-f]{12,80}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(header)?header:undefined;
  return {...(category?{category}:{}),...(parameter?{parameter}:{}),...(id?{requestId:id}:{})};
}
export class ProviderTransportError extends Error {
  constructor(code:string,readonly dispatched:boolean,readonly issue?:ProviderIssue){super(code);this.name='ProviderTransportError';}
}
export type PostOptions={publicDns?:boolean;timeoutMs?:number;beforeDispatch?:()=>void;onStreamChunk?:(chunk:Buffer)=>void};
async function publicAddresses(host:string,signal?:AbortSignal){
  // Fixed resolver receives only the public hostname, never provider headers or request bodies.
  const response=await fetch('https://cloudflare-dns.com/dns-query?name='+encodeURIComponent(host)+'&type=A',{headers:{accept:'application/dns-json'},signal:signal?AbortSignal.any([signal,AbortSignal.timeout(5000)]):AbortSignal.timeout(5000),redirect:'error'});
  if(!response.ok)throw Error('PROVIDER_CONNECTION_FAILED');
  const data=await response.json() as {Status?:number;Answer?:{type:number;data:string}[]};
  if(data.Status!==0)throw Error('PROVIDER_CONNECTION_FAILED');
  return (data.Answer??[]).filter(a=>a.type===1).map(a=>({address:a.data,family:4}));
}
type Address={address:string;family:number};
type Resolvers={system:(host:string)=>Promise<Address[]>;public:(host:string,signal?:AbortSignal)=>Promise<Address[]>};
const defaultResolvers:Resolvers={
  system:host=>lookup(host.replace(/^\[|\]$/g,''),{all:true,verbatim:true}),
  public:publicAddresses,
};
// Resolution is completed and every candidate checked before a request or its
// authorization headers can be sent. Only the exact official OpenAI origin may
// fall back automatically; the request itself is never retried here.
export async function resolveProviderAddresses(url:URL,type:string,signal?:AbortSignal,publicDns=false,
  resolvers:Resolvers=defaultResolvers,timeoutCode='PROVIDER_TIMEOUT'):Promise<Address[]>{
  if(signal?.aborted)throw new ProviderTransportError('REQUEST_CANCELLED',false);
  if(type==='ollama')return [{address:'127.0.0.1',family:4}];
  const automatic=!publicDns&&['openai-chat','openai-responses'].includes(type)&&isOfficialOpenAi({baseUrl:url.href});
  const resolve=async(usePublic:boolean)=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([
      usePublic?resolvers.public(url.hostname,signal):resolvers.system(url.hostname),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('PROVIDER_TIMEOUT')),5000);}),
    ]);}finally{clearTimeout(timer);}
  };
  const safeResolve=async(usePublic:boolean)=>{
    try{return await resolve(usePublic);}catch(error){
      throw new ProviderTransportError(signal?.aborted?'REQUEST_CANCELLED':(error as Error).message==='PROVIDER_TIMEOUT'?timeoutCode:'PROVIDER_CONNECTION_FAILED',false);
    }
  };
  let addresses:Address[];
  try{addresses=await safeResolve(publicDns);}catch(error){
    if(!automatic||signal?.aborted)throw error;
    addresses=await safeResolve(true);
    if(!addresses.length||addresses.some(item=>!isPublicAddress(item.address)))throw new ProviderTransportError('PRIVATE_ADDRESS_BLOCKED',false);
    if(signal?.aborted)throw new ProviderTransportError('REQUEST_CANCELLED',false);
    return addresses;
  }
  if(automatic&&(!addresses.length||addresses.every(item=>!isPublicAddress(item.address))))addresses=await safeResolve(true);
  if(!addresses.length||addresses.some(item=>!isPublicAddress(item.address)))throw new ProviderTransportError('PRIVATE_ADDRESS_BLOCKED',false);
  if(signal?.aborted)throw new ProviderTransportError('REQUEST_CANCELLED',false);
  return addresses;
}
export async function safeGet(baseUrl:string,type:string,path:string,headers:Record<string,string>,signal?:AbortSignal,options:PostOptions={}){
  validateBaseUrl(baseUrl,type);
  if(signal?.aborted)throw new ProviderTransportError('REQUEST_CANCELLED',false);
  const url=new URL(baseUrl.replace(/\/$/,'')+path),local=type==='ollama';
  const addresses=await resolveProviderAddresses(url,type,signal,options.publicDns,defaultResolvers,'PROVIDER_CONNECTION_FAILED');
  const pinned=addresses[0],timeout=Math.min(120000,Math.max(100,options.timeoutMs??15000));
  return new Promise<unknown>((resolve,reject)=>{
    let settled=false,timer:ReturnType<typeof setTimeout>|undefined;
    const finish=(code?:string,value?:unknown)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);
      if(code)reject(new ProviderTransportError(code,false));else resolve(value);
    };
    const request=(local?httpRequest:httpsRequest)(url,{method:'GET',headers:{accept:'application/json',...headers},signal,agent:false,
      lookup:((_host:unknown,opt:any,callback:any)=>opt?.all?callback(null,[pinned]):callback(null,pinned.address,pinned.family)) as any},response=>{
      if((response.statusCode??500)>=300){response.resume();finish(`PROVIDER_HTTP_${response.statusCode}`);return;}
      const chunks:Buffer[]=[];let size=0;
      response.on('data',(chunk:Buffer)=>{
        size+=chunk.length;
        if(size>1024*1024){finish('RESPONSE_TOO_LARGE');request.destroy();return;}
        chunks.push(chunk);
      });
      response.on('error',()=>finish('PROVIDER_CONNECTION_FAILED'));
      response.on('aborted',()=>finish('PROVIDER_CONNECTION_FAILED'));
      response.on('end',()=>{try{finish(undefined,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{finish('PROVIDER_INVALID_JSON');}});
    });
    timer=setTimeout(()=>{finish('PROVIDER_TIMEOUT');request.destroy();},timeout);
    request.on('error',error=>finish(error.name==='AbortError'?'REQUEST_CANCELLED':'PROVIDER_CONNECTION_FAILED'));
    try{
      if(signal?.aborted)throw Error('REQUEST_CANCELLED');
      options.beforeDispatch?.();
      if(signal?.aborted)throw Error('REQUEST_CANCELLED');
      request.end();
    }catch(error){finish(/^[A-Z_0-9]+$/.test((error as Error).message)?(error as Error).message:'PROVIDER_CONNECTION_FAILED');request.destroy();}
  });
}
export async function safePost(baseUrl:string,type:string,path:string,headers:Record<string,string>,body:unknown,signal?:AbortSignal,options:PostOptions={}){
  validateBaseUrl(baseUrl,type);
  if(signal?.aborted)throw new ProviderTransportError('REQUEST_CANCELLED',false);
  const url=new URL(baseUrl.replace(/\/$/,'')+path),local=type==='ollama';
  const addresses=await resolveProviderAddresses(url,type,signal,options.publicDns);
  if(signal?.aborted)throw new ProviderTransportError('REQUEST_CANCELLED',false);
  const pinned=addresses[0],payload=JSON.stringify(body),timeout=Math.min(15*60_000,Math.max(100,options.timeoutMs??(options.onStreamChunk?120000:45000)));
  return new Promise<any>((resolve,reject)=>{
    let settled=false,dispatched=false,timer:ReturnType<typeof setTimeout>|undefined;
    const done=(code?:string,value?:unknown,issue?:ProviderIssue)=>{if(settled)return;settled=true;clearTimeout(timer);code?reject(new ProviderTransportError(code,dispatched,issue)):resolve(value);};
    const req=(local?httpRequest:httpsRequest)(url,{method:'POST',headers:{'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(payload)),...headers},signal,agent:false,lookup:((_host:unknown,opt:any,cb:any)=>opt?.all?cb(null,[pinned]):cb(null,pinned.address,pinned.family)) as any},res=>{
      if((res.statusCode??500)>=300){
        const http='PROVIDER_HTTP_'+res.statusCode,requestId=res.headers['x-request-id'];
        const parts:Buffer[]=[];let bytes=0;
        res.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes<=16*1024)parts.push(chunk);
          else if(!settled){done(http,undefined,providerIssue(null,requestId));req.destroy();}});
        res.on('end',()=>{if(settled)return;let json;try{json=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{}
          done(http,undefined,providerIssue(json,requestId));});
        res.on('error',()=>done(http,undefined,providerIssue(null,requestId)));
        res.on('close',()=>done(http,undefined,providerIssue(null,requestId)));return;
      }
      if(options.onStreamChunk&&!/^text\/event-stream(?:\s*;|\s*$)/i.test(String(res.headers['content-type']??''))){res.resume();done('PROVIDER_STREAM_CONTENT_TYPE_INVALID');return;}
      const chunks:Buffer[]=[];let size=0,ended=false;
      res.on('data',(chunk:Buffer)=>{
        size+=chunk.length;
        if(!options.onStreamChunk&&size>harnessTransportBytes){done('RESPONSE_TOO_LARGE');req.destroy();return;}
        try{if(options.onStreamChunk)options.onStreamChunk(chunk);else chunks.push(chunk);}
        catch(e){const message=(e as Error)?.message;done(signal?.aborted?'REQUEST_CANCELLED':typeof message==='string'&&/^[A-Z_0-9]+$/.test(message)?message:'PROVIDER_STREAM_CALLBACK_FAILED');req.destroy();}
      });
      res.on('error',()=>done('PROVIDER_CONNECTION_FAILED'));
      res.on('aborted',()=>done(signal?.aborted?'REQUEST_CANCELLED':'PROVIDER_CONNECTION_FAILED'));
      res.on('close',()=>{if(!ended)done(signal?.aborted?'REQUEST_CANCELLED':'PROVIDER_CONNECTION_FAILED');});
      res.on('end',()=>{ended=true;if(options.onStreamChunk){done(undefined,undefined);return;}try{done(undefined,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{done('PROVIDER_INVALID_JSON');}});
    });
    // Streaming can continue as long as data arrives. Explicit deadlines are
    // respected, and the socket timeout below still bounds an idle connection.
    if(!options.onStreamChunk||options.timeoutMs!==undefined)timer=setTimeout(()=>{done('PROVIDER_TIMEOUT');req.destroy();},timeout);
    req.setTimeout(timeout,()=>{done('PROVIDER_TIMEOUT');req.destroy();});
    req.on('error',e=>done(e.name==='AbortError'?'REQUEST_CANCELLED':'PROVIDER_CONNECTION_FAILED'));
    try{if(signal?.aborted)throw Error('REQUEST_CANCELLED');options.beforeDispatch?.();if(signal?.aborted)throw Error('REQUEST_CANCELLED');dispatched=true;req.end(payload);}
    catch(e){done(/^[A-Z_0-9]+$/.test((e as Error).message)?(e as Error).message:'PROVIDER_CONNECTION_FAILED');req.destroy();}
  });
}
