import { z } from "zod";

/**
 * 独砺情景模拟（#01 六科共办一家公司 / #14 企业案例角色扮演 /
 * #15 按学习进度动态派发业务 / #16 公司经营与破产结局 / #17 单机与联机协作）
 * 纯契约与校验模型（无副作用，不含 Node/PG/框架依赖）。
 */

export const CASE_SIM_CAPABILITY = "case-sim-v1" as const;
export const CASE_SIM_RULE_VERSION = "duli-case-sim-rule-v1" as const;
export const DEFAULT_INITIAL_FUNDS = 24 as const;
export const MATCH_CONFIRM_TIMEOUT_SECONDS = 20 as const;
export const BACKFILL_LONG_WAIT_SECONDS = 90 as const;
export const DISCONNECT_HOLD_SECONDS = 120 as const;

export const cpaSubjectSchema = z.enum([
  "accounting",
  "audit",
  "fm",
  "tax",
  "econ_law",
  "strategy",
]);
export type CpaSubject = z.infer<typeof cpaSubjectSchema>;

export const riskLevelSchema = z.enum(["basic", "standard", "comprehensive"]);
export type RiskLevel = z.infer<typeof riskLevelSchema>;

export const RISK_AMOUNT: Record<RiskLevel, number> = {
  basic: 4,
  standard: 8,
  comprehensive: 12,
};

export const CASE_ROLE_IDS = [
  "solo_operator",
  "evidence_voucher",
  "payment_review",
  "evidence",
  "payment_verify",
  "voucher",
  "reviewer",
  "external_auditor",
] as const;

export const caseRoleIdSchema = z.enum(CASE_ROLE_IDS);
export type CaseRoleId = z.infer<typeof caseRoleIdSchema>;

export const knowledgeNodeSchema = z.strictObject({
  id: z.string().min(1).max(80),
  subject: cpaSubjectSchema,
  chapter: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  prerequisites: z.array(z.string()).default([]),
});
export type KnowledgeNode = z.infer<typeof knowledgeNodeSchema>;

export const knowledgeProgressSchema = z.strictObject({
  examSystem: z.literal("CN_CPA").default("CN_CPA"),
  examYear: z.number().int().min(2024).max(2035).default(2026),
  learnedIds: z.array(z.string().min(1).max(80)).max(500),
  mastery: z.record(z.string(), z.number().min(0).max(100)).default({}),
  updatedAt: z.string().datetime().optional(),
});
export type KnowledgeProgress = z.infer<typeof knowledgeProgressSchema>;

export const sharedDeskActionSchema = z.strictObject({
  desk: cpaSubjectSchema,
  knownSummary: z.string().trim().max(2000),
  pendingItems: z.array(z.string().trim().min(1).max(300)).max(20),
  citedEvidenceIds: z.array(z.string().min(1).max(80)).max(20),
  handoverToDesk: cpaSubjectSchema.optional(),
  handoverNote: z.string().trim().max(500).optional(),
  timePoint: z.enum(["2026-12-31", "2027-01-08-base", "2027-01-08-variant"]),
});
export type SharedDeskAction = z.infer<typeof sharedDeskActionSchema>;

export const journalLineSchema = z.strictObject({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式需为 YYYY-MM-DD"),
  direction: z.enum(["debit", "credit"]),
  account: z.string().trim().min(1).max(80),
  amount: z.number().finite().positive(),
  memo: z.string().trim().max(160).optional(),
});
export type JournalLine = z.infer<typeof journalLineSchema>;

export const caseSubmissionDraftSchema = z.strictObject({
  taskId: z.string().min(1).max(80),
  entries: z.array(journalLineSchema).max(32).default([]),
  judgmentSummary: z.string().trim().max(4000).default(""),
  recommendedAction: z.string().trim().max(1000).default(""),
  reportTarget: z.string().trim().max(200).default(""),
  pendingItems: z.array(z.string().trim().max(300)).max(16).default([]),
  citedEvidenceIds: z.array(z.string().min(1).max(80)).max(24).default([]),
  uncertainClaim: z.boolean().default(false),
  updatedAt: z.string().datetime().optional(),
});
export type CaseSubmissionDraft = z.infer<typeof caseSubmissionDraftSchema>;

export const submitTaskInputSchema = z.strictObject({
  operationId: z.string().uuid(),
  taskId: z.string().min(1).max(80),
  draft: caseSubmissionDraftSchema,
});
export type SubmitTaskInput = z.infer<typeof submitTaskInputSchema>;

export const caseMessageSchema = z.strictObject({
  id: z.string().min(1).max(120),
  seq: z.number().int().positive(),
  channelId: z.string().min(1).max(80),
  senderKind: z.enum(["npc", "human", "system"]),
  senderId: z.string().min(1).max(120),
  senderName: z.string().min(1).max(80),
  senderRole: z.string().max(80),
  avatarSeed: z.string().max(64),
  text: z.string().min(1).max(4000),
  mentionIds: z.array(z.string().max(120)).default([]),
  replyToMessageId: z.string().max(120).optional(),
  attachmentIds: z.array(z.string().max(80)).default([]),
  businessDay: z.number().int().positive(),
  createdAt: z.string().datetime(),
  visibleRoles: z.array(z.string()).optional(),
  visibleUserIds: z.array(z.string().uuid()).optional(),
});
export type CaseMessage = z.infer<typeof caseMessageSchema>;

export const sendCaseMessageInputSchema = z.strictObject({
  operationId: z.string().uuid(),
  channelId: z.string().min(1).max(80),
  text: z.string().trim().min(1).max(2000),
  mentionIds: z.array(z.string().max(120)).max(8).default([]),
  replyToMessageId: z.string().max(120).optional(),
  shareAttachmentIds: z.array(z.string().max(80)).max(8).default([]),
});
export type SendCaseMessageInput = z.infer<typeof sendCaseMessageInputSchema>;

export const rubricPointResultSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  passed: z.boolean(),
  dimension: z.enum(["evidence", "timing", "substance", "amount", "action", "citation"]),
  feedback: z.string(),
  relatedEvidenceIds: z.array(z.string()).default([]),
  actorUserId: z.string().uuid().optional(),
});
export type RubricPointResult = z.infer<typeof rubricPointResultSchema>;

export const settlementReceiptSchema = z.strictObject({
  operationId: z.string().uuid(),
  taskId: z.string(),
  taskNo: z.number().int().positive(),
  taskTitle: z.string(),
  riskLevel: riskLevelSchema,
  riskAmount: z.number().int().positive(),
  scorePoints: z.number().int().min(0).max(4),
  delta: z.number().int(),
  balanceBefore: z.number().int(),
  balanceAfter: z.number().int(),
  status: z.enum(["settled", "pending_review"]),
  points: z.array(rubricPointResultSchema),
  mistakeTags: z.array(z.string()),
  highlightTag: z.string().optional(),
  bankruptTriggered: z.boolean(),
  settledAt: z.string().datetime(),
  deduplicated: z.boolean().default(false),
});
export type SettlementReceipt = z.infer<typeof settlementReceiptSchema>;

export const endingRecordSchema = z.strictObject({
  id: z.string().uuid(),
  kind: z.enum(["bankrupt", "survived", "aborted"]),
  title: z.string(),
  tone: z.enum(["black_comedy", "comeback", "steady", "aborted"]),
  speaker: z.string(),
  narrative: z.string(),
  epilogue: z.string(),
  triggerTaskId: z.string().optional(),
  triggerTaskTitle: z.string().optional(),
  topMistakeReason: z.string().optional(),
  topMistakeCount: z.number().int().nonnegative().default(0),
  finalBalance: z.number().int(),
  balanceCurve: z.array(z.strictObject({ step: z.number().int(), label: z.string(), balance: z.number().int() })),
  aiEnhanced: z.boolean().default(false),
  createdAt: z.string().datetime(),
});
export type EndingRecord = z.infer<typeof endingRecordSchema>;

// === Online Multiplayer Room & Queue Schemas (#17) ===

export const roomStageSchema = z.enum([
  "lobby",
  "backfilling",
  "in_match",
  "ended",
  "aborted",
  "closed",
]);
export type RoomStage = z.infer<typeof roomStageSchema>;

export const seatStateSchema = z.enum([
  "empty",
  "reserved",
  "ready",
  "active",
  "disconnected",
  "left",
]);
export type SeatState = z.infer<typeof seatStateSchema>;

export const createRoomSchema = z.strictObject({
  templateId: z.string().min(1).max(80),
  capacity: z.union([z.literal(2), z.literal(4)]),
  subjects: z.array(cpaSubjectSchema).min(1).max(6),
  riskLevel: riskLevelSchema,
  learnedKnowledge: z.array(z.string().max(80)).max(500).default([]),
});
export type CreateRoomInput = z.infer<typeof createRoomSchema>;

export const updateRoomConfigSchema = z.strictObject({
  expectedConfigVersion: z.number().int().positive(),
  templateId: z.string().min(1).max(80).optional(),
  capacity: z.union([z.literal(2), z.literal(4)]).optional(),
  subjects: z.array(cpaSubjectSchema).min(1).max(6).optional(),
  riskLevel: riskLevelSchema.optional(),
});

export const roomReadySchema = z.strictObject({
  expectedConfigVersion: z.number().int().positive(),
  ready: z.boolean(),
  roleId: caseRoleIdSchema.optional(),
  learnedKnowledge: z.array(z.string().max(80)).max(500).optional(),
});

export const roomStartSchema = z.strictObject({
  expectedConfigVersion: z.number().int().positive(),
  operationId: z.string().uuid(),
});

export const roomInviteSendSchema = z.strictObject({
  targetUserId: z.string().uuid(),
  expectedConfigVersion: z.number().int().positive(),
  operationId: z.string().uuid(),
});

export const roomInviteRespondSchema = z.strictObject({
  action: z.enum(["accept", "reject"]),
  confirmLeaveQueue: z.boolean().optional(),
  learnedKnowledge: z.array(z.string().max(80)).max(500).optional(),
  operationId: z.string().uuid(),
});

export const roomKickSchema = z.strictObject({
  targetUserId: z.string().uuid(),
  reason: z.string().trim().min(1).max(200),
});

export const roomTransferHostSchema = z.strictObject({
  targetUserId: z.string().uuid().optional(),
});

export const enqueueMatchSchema = z.strictObject({
  capacity: z.union([z.literal(2), z.literal(4)]),
  subjects: z.array(cpaSubjectSchema).min(1).max(6),
  templateId: z.string().min(1).max(80).optional(),
  riskLevel: riskLevelSchema,
  learnedKnowledge: z.array(z.string().max(80)).max(500).default([]),
  operationId: z.string().uuid(),
});

export const confirmMatchSeatSchema = z.strictObject({
  roomId: z.string().uuid(),
  accept: z.boolean(),
  operationId: z.string().uuid(),
});

export const handoverEvidenceSchema = z.strictObject({
  operationId: z.string().uuid(),
  attachmentId: z.string().min(1).max(80),
  targetRoleId: caseRoleIdSchema.optional(),
  targetUserId: z.string().uuid().optional(),
  channelId: z.string().min(1).max(80),
  note: z.string().trim().max(300).default(""),
});

export const reviewConfirmSchema = z.strictObject({
  operationId: z.string().uuid(),
  taskId: z.string().min(1).max(80),
  decision: z.enum(["approve", "return_for_fix", "flag_dispute"]),
  note: z.string().trim().max(500).default(""),
});

export const createSoloRunSchema = z.strictObject({
  templateId: z.string().min(1).max(80),
  subjects: z.array(cpaSubjectSchema).min(1).max(6),
  riskLevel: riskLevelSchema.optional(),
  fromSharedCompany: z.boolean().optional(),
});

export const swapTaskSchema = z.strictObject({
  operationId: z.string().uuid(),
  reason: z.string().trim().max(200).optional(),
});
