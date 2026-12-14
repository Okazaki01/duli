import { z } from 'zod';

const cursor = z.string().refine(value => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n, '通知页码无效');
export const notificationQuerySchema = z.strictObject({ before: cursor.optional(), unread: z.enum(['0', '1']).optional() });
export const notificationReadSchema = z.strictObject({ generation: z.string().uuid() });
export const notificationSchema = z.strictObject({
  id: z.string().uuid(), ticketId: z.string().uuid(), source: z.enum(['feedback', 'projection']),
  sourceRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(['PROCESSING', 'RESOLVED', 'TEXT_EXPIRED', 'FEEDBACK_SCOPE_CHANGED']),
  createdAt: z.string().datetime({ offset: true }), readAt: z.string().datetime({ offset: true }).nullable(),
  currentStatus: z.enum(['open', 'processing', 'resolved', 'withdrawn', 'expired']),
});
export const notificationPageSchema = z.strictObject({ items: z.array(notificationSchema).max(50), nextCursor: cursor.nullable(), unreadCount: z.number().int().nonnegative() });
export const notificationReceiptSchema = z.strictObject({ id: z.string().uuid(), read: z.literal(true), readAt: z.string().datetime({ offset: true }), sourceRevision: z.number().int().positive() });
export type CloudNotification = z.infer<typeof notificationSchema>;
export type NotificationPage = z.infer<typeof notificationPageSchema>;
export type NotificationOverview = NotificationPage & { accountId: string; origin: string; generation: string };
