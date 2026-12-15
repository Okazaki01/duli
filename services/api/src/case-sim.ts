import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { Database } from "./database";
import { fail, type Principal } from "./identity";
import { SocialFriends, derivePublicId } from "./friends";
import {
  BACKFILL_LONG_WAIT_SECONDS,
  CASE_SIM_RULE_VERSION,
  DEFAULT_INITIAL_FUNDS,
  DISCONNECT_HOLD_SECONDS,
  MATCH_CONFIRM_TIMEOUT_SECONDS,
  caseSubmissionDraftSchema,
  confirmMatchSeatSchema,
  createRoomSchema,
  enqueueMatchSchema,
  handoverEvidenceSchema,
  reviewConfirmSchema,
  roomInviteRespondSchema,
  roomInviteSendSchema,
  roomKickSchema,
  roomReadySchema,
  roomStartSchema,
  roomTransferHostSchema,
  sendCaseMessageInputSchema,
  submitTaskInputSchema,
  swapTaskSchema,
  updateRoomConfigSchema,
  type CaseMessage,
  type CaseRoleId,
  type CaseSubmissionDraft,
  type CpaSubject,
  type EndingRecord,
  type RiskLevel,
  type SettlementReceipt,
} from "../../../packages/contracts/src/case-sim";
import {
  buildGroundedEnding,
  computeFundDelta,
  evaluateNpcReplies,
  getCaseTemplate,
  gradeTaskSubmission,
  intersectLearnedKnowledge,
  isAttachmentVisibleTo,
  isMessageVisibleTo,
  isTaskEligible,
  pickDynamicTask,
  ROLE_LABELS,
} from "../../../packages/contracts/src/case-sim-engine";

type HandoverGrant = {
  attachmentId: string;
  fromUserId: string;
  fromRoleId: CaseRoleId;
  targetRoleId?: CaseRoleId;
  targetUserId?: string;
  grantedAt: string;
};

type MatchStateBlob = {
  currentTaskNo: number;
  currentTaskId: string;
  completedTaskIds: string[];
  unlockedAttachmentIds: string[];
  handoverGrants: HandoverGrant[];
  drafts: Record<string, { draft: CaseSubmissionDraft; authorUserId: string; authorRoleId: CaseRoleId; submittedForReview: boolean; reviewStatus: "editing" | "pending_review" | "returned" | "disputed" | "settled"; reviewNote?: string }>;
  personalActions: Record<string, { step: string; taskId: string; at: string; detail: string }[]>;
  ledger: SettlementReceipt[];
  swappedTasks: { taskId: string; swappedAt: string; reason: string }[];
  clockPausedAt?: string | null;
};

const INVITE_TTL_SECONDS = 300;
const NORMAL_CHAT_TTL_DAYS = 30;

export class CaseSimMultiplayer {
  constructor(
    private readonly db: Database,
    private readonly social: SocialFriends,
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  private now() {
    return this.nowFn();
  }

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

  /** 清理过期 20 秒预留席位、5 分钟邀请及 120 秒断线保席（以服务器时钟为准，S01/S03/S04/S05） */
  private async sweepTimeouts(client: PoolClient) {
    const now = this.now();
    // 1. 过期邀请
    await client.query(
      `UPDATE casesim.room_invitations SET status = 'expired', updated_at = $1
       WHERE status = 'pending' AND expires_at <= $1`,
      [now],
    );

    // 2. 过期 20s 候选预留席位（仅释放该席，保留其他已确认者，T06）
    const expiredSeats = (
      await client.query(
        `SELECT room_id, seat_index, user_id FROM casesim.room_seats
         WHERE state = 'reserved' AND reserved_until IS NOT NULL AND reserved_until <= $1
         FOR UPDATE`,
        [now],
      )
    ).rows;
    for (const seat of expiredSeats) {
      await client.query(
        `UPDATE casesim.room_seats
         SET user_id = NULL, state = 'empty', ready = false, reserved_until = NULL, queue_enqueued_at = NULL, updated_at = $3
         WHERE room_id = $1 AND seat_index = $2`,
        [seat.room_id, seat.seat_index, now],
      );
      if (seat.user_id) {
        await client.query(`DELETE FROM casesim.match_queue WHERE user_id = $1 AND matched_room_id = $2`, [
          seat.user_id,
          seat.room_id,
        ]);
      }
      // 纯匹配房若所有预留/就绪席均空则关闭
      const remaining = (
        await client.query(
          `SELECT count(*)::int AS cnt FROM casesim.room_seats WHERE room_id = $1 AND user_id IS NOT NULL`,
          [seat.room_id],
        )
      ).rows[0].cnt;
      if (remaining === 0) {
        await client.query(
          `UPDATE casesim.rooms SET stage = 'closed', updated_at = $2 WHERE id = $1 AND stage IN ('lobby','backfilling')`,
          [seat.room_id, now],
        );
      }
    }

    // 3. 过期 120s 断线保席（大厅与局中分别处理，S03/S05/T12）
    const expiredHolds = (
      await client.query(
        `SELECT s.room_id, s.seat_index, s.user_id, s.role_id, r.stage, r.host_user_id, r.match_id
         FROM casesim.room_seats s
         JOIN casesim.rooms r ON r.id = s.room_id
         WHERE s.state = 'disconnected' AND s.hold_until IS NOT NULL AND s.hold_until <= $1
         FOR UPDATE OF s, r`,
        [now],
      )
    ).rows;

    for (const h of expiredHolds) {
      if (h.stage === "lobby" || h.stage === "backfilling") {
        await client.query(
          `UPDATE casesim.room_seats
           SET user_id = NULL, state = 'empty', ready = false, hold_until = NULL, updated_at = $3
           WHERE room_id = $1 AND seat_index = $2`,
          [h.room_id, h.seat_index, now],
        );
        await this.ensureLobbyHostOrClose(client, h.room_id, h.host_user_id, now);
      } else if (h.stage === "in_match" && h.match_id) {
        await client.query(
          `UPDATE casesim.room_seats SET state = 'left', hold_until = NULL, updated_at = $3
           WHERE room_id = $1 AND seat_index = $2`,
          [h.room_id, h.seat_index, now],
        );
        await this.handleInMatchDeparture(client, h.room_id, h.match_id, h.role_id, "保席 120 秒届满未重连", now);
      }
    }
  }

  private async ensureLobbyHostOrClose(client: PoolClient, roomId: string, currentHostId: string, now: Date) {
    const seats = (
      await client.query(
        `SELECT user_id, state, joined_at, seat_index FROM casesim.room_seats
         WHERE room_id = $1 AND user_id IS NOT NULL ORDER BY joined_at ASC NULLS LAST, seat_index ASC`,
        [roomId],
      )
    ).rows;
    const online = seats.filter((s) => s.state === "ready" || s.state === "active");
    if (seats.length === 0) {
      await client.query(`UPDATE casesim.rooms SET stage = 'closed', updated_at = $2 WHERE id = $1`, [roomId, now]);
      return;
    }
    if (online.length > 0 && !online.some((s) => s.user_id === currentHostId)) {
      await client.query(`UPDATE casesim.rooms SET host_user_id = $2, updated_at = $3 WHERE id = $1`, [
        roomId,
        online[0].user_id,
        now,
      ]);
    }
  }

  /** 局中成员明确离开或保席到期：检查剩余在线人数是否足够保持制单/复核分离，否则安全中止未结业务（S05/T12） */
  private async handleInMatchDeparture(
    client: PoolClient,
    roomId: string,
    matchId: string,
    departedRoleId: string,
    reason: string,
    now: Date,
  ) {
    const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
    if (!match || match.stage !== "active") return;
    const activeSeats = (
      await client.query(
        `SELECT seat_index, user_id, role_id FROM casesim.room_seats
         WHERE room_id = $1 AND state = 'active' AND user_id IS NOT NULL ORDER BY seat_index ASC`,
        [roomId],
      )
    ).rows;

    // 少于 2 名在线真人（或缺少制单/独立复核分工）时安全中止未结业务，保留已结流水（T12）
    if (activeSeats.length < 2) {
      const state = match.state_json as MatchStateBlob;
      const tpl = getCaseTemplate(match.template_id);
      const ending = buildGroundedEnding({
        endingId: randomUUID(),
        companyName: tpl?.companyName ?? "独砺联机公司",
        kind: "aborted",
        ledger: state.ledger ?? [],
        finalBalance: match.balance,
        initialBalance: match.initial_balance,
        abortReason: `${ROLE_LABELS[departedRoleId as CaseRoleId] ?? departedRoleId}（${reason}），当前剩余活跃真人不足 2 人且无法保持制单与独立复核分离，未结业务已安全中止，已结资金 ${match.balance} 点与个人学习记录保留。`,
      });
      await client.query(
        `UPDATE casesim.matches SET stage = 'aborted', ending_json = $2::jsonb, updated_at = $3 WHERE id = $1`,
        [matchId, JSON.stringify(ending), now],
      );
      await client.query(`UPDATE casesim.rooms SET stage = 'aborted', updated_at = $2 WHERE id = $1`, [roomId, now]);
      await client.query(
        `UPDATE casesim.room_seats SET state = 'left', hold_until = NULL, reserved_until = NULL, updated_at = $2
         WHERE room_id = $1 AND state IN ('reserved','ready','active','disconnected')`,
        [roomId, now],
      );
      await this.appendMatchEvent(client, matchId, {
        channelId: tpl?.channels[0]?.id ?? "system",
        senderKind: "system",
        senderId: "system",
        senderName: "案件时钟",
        payload: {
          id: `sys-abort-${randomUUID()}`,
          senderRole: "系统提示",
          avatarSeed: "sys",
          text: ending.narrative,
          mentionIds: [],
          attachmentIds: [],
          businessDay: match.business_day,
        },
        now,
      });
    } else {
      // >=2 名在线真人：通知团队并允许剩余合格成员继续协作
      const tpl = getCaseTemplate(match.template_id);
      await this.appendMatchEvent(client, matchId, {
        channelId: tpl?.channels[0]?.id ?? "system",
        senderKind: "system",
        senderId: "system",
        senderName: "案件时钟",
        payload: {
          id: `sys-leave-${randomUUID()}`,
          senderRole: "系统提示",
          avatarSeed: "sys",
          text: `${ROLE_LABELS[departedRoleId as CaseRoleId] ?? departedRoleId}已离席（${reason}）。团队剩余 ${activeSeats.length} 名真人继续协作，制单与独立复核保持分离，不中途补入陌生人。`,
          mentionIds: [],
          attachmentIds: [],
          businessDay: match.business_day,
        },
        now,
      });
    }
  }

  private async appendMatchEvent(
    client: PoolClient,
    matchId: string,
    event: {
      channelId: string;
      senderKind: "npc" | "human" | "system";
      senderId: string;
      senderName: string;
      visibleRoles?: string[];
      visibleUsers?: string[];
      payload: Record<string, unknown>;
      now: Date;
    },
  ): Promise<number> {
    const seqRow = (
      await client.query(`UPDATE casesim.matches SET event_seq = event_seq + 1, updated_at = $2 WHERE id = $1 RETURNING event_seq`, [
        matchId,
        event.now,
      ])
    ).rows[0];
    const seq = seqRow.event_seq as number;
    const expiresAt =
      event.senderKind === "human"
        ? new Date(event.now.getTime() + NORMAL_CHAT_TTL_DAYS * 86400 * 1000)
        : null;
    await client.query(
      `INSERT INTO casesim.match_events(match_id, seq, channel_id, sender_kind, sender_id, sender_name, visible_roles, visible_users, payload, expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)`,
      [
        matchId,
        seq,
        event.channelId,
        event.senderKind,
        event.senderId,
        event.senderName,
        event.visibleRoles ?? null,
        event.visibleUsers ?? null,
        JSON.stringify({ ...event.payload, seq, createdAt: event.now.toISOString() }),
        expiresAt,
        event.now,
      ],
    );
    return seq;
  }

  private async getRoomView(client: PoolClient, roomId: string, viewerId: string) {
    const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1`, [roomId])).rows[0];
    if (!room) return null;
    const seatRows = (
      await client.query(
        `SELECT s.*, u.display_name, p.public_id, p.avatar_seed
         FROM casesim.room_seats s
         LEFT JOIN identity.users u ON u.id = s.user_id
         LEFT JOIN social.profiles p ON p.owner_id = s.user_id
         WHERE s.room_id = $1 ORDER BY s.seat_index ASC`,
        [roomId],
      )
    ).rows;

    const now = this.now();
    const waitSeconds =
      room.stage === "backfilling" && room.backfill_started_at
        ? Math.max(0, Math.floor((now.getTime() - new Date(room.backfill_started_at).getTime()) / 1000))
        : 0;
    const tpl = getCaseTemplate(room.template_id);
    const seatedHumanCount = seatRows.filter((s) => s.user_id && s.state !== "left" && s.state !== "empty").length;
    const emptyCount = room.capacity - seatedHumanCount;

    return {
      id: room.id,
      hostUserId: room.host_user_id,
      templateId: room.template_id,
      templateTitle: tpl?.title ?? room.template_id,
      companyName: tpl?.companyName ?? "独砺实训企业",
      capacity: room.capacity,
      subjects: room.subjects,
      riskLevel: room.risk_level,
      stage: room.stage,
      configVersion: room.config_version,
      matchId: room.match_id ?? null,
      seatedCount: seatedHumanCount,
      emptyCount,
      waitSeconds,
      longWaitReached: room.stage === "backfilling" && waitSeconds >= BACKFILL_LONG_WAIT_SECONDS,
      isHost: room.host_user_id === viewerId,
      seats: seatRows.map((s) => ({
        seatIndex: s.seat_index,
        roleId: s.role_id,
        roleLabel: ROLE_LABELS[s.role_id as CaseRoleId] ?? s.role_id,
        userId: s.user_id,
        publicId: s.user_id ? s.public_id ?? derivePublicId(s.user_id) : null,
        displayName: s.display_name ?? null,
        avatarSeed: s.avatar_seed ?? null,
        state: s.state,
        ready: s.ready,
        originKind: s.origin_kind,
        reservedUntil: s.reserved_until ? new Date(s.reserved_until).toISOString() : null,
        holdUntil: s.hold_until ? new Date(s.hold_until).toISOString() : null,
        isMe: s.user_id === viewerId,
      })),
    };
  }

  /** 获取当前用户的联机总览（所在房间 / 排队票 / 可重连对局） */
  async myOnlineState(actor: Principal) {
    return this.withTx(async (client) => {
      await this.social.ensureProfile(client, actor.id);
      await this.sweepTimeouts(client);

      const seat = (
        await client.query(
          `SELECT s.room_id, s.seat_index, s.state, r.stage, r.match_id
           FROM casesim.room_seats s JOIN casesim.rooms r ON r.id = s.room_id
           WHERE s.user_id = $1 AND s.state IN ('reserved','ready','active','disconnected')
             AND r.stage IN ('lobby','backfilling','in_match')
           LIMIT 1`,
          [actor.id],
        )
      ).rows[0];

      const queueRow = (
        await client.query(`SELECT * FROM casesim.match_queue WHERE user_id = $1 LIMIT 1`, [actor.id])
      ).rows[0];

      const room = seat ? await this.getRoomView(client, seat.room_id, actor.id) : null;
      const now = this.now();
      const queue = queueRow
        ? {
            id: queueRow.id,
            capacity: queueRow.capacity,
            subjects: queueRow.subjects,
            templateId: queueRow.template_id,
            riskLevel: queueRow.risk_level,
            status: queueRow.status,
            matchedRoomId: queueRow.matched_room_id,
            matchedSeatIndex: queueRow.matched_seat_index,
            reservedUntil: queueRow.reserved_until ? new Date(queueRow.reserved_until).toISOString() : null,
            enqueuedAt: new Date(queueRow.enqueued_at).toISOString(),
            waitSeconds: Math.max(0, Math.floor((now.getTime() - new Date(queueRow.enqueued_at).getTime()) / 1000)),
          }
        : null;

      return {
        room,
        queue,
        reconnectableMatchId: seat && seat.state === "disconnected" && seat.match_id ? seat.match_id : null,
        activeMatchId: seat && seat.state === "active" && seat.match_id ? seat.match_id : null,
        constants: {
          confirmTimeoutSeconds: MATCH_CONFIRM_TIMEOUT_SECONDS,
          longWaitSeconds: BACKFILL_LONG_WAIT_SECONDS,
          disconnectHoldSeconds: DISCONNECT_HOLD_SECONDS,
        },
      };
    });
  }

  /** 自建房间（仅占房主一席，尚未向队列开放，17.07） */
  async createRoom(actor: Principal, input: unknown) {
    const body = createRoomSchema.parse(input);
    const tpl = getCaseTemplate(body.templateId);
    if (!tpl) fail(400, "TEMPLATE_NOT_FOUND", "所选企业案例模板不存在。");
    if (!tpl.supportedCapacities.includes(body.capacity)) {
      fail(400, "CAPACITY_UNSUPPORTED", `「${tpl.title}」当前支持 ${tpl.supportedCapacities.join("/")} 人模板。`);
    }
    const roles = tpl.roleAssignments[body.capacity];
    if (!roles || roles.length !== body.capacity) {
      fail(400, "ROLE_TEMPLATE_MISSING", "该人数缺少预审的岗位分工模板。");
    }

    return this.withTx(async (client) => {
      await this.social.ensureProfile(client, actor.id);
      await this.sweepTimeouts(client);

      const busy = await client.query(
        `SELECT 1 FROM casesim.room_seats s JOIN casesim.rooms r ON r.id = s.room_id
         WHERE s.user_id = $1 AND s.state IN ('reserved','ready','active','disconnected') AND r.stage IN ('lobby','backfilling','in_match') LIMIT 1`,
        [actor.id],
      );
      if ((busy.rowCount ?? 0) > 0) fail(409, "ALREADY_IN_ROOM", "你已在其他房间或进行中对局内，不能同时占第二席。");

      const inQueue = await client.query(`SELECT 1 FROM casesim.match_queue WHERE user_id = $1 LIMIT 1`, [actor.id]);
      if ((inQueue.rowCount ?? 0) > 0) fail(409, "ALREADY_IN_QUEUE", "你当前正在快速匹配队列中，请先取消排队再建房。");

      const now = this.now();
      const room = (
        await client.query(
          `INSERT INTO casesim.rooms(host_user_id, template_id, capacity, subjects, risk_level, stage, config_version, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,'lobby',1,$6,$6) RETURNING id`,
          [actor.id, body.templateId, body.capacity, body.subjects, body.riskLevel, now],
        )
      ).rows[0];

      for (let i = 0; i < roles.length; i++) {
        const isHostSeat = i === 0;
        await client.query(
          `INSERT INTO casesim.room_seats(room_id, seat_index, role_id, user_id, state, ready, origin_kind, learned_knowledge, joined_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,'lobby',$7,$8,$9)`,
          [
            room.id,
            i,
            roles[i],
            isHostSeat ? actor.id : null,
            isHostSeat ? "ready" : "empty",
            false,
            isHostSeat ? body.learnedKnowledge : [],
            isHostSeat ? now : null,
            now,
          ],
        );
      }

      return { room: await this.getRoomView(client, room.id, actor.id) };
    });
  }

  /** 修改大厅配置（补位中须先停补；缩容不可小于已入座人数；全局变更清全员准备并令旧邀请失效，17.07/17.08/17.13/T05） */
  async updateRoomConfig(actor: Principal, roomId: string, input: unknown) {
    const body = updateRoomConfigSchema.parse(input);
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) fail(404, "ROOM_NOT_FOUND", "房间不存在。");
      if (room.host_user_id !== actor.id) fail(403, "HOST_ONLY", "只有房主可以调整房间配置。");
      if (room.stage === "backfilling") fail(409, "STOP_BACKFILL_FIRST", "正在补位匹配中，请先点击「停止补位」返回大厅再修改配置。");
      if (room.stage !== "lobby") fail(409, "ROOM_NOT_IN_LOBBY", "当前房间状态不允许修改配置。");
      if (room.config_version !== body.expectedConfigVersion) {
        fail(409, "ROOM_CONFIG_STALE", "房间配置版本已变化，请刷新大厅状态。");
      }

      const nextTemplateId = body.templateId ?? room.template_id;
      const nextCapacity = (body.capacity ?? room.capacity) as 2 | 4;
      const nextSubjects = body.subjects ?? room.subjects;
      const nextRisk = body.riskLevel ?? room.risk_level;
      const tpl = getCaseTemplate(nextTemplateId);
      if (!tpl) fail(400, "TEMPLATE_NOT_FOUND", "所选企业案例模板不存在。");
      if (!tpl.supportedCapacities.includes(nextCapacity)) {
        fail(400, "CAPACITY_UNSUPPORTED", `「${tpl.title}」不支持 ${nextCapacity} 人模板。`);
      }

      const seats = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 ORDER BY seat_index ASC FOR UPDATE`, [roomId])
      ).rows;
      const seated = seats.filter((s) => s.user_id !== null);
      if (nextCapacity < seated.length) {
        fail(409, "CAPACITY_BELOW_SEATED", `当前已入座 ${seated.length} 人，无法直接缩容至 ${nextCapacity} 人；请改选容量或等成员离开。`);
      }

      const roles = tpl.roleAssignments[nextCapacity]!;
      const now = this.now();
      await client.query(
        `UPDATE casesim.rooms
         SET template_id = $2, capacity = $3, subjects = $4, risk_level = $5, config_version = config_version + 1, updated_at = $6
         WHERE id = $1`,
        [roomId, nextTemplateId, nextCapacity, nextSubjects, nextRisk, now],
      );

      // 重建席位并保留已入座成员，清除全员准备状态（T05）
      await client.query(`DELETE FROM casesim.room_seats WHERE room_id = $1`, [roomId]);
      for (let i = 0; i < roles.length; i++) {
        const prev = seated[i];
        await client.query(
          `INSERT INTO casesim.room_seats(room_id, seat_index, role_id, user_id, state, ready, origin_kind, learned_knowledge, joined_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,false,'lobby',$6,$7,$8)`,
          [
            roomId,
            i,
            roles[i],
            prev?.user_id ?? null,
            prev?.user_id ? "ready" : "empty",
            prev?.learned_knowledge ?? [],
            prev?.joined_at ?? null,
            now,
          ],
        );
      }

      // 令该房所有待处理旧邀请失效（18.05/T10）
      await client.query(
        `UPDATE casesim.room_invitations SET status = 'invalidated', updated_at = $2 WHERE room_id = $1 AND status = 'pending'`,
        [roomId, now],
      );

      return { room: await this.getRoomView(client, roomId, actor.id) };
    });
  }

  /** 成员选岗与准备/取消准备（17.08） */
  async setReady(actor: Principal, roomId: string, input: unknown) {
    const body = roomReadySchema.parse(input);
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) fail(404, "ROOM_NOT_FOUND", "房间不存在。");
      if (room.stage !== "lobby") fail(409, "ROOM_NOT_IN_LOBBY", "当前阶段不可调整准备状态。");
      if (room.config_version !== body.expectedConfigVersion) {
        fail(409, "ROOM_CONFIG_STALE", "房间配置已更新，请查看最新配置后重新准备。");
      }

      const mySeat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 FOR UPDATE`, [roomId, actor.id])
      ).rows[0];
      if (!mySeat) fail(403, "NOT_IN_ROOM", "你不在该房间中。");

      const now = this.now();
      // 若切换目标空岗
      if (body.roleId && body.roleId !== mySeat.role_id) {
        const targetSeat = (
          await client.query(
            `SELECT * FROM casesim.room_seats WHERE room_id = $1 AND role_id = $2 AND user_id IS NULL FOR UPDATE`,
            [roomId, body.roleId],
          )
        ).rows[0];
        if (!targetSeat) fail(409, "ROLE_TAKEN", "该岗位已被占用。");
        await client.query(
          `UPDATE casesim.room_seats SET user_id = NULL, state = 'empty', ready = false, updated_at = $3 WHERE room_id = $1 AND seat_index = $2`,
          [roomId, mySeat.seat_index, now],
        );
        await client.query(
          `UPDATE casesim.room_seats SET user_id = $3, state = 'ready', ready = $4, learned_knowledge = $5, joined_at = $6, updated_at = $7
           WHERE room_id = $1 AND seat_index = $2`,
          [roomId, targetSeat.seat_index, actor.id, body.ready, body.learnedKnowledge ?? mySeat.learned_knowledge, mySeat.joined_at ?? now, now],
        );
      } else {
        await client.query(
          `UPDATE casesim.room_seats SET ready = $3, learned_knowledge = COALESCE($4, learned_knowledge), updated_at = $5
           WHERE room_id = $1 AND seat_index = $2`,
          [roomId, mySeat.seat_index, body.ready, body.learnedKnowledge ?? null, now],
        );
      }

      return { room: await this.getRoomView(client, roomId, actor.id) };
    });
  }

  /** 房主发出房间邀请（5 分钟有效、绑定配置版本、发出不占席，18.05/T10） */
  async sendRoomInvite(actor: Principal, roomId: string, input: unknown) {
    const body = roomInviteSendSchema.parse(input);
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const dup = (
        await client.query(`SELECT id, status FROM casesim.room_invitations WHERE operation_id = $1 AND inviter_id = $2`, [
          body.operationId,
          actor.id,
        ])
      ).rows[0];
      if (dup) return { id: dup.id, status: dup.status, deduplicated: true };

      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) fail(404, "ROOM_NOT_FOUND", "房间不存在。");
      if (room.host_user_id !== actor.id) fail(403, "HOST_ONLY", "只有房主可以发出房间邀请。");
      if (room.stage !== "lobby") fail(409, "ROOM_NOT_IN_LOBBY", "当前房间已开始补位或已开局，不能继续发邀请。");
      if (room.config_version !== body.expectedConfigVersion) {
        fail(409, "ROOM_CONFIG_STALE", "房间配置已变更，请刷新后再邀请。");
      }

      if (!(await this.social.areFriends(client, actor.id, body.targetUserId))) {
        fail(403, "FRIENDS_ONLY", "只能向已确认的独砺好友发送房间邀请。");
      }
      if (await this.social.isBlockedEitherWay(client, actor.id, body.targetUserId)) {
        fail(403, "INVITE_BLOCKED", "当前无法向对方发送邀请。");
      }

      const targetProfile = await this.social.ensureProfile(client, body.targetUserId);
      if (!targetProfile.allow_room_invites) {
        fail(403, "INVITE_DISABLED", "对方当前未开启接收房间邀请。");
      }

      const emptySeats = (
        await client.query(`SELECT count(*)::int AS cnt FROM casesim.room_seats WHERE room_id = $1 AND user_id IS NULL`, [roomId])
      ).rows[0].cnt;
      if (emptySeats <= 0) fail(409, "ROOM_FULL", "当前房间已满员。");

      const now = this.now();
      const expiresAt = new Date(now.getTime() + INVITE_TTL_SECONDS * 1000);
      // 同一房间对同一好友仅保留一条待处理邀请（18.10）
      await client.query(
        `UPDATE casesim.room_invitations SET status = 'revoked', updated_at = $3
         WHERE room_id = $1 AND invitee_id = $2 AND status = 'pending'`,
        [roomId, body.targetUserId, now],
      );
      const row = (
        await client.query(
          `INSERT INTO casesim.room_invitations(operation_id, room_id, config_version, inviter_id, invitee_id, status, expires_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,'pending',$6,$7,$7) RETURNING id, status, expires_at`,
          [body.operationId, roomId, room.config_version, actor.id, body.targetUserId, expiresAt, now],
        )
      ).rows[0];
      return { id: row.id, status: row.status, expiresAt: new Date(row.expires_at).toISOString(), deduplicated: false };
    });
  }

  /** 受邀人回应房间邀请（原子抢占最后一席、处理排队冲突、重复接受只占一席，18.06/T10） */
  async respondRoomInvite(actor: Principal, inviteId: string, input: unknown) {
    const body = roomInviteRespondSchema.parse(input);
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const inv = (await client.query(`SELECT * FROM casesim.room_invitations WHERE id = $1 FOR UPDATE`, [inviteId])).rows[0];
      if (!inv) fail(404, "INVITE_NOT_FOUND", "邀请不存在。");
      if (inv.invitee_id !== actor.id) fail(403, "FORBIDDEN", "只有受邀人可以处理该邀请。");

      if (body.action === "reject") {
        if (inv.status === "pending") {
          await client.query(`UPDATE casesim.room_invitations SET status = 'rejected', updated_at = $2 WHERE id = $1`, [
            inviteId,
            this.now(),
          ]);
        }
        return { id: inv.id, status: "rejected" };
      }

      // 重复接受幂等处理（T10：同一邀请重复接受只占一席）
      if (inv.status === "accepted") {
        return { id: inv.id, status: "accepted", room: await this.getRoomView(client, inv.room_id, actor.id), deduplicated: true };
      }
      if (inv.status !== "pending") {
        fail(409, "INVITE_NO_LONGER_VALID", inv.status === "expired" ? "该房间邀请已过期。" : "该邀请已失效（房主已改配置、开始补位或撤销）。");
      }

      const now = this.now();
      if (new Date(inv.expires_at) <= now) {
        await client.query(`UPDATE casesim.room_invitations SET status = 'expired', updated_at = $2 WHERE id = $1`, [inviteId, now]);
        fail(409, "INVITE_EXPIRED", "该房间邀请已超过 5 分钟有效期。");
      }

      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [inv.room_id])).rows[0];
      if (!room || room.stage !== "lobby" || room.config_version !== inv.config_version) {
        await client.query(`UPDATE casesim.room_invitations SET status = 'invalidated', updated_at = $2 WHERE id = $1`, [inviteId, now]);
        fail(409, "INVITE_INVALIDATED", "房间已变更配置、开始补位或已开局，原邀请已失效。");
      }

      if (!(await this.social.areFriends(client, inv.inviter_id, actor.id)) || (await this.social.isBlockedEitherWay(client, inv.inviter_id, actor.id))) {
        await client.query(`UPDATE casesim.room_invitations SET status = 'revoked', updated_at = $2 WHERE id = $1`, [inviteId, now]);
        fail(403, "INVITE_RELATION_INVALID", "双方已非好友或存在屏蔽关系，无法加入。");
      }

      // 检查与房内任意成员的屏蔽关系
      const roomMembers = (
        await client.query(`SELECT user_id, learned_knowledge FROM casesim.room_seats WHERE room_id = $1 AND user_id IS NOT NULL`, [room.id])
      ).rows;
      for (const m of roomMembers) {
        if (await this.social.isBlockedEitherWay(client, actor.id, m.user_id)) {
          fail(403, "ROOM_MEMBER_BLOCKED", "当前无法加入该房间。");
        }
      }

      // 检查是否已在其他房间或进行中对局
      const existingSeat = (
        await client.query(
          `SELECT room_id FROM casesim.room_seats s JOIN casesim.rooms r ON r.id = s.room_id
           WHERE s.user_id = $1 AND s.state IN ('reserved','ready','active','disconnected') AND r.stage IN ('lobby','backfilling','in_match') LIMIT 1`,
          [actor.id],
        )
      ).rows[0];
      if (existingSeat) {
        if (existingSeat.room_id === room.id) {
          return { id: inv.id, status: "accepted", room: await this.getRoomView(client, room.id, actor.id), deduplicated: true };
        }
        fail(409, "ALREADY_IN_ACTIVE_SESSION", "你当前已在其他房间或对局中，不能同时占第二席。");
      }

      // 校验空席（先校验空席再处理排队，确保满房失败时不破坏原排队票！T10）
      const openSeat = (
        await client.query(
          `SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id IS NULL ORDER BY seat_index ASC LIMIT 1 FOR UPDATE`,
          [room.id],
        )
      ).rows[0];
      if (!openSeat) {
        await client.query(`UPDATE casesim.room_invitations SET status = 'room_full', updated_at = $2 WHERE id = $1`, [inviteId, now]);
        fail(409, "ROOM_FULL", "房间最后一席已被其他成员占满，你的原有状态未受影响。");
      }

      // 检查是否在快速匹配队列中（18.06：需明示接受将退出排队，入房成功才撤原票）
      const inQueue = (await client.query(`SELECT id FROM casesim.match_queue WHERE user_id = $1 FOR UPDATE`, [actor.id])).rows[0];
      if (inQueue && !body.confirmLeaveQueue) {
        fail(409, "INVITE_CONFIRM_LEAVE_QUEUE", "你当前正在快速匹配排队中，接受该邀请将退出原队列，请确认后继续。");
      }

      // 校验已学范围兼容性（若提供了 learnedKnowledge）
      const tpl = getCaseTemplate(room.template_id);
      if (tpl && body.learnedKnowledge && body.learnedKnowledge.length > 0) {
        const allLearned = [...roomMembers.map((m) => m.learned_knowledge as string[]).filter((a) => a.length > 0), body.learnedKnowledge];
        const inter = intersectLearnedKnowledge(allLearned);
        const hasAny = tpl.tasks.some((t) => isTaskEligible(t, inter, room.subjects).eligible);
        if (!hasAny) {
          fail(409, "KNOWLEDGE_SCOPE_MISMATCH", "该房间当前业务超出你已学范围，暂不可加入。");
        }
      }

      // 原子落座（刚入座尚未准备，ready = false，T10）
      await client.query(
        `UPDATE casesim.room_seats
         SET user_id = $3, state = 'ready', ready = false, origin_kind = 'lobby', learned_knowledge = $4, joined_at = $5, updated_at = $5
         WHERE room_id = $1 AND seat_index = $2`,
        [room.id, openSeat.seat_index, actor.id, body.learnedKnowledge ?? [], now],
      );
      await client.query(`UPDATE casesim.room_invitations SET status = 'accepted', updated_at = $2 WHERE id = $1`, [inviteId, now]);
      if (inQueue) {
        await client.query(`DELETE FROM casesim.match_queue WHERE id = $1`, [inQueue.id]);
      }

      return { id: inv.id, status: "accepted", room: await this.getRoomView(client, room.id, actor.id), deduplicated: false };
    });
  }

  /** 房主移出未开局成员（须选原因；被移者本轮不再补回该房，17.13） */
  async kickMember(actor: Principal, roomId: string, input: unknown) {
    const { targetUserId } = roomKickSchema.parse(input);
    if (targetUserId === actor.id) fail(400, "CANNOT_KICK_SELF", "不能移出自己。");
    return this.withTx(async (client) => {
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) fail(404, "ROOM_NOT_FOUND", "房间不存在。");
      if (room.host_user_id !== actor.id) fail(403, "HOST_ONLY", "只有房主可以移出未开局成员。");
      if (room.stage !== "lobby") fail(409, "CANNOT_KICK_AFTER_START", "补位中或开局后不可移出成员。");
      const now = this.now();
      await client.query(
        `UPDATE casesim.room_seats SET user_id = NULL, state = 'empty', ready = false, updated_at = $3 WHERE room_id = $1 AND user_id = $2`,
        [roomId, targetUserId, now],
      );
      await client.query(
        `UPDATE casesim.rooms SET kicked_users = array_append(kicked_users, $2::uuid), updated_at = $3 WHERE id = $1 AND NOT ($2::uuid = ANY(kicked_users))`,
        [roomId, targetUserId, now],
      );
      return { room: await this.getRoomView(client, roomId, actor.id) };
    });
  }

  /** 房主转交或离房（17.14 / T11） */
  async transferHost(actor: Principal, roomId: string, input: unknown) {
    const { targetUserId } = roomTransferHostSchema.parse(input);
    return this.withTx(async (client) => {
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) fail(404, "ROOM_NOT_FOUND", "房间不存在。");
      if (room.host_user_id !== actor.id) fail(403, "HOST_ONLY", "只有房主可以转交房主权。");
      if (room.stage !== "lobby") fail(409, "HOST_TRANSFER_LOBBY_ONLY", "请先停止补位返回大厅再转交房主。");
      const candidates = (
        await client.query(
          `SELECT user_id FROM casesim.room_seats
           WHERE room_id = $1 AND user_id IS NOT NULL AND user_id <> $2 AND state IN ('ready','active')
           ORDER BY joined_at ASC NULLS LAST, seat_index ASC`,
          [roomId, actor.id],
        )
      ).rows;
      const next = targetUserId
        ? candidates.find((c) => c.user_id === targetUserId)
        : candidates[0];
      if (!next) fail(409, "NO_HOST_CANDIDATE", "大厅内暂无其他可接任的在线成员。");
      await client.query(`UPDATE casesim.rooms SET host_user_id = $2, updated_at = $3 WHERE id = $1`, [
        roomId,
        next.user_id,
        this.now(),
      ]);
      return { room: await this.getRoomView(client, roomId, actor.id) };
    });
  }

  /** 离开大厅房间（房主离开先停补再按最早入座在线成员交接，无人则关闭，17.14/T11） */
  async leaveLobbyRoom(actor: Principal, roomId: string) {
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) return { left: true };
      if (room.stage === "in_match") {
        fail(409, "ALREADY_IN_MATCH", "对局已经开始，请通过「离开对局」流程退出。");
      }
      const now = this.now();
      if (room.stage === "backfilling" && room.host_user_id === actor.id) {
        await this.releaseQueueSeatsBackToQueue(client, roomId, now);
      }
      await client.query(
        `UPDATE casesim.room_seats SET user_id = NULL, state = 'empty', ready = false, reserved_until = NULL, updated_at = $3
         WHERE room_id = $1 AND user_id = $2`,
        [roomId, actor.id, now],
      );
      await this.ensureLobbyHostOrClose(client, roomId, room.host_user_id, now);
      return { left: true };
    });
  }

  private async releaseQueueSeatsBackToQueue(client: PoolClient, roomId: string, now: Date) {
    const qSeats = (
      await client.query(
        `SELECT seat_index, user_id, learned_knowledge, queue_enqueued_at FROM casesim.room_seats
         WHERE room_id = $1 AND origin_kind = 'queue' AND user_id IS NOT NULL FOR UPDATE`,
        [roomId],
      )
    ).rows;
    const room = (await client.query(`SELECT capacity, subjects, template_id, risk_level FROM casesim.rooms WHERE id = $1`, [roomId])).rows[0];
    for (const s of qSeats) {
      await client.query(
        `UPDATE casesim.room_seats
         SET user_id = NULL, state = 'empty', ready = false, origin_kind = 'lobby', reserved_until = NULL, queue_enqueued_at = NULL, updated_at = $3
         WHERE room_id = $1 AND seat_index = $2`,
        [roomId, s.seat_index, now],
      );
      // 保留原等待时长重入队列（17.12 / T06）
      await client.query(
        `INSERT INTO casesim.match_queue(operation_id, user_id, capacity, subjects, template_id, risk_level, learned_knowledge, status, enqueued_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'waiting',$8,$9)
         ON CONFLICT (user_id) DO UPDATE SET status = 'waiting', matched_room_id = NULL, matched_seat_index = NULL, reserved_until = NULL, enqueued_at = LEAST(casesim.match_queue.enqueued_at, EXCLUDED.enqueued_at), updated_at = $9`,
        [
          randomUUID(),
          s.user_id,
          room.capacity,
          room.subjects,
          room.template_id,
          room.risk_level,
          s.learned_knowledge ?? [],
          s.queue_enqueued_at ?? now,
          now,
        ],
      );
    }
    await client.query(`UPDATE casesim.rooms SET stage = 'lobby', backfill_started_at = NULL, updated_at = $2 WHERE id = $1`, [
      roomId,
      now,
    ]);
  }

  /** 房主点开始：满房直接原子开局；未满房冻结配置、失效邀请、启动空位自动补真人（17.09/T03/T04/T05） */
  async startRoom(actor: Principal, roomId: string, input: unknown) {
    const body = roomStartSchema.parse(input);
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) fail(404, "ROOM_NOT_FOUND", "房间不存在。");
      if (room.host_user_id !== actor.id) fail(403, "HOST_ONLY", "只有房主可以开始对局或启动补位。");
      if (room.stage === "in_match" && room.match_id) {
        return { started: true, matchId: room.match_id, room: await this.getRoomView(client, roomId, actor.id) };
      }
      if (room.stage !== "lobby") {
        return { started: false, room: await this.getRoomView(client, roomId, actor.id) };
      }
      if (room.config_version !== body.expectedConfigVersion) {
        fail(409, "ROOM_CONFIG_STALE", "房间配置已变化，过时请求未锁席，请刷新后重试。");
      }

      const seats = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 ORDER BY seat_index ASC FOR UPDATE`, [roomId])
      ).rows;
      const now = this.now();

      // 房主点击开始即确认本人准备（17.08）
      const hostSeat = seats.find((s) => s.user_id === actor.id);
      if (!hostSeat) fail(403, "NOT_IN_ROOM", "房主未在房间席位中。");
      await client.query(`UPDATE casesim.room_seats SET ready = true, updated_at = $3 WHERE room_id = $1 AND seat_index = $2`, [
        roomId,
        hostSeat.seat_index,
        now,
      ]);
      hostSeat.ready = true;

      // 其余已入座成员必须全部准备（T05）
      const unreadyOthers = seats.filter((s) => s.user_id && s.user_id !== actor.id && !s.ready);
      if (unreadyOthers.length > 0) {
        fail(409, "MEMBERS_NOT_READY", `仍有 ${unreadyOthers.length} 位已入座成员尚未准备，请等待全员准备后再开始。`);
      }

      // 结束所有待答复邀请（17.09）
      await client.query(
        `UPDATE casesim.room_invitations SET status = 'invalidated', updated_at = $2 WHERE room_id = $1 AND status = 'pending'`,
        [roomId, now],
      );

      const emptySeats = seats.filter((s) => !s.user_id);
      if (emptySeats.length === 0) {
        const matchId = await this.launchMatchAtomic(client, roomId, now);
        return { started: true, matchId, room: await this.getRoomView(client, roomId, actor.id) };
      }

      // 启动补位匹配，只把空缺席位放入匹配（T03/T04）
      await client.query(
        `UPDATE casesim.rooms SET stage = 'backfilling', backfill_started_at = $2, updated_at = $2 WHERE id = $1`,
        [roomId, now],
      );
      await this.tryFillBackfillingRoom(client, roomId, now);
      const updatedRoom = await this.getRoomView(client, roomId, actor.id);
      return { started: updatedRoom?.stage === "in_match", matchId: updatedRoom?.matchId ?? null, room: updatedRoom };
    });
  }

  /** 房主停止补位返回大厅（原班人留厅，队列候选释放并保留原等待时长，17.12/T06/T07） */
  async stopBackfill(actor: Principal, roomId: string) {
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) fail(404, "ROOM_NOT_FOUND", "房间不存在。");
      if (room.host_user_id !== actor.id) fail(403, "HOST_ONLY", "只有房主可以停止补位。");
      if (room.stage === "in_match") {
        fail(409, "ALREADY_IN_MATCH", "对局已成功锁定开局，如需退出请使用「离开对局」。");
      }
      if (room.stage === "backfilling") {
        await this.releaseQueueSeatsBackToQueue(client, roomId, this.now());
      }
      return { room: await this.getRoomView(client, roomId, actor.id) };
    });
  }

  /** 判断某排队候选人是否与房间完全兼容（科目/人数/风险/屏蔽/被踢/已学知识点交集，17.05/T08/T20） */
  private async isCandidateCompatible(
    client: PoolClient,
    room: { id: string; template_id: string; capacity: number; subjects: string[]; risk_level: string; kicked_users: string[] },
    seatedUsers: { user_id: string; learned_knowledge: string[] }[],
    candidate: { user_id: string; capacity: number; subjects: string[]; template_id: string | null; risk_level: string; learned_knowledge: string[] },
  ): Promise<boolean> {
    if (candidate.capacity !== room.capacity) return false;
    if (candidate.risk_level !== room.risk_level) return false;
    if (candidate.template_id && candidate.template_id !== room.template_id) return false;
    if (!room.subjects.every((s) => candidate.subjects.includes(s))) return false;
    if (room.kicked_users.includes(candidate.user_id)) return false;
    for (const s of seatedUsers) {
      if (s.user_id === candidate.user_id) return false;
      if (await this.social.isBlockedEitherWay(client, s.user_id, candidate.user_id)) return false;
    }
    const tpl = getCaseTemplate(room.template_id);
    if (!tpl) return false;
    const knowledgeLists = [
      ...seatedUsers.map((s) => s.learned_knowledge).filter((l) => l.length > 0),
      ...(candidate.learned_knowledge.length > 0 ? [candidate.learned_knowledge] : []),
    ];
    if (knowledgeLists.length > 0) {
      const inter = intersectLearnedKnowledge(knowledgeLists);
      const ok = tpl.tasks.some((t) => isTaskEligible(t, inter, room.subjects as CpaSubject[]).eligible);
      if (!ok) return false;
    }
    return true;
  }

  /** 为补位中的房间从等待队列按 FIFO 严格匹配补齐空席（17.06/T03/T04/T20） */
  private async tryFillBackfillingRoom(client: PoolClient, roomId: string, now: Date) {
    const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
    if (!room || room.stage !== "backfilling") return;

    const seats = (
      await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 ORDER BY seat_index ASC FOR UPDATE`, [roomId])
    ).rows;
    const emptySeats = seats.filter((s) => !s.user_id);
    if (emptySeats.length === 0) return;

    const seatedUsers = seats
      .filter((s) => s.user_id)
      .map((s) => ({ user_id: s.user_id as string, learned_knowledge: (s.learned_knowledge ?? []) as string[] }));

    const queueCandidates = (
      await client.query(
        `SELECT * FROM casesim.match_queue WHERE status = 'waiting' ORDER BY enqueued_at ASC, id ASC FOR UPDATE SKIP LOCKED`,
      )
    ).rows;

    const reserveUntil = new Date(now.getTime() + MATCH_CONFIRM_TIMEOUT_SECONDS * 1000);
    for (const seat of emptySeats) {
      let chosen: (typeof queueCandidates)[number] | undefined;
      for (const cand of queueCandidates) {
        if (cand.__picked) continue;
        if (await this.isCandidateCompatible(client, room, seatedUsers, cand)) {
          chosen = cand;
          cand.__picked = true;
          break;
        }
      }
      if (!chosen) break;
      await client.query(
        `UPDATE casesim.room_seats
         SET user_id = $3, state = 'reserved', ready = false, origin_kind = 'queue',
             learned_knowledge = $4, reserved_until = $5, queue_enqueued_at = $6, joined_at = $7, updated_at = $7
         WHERE room_id = $1 AND seat_index = $2`,
        [roomId, seat.seat_index, chosen.user_id, chosen.learned_knowledge ?? [], reserveUntil, chosen.enqueued_at, now],
      );
      await client.query(
        `UPDATE casesim.match_queue
         SET status = 'matched', matched_room_id = $2, matched_seat_index = $3, reserved_until = $4, updated_at = $5
         WHERE id = $1`,
        [chosen.id, roomId, seat.seat_index, reserveUntil, now],
      );
      seatedUsers.push({ user_id: chosen.user_id, learned_knowledge: chosen.learned_knowledge ?? [] });
    }
  }

  /** 快速匹配入队：优先补位兼容自建房，其次从 FIFO 队列凑成纯匹配房（17.04/17.06/T02/T20） */
  async enqueueMatch(actor: Principal, input: unknown) {
    const body = enqueueMatchSchema.parse(input);
    return this.withTx(async (client) => {
      await this.social.ensureProfile(client, actor.id);
      await this.sweepTimeouts(client);

      // 同一账号多设备重复排队直接返回原票，不产生第二张票（T20）
      const existingTicket = (
        await client.query(`SELECT * FROM casesim.match_queue WHERE user_id = $1 FOR UPDATE`, [actor.id])
      ).rows[0];
      if (existingTicket) {
        return {
          ticketId: existingTicket.id,
          status: existingTicket.status,
          matchedRoomId: existingTicket.matched_room_id,
          deduplicated: true,
        };
      }

      const activeSeat = (
        await client.query(
          `SELECT s.room_id FROM casesim.room_seats s JOIN casesim.rooms r ON r.id = s.room_id
           WHERE s.user_id = $1 AND s.state IN ('reserved','ready','active','disconnected') AND r.stage IN ('lobby','backfilling','in_match') LIMIT 1`,
          [actor.id],
        )
      ).rows[0];
      if (activeSeat) fail(409, "ALREADY_IN_ROOM", "你当前已在房间或对局中，无法重复排队。");

      const now = this.now();
      const inserted = (
        await client.query(
          `INSERT INTO casesim.match_queue(operation_id, user_id, capacity, subjects, template_id, risk_level, learned_knowledge, status, enqueued_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'waiting',$8,$8) RETURNING *`,
          [body.operationId, actor.id, body.capacity, body.subjects, body.templateId ?? null, body.riskLevel, body.learnedKnowledge, now],
        )
      ).rows[0];

      // 1. 优先尝试补位等待中的自建房（按 backfill_started_at FIFO）
      const backfillingRooms = (
        await client.query(
          `SELECT id FROM casesim.rooms WHERE stage = 'backfilling' AND capacity = $1 AND risk_level = $2 ORDER BY backfill_started_at ASC NULLS LAST`,
          [body.capacity, body.riskLevel],
        )
      ).rows;
      for (const br of backfillingRooms) {
        await this.tryFillBackfillingRoom(client, br.id, now);
      }

      // 复查当前票是否已被补位匹配
      let ticket = (await client.query(`SELECT * FROM casesim.match_queue WHERE id = $1`, [inserted.id])).rows[0];
      if (ticket.status === "matched") {
        return { ticketId: ticket.id, status: ticket.status, matchedRoomId: ticket.matched_room_id, deduplicated: false };
      }

      // 2. 尝试与排队中的其他真人凑成新纯匹配房（T02）
      await this.tryFormPureMatchRoom(client, body.capacity, body.riskLevel, body.subjects, body.templateId ?? null, now);
      ticket = (await client.query(`SELECT * FROM casesim.match_queue WHERE id = $1`, [inserted.id])).rows[0];
      return {
        ticketId: ticket.id,
        status: ticket.status,
        matchedRoomId: ticket.matched_room_id,
        deduplicated: false,
      };
    });
  }

  private async tryFormPureMatchRoom(
    client: PoolClient,
    capacity: 2 | 4,
    riskLevel: RiskLevel,
    subjects: CpaSubject[],
    preferredTemplateId: string | null,
    now: Date,
  ) {
    const waiting = (
      await client.query(
        `SELECT * FROM casesim.match_queue WHERE status = 'waiting' AND capacity = $1 AND risk_level = $2 ORDER BY enqueued_at ASC, id ASC FOR UPDATE SKIP LOCKED`,
        [capacity, riskLevel],
      )
    ).rows;
    if (waiting.length < capacity) return;

    // 挑选合格模板
    const candidateTemplates = preferredTemplateId
      ? [getCaseTemplate(preferredTemplateId)].filter((t): t is NonNullable<typeof t> => Boolean(t))
      : ["acct-reimbursement-480", "acct-depreciation-straight-line", "dual-qiao-handover"]
          .map((id) => getCaseTemplate(id))
          .filter((t): t is NonNullable<typeof t> => Boolean(t && t.supportedCapacities.includes(capacity)));

    for (const tpl of candidateTemplates) {
      if (!tpl.supportedCapacities.includes(capacity)) continue;
      if (!tpl.subjects.some((s) => subjects.includes(s))) continue;
      const roles = tpl.roleAssignments[capacity];
      if (!roles) continue;

      const group: typeof waiting = [];
      for (const cand of waiting) {
        if (cand.template_id && cand.template_id !== tpl.id) continue;
        if (!tpl.subjects.some((s) => cand.subjects.includes(s))) continue;
        let conflict = false;
        for (const member of group) {
          if (await this.social.isBlockedEitherWay(client, member.user_id, cand.user_id)) {
            conflict = true;
            break;
          }
        }
        if (conflict) continue;
        const lists = [...group.map((g) => g.learned_knowledge as string[]), cand.learned_knowledge as string[]].filter(
          (l) => l.length > 0,
        );
        if (lists.length > 0) {
          const inter = intersectLearnedKnowledge(lists);
          if (!tpl.tasks.some((t) => isTaskEligible(t, inter, subjects).eligible)) continue;
        }
        group.push(cand);
        if (group.length === capacity) break;
      }

      if (group.length === capacity) {
        const reserveUntil = new Date(now.getTime() + MATCH_CONFIRM_TIMEOUT_SECONDS * 1000);
        const room = (
          await client.query(
            `INSERT INTO casesim.rooms(host_user_id, template_id, capacity, subjects, risk_level, stage, config_version, backfill_started_at, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,'backfilling',1,$6,$6,$6) RETURNING id`,
            [group[0].user_id, tpl.id, capacity, subjects, riskLevel, now],
          )
        ).rows[0];
        for (let i = 0; i < capacity; i++) {
          const member = group[i];
          await client.query(
            `INSERT INTO casesim.room_seats(room_id, seat_index, role_id, user_id, state, ready, origin_kind, learned_knowledge, reserved_until, queue_enqueued_at, joined_at, updated_at)
             VALUES ($1,$2,$3,$4,'reserved',false,'queue',$5,$6,$7,$8,$8)`,
            [room.id, i, roles[i], member.user_id, member.learned_knowledge ?? [], reserveUntil, member.enqueued_at, now],
          );
          await client.query(
            `UPDATE casesim.match_queue SET status = 'matched', matched_room_id = $2, matched_seat_index = $3, reserved_until = $4, updated_at = $5 WHERE id = $1`,
            [member.id, room.id, i, reserveUntil, now],
          );
        }
        return;
      }
    }
  }

  /** 取消个人快速匹配（若已锁席开局则提示走离开对局，17.12/T07） */
  async cancelMatchQueue(actor: Principal) {
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const seat = (
        await client.query(
          `SELECT s.room_id, s.seat_index, s.state, r.stage
           FROM casesim.room_seats s JOIN casesim.rooms r ON r.id = s.room_id
           WHERE s.user_id = $1 AND s.state IN ('reserved','ready','active') FOR UPDATE OF s, r`,
          [actor.id],
        )
      ).rows[0];

      if (seat && seat.stage === "in_match") {
        fail(409, "ALREADY_IN_MATCH", "对局已成功开局，请通过「离开对局」流程退出。");
      }
      const now = this.now();
      if (seat && seat.state === "reserved") {
        await client.query(
          `UPDATE casesim.room_seats SET user_id = NULL, state = 'empty', ready = false, reserved_until = NULL, queue_enqueued_at = NULL, updated_at = $3
           WHERE room_id = $1 AND seat_index = $2`,
          [seat.room_id, seat.seat_index, now],
        );
      }
      await client.query(`DELETE FROM casesim.match_queue WHERE user_id = $1`, [actor.id]);
      return { canceled: true };
    });
  }

  /** 候选人 20 秒内确认或拒绝岗位（17.10/T02/T03/T04/T06/T07） */
  async confirmMatchSeat(actor: Principal, input: unknown) {
    const body = confirmMatchSeatSchema.parse(input);
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [body.roomId])).rows[0];
      if (!room) fail(404, "ROOM_NOT_FOUND", "房间不存在或已关闭。");

      if (room.stage === "in_match" && room.match_id) {
        const myActive = (
          await client.query(`SELECT 1 FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2`, [room.id, actor.id])
        ).rows[0];
        if (myActive) return { confirmed: true, started: true, matchId: room.match_id, room: await this.getRoomView(client, room.id, actor.id) };
        fail(409, "ROOM_ALREADY_STARTED", "该局已开局，旧确认不能重新占位。");
      }

      if (room.stage !== "backfilling") {
        fail(409, "RESERVATION_EXPIRED", "补位已停止或席位已释放，旧确认无法恢复占位。");
      }

      const seat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 FOR UPDATE`, [room.id, actor.id])
      ).rows[0];
      if (!seat) fail(409, "RESERVATION_RELEASED", "你的预留席位已超时或已释放，可重新排队。");

      const now = this.now();
      if (!body.accept) {
        // 拒绝：仅释放该席，保留其他已确认者与原队伍，立刻尝试补下一位 FIFO 候选（T06）
        await client.query(
          `UPDATE casesim.room_seats SET user_id = NULL, state = 'empty', ready = false, reserved_until = NULL, queue_enqueued_at = NULL, updated_at = $3
           WHERE room_id = $1 AND seat_index = $2`,
          [room.id, seat.seat_index, now],
        );
        await client.query(`DELETE FROM casesim.match_queue WHERE user_id = $1`, [actor.id]);
        await this.tryFillBackfillingRoom(client, room.id, now);
        return { confirmed: false, started: false, matchId: null, room: null };
      }

      // 重复确认复用原回执（17.10）
      if (seat.state === "ready" && seat.ready) {
        return { confirmed: true, started: false, matchId: null, room: await this.getRoomView(client, room.id, actor.id) };
      }

      if (seat.reserved_until && new Date(seat.reserved_until) <= now) {
        fail(409, "RESERVATION_TIMEOUT", "确认已超过 20 秒时限，席位已释放。");
      }

      await client.query(
        `UPDATE casesim.room_seats SET state = 'ready', ready = true, reserved_until = NULL, updated_at = $3
         WHERE room_id = $1 AND seat_index = $2`,
        [room.id, seat.seat_index, now],
      );
      await client.query(`DELETE FROM casesim.match_queue WHERE user_id = $1`, [actor.id]);

      // 检查是否席满且全员就绪 → 一次性原子锁席并开局（S02）
      const allSeats = (await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1`, [room.id])).rows;
      const allReady = allSeats.length === room.capacity && allSeats.every((s) => s.user_id && s.state === "ready" && s.ready);
      if (allReady) {
        const matchId = await this.launchMatchAtomic(client, room.id, now);
        return { confirmed: true, started: true, matchId, room: await this.getRoomView(client, room.id, actor.id) };
      }

      return { confirmed: true, started: false, matchId: null, room: await this.getRoomView(client, room.id, actor.id) };
    });
  }

  /** S02：在同一事务内重查屏蔽与已学范围，唯一锁席并创建一局（一个局号 + 初始 24 点经营资金） */
  private async launchMatchAtomic(client: PoolClient, roomId: string, now: Date): Promise<string> {
    const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
    if (room.match_id && room.stage === "in_match") return room.match_id as string;

    const seats = (
      await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 ORDER BY seat_index ASC FOR UPDATE`, [roomId])
    ).rows;
    if (seats.length !== room.capacity || seats.some((s) => !s.user_id || !s.ready)) {
      fail(409, "SEATS_NOT_READY", "房间席位尚未全员就绪。");
    }

    // 重查全员屏蔽关系（S02 / 18.07）
    for (let i = 0; i < seats.length; i++) {
      for (let j = i + 1; j < seats.length; j++) {
        if (await this.social.isBlockedEitherWay(client, seats[i].user_id, seats[j].user_id)) {
          fail(409, "BLOCKED_CONFLICT_ON_LOCK", "成员间存在屏蔽关系，已取消本次锁席。");
        }
      }
    }

    const tpl = getCaseTemplate(room.template_id);
    if (!tpl) fail(400, "TEMPLATE_NOT_FOUND", "案例模板不存在。");

    const lists = seats.map((s) => (s.learned_knowledge ?? []) as string[]).filter((l) => l.length > 0);
    const inter = lists.length > 0 ? intersectLearnedKnowledge(lists) : tpl.tasks[0].requiredKnowledge;
    const picked = pickDynamicTask(
      tpl,
      room.subjects,
      { examSystem: "CN_CPA", examYear: 2026, learnedIds: inter, mastery: {} },
      [],
    );
    const firstTask = picked.recommendation?.task ?? tpl.tasks[0];

    const initialUnlocked = tpl.openingMessages.flatMap((m) => m.attachmentIds);
    const state: MatchStateBlob = {
      currentTaskNo: 1,
      currentTaskId: firstTask.id,
      completedTaskIds: [],
      unlockedAttachmentIds: [...new Set(initialUnlocked)],
      handoverGrants: [],
      drafts: {},
      personalActions: {},
      ledger: [],
      swappedTasks: [],
      clockPausedAt: null,
    };

    const match = (
      await client.query(
        `INSERT INTO casesim.matches(room_id, template_id, rule_version, config_version, subjects, risk_level, stage, business_day, initial_balance, balance, target_tasks, completed_tasks, event_seq, state_json, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'active',1,$7,$7,1,0,0,$8::jsonb,$9,$9) RETURNING id`,
        [
          roomId,
          tpl.id,
          CASE_SIM_RULE_VERSION,
          room.config_version,
          room.subjects,
          room.risk_level,
          DEFAULT_INITIAL_FUNDS,
          JSON.stringify(state),
          now,
        ],
      )
    ).rows[0];

    await client.query(`UPDATE casesim.rooms SET stage = 'in_match', match_id = $2, updated_at = $3 WHERE id = $1`, [
      roomId,
      match.id,
      now,
    ]);
    await client.query(
      `UPDATE casesim.room_seats SET state = 'active', reserved_until = NULL, updated_at = $2 WHERE room_id = $1`,
      [roomId, now],
    );

    // 写入开场消息事件
    for (const msg of tpl.openingMessages) {
      await this.appendMatchEvent(client, match.id, {
        channelId: msg.channelId,
        senderKind: msg.senderKind,
        senderId: msg.senderId,
        senderName: msg.senderName,
        visibleRoles: msg.visibleRoles,
        payload: msg as unknown as Record<string, unknown>,
        now,
      });
    }

    return match.id as string;
  }

  /** 获取当前对局权限裁剪后的权威快照（S04/S06/S08/T13：仅返回本角色有权查看的渠道、消息与附件） */
  async getMatchSnapshot(actor: Principal, matchId: string, sinceSeq = 0) {
    return this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1`, [matchId])).rows[0];
      if (!match) fail(404, "MATCH_NOT_FOUND", "对局不存在。");

      const mySeat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2`, [match.room_id, actor.id])
      ).rows[0];
      if (!mySeat) fail(403, "NOT_IN_MATCH", "你不是该对局的参与成员，无权读取对局数据。");

      const tpl = getCaseTemplate(match.template_id);
      if (!tpl) fail(500, "TEMPLATE_CORRUPTED", "案例模板缺失。");
      const myRole = mySeat.role_id as CaseRoleId;
      const state = match.state_json as MatchStateBlob;

      const muteRows = (
        await client.query(`SELECT muted_user_id FROM casesim.match_mutes WHERE match_id = $1 AND muter_id = $2`, [
          matchId,
          actor.id,
        ])
      ).rows;
      const mutedSet = new Set(muteRows.map((r) => r.muted_user_id as string));

      const evRows = (
        await client.query(
          `SELECT seq, channel_id, sender_kind, sender_id, sender_name, visible_roles, visible_users, payload, created_at
           FROM casesim.match_events WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC`,
          [matchId, sinceSeq],
        )
      ).rows;

      const unlockedSet = new Set(state.unlockedAttachmentIds);
      const visibleChannels = tpl.channels.filter((c) => c.visibleRoles.includes(myRole));
      const visibleChannelIds = new Set(visibleChannels.map((c) => c.id));

      const messages: CaseMessage[] = [];
      for (const r of evRows) {
        if (!visibleChannelIds.has(r.channel_id)) continue;
        const msg: CaseMessage = {
          id: String(r.payload.id ?? `ev-${r.seq}`),
          seq: r.seq,
          channelId: r.channel_id,
          senderKind: r.sender_kind,
          senderId: r.sender_id,
          senderName: r.sender_name,
          senderRole: String(r.payload.senderRole ?? ""),
          avatarSeed: String(r.payload.avatarSeed ?? "sys"),
          text: String(r.payload.text ?? ""),
          mentionIds: Array.isArray(r.payload.mentionIds) ? r.payload.mentionIds : [],
          replyToMessageId: typeof r.payload.replyToMessageId === "string" ? r.payload.replyToMessageId : undefined,
          attachmentIds: (Array.isArray(r.payload.attachmentIds) ? r.payload.attachmentIds : []).filter((aid: string) => {
            const att = tpl.attachments.find((a) => a.id === aid);
            return att ? isAttachmentVisibleTo(att, myRole, unlockedSet, state.handoverGrants, actor.id) : false;
          }),
          businessDay: Number(r.payload.businessDay ?? 1),
          createdAt: new Date(r.created_at).toISOString(),
          visibleRoles: r.visible_roles ?? undefined,
          visibleUserIds: r.visible_users ?? undefined,
        };
        if (isMessageVisibleTo(msg, myRole, actor.id, mutedSet)) {
          messages.push(msg);
        }
      }

      // 严格按角色与显式授权交接过滤可见附件（T13）
      const visibleAttachments = tpl.attachments.filter((att) =>
        isAttachmentVisibleTo(att, myRole, unlockedSet, state.handoverGrants, actor.id),
      );

      const currentTask = tpl.tasks.find((t) => t.id === state.currentTaskId) ?? tpl.tasks[0];
      const currentDraftEntry = state.drafts[currentTask.id];
      const roomView = await this.getRoomView(client, match.room_id, actor.id);

      // 个人记录只返回本人的动作，绝不泄露队友私人错因或学习章节（S09/18.09）
      const myPersonalActions = state.personalActions[actor.id] ?? [];

      return {
        matchId: match.id,
        roomId: match.room_id,
        templateId: tpl.id,
        templateTitle: tpl.title,
        companyName: tpl.companyName,
        ruleVersion: match.rule_version,
        stage: match.stage,
        businessDay: match.business_day,
        dayLabel: currentTask.dayLabels[match.business_day] ?? `Day ${match.business_day}`,
        maxDay: Math.max(...Object.keys(currentTask.dayLabels).map(Number), 1),
        balance: match.balance,
        initialBalance: match.initial_balance,
        riskLevel: match.risk_level as RiskLevel,
        riskAmount: computeFundDelta(match.risk_level as RiskLevel, 4).riskAmount,
        eventSeq: match.event_seq,
        myRole,
        myRoleLabel: ROLE_LABELS[myRole],
        mySeatState: mySeat.state,
        canSubmitDraft: ["solo_operator", "evidence_voucher", "voucher", "external_auditor"].includes(myRole),
        canReviewConfirm: ["payment_review", "reviewer"].includes(myRole),
        canHandoverEvidence: ["evidence", "evidence_voucher", "payment_verify", "payment_review", "solo_operator"].includes(myRole),
        mutedUserIds: [...mutedSet],
        room: roomView,
        channels: visibleChannels,
        personas: tpl.personas,
        attachments: visibleAttachments,
        handoverGrants: state.handoverGrants,
        messages,
        currentTask: {
          id: currentTask.id,
          taskNo: state.currentTaskNo,
          title: currentTask.title,
          subject: currentTask.subject,
          answerMode: currentTask.answerMode,
          reportScope: currentTask.reportScope,
          description: currentTask.description,
          minDayToSubmit: currentTask.minDayToSubmit,
          requiredEvidenceIds: currentTask.requiredEvidenceIds,
        },
        draftState: currentDraftEntry
          ? {
              draft: currentDraftEntry.draft,
              submittedForReview: currentDraftEntry.submittedForReview,
              reviewStatus: currentDraftEntry.reviewStatus,
              reviewNote: currentDraftEntry.reviewNote,
              authorRoleLabel: ROLE_LABELS[currentDraftEntry.authorRoleId],
            }
          : null,
        ledger: state.ledger,
        ending: (match.ending_json as EndingRecord | null) ?? null,
        myPersonalActions,
      };
    });
  }

  /** 局内发消息（带角色渠道校验、真人身份标签由服务端写入防冒名 18.10、并触发受控 NPC 事实回复） */
  async sendMatchMessage(actor: Principal, matchId: string, input: unknown) {
    const body = sendCaseMessageInputSchema.parse(input);
    return this.withTx(async (client) => {
      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!match || match.stage !== "active") fail(409, "MATCH_NOT_ACTIVE", "当前对局已结束或中止，无法发言。");

      const mySeat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 AND state = 'active'`, [
          match.room_id,
          actor.id,
        ])
      ).rows[0];
      if (!mySeat) fail(403, "SEAT_NOT_ACTIVE", "你当前不处于活跃席位中。");

      const tpl = getCaseTemplate(match.template_id)!;
      const myRole = mySeat.role_id as CaseRoleId;
      const channel = tpl.channels.find((c) => c.id === body.channelId);
      if (!channel || !channel.visibleRoles.includes(myRole)) {
        fail(403, "CHANNEL_FORBIDDEN", "你的岗位无权访问或发言于该会话。");
      }

      const now = this.now();
      const state = match.state_json as MatchStateBlob;
      const unlocked = new Set(state.unlockedAttachmentIds);

      // 校验附带分享的附件必须本人有权访问
      const verifiedShareIds = body.shareAttachmentIds.filter((aid) => {
        const att = tpl.attachments.find((a) => a.id === aid);
        return att && isAttachmentVisibleTo(att, myRole, unlocked, state.handoverGrants, actor.id);
      });

      const prof = await this.social.ensureProfile(client, actor.id);
      await this.appendMatchEvent(client, matchId, {
        channelId: body.channelId,
        senderKind: "human", // 服务端锁定真人标记，防止冒充 NPC（18.10）
        senderId: actor.id,
        senderName: actor.displayName,
        visibleRoles: channel.visibleRoles,
        payload: {
          id: `msg-${body.operationId}`,
          senderRole: `真人 · ${ROLE_LABELS[myRole]}`,
          avatarSeed: prof.avatar_seed,
          text: body.text,
          mentionIds: body.mentionIds,
          replyToMessageId: body.replyToMessageId,
          attachmentIds: verifiedShareIds,
          businessDay: match.business_day,
        },
        now,
      });

      // 触发该频道内 NPC 基于已知事实回复（不会泄露未到业务日的原件）
      const replies = evaluateNpcReplies(tpl, body.channelId, body.text, body.mentionIds, match.business_day);
      let stateChanged = false;
      for (const rep of replies) {
        const newlyUnlocked: string[] = [];
        for (const aid of rep.unlockedAttachmentIds) {
          const att = tpl.attachments.find((a) => a.id === aid);
          if (att && att.businessDay <= match.business_day) {
            unlocked.add(aid);
            newlyUnlocked.push(aid);
            stateChanged = true;
          }
        }
        await this.appendMatchEvent(client, matchId, {
          channelId: body.channelId,
          senderKind: "npc",
          senderId: rep.npc.id,
          senderName: rep.npc.name,
          visibleRoles: channel.visibleRoles,
          payload: {
            id: `npc-${randomUUID()}`,
            senderRole: `剧情 NPC · ${rep.npc.title}`,
            avatarSeed: rep.npc.avatarSeed,
            text: rep.reply,
            mentionIds: [],
            attachmentIds: newlyUnlocked,
            businessDay: match.business_day,
          },
          now,
        });
      }

      if (stateChanged) {
        state.unlockedAttachmentIds = [...unlocked];
        await client.query(`UPDATE casesim.matches SET state_json = $2::jsonb, updated_at = $3 WHERE id = $1`, [
          matchId,
          JSON.stringify(state),
          now,
        ]);
      }

      return { ok: true };
    });
  }

  /** 显式授权交接原件附件给队友岗位（如付款核验岗将 BANK-480 回单交给制单岗，S06/T13） */
  async handoverEvidence(actor: Principal, matchId: string, input: unknown) {
    const body = handoverEvidenceSchema.parse(input);
    return this.withTx(async (client) => {
      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!match || match.stage !== "active") fail(409, "MATCH_NOT_ACTIVE", "对局已结束。");
      const mySeat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 AND state = 'active'`, [
          match.room_id,
          actor.id,
        ])
      ).rows[0];
      if (!mySeat) fail(403, "SEAT_NOT_ACTIVE", "无权操作。");

      const tpl = getCaseTemplate(match.template_id)!;
      const myRole = mySeat.role_id as CaseRoleId;
      const state = match.state_json as MatchStateBlob;
      const unlocked = new Set(state.unlockedAttachmentIds);
      const att = tpl.attachments.find((a) => a.id === body.attachmentId);
      if (!att || !isAttachmentVisibleTo(att, myRole, unlocked, state.handoverGrants, actor.id)) {
        fail(403, "EVIDENCE_NOT_HELD", "你当前尚未取得该原件或无权交接此附件。");
      }

      const now = this.now();
      const targetRoles: CaseRoleId[] = body.targetRoleId
        ? [body.targetRoleId]
        : (["voucher", "reviewer", "evidence_voucher", "payment_review"] as CaseRoleId[]);
      for (const tr of targetRoles) {
        const exists = state.handoverGrants.some(
          (g) => g.attachmentId === att.id && g.targetRoleId === tr && g.targetUserId === body.targetUserId,
        );
        if (!exists) {
          state.handoverGrants.push({
            attachmentId: att.id,
            fromUserId: actor.id,
            fromRoleId: myRole,
            targetRoleId: tr,
            targetUserId: body.targetUserId,
            grantedAt: now.toISOString(),
          });
        }
      }
      state.personalActions[actor.id] = [
        ...(state.personalActions[actor.id] ?? []),
        { step: "handover_evidence", taskId: state.currentTaskId, at: now.toISOString(), detail: `授权交接原件 ${att.code}（${att.title}）` },
      ];

      await client.query(`UPDATE casesim.matches SET state_json = $2::jsonb, updated_at = $3 WHERE id = $1`, [
        matchId,
        JSON.stringify(state),
        now,
      ]);

      await this.appendMatchEvent(client, matchId, {
        channelId: body.channelId,
        senderKind: "system",
        senderId: "system",
        senderName: "证据交接回执",
        payload: {
          id: `handover-${body.operationId}`,
          senderRole: "系统提示",
          avatarSeed: "sys",
          text: `${actor.displayName}（${ROLE_LABELS[myRole]}）已将获准原件【${att.code} · ${att.title}】正式交接给${body.targetRoleId ? ROLE_LABELS[body.targetRoleId] : "制单与复核岗"}。${body.note ? `附言：${body.note}` : ""}`,
          mentionIds: [],
          attachmentIds: [att.id],
          businessDay: match.business_day,
        },
        now,
      });

      return { granted: true, attachmentId: att.id };
    });
  }

  /** 推进案件业务日（幂等，同一天事件不重复触发，14.07/14.21） */
  async advanceBusinessDay(actor: Principal, matchId: string) {
    return this.withTx(async (client) => {
      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!match || match.stage !== "active") fail(409, "MATCH_NOT_ACTIVE", "对局已结束。");
      const mySeat = (
        await client.query(`SELECT 1 FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 AND state = 'active'`, [
          match.room_id,
          actor.id,
        ])
      ).rows[0];
      if (!mySeat) fail(403, "SEAT_NOT_ACTIVE", "无权推进案件时钟。");

      const tpl = getCaseTemplate(match.template_id)!;
      const state = match.state_json as MatchStateBlob;
      const currentTask = tpl.tasks.find((t) => t.id === state.currentTaskId) ?? tpl.tasks[0];
      const maxDay = Math.max(...Object.keys(currentTask.dayLabels).map(Number), 1);
      if (match.business_day >= maxDay) {
        return { businessDay: match.business_day, advanced: false };
      }

      const nextDay = match.business_day + 1;
      const now = this.now();
      const events = tpl.dayEvents[nextDay] ?? [];
      const unlocked = new Set(state.unlockedAttachmentIds);
      for (const ev of events) {
        for (const aid of ev.attachmentIds) unlocked.add(aid);
      }
      state.unlockedAttachmentIds = [...unlocked];
      await client.query(
        `UPDATE casesim.matches SET business_day = $2, state_json = $3::jsonb, updated_at = $4 WHERE id = $1`,
        [matchId, nextDay, JSON.stringify(state), now],
      );
      for (const ev of events) {
        await this.appendMatchEvent(client, matchId, {
          channelId: ev.channelId,
          senderKind: ev.senderKind,
          senderId: ev.senderId,
          senderName: ev.senderName,
          visibleRoles: ev.visibleRoles,
          payload: ev as unknown as Record<string, unknown>,
          now,
        });
      }
      return { businessDay: nextDay, advanced: true };
    });
  }

  /** 制单岗保存草稿或提交复核（仅制单相关岗可写；正式提交进入 pending_review 等待独立复核岗确认，S08/S10/T14） */
  async saveOrSubmitDraft(actor: Principal, matchId: string, input: unknown, submitForReview: boolean) {
    const parsed = submitForReview
      ? submitTaskInputSchema.parse(input)
      : { operationId: randomUUID(), taskId: caseSubmissionDraftSchema.parse(input).taskId, draft: caseSubmissionDraftSchema.parse(input) };

    return this.withTx(async (client) => {
      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!match || match.stage !== "active") fail(409, "MATCH_NOT_ACTIVE", "对局已结束或已倒闭，拒绝新写入。");
      const mySeat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 AND state = 'active'`, [
          match.room_id,
          actor.id,
        ])
      ).rows[0];
      if (!mySeat) fail(403, "SEAT_NOT_ACTIVE", "无权提交草稿。");
      const myRole = mySeat.role_id as CaseRoleId;
      if (!["solo_operator", "evidence_voucher", "voucher", "external_auditor"].includes(myRole)) {
        fail(403, "ROLE_CANNOT_VOUCH", "只有制单岗可以编写并提交凭证草稿，复核岗不可代人交卷。");
      }

      const now = this.now();
      const state = match.state_json as MatchStateBlob;
      if (parsed.taskId !== state.currentTaskId) {
        fail(409, "TASK_MISMATCH", "所提交任务与当前业务单不匹配。");
      }

      state.drafts[parsed.taskId] = {
        draft: { ...parsed.draft, updatedAt: now.toISOString() },
        authorUserId: actor.id,
        authorRoleId: myRole,
        submittedForReview: submitForReview,
        reviewStatus: submitForReview ? "pending_review" : "editing",
      };
      if (submitForReview) {
        state.personalActions[actor.id] = [
          ...(state.personalActions[actor.id] ?? []),
          { step: "submit_voucher_draft", taskId: parsed.taskId, at: now.toISOString(), detail: "提交正式凭证草稿进入独立复核" },
        ];
      }

      await client.query(`UPDATE casesim.matches SET state_json = $2::jsonb, updated_at = $3 WHERE id = $1`, [
        matchId,
        JSON.stringify(state),
        now,
      ]);

      if (submitForReview) {
        const tpl = getCaseTemplate(match.template_id)!;
        await this.appendMatchEvent(client, matchId, {
          channelId: tpl.channels[0].id,
          senderKind: "system",
          senderId: "system",
          senderName: "复核队列",
          payload: {
            id: `draft-sub-${parsed.operationId}`,
            senderRole: "系统提示",
            avatarSeed: "sys",
            text: `${actor.displayName}（${ROLE_LABELS[myRole]}）已提交凭证草稿，状态为「待独立复核」，复核通过前暂不增减经营资金。`,
            mentionIds: [],
            attachmentIds: [],
            businessDay: match.business_day,
          },
          now,
        });
      }

      return { saved: true, reviewStatus: submitForReview ? "pending_review" : "editing" };
    });
  }

  /** 独立复核岗确认交付并执行权威服务端结算（幂等去重、防作弊、归零/负数立即封存倒闭结局，S08/S09/S10/S11/T14/T15/T17） */
  async reviewAndSettle(actor: Principal, matchId: string, input: unknown) {
    const body = reviewConfirmSchema.parse(input);
    return this.withTx(async (client) => {
      // 1. 幂等回执查询（即使断网重发或换设备查询也返回同一张回执，S10/T14/T17）
      const existing = (
        await client.query(`SELECT receipt_json FROM casesim.match_settlements WHERE operation_id = $1`, [body.operationId])
      ).rows[0];
      if (existing) {
        return { settled: true, receipt: { ...(existing.receipt_json as SettlementReceipt), deduplicated: true } };
      }

      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!match) fail(404, "MATCH_NOT_FOUND", "对局不存在。");

      const mySeat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 AND state = 'active'`, [
          match.room_id,
          actor.id,
        ])
      ).rows[0];
      if (!mySeat) fail(403, "SEAT_NOT_ACTIVE", "无权执行复核。");
      const myRole = mySeat.role_id as CaseRoleId;
      if (!["payment_review", "reviewer"].includes(myRole)) {
        fail(403, "REVIEWER_ONLY", "只有独立复核岗可以确认团队交付。");
      }

      const state = match.state_json as MatchStateBlob;
      // 检查是否已经对本 task_no 结算过（按 match_id + task_no 去重，T14）
      const byTaskNo = (
        await client.query(`SELECT receipt_json FROM casesim.match_settlements WHERE match_id = $1 AND task_no = $2`, [
          matchId,
          state.currentTaskNo,
        ])
      ).rows[0];
      if (byTaskNo) {
        return { settled: true, receipt: { ...(byTaskNo.receipt_json as SettlementReceipt), deduplicated: true } };
      }

      if (match.stage !== "active") {
        fail(409, "MATCH_ALREADY_SEALED", "公司已封存结局，拒绝后续结算。");
      }

      const draftEntry = state.drafts[body.taskId];
      if (!draftEntry || !draftEntry.submittedForReview) {
        fail(409, "DRAFT_NOT_SUBMITTED", "制单岗尚未提交正式草稿，暂不可复核结算。");
      }
      if (draftEntry.authorUserId === actor.id) {
        fail(403, "SEPARATION_OF_DUTIES", "制单与独立复核不可由同一账号执行。");
      }

      const now = this.now();
      if (body.decision === "return_for_fix" || body.decision === "flag_dispute") {
        draftEntry.reviewStatus = body.decision === "flag_dispute" ? "disputed" : "returned";
        draftEntry.reviewNote = body.note;
        if (body.decision === "return_for_fix") draftEntry.submittedForReview = false;
        await client.query(`UPDATE casesim.matches SET state_json = $2::jsonb, updated_at = $3 WHERE id = $1`, [
          matchId,
          JSON.stringify(state),
          now,
        ]);
        return {
          settled: false,
          reviewStatus: draftEntry.reviewStatus,
          message: body.decision === "flag_dispute" ? "已标记为「待复核争议」，裁定前暂缓扣款。" : "已退回制单岗修改，未变动资金。",
        };
      }

      // 正式服务端权威评分（忽略客户端自报分数或余额，S08/S09/S10/T14）
      const tpl = getCaseTemplate(match.template_id)!;
      const task = tpl.tasks.find((t) => t.id === body.taskId);
      if (!task) fail(404, "TASK_NOT_FOUND", "当前业务不存在。");

      const graded = gradeTaskSubmission(task, draftEntry.draft, state.unlockedAttachmentIds);
      const { riskAmount, delta } = computeFundDelta(match.risk_level as RiskLevel, graded.scorePoints);
      const balanceBefore = match.balance as number;
      const balanceAfter = balanceBefore + delta;
      const bankruptTriggered = balanceAfter <= 0;

      const receipt: SettlementReceipt = {
        operationId: body.operationId,
        taskId: task.id,
        taskNo: state.currentTaskNo,
        taskTitle: task.title,
        riskLevel: match.risk_level as RiskLevel,
        riskAmount,
        scorePoints: graded.scorePoints,
        delta,
        balanceBefore,
        balanceAfter,
        status: "settled",
        points: graded.points.map((p) => ({ ...p, actorUserId: draftEntry.authorUserId })),
        mistakeTags: graded.mistakeTags,
        highlightTag: graded.highlightTag,
        bankruptTriggered,
        settledAt: now.toISOString(),
        deduplicated: false,
      };

      await client.query(
        `INSERT INTO casesim.match_settlements(match_id, task_no, operation_id, task_id, actor_user_id, score_points, risk_amount, delta, balance_before, balance_after, status, receipt_json, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'settled',$11::jsonb,$12)`,
        [
          matchId,
          state.currentTaskNo,
          body.operationId,
          task.id,
          actor.id,
          graded.scorePoints,
          riskAmount,
          delta,
          balanceBefore,
          balanceAfter,
          JSON.stringify(receipt),
          now,
        ],
      );

      draftEntry.reviewStatus = "settled";
      state.ledger.push(receipt);
      state.completedTaskIds.push(task.id);
      state.personalActions[actor.id] = [
        ...(state.personalActions[actor.id] ?? []),
        { step: "independent_review", taskId: task.id, at: now.toISOString(), detail: `独立复核交付通过（团队得分 ${graded.scorePoints}/4）` },
      ];

      const completedTasks = (match.completed_tasks as number) + 1;
      const goalCompleted = completedTasks >= (match.target_tasks as number);
      let nextStage: "active" | "ended" = "active";
      let ending: EndingRecord | null = null;

      if (bankruptTriggered) {
        nextStage = "ended";
        ending = buildGroundedEnding({
          endingId: randomUUID(),
          companyName: tpl.companyName,
          kind: "bankrupt",
          ledger: state.ledger,
          finalBalance: balanceAfter,
          initialBalance: match.initial_balance,
        });
      } else if (goalCompleted) {
        nextStage = "ended";
        ending = buildGroundedEnding({
          endingId: randomUUID(),
          companyName: tpl.companyName,
          kind: "survived",
          ledger: state.ledger,
          finalBalance: balanceAfter,
          initialBalance: match.initial_balance,
        });
      } else {
        state.currentTaskNo += 1;
      }

      await client.query(
        `UPDATE casesim.matches
         SET balance = $2, completed_tasks = $3, stage = $4, state_json = $5::jsonb, ending_json = $6::jsonb, updated_at = $7
         WHERE id = $1`,
        [matchId, balanceAfter, completedTasks, nextStage, JSON.stringify(state), ending ? JSON.stringify(ending) : null, now],
      );
      if (nextStage === "ended") {
        await client.query(`UPDATE casesim.rooms SET stage = 'ended', updated_at = $2 WHERE id = $1`, [match.room_id, now]);
        await client.query(
          `UPDATE casesim.room_seats SET state = 'left', hold_until = NULL, reserved_until = NULL, updated_at = $2
           WHERE room_id = $1 AND state IN ('reserved','ready','active','disconnected')`,
          [match.room_id, now],
        );
      }

      await this.appendMatchEvent(client, matchId, {
        channelId: tpl.channels[0].id,
        senderKind: "system",
        senderId: "system",
        senderName: "经营结算回执",
        payload: {
          id: `settle-${body.operationId}`,
          senderRole: "系统结算",
          avatarSeed: "sys",
          text: `【${task.title}】团队评分 ${graded.scorePoints}/4，经营资金 ${balanceBefore} → ${balanceAfter}（${delta >= 0 ? "+" : ""}${delta}）。${ending ? `已触发终局：${ending.title}` : ""}`,
          mentionIds: [],
          attachmentIds: [],
          businessDay: match.business_day,
        },
        now,
      });

      return { settled: true, receipt, ending };
    });
  }

  /** S07 / T19：入局后若某成员更正了误勾知识点，支持无损换单（不产生流水、不泄露是谁没学哪章） */
  async swapTaskForProgress(actor: Principal, matchId: string, input: unknown) {
    const body = swapTaskSchema.parse(input);
    return this.withTx(async (client) => {
      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!match || match.stage !== "active") fail(409, "MATCH_NOT_ACTIVE", "对局已结束。");
      const seats = (await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id IS NOT NULL`, [match.room_id])).rows;
      if (!seats.some((s) => s.user_id === actor.id)) fail(403, "NOT_IN_MATCH", "无权操作。");

      const tpl = getCaseTemplate(match.template_id)!;
      const state = match.state_json as MatchStateBlob;
      const now = this.now();
      const lists = seats.map((s) => (s.learned_knowledge ?? []) as string[]).filter((l) => l.length > 0);
      const inter = lists.length > 0 ? intersectLearnedKnowledge(lists) : [];
      const next = tpl.tasks.find(
        (t) => t.id !== state.currentTaskId && !state.completedTaskIds.includes(t.id) && isTaskEligible(t, inter, match.subjects).eligible,
      );
      if (!next) {
        return { swapped: false, message: "当前全员已学范围内暂无可替换的新变式，已保留当前未结业务且无资金扣减。" };
      }

      const prevTaskId = state.currentTaskId;
      state.swappedTasks.push({ taskId: prevTaskId, swappedAt: now.toISOString(), reason: body.reason ?? "成员更新已学范围，无损替换" });
      state.currentTaskId = next.id;
      await client.query(`UPDATE casesim.matches SET state_json = $2::jsonb, updated_at = $3 WHERE id = $1`, [
        matchId,
        JSON.stringify(state),
        now,
      ]);
      await this.appendMatchEvent(client, matchId, {
        channelId: tpl.channels[0].id,
        senderKind: "system",
        senderId: "system",
        senderName: "动态业务引擎",
        payload: {
          id: `swap-${body.operationId}`,
          senderRole: "系统提示",
          avatarSeed: "sys",
          text: `已为全组无损替换为符合当前共同已学范围的新业务「${next.title}」。原未结业务已暂存，不产生资金流水。`,
          mentionIds: [],
          attachmentIds: [],
          businessDay: match.business_day,
        },
        now,
      });
      return { swapped: true, nextTaskId: next.id, nextTaskTitle: next.title };
    });
  }

  /** 局内静音（仅隐藏该真人发言，系统提示与结构化交接不受影响，18.07/T16） */
  async muteInMatch(actor: Principal, matchId: string, targetUserId: string, muted: boolean) {
    if (targetUserId === actor.id) fail(400, "CANNOT_MUTE_SELF", "不能静音自己。");
    if (muted) {
      await this.db.identity.query(
        `INSERT INTO casesim.match_mutes(match_id, muter_id, muted_user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [matchId, actor.id, targetUserId],
      );
    } else {
      await this.db.identity.query(`DELETE FROM casesim.match_mutes WHERE match_id = $1 AND muter_id = $2 AND muted_user_id = $3`, [
        matchId,
        actor.id,
        targetUserId,
      ]);
    }
    return { muted };
  }

  /** 标记掉线（启动 120s 保席计时，S03/S04/T12） */
  async markDisconnected(actor: Principal, roomId: string) {
    return this.withTx(async (client) => {
      const now = this.now();
      const holdUntil = new Date(now.getTime() + DISCONNECT_HOLD_SECONDS * 1000);
      const room = (await client.query(`SELECT * FROM casesim.rooms WHERE id = $1 FOR UPDATE`, [roomId])).rows[0];
      if (!room) return { ok: false };
      if (room.stage === "backfilling") {
        await this.releaseQueueSeatsBackToQueue(client, roomId, now);
      }
      await client.query(
        `UPDATE casesim.room_seats SET state = 'disconnected', ready = false, hold_until = $3, updated_at = $4
         WHERE room_id = $1 AND user_id = $2 AND state IN ('ready','active')`,
        [roomId, actor.id, holdUntil, now],
      );
      if (room.stage === "lobby" || room.stage === "backfilling") {
        await this.ensureLobbyHostOrClose(client, roomId, room.host_user_id, now);
      }
      return { ok: true, holdUntil: holdUntil.toISOString() };
    });
  }

  /** 保席期内重连恢复原席位、原岗位、草稿与缺口事件（S04/T12） */
  async reconnectMatch(actor: Principal, matchId: string, sinceSeq = 0) {
    const recovered = await this.withTx(async (client) => {
      await this.sweepTimeouts(client);
      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!match) fail(404, "MATCH_NOT_FOUND", "对局不存在。");
      const seat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 FOR UPDATE`, [match.room_id, actor.id])
      ).rows[0];
      if (!seat) fail(403, "NOT_IN_MATCH", "你不属于该对局。");
      if (seat.state === "left") {
        fail(409, "HOLD_EXPIRED", "保席 120 秒已届满，原席位已释放，可查看已结业务复盘。");
      }
      const now = this.now();
      if (seat.state === "disconnected") {
        if (seat.hold_until && new Date(seat.hold_until) <= now) {
          fail(409, "HOLD_EXPIRED", "保席 120 秒已届满，原席位已释放。");
        }
        await client.query(
          `UPDATE casesim.room_seats SET state = 'active', hold_until = NULL, updated_at = $3 WHERE room_id = $1 AND seat_index = $2`,
          [match.room_id, seat.seat_index, now],
        );
      }
      return true;
    });
    if (!recovered) fail(409, "RECONNECT_FAILED", "恢复失败。");
    return this.getMatchSnapshot(actor, matchId, sinceSeq);
  }

  /** 主动退出进行中对局（S05/T12） */
  async leaveActiveMatch(actor: Principal, matchId: string) {
    return this.withTx(async (client) => {
      const match = (await client.query(`SELECT * FROM casesim.matches WHERE id = $1 FOR UPDATE`, [matchId])).rows[0];
      if (!match) fail(404, "MATCH_NOT_FOUND", "对局不存在。");
      const seat = (
        await client.query(`SELECT * FROM casesim.room_seats WHERE room_id = $1 AND user_id = $2 FOR UPDATE`, [match.room_id, actor.id])
      ).rows[0];
      if (!seat) fail(403, "NOT_IN_MATCH", "你不在该对局中。");
      const now = this.now();
      await client.query(
        `UPDATE casesim.room_seats SET state = 'left', hold_until = NULL, updated_at = $3 WHERE room_id = $1 AND seat_index = $2`,
        [match.room_id, seat.seat_index, now],
      );
      await this.handleInMatchDeparture(client, match.room_id, matchId, seat.role_id, "成员主动退局", now);
      return { left: true };
    });
  }
}
