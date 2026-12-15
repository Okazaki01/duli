import { z } from "zod";

/**
 * 独砺好友系统与房间邀请契约（#18）
 * 纯数据校验与类型定义，无副作用，不含 Node/PG/框架依赖。
 */

export const FRIENDS_CAPABILITY = "friends-v1" as const;

export const publicIdSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^DULI-[A-Z0-9]{6,12}$/, "公开独砺 ID 格式应为 DULI-XXXXXX");

export const presenceVisibilitySchema = z.enum(["online", "invisible"]);
export const displayedPresenceSchema = z.enum([
  "online",
  "in_match",
  "matching",
  "offline",
  "hidden",
]);

export const socialPrivacySchema = z.strictObject({
  visibility: presenceVisibilitySchema,
  discoverableById: z.boolean(),
  allowRoomInvites: z.boolean(),
});

export const socialPrivacyPatchSchema = z
  .strictObject({
    visibility: presenceVisibilitySchema.optional(),
    discoverableById: z.boolean().optional(),
    allowRoomInvites: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.visibility !== undefined ||
      v.discoverableById !== undefined ||
      v.allowRoomInvites !== undefined,
    { message: "至少提供一项隐私设置变更" },
  );

export const friendCardSchema = z.strictObject({
  userId: z.string().uuid(),
  publicId: publicIdSchema,
  displayName: z.string().min(1).max(60),
  avatarSeed: z.string().min(1).max(64),
  presence: displayedPresenceSchema,
  since: z.string().datetime().optional(),
});

export const friendRequestStatusSchema = z.enum([
  "pending",
  "accepted",
  "rejected",
  "withdrawn",
]);

export const friendRequestViewSchema = z.strictObject({
  id: z.string().uuid(),
  direction: z.enum(["incoming", "outgoing"]),
  peer: z.strictObject({
    userId: z.string().uuid(),
    publicId: publicIdSchema,
    displayName: z.string().min(1).max(60),
    avatarSeed: z.string().min(1).max(64),
  }),
  note: z.string().max(120),
  status: friendRequestStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const blockedUserViewSchema = z.strictObject({
  userId: z.string().uuid(),
  publicId: publicIdSchema,
  displayName: z.string().min(1).max(60),
  avatarSeed: z.string().min(1).max(64),
  blockedAt: z.string().datetime(),
});

export const reportCategorySchema = z.enum([
  "harassment",
  "cheating",
  "griefing",
]);

export const createReportSchema = z.strictObject({
  operationId: z.string().uuid(),
  targetUserId: z.string().uuid(),
  roomId: z.string().uuid().optional(),
  matchId: z.string().uuid().optional(),
  messageId: z.string().max(120).optional(),
  category: reportCategorySchema,
  note: z.string().trim().max(500).default(""),
  evidenceExcerpt: z.string().max(2000).optional(),
});

export const reportReceiptSchema = z.strictObject({
  id: z.string().uuid(),
  operationId: z.string().uuid(),
  category: reportCategorySchema,
  status: z.enum(["submitted", "reviewing", "closed"]),
  retentionDaysAfterClose: z.number().int().positive(),
  createdAt: z.string().datetime(),
  deduplicated: z.boolean(),
});

export const roomInviteStatusSchema = z.enum([
  "pending",
  "accepted",
  "rejected",
  "expired",
  "revoked",
  "room_full",
  "invalidated",
]);

export const roomInviteViewSchema = z.strictObject({
  id: z.string().uuid(),
  roomId: z.string().uuid(),
  configVersion: z.number().int().positive(),
  direction: z.enum(["incoming", "outgoing"]),
  inviter: z.strictObject({
    userId: z.string().uuid(),
    publicId: publicIdSchema,
    displayName: z.string().min(1).max(60),
    avatarSeed: z.string().min(1).max(64),
  }),
  invitee: z.strictObject({
    userId: z.string().uuid(),
    publicId: publicIdSchema,
    displayName: z.string().min(1).max(60),
    avatarSeed: z.string().min(1).max(64),
  }),
  templateId: z.string().min(1).max(80),
  templateTitle: z.string().min(1).max(120),
  subjects: z.array(z.string()).min(1).max(6),
  capacity: z.number().int().min(2).max(6),
  riskLevel: z.enum(["basic", "standard", "comprehensive"]),
  status: roomInviteStatusSchema,
  expiresAt: z.string().datetime(),
  createdAt: z.string().datetime(),
});

export const searchByPublicIdSchema = z.strictObject({
  publicId: publicIdSchema,
});

export const sendFriendRequestSchema = z.strictObject({
  targetPublicId: publicIdSchema,
  note: z.string().trim().max(120).default(""),
  operationId: z.string().uuid(),
});

export const friendRequestActionSchema = z.strictObject({
  action: z.enum(["accept", "reject", "withdraw"]),
  operationId: z.string().uuid(),
});

export const blockUserSchema = z.strictObject({
  targetUserId: z.string().uuid(),
  confirmLeaveRoom: z.boolean().optional(),
});

export const socialOverviewSchema = z.strictObject({
  me: z.strictObject({
    userId: z.string().uuid(),
    publicId: publicIdSchema,
    displayName: z.string().min(1).max(60),
    avatarSeed: z.string().min(1).max(64),
    privacy: socialPrivacySchema,
  }),
  friends: z.array(friendCardSchema),
  incomingRequests: z.array(friendRequestViewSchema),
  outgoingRequests: z.array(friendRequestViewSchema),
  blocked: z.array(blockedUserViewSchema),
  invitations: z.array(roomInviteViewSchema),
  reports: z.array(reportReceiptSchema),
  policies: z.strictObject({
    normalChatRetentionDays: z.number().int().positive(),
    closedReportRetentionDays: z.number().int().positive(),
    inviteTtlSeconds: z.number().int().positive(),
    rejectCooldownHours: z.number().int().positive(),
  }),
});

export type SocialPrivacy = z.infer<typeof socialPrivacySchema>;
export type FriendCard = z.infer<typeof friendCardSchema>;
export type FriendRequestView = z.infer<typeof friendRequestViewSchema>;
export type BlockedUserView = z.infer<typeof blockedUserViewSchema>;
export type ReportCategory = z.infer<typeof reportCategorySchema>;
export type ReportReceipt = z.infer<typeof reportReceiptSchema>;
export type RoomInviteView = z.infer<typeof roomInviteViewSchema>;
export type SocialOverview = z.infer<typeof socialOverviewSchema>;
