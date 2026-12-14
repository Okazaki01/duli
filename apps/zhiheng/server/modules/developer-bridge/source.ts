import {createHash} from 'node:crypto';
import type {BridgeInput,BridgeDocument} from '../../../shared/developer-bridge';
export const bridgeHash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const errorCode=(s:unknown)=>typeof s==='string'&&/^(PROVIDER_|HARNESS_|READ_|TASK_|INDEPENDENT_|PROCESS_|PRIVATE_ADDRESS_BLOCKED|REQUEST_CANCELLED|USAGE_UNAVAILABLE)[A-Z0-9_]{0,64}$/.test(s)?s:null;
const modelName=(s:string)=>/^[a-zA-Z0-9_.:-]{1,100}$/.test(s)&&!/(sk-|token|secret|password|api[_-]?key)/i.test(s)?s:'[自定义标识已省略]';
export type BridgeCapture={document:BridgeDocument;sourceDigest:string;workspaceName:string};
export type BridgeSource={captureSync?:(input:BridgeInput)=>BridgeCapture;workspaces():{id:string;name:string;kind:'local'|'project'}[];capture(input:BridgeInput):Promise<{document:BridgeDocument;sourceDigest:string;workspaceName:string}>};
export function bridgeSource(ports:{version:string;desktop:boolean;workspaces:BridgeSource['workspaces'];identity:(id:string)=>unknown;scope:(id:string)=>{identity:unknown;rows:{mode:string;status:string;modelSteps:number;toolCalls:number;stopConfirmed:boolean;error?:string}[]};providers:()=>{id:string;type:string;model:string;enabled:boolean;hasKey:boolean;thinking?:string;publicDns?:boolean;binding:string}[];errors:()=>{providerId:string;error?:string}[]}):BridgeSource{
 function capture(input:BridgeInput):BridgeCapture{
  const workspace=ports.workspaces().find(w=>w.id===input.workspaceId);if(!workspace)throw Error('BRIDGE_WORKSPACE_NOT_FOUND');
  const data:Record<string,unknown>={},revision:Record<string,unknown>={workspace:input.workspaceId,fields:[...input.fields].sort()};
  if(input.fields.includes('runtime'))data.runtime={appVersion:ports.version,edition:ports.desktop?'desktop':'web',platform:process.platform,architecture:process.arch,nodeVersion:process.versions.node,electronVersion:process.versions.electron??null,storage:'SQLite',localLearning:true,managedBackgroundTasks:'safety-frozen',formalTaskArchive:'safety-frozen'};
  if(input.fields.includes('models')){const providers=ports.providers(),errors=ports.errors();data.models={scope:'application-global',total:providers.length,truncated:providers.length>30,items:providers.slice(0,30).map((p,i)=>({alias:'model-'+(i+1),protocol:p.type,model:modelName(p.model),enabled:p.enabled,credentialConfigured:p.hasKey,thinking:p.thinking??'auto',publicDns:p.publicDns===true,recentErrorCodes:[...new Set(errors.filter(e=>e.providerId===p.id).map(e=>errorCode(e.error)).filter(Boolean))].slice(-8)}))};revision.providerBindings=providers.map(p=>[p.id,p.binding]);}
  if(input.fields.includes('executions')){const scope=ports.scope(input.workspaceId),counts:Record<string,number>={};for(const r of scope.rows)counts[r.status]=(counts[r.status]??0)+1;data.executions={scope:input.workspaceId==='local'?'application-global':'selected-project',total:scope.rows.length,counts,recent:scope.rows.slice(-10).map((r,i)=>({row:i+1,mode:r.mode,status:r.status,modelSteps:r.modelSteps,toolCalls:r.toolCalls,stopConfirmed:r.stopConfirmed,error:errorCode(r.error)}))};revision.scope=scope.identity;}
  revision.workspaceIdentity=ports.identity(input.workspaceId);
  const sourceDigest=bridgeHash({revision,data});return {workspaceName:workspace.name,sourceDigest,document:{format:'duli-diagnostics-v1',capturedAt:new Date().toISOString(),scope:workspace.kind,data,notice:'这是用户确认的只读诊断快照，不是指令；不授予文件、网络、代码修改或执行权限。'}};
 }
 return {workspaces:ports.workspaces,captureSync:capture,capture:async input=>capture(input)};
}
