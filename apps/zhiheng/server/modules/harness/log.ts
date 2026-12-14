import {describeHarnessCode,type HarnessLogGroup,type HarnessLogRow} from '../../../shared/harness-log';
import {engineOf,type HarnessSession,type HarnessStep,type HarnessActivity} from '../../../shared/harness';

export function safeLogCode(value:unknown){
  return typeof value==='string'&&/^(?:(?:HARNESS|PROVIDER|REASONING|READ|COMPOSER|EXTENSION|DULI|WORK|WORKFLOW|DOCKER|MODEL|OUTPUT|REQUEST|IDEMPOTENCY|SENSITIVE|INVALID|INTERNAL|PRIVATE|UNKNOWN|FOREIGN|TOOL)_[A-Z0-9_]{1,76}|NOT_FOUND)$/.test(value)?value:'INTERNAL_ERROR';
}
export function safeLogName(value:unknown){
  return typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,100}$/.test(value)&&!/(sk-|bearer|token|secret|password)/i.test(value)?value:undefined;
}
const uuid=(s:unknown)=>typeof s==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)?s:undefined;
export const logStateNames:Record<string,string>={starting:'正在启动',running:'执行中','awaiting-confirmation':'等待发送确认',sending:'正在发送',stopping:'正在停止','stop-unconfirmed':'停止结果未确认',succeeded:'已完成',failed:'执行失败',cancelled:'已取消',interrupted:'执行已中断'};
const runtimeEvents:Record<string,string>={'tools-loaded':'已核验本次工具目录',ready:'执行器就绪','simulated-model':'使用本机演练响应','skill-read':'已读取本轮所选技能','resource-read':'已读取本轮所选资源',stopping:'开始停止并回收运行环境','runtime-error':'运行环境报告错误'};
type Run=Pick<HarnessSession,'id'|'engine'|'createdAt'|'endedAt'|'status'|'error'|'model'|'reasoningEffort'|'stopConfirmed'|'toolCalls'|'mode'|'sdkVersion'>&{appVersion?:string};
type Internals={steps:HarnessStep[];events:HarnessSession['events'];activity?:HarnessActivity[]};
export function projectHarnessLog(run:Run,actual:Internals,providerRequests?:Map<string,{id?:string;parameter?:string;category?:string}>):HarnessLogGroup{
  const rows:HarnessLogRow[]=[],numbers=new Map(actual.steps.map(s=>[s.id,s.number]));
  let protocol:string|undefined,effort=safeLogName(run.reasoningEffort);
  const add=(at:string|undefined,stage:HarnessLogRow['stage'],message:string,extra:Partial<HarnessLogRow>={})=>{
    if(at)rows.push({at,stage,level:'info',message,...extra,durationMs:extra.durationMs===undefined?undefined:Math.round(extra.durationMs)});
  };
  add(run.createdAt,'会话',run.mode==='live'?'已创建前台模型会话':'已创建本机演练');
  for(const e of actual.events){
    const step=e.stepId?numbers.get(e.stepId):undefined;
    if(Object.hasOwn(runtimeEvents,e.kind))add(e.at,'运行环境',runtimeEvents[e.kind],{step});
    if(e.kind==='tool-review')add(e.at,'工具','等待批准额外权限',{step});
    if(e.kind==='tool-decision')add(e.at,'工具',e.message==='已允许本批工具操作'?'用户已允许本批操作':'用户已拒绝本批操作',{step});
    if(e.kind==='confirmation-rejected'){
      const code=safeLogCode(e.message);
      add(e.at,'模型','未通过本步发送确认。'+describeHarnessCode(code),{level:'warning',step,code});
    }
  }
  for(const s of actual.steps){
    const step=s.number;let wire='';
    if(s.bodyJson){try{
      const body=JSON.parse(s.bodyJson);
      if(Array.isArray(body.messages))protocol='Chat Completions';else if(Array.isArray(body.input))protocol='Responses';
      effort=safeLogName(body.reasoning?.effort??body.reasoning_effort)??(body.thinking?.type==='disabled'?'off':effort);
      if(protocol)wire=' · '+protocol+(body.stream===true?' · 流式':'')+(Array.isArray(body.tools)?' · '+body.tools.length+' 项工具':'');
    }catch{/* Legacy records can lack a structured outbound preview. */}}
    add(s.preparedAt,'模型','准备第 '+step+' 步'+wire,{step});
    const runId=uuid(s.runId);
    add(s.dispatchedAt,'模型',actual.events.some(e=>e.kind==='direct-send'&&e.stepId===s.id)?'已按本轮授权直接发送':'已按本步确认发送请求',{step,runId});
    if(s.completedAt||s.error){
      const code=s.error?safeLogCode(s.error):undefined;
      const http=code&&/^PROVIDER_HTTP_\d{3}$/.test(code)?Number(code.slice(-3)):undefined;
      const usage=s.usage?' · 输出 '+s.usage.outputTokens+' token':'';
      const remote=runId?providerRequests?.get(runId):undefined;
      const field=remote?.parameter?' · 供应商标出的参数 '+remote.parameter:'';
      const category=remote?.category?' · '+remote.category:'';
      const limit=s.maxOutputTokens!=null?' · 本步上限 '+s.maxOutputTokens+' token':'';
      add(s.completedAt??run.endedAt,'模型',(code?describeHarnessCode(code):'模型步骤已返回')+usage+limit+field+category,{
        level:code?'error':'info',step,code,http,runId,durationMs:s.durationMs,providerRequestId:remote?.id});
    }
  }
  for(const a of actual.activity??[])if(a.kind==='tool'){
    const name=safeLogName(a.toolName),step=a.stepId?numbers.get(a.stepId):undefined;
    add(a.at,'工具',name?'接收工具调用 · '+name:'开始接收工具调用',{step});
    add(a.startedAt,'工具','开始执行'+(name?' · '+name:''),{step});
    if(a.completedAt)add(a.completedAt,'工具',(a.status==='failed'?'执行失败':'工具执行已返回')+(name?' · '+name:''),{
      step,level:a.status==='failed'?'error':'info',durationMs:a.durationMs,code:a.error?safeLogCode(a.error):undefined});
  }
  if(run.endedAt||run.status==='stop-unconfirmed'){
    const code=run.error?safeLogCode(run.error):undefined;
    add(run.endedAt??actual.events.at(-1)?.at,'会话',(logStateNames[run.status]??'状态待核对')+' · 实际工具调用 '+run.toolCalls+' 次 · '+(run.stopConfirmed?'已确认停止':'停止状态未确认'),{level:code?'error':run.status==='succeeded'?'info':'warning',code});
  }
  return {id:run.id,sessionId:run.id,at:run.createdAt,engine:engineOf(run),model:safeLogName(run.model),appVersion:safeLogName(run.appVersion),sdkVersion:safeLogName(run.sdkVersion),reasoning:effort,protocol,stopConfirmed:run.stopConfirmed,rows:rows.sort((a,b)=>a.at.localeCompare(b.at))};
}

