import { Database } from './database';
import { fail, type Principal } from './identity';
import { notificationQuerySchema, notificationReadSchema, notificationPageSchema, notificationReceiptSchema } from '../../../packages/contracts/src/notifications';

export class AccountNotifications {
  constructor(private readonly db: Database, private readonly generation?: string) {}
  private actor(user: Principal) {
    if (!this.generation) fail(503, 'NOTIFICATION_GENERATION_REQUIRED', '当前服务缺少通知恢复代次。');
    return [user.id, user.sessionId, user.permissionRevision ?? 1, this.generation];
  }
  private async query(sql: string, values: unknown[]) {
    const result = (await this.db.identity.query(sql, values)).rows[0].result;
    if (result?.status === 'REJECTED') {
      const code = result.code;
      fail(code === 'SESSION_EXPIRED' ? 401 : code === 'NOT_FOUND' ? 404 : 403, code,
        code === 'NOT_FOUND' ? '找不到此通知或当前无权查看。' : '通知会话已变化，请重新登录后核对。');
    }
    return result;
  }
  async list(user: Principal, input: unknown) {
    const value = notificationQuerySchema.parse(input);
    return notificationPageSchema.parse(await this.query('SELECT notifications.list_inbox($1,$2,$3,$4,$5,$6) result', [...this.actor(user), value.before ?? null, value.unread === '1']));
  }
  async read(user: Principal, id: string, input: unknown) {
    const value = notificationReadSchema.parse(input);
    if (value.generation !== this.generation) fail(409, 'NOTIFICATION_GENERATION_CHANGED', '通知属于其他恢复代次，请刷新收件箱。');
    return notificationReceiptSchema.parse(await this.query('SELECT notifications.mark_read($1,$2,$3,$4,$5) result', [...this.actor(user), id]));
  }
}
