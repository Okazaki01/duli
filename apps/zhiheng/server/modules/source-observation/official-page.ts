import {lookup} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';
import {isPublicAddress} from '../model-gateway/security';

export function officialUrl(raw:string){
 let url:URL;try{url=new URL(raw);}catch{throw Error('SOURCE_URL_BLOCKED');}
 if(url.protocol!=='https:'||url.hostname!=='www.cicpa.org.cn'||url.username||url.password||url.hash||url.port&&url.port!=='443')throw Error('SOURCE_URL_BLOCKED');
 return url.toString();
}
function entities(s:string){return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi,(_,value:string)=>{const map:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};if(value[0]!=='#')return map[value.toLowerCase()]??'';const n=value[1].toLowerCase()==='x'?parseInt(value.slice(2),16):parseInt(value.slice(1),10);return n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):'';});}
export function pageText(body:Buffer,contentType:string){
 const charset=/charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1]??'utf-8';let html:string;
 try{html=new TextDecoder(charset,{fatal:true}).decode(body);}catch{throw Error('SOURCE_ENCODING_UNSUPPORTED');}
 const plain=/^text\/plain(?:;|$)/i.test(contentType);
 const title=plain?'官网文本':entities(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]??'官网页面').replace(/<[^>]*>/g,'').trim().slice(0,160);
 const text=(plain?html:entities(html.replace(/<!--[\s\S]*?-->/g,'').replace(/<(script|style|head|noscript|iframe|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'').replace(/<\/?(?:p|div|br|li|h[1-6]|tr|section|article)\b[^>]*>/gi,'\n').replace(/<[^>]*>/g,''))).replace(/\r\n?/g,'\n').replace(/[\t \u00a0]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim();
 if(!text||text.length>50000)throw Error('SOURCE_TEXT_SIZE');
 return {title:title||'官网页面',text};
}
type Address={address:string;family:number};
async function resolveHost(host:string,publicDns:boolean,signal:AbortSignal):Promise<Address[]>{
 if(!publicDns)return lookup(host,{all:true,verbatim:true});
 const response=await fetch('https://cloudflare-dns.com/dns-query?name='+encodeURIComponent(host)+'&type=A',{headers:{accept:'application/dns-json'},signal,redirect:'error',credentials:'omit'});
 if(!response.ok||!response.body)throw Error('SOURCE_DNS_FAILED');
 const reader=response.body.getReader(),parts:Buffer[]=[];let bytes=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>65536)throw Error('SOURCE_DNS_FAILED');parts.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
 const data=JSON.parse(Buffer.concat(parts).toString('utf8'));if(data.Status!==0)throw Error('SOURCE_DNS_FAILED');
 return (data.Answer??[]).filter((a:any)=>a.type===1&&typeof a.data==='string').map((a:any)=>({address:a.data,family:4}));
}
export async function fetchOfficialPage(raw:string,publicDns=false,signal?:AbortSignal,deps:{resolve?:typeof resolveHost;request?:typeof httpsRequest}={}){
 const url=new URL(officialUrl(raw)),deadline=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(15000)]),aborted=()=>signal?.aborted?'SOURCE_CANCELLED':'SOURCE_TIMEOUT';
 if(deadline.aborted)throw Error(aborted());
 let abortResolve:(()=>void)|undefined;
 const addresses=await Promise.race([(deps.resolve??resolveHost)(url.hostname,publicDns,deadline),new Promise<never>((_,reject)=>{abortResolve=()=>reject(Error(aborted()));deadline.addEventListener('abort',abortResolve,{once:true});})]).finally(()=>{if(abortResolve)deadline.removeEventListener('abort',abortResolve);});
 if(!addresses.length||addresses.some(a=>!isPublicAddress(a.address)))throw Error('SOURCE_PRIVATE_ADDRESS');
 if(deadline.aborted)throw Error(aborted());const pinned=addresses[0];
 return new Promise<{title:string;text:string}>((resolve,reject)=>{
  let settled=false;const done=(error?:string,value?:{title:string;text:string})=>{if(settled)return;settled=true;error?reject(Error(error)):resolve(value!);};
  const request=(deps.request??httpsRequest)(url,{method:'GET',headers:{accept:'text/html, text/plain, application/xhtml+xml','accept-encoding':'identity','user-agent':'Duli-SourceObserver/0.16'},agent:false,signal:deadline,lookup:((_host:unknown,options:any,callback:any)=>options?.all?callback(null,[pinned]):callback(null,pinned.address,pinned.family)) as any},response=>{
   const status=response.statusCode??500,type=String(response.headers['content-type']??'');
   if(status!==200||response.headers['content-range']){response.resume();done(status>=300&&status<400?'SOURCE_REDIRECT_BLOCKED':`SOURCE_HTTP_${status}`);request.destroy();return;}
   if(!/^(text\/(html|plain)|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(type)||response.headers['content-encoding']&&response.headers['content-encoding']!=='identity'){response.resume();done('SOURCE_FORMAT_UNSUPPORTED');request.destroy();return;}
   const chunks:Buffer[]=[];let size=0,ended=false;
   response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>512*1024){done('SOURCE_RESPONSE_TOO_LARGE');request.destroy();return;}chunks.push(chunk);});
   response.on('end',()=>{ended=true;if(settled)return;try{done(undefined,pageText(Buffer.concat(chunks),type));}catch(e){done((e as Error).message);}});
   response.on('error',()=>done('SOURCE_CONNECTION_FAILED'));response.on('aborted',()=>done(deadline.aborted?aborted():'SOURCE_CONNECTION_FAILED'));response.on('close',()=>{if(!ended)done(deadline.aborted?aborted():'SOURCE_CONNECTION_FAILED');});
  });
  request.on('error',()=>done(deadline.aborted?aborted():'SOURCE_CONNECTION_FAILED'));request.end();
 });
}
