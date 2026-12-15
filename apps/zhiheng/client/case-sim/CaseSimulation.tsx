import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  Briefcase,
  Building2,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  FileText,
  Flag,
  FolderPlus,
  Layers,
  LogOut,
  MessageSquare,
  Plus,
  RefreshCw,
  Reply,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { api, WorkspaceContext } from "../workspace";
import type {
  CaseMessage,
  CaseRoleId,
  CaseSubmissionDraft,
  CpaSubject,
  EndingRecord,
  JournalLine,
  KnowledgeNode,
  KnowledgeProgress,
  RiskLevel,
  SettlementReceipt,
} from "../../../../packages/contracts/src/case-sim";
import type { SocialOverview } from "../../../../packages/contracts/src/friends";
import "./case-sim.css";

type CatalogTemplate = {
  id: string;
  title: string;
  subtitle: string;
  companyName: string;
  industry: string;
  subjects: CpaSubject[];
  supportedCapacities: (1 | 2 | 4)[];
  defaultRiskLevel: RiskLevel;
  defaultRiskAmount: number;
  estimatedMinutes: number;
  summary: string;
  ruleBasis: string[];
  eligibleTaskCount: number;
  totalTaskCount: number;
  nextReason: string | null;
  ineligibleReasons: { taskId: string; title: string; missingTitles: string[] }[];
};

type SoloRunSummary = {
  id: string;
  templateId: string;
  templateTitle: string;
  companyName: string;
  subjects: CpaSubject[];
  stage: "active" | "ended";
  balance: number;
  initialBalance: number;
  businessDay: number;
  completedCount: number;
  endingTitle: string | null;
  updatedAt: string;
};

type CaseAttachmentView = {
  id: string;
  code: string;
  title: string;
  kind: string;
  businessDay: number;
  summary: string;
  fields: Record<string, string>;
  visibleRoles: CaseRoleId[];
  requiresHandoverTo?: CaseRoleId[];
};

type CaseChannelView = {
  id: string;
  title: string;
  kind: "group" | "dm";
  description: string;
  memberNpcIds: string[];
  visibleRoles: CaseRoleId[];
};

type CasePersonaView = {
  id: string;
  name: string;
  title: string;
  department: string;
  avatarSeed: string;
  knownFactSummary: string;
};

type SoloRunDetail = {
  id: string;
  templateId: string;
  templateTitle: string;
  companyName: string;
  ruleVersion: string;
  subjects: CpaSubject[];
  roleId: CaseRoleId;
  roleLabel: string;
  stage: "active" | "ended";
  businessDay: number;
  dayLabel: string;
  maxDay: number;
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
  channels: CaseChannelView[];
  personas: CasePersonaView[];
  attachments: CaseAttachmentView[];
  allAttachmentCount: number;
  riskLevel: RiskLevel;
  riskAmount: number;
  currentTask: {
    id: string;
    taskNo: number;
    title: string;
    subject: CpaSubject;
    subjects: CpaSubject[];
    riskLevel: RiskLevel;
    riskAmount: number;
    answerMode: "journal" | "judgment" | "hybrid";
    reportScope: string;
    description: string;
    minDayToSubmit: number;
    requiredEvidenceIds: string[];
    requiredKnowledgeTitles: string[];
    outOfCurrentScope: boolean;
    missingKnowledgeTitles: string[];
  } | null;
  draft: CaseSubmissionDraft | null;
  ledger: SettlementReceipt[];
  ending: EndingRecord | null;
  ruleBasis: string[];
};

type SharedCompanyCatalog = {
  caseId: string;
  version: string;
  companyName: string;
  title: string;
  summary: string;
  timePoints: {
    id: "2026-12-31" | "2027-01-08-base" | "2027-01-08-variant";
    label: string;
    visibleAttachmentIds: string[];
    note: string;
  }[];
  attachments: {
    id: string;
    title: string;
    date: string;
    content: string;
  }[];
  desks: {
    subject: CpaSubject;
    deskName: string;
    prompt: string;
    outputGuide: string;
  }[];
  saved: {
    caseId: string;
    version: string;
    timePoint: "2026-12-31" | "2027-01-08-base" | "2027-01-08-variant";
    desks: Partial<Record<CpaSubject, { knownSummary: string; pendingItems: string[]; citedEvidenceIds: string[]; updatedAt: string }>>;
    handovers: { fromDesk: CpaSubject; toDesk: CpaSubject; evidenceIds: string[]; note: string; at: string }[];
    updatedAt: string;
  };
};

type CatalogResponse = {
  subjects: Record<CpaSubject, string>;
  knowledgeCatalog: KnowledgeNode[];
  progress: KnowledgeProgress;
  sharedCompany: SharedCompanyCatalog;
  templates: CatalogTemplate[];
  soloRuns: SoloRunSummary[];
};

type OnlineRoomSeat = {
  seatIndex: number;
  roleId: CaseRoleId;
  roleLabel: string;
  userId: string | null;
  publicId: string | null;
  displayName: string | null;
  avatarSeed: string | null;
  state: "empty" | "reserved" | "ready" | "active" | "disconnected" | "left";
  ready: boolean;
  originKind: "lobby" | "queue";
  reservedUntil: string | null;
  holdUntil: string | null;
  isMe: boolean;
};

type OnlineRoomView = {
  id: string;
  hostUserId: string;
  templateId: string;
  templateTitle: string;
  companyName: string;
  capacity: 2 | 4;
  subjects: CpaSubject[];
  riskLevel: RiskLevel;
  stage: string;
  configVersion: number;
  matchId: string | null;
  seatedCount: number;
  emptyCount: number;
  waitSeconds: number;
  longWaitReached: boolean;
  isHost: boolean;
  seats: OnlineRoomSeat[];
};

type OnlineQueueView = {
  id: string;
  capacity: 2 | 4;
  subjects: CpaSubject[];
  templateId: string | null;
  riskLevel: RiskLevel;
  status: "waiting" | "matched";
  matchedRoomId: string | null;
  matchedSeatIndex: number | null;
  reservedUntil: string | null;
  enqueuedAt: string;
  waitSeconds: number;
};

type OnlineStateResponse = {
  room: OnlineRoomView | null;
  queue: OnlineQueueView | null;
  reconnectableMatchId: string | null;
  activeMatchId: string | null;
};

type OnlineMatchSnapshot = {
  matchId: string;
  roomId: string;
  templateId: string;
  templateTitle: string;
  companyName: string;
  ruleVersion: string;
  stage: "active" | "ended" | "aborted";
  businessDay: number;
  dayLabel: string;
  maxDay: number;
  balance: number;
  initialBalance: number;
  riskLevel: RiskLevel;
  riskAmount: number;
  eventSeq: number;
  myRole: CaseRoleId;
  myRoleLabel: string;
  mySeatState: string;
  canSubmitDraft: boolean;
  canReviewConfirm: boolean;
  canHandoverEvidence: boolean;
  mutedUserIds: string[];
  room: OnlineRoomView | null;
  channels: CaseChannelView[];
  personas: CasePersonaView[];
  attachments: CaseAttachmentView[];
  handoverGrants: { attachmentId: string; fromRoleId: CaseRoleId; targetRoleId?: CaseRoleId; grantedAt: string }[];
  messages: CaseMessage[];
  currentTask: {
    id: string;
    taskNo: number;
    title: string;
    subject: CpaSubject;
    answerMode: "journal" | "judgment" | "hybrid";
    reportScope: string;
    description: string;
    minDayToSubmit: number;
    requiredEvidenceIds: string[];
  };
  draftState: {
    draft: CaseSubmissionDraft;
    submittedForReview: boolean;
    reviewStatus: "editing" | "pending_review" | "returned" | "disputed" | "settled";
    reviewNote?: string;
    authorRoleLabel: string;
  } | null;
  ledger: SettlementReceipt[];
  ending: EndingRecord | null;
  myPersonalActions: { step: string; taskId: string; at: string; detail: string }[];
};

type PerspectiveView = {
  npc: { id: string; name: string; title: string; department: string; knownFactSummary: string };
  visibleChannels: CaseChannelView[];
  visibleMessages: CaseMessage[];
  hiddenMessageCount: number;
};

const ALL_SUBJECTS: CpaSubject[] = ["accounting", "audit", "fm", "tax", "econ_law", "strategy"];

const RISK_LABEL: Record<RiskLevel, string> = {
  basic: "基础单（风险 4 点）",
  standard: "普通单（风险 8 点）",
  comprehensive: "综合大单（风险 12 点）",
};

function makeEmptyDraft(taskId: string, cited: string[] = []): CaseSubmissionDraft {
  return {
    taskId,
    entries: [{ date: "2026-04-06", direction: "debit", account: "", amount: 0 }],
    judgmentSummary: "",
    recommendedAction: "",
    reportTarget: "",
    pendingItems: [],
    citedEvidenceIds: [...cited],
    uncertainClaim: false,
  };
}

function BalanceCurveChart({ curve }: { curve: { step: number; label: string; balance: number }[] }) {
  if (!curve.length) return null;
  const maxVal = Math.max(24, ...curve.map((c) => c.balance));
  const minVal = Math.min(0, ...curve.map((c) => c.balance));
  const span = Math.max(1, maxVal - minVal);
  const w = 540;
  const h = 110;
  const padX = 24;
  const padY = 14;
  const pts = curve.map((c, idx) => {
    const x = curve.length === 1 ? w / 2 : padX + (idx / (curve.length - 1)) * (w - padX * 2);
    const y = padY + ((maxVal - c.balance) / span) * (h - padY * 2);
    return { ...c, x, y };
  });
  const zeroY = padY + ((maxVal - 0) / span) * (h - padY * 2);
  const poly = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  return (
    <div className="casesim-section-box">
      <div className="casesim-panel-head">
        <strong>公司经营资金曲线（初始 24 点 · 0 点破产线）</strong>
        <span className="casesim-muted casesim-mono">最终余额：{curve[curve.length - 1]?.balance} 点</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: 112 }} role="img" aria-label="公司经营资金变化曲线">
        <line x1={padX} y1={zeroY} x2={w - padX} y2={zeroY} stroke="rgba(244,108,108,0.45)" strokeDasharray="4 4" />
        <polyline fill="none" stroke="#ffa379" strokeWidth="2.4" points={poly} />
        {pts.map((p) => (
          <g key={p.step}>
            <circle cx={p.x} cy={p.y} r="4.2" fill={p.balance <= 0 ? "#f46c6c" : "#a9dce0"} />
            <text x={p.x} y={Math.max(11, p.y - 8)} textAnchor="middle" fill="#dce7ef" fontSize="10.5">
              {p.balance}
            </text>
          </g>
        ))}
      </svg>
      <div className="casesim-chip-row">
        {curve.map((c) => (
          <span key={c.step} className="casesim-chip casesim-mono" style={{ cursor: "default" }}>
            {c.label}: {c.balance}
          </span>
        ))}
      </div>
    </div>
  );
}

export default function CaseSimulation() {
  const workspace = useContext(WorkspaceContext);
  const [mode, setMode] = useState<"solo" | "online" | "shared">("solo");
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  // === 单人经营状态（#14/#15/#16） ===
  const [selectedSubjects, setSelectedSubjects] = useState<CpaSubject[]>([...ALL_SUBJECTS]);
  const [showProgressEditor, setShowProgressEditor] = useState(false);
  const [activeRun, setActiveRun] = useState<SoloRunDetail | null>(null);
  const [activeChannelId, setActiveChannelId] = useState<string>("");
  const [composerText, setComposerText] = useState("");
  const [mentionIds, setMentionIds] = useState<string[]>([]);
  const [replyToId, setReplyToId] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState<CaseSubmissionDraft>(makeEmptyDraft(""));
  const [pendingItemInput, setPendingItemInput] = useState("");
  const [perspective, setPerspective] = useState<PerspectiveView | null>(null);

  // === #01 六科共办一家公司状态 ===
  const [sharedTimePoint, setSharedTimePoint] = useState<"2026-12-31" | "2027-01-08-base" | "2027-01-08-variant">("2026-12-31");
  const [sharedDesk, setSharedDesk] = useState<CpaSubject>("accounting");
  const [sharedKnownSummary, setSharedKnownSummary] = useState("");
  const [sharedPendingText, setSharedPendingText] = useState("");
  const [sharedCitedIds, setSharedCitedIds] = useState<string[]>([]);
  const [sharedHandoverTo, setSharedHandoverTo] = useState<CpaSubject | "">("");
  const [sharedHandoverNote, setSharedHandoverNote] = useState("");

  // === #17 联机协作状态 ===
  const [onlineState, setOnlineState] = useState<OnlineStateResponse | null>(null);
  const [onlineNeedLogin, setOnlineNeedLogin] = useState(false);
  const [onlineError, setOnlineError] = useState<string | null>(null);
  const [onlineMatch, setOnlineMatch] = useState<OnlineMatchSnapshot | null>(null);
  const [onlineChannelId, setOnlineChannelId] = useState("");
  const [onlineComposer, setOnlineComposer] = useState("");
  const [onlineDraft, setOnlineDraft] = useState<CaseSubmissionDraft>(makeEmptyDraft(""));
  const [reviewNote, setReviewNote] = useState("");
  const [matchForm, setMatchForm] = useState<{
    templateId: string;
    capacity: 2 | 4;
    riskLevel: RiskLevel;
    subjects: CpaSubject[];
  }>({
    templateId: "acct-reimbursement-480",
    capacity: 2,
    riskLevel: "basic",
    subjects: ["accounting"],
  });
  const [friendsForInvite, setFriendsForInvite] = useState<SocialOverview["friends"]>([]);
  const [reportTarget, setReportTarget] = useState<{ userId: string; displayName: string } | null>(null);
  const [reportCategory, setReportCategory] = useState<"harassment" | "cheating" | "griefing">("harassment");
  const [reportDetail, setReportDetail] = useState("");
  const [reportReceipt, setReportReceipt] = useState<string | null>(null);

  // === Native <dialog> 引用（遵循 modern-web-guidance） ===
  const attachmentDialogRef = useRef<HTMLDialogElement>(null);
  const [previewAttachment, setPreviewAttachment] = useState<{
    code: string;
    title: string;
    summary: string;
    fields: Record<string, string>;
  } | null>(null);
  const inviteDialogRef = useRef<HTMLDialogElement>(null);
  const reportDialogRef = useRef<HTMLDialogElement>(null);
  const soloDraftTaskRef = useRef<string>("");
  const onlineDraftTaskRef = useRef<string>("");

  const setToastRef = useRef(workspace?.setToast);
  setToastRef.current = workspace?.setToast;

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<CatalogResponse>("/case-sim/catalog");
      setCatalog(data);
      const savedTp = data.sharedCompany.saved.timePoint;
      setSharedTimePoint(savedTp);
    } catch (e: any) {
      setToastRef.current?.(e?.message ?? "读取情景模拟目录失败");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadOnlineState = useCallback(async () => {
    setOnlineNeedLogin(false);
    setOnlineError(null);
    try {
      const st = await api<OnlineStateResponse>("/case-sim/online/state");
      setOnlineState(st);
      const mid = st.activeMatchId ?? st.reconnectableMatchId ?? st.room?.matchId ?? null;
      if (mid) {
        const snap = await api<OnlineMatchSnapshot>(`/case-sim/online/matches/${mid}`);
        setOnlineMatch(snap);
        if (!onlineChannelId && snap.channels[0]) setOnlineChannelId(snap.channels[0].id);
        if (snap.currentTask.id !== onlineDraftTaskRef.current) {
          onlineDraftTaskRef.current = snap.currentTask.id;
          setOnlineDraft(snap.draftState?.draft ?? makeEmptyDraft(snap.currentTask.id, snap.attachments.map((a) => a.id)));
        }
      } else {
        setOnlineMatch(null);
      }
    } catch (e: any) {
      if (e?.status === 401 || e?.code === "ACCOUNT_LOGIN_REQUIRED") {
        setOnlineNeedLogin(true);
      } else {
        setOnlineError(e?.message ?? "联机服务暂未连接");
      }
    }
  }, [onlineChannelId]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    if (mode !== "online") return;
    void loadOnlineState();
    const timer = window.setInterval(() => {
      void loadOnlineState();
    }, 2800);
    return () => window.clearInterval(timer);
  }, [mode, loadOnlineState]);

  // 同步 #01 选定学科桌已存内容
  useEffect(() => {
    if (!catalog) return;
    const savedDesk = catalog.sharedCompany.saved.desks[sharedDesk];
    const deskMeta = catalog.sharedCompany.desks.find((d) => d.subject === sharedDesk);
    setSharedKnownSummary(savedDesk?.knownSummary ?? "");
    setSharedPendingText((savedDesk?.pendingItems ?? (deskMeta ? [deskMeta.outputGuide] : [])).join("\n"));
    setSharedCitedIds(savedDesk?.citedEvidenceIds ?? []);
  }, [catalog, sharedDesk]);

  // 同步单人任务切换时的作答草稿
  useEffect(() => {
    if (!activeRun?.currentTask) return;
    const tid = activeRun.currentTask.id;
    if (soloDraftTaskRef.current !== tid) {
      soloDraftTaskRef.current = tid;
      setDraft(activeRun.draft ?? makeEmptyDraft(tid, activeRun.collectedEvidenceIds));
    }
    if (!activeChannelId && activeRun.channels[0]) {
      setActiveChannelId(activeRun.channels[0].id);
    }
  }, [activeRun, activeChannelId]);

  function openAttachmentPreview(att: { code: string; title: string; summary: string; fields: Record<string, string> }) {
    setPreviewAttachment(att);
    attachmentDialogRef.current?.showModal();
  }

  function toggleSubject(sub: CpaSubject) {
    setSelectedSubjects((prev) =>
      prev.includes(sub) ? (prev.length > 1 ? prev.filter((s) => s !== sub) : prev) : [...prev, sub],
    );
  }

  async function toggleKnowledgeNode(nodeId: string) {
    if (!catalog) return;
    const cur = new Set(catalog.progress.learnedIds);
    if (cur.has(nodeId)) cur.delete(nodeId);
    else cur.add(nodeId);
    setBusy(true);
    try {
      await api("/case-sim/progress", "PUT", {
        examSystem: "CN_CPA",
        examYear: catalog.progress.examYear,
        learnedIds: [...cur],
        mastery: catalog.progress.mastery,
      });
      await loadCatalog();
      if (activeRun) {
        const refreshed = await api<{ run: SoloRunDetail }>(`/case-sim/solo/runs/${activeRun.id}`);
        setActiveRun(refreshed.run);
      }
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "更新学习进度失败");
    } finally {
      setBusy(false);
    }
  }

  async function startSoloRun(templateId: string, subjectsOverride?: CpaSubject[], fromSharedCompany = false) {
    const tpl = catalog?.templates.find((t) => t.id === templateId);
    const chosenSubjects = subjectsOverride ?? (tpl ? selectedSubjects.filter((s) => tpl.subjects.includes(s)) : selectedSubjects);
    const finalSubjects = chosenSubjects.length > 0 ? chosenSubjects : tpl?.subjects ?? ["accounting"];
    setBusy(true);
    try {
      const res = await api<{ run: SoloRunDetail }>("/case-sim/solo/runs", "POST", {
        templateId,
        subjects: finalSubjects,
        fromSharedCompany,
      });
      soloDraftTaskRef.current = "";
      setPerspective(null);
      setActiveChannelId(res.run.channels[0]?.id ?? "");
      setActiveRun(res.run);
      setMode("solo");
      await loadCatalog();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "启动单人经营模拟失败");
    } finally {
      setBusy(false);
    }
  }

  async function openSavedRun(runId: string) {
    setBusy(true);
    try {
      const res = await api<{ run: SoloRunDetail }>(`/case-sim/solo/runs/${runId}`);
      soloDraftTaskRef.current = "";
      setPerspective(null);
      setActiveChannelId(res.run.channels[0]?.id ?? "");
      setActiveRun(res.run);
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "读取存档失败");
    } finally {
      setBusy(false);
    }
  }

  async function sendSoloMessage() {
    if (!activeRun || !composerText.trim() || busy) return;
    setBusy(true);
    try {
      const res = await api<{ run: SoloRunDetail }>(`/case-sim/solo/runs/${activeRun.id}/messages`, "POST", {
        operationId: crypto.randomUUID(),
        channelId: activeChannelId || activeRun.channels[0].id,
        text: composerText.trim(),
        mentionIds,
        replyToMessageId: replyToId,
        shareAttachmentIds: [],
      });
      setActiveRun(res.run);
      setComposerText("");
      setMentionIds([]);
      setReplyToId(undefined);
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "发送消息失败");
    } finally {
      setBusy(false);
    }
  }

  async function collectSoloEvidence(attachmentId: string) {
    if (!activeRun) return;
    setBusy(true);
    try {
      const res = await api<{ run: SoloRunDetail }>(`/case-sim/solo/runs/${activeRun.id}/collect`, "POST", { attachmentId });
      setActiveRun(res.run);
      setDraft((prev) =>
        prev.citedEvidenceIds.includes(attachmentId)
          ? prev
          : { ...prev, citedEvidenceIds: [...prev.citedEvidenceIds, attachmentId] },
      );
      workspace?.setToast("已收入本案卷宗，交单时可引用为依据");
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "收入卷宗失败");
    } finally {
      setBusy(false);
    }
  }

  async function advanceSoloDay() {
    if (!activeRun) return;
    setBusy(true);
    try {
      const res = await api<{ run: SoloRunDetail; advanced: boolean }>(`/case-sim/solo/runs/${activeRun.id}/advance-day`, "POST", {});
      setActiveRun(res.run);
      workspace?.setToast(res.advanced ? `已推进至：${res.run.dayLabel}` : "当前已是该笔业务的最后业务日");
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "推进业务日失败");
    } finally {
      setBusy(false);
    }
  }

  async function saveSoloDraft() {
    if (!activeRun?.currentTask) return;
    const cleanedEntries = draft.entries.filter((r) => r.account.trim() && Number(r.amount) > 0);
    setBusy(true);
    try {
      const res = await api<{ run: SoloRunDetail }>(`/case-sim/solo/runs/${activeRun.id}/draft`, "PUT", {
        ...draft,
        taskId: activeRun.currentTask.id,
        entries: cleanedEntries,
      });
      setActiveRun(res.run);
      workspace?.setToast("草稿已保存至本机");
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "保存草稿失败");
    } finally {
      setBusy(false);
    }
  }

  async function submitSoloTask() {
    if (!activeRun?.currentTask || busy) return;
    const cleanedEntries = draft.entries.filter((r) => r.account.trim() && Number(r.amount) > 0);
    setBusy(true);
    try {
      const res = await api<{ receipt: SettlementReceipt; run: SoloRunDetail }>(`/case-sim/solo/runs/${activeRun.id}/submit`, "POST", {
        operationId: crypto.randomUUID(),
        taskId: activeRun.currentTask.id,
        draft: { ...draft, taskId: activeRun.currentTask.id, entries: cleanedEntries },
      });
      setActiveRun(res.run);
      await loadCatalog();
      const sign = res.receipt.delta >= 0 ? `+${res.receipt.delta}` : `${res.receipt.delta}`;
      workspace?.setToast(
        res.receipt.bankruptTriggered
          ? `结算 ${res.receipt.scorePoints}/4 分（${sign} 点），资金触及破产线！`
          : `结算完成：${res.receipt.scorePoints}/4 分，资金变动 ${sign} 点（余额 ${res.receipt.balanceAfter}）`,
      );
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "交单结算失败");
    } finally {
      setBusy(false);
    }
  }

  async function swapSoloTask() {
    if (!activeRun) return;
    setBusy(true);
    try {
      const res = await api<{ swapped: boolean; message?: string; run: SoloRunDetail }>(
        `/case-sim/solo/runs/${activeRun.id}/swap-task`,
        "POST",
        { operationId: crypto.randomUUID(), reason: "学习进度已调整，无损更换同范围新单" },
      );
      setActiveRun(res.run);
      workspace?.setToast(res.swapped ? "已按最新已学范围无损换单（不扣资金）" : res.message ?? "暂无其他未练变式");
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "无损换单失败");
    } finally {
      setBusy(false);
    }
  }

  async function closeSoloCompany() {
    if (!activeRun) return;
    if (!window.confirm("确认体面收工并生成本局经营复盘？将保留当前余额与所有学习进度，不会伪造破产。")) return;
    setBusy(true);
    try {
      const res = await api<{ run: SoloRunDetail }>(`/case-sim/solo/runs/${activeRun.id}/close-company`, "POST", {});
      setActiveRun(res.run);
      await loadCatalog();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "收工失败");
    } finally {
      setBusy(false);
    }
  }

  async function loadPerspective(npcId: string) {
    if (!activeRun) return;
    setBusy(true);
    try {
      const res = await api<PerspectiveView>(`/case-sim/solo/runs/${activeRun.id}/perspective/${npcId}`);
      setPerspective(res);
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "切换视角失败");
    } finally {
      setBusy(false);
    }
  }

  // === #01 六科共办保存与交接 ===
  async function saveSharedDesk() {
    setBusy(true);
    try {
      const pendingItems = sharedPendingText
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      await api("/case-sim/shared-company/desk", "POST", {
        desk: sharedDesk,
        knownSummary: sharedKnownSummary,
        pendingItems,
        citedEvidenceIds: sharedCitedIds,
        handoverToDesk: sharedHandoverTo || undefined,
        handoverNote: sharedHandoverNote.trim() || undefined,
        timePoint: sharedTimePoint,
      });
      setSharedHandoverTo("");
      setSharedHandoverNote("");
      await loadCatalog();
      workspace?.setToast("已保存该学科工作台记录与交接状态");
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "保存失败");
    } finally {
      setBusy(false);
    }
  }

  // === #17 联机操作 ===
  async function enqueueQuickMatch() {
    if (!catalog) return;
    setBusy(true);
    try {
      await api("/case-sim/online/queue/enqueue", "POST", {
        capacity: matchForm.capacity,
        subjects: matchForm.subjects,
        templateId: matchForm.templateId || undefined,
        riskLevel: matchForm.riskLevel,
        learnedKnowledge: catalog.progress.learnedIds,
        operationId: crypto.randomUUID(),
      });
      workspace?.setToast("已加入快速匹配队列，仅匹配真实学习者");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "加入匹配失败");
    } finally {
      setBusy(false);
    }
  }

  async function cancelQuickMatch() {
    setBusy(true);
    try {
      await api("/case-sim/online/queue/cancel", "POST", {});
      workspace?.setToast("已取消快速匹配");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "取消匹配失败");
    } finally {
      setBusy(false);
    }
  }

  async function confirmMatchSeat(roomId: string, accept: boolean) {
    setBusy(true);
    try {
      await api("/case-sim/online/queue/confirm", "POST", {
        roomId,
        accept,
        operationId: crypto.randomUUID(),
      });
      workspace?.setToast(accept ? "已确认入座，等待全员就绪后锁席开局" : "已拒绝本次匹配并释放席位");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "确认席位失败");
    } finally {
      setBusy(false);
    }
  }

  async function createOnlineRoom() {
    if (!catalog) return;
    setBusy(true);
    try {
      await api("/case-sim/online/rooms", "POST", {
        templateId: matchForm.templateId,
        capacity: matchForm.capacity,
        subjects: matchForm.subjects,
        riskLevel: matchForm.riskLevel,
        learnedKnowledge: catalog.progress.learnedIds,
      });
      workspace?.setToast("房间已创建，可邀请好友或直接启动空位自动补真人");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "创建房间失败");
    } finally {
      setBusy(false);
    }
  }

  async function openInviteDialog() {
    try {
      const ov = await api<SocialOverview>("/friends/overview");
      setFriendsForInvite(ov.friends);
      inviteDialogRef.current?.showModal();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "读取好友列表失败");
    }
  }

  async function inviteFriendToRoom(targetUserId: string, name: string) {
    if (!onlineState?.room) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/rooms/${onlineState.room.id}/invites`, "POST", {
        targetUserId,
        expectedConfigVersion: onlineState.room.configVersion,
        operationId: crypto.randomUUID(),
      });
      workspace?.setToast(`已邀请好友 ${name}（5 分钟有效，不预先占席）`);
      inviteDialogRef.current?.close();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "发送邀请失败");
    } finally {
      setBusy(false);
    }
  }

  async function toggleRoomReady(ready: boolean, roleId?: CaseRoleId) {
    if (!onlineState?.room || !catalog) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/rooms/${onlineState.room.id}/ready`, "POST", {
        expectedConfigVersion: onlineState.room.configVersion,
        ready,
        roleId,
        learnedKnowledge: catalog.progress.learnedIds,
      });
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "更新准备状态失败");
    } finally {
      setBusy(false);
    }
  }

  async function startOnlineRoom() {
    if (!onlineState?.room) return;
    setBusy(true);
    try {
      const res = await api<{ started: boolean }>(`/case-sim/online/rooms/${onlineState.room.id}/start`, "POST", {
        expectedConfigVersion: onlineState.room.configVersion,
        operationId: crypto.randomUUID(),
      });
      workspace?.setToast(res.started ? "全员已锁席开局！" : "已开启空位自动补真人匹配（仅补真实学习者）");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "开始房间失败");
    } finally {
      setBusy(false);
    }
  }

  async function stopRoomBackfill() {
    if (!onlineState?.room) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/rooms/${onlineState.room.id}/stop-backfill`, "POST", {});
      workspace?.setToast("已停止补位并返回大厅，原班成员保留，队列候选保留等待时长");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "停止补位失败");
    } finally {
      setBusy(false);
    }
  }

  async function leaveOnlineRoom() {
    if (!onlineState?.room) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/rooms/${onlineState.room.id}/leave`, "POST", {});
      workspace?.setToast("已离开房间");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "离开房间失败");
    } finally {
      setBusy(false);
    }
  }

  async function kickOnlineMember(targetUserId: string, name: string) {
    if (!onlineState?.room) return;
    const reason = window.prompt(`请填写移出「${name}」的原因（本轮不会再自动补回该房）：`, "岗位或学习范围调整");
    if (!reason?.trim()) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/rooms/${onlineState.room.id}/kick`, "POST", { targetUserId, reason: reason.trim() });
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "移出失败");
    } finally {
      setBusy(false);
    }
  }

  async function transferOnlineHost(targetUserId: string, name: string) {
    if (!onlineState?.room) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/rooms/${onlineState.room.id}/transfer-host`, "POST", { targetUserId });
      workspace?.setToast(`已将房主转交给 ${name}`);
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "转交房主失败");
    } finally {
      setBusy(false);
    }
  }

  async function sendOnlineMessage() {
    if (!onlineMatch || !onlineComposer.trim() || busy) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/matches/${onlineMatch.matchId}/messages`, "POST", {
        operationId: crypto.randomUUID(),
        channelId: onlineChannelId || onlineMatch.channels[0].id,
        text: onlineComposer.trim(),
        mentionIds: [],
        shareAttachmentIds: [],
      });
      setOnlineComposer("");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "发送失败");
    } finally {
      setBusy(false);
    }
  }

  async function handoverOnlineEvidence(attachmentId: string) {
    if (!onlineMatch) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/matches/${onlineMatch.matchId}/handover`, "POST", {
        operationId: crypto.randomUUID(),
        attachmentId,
        channelId: onlineChannelId || onlineMatch.channels[0].id,
        note: "核验完毕，正式授权交接原件",
      });
      workspace?.setToast("原件已授权交接给下游制单/复核岗");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "交接原件失败");
    } finally {
      setBusy(false);
    }
  }

  async function submitOnlineDraft() {
    if (!onlineMatch) return;
    const cleanedEntries = onlineDraft.entries.filter((r) => r.account.trim() && Number(r.amount) > 0);
    setBusy(true);
    try {
      await api(`/case-sim/online/matches/${onlineMatch.matchId}/submit`, "POST", {
        operationId: crypto.randomUUID(),
        taskId: onlineMatch.currentTask.id,
        draft: { ...onlineDraft, taskId: onlineMatch.currentTask.id, entries: cleanedEntries },
      });
      workspace?.setToast("已提交至复核岗等待确认（复核确认前不扣公司资金）");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "提交复核失败");
    } finally {
      setBusy(false);
    }
  }

  async function confirmOnlineReview(decision: "approve" | "return_for_fix" | "flag_dispute") {
    if (!onlineMatch) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/matches/${onlineMatch.matchId}/review`, "POST", {
        operationId: crypto.randomUUID(),
        taskId: onlineMatch.currentTask.id,
        decision,
        note: reviewNote.trim(),
      });
      setReviewNote("");
      workspace?.setToast(
        decision === "approve"
          ? "已复核确认并完成团队权威结算"
          : decision === "return_for_fix"
            ? "已退回制单岗修改，未扣款"
            : "已标记争议，暂缓扣款",
      );
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "复核操作失败");
    } finally {
      setBusy(false);
    }
  }

  async function toggleMuteTeammate(targetUserId: string, currentlyMuted: boolean) {
    if (!onlineMatch) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/matches/${onlineMatch.matchId}/mute`, "POST", {
        targetUserId,
        muted: !currentlyMuted,
      });
      workspace?.setToast(!currentlyMuted ? "已在当前对局内静音该成员（不影响业务消息）" : "已取消静音");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "操作静音失败");
    } finally {
      setBusy(false);
    }
  }

  function openReportDialog(userId: string, displayName: string) {
    setReportTarget({ userId, displayName });
    setReportDetail("");
    setReportReceipt(null);
    reportDialogRef.current?.showModal();
  }

  async function submitReport() {
    if (!reportTarget || !onlineMatch) return;
    setBusy(true);
    try {
      const evidenceExcerpt = onlineMatch.messages
        .filter((m) => m.senderId === reportTarget.userId)
        .slice(-5)
        .map((m) => `[#${m.seq}] ${m.senderName}: ${m.text}`)
        .join("\n")
        .slice(0, 1800);
      const res = await api<{ id: string }>("/friends/reports", "POST", {
        targetUserId: reportTarget.userId,
        matchId: onlineMatch.matchId,
        category: reportCategory,
        note: reportDetail.trim(),
        evidenceExcerpt: evidenceExcerpt || undefined,
        operationId: crypto.randomUUID(),
      });
      setReportReceipt(res.id);
      workspace?.setToast(`举报已提交，回执编号：${res.id}`);
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "提交举报失败");
    } finally {
      setBusy(false);
    }
  }

  async function reconnectOnlineMatch(matchId: string) {
    setBusy(true);
    try {
      await api(`/case-sim/online/matches/${matchId}/reconnect`, "POST", {});
      workspace?.setToast("已连回原席位并补齐断线期间增量事件");
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "重连失败");
    } finally {
      setBusy(false);
    }
  }

  async function leaveOnlineMatch() {
    if (!onlineMatch) return;
    if (!window.confirm("确认离开当前联机对局？若剩余在线人数不足 2 人，系统将安全中止未结业务并保留已结记录。")) return;
    setBusy(true);
    try {
      await api(`/case-sim/online/matches/${onlineMatch.matchId}/leave`, "POST", {});
      setOnlineMatch(null);
      await loadOnlineState();
    } catch (e: any) {
      workspace?.setToast(e?.message ?? "离开对局失败");
    } finally {
      setBusy(false);
    }
  }

  // 计算单人分录借贷合计
  const soloTotals = useMemo(() => {
    let debit = 0;
    let credit = 0;
    for (const row of draft.entries) {
      const amt = Number(row.amount) || 0;
      if (row.direction === "debit") debit += amt;
      else credit += amt;
    }
    return { debit, credit, balanced: Math.abs(debit - credit) < 0.01 && debit > 0 };
  }, [draft.entries]);

  const onlineTotals = useMemo(() => {
    let debit = 0;
    let credit = 0;
    for (const row of onlineDraft.entries) {
      const amt = Number(row.amount) || 0;
      if (row.direction === "debit") debit += amt;
      else credit += amt;
    }
    return { debit, credit, balanced: Math.abs(debit - credit) < 0.01 && debit > 0 };
  }, [onlineDraft.entries]);

  function updateEntryRow(
    setter: React.Dispatch<React.SetStateAction<CaseSubmissionDraft>>,
    idx: number,
    patch: Partial<JournalLine>,
  ) {
    setter((prev) => ({
      ...prev,
      entries: prev.entries.map((row, i) => (i === idx ? { ...row, ...patch } : row)),
    }));
  }

  function addEntryRow(setter: React.Dispatch<React.SetStateAction<CaseSubmissionDraft>>) {
    setter((prev) => ({
      ...prev,
      entries: [
        ...prev.entries,
        {
          date: prev.entries[prev.entries.length - 1]?.date ?? "2026-04-06",
          direction: prev.entries.length % 2 === 0 ? "debit" : "credit",
          account: "",
          amount: 0,
        },
      ],
    }));
  }

  function removeEntryRow(setter: React.Dispatch<React.SetStateAction<CaseSubmissionDraft>>, idx: number) {
    setter((prev) => ({
      ...prev,
      entries: prev.entries.length > 1 ? prev.entries.filter((_, i) => i !== idx) : prev.entries,
    }));
  }

  if (loading && !catalog) {
    return (
      <section className="casesim-page">
        <div className="casesim-panel">正在载入案例模拟与学习进度引擎…</div>
      </section>
    );
  }

  const subjectLabels = catalog?.subjects ?? {
    accounting: "会计",
    audit: "审计",
    fm: "财管",
    tax: "税法",
    econ_law: "经济法",
    strategy: "战略",
  };

  const soloVisibleMessages = activeRun
    ? activeRun.messages.filter((m) => m.channelId === (activeChannelId || activeRun.channels[0]?.id))
    : [];

  const onlineVisibleMessages = onlineMatch
    ? onlineMatch.messages.filter((m) => m.channelId === (onlineChannelId || onlineMatch.channels[0]?.id))
    : [];

  const multiplayerTemplates = (catalog?.templates ?? []).filter(
    (t) => t.supportedCapacities.includes(2) || t.supportedCapacities.includes(4),
  );

  return (
    <section className="casesim-page" aria-label="案例模拟与公司经营">
      <header className="casesim-header">
        <div>
          <h1>企业案例情景模拟</h1>
          <p>按已学进度动态派单 · 仿工作群沉浸取证 · 24 点经营资金结算 · 支持单人离线与好友联机</p>
        </div>
        <div className="casesim-mode-tabs" role="tablist" aria-label="情景模拟模式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "solo"}
            onClick={() => setMode("solo")}
          >
            <Briefcase size={15} /> 单人经营与角色扮演
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "online"}
            onClick={() => setMode("online")}
          >
            <Users size={15} /> 联机协作与房间
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "shared"}
            onClick={() => setMode("shared")}
          >
            <Building2 size={15} /> 六科共办一家公司
          </button>
        </div>
      </header>

      {/* =====================================================================
          TAB 1: 单人经营与角色扮演（#14 + #15 + #16）
          ===================================================================== */}
      {mode === "solo" && !activeRun && catalog && (
        <>
          <section className="casesim-panel">
            <div className="casesim-panel-head">
              <div>
                <h2>动态学习进度与派单闸门</h2>
                <span className="casesim-muted">
                  已学知识点：{catalog.progress.learnedIds.length} / {catalog.knowledgeCatalog.length}（系统只派发当前已学范围内的实务单据，不超纲；做错只调熟练度，不回退已学记录）
                </span>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setSelectedSubjects([...ALL_SUBJECTS])}
                >
                  六科全选
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setShowProgressEditor((v) => !v)}
                >
                  <Layers size={14} /> {showProgressEditor ? "收起细粒度知识点" : "核对 / 修改已学知识点"}
                </button>
              </div>
            </div>

            <div className="casesim-chip-row" aria-label="筛选演练科目">
              {ALL_SUBJECTS.map((sub) => (
                <button
                  key={sub}
                  type="button"
                  className="casesim-chip"
                  data-active={selectedSubjects.includes(sub)}
                  onClick={() => toggleSubject(sub)}
                >
                  {subjectLabels[sub]}
                </button>
              ))}
            </div>

            {showProgressEditor && (
              <div className="casesim-knowledge-grid">
                {catalog.knowledgeCatalog.map((node) => {
                  const checked = catalog.progress.learnedIds.includes(node.id);
                  const mastery = catalog.progress.mastery[node.id];
                  return (
                    <label key={node.id} className="casesim-knowledge-item">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={() => void toggleKnowledgeNode(node.id)}
                      />
                      <div>
                        <strong>{node.title}</strong>
                        <small>
                          {subjectLabels[node.subject]} · {node.chapter}
                          {mastery !== undefined ? ` · 熟练度 ${mastery}%` : ""}
                        </small>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </section>

          <section className="casesim-panel">
            <div className="casesim-panel-head">
              <h2>选择企业实务剧本开局（初始资金 24 点 · 离线可玩）</h2>
              <span className="casesim-muted">单人模式下所有 NPC 由脚本事实驱动，无外部网络依赖</span>
            </div>
            <div className="casesim-template-grid">
              {catalog.templates
                .filter((t) => t.subjects.some((s) => selectedSubjects.includes(s)))
                .map((tpl) => {
                  const eligible = tpl.eligibleTaskCount > 0;
                  return (
                    <article key={tpl.id} className="casesim-template-card" data-eligible={eligible}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                        <div>
                          <h3>{tpl.title}</h3>
                          <div className="casesim-muted">{tpl.companyName} · {tpl.industry} · 约 {tpl.estimatedMinutes} 分钟</div>
                        </div>
                        <span className="casesim-chip casesim-chip-copper" style={{ cursor: "default", alignSelf: "flex-start" }}>
                          {RISK_LABEL[tpl.defaultRiskLevel]}
                        </span>
                      </div>

                      <p style={{ margin: 0, fontSize: 13, color: "#ced9e2", lineHeight: 1.5 }}>{tpl.summary}</p>

                      <div className="casesim-chip-row">
                        {tpl.subjects.map((s) => (
                          <span key={s} className="casesim-chip" style={{ cursor: "default" }}>{subjectLabels[s]}</span>
                        ))}
                        <span className="casesim-chip casesim-mono" style={{ cursor: "default" }}>
                          可派业务 {tpl.eligibleTaskCount}/{tpl.totalTaskCount}
                        </span>
                        <span className="casesim-chip" style={{ cursor: "default" }}>
                          支持 {tpl.supportedCapacities.join(" / ")} 人
                        </span>
                      </div>

                      {eligible && tpl.nextReason ? (
                        <div className="casesim-reason-box">为什么派给我：{tpl.nextReason}</div>
                      ) : (
                        <div className="casesim-reason-box" data-warn="true">
                          已阻止超纲派单：
                          {tpl.ineligibleReasons[0]
                            ? `${tpl.ineligibleReasons[0].title}（尚缺已学知识点：${tpl.ineligibleReasons[0].missingTitles.join("、")}）`
                            : "需先勾选该案例对应已学知识点"}
                        </div>
                      )}

                      <div style={{ display: "flex", gap: 8, marginTop: "auto" }}>
                        <button
                          type="button"
                          className="primary"
                          disabled={busy || !eligible}
                          onClick={() => void startSoloRun(tpl.id)}
                        >
                          <Briefcase size={14} /> 开始单人经营
                        </button>
                        {!eligible && (
                          <button type="button" className="secondary" onClick={() => setShowProgressEditor(true)}>
                            去勾选已学知识点
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
            </div>
          </section>

          {catalog.soloRuns.length > 0 && (
            <section className="casesim-panel">
              <div className="casesim-panel-head">
                <h2>本机公司档案与复盘记录</h2>
                <span className="casesim-muted">保存在当前电脑 study.db，刷新与离线重开均不丢失</span>
              </div>
              <div className="casesim-template-grid">
                {catalog.soloRuns.map((run) => (
                  <article key={run.id} className="casesim-template-card">
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <strong>{run.companyName}</strong>
                      <span
                        className={`casesim-chip ${run.stage === "ended" ? (run.balance <= 0 ? "casesim-chip-danger" : "casesim-chip-ok") : "casesim-chip-copper"}`}
                        style={{ cursor: "default" }}
                      >
                        {run.stage === "ended" ? (run.balance <= 0 ? "已倒闭封存" : "已收官复盘") : "经营中"}
                      </span>
                    </div>
                    <div className="casesim-muted">
                      {run.templateTitle} · 第 {run.businessDay} 日 · 已结 {run.completedCount} 单 · 资金{" "}
                      <span className="casesim-mono">{run.balance}/{run.initialBalance}</span>
                    </div>
                    {run.endingTitle && <div className="casesim-reason-box">{run.endingTitle}</div>}
                    <button type="button" className="secondary" onClick={() => void openSavedRun(run.id)}>
                      {run.stage === "active" ? "继续办理业务" : "查看结局与复盘"}
                    </button>
                  </article>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      {/* === 单人经营进行中 === */}
      {mode === "solo" && activeRun && activeRun.stage === "active" && (
        <>
          <section className="casesim-hud" aria-label="公司经营状态栏">
            <div>
              <strong style={{ fontSize: 16, color: "#f1f6fa" }}>{activeRun.companyName}</strong>
              <div className="casesim-muted">
                {activeRun.templateTitle} · 我的岗位：{activeRun.roleLabel} · {activeRun.dayLabel}
              </div>
            </div>

            <div className="casesim-fund-meter">
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                <span>公司经营资金</span>
                <strong className="casesim-mono" style={{ color: activeRun.balance <= 8 ? "#ff9898" : "#a9dce0" }}>
                  {activeRun.balance} / {activeRun.initialBalance} 点（本单风险 ±{activeRun.riskAmount}）
                </strong>
              </div>
              <div className="casesim-fund-track">
                <div
                  className="casesim-fund-fill"
                  data-low={activeRun.balance <= 8}
                  style={{ width: `${Math.max(0, Math.min(100, (activeRun.balance / activeRun.initialBalance) * 100))}%` }}
                />
              </div>
            </div>

            <div className="casesim-hud-actions">
              {activeRun.businessDay < activeRun.maxDay && (
                <button type="button" className="primary" disabled={busy} onClick={() => void advanceSoloDay()}>
                  <Clock size={14} /> 推进至下一业务日
                </button>
              )}
              <button type="button" className="secondary" disabled={busy} onClick={() => void swapSoloTask()}>
                <ArrowRightLeft size={14} /> 无损换单
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => void closeSoloCompany()}>
                本局收工
              </button>
              <button type="button" className="secondary" onClick={() => setActiveRun(null)}>
                返回大厅
              </button>
            </div>
          </section>

          <div className="casesim-reason-box" data-warn={activeRun.currentTask?.outOfCurrentScope ? "true" : undefined}>
            {activeRun.currentTask?.outOfCurrentScope ? (
              <>
                学习进度已更新：当前单据超出最新已学范围（缺少：{activeRun.currentTask.missingKnowledgeTitles.join("、")}）。你可以点击上方「无损换单」零扣款切换，或继续练习本单。
              </>
            ) : (
              <>为什么派给我：{activeRun.dispatchReason}</>
            )}
          </div>

          <section className="casesim-im-layout">
            {/* 左栏：会话与 NPC 通讯录 */}
            <aside className="casesim-im-sidebar">
              <div className="casesim-pane-title">
                <span>工作群与私聊</span>
                <span className="casesim-muted">{activeRun.channels.length} 个</span>
              </div>
              <div className="casesim-channel-list">
                {activeRun.channels.map((ch) => {
                  const count = activeRun.messages.filter((m) => m.channelId === ch.id).length;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      className="casesim-channel-btn"
                      data-active={(activeChannelId || activeRun.channels[0]?.id) === ch.id}
                      onClick={() => setActiveChannelId(ch.id)}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <strong>{ch.kind === "group" ? "群 · " : "私 · "}{ch.title}</strong>
                        <span className="casesim-mono" style={{ fontSize: 11 }}>{count}</span>
                      </div>
                      <small>{ch.description}</small>
                    </button>
                  );
                })}
              </div>

              <div className="casesim-pane-title">
                <span>相关人员（剧情 NPC）</span>
              </div>
              <div className="casesim-contact-list">
                {activeRun.personas.map((npc) => (
                  <div key={npc.id} className="casesim-contact-row">
                    <span className="casesim-avatar" data-kind="npc">{npc.name[0]}</span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600 }}>{npc.name}</div>
                      <small style={{ color: "#8c9daa", display: "block" }}>剧情 NPC · {npc.title}</small>
                    </div>
                    <button
                      type="button"
                      className="casesim-chip"
                      title={`在聊天框 @${npc.name}`}
                      onClick={() => {
                        setMentionIds((prev) => (prev.includes(npc.id) ? prev : [...prev, npc.id]));
                        setComposerText((prev) => (prev.includes(`@${npc.name}`) ? prev : `@${npc.name} ${prev}`));
                      }}
                    >
                      @问询
                    </button>
                  </div>
                ))}
              </div>
            </aside>

            {/* 中栏：群聊消息流 + 输入区 */}
            <div className="casesim-im-chat">
              <div className="casesim-pane-title">
                <span>
                  <MessageSquare size={14} style={{ verticalAlign: "-2px", marginRight: 6 }} />
                  {activeRun.channels.find((c) => c.id === (activeChannelId || activeRun.channels[0]?.id))?.title ?? "工作群"}
                </span>
                <span className="casesim-muted">{activeRun.dayLabel}</span>
              </div>

              <div className="casesim-msg-stream">
                {soloVisibleMessages.map((msg) => {
                  if (msg.senderKind === "system") {
                    return (
                      <div key={msg.id} className="casesim-msg-row" data-kind="system">
                        <div className="casesim-msg-system">{msg.text}</div>
                      </div>
                    );
                  }
                  const isSelf = msg.senderKind === "human";
                  const quoted = msg.replyToMessageId ? activeRun.messages.find((m) => m.id === msg.replyToMessageId) : undefined;
                  return (
                    <div key={msg.id} className="casesim-msg-row" data-self={isSelf}>
                      <span className="casesim-avatar" data-kind={msg.senderKind}>{msg.senderName[0]}</span>
                      <div className="casesim-msg-body">
                        <div className="casesim-msg-meta">
                          <strong>{msg.senderName}</strong>
                          <span>{msg.senderRole}</span>
                          <button
                            type="button"
                            className="casesim-chip"
                            style={{ padding: "1px 7px", fontSize: 11 }}
                            onClick={() => setReplyToId(msg.id)}
                          >
                            <Reply size={11} /> 引用
                          </button>
                        </div>
                        {quoted && (
                          <div className="casesim-quote-preview">
                            回复 {quoted.senderName}：{quoted.text.slice(0, 60)}
                          </div>
                        )}
                        <div className="casesim-msg-bubble">{msg.text}</div>
                        {msg.attachmentIds.map((aid) => {
                          const att = activeRun.attachments.find((a) => a.id === aid);
                          if (!att) return null;
                          const collected = activeRun.collectedEvidenceIds.includes(att.id);
                          return (
                            <div key={att.id} className="casesim-att-card">
                              <div>
                                <FileText size={13} style={{ verticalAlign: "-2px", marginRight: 6, color: "#a9dce0" }} />
                                <strong>{att.code} · {att.title}</strong>
                                <div className="casesim-muted" style={{ fontSize: 12 }}>{att.summary}</div>
                              </div>
                              <div style={{ display: "flex", gap: 6 }}>
                                <button type="button" className="secondary" onClick={() => openAttachmentPreview(att)}>
                                  <Eye size={13} /> 预览原件
                                </button>
                                <button
                                  type="button"
                                  className={collected ? "casesim-chip casesim-chip-ok" : "secondary"}
                                  disabled={busy || collected}
                                  onClick={() => void collectSoloEvidence(att.id)}
                                >
                                  {collected ? <><Check size={12} /> 已入卷宗</> : <><FolderPlus size={13} /> 收入卷宗</>}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="casesim-composer">
                {replyToId && (
                  <div className="casesim-quote-preview" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span>
                      引用消息：{activeRun.messages.find((m) => m.id === replyToId)?.text.slice(0, 50)}
                    </span>
                    <button type="button" className="casesim-chip" onClick={() => setReplyToId(undefined)}>
                      <X size={11} />
                    </button>
                  </div>
                )}
                <textarea
                  value={composerText}
                  onChange={(e) => setComposerText(e.target.value)}
                  placeholder="在群内核实单据、追问审批与回单，或 @NPC 确认关键事实（Enter 发送，Shift+Enter 换行）"
                  onKeyDown={(e) => {
                    // IME 安全提交：中文输入法组字期间不误触发发送（Modern Web Guidance）
                    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void sendSoloMessage();
                    }
                  }}
                />
                <div className="casesim-composer-foot">
                  <span className="casesim-muted" style={{ fontSize: 12 }}>
                    提示：点击左侧人员「@问询」可快速向 NPC 追问缺失单据
                  </span>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !composerText.trim()}
                    onClick={() => void sendSoloMessage()}
                  >
                    <Send size={14} /> 发送消息
                  </button>
                </div>
              </div>
            </div>

            {/* 右栏：本案卷宗与实务作答台 */}
            <aside className="casesim-im-desk">
              <div className="casesim-pane-title">
                <span>实务卷宗与交单工作台</span>
                <span className="casesim-mono">第 {activeRun.currentTask?.taskNo ?? 1} 单</span>
              </div>
              <div className="casesim-desk-body">
                {activeRun.currentTask && (
                  <div className="casesim-section-box">
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <strong>{activeRun.currentTask.title}</strong>
                      <span className="casesim-chip casesim-chip-copper" style={{ cursor: "default" }}>
                        ±{activeRun.currentTask.riskAmount} 点
                      </span>
                    </div>
                    <div className="casesim-muted">{activeRun.currentTask.description}</div>
                    <div className="casesim-muted" style={{ fontSize: 12 }}>
                      口径：{activeRun.currentTask.reportScope}
                    </div>
                    {activeRun.businessDay < activeRun.currentTask.minDayToSubmit && (
                      <div className="casesim-reason-box" data-warn="true">
                        当前处于第 {activeRun.businessDay} 业务日，本单涉及跨日/跨幕事项（至少需推进至第 {activeRun.currentTask.minDayToSubmit} 日再结单）。
                      </div>
                    )}
                  </div>
                )}

                <div className="casesim-section-box">
                  <div className="casesim-panel-head">
                    <strong>本案已取原件（勾选引用至交单）</strong>
                    <span className="casesim-muted casesim-mono">
                      已解锁 {activeRun.attachments.length}/{activeRun.allAttachmentCount}
                    </span>
                  </div>
                  {activeRun.attachments.length === 0 ? (
                    <div className="casesim-muted">尚未收到原件，请在聊天中向相关人员核实并索要单据。</div>
                  ) : (
                    <div style={{ display: "grid", gap: 6 }}>
                      {activeRun.attachments.map((att) => {
                        const cited = draft.citedEvidenceIds.includes(att.id);
                        return (
                          <div
                            key={att.id}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 8,
                              fontSize: 12.5,
                            }}
                          >
                            <label style={{ display: "flex", alignItems: "center", gap: 7, cursor: "pointer" }}>
                              <input
                                type="checkbox"
                                checked={cited}
                                onChange={() =>
                                  setDraft((prev) => ({
                                    ...prev,
                                    citedEvidenceIds: cited
                                      ? prev.citedEvidenceIds.filter((id) => id !== att.id)
                                      : [...prev.citedEvidenceIds, att.id],
                                  }))
                                }
                              />
                              <span>
                                <strong>{att.code}</strong> · {att.title}
                              </span>
                            </label>
                            <button type="button" className="casesim-chip" onClick={() => openAttachmentPreview(att)}>
                              查看
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* 分录作答区 */}
                {activeRun.currentTask &&
                  (activeRun.currentTask.answerMode === "journal" || activeRun.currentTask.answerMode === "hybrid") && (
                    <div className="casesim-section-box">
                      <div className="casesim-panel-head">
                        <strong>会计分录凭证</strong>
                        <button type="button" className="casesim-chip" onClick={() => addEntryRow(setDraft)}>
                          <Plus size={12} /> 加一行
                        </button>
                      </div>
                      {draft.entries.map((row, idx) => (
                        <div key={idx} className="casesim-entry-row">
                          <input
                            className="casesim-input casesim-mono"
                            value={row.date}
                            placeholder="YYYY-MM-DD"
                            onChange={(e) => updateEntryRow(setDraft, idx, { date: e.target.value })}
                          />
                          <select
                            className="casesim-select"
                            value={row.direction}
                            onChange={(e) => updateEntryRow(setDraft, idx, { direction: e.target.value as "debit" | "credit" })}
                          >
                            <option value="debit">借</option>
                            <option value="credit">贷</option>
                          </select>
                          <input
                            className="casesim-input"
                            value={row.account}
                            placeholder="会计科目（如 管理费用）"
                            onChange={(e) => updateEntryRow(setDraft, idx, { account: e.target.value })}
                          />
                          <input
                            className="casesim-input casesim-mono"
                            type="number"
                            min={0}
                            step="0.01"
                            value={row.amount || ""}
                            placeholder="金额"
                            onChange={(e) => updateEntryRow(setDraft, idx, { amount: Number(e.target.value) })}
                          />
                          <button type="button" className="casesim-chip" aria-label="删除分录行" onClick={() => removeEntryRow(setDraft, idx)}>
                            <Trash2 size={12} />
                          </button>
                        </div>
                      ))}
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                        <span className="casesim-mono">
                          借方合计：{soloTotals.debit.toFixed(2)} ｜ 贷方合计：{soloTotals.credit.toFixed(2)}
                        </span>
                        <span style={{ color: soloTotals.balanced ? "#9be9be" : "#ffac86" }}>
                          {soloTotals.balanced ? "借贷平衡" : "借贷未平或金额为空"}
                        </span>
                      </div>
                    </div>
                  )}

                {/* 专业判断与行动区 */}
                {activeRun.currentTask &&
                  (activeRun.currentTask.answerMode === "judgment" || activeRun.currentTask.answerMode === "hybrid") && (
                    <div className="casesim-section-box">
                      <strong>专业判断与实务处理结论</strong>
                      <textarea
                        className="casesim-textarea"
                        value={draft.judgmentSummary}
                        onChange={(e) => setDraft((prev) => ({ ...prev, judgmentSummary: e.target.value }))}
                        placeholder="写明核心准则判断、风险定性或跨期处理理由（引用已取得原件编号更佳）"
                      />
                      <input
                        className="casesim-input"
                        value={draft.recommendedAction}
                        onChange={(e) => setDraft((prev) => ({ ...prev, recommendedAction: e.target.value }))}
                        placeholder="具体实务动作（如：申请回避项目组、暂缓确认收入等）"
                      />
                      <input
                        className="casesim-input"
                        value={draft.reportTarget}
                        onChange={(e) => setDraft((prev) => ({ ...prev, reportTarget: e.target.value }))}
                        placeholder="汇报 / 沟通对象（如：审计项目经理 陆明 / 事务所独立性合规部）"
                      />
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          className="casesim-input"
                          value={pendingItemInput}
                          onChange={(e) => setPendingItemInput(e.target.value)}
                          placeholder="添加待核事项（如：核对次月银行回单）"
                        />
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            if (!pendingItemInput.trim()) return;
                            setDraft((prev) => ({
                              ...prev,
                              pendingItems: [...prev.pendingItems, pendingItemInput.trim()],
                            }));
                            setPendingItemInput("");
                          }}
                        >
                          添加
                        </button>
                      </div>
                      {draft.pendingItems.length > 0 && (
                        <div className="casesim-chip-row">
                          {draft.pendingItems.map((item, i) => (
                            <span key={i} className="casesim-chip">
                              {item}
                              <X
                                size={11}
                                onClick={() =>
                                  setDraft((prev) => ({
                                    ...prev,
                                    pendingItems: prev.pendingItems.filter((_, idx) => idx !== i),
                                  }))
                                }
                              />
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="button" className="secondary" disabled={busy} onClick={() => void saveSoloDraft()}>
                    保存草稿
                  </button>
                  <button type="button" className="primary" disabled={busy} onClick={() => void submitSoloTask()}>
                    <CheckCircle2 size={14} /> 正式交单结算（风险 ±{activeRun.riskAmount} 点）
                  </button>
                </div>

                {activeRun.ledger.length > 0 && (
                  <div className="casesim-section-box">
                    <strong>本局已结流水（{activeRun.ledger.length} 单）</strong>
                    {activeRun.ledger.map((rec) => (
                      <div key={rec.operationId} style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                        <span>#{rec.taskNo} {rec.taskTitle}</span>
                        <span className="casesim-mono" style={{ color: rec.delta >= 0 ? "#9be9be" : "#ff9b9b" }}>
                          {rec.scorePoints}/4 分 ({rec.delta >= 0 ? `+${rec.delta}` : rec.delta} → {rec.balanceAfter})
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </aside>
          </section>
        </>
      )}

      {/* === 单人结局与视角切换复盘（#14.18 + #16.5） === */}
      {mode === "solo" && activeRun && activeRun.stage === "ended" && (
        <section style={{ display: "grid", gap: 14 }}>
          {activeRun.ending && (
            <article className="casesim-ending-card" data-kind={activeRun.ending.kind}>
              <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
                <div>
                  <span
                    className={`casesim-chip ${activeRun.ending.kind === "bankrupt" ? "casesim-chip-danger" : "casesim-chip-ok"}`}
                    style={{ cursor: "default" }}
                  >
                    {activeRun.ending.kind === "bankrupt" ? "资金耗尽 · 倒闭结局" : "经营收官 · 存活结局"}
                  </span>
                  <h2 style={{ margin: "10px 0 4px", fontSize: 22, color: "#fff4ed" }}>{activeRun.ending.title}</h2>
                  <div className="casesim-muted">
                    旁白 / 人物：{activeRun.ending.speaker} · 最终资金：{activeRun.ending.finalBalance} 点
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void startSoloRun(activeRun.templateId, activeRun.subjects)}
                  >
                    <RotateCcw size={14} /> 保留学习进度，另开一家新公司
                  </button>
                  <button type="button" className="secondary" onClick={() => setActiveRun(null)}>
                    返回大厅
                  </button>
                </div>
              </div>

              <p style={{ margin: 0, fontSize: 14.5, lineHeight: 1.75, color: "#f1f5f8" }}>{activeRun.ending.narrative}</p>
              <div className="casesim-reason-box" data-warn={activeRun.ending.kind === "bankrupt" ? "true" : undefined}>
                {activeRun.ending.epilogue}
              </div>
              {activeRun.ending.topMistakeReason && (
                <div className="casesim-muted">
                  高频失分复盘点：{activeRun.ending.topMistakeReason}（本局出现 {activeRun.ending.topMistakeCount} 次）
                </div>
              )}
            </article>
          )}

          {activeRun.ending && <BalanceCurveChart curve={activeRun.ending.balanceCurve} />}

          {/* 4 点评分明细 */}
          <section className="casesim-panel">
            <div className="casesim-panel-head">
              <h2>逐单 4 点实务评分与证据定位</h2>
              <span className="casesim-muted">已学知识点保持不变，仅更新熟练度</span>
            </div>
            {activeRun.ledger.map((rec) => (
              <div key={rec.operationId} className="casesim-section-box">
                <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <strong>
                    第 {rec.taskNo} 单：{rec.taskTitle}
                  </strong>
                  <span className="casesim-mono">
                    {rec.scorePoints}/4 分 · 资金 {rec.balanceBefore} → {rec.balanceAfter}（{rec.delta >= 0 ? `+${rec.delta}` : rec.delta}）
                  </span>
                </div>
                <div className="casesim-rubric-list">
                  {rec.points.map((pt) => (
                    <div key={pt.id} className="casesim-rubric-item" data-passed={pt.passed}>
                      <div style={{ display: "flex", justifyContent: "space-between" }}>
                        <strong>{pt.passed ? "✓" : "✗"} {pt.label}</strong>
                        <span className="casesim-muted">{pt.dimension}</span>
                      </div>
                      <span style={{ color: "#cedae3" }}>{pt.feedback}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </section>

          {/* 复盘视角切换（14.18） */}
          <section className="casesim-panel">
            <div className="casesim-panel-head">
              <div>
                <h2>复盘视角切换（还原他人可见渠道与信息差）</h2>
                <span className="casesim-muted">点击任一剧情 NPC，查看该角色在本局实际收到了哪些消息，以及有多少私聊对其不可见</span>
              </div>
            </div>
            <div className="casesim-chip-row">
              {activeRun.personas.map((npc) => (
                <button
                  key={npc.id}
                  type="button"
                  className="casesim-chip"
                  data-active={perspective?.npc.id === npc.id}
                  onClick={() => void loadPerspective(npc.id)}
                >
                  <Eye size={13} /> 切换至 {npc.name}（{npc.title}）视角
                </button>
              ))}
            </div>
            {perspective && (
              <div className="casesim-section-box">
                <div className="casesim-panel-head">
                  <strong>{perspective.npc.name} · {perspective.npc.title}（{perspective.npc.department}）</strong>
                  <span className="casesim-chip casesim-chip-copper" style={{ cursor: "default" }}>
                    对 TA 不可见的私聊 / 渠道消息：{perspective.hiddenMessageCount} 条
                  </span>
                </div>
                <div className="casesim-muted">角色已知事实：{perspective.npc.knownFactSummary}</div>
                <div className="casesim-muted">
                  可见渠道：{perspective.visibleChannels.map((c) => c.title).join("、") || "无"}
                </div>
                <div style={{ display: "grid", gap: 6, maxHeight: 260, overflowY: "auto" }}>
                  {perspective.visibleMessages.map((m) => (
                    <div key={m.id} className="casesim-quote-preview">
                      <strong>{m.senderName}</strong>：{m.text}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </section>
      )}

      {/* =====================================================================
          TAB 2: 联机协作与房间（#17）
          ===================================================================== */}
      {mode === "online" && (
        <>
          {onlineNeedLogin ? (
            <section className="casesim-panel">
              <div className="casesim-panel-head">
                <h2>联机协作需要登录独砺账号</h2>
              </div>
              <p className="casesim-muted" style={{ margin: 0 }}>
                联机匹配、自建房间、好友邀请与云端权威结算需要登录账号。单人情景模拟已完全支持本机离线使用，不受影响。
              </p>
              <div style={{ display: "flex", gap: 10 }}>
                <button type="button" className="primary" onClick={() => workspace?.go("account")}>
                  前往「账号与设备」登录
                </button>
                <button type="button" className="secondary" onClick={() => setMode("solo")}>
                  返回单人离线模拟
                </button>
              </div>
            </section>
          ) : onlineError ? (
            <section className="casesim-panel">
              <div className="casesim-panel-head">
                <h2>联机服务暂不可用</h2>
                <button type="button" className="secondary" onClick={() => void loadOnlineState()}>
                  <RefreshCw size={14} /> 重试连接
                </button>
              </div>
              <p className="casesim-muted" style={{ margin: 0 }}>{onlineError}</p>
            </section>
          ) : onlineMatch ? (
            /* === 联机对局进行中 / 结局 === */
            <section style={{ display: "grid", gap: 14 }}>
              {onlineMatch.mySeatState === "disconnected" && (
                <div className="casesim-reason-box" data-warn="true" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span>你的席位当前处于 120 秒断线保席状态，点击右侧按钮立即连回原席位并补齐增量事件。</span>
                  <button type="button" className="primary" disabled={busy} onClick={() => void reconnectOnlineMatch(onlineMatch.matchId)}>
                    重新连回原席位
                  </button>
                </div>
              )}

              <section className="casesim-hud">
                <div>
                  <strong style={{ fontSize: 16 }}>{onlineMatch.companyName} · 联机协作局</strong>
                  <div className="casesim-muted">
                    我的岗位：{onlineMatch.myRoleLabel} · {onlineMatch.dayLabel} · 团队状态：
                    {onlineMatch.stage === "active" ? "进行中" : onlineMatch.stage === "aborted" ? "已安全中止" : "已结束"}
                  </div>
                </div>

                <div className="casesim-fund-meter">
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                    <span>团队经营资金</span>
                    <strong className="casesim-mono">
                      {onlineMatch.balance} / {onlineMatch.initialBalance} 点（±{onlineMatch.riskAmount}）
                    </strong>
                  </div>
                  <div className="casesim-fund-track">
                    <div
                      className="casesim-fund-fill"
                      data-low={onlineMatch.balance <= 8}
                      style={{ width: `${Math.max(0, Math.min(100, (onlineMatch.balance / onlineMatch.initialBalance) * 100))}%` }}
                    />
                  </div>
                </div>

                <div className="casesim-hud-actions">
                  {onlineMatch.stage === "active" && onlineMatch.businessDay < onlineMatch.maxDay && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={async () => {
                        await api(`/case-sim/online/matches/${onlineMatch.matchId}/advance-day`, "POST", {});
                        await loadOnlineState();
                      }}
                    >
                      <Clock size={14} /> 推进业务日
                    </button>
                  )}
                  {onlineMatch.stage === "active" && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={async () => {
                        await api(`/case-sim/online/matches/${onlineMatch.matchId}/swap-task`, "POST", {
                          operationId: crypto.randomUUID(),
                          reason: "团队无损换单",
                        });
                        await loadOnlineState();
                      }}
                    >
                      <ArrowRightLeft size={14} /> 无损换单
                    </button>
                  )}
                  <button type="button" className="secondary" disabled={busy} onClick={() => void leaveOnlineMatch()}>
                    <LogOut size={14} /> 离开对局
                  </button>
                </div>
              </section>

              {onlineMatch.ending && (
                <article className="casesim-ending-card" data-kind={onlineMatch.ending.kind}>
                  <h2 style={{ margin: 0 }}>{onlineMatch.ending.title}</h2>
                  <p style={{ margin: 0 }}>{onlineMatch.ending.narrative}</p>
                  <div className="casesim-reason-box">{onlineMatch.ending.epilogue}</div>
                  <BalanceCurveChart curve={onlineMatch.ending.balanceCurve} />
                </article>
              )}

              <section className="casesim-im-layout">
                {/* 左栏：渠道 + 真人队友静音/举报 */}
                <aside className="casesim-im-sidebar">
                  <div className="casesim-pane-title"><span>角色可见会话</span></div>
                  <div className="casesim-channel-list">
                    {onlineMatch.channels.map((ch) => (
                      <button
                        key={ch.id}
                        type="button"
                        className="casesim-channel-btn"
                        data-active={(onlineChannelId || onlineMatch.channels[0]?.id) === ch.id}
                        onClick={() => setOnlineChannelId(ch.id)}
                      >
                        <strong>{ch.title}</strong>
                        <small>{ch.description}</small>
                      </button>
                    ))}
                  </div>

                  <div className="casesim-pane-title"><span>真人队友与安全操作</span></div>
                  <div className="casesim-contact-list">
                    {(onlineMatch.room?.seats ?? [])
                      .filter((s) => s.userId)
                      .map((seat) => {
                        const isMuted = seat.userId ? onlineMatch.mutedUserIds.includes(seat.userId) : false;
                        return (
                          <div key={seat.seatIndex} className="casesim-contact-row" style={{ flexWrap: "wrap" }}>
                            <span className="casesim-avatar" data-kind="human">{(seat.displayName ?? "人")[0]}</span>
                            <div style={{ flex: 1, minWidth: 90 }}>
                              <strong>{seat.displayName}{seat.isMe ? "（我）" : ""}</strong>
                              <small style={{ display: "block", color: "#8d9eab" }}>
                                真人 · {seat.roleLabel} · {seat.state}
                              </small>
                            </div>
                            {!seat.isMe && seat.userId && (
                              <div style={{ display: "flex", gap: 4 }}>
                                <button
                                  type="button"
                                  className="casesim-chip"
                                  title={isMuted ? "取消静音" : "局内静音"}
                                  onClick={() => void toggleMuteTeammate(seat.userId!, isMuted)}
                                >
                                  {isMuted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                                </button>
                                <button
                                  type="button"
                                  className="casesim-chip casesim-chip-danger"
                                  title="举报该成员"
                                  onClick={() => openReportDialog(seat.userId!, seat.displayName ?? "队友")}
                                >
                                  <Flag size={12} />
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                  </div>
                </aside>

                {/* 中栏：联机聊天 */}
                <div className="casesim-im-chat">
                  <div className="casesim-pane-title">
                    <span>团队协作群（真人 / 剧情 NPC 严格区分）</span>
                    <span className="casesim-mono">seq #{onlineMatch.eventSeq}</span>
                  </div>
                  <div className="casesim-msg-stream">
                    {onlineVisibleMessages.map((msg) => (
                      <div key={`${msg.id}-${msg.seq}`} className="casesim-msg-row" data-kind={msg.senderKind}>
                        {msg.senderKind === "system" ? (
                          <div className="casesim-msg-system">{msg.text}</div>
                        ) : (
                          <>
                            <span className="casesim-avatar" data-kind={msg.senderKind}>{msg.senderName[0]}</span>
                            <div className="casesim-msg-body">
                              <div className="casesim-msg-meta">
                                <strong>{msg.senderName}</strong>
                                <span>{msg.senderRole}</span>
                              </div>
                              <div className="casesim-msg-bubble">{msg.text}</div>
                            </div>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="casesim-composer">
                    <textarea
                      value={onlineComposer}
                      disabled={onlineMatch.stage !== "active"}
                      onChange={(e) => setOnlineComposer(e.target.value)}
                      placeholder="与队友讨论证据分工或向 NPC 追问单据（Enter 发送）"
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void sendOnlineMessage();
                        }
                      }}
                    />
                    <div className="casesim-composer-foot">
                      <span className="casesim-muted" style={{ fontSize: 12 }}>所有真人身份由服务端强制标注，不可冒充 NPC</span>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || onlineMatch.stage !== "active" || !onlineComposer.trim()}
                        onClick={() => void sendOnlineMessage()}
                      >
                        <Send size={14} /> 发送
                      </button>
                    </div>
                  </div>
                </div>

                {/* 右栏：角色隔离原件与制单/复核台 */}
                <aside className="casesim-im-desk">
                  <div className="casesim-pane-title">
                    <span>{onlineMatch.myRoleLabel}工作台</span>
                    <span className="casesim-muted">按岗位裁剪权限</span>
                  </div>
                  <div className="casesim-desk-body">
                    <div className="casesim-section-box">
                      <strong>{onlineMatch.currentTask.title}</strong>
                      <div className="casesim-muted">{onlineMatch.currentTask.description}</div>
                    </div>

                    <div className="casesim-section-box">
                      <strong>本岗位可见原件（未授权交接的机密单据不会下发）</strong>
                      {onlineMatch.attachments.length === 0 ? (
                        <div className="casesim-muted">等待上游岗位核验并授权交接原件。</div>
                      ) : (
                        onlineMatch.attachments.map((att) => (
                          <div key={att.id} className="casesim-att-card">
                            <div>
                              <strong>{att.code} · {att.title}</strong>
                              <div className="casesim-muted" style={{ fontSize: 12 }}>{att.summary}</div>
                            </div>
                            <div style={{ display: "flex", gap: 6 }}>
                              <button type="button" className="secondary" onClick={() => openAttachmentPreview(att)}>
                                预览
                              </button>
                              {onlineMatch.canHandoverEvidence && onlineMatch.stage === "active" && (
                                <button
                                  type="button"
                                  className="primary"
                                  disabled={busy}
                                  onClick={() => void handoverOnlineEvidence(att.id)}
                                >
                                  授权交接原件
                                </button>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>

                    {onlineMatch.canSubmitDraft && onlineMatch.stage === "active" && (
                      <div className="casesim-section-box">
                        <div className="casesim-panel-head">
                          <strong>制单草稿（提交后由复核岗确认结算）</strong>
                          <button type="button" className="casesim-chip" onClick={() => addEntryRow(setOnlineDraft)}>
                            <Plus size={12} /> 加行
                          </button>
                        </div>
                        {onlineDraft.entries.map((row, idx) => (
                          <div key={idx} className="casesim-entry-row">
                            <input
                              className="casesim-input casesim-mono"
                              value={row.date}
                              onChange={(e) => updateEntryRow(setOnlineDraft, idx, { date: e.target.value })}
                            />
                            <select
                              className="casesim-select"
                              value={row.direction}
                              onChange={(e) => updateEntryRow(setOnlineDraft, idx, { direction: e.target.value as "debit" | "credit" })}
                            >
                              <option value="debit">借</option>
                              <option value="credit">贷</option>
                            </select>
                            <input
                              className="casesim-input"
                              value={row.account}
                              placeholder="科目"
                              onChange={(e) => updateEntryRow(setOnlineDraft, idx, { account: e.target.value })}
                            />
                            <input
                              className="casesim-input casesim-mono"
                              type="number"
                              value={row.amount || ""}
                              onChange={(e) => updateEntryRow(setOnlineDraft, idx, { amount: Number(e.target.value) })}
                            />
                            <button type="button" className="casesim-chip" onClick={() => removeEntryRow(setOnlineDraft, idx)}>
                              <Trash2 size={12} />
                            </button>
                          </div>
                        ))}
                        <div className="casesim-muted casesim-mono">
                          借：{onlineTotals.debit.toFixed(2)} ｜ 贷：{onlineTotals.credit.toFixed(2)}
                        </div>
                        <textarea
                          className="casesim-textarea"
                          value={onlineDraft.judgmentSummary}
                          onChange={(e) => setOnlineDraft((prev) => ({ ...prev, judgmentSummary: e.target.value }))}
                          placeholder="补充实务判断或交接说明"
                        />
                        <button type="button" className="primary" disabled={busy} onClick={() => void submitOnlineDraft()}>
                          提交复核岗审核
                        </button>
                      </div>
                    )}

                    {onlineMatch.canReviewConfirm && onlineMatch.stage === "active" && (
                      <div className="casesim-section-box">
                        <strong>独立复核确认台</strong>
                        {!onlineMatch.draftState?.submittedForReview ? (
                          <div className="casesim-muted">等待制单岗提交业务凭证草稿…</div>
                        ) : (
                          <>
                            <div className="casesim-muted">
                              提交方：{onlineMatch.draftState.authorRoleLabel} · 状态：{onlineMatch.draftState.reviewStatus}
                            </div>
                            {onlineMatch.draftState.draft.entries.map((e, i) => (
                              <div key={i} className="casesim-quote-preview casesim-mono">
                                {e.date} {e.direction === "debit" ? "借" : "贷"} {e.account} {e.amount}
                              </div>
                            ))}
                            <input
                              className="casesim-input"
                              value={reviewNote}
                              onChange={(e) => setReviewNote(e.target.value)}
                              placeholder="填写复核意见或争议说明（可选）"
                            />
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                              <button type="button" className="primary" disabled={busy} onClick={() => void confirmOnlineReview("approve")}>
                                确认通过并结算
                              </button>
                              <button type="button" className="secondary" disabled={busy} onClick={() => void confirmOnlineReview("return_for_fix")}>
                                退回修改
                              </button>
                              <button type="button" className="secondary" disabled={busy} onClick={() => void confirmOnlineReview("flag_dispute")}>
                                标为争议（暂缓扣款）
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    )}

                    {onlineMatch.myPersonalActions.length > 0 && (
                      <div className="casesim-section-box">
                        <strong>我的个人操作轨迹（仅本人可见，不向队友泄露）</strong>
                        {onlineMatch.myPersonalActions.map((act, idx) => (
                          <div key={idx} className="casesim-muted" style={{ fontSize: 12 }}>
                            • {act.detail}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </aside>
              </section>
            </section>
          ) : onlineState?.room ? (
            /* === 联机房间大厅 / 补位等待 === */
            <section className="casesim-panel">
              <div className="casesim-panel-head">
                <div>
                  <h2>
                    {onlineState.room.companyName} · {onlineState.room.templateTitle}
                  </h2>
                  <span className="casesim-muted">
                    房间人数：{onlineState.room.seatedCount} / {onlineState.room.capacity} 真人 · 配置版本 v{onlineState.room.configVersion} ·{" "}
                    {RISK_LABEL[onlineState.room.riskLevel]}
                  </span>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <span className="casesim-chip casesim-chip-copper" style={{ cursor: "default" }}>
                    {onlineState.room.stage === "backfilling"
                      ? `补位匹配中（已等待 ${onlineState.room.waitSeconds}s）`
                      : "大厅等待中"}
                  </span>
                  <button type="button" className="secondary" onClick={() => void loadOnlineState()}>
                    <RefreshCw size={14} /> 刷新
                  </button>
                  <button type="button" className="secondary" disabled={busy} onClick={() => void leaveOnlineRoom()}>
                    离开房间
                  </button>
                </div>
              </div>

              {onlineState.room.longWaitReached && (
                <div className="casesim-reason-box" data-warn="true">
                  补位等待已超过 90 秒。独砺坚持只匹配真实学习者，不伪造 AI 冒充队友。你可以继续等待、停止补位后邀请好友，或返回改为 2 人房间。
                </div>
              )}

              <div className="casesim-seat-grid">
                {onlineState.room.seats.map((seat) => (
                  <article key={seat.seatIndex} className="casesim-seat-card" data-empty={!seat.userId}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <strong>{seat.roleLabel}</strong>
                      <span className="casesim-chip" style={{ cursor: "default" }}>
                        {!seat.userId ? "空位" : seat.state === "reserved" ? "待确认 (20s)" : seat.ready ? "已准备" : "未准备"}
                      </span>
                    </div>
                    {seat.userId ? (
                      <>
                        <div>
                          {seat.displayName} {seat.userId === onlineState.room?.hostUserId ? "（房主）" : ""}
                          {seat.isMe ? " · 我" : ""}
                        </div>
                        <small className="casesim-muted casesim-mono">{seat.publicId}</small>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {seat.isMe && onlineState.room?.stage === "lobby" && (
                            <button
                              type="button"
                              className={seat.ready ? "secondary" : "primary"}
                              disabled={busy}
                              onClick={() => void toggleRoomReady(!seat.ready)}
                            >
                              {seat.ready ? "取消准备" : "点击准备"}
                            </button>
                          )}
                          {onlineState.room?.isHost && !seat.isMe && onlineState.room.stage === "lobby" && (
                            <>
                              <button
                                type="button"
                                className="secondary"
                                disabled={busy}
                                onClick={() => void transferOnlineHost(seat.userId!, seat.displayName ?? "队友")}
                              >
                                转交房主
                              </button>
                              <button
                                type="button"
                                className="secondary"
                                disabled={busy}
                                onClick={() => void kickOnlineMember(seat.userId!, seat.displayName ?? "队友")}
                              >
                                移出
                              </button>
                            </>
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="casesim-muted">
                        等待好友加入，或房主点击下方按钮启动空位自动补真人。
                        {onlineState.room?.stage === "lobby" && (
                          <button
                            type="button"
                            className="casesim-chip"
                            style={{ marginTop: 8 }}
                            disabled={busy}
                            onClick={() => void toggleRoomReady(false, seat.roleId)}
                          >
                            切换到此岗位
                          </button>
                        )}
                      </div>
                    )}
                  </article>
                ))}
              </div>

              {onlineState.room.isHost && (
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                  {onlineState.room.stage === "lobby" ? (
                    <>
                      <button type="button" className="secondary" disabled={busy} onClick={() => void openInviteDialog()}>
                        <UserPlus size={14} /> 邀请好友
                      </button>
                      <button type="button" className="primary" disabled={busy} onClick={() => void startOnlineRoom()}>
                        <Sparkles size={14} />{" "}
                        {onlineState.room.emptyCount === 0
                          ? "全员已满 · 立即锁席开局"
                          : `开始并自动匹配 ${onlineState.room.emptyCount} 名真人`}
                      </button>
                    </>
                  ) : (
                    <button type="button" className="secondary" disabled={busy} onClick={() => void stopRoomBackfill()}>
                      停止补位并返回大厅
                    </button>
                  )}
                </div>
              )}
            </section>
          ) : (
            /* === 联机入口：快速匹配 + 自建房间 === */
            <section className="casesim-two-col">
              <article className="casesim-panel">
                <div className="casesim-panel-head">
                  <h2>快速匹配真人队友</h2>
                  <span className="casesim-muted">FIFO 排队 · 20 秒入座确认 · 绝不伪造 AI 队友</span>
                </div>

                {onlineState?.queue ? (
                  <div className="casesim-section-box">
                    <strong>
                      {onlineState.queue.status === "matched"
                        ? "已为你匹配到合适席位！请在 20 秒内确认入座"
                        : `正在排队等待真实学习者…（已等待 ${onlineState.queue.waitSeconds} 秒）`}
                    </strong>
                    <div className="casesim-muted">
                      配置：{onlineState.queue.capacity} 人 · {RISK_LABEL[onlineState.queue.riskLevel]}
                    </div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      {onlineState.queue.status === "matched" && onlineState.queue.matchedRoomId ? (
                        <>
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            onClick={() => void confirmMatchSeat(onlineState.queue!.matchedRoomId!, true)}
                          >
                            确认入座
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={busy}
                            onClick={() => void confirmMatchSeat(onlineState.queue!.matchedRoomId!, false)}
                          >
                            拒绝本次匹配
                          </button>
                        </>
                      ) : (
                        <button type="button" className="secondary" disabled={busy} onClick={() => void cancelQuickMatch()}>
                          取消排队
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <>
                    <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                      <span>联机案例剧本</span>
                      <select
                        className="casesim-select"
                        value={matchForm.templateId}
                        onChange={(e) => {
                          const tpl = multiplayerTemplates.find((t) => t.id === e.target.value);
                          const cap = tpl?.supportedCapacities.includes(matchForm.capacity)
                            ? matchForm.capacity
                            : (tpl?.supportedCapacities.find((c) => c === 2 || c === 4) as 2 | 4) ?? 2;
                          setMatchForm((prev) => ({
                            ...prev,
                            templateId: e.target.value,
                            capacity: cap,
                            subjects: tpl?.subjects ?? prev.subjects,
                          }));
                        }}
                      >
                        {multiplayerTemplates.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.title}（支持 {t.supportedCapacities.filter((c) => c > 1).join("/")} 人）
                          </option>
                        ))}
                      </select>
                    </label>
                    <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                      <label style={{ display: "grid", gap: 4, fontSize: 13, flex: 1 }}>
                        <span>人数规模</span>
                        <select
                          className="casesim-select"
                          value={matchForm.capacity}
                          onChange={(e) => setMatchForm((prev) => ({ ...prev, capacity: Number(e.target.value) as 2 | 4 }))}
                        >
                          <option value={2}>2 人分工协作</option>
                          <option value={4}>4 人全岗内控</option>
                        </select>
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 13, flex: 1 }}>
                        <span>风险档位</span>
                        <select
                          className="casesim-select"
                          value={matchForm.riskLevel}
                          onChange={(e) => setMatchForm((prev) => ({ ...prev, riskLevel: e.target.value as RiskLevel }))}
                        >
                          <option value="basic">基础（±4 点）</option>
                          <option value="standard">普通（±8 点）</option>
                          <option value="comprehensive">综合（±12 点）</option>
                        </select>
                      </label>
                    </div>
                    <button type="button" className="primary" disabled={busy} onClick={() => void enqueueQuickMatch()}>
                      开始快速匹配
                    </button>
                  </>
                )}
              </article>

              <article className="casesim-panel">
                <div className="casesim-panel-head">
                  <h2>自建联机房间（支持邀友 + 空位自动补人）</h2>
                  <span className="casesim-muted">1 人或 2 人建房均可一键补齐剩余真人空席</span>
                </div>
                <p className="casesim-muted" style={{ margin: 0 }}>
                  自建房间将沿用左侧选定的剧本、人数规模与风险档位。创建后可先在「好友」系统邀请考友入座，空缺席位在点击开始后自动对接快速匹配队列。
                </p>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="button" className="primary" disabled={busy} onClick={() => void createOnlineRoom()}>
                    <Users size={14} /> 创建 {matchForm.capacity} 人房间
                  </button>
                  <button type="button" className="secondary" onClick={() => workspace?.go("friends")}>
                    打开好友中心管理好友
                  </button>
                </div>
              </article>
            </section>
          )}
        </>
      )}

      {/* =====================================================================
          TAB 3: 六科共办一家公司（#01 栖桥精密设备共用卷宗）
          ===================================================================== */}
      {mode === "shared" && catalog && (() => {
        const activeTp =
          catalog.sharedCompany.timePoints.find((t) => t.id === sharedTimePoint) ?? catalog.sharedCompany.timePoints[0];
        const visibleSharedAttachments = catalog.sharedCompany.attachments.filter((att) =>
          activeTp.visibleAttachmentIds.includes(att.id),
        );
        const currentDeskMeta =
          catalog.sharedCompany.desks.find((d) => d.subject === sharedDesk) ?? catalog.sharedCompany.desks[0];
        return (
        <section style={{ display: "grid", gap: 14 }}>
          <section className="casesim-panel">
            <div className="casesim-panel-head">
              <div>
                <h2>
                  {catalog.sharedCompany.companyName} · {catalog.sharedCompany.title}
                </h2>
                <span className="casesim-muted">{catalog.sharedCompany.summary}</span>
              </div>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void startSoloRun("dual-qiao-handover", ["accounting", "audit"], true)}
              >
                <MessageSquare size={14} /> 以角色进入沉浸群聊（栖桥设备跨科交接）
              </button>
            </div>

            <div className="casesim-chip-row" aria-label="案例业务时点">
              {catalog.sharedCompany.timePoints.map((tp) => (
                <button
                  key={tp.id}
                  type="button"
                  className="casesim-chip"
                  data-active={sharedTimePoint === tp.id}
                  onClick={() => setSharedTimePoint(tp.id)}
                >
                  <Clock size={12} /> {tp.label}
                </button>
              ))}
            </div>

            <div className="casesim-reason-box">
              当前时点说明：{activeTp.note}
            </div>

            <div className="casesim-template-grid">
              {visibleSharedAttachments.map((att) => (
                <article key={att.id} className="casesim-att-card">
                  <div>
                    <strong>{att.id} · {att.title}</strong>
                    <div className="casesim-muted" style={{ fontSize: 12 }}>{att.content}</div>
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      openAttachmentPreview({
                        code: att.id,
                        title: att.title,
                        summary: `形成日期：${att.date}`,
                        fields: { 附件编号: att.id, 形成日期: att.date, 原件内容: att.content },
                      })
                    }
                  >
                    查看原件
                  </button>
                </article>
              ))}
            </div>
            {sharedTimePoint === "2026-12-31" && (
              <div className="casesim-muted" style={{ fontSize: 12 }}>
                时点隔离生效：2027-01-08 才签发的验收单 `YS-01` 在当前 2026-12-31 时点严格隐藏，防止上帝视角剧透。
              </div>
            )}
          </section>

          <section className="casesim-panel">
            <div className="casesim-panel-head">
              <h2>六科工作台与跨科交接（不替你把答案写死，留出待核事项移交下科）</h2>
            </div>

            <div className="casesim-desk-grid">
              {catalog.sharedCompany.desks.map((desk) => {
                const saved = catalog.sharedCompany.saved.desks[desk.subject];
                return (
                  <button
                    key={desk.subject}
                    type="button"
                    className="casesim-desk-card"
                    data-active={sharedDesk === desk.subject}
                    onClick={() => setSharedDesk(desk.subject)}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <strong>{desk.deskName}</strong>
                      {saved && <span className="casesim-chip casesim-chip-ok" style={{ fontSize: 11 }}>已记录</span>}
                    </div>
                    <small className="casesim-muted">{desk.prompt}</small>
                  </button>
                );
              })}
            </div>

            <div className="casesim-section-box">
              <strong>
                当前编辑：{currentDeskMeta.deskName}
              </strong>
              <div className="casesim-muted">{currentDeskMeta.prompt}（{currentDeskMeta.outputGuide}）</div>

              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span>本学科已知结论与依据</span>
                <textarea
                  className="casesim-textarea"
                  value={sharedKnownSummary}
                  onChange={(e) => setSharedKnownSummary(e.target.value)}
                  placeholder="记录本学科在当前时点可确认的事实、分录或底稿判断…"
                />
              </label>

              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span>待核事项（每行一条）</span>
                <textarea
                  className="casesim-textarea"
                  value={sharedPendingText}
                  onChange={(e) => setSharedPendingText(e.target.value)}
                />
              </label>

              <div className="casesim-chip-row">
                {visibleSharedAttachments.map((att) => {
                  const checked = sharedCitedIds.includes(att.id);
                  return (
                    <button
                      key={att.id}
                      type="button"
                      className="casesim-chip"
                      data-active={checked}
                      onClick={() =>
                        setSharedCitedIds((prev) =>
                          checked ? prev.filter((id) => id !== att.id) : [...prev, att.id],
                        )
                      }
                    >
                      引用 {att.id}
                    </button>
                  );
                })}
              </div>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <select
                  className="casesim-select"
                  style={{ maxWidth: 200 }}
                  value={sharedHandoverTo}
                  onChange={(e) => setSharedHandoverTo(e.target.value as CpaSubject | "")}
                >
                  <option value="">不发起跨科交接（仅保存本桌）</option>
                  {ALL_SUBJECTS.filter((s) => s !== sharedDesk).map((s) => (
                    <option key={s} value={s}>
                      移交待核事项至：{subjectLabels[s]}桌
                    </option>
                  ))}
                </select>
                {sharedHandoverTo && (
                  <input
                    className="casesim-input"
                    style={{ flex: 1, minWidth: 220 }}
                    value={sharedHandoverNote}
                    onChange={(e) => setSharedHandoverNote(e.target.value)}
                    placeholder="填写给下游学科桌的交接备注…"
                  />
                )}
                <button type="button" className="primary" disabled={busy} onClick={() => void saveSharedDesk()}>
                  保存工作台{sharedHandoverTo ? "并移交" : ""}
                </button>
              </div>
            </div>

            {catalog.sharedCompany.saved.handovers.length > 0 && (
              <div className="casesim-section-box">
                <strong>跨科交接记录</strong>
                {catalog.sharedCompany.saved.handovers.map((h, i) => (
                  <div key={i} className="casesim-quote-preview">
                    <strong>{subjectLabels[h.fromDesk]} → {subjectLabels[h.toDesk]}</strong>：{h.note}
                    {h.evidenceIds.length > 0 ? `（附原件：${h.evidenceIds.join("、")}）` : ""}
                  </div>
                ))}
              </div>
            )}
          </section>
        </section>
        );
      })()}

      {/* === Native <dialog> 1: 原件凭证预览（无冗余 role/aria-modal） === */}
      <dialog ref={attachmentDialogRef} className="casesim-dialog">
        <div className="casesim-dialog-inner">
          <div className="casesim-dialog-head">
            <div>
              <strong>{previewAttachment?.code} · {previewAttachment?.title}</strong>
              <div className="casesim-muted">{previewAttachment?.summary}</div>
            </div>
            <button type="button" className="secondary" onClick={() => attachmentDialogRef.current?.close()}>
              <X size={15} /> 关闭
            </button>
          </div>
          {previewAttachment && (
            <div className="casesim-kv-table">
              {Object.entries(previewAttachment.fields).map(([k, v]) => (
                <div key={k} className="casesim-kv-row">
                  <span className="casesim-muted">{k}</span>
                  <span>{v}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </dialog>

      {/* === Native <dialog> 2: 邀请好友进入房间 === */}
      <dialog ref={inviteDialogRef} className="casesim-dialog">
        <div className="casesim-dialog-inner">
          <div className="casesim-dialog-head">
            <strong>邀请好友进入房间（5 分钟有效 · 不预先占席）</strong>
            <button type="button" className="secondary" onClick={() => inviteDialogRef.current?.close()}>
              <X size={15} /> 关闭
            </button>
          </div>
          {friendsForInvite.length === 0 ? (
            <div className="casesim-muted">你还没有已互加的好友，请先前往左侧「好友」菜单通过公开独砺 ID 添加考友。</div>
          ) : (
            <div style={{ display: "grid", gap: 8 }}>
              {friendsForInvite.map((f) => (
                <div key={f.userId} className="casesim-att-card">
                  <div>
                    <strong>{f.displayName}</strong>
                    <div className="casesim-muted casesim-mono">{f.publicId} · {f.presence}</div>
                  </div>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void inviteFriendToRoom(f.userId, f.displayName)}
                  >
                    发送邀请
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </dialog>

      {/* === Native <dialog> 3: 局内举报与证据回执 === */}
      <dialog ref={reportDialogRef} className="casesim-dialog">
        <div className="casesim-dialog-inner">
          <div className="casesim-dialog-head">
            <strong>
              <ShieldAlert size={15} style={{ verticalAlign: "-2px", marginRight: 6 }} />
              举报对局成员：{reportTarget?.displayName}
            </strong>
            <button type="button" className="secondary" onClick={() => reportDialogRef.current?.close()}>
              <X size={15} /> 关闭
            </button>
          </div>
          {reportReceipt ? (
            <div className="casesim-reason-box">
              举报已受理并隔离保存聊天上下文（绝不连带你的私密学习数据）。回执编号：<strong className="casesim-mono">{reportReceipt}</strong>
            </div>
          ) : (
            <>
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span>违规原因</span>
                <select
                  className="casesim-select"
                  value={reportCategory}
                  onChange={(e) => setReportCategory(e.target.value as "harassment" | "cheating" | "griefing")}
                >
                  <option value="harassment">辱骂、骚扰或人身攻击</option>
                  <option value="cheating">剧透、破坏规则或冒充 NPC</option>
                  <option value="griefing">故意摆烂、刷屏或干扰协作</option>
                </select>
              </label>
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span>补充说明</span>
                <textarea
                  className="casesim-textarea"
                  value={reportDetail}
                  onChange={(e) => setReportDetail(e.target.value)}
                  placeholder="简要说明发生经过，系统将自动附带该成员最近消息片段作为隔离审计凭证。"
                />
              </label>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="secondary" onClick={() => reportDialogRef.current?.close()}>
                  取消
                </button>
                <button type="button" className="primary" disabled={busy} onClick={() => void submitReport()}>
                  <AlertTriangle size={14} /> 提交举报并生成回执
                </button>
              </div>
            </>
          )}
        </div>
      </dialog>
    </section>
  );
}
