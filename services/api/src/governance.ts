import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { changePasswordSchema, reauthenticationSchema, roleCommandSchema, auditQuerySchema } from '../../../packages/contracts/src/governance';
import { Database } from './database';
import { Identity, hash, fail, type Principal } from './identity';

const messages: Record<string, string> = {
  SESSION_EXPIRED: '登录状态已失效，请重新登录。', GOVERNANCE_GENERATION_REQUIRED: '当前服务尚未配置身份治理恢复代次。',
  INVALID_CREDENTIALS: '密码核验失败，请重新输入。', CONTROL_SESSION_REQUIRED: '请重新核验密码并开启对应的短时安全会话。',
  ADMIN_LOGIN_REQUIRED: '请先使用当前管理员验证码重新登录。',
  PLATFORM_ADMIN_REQUIRED: '当前账号没有有效的平台管理权限。', NOT_FOUND: '未找到指定账号。',
  OPERATION_NOT_FOUND: '尚未查询到这次治理操作结果。', LAST_ADMIN_REQUIRED: '平台需要保留至少一名有效管理员。',
  VERSION_CONFLICT: '目标账号角色已有变化，请重新查询后确认。', IDEMPOTENCY_CONFLICT: '原操作编号对应的内容已变化，请保留原请求核对。',
};
export class Governance {
  private assetAccountFence: ((user: Principal, operationId: string, credentialRevision: number, requestHash: string) => Promise<void>) | undefined;
  constructor(private readonly db: Database, private readonly identity: Identity, private readonly generation?: string) {}
  setAssetAccountFence(fence: (user: Principal, operationId: string, credentialRevision: number, requestHash: string) => Promise<void>) { this.assetAccountFence = fence; }
  private actor(user: Principal) {
    if (!this.generation) fail(503, 'GOVERNANCE_GENERATION_REQUIRED', messages.GOVERNANCE_GENERATION_REQUIRED);
    return [user.id, user.sessionId, user.permissionRevision ?? 1, this.generation];
  }
  private token(value?: string) { return hash(value && /^[a-f0-9]{64}$/.test(value) ? value : ''); }
  private async query(sql: string, values: unknown[], receipt = false) {
    // Each function and its audit write form one PostgreSQL statement transaction.
    const result = (await this.db.identity.query(sql, values)).rows[0].result;
    if (result?.status === 'REJECTED' && !(receipt && result.operationId)) {
      const code = typeof result.code === 'string' ? result.code : 'GOVERNANCE_REJECTED';
      fail(code === 'SESSION_EXPIRED' ? 401 : code === 'NOT_FOUND' || code === 'OPERATION_NOT_FOUND' ? 404 : 403, code, messages[code] ?? '安全操作未完成，请核对当前会话与输入。');
    }
    return result;
  }
  state(user: Principal, token?: string) { return this.query('SELECT governance.security_state($1,$2,$3,$4,$5) result', [...this.actor(user), this.token(token)]); }
  async reauthenticate(user: Principal, input: unknown) {
    const value = reauthenticationSchema.parse(input);
    const verified = await this.identity.verifyOwnPassword(user.id, value.password);
    const token = randomBytes(32).toString('hex');
    const result = await this.query('SELECT governance.issue_control($1,$2,$3,$4,$5,$6,$7,$8) result', [...this.actor(user), verified ?? null, hash(token), value.scope, randomUUID()]);
    return { ...result, token };
  }
  close(user: Principal, token?: string) { return this.query('SELECT governance.close_control($1,$2,$3,$4,$5) result', [...this.actor(user), this.token(token)]); }
  account(user: Principal, target: string, token?: string) { return this.query('SELECT governance.account_view($1,$2,$3,$4,$5,$6) result', [...this.actor(user), this.token(token), target]); }
  role(user: Principal, input: unknown, token?: string) {
    const value = roleCommandSchema.parse(input), digest = hash(JSON.stringify(value));
    return this.query('SELECT governance.role_command($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) result',
      [...this.actor(user), this.token(token), value.targetId, value.active, value.expectedRevision, value.reason, value.operationId, digest], true);
  }
  receipt(user: Principal, id: string) { return this.query('SELECT governance.operation_receipt($1,$2,$3,$4,$5) result', [...this.actor(user), id], true); }
  async password(user: Principal, input: unknown, token?: string) {
    const value = changePasswordSchema.parse(input), encoded = await this.identity.passwordHash(value.newPassword);
    if (this.assetAccountFence) {
      const authority = await this.query('SELECT hub.publication_password_check($1,$2,$3,$4,$5) result', [...this.actor(user), this.token(token)]);
      if (authority?.status !== 'OBSERVED') fail(503, 'ASSET_PASSWORD_PREFLIGHT_UNAVAILABLE', '资料安全状态暂不可用，请稍后重试。');
      if (!Number.isSafeInteger(user.credentialRevision) || Number(user.credentialRevision) < 1 ||
          Number(user.credentialRevision) >= Number.MAX_SAFE_INTEGER)
        fail(503, 'ASSET_CREDENTIAL_REVISION_INVALID', '资料安全状态暂不可用，请稍后重试。');
      if (typeof user.csrfToken !== 'string' || !/^[a-f0-9]{64}$/.test(user.csrfToken))
        fail(503, 'ASSET_SESSION_PROOF_INVALID', '资料安全状态暂不可用，请稍后重试。');
      const requestHash = createHmac('sha256', Buffer.from(hash(user.csrfToken), 'hex'))
        .update(JSON.stringify({ operationId: value.operationId, newPassword: value.newPassword })).digest('hex');
      await this.assetAccountFence(user, value.operationId, Number(user.credentialRevision) + 1, requestHash);
    }
    return this.query('SELECT governance.change_password($1,$2,$3,$4,$5,$6,$7,$8) result', [...this.actor(user), this.token(token), encoded, value.operationId, hash(JSON.stringify({ kind: 'password', operationId: value.operationId, encoded }))], true);
  }
  audit(user: Principal, input: unknown, token?: string) {
    const value = auditQuerySchema.parse(input);
    return this.query('SELECT governance.audit_page($1,$2,$3,$4,$5,$6,$7) result', [...this.actor(user), this.token(token), value.all === '1', value.before ?? null]);
  }
}
