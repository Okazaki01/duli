export type PlanModel = { id: string; slug: string; name: string };
export type PlanAccount = { id: string; label: string; connected: boolean; canUsePlan: boolean };
export type ChatGptPlanState = {
  available: boolean;
  pending: boolean;
  active: string | null;
  accounts: PlanAccount[];
  models: PlanModel[];
  welcome: boolean;
  issue: string | null;
};

export const planUsageUrl = 'https://chatgpt.com/settings/usage';
export const planIssues: Record<string, string> = {
  PLAN_DESKTOP: '请在 Windows 桌面版连接自己的 ChatGPT 账号。',
  PLAN_VAULT: '当前 Windows 用户无法打开订阅凭据，请使用原 Windows 用户重试。',
  PLAN_NETWORK: '与 OpenAI 的连接未完成，请检查网络后重试。',
  PLAN_AUTH: 'OpenAI 未能完成授权，请重新登录。',
  PLAN_IDENTITY: '登录身份未通过校验，请重新发起登录。',
  PLAN_DENIED: '你已取消 OpenAI 授权。',
  PLAN_TIMEOUT: '登录等待已结束，可以重新打开浏览器。',
  PLAN_SIGNIN: '这个账号需要重新登录。',
  PLAN_SCOPE: '账号已登录。要使用套餐额度，请重新登录并允许独砺使用 ChatGPT 套餐。',
  PLAN_LIMIT: '已达到套餐或独砺的用量上限，可在 ChatGPT 用量设置中查看。',
  PLAN_ELIGIBILITY: 'OpenAI 尚未允许此账号或工作区在独砺使用套餐，请检查工作区设置。',
  PLAN_TEMPORARY: 'OpenAI 暂时无法查询套餐状态，请稍后重试。',
  PLAN_MODEL: '当前账号没有提供这个模型，请刷新模型列表。',
  PLAN_PROTOCOL: 'OpenAI 返回的数据不完整，请查看当前账号的连接状态。',
  PLAN_NO_STREAM: 'OpenAI 返回了普通响应，未收到套餐请求需要的流式完成事件。本次用量请以 ChatGPT 用量记录为准。',
  PLAN_REVOKE_UNKNOWN: '本机已退出。远端撤销未确认，可在 ChatGPT 设置中断开独砺。',
  PLAN_UNSUPPORTED: '此请求包含 ChatGPT 套餐尚不支持的能力。',
};

export function planHttpCode(code: unknown, status: number) {
  switch (code) {
    case 'invalid_grant': case 'invalid_token': case 'invalid_refresh_token': case 'token_expired':
    case 'refresh_token_expired': case 'refresh_token_invalidated': case 'refresh_token_reused':
    case 'subscription_sharing_invalid_user': return 'PLAN_SIGNIN';
    case 'subscription_sharing_usage_limit_exceeded': return 'PLAN_LIMIT';
    case 'subscription_sharing_usage_unavailable': case 'subscription_sharing_user_unavailable': return 'PLAN_TEMPORARY';
    case 'subscription_sharing_unsupported_capability': return 'PLAN_UNSUPPORTED';
    case 'subscription_sharing_user_not_eligible': case 'insufficient_scope': return 'PLAN_ELIGIBILITY';
    default: return status === 429 ? 'PLAN_LIMIT' : status === 403 ? 'PLAN_ELIGIBILITY'
      : status === 401 ? 'PLAN_SIGNIN' : status >= 500 ? 'PLAN_TEMPORARY' : 'PLAN_AUTH';
  }
}
