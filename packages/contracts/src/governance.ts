import { z } from 'zod';

export const controlScopeSchema = z.enum(['account-security', 'platform-admin']);
export const reauthenticationSchema = z.strictObject({ password: z.string().min(1).max(128), scope: controlScopeSchema });
export const changePasswordSchema = z.strictObject({ newPassword: z.string().min(12).max(128), operationId: z.string().uuid() });
export const roleCommandSchema = z.strictObject({
  operationId: z.string().uuid(), targetId: z.string().uuid(), active: z.boolean(),
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), reason: z.string().trim().min(1).max(200).refine(value => !/[\u0000\uD800-\uDFFF]/u.test(value), '理由包含无法保存的字符'),
});
export const auditQuerySchema = z.strictObject({ before: z.string().refine(value=>/^[1-9][0-9]{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n,'审计页码无效或超出范围').optional(), all: z.enum(['0', '1']).optional() });
export type ControlScope = z.infer<typeof controlScopeSchema>;
export type RoleCommand = z.infer<typeof roleCommandSchema>;
export type SecurityState = {
  accountId: string; credentialRevision: number; role: { name: 'platform_admin'; active: boolean; revision: number };
  initialized: boolean; controlSession: { scope: ControlScope; expiresAt: string } | null;
};
export type GovernanceReceipt = { operationId: string; requestHash: string; status: 'APPLIED' | 'REJECTED';
  code?: string; targetId: string; active?: boolean; revision?: number; kind: 'role' | 'password' };
export type GovernanceAudit = { items: Array<{ id: string; actorId: string | null; subjectId: string | null;
  action: string; outcome: 'ALLOW' | 'DENY'; reason: string; operationId: string | null; at: string }>; nextCursor: string | null };
