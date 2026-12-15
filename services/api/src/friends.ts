import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { Database } from "./database";
import { fail, type Principal } from "./identity";
import {
  blockUserSchema,
  createReportSchema,
  friendRequestActionSchema,
  searchByPublicIdSchema,
  sendFriendRequestSchema,
  socialPrivacyPatchSchema,
  type BlockedUserView,
  type FriendCard,
  type FriendRequestView,
  type ReportReceipt,
  type RoomInviteView,
  type SocialOverview,
} from "../../../packages/contracts/src/friends";
import { getCaseTemplate } from "../../../packages/contracts/src/case-sim-engine";

const NORMAL_CHAT_RETENTION_DAYS = 30;
const CLOSED_REPORT_RETENTION_DAYS = 90;
const INVITE_TTL_SECONDS = 300;
const REJECT_COOLDOWN_HOURS = 24;

function pairOrder(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** 根据稳定账户 UUID 生成确定性公开独砺 ID（DULI-8位字母数字，易读且不含混淆字符） */
export function derivePublicId(userId: string): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digest = createHash("sha256").update(`duli-public-id-v1:${userId}`).digest();
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += alphabet[digest[i] % alphabet.length];
  }
  return `DULI-${code}`;
}

export class SocialFriends {
  constructor(private readonly db: Database) {}

  private async withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.identity.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** 确保用户拥有公开独砺 ID 与隐私偏好记录，并刷新心跳时间 */
  async ensureProfile(client: PoolClient, userId: string) {
    const publicId = derivePublicId(userId);
    const avatarSeed = createHash("sha256").update(userId).digest("hex").slice(0, 12);
    const row = (
      await client.query(
        `INSERT INTO social.profiles(owner_id, public_id, avatar_seed)
         VALUES ($1, $2, $3)
         ON CONFLICT (owner_id) DO UPDATE SET last_seen_at = now()
         RETURNING owner_id, public_id, avatar_seed, visibility, discoverable_by_id, allow_room_invites, last_seen_at`,
        [userId, publicId, avatarSeed],
      )
    ).rows[0];
    return row as {
      owner_id: string;
      public_id: string;
      avatar_seed: string;
      visibility: "online" | "invisible";
      discoverable_by_id: boolean;
      allow_room_invites: boolean;
      last_seen_at: Date;
    };
  }

  async isBlockedEitherWay(client: PoolClient, a: string, b: string): Promise<boolean> {
    const res = await client.query(
      `SELECT 1 FROM social.blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1) LIMIT 1`,
      [a, b],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async areFriends(client: PoolClient, a: string, b: string): Promise<boolean> {
    const [low, high] = pairOrder(a, b);
    const res = await client.query(
      `SELECT 1 FROM social.friendships WHERE user_low=$1 AND user_high=$2 LIMIT 1`,
      [low, high],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** 粗粒度在线状态计算（遵循隐身偏好，绝不泄露章节/错题/草稿/资金/具体房间） */
  private async computePresence(
    client: PoolClient,
    userId: string,
    visibility: "online" | "invisible",
    lastSeenAt: Date,
  ): Promise<FriendCard["presence"]> {
    if (visibility === "invisible") return "hidden";
    const inSeat = await client.query(
      `SELECT r.stage FROM casesim.room_seats s JOIN casesim.rooms r ON r.id = s.room_id
       WHERE s.user_id = $1 AND s.state IN ('ready','active','reserved') AND r.stage IN ('lobby','backfilling','in_match') LIMIT 1`,
      [userId],
    );
    if ((inSeat.rowCount ?? 0) > 0) {
      return inSeat.rows[0].stage === "in_match" ? "in_match" : "matching";
    }
    const inQueue = await client.query(
      `SELECT 1 FROM casesim.match_queue WHERE user_id = $1 AND status = 'waiting' LIMIT 1`,
      [userId],
    );
    if ((inQueue.rowCount ?? 0) > 0) return "matching";
    const ageMs = Date.now() - new Date(lastSeenAt).getTime();
    return ageMs <= 5 * 60 * 1000 ? "online" : "offline";
  }

  async overview(actor: Principal): Promise<SocialOverview> {
    return this.withTx(async (client) => {
      const meProfile = await this.ensureProfile(client, actor.id);

      // 自动标记已过期邀请
      await client.query(
        `UPDATE casesim.room_invitations SET status = 'expired', updated_at = now()
         WHERE status = 'pending' AND expires_at <= now() AND (inviter_id = $1 OR invitee_id = $1)`,
        [actor.id],
      );

      // 好友列表
      const friendRows = (
        await client.query(
          `SELECT u.id AS user_id, u.display_name, p.public_id, p.avatar_seed, p.visibility, p.last_seen_at, f.created_at AS since
           FROM social.friendships f
           JOIN identity.users u ON u.id = CASE WHEN f.user_low = $1 THEN f.user_high ELSE f.user_low END
           LEFT JOIN social.profiles p ON p.owner_id = u.id
           WHERE f.user_low = $1 OR f.user_high = $1
           ORDER BY f.created_at DESC`,
          [actor.id],
        )
      ).rows;

      const friends: FriendCard[] = [];
      for (const r of friendRows) {
        const prof = r.public_id ? r : await this.ensureProfile(client, r.user_id);
        const presence = await this.computePresence(
          client,
          r.user_id,
          (prof.visibility ?? "online") as "online" | "invisible",
          prof.last_seen_at ?? new Date(0),
        );
        friends.push({
          userId: r.user_id,
          publicId: prof.public_id,
          displayName: r.display_name,
          avatarSeed: prof.avatar_seed,
          presence,
          since: new Date(r.since).toISOString(),
        });
      }

      // 好友申请（收到 / 发出）
      const reqRows = (
        await client.query(
          `SELECT fr.id, fr.from_user_id, fr.to_user_id, fr.note, fr.status, fr.created_at, fr.updated_at,
                  u.id AS peer_id, u.display_name AS peer_name, p.public_id AS peer_public_id, p.avatar_seed AS peer_avatar
           FROM social.friend_requests fr
           JOIN identity.users u ON u.id = CASE WHEN fr.from_user_id = $1 THEN fr.to_user_id ELSE fr.from_user_id END
           LEFT JOIN social.profiles p ON p.owner_id = u.id
           WHERE (fr.from_user_id = $1 OR fr.to_user_id = $1)
             AND fr.status = 'pending'
           ORDER BY fr.created_at DESC
           LIMIT 50`,
          [actor.id],
        )
      ).rows;

      const incomingRequests: FriendRequestView[] = [];
      const outgoingRequests: FriendRequestView[] = [];
      for (const r of reqRows) {
        const peerPublicId = r.peer_public_id ?? derivePublicId(r.peer_id);
        const peerAvatar = r.peer_avatar ?? createHash("sha256").update(r.peer_id).digest("hex").slice(0, 12);
        const item: FriendRequestView = {
          id: r.id,
          direction: r.to_user_id === actor.id ? "incoming" : "outgoing",
          peer: {
            userId: r.peer_id,
            publicId: peerPublicId,
            displayName: r.peer_name,
            avatarSeed: peerAvatar,
          },
          note: r.note,
          status: r.status,
          createdAt: new Date(r.created_at).toISOString(),
          updatedAt: new Date(r.updated_at).toISOString(),
        };
        if (item.direction === "incoming") incomingRequests.push(item);
        else outgoingRequests.push(item);
      }

      // 屏蔽列表
      const blockRows = (
        await client.query(
          `SELECT b.blocked_id AS user_id, b.created_at AS blocked_at, u.display_name, p.public_id, p.avatar_seed
           FROM social.blocks b
           JOIN identity.users u ON u.id = b.blocked_id
           LEFT JOIN social.profiles p ON p.owner_id = b.blocked_id
           WHERE b.blocker_id = $1
           ORDER BY b.created_at DESC`,
          [actor.id],
        )
      ).rows;

      const blocked: BlockedUserView[] = blockRows.map((r) => ({
        userId: r.user_id,
        publicId: r.public_id ?? derivePublicId(r.user_id),
        displayName: r.display_name,
        avatarSeed: r.avatar_seed ?? createHash("sha256").update(r.user_id).digest("hex").slice(0, 12),
        blockedAt: new Date(r.blocked_at).toISOString(),
      }));

      // 房间邀请列表
      const invRows = (
        await client.query(
          `SELECT i.id, i.room_id, i.config_version, i.inviter_id, i.invitee_id, i.status, i.expires_at, i.created_at,
                  r.template_id, r.subjects, r.capacity, r.risk_level,
                  u1.display_name AS inviter_name, p1.public_id AS inviter_pid, p1.avatar_seed AS inviter_av,
                  u2.display_name AS invitee_name, p2.public_id AS invitee_pid, p2.avatar_seed AS invitee_av
           FROM casesim.room_invitations i
           JOIN casesim.rooms r ON r.id = i.room_id
           JOIN identity.users u1 ON u1.id = i.inviter_id
           LEFT JOIN social.profiles p1 ON p1.owner_id = i.inviter_id
           JOIN identity.users u2 ON u2.id = i.invitee_id
           LEFT JOIN social.profiles p2 ON p2.owner_id = i.invitee_id
           WHERE (i.inviter_id = $1 OR i.invitee_id = $1)
             AND i.created_at > now() - interval '24 hours'
           ORDER BY i.created_at DESC
           LIMIT 30`,
          [actor.id],
        )
      ).rows;

      const invitations: RoomInviteView[] = invRows.map((r) => ({
        id: r.id,
        roomId: r.room_id,
        configVersion: r.config_version,
        direction: r.invitee_id === actor.id ? "incoming" : "outgoing",
        inviter: {
          userId: r.inviter_id,
          publicId: r.inviter_pid ?? derivePublicId(r.inviter_id),
          displayName: r.inviter_name,
          avatarSeed: r.inviter_av ?? "inviter",
        },
        invitee: {
          userId: r.invitee_id,
          publicId: r.invitee_pid ?? derivePublicId(r.invitee_id),
          displayName: r.invitee_name,
          avatarSeed: r.invitee_av ?? "invitee",
        },
        templateId: r.template_id,
        templateTitle: getCaseTemplate(r.template_id)?.title ?? r.template_id,
        subjects: r.subjects,
        capacity: r.capacity,
        riskLevel: r.risk_level,
        status: r.status,
        expiresAt: new Date(r.expires_at).toISOString(),
        createdAt: new Date(r.created_at).toISOString(),
      }));

      // 本人提交的举报回执（绝不向被举报人暴露）
      const repRows = (
        await client.query(
          `SELECT id, operation_id, category, status, created_at
           FROM social.reports WHERE reporter_id = $1 ORDER BY created_at DESC LIMIT 20`,
          [actor.id],
        )
      ).rows;
      const reports: ReportReceipt[] = repRows.map((r) => ({
        id: r.id,
        operationId: r.operation_id,
        category: r.category,
        status: r.status,
        retentionDaysAfterClose: CLOSED_REPORT_RETENTION_DAYS,
        createdAt: new Date(r.created_at).toISOString(),
        deduplicated: false,
      }));

      return {
        me: {
          userId: actor.id,
          publicId: meProfile.public_id,
          displayName: actor.displayName,
          avatarSeed: meProfile.avatar_seed,
          privacy: {
            visibility: meProfile.visibility,
            discoverableById: meProfile.discoverable_by_id,
            allowRoomInvites: meProfile.allow_room_invites,
          },
        },
        friends,
        incomingRequests,
        outgoingRequests,
        blocked,
        invitations,
        reports,
        policies: {
          normalChatRetentionDays: NORMAL_CHAT_RETENTION_DAYS,
          closedReportRetentionDays: CLOSED_REPORT_RETENTION_DAYS,
          inviteTtlSeconds: INVITE_TTL_SECONDS,
          rejectCooldownHours: REJECT_COOLDOWN_HOURS,
        },
      };
    });
  }

  async updatePrivacy(actor: Principal, input: unknown) {
    const patch = socialPrivacyPatchSchema.parse(input);
    return this.withTx(async (client) => {
      await this.ensureProfile(client, actor.id);
      const row = (
        await client.query(
          `UPDATE social.profiles
           SET visibility = COALESCE($2, visibility),
               discoverable_by_id = COALESCE($3, discoverable_by_id),
               allow_room_invites = COALESCE($4, allow_room_invites),
               updated_at = now(), last_seen_at = now()
           WHERE owner_id = $1
           RETURNING visibility, discoverable_by_id, allow_room_invites`,
          [actor.id, patch.visibility ?? null, patch.discoverableById ?? null, patch.allowRoomInvites ?? null],
        )
      ).rows[0];
      return {
        visibility: row.visibility,
        discoverableById: row.discoverable_by_id,
        allowRoomInvites: row.allow_room_invites,
      };
    });
  }

  /** 精确独砺 ID 查找（不泄露不可搜索或屏蔽状态；绝不支持模糊遍历/邮箱/手机号） */
  async lookupByPublicId(actor: Principal, input: unknown) {
    const { publicId } = searchByPublicIdSchema.parse(input);
    return this.withTx(async (client) => {
      await this.ensureProfile(client, actor.id);
      const row = (
        await client.query(
          `SELECT p.owner_id, p.public_id, p.avatar_seed, p.discoverable_by_id, u.display_name
           FROM social.profiles p JOIN identity.users u ON u.id = p.owner_id
           WHERE p.public_id = $1`,
          [publicId],
        )
      ).rows[0];
      if (!row || row.owner_id === actor.id || !row.discoverable_by_id) {
        return { found: false as const, message: "未找到可添加的独砺账号，请核对完整 ID。" };
      }
      if (await this.isBlockedEitherWay(client, actor.id, row.owner_id)) {
        return { found: false as const, message: "未找到可添加的独砺账号，请核对完整 ID。" };
      }
      const alreadyFriend = await this.areFriends(client, actor.id, row.owner_id);
      return {
        found: true as const,
        account: {
          userId: row.owner_id,
          publicId: row.public_id,
          displayName: row.display_name,
          avatarSeed: row.avatar_seed,
          alreadyFriend,
        },
      };
    });
  }

  async sendRequest(actor: Principal, input: unknown) {
    const body = sendFriendRequestSchema.parse(input);
    return this.withTx(async (client) => {
      await this.ensureProfile(client, actor.id);

      // 幂等重放
      const dup = (
        await client.query(`SELECT id, status FROM social.friend_requests WHERE operation_id = $1 AND from_user_id = $2`, [
          body.operationId,
          actor.id,
        ])
      ).rows[0];
      if (dup) return { id: dup.id, status: dup.status, deduplicated: true };

      const target = (
        await client.query(
          `SELECT p.owner_id, p.discoverable_by_id, u.display_name
           FROM social.profiles p JOIN identity.users u ON u.id = p.owner_id
           WHERE p.public_id = $1`,
          [body.targetPublicId],
        )
      ).rows[0];

      // 统一不泄露隐私设置、屏蔽或不存在的差异
      if (!target || target.owner_id === actor.id || !target.discoverable_by_id) {
        fail(400, "FRIEND_REQUEST_UNAVAILABLE", "当前无法向该独砺 ID 发送申请，请核对 ID 或稍后再试。");
      }
      if (await this.isBlockedEitherWay(client, actor.id, target.owner_id)) {
        fail(400, "FRIEND_REQUEST_UNAVAILABLE", "当前无法向该独砺 ID 发送申请，请核对 ID 或稍后再试。");
      }
      if (await this.areFriends(client, actor.id, target.owner_id)) {
        fail(409, "ALREADY_FRIENDS", "对方已在你的好友列表中。");
      }

      // 锁定无方向账号对防止双方同时互发造成竞态（T09）
      const [low, high] = pairOrder(actor.id, target.owner_id);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('friend_pair:' || $1 || ':' || $2))`, [low, high]);

      // 24小时被拒冷却防骚扰（18.10）
      const recentReject = await client.query(
        `SELECT cooldown_until FROM social.friend_requests
         WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'rejected' AND cooldown_until > now() LIMIT 1`,
        [actor.id, target.owner_id],
      );
      if ((recentReject.rowCount ?? 0) > 0) {
        fail(429, "FRIEND_REQUEST_COOLDOWN", "操作过于频繁，请稍后再试。");
      }

      // 是否已有自己发出的待处理申请
      const existingOut = (
        await client.query(
          `SELECT id, status FROM social.friend_requests WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'pending'`,
          [actor.id, target.owner_id],
        )
      ).rows[0];
      if (existingOut) return { id: existingOut.id, status: "pending", deduplicated: true };

      // 若对方已经发过申请给自己（双向同时发：返回待确认提示，保留明确同意流程，见 18.03）
      const reverseIn = (
        await client.query(
          `SELECT id FROM social.friend_requests WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'pending'`,
          [target.owner_id, actor.id],
        )
      ).rows[0];
      if (reverseIn) {
        return {
          id: reverseIn.id,
          status: "pending_incoming_exists",
          message: "对方已向你发送好友申请，请直接在“收到的申请”中确认同意。",
          deduplicated: false,
        };
      }

      const inserted = (
        await client.query(
          `INSERT INTO social.friend_requests(operation_id, from_user_id, to_user_id, note, status)
           VALUES ($1, $2, $3, $4, 'pending') RETURNING id, status`,
          [body.operationId, actor.id, target.owner_id, body.note],
        )
      ).rows[0];
      return { id: inserted.id, status: inserted.status, deduplicated: false };
    });
  }

  async actOnRequest(actor: Principal, requestId: string, input: unknown) {
    const body = friendRequestActionSchema.parse(input);
    return this.withTx(async (client) => {
      const reqRow = (
        await client.query(`SELECT * FROM social.friend_requests WHERE id = $1 FOR UPDATE`, [requestId])
      ).rows[0];
      if (!reqRow) fail(404, "FRIEND_REQUEST_NOT_FOUND", "找不到该好友申请。");

      const [low, high] = pairOrder(reqRow.from_user_id, reqRow.to_user_id);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('friend_pair:' || $1 || ':' || $2))`, [low, high]);

      if (body.action === "withdraw") {
        if (reqRow.from_user_id !== actor.id) fail(403, "FORBIDDEN", "只能撤回自己发出的好友申请。");
        if (reqRow.status === "withdrawn") return { id: reqRow.id, status: "withdrawn" };
        if (reqRow.status !== "pending") {
          fail(409, "FRIEND_REQUEST_SETTLED", "该好友申请已被处理，无法撤回。");
        }
        await client.query(`UPDATE social.friend_requests SET status = 'withdrawn', updated_at = now() WHERE id = $1`, [requestId]);
        return { id: reqRow.id, status: "withdrawn" };
      }

      if (reqRow.to_user_id !== actor.id) fail(403, "FORBIDDEN", "只有接收人可以同意或拒绝该申请。");

      if (body.action === "reject") {
        if (reqRow.status === "rejected") return { id: reqRow.id, status: "rejected" };
        if (reqRow.status !== "pending") fail(409, "FRIEND_REQUEST_SETTLED", "该好友申请状态已变化，请刷新列表。");
        await client.query(
          `UPDATE social.friend_requests
           SET status = 'rejected', cooldown_until = now() + interval '${REJECT_COOLDOWN_HOURS} hours', updated_at = now()
           WHERE id = $1`,
          [requestId],
        );
        return { id: reqRow.id, status: "rejected" };
      }

      // accept
      if (reqRow.status === "accepted") return { id: reqRow.id, status: "accepted", friendshipEstablished: true };
      if (reqRow.status !== "pending") {
        fail(409, "FRIEND_REQUEST_SETTLED", "该好友申请已被撤回或处理。");
      }
      if (await this.isBlockedEitherWay(client, reqRow.from_user_id, reqRow.to_user_id)) {
        fail(403, "USER_BLOCKED", "双方存在屏蔽关系，无法建立好友。");
      }

      await client.query(`UPDATE social.friend_requests SET status = 'accepted', updated_at = now() WHERE id = $1`, [requestId]);
      // 同步清理反向待处理请求（若有）
      await client.query(
        `UPDATE social.friend_requests SET status = 'accepted', updated_at = now()
         WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'pending'`,
        [reqRow.to_user_id, reqRow.from_user_id],
      );
      await client.query(
        `INSERT INTO social.friendships(user_low, user_high) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [low, high],
      );
      return { id: reqRow.id, status: "accepted", friendshipEstablished: true };
    });
  }

  async removeFriend(actor: Principal, targetUserId: string) {
    return this.withTx(async (client) => {
      const [low, high] = pairOrder(actor.id, targetUserId);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('friend_pair:' || $1 || ':' || $2))`, [low, high]);
      await client.query(`DELETE FROM social.friendships WHERE user_low = $1 AND user_high = $2`, [low, high]);
      // 删除好友同时撤销双方待处理房间邀请（18.04 / 18.05）
      await client.query(
        `UPDATE casesim.room_invitations SET status = 'revoked', updated_at = now()
         WHERE status = 'pending'
           AND ((inviter_id = $1 AND invitee_id = $2) OR (inviter_id = $2 AND invitee_id = $1))`,
        [actor.id, targetUserId],
      );
      return { removed: true };
    });
  }

  /** 拉黑屏蔽：解除好友 + 撤销双向申请与邀请 + 大厅同房时按确认自动无损退席并在必要时交接房主（18.07） */
  async blockUser(actor: Principal, input: unknown) {
    const { targetUserId, confirmLeaveRoom } = blockUserSchema.parse(input);
    if (targetUserId === actor.id) fail(400, "CANNOT_BLOCK_SELF", "不能屏蔽自己。");
    return this.withTx(async (client) => {
      const [low, high] = pairOrder(actor.id, targetUserId);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('friend_pair:' || $1 || ':' || $2))`, [low, high]);

      // 检查是否在同一未开局大厅
      const sharedLobby = (
        await client.query(
          `SELECT r.id AS room_id, r.host_user_id, r.stage
           FROM casesim.rooms r
           JOIN casesim.room_seats s1 ON s1.room_id = r.id AND s1.user_id = $1 AND s1.state IN ('ready','reserved')
           JOIN casesim.room_seats s2 ON s2.room_id = r.id AND s2.user_id = $2 AND s2.state IN ('ready','reserved')
           WHERE r.stage IN ('lobby', 'backfilling') LIMIT 1`,
          [actor.id, targetUserId],
        )
      ).rows[0];

      if (sharedLobby && !confirmLeaveRoom) {
        fail(409, "BLOCK_CONFIRM_LEAVE_ROOM", "你与对方正在同一待开局大厅，拉黑后你将无损离开该房间，请确认后继续。");
      }

      await client.query(
        `INSERT INTO social.blocks(blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [actor.id, targetUserId],
      );
      await client.query(`DELETE FROM social.friendships WHERE user_low = $1 AND user_high = $2`, [low, high]);
      await client.query(
        `UPDATE social.friend_requests SET status = 'withdrawn', updated_at = now()
         WHERE status = 'pending' AND ((from_user_id = $1 AND to_user_id = $2) OR (from_user_id = $2 AND to_user_id = $1))`,
        [actor.id, targetUserId],
      );
      await client.query(
        `UPDATE casesim.room_invitations SET status = 'revoked', updated_at = now()
         WHERE status = 'pending' AND ((inviter_id = $1 AND invitee_id = $2) OR (inviter_id = $2 AND invitee_id = $1))`,
        [actor.id, targetUserId],
      );

      let leftRoomId: string | undefined;
      if (sharedLobby) {
        leftRoomId = sharedLobby.room_id;
        // 发起拉黑方无损离房
        await client.query(
          `UPDATE casesim.room_seats SET user_id = NULL, state = 'empty', ready = false, updated_at = now()
           WHERE room_id = $1 AND user_id = $2`,
          [sharedLobby.room_id, actor.id],
        );
        if (sharedLobby.stage === "backfilling") {
          await client.query(
            `UPDATE casesim.rooms SET stage = 'lobby', backfill_started_at = NULL, updated_at = now() WHERE id = $1`,
            [sharedLobby.room_id],
          );
        }
        if (sharedLobby.host_user_id === actor.id) {
          const nextHost = (
            await client.query(
              `SELECT user_id FROM casesim.room_seats
               WHERE room_id = $1 AND user_id IS NOT NULL AND state IN ('ready','active')
               ORDER BY joined_at ASC NULLS LAST, seat_index ASC LIMIT 1`,
              [sharedLobby.room_id],
            )
          ).rows[0];
          if (nextHost) {
            await client.query(`UPDATE casesim.rooms SET host_user_id = $2, updated_at = now() WHERE id = $1`, [
              sharedLobby.room_id,
              nextHost.user_id,
            ]);
          } else {
            await client.query(`UPDATE casesim.rooms SET stage = 'closed', updated_at = now() WHERE id = $1`, [
              sharedLobby.room_id,
            ]);
          }
        }
      }
      return { blocked: true, leftRoomId };
    });
  }

  async unblockUser(actor: Principal, targetUserId: string) {
    await this.db.identity.query(`DELETE FROM social.blocks WHERE blocker_id = $1 AND blocked_id = $2`, [
      actor.id,
      targetUserId,
    ]);
    return { unblocked: true };
  }

  /** 举报受理（回执幂等唯一、仅截取关联消息证据快照、不含无关私聊、被举报人不可见，18.08 / T16） */
  async submitReport(actor: Principal, input: unknown): Promise<ReportReceipt> {
    const body = createReportSchema.parse(input);
    if (body.targetUserId === actor.id) fail(400, "CANNOT_REPORT_SELF", "不能举报自己。");
    return this.withTx(async (client) => {
      const existing = (
        await client.query(
          `SELECT id, operation_id, category, status, created_at FROM social.reports WHERE operation_id = $1 AND reporter_id = $2`,
          [body.operationId, actor.id],
        )
      ).rows[0];
      if (existing) {
        return {
          id: existing.id,
          operationId: existing.operation_id,
          category: existing.category,
          status: existing.status,
          retentionDaysAfterClose: CLOSED_REPORT_RETENTION_DAYS,
          createdAt: new Date(existing.created_at).toISOString(),
          deduplicated: true,
        };
      }

      // 仅收集必要关联消息证据，绝不抓取无关私聊
      let messageContext: unknown = null;
      if (body.matchId && body.messageId) {
        const ev = (
          await client.query(
            `SELECT seq, channel_id, sender_id, sender_name, payload, created_at
             FROM casesim.match_events
             WHERE match_id = $1 AND payload->>'id' = $2 LIMIT 1`,
            [body.matchId, body.messageId],
          )
        ).rows[0];
        if (ev) {
          messageContext = {
            seq: ev.seq,
            channelId: ev.channel_id,
            senderId: ev.sender_id,
            senderName: ev.sender_name,
            text: ev.payload?.text ?? "",
            createdAt: ev.created_at,
          };
        }
      }

      const snapshot = {
        messageContext,
        excerpt: body.evidenceExcerpt?.slice(0, 2000) ?? null,
        roomId: body.roomId ?? null,
        matchId: body.matchId ?? null,
      };

      const row = (
        await client.query(
          `INSERT INTO social.reports(operation_id, reporter_id, target_user_id, room_id, match_id, message_id, category, note, evidence_snapshot)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
           RETURNING id, operation_id, category, status, created_at`,
          [
            body.operationId,
            actor.id,
            body.targetUserId,
            body.roomId ?? null,
            body.matchId ?? null,
            body.messageId ?? null,
            body.category,
            body.note,
            JSON.stringify(snapshot),
          ],
        )
      ).rows[0];

      return {
        id: row.id,
        operationId: row.operation_id,
        category: row.category,
        status: row.status,
        retentionDaysAfterClose: CLOSED_REPORT_RETENTION_DAYS,
        createdAt: new Date(row.created_at).toISOString(),
        deduplicated: false,
      };
    });
  }

  /** 到期清理普通聊天（30天）及已结案到期举报证据（结案90天后），保留未结举报证据（T18） */
  async pruneExpiredData() {
    const client = await this.db.identity.connect();
    try {
      const chatRes = await client.query(
        `DELETE FROM casesim.match_events WHERE sender_kind = 'human' AND expires_at IS NOT NULL AND expires_at <= now()`,
      );
      const reportRes = await client.query(
        `UPDATE social.reports SET evidence_snapshot = '{}'::jsonb
         WHERE status = 'closed' AND retention_until IS NOT NULL AND retention_until <= now() AND evidence_snapshot <> '{}'::jsonb`,
      );
      return {
        prunedMessages: chatRes.rowCount ?? 0,
        prunedReportEvidence: reportRes.rowCount ?? 0,
      };
    } finally {
      client.release();
    }
  }
}
