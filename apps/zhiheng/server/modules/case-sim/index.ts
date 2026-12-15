import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { createStore } from "../../storage";
import type { accountService } from "../account/index";
import { AccountError } from "../account/index";
import {
  CASE_SIM_CAPABILITY,
  CASE_SIM_RULE_VERSION,
  DEFAULT_INITIAL_FUNDS,
  caseSubmissionDraftSchema,
  createSoloRunSchema,
  knowledgeProgressSchema,
  sendCaseMessageInputSchema,
  sharedDeskActionSchema,
  submitTaskInputSchema,
  swapTaskSchema,
  type CaseMessage,
  type CaseRoleId,
  type CaseSubmissionDraft,
  type CpaSubject,
  type EndingRecord,
  type KnowledgeProgress,
  type RiskLevel,
  type SettlementReceipt,
  type SharedDeskAction,
} from "../../../../../packages/contracts/src/case-sim";
import { FRIENDS_CAPABILITY } from "../../../../../packages/contracts/src/friends";
import {
  buildGroundedEnding,
  CASE_TEMPLATES,
  computeFundDelta,
  CPA_SUBJECT_LABELS,
  evaluateNpcReplies,
  getCaseTemplate,
  gradeTaskSubmission,
  isTaskEligible,
  KNOWLEDGE_CATALOG,
  pickDynamicTask,
  ROLE_LABELS,
  SHARED_COMPANY_QIAO,
} from "../../../../../packages/contracts/src/case-sim-engine";

export type SoloRunRecord = {
  id: string;
  templateId: string;
  templateTitle: string;
  companyName: string;
  ruleVersion: string;
  subjects: CpaSubject[];
  roleId: CaseRoleId;
  stage: "active" | "ended";
  businessDay: number;
  initialBalance: number;
  balance: number;
  targetTasks: number;
  currentTaskNo: number;
  currentTaskId: string;
  dispatchReason: string;
  completedTaskIds: string[];
  unlockedAttachmentIds: string[];
  collectedEvidenceIds: string[];
  messages: CaseMessage[];
  drafts: Record<string, CaseSubmissionDraft>;
  ledger: SettlementReceipt[];
  operationReceipts: Record<string, SettlementReceipt>;
  ending: EndingRecord | null;
  fromSharedCompany: boolean;
  createdAt: string;
  updatedAt: string;
};

type SharedCompanyState = {
  caseId: string;
  version: string;
  timePoint: "2026-12-31" | "2027-01-08-base" | "2027-01-08-variant";
  desks: Partial<Record<CpaSubject, SharedDeskAction & { updatedAt: string }>>;
  handovers: { fromDesk: CpaSubject; toDesk: CpaSubject; evidenceIds: string[]; note: string; at: string }[];
  updatedAt: string;
};

const DEFAULT_LEARNED_IDS = [
  "acct.fixed_assets.straight_line",
  "acct.expense.reimbursement",
  "acct.revenue.cutoff",
  "audit.independence.family",
  "audit.evidence.cutoff",
  "fm.cash_budget.due_date",
  "tax.vat.timing",
  "econ_law.contract.trigger",
  "strategy.internal_control.archive",
];

export function registerCaseSimAndFriendsRoutes(
  app: FastifyInstance,
  store: ReturnType<typeof createStore>,
  account: ReturnType<typeof accountService>,
) {
  const progressScope = store.scope<KnowledgeProgress>("case_sim.progress");
  const runsScope = store.scope<SoloRunRecord>("case_sim.solo_runs");
  const sharedScope = store.scope<SharedCompanyState>("case_sim.shared_company");

  function getProgress(): KnowledgeProgress {
    const saved = progressScope.get("current");
    if (saved) return saved;
    const initial: KnowledgeProgress = {
      examSystem: "CN_CPA",
      examYear: 2026,
      learnedIds: [...DEFAULT_LEARNED_IDS],
      mastery: {},
      updatedAt: new Date().toISOString(),
    };
    progressScope.put("current", initial);
    return initial;
  }

  function getSharedCompany(): SharedCompanyState {
    const saved = sharedScope.get("qiao");
    if (saved) return saved;
    const initial: SharedCompanyState = {
      caseId: SHARED_COMPANY_QIAO.caseId,
      version: SHARED_COMPANY_QIAO.version,
      timePoint: "2026-12-31",
      desks: {},
      handovers: [],
      updatedAt: new Date().toISOString(),
    };
    sharedScope.put("qiao", initial);
    return initial;
  }

  function formatSoloRun(run: SoloRunRecord) {
    const tpl = getCaseTemplate(run.templateId);
    const progress = getProgress();
    const currentTask = tpl?.tasks.find((t) => t.id === run.currentTaskId) ?? tpl?.tasks[0];
    const unlocked = new Set(run.unlockedAttachmentIds);
    const currentEligible = currentTask ? isTaskEligible(currentTask, progress.learnedIds, run.subjects) : { eligible: true, missingKnowledge: [], subjectMatched: true };
    const maxDay = currentTask ? Math.max(...Object.keys(currentTask.dayLabels).map(Number), 1) : 1;
    return {
      ...run,
      roleLabel: ROLE_LABELS[run.roleId],
      dayLabel: currentTask?.dayLabels[run.businessDay] ?? `Day ${run.businessDay}`,
      maxDay,
      riskLevel: currentTask?.riskLevel ?? ("basic" as RiskLevel),
      riskAmount: computeFundDelta(currentTask?.riskLevel ?? "basic", 4).riskAmount,
      channels: tpl?.channels.filter((c) => c.visibleRoles.includes(run.roleId)) ?? [],
      personas: tpl?.personas ?? [],
      attachments: tpl?.attachments.filter((a) => unlocked.has(a.id)) ?? [],
      allAttachmentCount: tpl?.attachments.length ?? 0,
      currentTask: currentTask
        ? {
            id: currentTask.id,
            taskNo: run.currentTaskNo,
            title: currentTask.title,
            subject: currentTask.subject,
            subjects: currentTask.subjects,
            riskLevel: currentTask.riskLevel,
            riskAmount: computeFundDelta(currentTask.riskLevel, 4).riskAmount,
            answerMode: currentTask.answerMode,
            reportScope: currentTask.reportScope,
            description: currentTask.description,
            minDayToSubmit: currentTask.minDayToSubmit,
            requiredEvidenceIds: currentTask.requiredEvidenceIds,
            requiredKnowledgeTitles: currentTask.requiredKnowledge.map(
              (id) => KNOWLEDGE_CATALOG.find((k) => k.id === id)?.title ?? id,
            ),
            outOfCurrentScope: !currentEligible.eligible,
            missingKnowledgeTitles: currentEligible.missingKnowledge.map(
              (id) => KNOWLEDGE_CATALOG.find((k) => k.id === id)?.title ?? id,
            ),
          }
        : null,
      draft: currentTask ? run.drafts[currentTask.id] ?? null : null,
      ruleBasis: tpl?.ruleBasis ?? [],
    };
  }

  function handleError(reply: FastifyReply, error: unknown) {
    if (error instanceof AccountError) {
      return reply.code(error.status).send({ error: error.code, message: error.message });
    }
    if (error instanceof z.ZodError) {
      return reply.code(400).send({ error: "INVALID_INPUT", message: "输入参数格式不正确，请检查字段后重试。" });
    }
    const msg = error instanceof Error ? error.message : "操作失败";
    if (msg === "RUN_NOT_FOUND") return reply.code(404).send({ error: msg, message: "找不到对应的情景模拟存档。" });
    if (msg === "NO_ELIGIBLE_TASK") {
      return reply.code(409).send({ error: msg, message: "所选科目下当前没有符合你已学范围的合格业务，请先在学习进度中勾选对应已学知识点。" });
    }
    return reply.code(400).send({ error: "CASE_SIM_ERROR", message: msg });
  }

  // =========================================================
  // 本地目录、动态学习进度（#15）与 #01 六科共用卷宗
  // =========================================================

  app.get("/api/case-sim/catalog", async () => {
    const progress = getProgress();
    const shared = getSharedCompany();
    const runs = runsScope
      .all()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((r) => ({
        id: r.id,
        templateId: r.templateId,
        templateTitle: r.templateTitle,
        companyName: r.companyName,
        subjects: r.subjects,
        stage: r.stage,
        balance: r.balance,
        initialBalance: r.initialBalance,
        businessDay: r.businessDay,
        completedCount: r.completedTaskIds.length,
        endingTitle: r.ending?.title ?? null,
        updatedAt: r.updatedAt,
      }));

    const templates = CASE_TEMPLATES.map((tpl) => {
      const dispatch = pickDynamicTask(tpl, tpl.subjects, progress, []);
      return {
        id: tpl.id,
        title: tpl.title,
        subtitle: tpl.subtitle,
        companyName: tpl.companyName,
        industry: tpl.industry,
        subjects: tpl.subjects,
        supportedCapacities: tpl.supportedCapacities,
        defaultRiskLevel: tpl.defaultRiskLevel,
        defaultRiskAmount: computeFundDelta(tpl.defaultRiskLevel, 4).riskAmount,
        estimatedMinutes: tpl.estimatedMinutes,
        summary: tpl.summary,
        ruleBasis: tpl.ruleBasis ?? [],
        eligibleTaskCount: dispatch.eligibleCount,
        totalTaskCount: tpl.tasks.length,
        nextReason: dispatch.recommendation?.reason ?? null,
        ineligibleReasons: dispatch.ineligibleReasons,
      };
    });

    return {
      subjects: CPA_SUBJECT_LABELS,
      knowledgeCatalog: KNOWLEDGE_CATALOG,
      progress,
      sharedCompany: {
        ...SHARED_COMPANY_QIAO,
        saved: shared,
      },
      templates,
      soloRuns: runs,
    };
  });

  app.put("/api/case-sim/progress", async (req, reply) => {
    try {
      const body = knowledgeProgressSchema.parse(req.body);
      const prev = getProgress();
      const validIds = new Set(KNOWLEDGE_CATALOG.map((k) => k.id));
      const learnedIds = [...new Set(body.learnedIds.filter((id) => validIds.has(id)))];
      const next: KnowledgeProgress = {
        examSystem: "CN_CPA",
        examYear: body.examYear,
        learnedIds,
        mastery: { ...prev.mastery, ...body.mastery },
        updatedAt: new Date().toISOString(),
      };
      progressScope.put("current", next);
      return { progress: next };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  app.post("/api/case-sim/shared-company/desk", async (req, reply) => {
    try {
      const action = sharedDeskActionSchema.parse(req.body);
      const cur = getSharedCompany();
      const now = new Date().toISOString();
      cur.timePoint = action.timePoint;
      cur.desks[action.desk] = { ...action, updatedAt: now };
      if (action.handoverToDesk && action.handoverToDesk !== action.desk) {
        cur.handovers.unshift({
          fromDesk: action.desk,
          toDesk: action.handoverToDesk,
          evidenceIds: action.citedEvidenceIds,
          note: action.handoverNote?.trim() || `${CPA_SUBJECT_LABELS[action.desk]}桌移交已核原件与待核事项`,
          at: now,
        });
        cur.handovers = cur.handovers.slice(0, 30);
      }
      cur.updatedAt = now;
      sharedScope.put("qiao", cur);
      return { saved: cur };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  // =========================================================
  // 单人情景模拟与公司经营（#14 + #15 + #16，完全离线可用）
  // =========================================================

  app.post("/api/case-sim/solo/runs", async (req, reply) => {
    try {
      const body = createSoloRunSchema.parse(req.body);
      const tpl = getCaseTemplate(body.templateId);
      if (!tpl) return reply.code(404).send({ error: "TEMPLATE_NOT_FOUND", message: "案例模板不存在。" });
      const progress = getProgress();
      const dispatch = pickDynamicTask(tpl, body.subjects, progress, []);
      if (!dispatch.recommendation) {
        return reply.code(409).send({
          error: "NO_ELIGIBLE_TASK",
          message: "所选科目下当前已学知识点尚未覆盖该案例所需考点，系统已阻止派发超纲题；请先勾选已学知识点或切换其他案例。",
          ineligibleReasons: dispatch.ineligibleReasons,
        });
      }

      const now = new Date().toISOString();
      const roleId = tpl.roleAssignments[1][0];
      const opening: CaseMessage[] = tpl.openingMessages.map((m, idx) => ({
        ...m,
        seq: idx + 1,
        createdAt: now,
      }));
      const initialUnlocked = [...new Set(opening.flatMap((m) => m.attachmentIds))];
      const run: SoloRunRecord = {
        id: randomUUID(),
        templateId: tpl.id,
        templateTitle: tpl.title,
        companyName: tpl.companyName,
        ruleVersion: CASE_SIM_RULE_VERSION,
        subjects: body.subjects,
        roleId,
        stage: "active",
        businessDay: 1,
        initialBalance: DEFAULT_INITIAL_FUNDS,
        balance: DEFAULT_INITIAL_FUNDS,
        targetTasks: Math.min(tpl.tasks.length, Math.max(1, dispatch.eligibleCount)),
        currentTaskNo: 1,
        currentTaskId: dispatch.recommendation.task.id,
        dispatchReason: dispatch.recommendation.reason,
        completedTaskIds: [],
        unlockedAttachmentIds: initialUnlocked,
        collectedEvidenceIds: [...initialUnlocked],
        messages: opening,
        drafts: {},
        ledger: [],
        operationReceipts: {},
        ending: null,
        fromSharedCompany: Boolean(body.fromSharedCompany),
        createdAt: now,
        updatedAt: now,
      };
      runsScope.put(run.id, run);
      return { run: formatSoloRun(run) };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  app.get("/api/case-sim/solo/runs/:id", async (req, reply) => {
    try {
      const id = z.string().uuid().parse((req.params as { id: string }).id);
      const run = runsScope.get(id);
      if (!run) throw Error("RUN_NOT_FOUND");
      return { run: formatSoloRun(run) };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  app.post("/api/case-sim/solo/runs/:id/messages", async (req, reply) => {
    try {
      const id = z.string().uuid().parse((req.params as { id: string }).id);
      const body = sendCaseMessageInputSchema.parse(req.body);
      const run = runsScope.get(id);
      if (!run) throw Error("RUN_NOT_FOUND");
      if (run.stage !== "active") {
        return reply.code(409).send({ error: "RUN_ENDED", message: "本局已结束封存，可复盘或重开一家新公司。" });
      }
      const tpl = getCaseTemplate(run.templateId)!;
      const channel = tpl.channels.find((c) => c.id === body.channelId);
      if (!channel || !channel.visibleRoles.includes(run.roleId)) {
        return reply.code(403).send({ error: "CHANNEL_FORBIDDEN", message: "当前角色无权访问该会话。" });
      }

      const now = new Date().toISOString();
      const playerMsg: CaseMessage = {
        id: `msg-${body.operationId}`,
        seq: run.messages.length + 1,
        channelId: body.channelId,
        senderKind: "human",
        senderId: "local-player",
        senderName: "我",
        senderRole: ROLE_LABELS[run.roleId],
        avatarSeed: "player",
        text: body.text,
        mentionIds: body.mentionIds,
        replyToMessageId: body.replyToMessageId,
        attachmentIds: body.shareAttachmentIds,
        businessDay: run.businessDay,
        createdAt: now,
      };
      run.messages.push(playerMsg);

      const replies = evaluateNpcReplies(tpl, body.channelId, body.text, body.mentionIds, run.businessDay);
      const unlocked = new Set(run.unlockedAttachmentIds);
      for (const rep of replies) {
        const newlyUnlocked: string[] = [];
        for (const aid of rep.unlockedAttachmentIds) {
          const att = tpl.attachments.find((a) => a.id === aid);
          if (att && att.businessDay <= run.businessDay) {
            unlocked.add(aid);
            newlyUnlocked.push(aid);
          }
        }
        run.messages.push({
          id: `npc-${randomUUID()}`,
          seq: run.messages.length + 1,
          channelId: body.channelId,
          senderKind: "npc",
          senderId: rep.npc.id,
          senderName: rep.npc.name,
          senderRole: `剧情 NPC · ${rep.npc.title}`,
          avatarSeed: rep.npc.avatarSeed,
          text: rep.reply,
          mentionIds: [],
          attachmentIds: newlyUnlocked,
          businessDay: run.businessDay,
          createdAt: new Date().toISOString(),
        });
      }
      run.unlockedAttachmentIds = [...unlocked];
      run.updatedAt = new Date().toISOString();
      runsScope.put(run.id, run);
      return { run: formatSoloRun(run) };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  app.post("/api/case-sim/solo/runs/:id/collect", async (req, reply) => {
    try {
      const id = z.string().uuid().parse((req.params as { id: string }).id);
      const { attachmentId } = z.strictObject({ attachmentId: z.string().min(1).max(80) }).parse(req.body);
      const run = runsScope.get(id);
      if (!run) throw Error("RUN_NOT_FOUND");
      if (!run.unlockedAttachmentIds.includes(attachmentId)) {
        return reply.code(403).send({ error: "EVIDENCE_LOCKED", message: "尚未在聊天中取得该附件，不能提前收入卷宗。" });
      }
      if (!run.collectedEvidenceIds.includes(attachmentId)) {
        run.collectedEvidenceIds.push(attachmentId);
        run.updatedAt = new Date().toISOString();
        runsScope.put(run.id, run);
      }
      return { run: formatSoloRun(run) };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  app.post("/api/case-sim/solo/runs/:id/advance-day", async (req, reply) => {
    try {
      const id = z.string().uuid().parse((req.params as { id: string }).id);
      const run = runsScope.get(id);
      if (!run) throw Error("RUN_NOT_FOUND");
      if (run.stage !== "active") return { run: formatSoloRun(run), advanced: false };
      const tpl = getCaseTemplate(run.templateId)!;
      const task = tpl.tasks.find((t) => t.id === run.currentTaskId) ?? tpl.tasks[0];
      const maxDay = Math.max(...Object.keys(task.dayLabels).map(Number), 1);
      if (run.businessDay >= maxDay) return { run: formatSoloRun(run), advanced: false };

      const nextDay = run.businessDay + 1;
      run.businessDay = nextDay;
      const now = new Date().toISOString();
      const unlocked = new Set(run.unlockedAttachmentIds);
      for (const ev of tpl.dayEvents[nextDay] ?? []) {
        // 幂等防止重复派发同一事件（14.07）
        if (run.messages.some((m) => m.id === ev.id)) continue;
        for (const aid of ev.attachmentIds) unlocked.add(aid);
        run.messages.push({
          ...ev,
          seq: run.messages.length + 1,
          createdAt: now,
        });
      }
      run.unlockedAttachmentIds = [...unlocked];
      run.updatedAt = now;
      runsScope.put(run.id, run);
      return { run: formatSoloRun(run), advanced: true };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  app.put("/api/case-sim/solo/runs/:id/draft", async (req, reply) => {
    try {
      const id = z.string().uuid().parse((req.params as { id: string }).id);
      const draft = caseSubmissionDraftSchema.parse(req.body);
      const run = runsScope.get(id);
      if (!run) throw Error("RUN_NOT_FOUND");
      if (run.stage !== "active") {
        return reply.code(409).send({ error: "RUN_ENDED", message: "公司已封存，不可修改草稿。" });
      }
      const now = new Date().toISOString();
      run.drafts[draft.taskId] = { ...draft, updatedAt: now };
      run.updatedAt = now;
      runsScope.put(run.id, run);
      return { run: formatSoloRun(run) };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  /** 单人正式交单结算（16.2–16.8：幂等防双击、归零/负数立即封存倒闭结局、不回退已学知识点） */
  app.post("/api/case-sim/solo/runs/:id/submit", async (req, reply) => {
    try {
      const id = z.string().uuid().parse((req.params as { id: string }).id);
      const body = submitTaskInputSchema.parse(req.body);
      const run = runsScope.get(id);
      if (!run) throw Error("RUN_NOT_FOUND");

      // 幂等回执：双击或重发返回原流水，不产生第二笔（16.8）
      const prevReceipt = run.operationReceipts[body.operationId];
      if (prevReceipt) {
        return { receipt: { ...prevReceipt, deduplicated: true }, run: formatSoloRun(run) };
      }

      if (run.stage !== "active") {
        return reply.code(409).send({ error: "RUN_ALREADY_ENDED", message: "本局已封存结局，请复盘或另开新公司。" });
      }

      const tpl = getCaseTemplate(run.templateId)!;
      const task = tpl.tasks.find((t) => t.id === body.taskId);
      if (!task || task.id !== run.currentTaskId) {
        return reply.code(409).send({ error: "TASK_MISMATCH", message: "所交业务与当前待办任务不符。" });
      }

      const graded = gradeTaskSubmission(task, body.draft, run.collectedEvidenceIds);
      const { riskAmount, delta } = computeFundDelta(task.riskLevel, graded.scorePoints);
      const balanceBefore = run.balance;
      const balanceAfter = balanceBefore + delta;
      const bankruptTriggered = balanceAfter <= 0;
      const now = new Date().toISOString();

      const receipt: SettlementReceipt = {
        operationId: body.operationId,
        taskId: task.id,
        taskNo: run.currentTaskNo,
        taskTitle: task.title,
        riskLevel: task.riskLevel,
        riskAmount,
        scorePoints: graded.scorePoints,
        delta,
        balanceBefore,
        balanceAfter,
        status: "settled",
        points: graded.points,
        mistakeTags: graded.mistakeTags,
        highlightTag: graded.highlightTag,
        bankruptTriggered,
        settledAt: now,
        deduplicated: false,
      };

      run.drafts[task.id] = { ...body.draft, updatedAt: now };
      run.balance = balanceAfter;
      run.ledger.push(receipt);
      run.operationReceipts[body.operationId] = receipt;
      run.completedTaskIds.push(task.id);

      // 更新知识点熟练度（只更新 mastery，绝不回退已学知识点 learnedIds，15.1）
      const progress = getProgress();
      for (const kid of task.requiredKnowledge) {
        const curMastery = progress.mastery[kid] ?? 60;
        const deltaMastery = graded.scorePoints >= 3 ? 10 : graded.scorePoints === 2 ? 0 : -12;
        progress.mastery[kid] = Math.max(0, Math.min(100, curMastery + deltaMastery));
      }
      progress.updatedAt = now;
      progressScope.put("current", progress);

      if (bankruptTriggered) {
        run.stage = "ended";
        run.ending = buildGroundedEnding({
          endingId: randomUUID(),
          companyName: run.companyName,
          kind: "bankrupt",
          ledger: run.ledger,
          finalBalance: balanceAfter,
          initialBalance: run.initialBalance,
        });
      } else {
        // 动态派发下一笔仍在当前已学范围内的业务，若全部变式已演练完毕则收官存活结局
        const recentMistakeSubjects = graded.scorePoints < 4 ? [task.subject] : [];
        const nextPick = pickDynamicTask(tpl, run.subjects, progress, run.completedTaskIds, recentMistakeSubjects);
        const hasMoreUnfinished =
          nextPick.recommendation && !run.completedTaskIds.includes(nextPick.recommendation.task.id);

        if (hasMoreUnfinished && nextPick.recommendation) {
          run.currentTaskNo += 1;
          run.currentTaskId = nextPick.recommendation.task.id;
          run.dispatchReason = nextPick.recommendation.reason;
          run.messages.push({
            id: `sys-next-${randomUUID()}`,
            seq: run.messages.length + 1,
            channelId: tpl.channels[0].id,
            senderKind: "system",
            senderId: "system",
            senderName: "动态业务引擎",
            senderRole: "系统提示",
            avatarSeed: "sys",
            text: `上一单结算完成（${graded.scorePoints}/4 分，资金 ${balanceBefore} → ${balanceAfter}）。已为你派发第 ${run.currentTaskNo} 笔新业务：「${nextPick.recommendation.task.title}」。派发原因：${nextPick.recommendation.reason}`,
            mentionIds: [],
            attachmentIds: [],
            businessDay: run.businessDay,
            createdAt: now,
          });
        } else {
          run.stage = "ended";
          run.ending = buildGroundedEnding({
            endingId: randomUUID(),
            companyName: run.companyName,
            kind: "survived",
            ledger: run.ledger,
            finalBalance: balanceAfter,
            initialBalance: run.initialBalance,
          });
        }
      }

      run.updatedAt = now;
      runsScope.put(run.id, run);
      return { receipt, run: formatSoloRun(run) };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  /** 单人进度更正无损换单（15.5：不回滚已结流水，不扣资金） */
  app.post("/api/case-sim/solo/runs/:id/swap-task", async (req, reply) => {
    try {
      const id = z.string().uuid().parse((req.params as { id: string }).id);
      swapTaskSchema.parse(req.body);
      const run = runsScope.get(id);
      if (!run) throw Error("RUN_NOT_FOUND");
      if (run.stage !== "active") {
        return reply.code(409).send({ error: "RUN_ENDED", message: "本局已封存。" });
      }
      const tpl = getCaseTemplate(run.templateId)!;
      const progress = getProgress();
      const next = pickDynamicTask(tpl, run.subjects, progress, [...run.completedTaskIds, run.currentTaskId]);
      if (!next.recommendation) {
        return {
          swapped: false,
          message: "当前已学范围内没有其他未练变式；你可以选择「本局收工」保留当前资金与进度，不会伪造破产。",
          run: formatSoloRun(run),
        };
      }
      run.currentTaskId = next.recommendation.task.id;
      run.dispatchReason = `已按最新学习进度无损切换业务（原未结任务不扣款）：${next.recommendation.reason}`;
      run.updatedAt = new Date().toISOString();
      runsScope.put(run.id, run);
      return { swapped: true, run: formatSoloRun(run) };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  /** 主动收工（15.6：题库不足或主动停业时体面收工，不伪造破产） */
  app.post("/api/case-sim/solo/runs/:id/close-company", async (req, reply) => {
    try {
      const id = z.string().uuid().parse((req.params as { id: string }).id);
      const run = runsScope.get(id);
      if (!run) throw Error("RUN_NOT_FOUND");
      if (run.stage === "active") {
        run.stage = "ended";
        run.ending = buildGroundedEnding({
          endingId: randomUUID(),
          companyName: run.companyName,
          kind: run.balance <= 0 ? "bankrupt" : "survived",
          ledger: run.ledger,
          finalBalance: run.balance,
          initialBalance: run.initialBalance,
        });
        run.updatedAt = new Date().toISOString();
        runsScope.put(run.id, run);
      }
      return { run: formatSoloRun(run) };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  /** 复盘视角切换（14.18：如切到审计项目经理视角，只看到项目经理实际收到的渠道消息，亲眼看到信息差） */
  app.get("/api/case-sim/solo/runs/:id/perspective/:npcId", async (req, reply) => {
    try {
      const params = req.params as { id: string; npcId: string };
      const run = runsScope.get(z.string().uuid().parse(params.id));
      if (!run) throw Error("RUN_NOT_FOUND");
      const tpl = getCaseTemplate(run.templateId)!;
      const npc = tpl.personas.find((p) => p.id === params.npcId);
      if (!npc) return reply.code(404).send({ error: "PERSONA_NOT_FOUND", message: "找不到该角色视角。" });
      const visibleChannelSet = new Set(npc.channels);
      const visibleMessages = run.messages.filter((m) => visibleChannelSet.has(m.channelId));
      const hiddenCount = run.messages.length - visibleMessages.length;
      return {
        npc: { id: npc.id, name: npc.name, title: npc.title, department: npc.department, knownFactSummary: npc.knownFactSummary },
        visibleChannels: tpl.channels.filter((c) => visibleChannelSet.has(c.id)),
        visibleMessages,
        hiddenMessageCount: hiddenCount,
      };
    } catch (e) {
      return handleError(reply, e);
    }
  });

  // =========================================================
  // 联机好友系统与联机协作代理（经 account.serviceAccess 转发至 services/api）
  // =========================================================

  function proxy(capability: string, method: "GET" | "POST" | "PUT" | "DELETE", pathFn: (req: any) => string) {
    return async (req: any, reply: FastifyReply) => {
      try {
        const expected = req.headers["x-account-id"] as string | undefined;
        const data = await account.serviceAccess(capability, expected, async (ctx) => {
          const res = await ctx.request(pathFn(req), method, method === "GET" || method === "DELETE" ? undefined : req.body);
          ctx.assertActive();
          return res.data;
        });
        return data;
      } catch (e) {
        return handleError(reply, e);
      }
    };
  }

  // #18 好友系统代理路由
  app.get("/api/friends/overview", proxy(FRIENDS_CAPABILITY, "GET", () => "/social/overview"));
  app.put("/api/friends/privacy", proxy(FRIENDS_CAPABILITY, "PUT", () => "/social/privacy"));
  app.post("/api/friends/lookup", proxy(FRIENDS_CAPABILITY, "POST", () => "/social/lookup"));
  app.post("/api/friends/requests", proxy(FRIENDS_CAPABILITY, "POST", () => "/social/requests"));
  app.post("/api/friends/requests/:id/action", proxy(FRIENDS_CAPABILITY, "POST", (r) => `/social/requests/${z.string().uuid().parse(r.params.id)}/action`));
  app.delete("/api/friends/:userId", proxy(FRIENDS_CAPABILITY, "DELETE", (r) => `/social/friends/${z.string().uuid().parse(r.params.userId)}`));
  app.post("/api/friends/blocks", proxy(FRIENDS_CAPABILITY, "POST", () => "/social/blocks"));
  app.delete("/api/friends/blocks/:userId", proxy(FRIENDS_CAPABILITY, "DELETE", (r) => `/social/blocks/${z.string().uuid().parse(r.params.userId)}`));
  app.post("/api/friends/reports", proxy(FRIENDS_CAPABILITY, "POST", () => "/social/reports"));

  // #17 联机房间、匹配与对局代理路由
  app.get("/api/case-sim/online/state", proxy(CASE_SIM_CAPABILITY, "GET", () => "/case-sim/state"));
  app.post("/api/case-sim/online/rooms", proxy(CASE_SIM_CAPABILITY, "POST", () => "/case-sim/rooms"));
  app.put("/api/case-sim/online/rooms/:id/config", proxy(CASE_SIM_CAPABILITY, "PUT", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/config`));
  app.post("/api/case-sim/online/rooms/:id/ready", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/ready`));
  app.post("/api/case-sim/online/rooms/:id/start", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/start`));
  app.post("/api/case-sim/online/rooms/:id/stop-backfill", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/stop-backfill`));
  app.post("/api/case-sim/online/rooms/:id/invites", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/invites`));
  app.post("/api/case-sim/online/invites/:id/respond", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/invites/${z.string().uuid().parse(r.params.id)}/respond`));
  app.post("/api/case-sim/online/rooms/:id/kick", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/kick`));
  app.post("/api/case-sim/online/rooms/:id/transfer-host", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/transfer-host`));
  app.post("/api/case-sim/online/rooms/:id/leave", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/leave`));
  app.post("/api/case-sim/online/rooms/:id/disconnect", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/rooms/${z.string().uuid().parse(r.params.id)}/disconnect`));
  app.post("/api/case-sim/online/queue/enqueue", proxy(CASE_SIM_CAPABILITY, "POST", () => "/case-sim/queue/enqueue"));
  app.post("/api/case-sim/online/queue/cancel", proxy(CASE_SIM_CAPABILITY, "POST", () => "/case-sim/queue/cancel"));
  app.post("/api/case-sim/online/queue/confirm", proxy(CASE_SIM_CAPABILITY, "POST", () => "/case-sim/queue/confirm"));
  app.get("/api/case-sim/online/matches/:id", proxy(CASE_SIM_CAPABILITY, "GET", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}${r.query?.sinceSeq ? `?sinceSeq=${encodeURIComponent(String(r.query.sinceSeq))}` : ""}`));
  app.post("/api/case-sim/online/matches/:id/messages", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/messages`));
  app.post("/api/case-sim/online/matches/:id/handover", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/handover`));
  app.post("/api/case-sim/online/matches/:id/advance-day", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/advance-day`));
  app.post("/api/case-sim/online/matches/:id/draft", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/draft`));
  app.post("/api/case-sim/online/matches/:id/submit", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/submit`));
  app.post("/api/case-sim/online/matches/:id/review", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/review`));
  app.post("/api/case-sim/online/matches/:id/swap-task", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/swap-task`));
  app.post("/api/case-sim/online/matches/:id/mute", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/mute`));
  app.post("/api/case-sim/online/matches/:id/reconnect", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/reconnect`));
  app.post("/api/case-sim/online/matches/:id/leave", proxy(CASE_SIM_CAPABILITY, "POST", (r) => `/case-sim/matches/${z.string().uuid().parse(r.params.id)}/leave`));
}
