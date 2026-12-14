import type {HarnessEngine} from './harness';
import {planIssues} from './chatgpt-plan';

export type HarnessLogRow={
  at:string;level:'info'|'warning'|'error';stage:'会话'|'运行环境'|'模型'|'工具'|'准备';
  message:string;step?:number;code?:string;http?:number;durationMs?:number;runId?:string;providerRequestId?:string;
};
export type HarnessLogGroup={
  id:string;at:string;engine:HarnessEngine;model?:string;reasoning?:string;
  stopConfirmed?:boolean;sessionId?:string;protocol?:string;appVersion?:string;sdkVersion?:string;rows:HarnessLogRow[];
};
export type HarnessLogPage={groups:HarnessLogGroup[];next?:string};
const descriptions:Record<string,string>={
  HARNESS_TOOL_PROTOCOL_INVALID:'工具调用的编号、顺序或参数未通过校验。这一轮已停止。',
  HARNESS_PROVIDER_UNSUPPORTED:'当前执行器无法使用所选供应商协议，请查看模型连接和执行器设置。',
  REASONING_CHAT_TOOLS_UNSUPPORTED:'这个模型的思考与工具组合需要另一种接口，请核对运行设置。',
  HARNESS_ENGINE_TOOL_BATCH_UNSUPPORTED:'当前执行器组件只接收单个工具调用，请使用支持该工具批次的执行器。',
  PROVIDER_HTTP_400:'供应商拒绝了请求格式或参数。请核对日志中的模型、接口和思考强度。',
  PROVIDER_HTTP_401:'供应商未接受本次身份凭据，请核对模型连接。',
  PROVIDER_HTTP_403:'供应商拒绝访问，请核对模型权限。',
  PROVIDER_HTTP_429:'供应商报告限流或额度不足，请核对供应商用量。',
  PROVIDER_CONNECTION_FAILED:'未能完成与供应商的连接，请查看该步发送状态。',
  PROVIDER_RESULT_UNKNOWN:'请求结果尚未确认，请先核对供应商用量和原执行记录。',
  HARNESS_FOREGROUND_REQUIRED:'本次执行需要独砺窗口保持在前台。',
  HARNESS_TOOL_LIMIT:'本轮工具调用数量已达到限制。',
  HARNESS_TOOLSET_MISMATCH:'执行器请求的工具与已核对的目录不一致。',
  HARNESS_MODEL_OUTPUT_TRUNCATED:'模型返回了长度截止信号，回答未完成。思考可能占用输出额度，可在「运行设置」调整长度或选择「仅本轮不设输出上限」后重新提问。',
  PROVIDER_EMPTY_RESPONSE:'供应商结束了响应，但没有返回正文或工具调用。',
  HARNESS_CONTEXT_TOO_LARGE:'会话超过本机单次传输容量 64 MiB，请新开会话或减少引用。',
  HARNESS_STEP_CHANGED:'这次确认对应的步骤或请求已变化，请重新核对当前步骤。',
  HARNESS_STEP_EXPIRED:'这次确认已过期，请重新准备并核对本轮请求。',
  HARNESS_DOCKER_UNAVAILABLE:'本机 Docker 暂不可用，检查 Docker Desktop 后再试。',
  HARNESS_COMPONENT_REQUIRED:'当前执行器组件尚未就绪，请打开运行设置。',
};
export function describeHarnessCode(code:string){
  if(Object.hasOwn(planIssues,code))return planIssues[code];
  if(descriptions[code])return descriptions[code];
  if(code.startsWith('HARNESS_TOOL_PROTOCOL_INVALID_')){
    const detail:Record<string,string>={INDEX:'工具流返回了无效或不连续的调用编号。',ID:'工具调用标识不完整、重复或中途变化。',ARGUMENTS:'工具参数不完整或超过允许的大小。',NAME:'模型返回了本轮未授权的工具。',MATCH:'执行器调用与模型已确认的工具指令不一致。',PAIR:'工具结果缺失、重复或对应不上模型调用。'};
    return detail[code.slice('HARNESS_TOOL_PROTOCOL_INVALID_'.length)]??descriptions.HARNESS_TOOL_PROTOCOL_INVALID;
  }
  if(/^PROVIDER_HTTP_\d{3}$/.test(code))return '供应商返回 HTTP '+code.slice(-3)+'，请核对该模型的服务状态。';
  return '此步未完成，请结合相邻日志和诊断码排查。';
}

