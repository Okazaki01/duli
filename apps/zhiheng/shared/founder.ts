export type ManagementActor = { browser: string; client: string; token?: string };
export type ManagementSession = { id: string; createdAt: string; expiresAt: string; current: boolean };
export type ManagementAudit = { id: string; at: string; action: string; outcome: string; target?: string };
export type ManagedGrant = { kind: 'local-read' | 'diagnostics'; id: string; revision: number; title: string; scope: string; status: string; expiresAt: string; currentSession: boolean };
export type FounderState = {
  enabled: boolean; revision: number; session: ManagementSession | null; sessions: ManagementSession[];
  grants: ManagedGrant[]; gaps: string[]; audits: ManagementAudit[]; protectedActions: string[];
};
export type ManagementResult = { state: FounderState; token?: string; recoveryCode?: string };
export const managementActions = ['Agent 启用与工具权限扩展', '本机资料及开发诊断授权签发', '来源观察与规则启用', '可选执行组件安装', 'JSON工作副本合同批准、执行与回退', '原件写回、备份读取与显式恢复', '源码测试组件准备、合同执行与副本回退', 'Agent源码范围授权与候选采用', '修复交付记录创建与人工采用', '资料来源登记与重新启用', '本机签发身份创建与资料签名'] as const;
