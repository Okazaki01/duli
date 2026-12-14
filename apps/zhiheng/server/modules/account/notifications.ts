import { z } from 'zod';
import { notificationQuerySchema, notificationReadSchema, notificationPageSchema, notificationReceiptSchema } from '../../../../../packages/contracts/src/notifications';
import type { accountService } from './index';
import { CloudDocumentError } from './cloud-exchange';

export function cloudNotifications(account: ReturnType<typeof accountService>) {
  return {
    state(clientId: string, input: unknown, owner?: string) {
      z.string().uuid().parse(clientId);
      const query = new URLSearchParams(notificationQuerySchema.parse(input) as Record<string, string>);
      return account.serviceAccess('account-notifications-v1', owner, async context => {
        const data = notificationPageSchema.parse((await context.request('/notifications' + (query.size ? '?' + query : ''))).data);
        context.assertActive();
        return { ...data, accountId: context.userId, origin: context.origin, generation: context.generation };
      });
    },
    read(clientId: string, id: string, input: unknown, owner?: string) {
      z.string().uuid().parse(clientId);
      const target = z.string().uuid().parse(id), value = notificationReadSchema.parse(input);
      return account.serviceAccess('account-notifications-v1', owner, async context => {
        if (value.generation !== context.generation) throw new CloudDocumentError('NOTIFICATION_GENERATION_CHANGED', 409, '通知属于其他恢复代次，请刷新收件箱。');
        const receipt = notificationReceiptSchema.parse((await context.request('/notifications/' + target + '/read', 'PUT', value)).data);
        context.assertActive();
        if (receipt.id !== target) throw new CloudDocumentError('NOTIFICATION_RECEIPT_INVALID', 409, '通知回执与所选通知不符。');
        return receipt;
      });
    },
  };
}
