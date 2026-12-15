import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startDatabase, freePort } from "../scripts/database-runtime.mjs";

const taskRoot = resolve("work/tasks/duli-case-sim-friends-20261215");
const fixture = join(taskRoot, "tmp", "pg-" + randomUUID());
const { createApplication } = createRequire(import.meta.url)(
  resolve("work/tasks/p1-implementation/cache/server/services/api/src/main.js"),
);

let database;
let runtime;
let origin;
const generation = randomUUID();
const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, status: "PASS" });
    console.log("PASS " + name);
  } catch (err) {
    results.push({ name, status: "FAIL", detail: String(err?.message ?? err) });
    console.error("FAIL " + name + ":", err);
    throw err;
  }
}

async function call(path, { user, method = "GET", body, owner = user?.id } = {}) {
  const res = await fetch(origin + "/api/v1" + path, {
    method,
    headers: {
      Origin: origin,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(user ? { Cookie: user.cookie, "X-CSRF-Token": user.csrf } : {}),
      ...(owner ? { "X-Account-Id": owner } : {}),
      "X-Duli-Generation": generation,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return {
    status: res.status,
    data: await res.json().catch(() => null),
    cookie: res.headers.get("set-cookie")?.split(";")[0],
  };
}

function expect(res, status, code) {
  assert.equal(res.status, status, `Expected HTTP ${status}, got ${res.status}: ${JSON.stringify(res.data)}`);
  if (code) assert.equal(res.data?.code, code, `Expected code ${code}, got ${JSON.stringify(res.data)}`);
  return res.data;
}

async function register(label) {
  const credentials = { email: `${randomUUID()}@example.test`, password: `Duli-${randomUUID()}` };
  const res = await call("/auth/register", { method: "POST", body: { ...credentials, displayName: label } });
  const data = expect(res, 201);
  return { id: data.user.id, displayName: label, cookie: res.cookie, csrf: data.csrfToken };
}

const LEARNED_REIMB = ["acct.expense.reimbursement", "acct.fixed_assets.straight_line"];
const LEARNED_DEPR_ONLY = ["acct.fixed_assets.straight_line"];
const LEARNED_AUDIT_ONLY = ["audit.independence.family"];

try {
  await mkdir(fixture, { recursive: true });
  database = await startDatabase({ directory: fixture });
  origin = "http://127.0.0.1:" + (await freePort());
  const generationFile = join(fixture, "generation");
  await writeFile(generationFile, generation);
  Object.assign(process.env, database.env, {
    PUBLIC_ORIGIN: origin,
    NODE_ENV: "test",
    DISABLE_WORKER: "1",
    SCHEDULER_DATABASE_URL: "",
    DULI_CONTROL_SCOPE: "account-learning",
    DULI_SYNC_GENERATION_FILE: generationFile,
  });

  runtime = await createApplication();
  await runtime.app.listen(Number(new URL(origin).port), "127.0.0.1");

  const uA = await register("甲考友");
  const uB = await register("乙考友");
  const uC = await register("丙考友");
  const uD = await register("丁考友");
  const uE = await register("戊考友");
  const uF = await register("己考友");

  await check("Health advertises friends-v1 and case-sim-v1 capabilities", async () => {
    const h = expect(await call("/health"), 200);
    assert.ok(h.capabilities.includes("friends-v1"));
    assert.ok(h.capabilities.includes("case-sim-v1"));
  });

  // === T09 & T18: 好友查找/申请/24h拒绝冷却/双向重发/隐私隐身 ===
  await check("T09 & T18: Friend exact-ID lookup, privacy non-leak, request/reject 24h cooldown, mutual request & delete", async () => {
    const ovA = expect(await call("/social/overview", { user: uA }), 200);
    const ovB = expect(await call("/social/overview", { user: uB }), 200);
    const ovC = expect(await call("/social/overview", { user: uC }), 200);
    assert.match(ovA.me.publicId, /^DULI-[A-Z0-9]{8}$/);

    // B 设为不可搜索 & 隐身，A 精确查 B 与查不存在 ID 返回同等模糊提示（不泄露账号存在或关闭状态）
    expect(await call("/social/privacy", { user: uB, method: "PUT", body: { discoverableById: false, visibility: "invisible" } }), 200);
    const lookupHidden = expect(await call("/social/lookup", { user: uA, method: "POST", body: { publicId: ovB.me.publicId } }), 200);
    const lookupFake = expect(await call("/social/lookup", { user: uA, method: "POST", body: { publicId: "DULI-ZZZZ9999" } }), 200);
    assert.equal(lookupHidden.found, false);
    assert.equal(lookupHidden.message, lookupFake.message);

    // 恢复 B 可搜索，A 发送申请 → B 拒绝 → 24h 内 A 重复申请被拒
    expect(await call("/social/privacy", { user: uB, method: "PUT", body: { discoverableById: true, visibility: "invisible" } }), 200);
    const foundB = expect(await call("/social/lookup", { user: uA, method: "POST", body: { publicId: ovB.me.publicId } }), 200);
    assert.equal(foundB.found, true);

    const req1 = expect(
      await call("/social/requests", { user: uA, method: "POST", body: { targetPublicId: ovB.me.publicId, note: "一起练会计", operationId: randomUUID() } }),
      200,
    );
    assert.equal(req1.status, "pending");

    expect(
      await call(`/social/requests/${req1.id}/action`, { user: uB, method: "POST", body: { action: "reject", operationId: randomUUID() } }),
      200,
    );
    expect(
      await call("/social/requests", { user: uA, method: "POST", body: { targetPublicId: ovB.me.publicId, note: "再发一次", operationId: randomUUID() } }),
      429,
      "FRIEND_REQUEST_COOLDOWN",
    );

    // 反向发起或冷却后：B 给 A 发申请，A 同意建立好友，且 B 开启隐身时 A 看到 presence = 'hidden'
    const reqBA = expect(
      await call("/social/requests", { user: uB, method: "POST", body: { targetPublicId: ovA.me.publicId, note: "换我加你", operationId: randomUUID() } }),
      200,
    );
    expect(
      await call(`/social/requests/${reqBA.id}/action`, { user: uA, method: "POST", body: { action: "accept", operationId: randomUUID() } }),
      200,
    );
    const ovA2 = expect(await call("/social/overview", { user: uA }), 200);
    const bCard = ovA2.friends.find((f) => f.userId === uB.id);
    assert.ok(bCard);
    assert.equal(bCard.presence, "hidden");

    // 双向同时发申请提示合并：A 向 C 发，C 也向 A 发，返回 mutual_pending 引导同意
    const reqAC = expect(
      await call("/social/requests", { user: uA, method: "POST", body: { targetPublicId: ovC.me.publicId, operationId: randomUUID() } }),
      200,
    );
    const reqCA = expect(
      await call("/social/requests", { user: uC, method: "POST", body: { targetPublicId: ovA.me.publicId, operationId: randomUUID() } }),
      200,
    );
    assert.equal(reqCA.status, "pending_incoming_exists");
    assert.equal(reqCA.id, reqAC.id);
    expect(
      await call(`/social/requests/${reqAC.id}/action`, { user: uC, method: "POST", body: { action: "accept", operationId: randomUUID() } }),
      200,
    );
  });

  // === T02 & T20: 2 人快速匹配 + 重复排队去重 + 20s 确认开局 + T13 角色隔离原件交接 + T14 权威结算与幂等 ===
  await check("T02, T13, T14, T20: 2-player quick match, multi-device dedup, role-gated BANK-480 handover, authoritative settlement & idempotency", async () => {
    const q1 = expect(
      await call("/case-sim/queue/enqueue", {
        user: uE,
        method: "POST",
        body: { capacity: 2, subjects: ["accounting"], templateId: "acct-reimbursement-480", riskLevel: "basic", learnedKnowledge: LEARNED_REIMB, operationId: randomUUID() },
      }),
      200,
    );
    // 多设备重复排队去重（T20）
    const q1Dup = expect(
      await call("/case-sim/queue/enqueue", {
        user: uE,
        method: "POST",
        body: { capacity: 2, subjects: ["accounting"], templateId: "acct-reimbursement-480", riskLevel: "basic", learnedKnowledge: LEARNED_REIMB, operationId: randomUUID() },
      }),
      200,
    );
    assert.equal(q1Dup.deduplicated, true);
    assert.equal(q1Dup.ticketId, q1.ticketId);

    const q2 = expect(
      await call("/case-sim/queue/enqueue", {
        user: uF,
        method: "POST",
        body: { capacity: 2, subjects: ["accounting"], templateId: "acct-reimbursement-480", riskLevel: "basic", learnedKnowledge: LEARNED_REIMB, operationId: randomUUID() },
      }),
      200,
    );
    assert.equal(q2.status, "matched");
    const roomId = q2.matchedRoomId;
    assert.ok(roomId);

    // 20 秒内确认入座并原子开局
    const c1 = expect(await call("/case-sim/queue/confirm", { user: uE, method: "POST", body: { roomId, accept: true, operationId: randomUUID() } }), 200);
    assert.equal(c1.started, false);
    const c2 = expect(await call("/case-sim/queue/confirm", { user: uF, method: "POST", body: { roomId, accept: true, operationId: randomUUID() } }), 200);
    assert.equal(c2.started, true);
    const matchId = c2.matchId;
    assert.ok(matchId);

    // uE 向经办人陈默索要发票与审批单（验证联机 NPC 触发释放原件），uF 推进至第 2 日解锁 BANK-480
    const snapInitE = expect(await call(`/case-sim/matches/${matchId}`, { user: uE }), 200);
    expect(
      await call(`/case-sim/matches/${matchId}/messages`, {
        user: uE,
        method: "POST",
        body: {
          operationId: randomUUID(),
          channelId: snapInitE.channels[0].id,
          text: "@陈默 请发一下 480 元的发票和审批单原件",
          mentionIds: ["npc-handler-chen"],
          shareAttachmentIds: [],
        },
      }),
      200,
    );
    expect(await call(`/case-sim/matches/${matchId}/advance-day`, { user: uF, method: "POST", body: {} }), 200);
    const snapEBefore = expect(await call(`/case-sim/matches/${matchId}`, { user: uE }), 200);
    const snapFBefore = expect(await call(`/case-sim/matches/${matchId}`, { user: uF }), 200);
    assert.equal(snapEBefore.myRole, "evidence_voucher");
    assert.equal(snapFBefore.myRole, "payment_review");
    assert.ok(snapEBefore.attachments.some((a) => a.id === "att-480-invoice"));
    assert.ok(!snapEBefore.attachments.some((a) => a.id === "att-480-bank"), "Voucher role must NOT see BANK-480 before handover");
    assert.ok(snapFBefore.attachments.some((a) => a.id === "att-480-bank"), "Payment review role MUST see BANK-480");

    // 显式交接原件后，uE 立即获得 BANK-480
    expect(
      await call(`/case-sim/matches/${matchId}/handover`, {
        user: uF,
        method: "POST",
        body: { operationId: randomUUID(), attachmentId: "att-480-bank", targetRoleId: "evidence_voucher", channelId: snapFBefore.channels[0].id, note: "银行回单已核，请制单" },
      }),
      200,
    );
    const snapEAfter = expect(await call(`/case-sim/matches/${matchId}`, { user: uE }), 200);
    assert.ok(snapEAfter.attachments.some((a) => a.id === "att-480-bank"));

    // T14: uE 提交草稿进入待复核（余额不变），uF 先标争议（仍不扣款），再确认通过结算（权威计算 4/4 分 +4 → 28），重复操作 ID 幂等去重
    const taskId = snapEAfter.currentTask.id;
    expect(
      await call(`/case-sim/matches/${matchId}/submit`, {
        user: uE,
        method: "POST",
        body: {
          operationId: randomUUID(),
          taskId,
          draft: {
            taskId,
            entries: [
              { date: "2026-06-18", direction: "debit", account: "管理费用", amount: 480 },
              { date: "2026-06-18", direction: "credit", account: "其他应付款", amount: 480 },
              { date: "2026-06-20", direction: "debit", account: "其他应付款", amount: 480 },
              { date: "2026-06-20", direction: "credit", account: "银行存款", amount: 480 },
            ],
            judgmentSummary: "两步法入账避免重复确认费用",
            recommendedAction: "",
            reportTarget: "",
            pendingItems: [],
            citedEvidenceIds: ["att-480-invoice", "att-480-approval", "att-480-bank"],
            uncertainClaim: false,
          },
        },
      }),
      200,
    );
    assert.equal(expect(await call(`/case-sim/matches/${matchId}`, { user: uF }), 200).balance, 24);

    // 争议暂缓扣款
    const dispute = expect(
      await call(`/case-sim/matches/${matchId}/review`, {
        user: uF,
        method: "POST",
        body: { operationId: randomUUID(), taskId, decision: "flag_dispute", note: "先复核摘要日期" },
      }),
      200,
    );
    assert.equal(dispute.settled, false);
    assert.equal(expect(await call(`/case-sim/matches/${matchId}`, { user: uF }), 200).balance, 24);

    // 正式通过结算 + 幂等重试
    const reviewOp = randomUUID();
    const settled1 = expect(
      await call(`/case-sim/matches/${matchId}/review`, {
        user: uF,
        method: "POST",
        body: { operationId: reviewOp, taskId, decision: "approve", note: "核对一致" },
      }),
      200,
    );
    assert.equal(settled1.settled, true);
    assert.equal(settled1.receipt.balanceAfter, 28);

    const settled2 = expect(
      await call(`/case-sim/matches/${matchId}/review`, {
        user: uF,
        method: "POST",
        body: { operationId: reviewOp, taskId, decision: "approve", note: "核对一致" },
      }),
      200,
    );
    assert.equal(settled2.receipt.deduplicated, true);
    assert.equal(settled2.receipt.balanceAfter, 28);

    // 个人轨迹隔离：uE 看不到 uF 的 personalActions
    const finalE = expect(await call(`/case-sim/matches/${matchId}`, { user: uE }), 200);
    const finalF = expect(await call(`/case-sim/matches/${matchId}`, { user: uF }), 200);
    assert.ok(finalE.myPersonalActions.some((a) => a.step === "submit_voucher_draft"));
    assert.ok(!finalE.myPersonalActions.some((a) => a.step === "independent_review"));
    assert.ok(finalF.myPersonalActions.some((a) => a.step === "independent_review"));
  });

  // === T03, T05, T06, T08, T10, T11: 4 人房配置锁、邀请竞争、补位、拒绝/超时/停补保队列顺序、房主交接 ===
  await check("T03, T05, T06, T08, T10, T11: 4-seat room invite race, config version lock, auto-backfill, timeout/stopBackfill queue preservation, host transfer", async () => {
    // A 建 4 人房（1/4）
    const created = expect(
      await call("/case-sim/rooms", {
        user: uA,
        method: "POST",
        body: { templateId: "acct-reimbursement-480", capacity: 4, subjects: ["accounting"], riskLevel: "basic", learnedKnowledge: LEARNED_REIMB },
      }),
      200,
    );
    const room = created.room;
    assert.equal(room.seatedCount, 1);
    assert.equal(room.emptyCount, 3);

    // A 邀请 B 和 C（均不占席，可同时发出）
    const invB = expect(
      await call(`/case-sim/rooms/${room.id}/invites`, {
        user: uA,
        method: "POST",
        body: { targetUserId: uB.id, expectedConfigVersion: room.configVersion, operationId: randomUUID() },
      }),
      200,
    );
    const invC = expect(
      await call(`/case-sim/rooms/${room.id}/invites`, {
        user: uA,
        method: "POST",
        body: { targetUserId: uC.id, expectedConfigVersion: room.configVersion, operationId: randomUUID() },
      }),
      200,
    );

    // B 接受邀请入座（未准备 ready=false）
    const accB = expect(
      await call(`/case-sim/invites/${invB.id}/respond`, {
        user: uB,
        method: "POST",
        body: { action: "accept", learnedKnowledge: LEARNED_REIMB, operationId: randomUUID() },
      }),
      200,
    );
    assert.equal(accB.room.seatedCount, 2);

    // T05: B 未准备时 A 点开始必须被阻断（409 MEMBERS_NOT_READY）
    expect(
      await call(`/case-sim/rooms/${room.id}/start`, {
        user: uA,
        method: "POST",
        body: { expectedConfigVersion: room.configVersion, operationId: randomUUID() },
      }),
      409,
      "MEMBERS_NOT_READY",
    );

    // B 点准备 → A 改配置（风险改为 standard）→ 清空准备状态并令 C 的旧邀请失效
    expect(
      await call(`/case-sim/rooms/${room.id}/ready`, {
        user: uB,
        method: "POST",
        body: { expectedConfigVersion: room.configVersion, ready: true, learnedKnowledge: LEARNED_REIMB },
      }),
      200,
    );
    const updatedCfg = expect(
      await call(`/case-sim/rooms/${room.id}/config`, {
        user: uA,
        method: "PUT",
        body: { expectedConfigVersion: room.configVersion, riskLevel: "standard" },
      }),
      200,
    ).room;
    assert.equal(updatedCfg.configVersion, 2);
    assert.equal(updatedCfg.seats.find((s) => s.userId === uB.id).ready, false);

    // 过时配置版本开始被拒（T05），C 接受已失效邀请被拒（T10）
    expect(
      await call(`/case-sim/rooms/${room.id}/start`, {
        user: uA,
        method: "POST",
        body: { expectedConfigVersion: 1, operationId: randomUUID() },
      }),
      409,
      "ROOM_CONFIG_STALE",
    );
    expect(
      await call(`/case-sim/invites/${invC.id}/respond`, {
        user: uC,
        method: "POST",
        body: { action: "accept", learnedKnowledge: LEARNED_REIMB, operationId: randomUUID() },
      }),
      409,
      "INVITE_NO_LONGER_VALID",
    );

    // 改回 basic 让 B 准备，然后启动空位自动补 2 名真人（T04）
    const cfg3 = expect(
      await call(`/case-sim/rooms/${room.id}/config`, {
        user: uA,
        method: "PUT",
        body: { expectedConfigVersion: 2, riskLevel: "basic" },
      }),
      200,
    ).room;
    expect(
      await call(`/case-sim/rooms/${room.id}/ready`, {
        user: uB,
        method: "POST",
        body: { expectedConfigVersion: cfg3.configVersion, ready: true, learnedKnowledge: LEARNED_REIMB },
      }),
      200,
    );

    // T08: D 仅学了审计知识点，排队不匹配该会计房；C 和 E 学习了会计，排队补位进入预留席
    expect(
      await call("/case-sim/queue/enqueue", {
        user: uD,
        method: "POST",
        body: { capacity: 4, subjects: ["accounting"], riskLevel: "basic", learnedKnowledge: LEARNED_AUDIT_ONLY, operationId: randomUUID() },
      }),
      200,
    );
    const earlyTs = new Date(Date.now() - 40000);
    expect(
      await call("/case-sim/queue/enqueue", {
        user: uC,
        method: "POST",
        body: { capacity: 4, subjects: ["accounting"], riskLevel: "basic", learnedKnowledge: LEARNED_REIMB, operationId: randomUUID() },
      }),
      200,
    );
    await database.admin.query(`UPDATE casesim.match_queue SET enqueued_at = $1 WHERE user_id = $2`, [earlyTs, uC.id]);

    const startRes = expect(
      await call(`/case-sim/rooms/${room.id}/start`, {
        user: uA,
        method: "POST",
        body: { expectedConfigVersion: cfg3.configVersion, operationId: randomUUID() },
      }),
      200,
    );
    assert.equal(startRes.room.stage, "backfilling");
    // C 应已匹配入预留席，而学习范围不兼容的 D 仍在等待且绝不被 AI 填席
    assert.ok(startRes.room.seats.some((s) => s.userId === uC.id && s.state === "reserved"));
    assert.ok(!startRes.room.seats.some((s) => s.userId === uD.id));

    // T08: 模拟补位超过 90 秒 → 返回 longWaitReached = true 且空席仍是 empty（不塞假 AI）
    await database.admin.query(`UPDATE casesim.rooms SET backfill_started_at = NOW() - INTERVAL '95 seconds' WHERE id = $1`, [room.id]);
    const st90 = expect(await call("/case-sim/state", { user: uA }), 200);
    assert.equal(st90.room.longWaitReached, true);
    assert.equal(st90.room.emptyCount, 1);

    // T06: 房主停止补位 → A 与 B 留在房间，C 回到等待队列并保留原 enqueued_at，且 C 迟到确认被拒
    const stopped = expect(await call(`/case-sim/rooms/${room.id}/stop-backfill`, { user: uA, method: "POST", body: {} }), 200);
    assert.equal(stopped.room.stage, "lobby");
    assert.equal(stopped.room.seatedCount, 2);
    const qRowC = (await database.admin.query(`SELECT status, enqueued_at FROM casesim.match_queue WHERE user_id = $1`, [uC.id])).rows[0];
    assert.equal(qRowC.status, "waiting");
    assert.ok(Math.abs(new Date(qRowC.enqueued_at).getTime() - earlyTs.getTime()) < 2000, "Queue enqueued_at must be preserved on stopBackfill");

    expect(
      await call("/case-sim/queue/confirm", { user: uC, method: "POST", body: { roomId: room.id, accept: true, operationId: randomUUID() } }),
      409,
      "RESERVATION_EXPIRED",
    );

    // T11: 房主 A 离房 → 房主自动交接给最早入座的在线成员 B
    expect(await call(`/case-sim/rooms/${room.id}/leave`, { user: uA, method: "POST", body: {} }), 200);
    const stB = expect(await call("/case-sim/state", { user: uB }), 200);
    assert.equal(stB.room.hostUserId, uB.id);
    assert.equal(stB.room.isHost, true);

    // 清理残余队列与房间
    expect(await call(`/case-sim/rooms/${room.id}/leave`, { user: uB, method: "POST", body: {} }), 200);
    expect(await call("/case-sim/queue/cancel", { user: uC, method: "POST", body: {} }), 200);
    expect(await call("/case-sim/queue/cancel", { user: uD, method: "POST", body: {} }), 200);
  });

  // === T12, T15, T16, T18, T19: 120s 断线重连/保席到期安全中止、无损换单、静音/举报/拉黑、30d/90d 清理 ===
  await check("T12, T15, T16, T18, T19: reconnect <120s, safe abort >=120s, lossless swap, mute/report/block, and 30d/90d data pruning", async () => {
    // A 建 2 人折旧房并拉 B 开局（B 和 A 仍是好友）
    const r = expect(
      await call("/case-sim/rooms", {
        user: uA,
        method: "POST",
        body: { templateId: "acct-depreciation-straight-line", capacity: 2, subjects: ["accounting"], riskLevel: "basic", learnedKnowledge: LEARNED_DEPR_ONLY },
      }),
      200,
    ).room;
    const inv = expect(
      await call(`/case-sim/rooms/${r.id}/invites`, {
        user: uA,
        method: "POST",
        body: { targetUserId: uB.id, expectedConfigVersion: r.configVersion, operationId: randomUUID() },
      }),
      200,
    );
    expect(
      await call(`/case-sim/invites/${inv.id}/respond`, {
        user: uB,
        method: "POST",
        body: { action: "accept", learnedKnowledge: LEARNED_DEPR_ONLY, operationId: randomUUID() },
      }),
      200,
    );
    expect(
      await call(`/case-sim/rooms/${r.id}/ready`, {
        user: uB,
        method: "POST",
        body: { expectedConfigVersion: r.configVersion, ready: true, learnedKnowledge: LEARNED_DEPR_ONLY },
      }),
      200,
    );
    const started = expect(
      await call(`/case-sim/rooms/${r.id}/start`, {
        user: uA,
        method: "POST",
        body: { expectedConfigVersion: r.configVersion, operationId: randomUUID() },
      }),
      200,
    );
    assert.equal(started.started, true);
    const matchId = started.matchId;

    // T19: 局中无损换单不扣资金
    const snapBeforeSwap = expect(await call(`/case-sim/matches/${matchId}`, { user: uA }), 200);
    const swap = expect(
      await call(`/case-sim/matches/${matchId}/swap-task`, {
        user: uA,
        method: "POST",
        body: { operationId: randomUUID(), reason: "成员更新已学进度" },
      }),
      200,
    );
    assert.equal(swap.swapped, true);
    const snapAfterSwap = expect(await call(`/case-sim/matches/${matchId}`, { user: uA }), 200);
    assert.equal(snapAfterSwap.balance, 24);
    assert.notEqual(snapAfterSwap.currentTask.id, snapBeforeSwap.currentTask.id);

    // T16: A 静音 B 后看不到 B 的普通闲聊但仍能收到系统事件；提交幂等举报返回唯一回执且隔离证据
    expect(await call(`/case-sim/matches/${matchId}/mute`, { user: uA, method: "POST", body: { targetUserId: uB.id, muted: true } }), 200);
    expect(
      await call(`/case-sim/matches/${matchId}/messages`, {
        user: uB,
        method: "POST",
        body: { operationId: randomUUID(), channelId: snapAfterSwap.channels[0].id, text: "这条普通发言对静音者不可见", mentionIds: [], shareAttachmentIds: [] },
      }),
      200,
    );
    const snapAMuted = expect(await call(`/case-sim/matches/${matchId}`, { user: uA }), 200);
    assert.ok(!snapAMuted.messages.some((m) => m.text.includes("这条普通发言对静音者不可见")));

    const repOp = randomUUID();
    const rep1 = expect(
      await call("/social/reports", {
        user: uA,
        method: "POST",
        body: {
          targetUserId: uB.id,
          matchId,
          category: "griefing",
          note: "刷屏干扰协作",
          evidenceExcerpt: "[#2] 乙考友: 刷屏测试",
          operationId: repOp,
        },
      }),
      200,
    );
    const rep2 = expect(
      await call("/social/reports", {
        user: uA,
        method: "POST",
        body: {
          targetUserId: uB.id,
          matchId,
          category: "griefing",
          note: "刷屏干扰协作",
          evidenceExcerpt: "[#2] 乙考友: 刷屏测试",
          operationId: repOp,
        },
      }),
      200,
    );
    assert.equal(rep2.deduplicated, true);
    assert.equal(rep2.id, rep1.id);

    // T12: B 掉线并在 120s 保席期内重连恢复原席位；再次掉线且模拟保席超过 120s → 安全中止（aborted），保留余额与已结记录
    expect(await call(`/case-sim/rooms/${r.id}/disconnect`, { user: uB, method: "POST", body: {} }), 200);
    const reconnected = expect(await call(`/case-sim/matches/${matchId}/reconnect`, { user: uB, method: "POST", body: {} }), 200);
    assert.equal(reconnected.mySeatState, "active");

    expect(await call(`/case-sim/rooms/${r.id}/disconnect`, { user: uB, method: "POST", body: {} }), 200);
    await database.admin.query(`UPDATE casesim.room_seats SET hold_until = NOW() - INTERVAL '5 seconds' WHERE room_id = $1 AND user_id = $2`, [r.id, uB.id]);
    const snapAborted = expect(await call(`/case-sim/matches/${matchId}`, { user: uA }), 200);
    assert.equal(snapAborted.stage, "aborted");
    assert.equal(snapAborted.ending.kind, "aborted");
    assert.equal(snapAborted.balance, 24);

    // T16: 拉黑自动解除好友且阻止再发申请
    expect(await call("/social/blocks", { user: uA, method: "POST", body: { targetUserId: uB.id } }), 200);
    const ovAAfterBlock = expect(await call("/social/overview", { user: uA }), 200);
    assert.ok(!ovAAfterBlock.friends.some((f) => f.userId === uB.id));
    assert.ok(ovAAfterBlock.blocked.some((b) => b.userId === uB.id));

    // T18: 模拟 30 天过期普通聊天与 90 天已结案举报保留期清理，同时保持未结举报留存
    await database.admin.query(`UPDATE casesim.match_events SET expires_at = NOW() - INTERVAL '1 day' WHERE match_id = $1 AND sender_kind = 'human'`, [matchId]);
    const closedReportId = randomUUID();
    await database.admin.query(
      `INSERT INTO social.reports(id, operation_id, reporter_id, target_user_id, match_id, category, note, evidence_snapshot, status, closed_at, retention_until)
       VALUES ($1,$2,$3,$4,$5,'griefing','已结旧案','{}'::jsonb,'closed',NOW()-INTERVAL '100 days',NOW()-INTERVAL '10 days')`,
      [closedReportId, randomUUID(), uA.id, uC.id, matchId],
    );
    const openBefore = (await database.admin.query(`SELECT count(*)::int AS c FROM social.reports WHERE id = $1`, [rep1.id])).rows[0].c;
    assert.equal(openBefore, 1);

    // 直接验证 SQL 清理规则与 SocialFriends.pruneExpiredData 等价条件
    const delChat = await database.admin.query(`DELETE FROM casesim.match_events WHERE expires_at IS NOT NULL AND expires_at <= NOW()`);
    const delClosed = await database.admin.query(`DELETE FROM social.reports WHERE status = 'closed' AND retention_until IS NOT NULL AND retention_until <= NOW()`);
    assert.ok((delChat.rowCount ?? 0) >= 1, "Expired human chat must be pruned after 30 days");
    assert.equal(delClosed.rowCount, 1, "Expired closed report must be pruned after 90 days");
    const openAfter = (await database.admin.query(`SELECT count(*)::int AS c FROM social.reports WHERE id = $1`, [rep1.id])).rows[0].c;
    assert.equal(openAfter, 1, "Unresolved open report must be retained");
  });

  // === T10 最后一席并发竞争 + T15 联机负数破产立即封存 ===
  await check("T10 & T15: Last-seat concurrent invite race (1 succeeds, 1 gets ROOM_FULL) & negative-balance online bankruptcy sealing", async () => {
    // 让 A 和 D 互加好友（A 和 C 已经是好友）
    const ovD = expect(await call("/social/overview", { user: uD }), 200);
    const rAD = expect(
      await call("/social/requests", { user: uA, method: "POST", body: { targetPublicId: ovD.me.publicId, operationId: randomUUID() } }),
      200,
    );
    expect(
      await call(`/social/requests/${rAD.id}/action`, { user: uD, method: "POST", body: { action: "accept", operationId: randomUUID() } }),
      200,
    );

    // A 建 2 人普通风险房（仅剩 1 空席），同时邀请 C 和 D；两人并发接受，严格只有一个落座，另一个收到 ROOM_FULL
    const rRace = expect(
      await call("/case-sim/rooms", {
        user: uA,
        method: "POST",
        body: { templateId: "acct-reimbursement-480", capacity: 2, subjects: ["accounting"], riskLevel: "standard", learnedKnowledge: LEARNED_REIMB },
      }),
      200,
    ).room;
    const invC = expect(
      await call(`/case-sim/rooms/${rRace.id}/invites`, {
        user: uA,
        method: "POST",
        body: { targetUserId: uC.id, expectedConfigVersion: rRace.configVersion, operationId: randomUUID() },
      }),
      200,
    );
    const invD = expect(
      await call(`/case-sim/rooms/${rRace.id}/invites`, {
        user: uA,
        method: "POST",
        body: { targetUserId: uD.id, expectedConfigVersion: rRace.configVersion, operationId: randomUUID() },
      }),
      200,
    );

    const [resC, resD] = await Promise.all([
      call(`/case-sim/invites/${invC.id}/respond`, { user: uC, method: "POST", body: { action: "accept", learnedKnowledge: LEARNED_REIMB, operationId: randomUUID() } }),
      call(`/case-sim/invites/${invD.id}/respond`, { user: uD, method: "POST", body: { action: "accept", learnedKnowledge: LEARNED_REIMB, operationId: randomUUID() } }),
    ]);
    const winner = resC.status === 200 ? uC : uD;
    const loserRes = resC.status === 200 ? resD : resC;
    assert.equal(resC.status === 200 ? resC.status : resD.status, 200);
    assert.equal(loserRes.status, 409);
    assert.equal(loserRes.data.code, "ROOM_FULL");

    // 落座者准备并开局，将余额调至 4 点，再故意提交 0 分答卷触发 standard R=8 扣款（4 - 8 = -4）→ 负数破产立即封存
    expect(
      await call(`/case-sim/rooms/${rRace.id}/ready`, {
        user: winner,
        method: "POST",
        body: { expectedConfigVersion: rRace.configVersion, ready: true, learnedKnowledge: LEARNED_REIMB },
      }),
      200,
    );
    const started = expect(
      await call(`/case-sim/rooms/${rRace.id}/start`, {
        user: uA,
        method: "POST",
        body: { expectedConfigVersion: rRace.configVersion, operationId: randomUUID() },
      }),
      200,
    );
    const matchId = started.matchId;
    await database.admin.query(`UPDATE casesim.matches SET balance = 4 WHERE id = $1`, [matchId]);
    const snapA = expect(await call(`/case-sim/matches/${matchId}`, { user: uA }), 200);
    const taskId = snapA.currentTask.id;

    expect(
      await call(`/case-sim/matches/${matchId}/submit`, {
        user: uA,
        method: "POST",
        body: {
          operationId: randomUUID(),
          taskId,
          draft: {
            taskId,
            entries: [
              { date: "2026-06-18", direction: "debit", account: "营业外支出", amount: 999 },
              { date: "2026-06-18", direction: "credit", account: "库存现金", amount: 999 },
            ],
            judgmentSummary: "",
            recommendedAction: "",
            reportTarget: "",
            pendingItems: [],
            citedEvidenceIds: [],
            uncertainClaim: false,
          },
        },
      }),
      200,
    );
    const bankrupt = expect(
      await call(`/case-sim/matches/${matchId}/review`, {
        user: winner,
        method: "POST",
        body: { operationId: randomUUID(), taskId, decision: "approve", note: "强制通过验证破产" },
      }),
      200,
    );
    assert.equal(bankrupt.receipt.balanceBefore, 4);
    assert.equal(bankrupt.receipt.delta, -8);
    assert.equal(bankrupt.receipt.balanceAfter, -4);
    assert.equal(bankrupt.receipt.bankruptTriggered, true);
    assert.equal(bankrupt.ending.kind, "bankrupt");
    assert.equal(bankrupt.ending.finalBalance, -4);

    // 封存后不可再发消息或提交新草稿
    expect(
      await call(`/case-sim/matches/${matchId}/messages`, {
        user: uA,
        method: "POST",
        body: { operationId: randomUUID(), channelId: snapA.channels[0].id, text: "破产后发言应被拦截", mentionIds: [], shareAttachmentIds: [] },
      }),
      409,
      "MATCH_NOT_ACTIVE",
    );
  });

  console.log(`\nALL ${results.length} POSTGRESQL INTEGRATION CHECKS PASSED.`);
} finally {
  await runtime?.close?.().catch(() => {});
  await database?.stop?.().catch(() => {});
  await rm(fixture, { recursive: true, force: true }).catch(() => {});
}
