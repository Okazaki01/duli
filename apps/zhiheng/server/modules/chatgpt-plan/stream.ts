import type {PostOptions} from '../model-gateway/security';
import {providerIssue,ProviderTransportError} from '../model-gateway/security';
import {planHttpCode} from '../../../shared/chatgpt-plan';

// Use the same desktop network session as model discovery, including the operating system's proxy.
// Only this official endpoint may receive a subscription credential.
export async function streamPlanResponse(fetcher:typeof fetch, token:string, body:unknown, signal:AbortSignal|undefined, options:PostOptions) {
  if (!options.onStreamChunk) throw Error('PLAN_PROTOCOL');
  const timeout = new AbortController();
  const deadline = options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined;
  const stop = AbortSignal.any([timeout.signal,...(signal?[signal]:[]),...(deadline?[deadline]:[])]);
  let timer:ReturnType<typeof setTimeout>, dispatched=false;
  const idle=()=>{clearTimeout(timer);timer=setTimeout(()=>timeout.abort(),120000);timer.unref();};
  try {
    idle(); stop.throwIfAborted();
    options.beforeDispatch?.(); stop.throwIfAborted(); dispatched=true;
    const response=await fetcher('https://api.openai.com/v1/responses',{method:'POST',redirect:'error',credentials:'omit',
      cache:'no-store',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'text/event-stream'},
      body:JSON.stringify(body),signal:stop});
    const media=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok) {
      const err=await response.json().catch(()=>null);
      throw Error(planHttpCode(err?.error?.code,response.status));
    }
    if (!response.body) throw Error('PLAN_PROTOCOL');
    const reader=response.body.getReader();
    let framing=media==='text/event-stream', prefix=Buffer.alloc(0);
    try {
      for (;;) {
        const {done,value}=await reader.read(); if (done) break;
        idle();
        const chunk=Buffer.from(value);
        if (framing) {options.onStreamChunk(chunk); continue;}
        // Some network intermediaries strip the media type. Accept only recognizable SSE framing.
        // The normal collector still has to validate the final response.completed event.
        prefix=Buffer.concat([prefix,chunk]);
        const start=prefix.toString('utf8',0,80).trimStart();
        if (/^(?:data:|event:|:)/.test(start)) {framing=true;options.onStreamChunk(prefix);prefix=Buffer.alloc(0);}
        else if (start.startsWith('{')||start.startsWith('[')||start.startsWith('<')||prefix.length>256) {
          let category=start.startsWith('<')?'plan_response_html':'plan_response_other';
          let code='PLAN_NO_STREAM';
          if (start.startsWith('{')||start.startsWith('[')) {
            category='plan_response_json';
            if (prefix.length<=65536) try {
              const parsed=JSON.parse(prefix.toString('utf8'));
              if(parsed?.error?.code){code=planHttpCode(parsed.error.code,400);category='plan_response_json_error';}
              else if(parsed?.object==='response'&&parsed.status==='completed')category='plan_completed_json_without_event';
            } catch {}
          }
          throw new ProviderTransportError(code,true,{...providerIssue(null,response.headers.get('x-request-id')),category});
        }
      }
      if (!framing) throw Error('PLAN_NO_STREAM');
    } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
  } catch(e) {
    if(e instanceof ProviderTransportError)throw e;
    const known=e instanceof Error && /^(?:PLAN_|PROVIDER_|HARNESS_|REQUEST_|OUTBOUND_)[A-Z0-9_]+$/.test(e.message);
    const code=signal?.aborted?'REQUEST_CANCELLED':timeout.signal.aborted||deadline?.aborted?'PROVIDER_TIMEOUT':known?(e as Error).message:'PLAN_NETWORK';
    throw new ProviderTransportError(code,dispatched);
  } finally {clearTimeout(timer!);}
}
