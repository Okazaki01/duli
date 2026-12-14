import { useCallback,useEffect, useRef, useState } from "react";
import {useAssistantSurface} from '../assistant/surface';
import { ArrowRight, Bot, CheckCircle2, Crosshair, FileText, GitBranch, Hand, Maximize2, Minimize2, Plus, RefreshCw, Trash2, Users, ZoomIn, ZoomOut } from "lucide-react";
import type { ReadScope } from "../../shared/local-tools";
import type { WorkforceLaunch } from "../../shared/workforce";
import { engineOf, type HarnessEngine } from "../../shared/harness";
import type { SourceCandidatePrefill } from "../../shared/automation-rules";
import type { ReviewTarget } from "../../shared/review-center";
import { workflowInputSchema, type FlowEdge, type FlowNode, type FlowNodeView, type WorkflowDefinition, type WorkflowInput, type WorkflowRunPreview, type WorkflowRunView, type WorkflowsState } from "../../shared/workflows";
import { api, ApiError, useWorkspace } from "../workspace";
import WorkflowPlanner from "./WorkflowPlanner";
import SourceObservation from "./SourceObservation";
import AutomationRules from "./AutomationRules";
import ContentWorkshop from "./ContentWorkshop";
import ReviewCenter from "./ReviewCenter";
import "./workflows.css";

type Selection = { kind: "node" | "edge"; id: string } | null;
type Pending = { kind: "create" | "run" | "review"; path: string; body: Record<string, unknown>; label: string; workflowId?: string };
type Camera = { x: number; y: number; zoom: number };
type Point = { x: number; y: number };
type InputPort = NonNullable<FlowEdge["toPort"]>;
type OutputPort = NonNullable<FlowEdge["fromPort"]>;
type Port = { nodeId: string; direction: "in"; port: InputPort } | { nodeId: string; direction: "out"; port: OutputPort };
type Connection = { anchor: Port; moving: "from" | "to"; edgeId?: string; point: Point | null; target: Port | null };
type CanvasMenu = { x: number; y: number; point: Point; selection: Selection };
const inputs: InputPort[] = ["in", "in-slot-2", "in-slot-3", "in-slot-4"];
const outputs: OutputPort[] = ["out", "out-slot-2", "out-slot-3", "out-slot-4"];
const nodeWidth = 210, nodeHeight = 148;
const books: Record<ReadScope["bookId"], string> = { accounting: "会计", audit: "审计", finance: "财务成本管理", strategy: "公司战略与风险管理", law: "经济法", tax: "税法" };
const statusNames: Record<string, string> = { ready: "待准备", waiting: "等待前序", running: "运行中", starting: "正在启动", "awaiting-confirmation": "等待确认", sending: "正在发送", stopping: "正在停止", "stop-unconfirmed": "停止尚未确认", succeeded: "已完成", "needs-review": "等待人工确认", approved: "已批准", rejected: "已拒绝", failed: "执行失败", interrupted: "已中断", unknown: "结果待确认 · 待核对", settling: "等待结算", blocked: "受阻", cancelled: "已取消", "awaiting-review": "等待人工确认", completed: "已完成" };
const statusLabel = (status: string) => statusNames[status] ?? status;
const modeLabel = (mode: WorkflowInput["mode"]) => mode === "live" ? "使用 AI 模型" : "本机试运行";
const engineName = (engine: HarnessEngine) => engine === "openhands" ? "OpenHands" : "DSH";
const outputLabel = (value: FlowNode["output"]) => value === "response" ? "模型回复" : "待确认文稿";
const timeLabel = (value: string) => Number.isNaN(Date.parse(value)) ? value : new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
const blankRehearsal = (): NonNullable<WorkflowInput["rehearsal"]> => ({ query: "", scopes: [{ bookId: "accounting", fromPage: 1, toPage: 1 }], allowReferenceYear: false });
const newNode = (kind: FlowNode["kind"], x: number, y: number): FlowNode => ({ id: crypto.randomUUID(), title: kind === "agent" ? "新的 AI 步骤" : "人工确认", kind, instruction: kind === "agent" ? "请按流程目标处理上一步的内容，用清楚的语言给出结果。" : "检查上一步的结果，确认后继续，发现问题时可拒绝。", selection: "auto", agentId: null, output: "response", x, y });
function blankWorkflow(): WorkflowInput {
  const agent = newNode("agent", 70, 105), human = newNode("human-review", 400, 105);
  return { title: "新的工作流", goal: "", sourceText: "", projectId: null, mode: "live", rehearsal: null, nodes: [agent, human], edges: [{ id: crypto.randomUUID(), from: agent.id, to: human.id, source: "response", maxChars: 1000 }] };
}
function inputOf(d: WorkflowDefinition): WorkflowInput { return { title: d.title, goal: d.goal, sourceText: d.sourceText, projectId: d.projectId, mode: d.mode, rehearsal: d.rehearsal, nodes: d.nodes.map(n => ({ ...n })), edges: d.edges.map(e => ({ ...e })) }; }
function portPoint(node: FlowNode, port: Port["port"]): Point {
  const isOutput = port.startsWith("out"), index = isOutput ? outputs.indexOf(port as OutputPort) : inputs.indexOf(port as InputPort);
  return { x: node.x + (isOutput ? nodeWidth : 0), y: node.y + 45 + Math.max(0, index) * 22 };
}
function pathFor(a: Point, b: Point) {
  const { x: x1, y: y1 } = a, { x: x2, y: y2 } = b;
  if (x2 < x1 + 25) { const y = Math.max(y1, y2) + 100; return `M ${x1} ${y1} C ${x1 + 55} ${y1}, ${x1 + 55} ${y}, ${x1 + 20} ${y} L ${x2 - 25} ${y} C ${x2 - 55} ${y}, ${x2 - 55} ${y2}, ${x2} ${y2}`; }
  const d = Math.max(55, (x2 - x1) * .42);
  return `M ${x1} ${y1} C ${x1 + d} ${y1}, ${x2 - d} ${y2}, ${x2} ${y2}`;
}
function reaches(from: string, to: string, edges: FlowEdge[], seen = new Set<string>()): boolean {
  if (from === to) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return edges.some(edge => edge.from === from && reaches(edge.to, to, edges, seen));
}
function connectionError(candidate: FlowEdge, graph: WorkflowInput) {
  const edges = graph.edges.filter(edge => edge.id !== candidate.id);
  if (candidate.from === candidate.to) return "不能连接节点自身。";
  const from = graph.nodes.find(node => node.id === candidate.from);
  if (!from || !graph.nodes.some(node => node.id === candidate.to)) return "连接的节点不存在。";
  if (candidate.source === "candidates" && (from.kind !== "agent" || from.output !== "candidates")) return "新输出节点不提供待确认文稿，请先调整连线的传递内容。";
  if (edges.some(edge => edge.from === candidate.from && edge.to === candidate.to && (edge.fromPort ?? "out") === (candidate.fromPort ?? "out") && (edge.toPort ?? "in") === (candidate.toPort ?? "in"))) return "这两个接口已经连接。";
  if (edges.length >= 24) return "工作流最多包含 24 条连线。";
  if (reaches(candidate.to, candidate.from, edges)) return "这条连接会形成循环。";
  const incoming = edges.filter(edge => edge.to === candidate.to);
  if (incoming.length >= 4) return "一个节点最多接收 4 条连线。";
  if (incoming.reduce((sum, edge) => sum + edge.maxChars, 0) + candidate.maxChars > 1000) return "目标节点的传递字符上限合计不能超过 1000。";
  return "";
}
function graphErrors(graph: WorkflowInput): string[] {
  const errors: string[] = [];
  const parsed = workflowInputSchema.safeParse(graph);
  if (!parsed.success) errors.push("请核对标题、目标、节点任务、坐标和连线参数；标题及任务至少 2 个字。节点需 2–12 个。");
  if (!graph.nodes.some(n => n.kind === "agent")) errors.push("至少需要一个 AI 助手 节点。");
  for (const node of graph.nodes) {
    const incoming = graph.edges.filter(edge => edge.to === node.id), outgoing = graph.edges.filter(edge => edge.from === node.id);
    if (incoming.length > 4 || incoming.reduce((sum, edge) => sum + edge.maxChars, 0) > 1000) errors.push(`“${node.title}”最多接收 4 条连线、合计 1000 个字符。`);
    if (node.kind === "agent" && node.selection === "fixed" && !node.agentId) errors.push(`请为“${node.title}”指定 AI 助手。`);
    if (node.kind === "human-review" && !incoming.length) errors.push(`“${node.title}”需要输入才能核对。`);
    if (!outgoing.length && (node.kind !== "human-review" || !incoming.length)) errors.push(`末端“${node.title}”需要是有输入的人工确认。`);
    if (graph.mode === "local-rehearsal" && node.output === "candidates") errors.push(`本机演练不产生待确认文稿，请将“${node.title}”的输出改为模型回复。`);
  }
  if (graph.edges.some(edge => !graph.nodes.some(n => n.id === edge.from) || !graph.nodes.some(n => n.id === edge.to))) errors.push("存在端点已删除的连线。");
  if (graph.edges.some(edge => { const from = graph.nodes.find(n => n.id === edge.from); return edge.source === "candidates" && (!from || from.kind === "human-review" || from.output !== "candidates"); })) errors.push("传递待确认文稿的连线必须来自输出为待确认文稿的 AI 步骤。");
  if (graph.edges.some(edge => reaches(edge.to, edge.from, graph.edges))) errors.push("工作流不能有循环。");
  if (graph.mode === "local-rehearsal") {
    const r = graph.rehearsal;
    if (!r || r.query.trim().length < 2 || r.scopes.some(s => s.fromPage > s.toPage) || r.scopes.reduce((sum, s) => sum + s.toPage - s.fromPage + 1, 0) > 120) errors.push("请填写演练查询并核对资料页码，合计最多 120 页。");
  }
  return [...new Set(errors)];
}

export default function WorkflowsCenter() {
  const w = useWorkspace();
  const [overviewOpen,setOverviewOpen]=useState(true);
  const [plannerOpen, setPlannerOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [workshopOpen, setWorkshopOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false), [reviewDestination, setReviewDestination] = useState<ReviewTarget | null>(null);
  useEffect(()=>{const section=w.workflowSection;if(!section)return;setReviewOpen(section==='review');setWorkshopOpen(section==='content');setSourceOpen(section==='sources');setRulesOpen(section==='rules');w.setWorkflowSection(null);},[w.workflowSection]);
  const reviewTrigger = useRef<HTMLElement | null>(null), reviewOpening = useRef(false);
  const [sourcePrefill, setSourcePrefill] = useState<SourceCandidatePrefill | null>(null);
  const plannerTrigger = useRef<HTMLElement | null>(null);
  const sourceTrigger = useRef<HTMLElement | null>(null);
  const rulesTrigger = useRef<HTMLElement | null>(null);
  const workshopTrigger = useRef<HTMLElement | null>(null);
  const initialSelection = useRef(w.workflowSelection);
  const [data, setData] = useState<WorkflowsState | null>(null);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [workflowId, setWorkflowId] = useState<string | null>(initialSelection.current?.workflowId ?? null);
  const [runId, setRunId] = useState<string | null>(initialSelection.current?.runId ?? null);
  const [draft, setDraft] = useState<WorkflowInput | null>(null), [savedRevision, setSavedRevision] = useState<number | null>(null), [savedText, setSavedText] = useState("");
  const [run, setRun] = useState<WorkflowRunView | null>(null), [runLoading, setRunLoading] = useState(false);
  const [view, setView] = useState<"edit" | "run">(initialSelection.current?.runId ? "run" : "edit");
  const [selection, setSelection] = useState<Selection>(null);
  const [camera, setCamera] = useState<Camera>({ x: 45, y: 60, zoom: 1 });
  const [connection, setConnection] = useState<Connection | null>(null), [canvasMenu, setCanvasMenu] = useState<CanvasMenu | null>(null);
  const [immersive, setImmersive] = useState(false), [fullscreenFallback, setFullscreenFallback] = useState(false);
  const [runPreview, setRunPreview] = useState<WorkflowRunPreview | null>(null), [runAcknowledged, setRunAcknowledged] = useState(false), [snapshotAcknowledged, setSnapshotAcknowledged] = useState(false);
  const [acceptUnknownPricing, setAcceptUnknownPricing] = useState(false), [reviewNote, setReviewNote] = useState(""), [reviewAcknowledged, setReviewAcknowledged] = useState(false), [reviewExpanded, setReviewExpanded] = useState(false);
  const [pending, setPending] = useState<Pending[]>([]);
  const canvasRef = useRef<HTMLDivElement>(null), mounted = useRef(true), requestSequence = useRef(0), runSequence = useRef(0), mutating = useRef(false), pendingRef = useRef<Pending[]>([]);
  const gesture = useRef<{ kind: "node" | "pan" | "context"; pointer: number; startX: number; startY: number; originX: number; originY: number; id?: string; zoom: number; started: number; moved: boolean; selection?: Selection } | null>(null);
  const connectionRef = useRef<Connection | null>(null), connectionDrag = useRef<{ pointer: number; x: number; y: number; moved: boolean } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null), fullscreenOwned = useRef(false), fullscreenDesired = useRef(false), fullscreenInFlight = useRef(false), fullscreenExiting = useRef(false), fullscreenObserved = useRef(false);
  const draftRef = useRef(draft); draftRef.current = draft;
  const dirty = Boolean(draft && (!savedText || JSON.stringify(draft) !== savedText));
  const graph: WorkflowInput | null = view === "run" ? run?.definition ?? null : draft;
  const selectedNode = selection?.kind === "node" ? graph?.nodes.find(node => node.id === selection.id) : undefined;
  const selectedEdge = selection?.kind === "edge" ? graph?.edges.find(edge => edge.id === selection.id) : undefined;
  const selectedView = selectedNode && view === "run" ? run?.nodes.find(n => n.node.id === selectedNode.id) : undefined;
  const savedDefinition = data?.workflows.find(d => d.id === workflowId);
  useAssistantSurface(useCallback(()=>savedDefinition&&!dirty&&view==='edit'?{
    title:savedDefinition.title+' · v'+savedDefinition.revision,
    workflow:{kind:'workflow' as const,id:savedDefinition.id,revision:savedDefinition.revision}
  }:{},[savedDefinition,dirty,view]));
  const workflowRuns = (data?.runs ?? []).filter(r => r.workflowId === workflowId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const errors = draft ? graphErrors(draft) : [];
  const blockedByPending = pending.length > 0;

  function updateConnection(next: Connection | null) { connectionRef.current = next; setConnection(next); }
  function clearConnection() { connectionDrag.current = null; updateConnection(null); }

  function adopt(definition: WorkflowDefinition) {
    const next = inputOf(definition);
    setDraft(next); setOverviewOpen(false); setSavedText(JSON.stringify(next)); setSavedRevision(definition.revision);
    setSelection(next.nodes[0] ? { kind: "node", id: next.nodes[0].id } : null); clearConnection();
  }
  async function refreshState(showLoading = false) {
    const sequence = ++requestSequence.current;
    if (showLoading && mounted.current) setLoading(true);
    try {
      const next = await api<WorkflowsState>("/workflows/state", "GET", undefined, AbortSignal.timeout(10000));
      if (mounted.current && sequence === requestSequence.current) { setData(next); setError(""); }
      return next;
    } catch (e) { if (mounted.current && sequence === requestSequence.current) setError("无法读取工作流：" + (e as Error).message); return null; }
    finally { if (mounted.current && sequence === requestSequence.current) setLoading(false); }
  }
  async function refreshRun(id: string, showLoading = false) {
    const sequence = ++runSequence.current;
    if (showLoading && mounted.current) setRunLoading(true);
    try {
      const next = await api<WorkflowRunView>("/workflows/runs/" + encodeURIComponent(id), "GET", undefined, AbortSignal.timeout(10000));
      if (mounted.current && sequence === runSequence.current) { setRun(next); setError(""); }
      return next;
    } catch (e) { if (mounted.current && sequence === runSequence.current) setError("无法读取运行记录：" + (e as Error).message); return null; }
    finally { if (mounted.current && sequence === runSequence.current) setRunLoading(false); }
  }
  useEffect(() => {
    mounted.current = true;
    void (async () => {
      const next = await refreshState(true);
      if (!mounted.current || !next) return;
      const original = next.workflows.find(d => d.id === initialSelection.current?.workflowId);
      if (original) { adopt(original); if (initialSelection.current?.runId) await refreshRun(initialSelection.current.runId, true); }
      else if (initialSelection.current?.workflowId) { setWorkflowId(null); setRunId(null); setView("edit"); w.setWorkflowSelection(null); }
    })();
    return () => { mounted.current = false; requestSequence.current++; runSequence.current++; };
  }, []);
  useEffect(() => {
    if (reviewOpen || !runId || !run || !run.nodes.some(n => ["starting", "running", "awaiting-confirmation", "sending", "stopping", "stop-unconfirmed", "settling"].includes(n.status))) return;
    const timer = window.setInterval(() => void refreshRun(runId), 6000);
    return () => window.clearInterval(timer);
  }, [runId, run, reviewOpen]);
  useEffect(() => {
    if (!pending.length && !dirty) return;
    const warn = () => window.confirm(pending.length ? "本页有结果未确认的操作。离开后无法保留同次重试内容，请先查询／重试或核对状态。仍要离开吗？" : "工作流有未保存的修改。离开将丢失这些修改，继续吗？");
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    w.setNavigationGuard(warn); window.addEventListener("beforeunload", beforeUnload);
    return () => { w.setNavigationGuard(null); window.removeEventListener("beforeunload", beforeUnload); };
  }, [pending, dirty]);
  useEffect(() => { setReviewNote(""); setReviewAcknowledged(false); setReviewExpanded(false); }, [selection?.id, runId]);
  useEffect(() => { setSnapshotAcknowledged(false); setAcceptUnknownPricing(false); }, [runId]);
  useEffect(() => { if (graph) window.requestAnimationFrame(() => fitNodes(graph.nodes)); }, [workflowId, runId, view, Boolean(graph)]);
  useEffect(() => {
    if (!runPreview) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape" && !mutating.current) setRunPreview(null); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [runPreview]);

  function begin() { if (mutating.current || !w.beginMutation()) return false; mutating.current = true; setBusy(true); setError(""); setNotice(""); return true; }
  function end() { mutating.current = false; if (mounted.current) setBusy(false); w.endMutation(); }
  function remember(op: Pending) { pendingRef.current = [...pendingRef.current.filter(p => p.kind !== op.kind), op]; setPending(pendingRef.current); }
  function forget(kind: Pending["kind"]) { pendingRef.current = pendingRef.current.filter(p => p.kind !== kind); if (mounted.current) setPending(pendingRef.current); }
  async function sendOperation(op: Pending) {
    if (!begin()) return;
    try {
      const existing = pendingRef.current.find(p => p.kind === op.kind);
      if (existing && existing.body.operationId !== op.body.operationId) { setError("已有结果未确认的同类操作，请先查询／重试原操作。"); return; }
      remember(op);
      const result = await api<WorkflowDefinition | WorkflowRunView>(op.path, "POST", op.body, AbortSignal.timeout(30000));
      forget(op.kind);
      if (!mounted.current) return;
      if (op.kind === "create") {
        const definition = result as WorkflowDefinition;
        setWorkflowId(definition.id); setRunId(null); setRun(null); setView("edit"); adopt(definition);
        w.setWorkflowSelection({ workflowId: definition.id, runId: null });
      } else {
        const next = result as WorkflowRunView;
        setWorkflowId(next.run.workflowId); setRunId(next.run.id); setRun(next); setView("run");
        setSelection(next.nodes[0] ? { kind: "node", id: next.nodes[0].node.id } : null);
        w.setWorkflowSelection({ workflowId: next.run.workflowId, runId: next.run.id });
        setRunPreview(null); setRunAcknowledged(false); setReviewAcknowledged(false); setReviewNote("");
      }
      setNotice(op.label + "已确认。");
      await refreshState();
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        forget(op.kind);
        if (op.kind === "run") setRunPreview(null);
        if (op.kind === "review" && runId) { await refreshRun(runId); setReviewAcknowledged(false); }
        if (mounted.current) setError((e as Error).message);
      }
      else if (mounted.current) {
        if (op.kind === "run") setRunPreview(null);
        setError(op.label + "的结果尚未确认：" + (e as Error).message + "。请查询／重试同次操作；本页保留原操作 ID 和内容。");
      }
    } finally { end(); }
  }
  function canLeaveDraft() { return !dirty || window.confirm("当前修改尚未保存，切换后会丢失。继续吗？"); }
  function openReview() {
    if (busy || blockedByPending || runPreview || loading) return;
    reviewTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCanvasMenu(null); clearConnection(); setReviewOpen(true);
  }
  function closeReview() { setReviewOpen(false); window.requestAnimationFrame(() => reviewTrigger.current?.focus()); }
  async function openReviewTarget(target: ReviewTarget) {
    if (reviewOpening.current) return;
    if (target.kind === "workflow") {
      if (busy || blockedByPending || (workflowId !== target.workflowId && !w.confirmNavigation())) return;
      reviewOpening.current = true;
      try {
        const next = await api<WorkflowRunView>("/workflows/runs/" + encodeURIComponent(target.runId), "GET", undefined, AbortSignal.timeout(10000));
        if (next.run.id !== target.runId || next.run.workflowId !== target.workflowId || (target.nodeId && !next.nodes.some(node => node.node.id === target.nodeId))) throw Error("指定运行或节点已不存在。");
        if (!mounted.current) return;
        if (workflowId !== target.workflowId || !draft) {
          const latest = await refreshState();
          const definition = latest?.workflows.find(value => value.id === target.workflowId);
          if (!mounted.current) return;
          if (!definition) throw Error("指定工作流定义已不存在，无法安全切换画布。");
          adopt(definition);
        }
        runSequence.current++;
        setWorkflowId(target.workflowId); setRunId(target.runId); setRun(next); setView("run"); setOverviewOpen(false); clearConnection();
        setSelection(target.nodeId ? { kind: "node", id: target.nodeId } : next.nodes[0] ? { kind: "node", id: next.nodes[0].node.id } : null);
        w.setWorkflowSelection({ workflowId: target.workflowId, runId: target.runId }); setError(""); setReviewOpen(false);
      } catch (e) { if (mounted.current) { setReviewOpen(false); setError("无法定位指定运行记录：" + (e as Error).message + " 请刷新审查列表。"); } }
      finally { reviewOpening.current = false; }
      return;
    }
    if (target.kind === "work-item") { if (w.openWorkforceEntry({ itemId: target.itemId, revision: target.revision })) setReviewOpen(false); return; }
    if (target.kind === "execution") { if (w.openHarnessEntry({ conversationId: target.conversationId, executionId: target.executionId, legacySessionId: target.conversationId ? undefined : target.executionId })) setReviewOpen(false); return; }
    if (target.kind === "model" || target.kind === "budget") { if (w.openReviewModels()) setReviewOpen(false); return; }
    if (target.kind === "gap") return;
    setReviewDestination(target); setReviewOpen(false);
    if (target.kind === "source") { setSourcePrefill(null); setSourceOpen(true); }
    else if (target.kind === "rule") setRulesOpen(true);
    else if (target.kind === "document") setWorkshopOpen(true);
    else if (target.kind === "planner") setPlannerOpen(true);
  }
  function openPlanner() {
    if (busy || blockedByPending || runPreview || loading || !data) return;
    plannerTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCanvasMenu(null); clearConnection(); setReviewDestination(null); setPlannerOpen(true);
  }
  function closePlanner() { setPlannerOpen(false); window.requestAnimationFrame(() => plannerTrigger.current?.focus()); }
  function openSources() {
    if (busy || blockedByPending || runPreview || loading || !data) return;
    sourceTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCanvasMenu(null); clearConnection(); setSourcePrefill(null); setReviewDestination(null); setSourceOpen(true);
  }
  function closeSources() { setSourceOpen(false); setSourcePrefill(null); window.requestAnimationFrame(() => sourceTrigger.current?.focus()); }
  function openRules() {
    if (busy || blockedByPending || runPreview || loading || !data) return;
    rulesTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCanvasMenu(null); clearConnection(); setReviewDestination(null); setRulesOpen(true);
  }
  function closeRules() { setRulesOpen(false); window.requestAnimationFrame(() => rulesTrigger.current?.focus()); }
  function openWorkshop() {
    if (busy || blockedByPending || runPreview || loading || !data) return;
    workshopTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCanvasMenu(null); clearConnection(); setReviewDestination(null); setWorkshopOpen(true);
  }
  function closeWorkshop() { setWorkshopOpen(false); window.requestAnimationFrame(() => workshopTrigger.current?.focus()); }
  function sourceFromRule(prefill: SourceCandidatePrefill) {
    setRulesOpen(false); sourceTrigger.current = rulesTrigger.current; setSourcePrefill(prefill); setSourceOpen(true);
  }
  function useObservedWorkflow(definition: WorkflowDefinition) {
    if (busy || blockedByPending || !canLeaveDraft()) return false;
    runSequence.current++; setWorkflowId(definition.id); setRunId(null); setRun(null); setView("edit"); adopt(definition); setError("");
    setNotice("已打开新建的工作流定义；请核对后再决定是否运行。");
    w.setWorkflowSelection({ workflowId: definition.id, runId: null });
    void refreshState(); return true;
  }
  function usePlannedDraft(next: WorkflowInput) {
    if (busy || blockedByPending || !canLeaveDraft()) return false;
    runSequence.current++; setWorkflowId(null); setRunId(null); setRun(null); setDraft(next); setSavedText(""); setSavedRevision(null); setView("edit");
    setOverviewOpen(true); setSelection(next.nodes[0] ? { kind: "node", id: next.nodes[0].id } : null); clearConnection(); setError("");
    setNotice("已载入新工作流草稿，尚未保存；请核对并调整步骤后保存。"); w.setWorkflowSelection(null);
    window.requestAnimationFrame(() => fitNodes(next.nodes)); return true;
  }
  function selectWorkflow(definition: WorkflowDefinition) {
    if (busy || blockedByPending || !canLeaveDraft()) return;
    runSequence.current++; setWorkflowId(definition.id); setRunId(null); setRun(null); setView("edit"); adopt(definition); setError(""); setNotice("");
    w.setWorkflowSelection({ workflowId: definition.id, runId: null });
  }
  function startNew() {
    if (busy || blockedByPending || !canLeaveDraft()) return;
    runSequence.current++; const next = blankWorkflow();setOverviewOpen(true); setWorkflowId(null); setRunId(null); setRun(null); setDraft(next); setSavedText(""); setSavedRevision(null); setView("edit"); setSelection({ kind: "node", id: next.nodes[0].id }); clearConnection(); setError(""); setNotice(""); w.setWorkflowSelection(null); window.requestAnimationFrame(() => fitNodes(next.nodes));
  }
  async function selectRun(id: string) {
    if (!workflowId || busy || blockedByPending) return;
    setRunId(id); setRun(null); setView("run"); setSelection(null); clearConnection(); w.setWorkflowSelection({ workflowId, runId: id });
    const next = await refreshRun(id, true);
    if (next && mounted.current) setSelection(next.nodes[0] ? { kind: "node", id: next.nodes[0].node.id } : null);
  }
  async function generateTemplate() {
    if (!draft || blockedByPending || !begin()) return;
    try {
      if (draft.goal.trim().length < 2 || draft.title.trim().length < 2) { setError("请先填写标题和至少两个字的目标。"); return; }
      if (!window.confirm("将按固定模板替换当前画布上的节点和连线，并使用使用 AI 模型模式。继续吗？")) return;
      const next = await api<WorkflowInput>("/workflows/template", "POST", { title: draft.title, goal: draft.goal, sourceText: draft.sourceText, projectId: draft.projectId }, AbortSignal.timeout(10000));
      if (mounted.current) { setDraft(next);setOverviewOpen(false); setSelection(next.nodes[0] ? { kind: "node", id: next.nodes[0].id } : null); clearConnection(); setNotice("已生成固定模板草案，可以继续编辑；此操作没有调用规划模型。"); window.requestAnimationFrame(() => fitNodes(next.nodes)); }
    } catch (e) { if (mounted.current) setError("无法生成模板：" + (e as Error).message); }
    finally { end(); }
  }
  async function save() {
    if (!draft || busy || blockedByPending) return;
    const problems = graphErrors(draft);
    if (draft.mode === "local-rehearsal" && w.state.profile.targetYear !== 2026 && !draft.rehearsal?.allowReferenceYear) problems.push("当前目标年度与 2026 年资料不同，请确认仅作基础参考。");
    if (problems.length) { setError(problems.join(" ")); return; }
    if (!workflowId) { void sendOperation({ kind: "create", path: "/workflows", body: { ...draft, operationId: crypto.randomUUID() }, label: "工作流创建" }); return; }
    if (workflowRuns.some(r => !r.cancelled) && !window.confirm("保存新定义会停止该流程未完成的旧运行；历史运行仍使用旧快照。继续保存吗？")) return;
    if (!begin()) return;
    try {
      const next = await api<WorkflowDefinition>("/workflows/" + encodeURIComponent(workflowId), "PUT", { ...draft, revision: savedRevision }, AbortSignal.timeout(15000));
      if (mounted.current) { adopt(next); setNotice("定义已保存；未完成的旧运行会停止，运行记录不会改写。"); }
      await refreshState();
      if (runId) await refreshRun(runId);
    } catch (e) { await refreshState(); if (mounted.current) setError("保存结果未确认，请核对当前定义和版本：" + (e as Error).message); }
    finally { end(); }
  }
  async function previewRun() {
    if (!workflowId || !savedRevision || dirty || blockedByPending || !begin()) return;
    try {
      const preview = await api<WorkflowRunPreview>("/workflows/" + encodeURIComponent(workflowId) + "/run-preview", "POST", { revision: savedRevision }, AbortSignal.timeout(30000));
      if (mounted.current) { setRunAcknowledged(false); setRunPreview(preview); }
    } catch (e) { if (mounted.current) setError("无法预览本次分工：" + (e as Error).message); }
    finally { end(); }
  }
  function createRun() {
    if (!workflowId || !runPreview || !runAcknowledged || dirty || blockedByPending) return;
    void sendOperation({ kind: "run", path: "/workflows/" + encodeURIComponent(workflowId) + "/runs", body: { previewId: runPreview.id, payloadHash: runPreview.payloadHash, operationId: crypto.randomUUID(), acknowledge: true }, label: "新运行", workflowId });
  }
  async function cancelRun() {
    if (!run || blockedByPending || !window.confirm("请求取消此运行？未完成步骤将停止，实际状态以刷新结果为准。") || !begin()) return;
    try { const next = await api<WorkflowRunView>("/workflows/runs/" + encodeURIComponent(run.run.id) + "/cancel", "POST", {}, AbortSignal.timeout(15000)); if (mounted.current) { setRun(next); setNotice("已请求取消，请查看各步骤的实际状态。"); } await refreshState(); }
    catch (e) { await refreshRun(run.run.id); if (mounted.current) setError("取消结果未确认，请刷新运行状态：" + (e as Error).message); }
    finally { end(); }
  }
  async function prepareNext() {
    if (!run || !workflowId || !snapshotAcknowledged || blockedByPending) return;
    const nextId = run.readyNodeIds[0], nextNode = run.nodes.find(node => node.node.id === nextId);
    if (!nextNode) { setError("当前没有可准备的步骤，请刷新运行状态。"); return; }
    setSelection({ kind: "node", id: nextId });
    if (nextNode.node.kind === "human-review") { setNotice("请展开右侧核对内容，核对后选择批准或拒绝。"); return; }
    if (!nextNode.canPrepare) { setError(nextNode.reason || "当前步骤还不能准备，请刷新运行状态。"); return; }
    if (!begin()) return;
    let launch: WorkforceLaunch | null = null;
    try { launch = await api<WorkforceLaunch>(`/workflows/runs/${encodeURIComponent(run.run.id)}/nodes/${encodeURIComponent(nextId)}/prepare`, "POST", { acceptUnknownPricing }, AbortSignal.timeout(30000)); }
    catch (e) { await refreshRun(run.run.id); if (mounted.current) setError("准备未完成：" + (e as Error).message + "。请核对运行状态后再准备；此操作不会直接启动执行。"); }
    finally { end(); }
    if (launch && mounted.current) {
      const conversationId = launch.preview.input.conversationId;
      if (!conversationId) { setError("预览缺少会话标识，请刷新运行状态。"); return; }
      w.setWorkflowSelection({ workflowId, runId: run.run.id });
      w.openHarnessEntry({ conversationId, preview: launch.preview, workflow:{workflowId,runId:run.run.id} });
    }
  }
  function review(node: FlowNodeView, decision: "approve" | "reject") {
    if (!run || !node.reviewTarget || !reviewAcknowledged || !reviewExpanded || blockedByPending) return;
    void sendOperation({ kind: "review", path: `/workflows/runs/${encodeURIComponent(run.run.id)}/nodes/${encodeURIComponent(node.node.id)}/review`, body: { digest: node.reviewTarget.digest, decision, note: reviewNote, operationId: crypto.randomUUID(), acknowledge: true }, label: "人工确认", workflowId: run.run.workflowId });
  }
  function openConversation(node: FlowNodeView) {
    const conversationId = node.workItem?.item.conversationId;
    if (!conversationId || !run) return;
    w.setWorkflowSelection({ workflowId: run.run.workflowId, runId: run.run.id });
    w.openHarnessEntry({ conversationId, workflow:{workflowId:run.run.workflowId,runId:run.run.id} });
  }

  function patchNode(id: string, patch: Partial<FlowNode>) { if (view !== "edit" || busy || blockedByPending) return; setDraft(old => old ? { ...old, nodes: old.nodes.map(n => n.id === id ? { ...n, ...patch } : n) } : old); }
  function patchEdge(id: string, patch: Partial<FlowEdge>) { if (view !== "edit" || busy || blockedByPending) return; setDraft(old => old ? { ...old, edges: old.edges.map(e => e.id === id ? { ...e, ...patch } : e) } : old); }
  const clampCoordinate = (value: number) => Math.max(-5000, Math.min(5000, Math.round(value)));
  function addNode(kind: FlowNode["kind"], point?: Point) {
    const current = draftRef.current;
    if (view !== "edit" || !current || busy || blockedByPending || current.nodes.length >= 12) return;
    const index = current.nodes.length, node = newNode(kind, clampCoordinate(point?.x ?? 80 + (index % 3) * 260), clampCoordinate(point?.y ?? 70 + Math.floor(index / 3) * 190));
    setDraft({ ...current, nodes: [...current.nodes, node] }); setSelection({ kind: "node", id: node.id }); clearConnection();
    setNotice("已添加步骤。请通过输出和输入圆点连接，并在右侧填写任务。");
  }
  function copyNode(id: string) {
    const current = draftRef.current, original = current?.nodes.find(node => node.id === id);
    if (view !== "edit" || !current || !original || busy || blockedByPending || current.nodes.length >= 12) return;
    const node = { ...original, id: crypto.randomUUID(), x: clampCoordinate(original.x + 40), y: clampCoordinate(original.y + 40) };
    setDraft({ ...current, nodes: [...current.nodes, node] }); setSelection({ kind: "node", id: node.id }); clearConnection();
    setNotice("已复制步骤设置；请为新步骤连接输入与输出。");
  }
  function removeNode(id: string) {
    const current = draftRef.current;
    if (view !== "edit" || !current || busy || blockedByPending || !window.confirm("删除节点及其关联连线？")) return;
    setDraft({ ...current, nodes: current.nodes.filter(n => n.id !== id), edges: current.edges.filter(e => e.from !== id && e.to !== id) }); setSelection(null); clearConnection();
  }
  function removeEdge(id: string) {
    const current = draftRef.current;
    if (view !== "edit" || !current || busy || blockedByPending) return;
    setDraft({ ...current, edges: current.edges.filter(e => e.id !== id) }); setSelection(null); clearConnection();
  }
  function worldPoint(x: number, y: number): Point {
    const rect = canvasRef.current?.getBoundingClientRect();
    return rect ? { x: (x - rect.left - camera.x) / camera.zoom, y: (y - rect.top - camera.y) / camera.zoom } : { x: 0, y: 0 };
  }
  function portFromElement(element: Element | null): Port | null {
    const target = element?.closest<HTMLElement>("[data-flow-port]");
    if (!target || !canvasRef.current?.contains(target) || !target.dataset.flowNode || !target.dataset.flowPort) return null;
    if (target.dataset.direction === "in" && inputs.includes(target.dataset.flowPort as InputPort)) return { nodeId: target.dataset.flowNode, direction: "in", port: target.dataset.flowPort as InputPort };
    if (target.dataset.direction === "out" && outputs.includes(target.dataset.flowPort as OutputPort)) return { nodeId: target.dataset.flowNode, direction: "out", port: target.dataset.flowPort as OutputPort };
    return null;
  }
  function completeConnection(target: Port) {
    const active = connectionRef.current, current = draftRef.current;
    if (!active || view !== "edit" || !current || busy || blockedByPending) { clearConnection(); return; }
    if (target.direction === active.anchor.direction) { setError("请选择另一侧的接口：输出连接输入。"); return; }
    const from = active.anchor.direction === "out" ? active.anchor : target as Extract<Port, { direction: "out" }>;
    const to = active.anchor.direction === "in" ? active.anchor : target as Extract<Port, { direction: "in" }>;
    const original = active.edgeId ? current.edges.find(edge => edge.id === active.edgeId) : undefined;
    if (active.edgeId && !original) { clearConnection(); return; }
    const producer = current.nodes.find(node => node.id === from.nodeId);
    if (!producer) { clearConnection(); return; }
    const remaining = 1000 - current.edges.filter(edge => edge.to === to.nodeId && edge.id !== active.edgeId).reduce((sum, edge) => sum + edge.maxChars, 0);
    if (!original && remaining < 50) { setError("目标节点的传递字符上限已用完，请先调整现有连线。"); clearConnection(); return; }
    const edge: FlowEdge = { id: original?.id ?? crypto.randomUUID(), from: from.nodeId, to: to.nodeId, fromPort: from.port, toPort: to.port, source: original?.source ?? (producer.kind === "agent" ? producer.output : "response"), maxChars: original?.maxChars ?? Math.min(400, remaining) };
    const problem = connectionError(edge, current);
    if (problem) { setError(`${problem}${original ? " 原连线已保留。" : ""}`); clearConnection(); return; }
    setDraft({ ...current, edges: original ? current.edges.map(item => item.id === original.id ? edge : item) : [...current.edges, edge] });
    setSelection({ kind: "edge", id: edge.id }); clearConnection(); setError(""); setNotice(original ? "连线已改接，传递内容和字符上限保持不变。" : "已连接。可在右侧设置传递内容和字符上限。");
  }
  function activatePort(port: Port) {
    if (view !== "edit" || busy || blockedByPending) return;
    const active = connectionRef.current;
    if (active && active.anchor.direction !== port.direction) { completeConnection(port); return; }
    if (active?.edgeId) { setError("请选择另一侧的接口：输出连接输入。"); return; }
    setError(""); updateConnection({ anchor: port, moving: port.direction === "out" ? "to" : "from", point: null, target: null });
  }
  function portPointerDown(e: React.PointerEvent, port: Port) {
    if (e.button !== 0 || view !== "edit" || busy || blockedByPending) return;
    e.preventDefault(); e.stopPropagation(); setCanvasMenu(null);
    const active = connectionRef.current;
    if (active && active.anchor.direction !== port.direction) { completeConnection(port); return; }
    if (active?.edgeId) { setError("请选择另一侧的接口：输出连接输入。"); return; }
    activatePort(port); connectionDrag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
  }
  function beginReconnect(edge: FlowEdge, end: "from" | "to") {
    if (view !== "edit" || busy || blockedByPending) return;
    const anchor: Port = end === "from" ? { nodeId: edge.to, direction: "in", port: edge.toPort ?? "in" } : { nodeId: edge.from, direction: "out", port: edge.fromPort ?? "out" };
    updateConnection({ anchor, moving: end, edgeId: edge.id, point: null, target: null }); setError(""); setCanvasMenu(null);
  }
  function edgeHandlePointerDown(e: React.PointerEvent, edge: FlowEdge, end: "from" | "to") {
    if (e.button !== 0 || view !== "edit" || busy || blockedByPending) return;
    e.preventDefault(); e.stopPropagation(); beginReconnect(edge, end);
    connectionDrag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
  }
  useEffect(() => {
    const move = (event: PointerEvent) => {
      const active = connectionRef.current, drag = connectionDrag.current;
      if (!active || (drag && drag.pointer !== event.pointerId)) return;
      if (drag && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) drag.moved = true;
      const target = portFromElement(document.elementFromPoint(event.clientX, event.clientY));
      updateConnection({ ...active, point: worldPoint(event.clientX, event.clientY), target: target?.direction !== active.anchor.direction ? target : null });
    };
    const up = (event: PointerEvent) => {
      const drag = connectionDrag.current, active = connectionRef.current;
      if (!drag || drag.pointer !== event.pointerId || !active) return;
      connectionDrag.current = null;
      if (!drag.moved) { updateConnection({ ...active, point: null, target: null }); return; }
      const target = portFromElement(document.elementFromPoint(event.clientX, event.clientY));
      if (target && target.direction !== active.anchor.direction) completeConnection(target);
      else { setError(active.edgeId ? "未接到另一侧接口，原连线已保留。" : "未接到另一侧接口，已取消本次连接。"); clearConnection(); }
    };
    const cancel = () => { if (connectionRef.current) clearConnection(); gesture.current = null; };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", cancel); window.addEventListener("blur", cancel);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cancel); window.removeEventListener("blur", cancel); };
  }, [view, busy, blockedByPending, camera]);
  useEffect(() => { if (view !== "edit" || busy || blockedByPending) clearConnection(); }, [view, busy, blockedByPending]);
  function selectionFromElement(element: Element | null): Selection {
    const edge = element?.closest<HTMLElement>("[data-flow-edge]")?.dataset.flowEdge;
    const node = element?.closest<HTMLElement>("[data-flow-node-card]")?.dataset.flowNodeCard;
    return edge ? { kind: "edge", id: edge } : node ? { kind: "node", id: node } : null;
  }
  function openCanvasMenu(x: number, y: number, selected: Selection) {
    clearConnection(); setSelection(selected); setCanvasMenu({ x, y, point: worldPoint(x, y), selection: selected });
  }
  function gestureStart(e: React.PointerEvent, kind: "node" | "pan", node?: FlowNode) {
    if (e.button !== 0 || (kind === "node" && (view !== "edit" || busy || blockedByPending))) return;
    e.preventDefault(); e.stopPropagation(); setCanvasMenu(null);
    gesture.current = { kind, pointer: e.pointerId, startX: e.clientX, startY: e.clientY, originX: kind === "node" ? node!.x : camera.x, originY: kind === "node" ? node!.y : camera.y, id: node?.id, zoom: camera.zoom, started: performance.now(), moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
    if (node) setSelection({ kind: "node", id: node.id });
  }
  function rightGestureStart(e: React.PointerEvent) {
    if (e.button !== 2) return;
    e.preventDefault(); e.stopPropagation(); setCanvasMenu(null); clearConnection();
    gesture.current = { kind: "context", pointer: e.pointerId, startX: e.clientX, startY: e.clientY, originX: camera.x, originY: camera.y, zoom: camera.zoom, started: performance.now(), moved: false, selection: selectionFromElement(e.target as Element) };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function gestureMove(e: React.PointerEvent) {
    const g = gesture.current; if (!g || g.pointer !== e.pointerId) return;
    const dx = e.clientX - g.startX, dy = e.clientY - g.startY;
    if (Math.hypot(dx, dy) > 4) g.moved = true;
    if (!g.moved) return;
    if (g.kind === "pan" || g.kind === "context") setCamera(old => ({ ...old, x: g.originX + dx, y: g.originY + dy }));
    else if (g.id) patchNode(g.id, { x: clampCoordinate(g.originX + dx / g.zoom), y: clampCoordinate(g.originY + dy / g.zoom) });
  }
  function gestureEnd(e: React.PointerEvent) {
    const g = gesture.current; if (!g || g.pointer !== e.pointerId) return;
    gesture.current = null;
    if (g.kind === "context" && !g.moved && performance.now() - g.started < 500) openCanvasMenu(e.clientX, e.clientY, g.selection ?? null);
  }
  function zoom(delta: number, clientX?: number, clientY?: number) {
    const el = canvasRef.current; if (!el) return;
    const rect = el.getBoundingClientRect(), cx = clientX === undefined ? el.clientWidth / 2 : clientX - rect.left, cy = clientY === undefined ? el.clientHeight / 2 : clientY - rect.top;
    setCamera(old => { const next = Math.max(.25, Math.min(2, old.zoom * delta)); return { zoom: next, x: cx - (cx - old.x) * next / old.zoom, y: cy - (cy - old.y) * next / old.zoom }; });
  }
  function fitNodes(nodes: FlowNode[]) {
    const el = canvasRef.current; if (!el || !nodes.length) return;
    const minX = Math.min(...nodes.map(n => n.x)), minY = Math.min(...nodes.map(n => n.y));
    const maxX = Math.max(...nodes.map(n => n.x + nodeWidth)), maxY = Math.max(...nodes.map(n => n.y + nodeHeight));
    const value = Math.max(.25, Math.min(1.3, (el.clientWidth - 100) / (maxX - minX), (el.clientHeight - 100) / (maxY - minY)));
    setCamera({ zoom: value, x: (el.clientWidth - (maxX - minX) * value) / 2 - minX * value, y: (el.clientHeight - (maxY - minY) * value) / 2 - minY * value });
  }
  function fit() { if (graph) fitNodes(graph.nodes); }

  async function syncFullscreen() {
    if (fullscreenInFlight.current) return;
    fullscreenInFlight.current = true;
    try {
      while (true) {
        if (fullscreenDesired.current && mounted.current) {
          if (document.fullscreenElement) { fullscreenObserved.current = true; break; }
          try {
            await document.documentElement.requestFullscreen();
            if (!document.fullscreenElement) {
              if (fullscreenDesired.current && mounted.current) { fullscreenDesired.current = false; setImmersive(false); }
              break;
            }
            fullscreenOwned.current = true; fullscreenObserved.current = true;
          } catch {
            if (fullscreenDesired.current && mounted.current) setFullscreenFallback(true);
            break;
          }
        } else {
          if (fullscreenOwned.current && document.fullscreenElement) {
            fullscreenExiting.current = true;
            try { await document.exitFullscreen(); }
            catch {
              if (document.fullscreenElement && mounted.current) { fullscreenDesired.current = true; setImmersive(true); setError("系统全屏退出未完成，请按 Esc 重试。"); }
              else { fullscreenOwned.current = false; fullscreenObserved.current = false; }
              break;
            }
            finally { fullscreenExiting.current = false; }
          }
          fullscreenOwned.current = false; fullscreenObserved.current = false;
          if (!fullscreenDesired.current || !mounted.current) break;
        }
      }
    } finally { fullscreenInFlight.current = false; }
  }
  function toggleImmersive() {
    setCanvasMenu(null); clearConnection();
    fullscreenDesired.current = !fullscreenDesired.current;
    setImmersive(fullscreenDesired.current); setFullscreenFallback(false); void syncFullscreen();
  }
  useEffect(() => { if (graph) window.requestAnimationFrame(() => window.requestAnimationFrame(() => fitNodes(graph.nodes))); }, [immersive]);
  useEffect(() => {
    const changed = () => {
      if (document.fullscreenElement) { if (fullscreenDesired.current) fullscreenObserved.current = true; }
      else if (fullscreenObserved.current && !fullscreenExiting.current) {
        fullscreenOwned.current = false; fullscreenObserved.current = false; fullscreenDesired.current = false;
        setImmersive(false); setFullscreenFallback(false);
      }
    };
    document.addEventListener("fullscreenchange", changed);
    return () => { document.removeEventListener("fullscreenchange", changed); fullscreenDesired.current = false; void syncFullscreen(); };
  }, []);
  useEffect(() => {
    const el = canvasRef.current; if (!el) return;
    const wheel = (event: WheelEvent) => { event.preventDefault(); zoom(Math.exp(-event.deltaY * .0015), event.clientX, event.clientY); };
    el.addEventListener("wheel", wheel, { passive: false }); return () => el.removeEventListener("wheel", wheel);
  }, [Boolean(graph)]);
  useEffect(() => {
    if (!canvasMenu || !menuRef.current) return;
    const menu = menuRef.current, rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(canvasMenu.x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(canvasMenu.y, window.innerHeight - rect.height - 8))}px`;
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const outside = (event: PointerEvent) => { if (!menu.contains(event.target as Node)) setCanvasMenu(null); };
    const blur = () => setCanvasMenu(null);
    document.addEventListener("pointerdown", outside); window.addEventListener("blur", blur);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("blur", blur); };
  }, [canvasMenu]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (runPreview || plannerOpen || sourceOpen || rulesOpen || workshopOpen || reviewOpen) return;
      if (event.key === "Escape") {
        if (canvasMenu) { event.preventDefault(); event.stopPropagation(); setCanvasMenu(null); canvasRef.current?.focus(); return; }
        if (connectionRef.current) { event.preventDefault(); event.stopPropagation(); clearConnection(); return; }
        if (immersive && !document.querySelector('[role="dialog"]')) { event.preventDefault(); event.stopPropagation(); void toggleImmersive(); return; }
      }
      const target = event.target instanceof Element ? event.target : null;
      if (event.shiftKey && event.key === "F10" && target && canvasRef.current?.contains(target)) {
        const rect = canvasRef.current.getBoundingClientRect(); event.preventDefault(); openCanvasMenu(rect.left + rect.width / 2, rect.top + rect.height / 2, selectionFromElement(target)); return;
      }
      if ((event.key === "Delete" || event.key === "Backspace") && view === "edit" && !busy && !blockedByPending && selection?.kind === "edge" && target && canvasRef.current?.contains(target) && !target.closest('input,textarea,select,[contenteditable="true"],[role="dialog"]') && !document.querySelector('[role="dialog"]')) {
        event.preventDefault(); removeEdge(selection.id);
      }
    };
    window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [view, busy, blockedByPending, selection, canvasMenu, immersive, runPreview, plannerOpen, sourceOpen, rulesOpen, workshopOpen, reviewOpen, camera]);

  return <div className="flows-center">
    <header className="flows-heading"><div><h1>工作流</h1><p>写下目标，添加步骤并连线，再确认分工和运行。</p></div><div className="planner-heading-actions"><button className="flows-primary" disabled={busy || blockedByPending || loading || !data} onClick={openPlanner}><Bot size={15} />AI 规划新工作流</button><button className="flows-button" disabled={busy} onClick={() => { void refreshState(true); if (runId) void refreshRun(runId); }}><RefreshCw size={15} />刷新状态</button><details className="ux-tools"><summary>更多工作流工具</summary><div className="ux-tools-menu"><button className="flows-button" disabled={busy || blockedByPending || loading} onClick={openReview}>检查与人工处理</button><button className="flows-button" disabled={busy || blockedByPending || loading || !data} onClick={openSources}><FileText size={15} />资料来源与更新</button><button className="flows-button" disabled={busy || blockedByPending || loading || !data} onClick={openRules}>自动规则</button><button className="flows-button" disabled={busy || blockedByPending || loading || !data} onClick={openWorkshop}>内容工坊</button></div></details></div></header>
    {error && <div className="flows-alert" role="alert">{error}</div>}{notice && <div className="flows-notice" role="status">{notice}</div>}
    {pending.map(op => <div className="flows-pending" role="alert" key={op.kind}><div><strong>{op.label}结果尚未确认</strong><p>这次操作还没有确认结果。请先查询，避免重复创建。离开页面会丢失这份待处理内容。</p></div><button className="flows-button" disabled={busy} onClick={() => void sendOperation(op)}>查询／重试同次操作</button></div>)}
    <div className={"flows-layout" + (immersive ? " immersive" : "")}>
      <aside className="flows-library"><div className="flows-side-head"><div><h2>我的工作流</h2></div><button className="flows-icon-button" aria-label="新建工作流" title="新建工作流" disabled={busy || blockedByPending} onClick={startNew}><Plus size={17} /></button></div>
        {loading && !data ? <p className="flows-muted">正在读取工作流…</p> : !data ? <div className="flows-empty-small">读取失败。<button className="flows-link" onClick={() => void refreshState(true)}>重试</button></div> : !data.workflows.length ? <div className="flows-empty-small">还没有工作流。点击“新建工作流”，填入想完成的任务。</div> : <div className="flows-list">{data.workflows.map(definition => <button className={"flows-list-item " + (workflowId === definition.id ? "selected" : "")} key={definition.id} disabled={busy || blockedByPending} onClick={() => selectWorkflow(definition)}><span className="flows-list-icon"><GitBranch size={16} /></span><span><strong>{definition.title}</strong><small>版本 {definition.revision} · {modeLabel(definition.mode)}</small></span></button>)}</div>}
        <button className="flows-add-flow" disabled={busy || blockedByPending} onClick={startNew}><Plus size={15} />新建工作流</button>
        {draft && view === "edit" && <section className="flows-side-section"><h3>添加步骤</h3><p>添加步骤后，从右侧圆点拖到下一步的左侧圆点。</p><button disabled={busy || blockedByPending || draft.nodes.length >= 12} onClick={() => addNode("agent")}><Bot size={17} /><span><strong>AI 步骤</strong><small>指定助手或自动安排</small></span><Plus size={15} /></button><button disabled={busy || blockedByPending || draft.nodes.length >= 12} onClick={() => addNode("human-review")}><Users size={17} /><span><strong>人工确认</strong><small>由我检查结果</small></span><Plus size={15} /></button><p>最多 12 个步骤。脚本、网络和并行执行暂未开放。</p></section>}
        {workflowId && <section className="flows-side-section"><h3>运行记录</h3>{!workflowRuns.length ? <p>此流程还没有运行。</p> : <div className="flows-run-list">{workflowRuns.map(item => <button key={item.id} className={runId === item.id && view === "run" ? "selected" : ""} disabled={busy || blockedByPending} onClick={() => void selectRun(item.id)}><span>版本 {item.definitionRevision} · {modeLabel(item.mode)}</span><small>{timeLabel(item.createdAt)}{item.cancelled ? " · 已取消" : ""}</small></button>)}</div>}</section>}
      </aside>
      <section className="flows-main">{!draft ? <div className="flows-welcome"><span className="flows-welcome-icon"><GitBranch size={26} /></span><h2>先建一条工作流</h2><p>点击“新建工作流”自己连步骤，也可以让 AI 帮你规划。</p><div className="planner-heading-actions"><button className="flows-primary" disabled={busy || blockedByPending} onClick={startNew}><Plus size={16} />新建工作流</button><button className="flows-button" disabled={busy || blockedByPending || loading || !data} onClick={openPlanner}><Bot size={15} />AI 规划新工作流</button></div></div> : <>
        <div className="flows-main-head"><div><h2>{view === "run" ? run?.definition.title ?? "运行记录" : draft.title || "未命名工作流"}</h2><p>{view === "run" ? `流程版本 ${run?.run.definitionRevision ?? "—"} · 本次记录对应运行时的流程` : workflowId ? `流程版本 ${savedRevision ?? "—"}${dirty ? " · 有未保存修改" : " · 已保存"}` : "新建草稿 · 尚未保存"}</p></div><div className="flows-head-actions"><div className="flows-tabs"><button disabled={busy || blockedByPending} className={view === "edit" ? "active" : ""} onClick={() => { setView("edit"); setSelection(draft.nodes[0] ? { kind: "node", id: draft.nodes[0].id } : null); }}>流程画布</button><button disabled={!runId || busy || blockedByPending} className={view === "run" ? "active" : ""} onClick={() => { setView("run"); if (run) setSelection(run.nodes[0] ? { kind: "node", id: run.nodes[0].node.id } : null); }}>运行记录</button></div>{view === "edit" && <><button className="flows-button" disabled={busy || blockedByPending} onClick={() => void save()}>保存工作流</button><button className="flows-primary" disabled={busy || blockedByPending || !workflowId || dirty || !savedDefinition} title={dirty ? "请先保存定义" : "预览并锁定运行记录"} onClick={() => void previewRun()}>准备运行 <ArrowRight size={15} /></button></>}</div></div>
        {view === "edit" && <details className="flows-overview-section" open={overviewOpen} onToggle={e=>setOverviewOpen(e.currentTarget.open)}><summary>这条流程要完成什么</summary><fieldset className="flows-overview" disabled={busy || blockedByPending}><div className="flows-form-grid"><label>流程名称<input maxLength={100} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label><label>关联项目<select value={draft.projectId ?? ""} onChange={e => setDraft({ ...draft, projectId: e.target.value || null })}><option value="">不放入项目</option>{draft.projectId && !data?.projects.some(p => p.id === draft.projectId) && <option value={draft.projectId}>原项目不可用</option>}{data?.projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}</select></label></div><label>目标<textarea rows={2} maxLength={600} value={draft.goal} placeholder="例如：整理本章知识点，再检查有没有错误" onChange={e => setDraft({ ...draft, goal: e.target.value })} /></label><label>提供给 AI 的资料（选填） <span>选填 · 直接输入文本，不填写文件路径</span><textarea rows={2} maxLength={600} value={draft.sourceText} placeholder="输入本次工作可使用的背景或资料摘要" onChange={e => setDraft({ ...draft, sourceText: e.target.value })} /></label><div className="flows-overview-foot"><button className="flows-button" disabled={busy || blockedByPending} onClick={() => void generateTemplate()}><FileText size={15} />用默认模板开始</button><p>固定三步：原创草稿 → 审查 → 人工确认；不会调用模型规划。</p></div><div className="flows-mode"><label>如何运行<select value={draft.mode} onChange={e => { const mode = e.target.value as WorkflowInput["mode"]; setDraft({ ...draft, mode, rehearsal: mode === "local-rehearsal" ? draft.rehearsal ?? blankRehearsal() : null }); }}><option value="live">使用 AI 模型</option><option value="local-rehearsal">本机试运行</option></select></label><p>所有 AI 助手 使用同一模式，演练响应为模拟结果。</p></div>
          {draft.mode === "local-rehearsal" && draft.rehearsal && <div className="flows-rehearsal"><strong>全流程演练资料范围</strong><p>资料年度 2026 · 目标年度 {w.state.profile.targetYear} · 合计 {draft.rehearsal.scopes.reduce((sum, s) => sum + Math.max(0, s.toPage - s.fromPage + 1), 0)} / 120 页</p><label>演练查询<input maxLength={120} value={draft.rehearsal.query} onChange={e => setDraft({ ...draft, rehearsal: { ...draft.rehearsal!, query: e.target.value } })} /></label>{draft.rehearsal.scopes.map((scope, index) => <div className="flows-scope" key={index}><label>书籍<select value={scope.bookId} onChange={e => { const scopes = draft.rehearsal!.scopes.map((s, i) => i === index ? { bookId: e.target.value as ReadScope["bookId"], fromPage: 1, toPage: 1 } : s); setDraft({ ...draft, rehearsal: { ...draft.rehearsal!, scopes } }); }}>{(Object.keys(books) as ReadScope["bookId"][]).map(id => <option value={id} key={id}>{books[id]}</option>)}</select></label><label>起始页<input type="number" min={1} max={10000} value={scope.fromPage} onChange={e => { const scopes = draft.rehearsal!.scopes.map((s, i) => i === index ? { ...s, fromPage: Number(e.target.value) } : s); setDraft({ ...draft, rehearsal: { ...draft.rehearsal!, scopes } }); }} /></label><label>结束页<input type="number" min={1} max={10000} value={scope.toPage} onChange={e => { const scopes = draft.rehearsal!.scopes.map((s, i) => i === index ? { ...s, toPage: Number(e.target.value) } : s); setDraft({ ...draft, rehearsal: { ...draft.rehearsal!, scopes } }); }} /></label>{draft.rehearsal!.scopes.length > 1 && <button className="flows-icon-button" aria-label="移除范围" onClick={() => setDraft({ ...draft, rehearsal: { ...draft.rehearsal!, scopes: draft.rehearsal!.scopes.filter((_, i) => i !== index) } })}><Trash2 size={15} /></button>}</div>)}<button className="flows-link" disabled={draft.rehearsal.scopes.length >= 6} onClick={() => setDraft({ ...draft, rehearsal: { ...draft.rehearsal!, scopes: [...draft.rehearsal!.scopes, { bookId: "accounting", fromPage: 1, toPage: 1 }] } })}>＋ 添加书页范围</button>{w.state.profile.targetYear !== 2026 && <label className="flows-check"><input type="checkbox" checked={draft.rehearsal.allowReferenceYear} onChange={e => setDraft({ ...draft, rehearsal: { ...draft.rehearsal!, allowReferenceYear: e.target.checked } })} />我了解年度不同，2026 年资料仅作基础参考。</label>}</div>}
        </fieldset></details>}
        {view === "run" && (runLoading && !run ? <div className="flows-loading">正在读取运行记录…</div> : !run ? <div className="flows-loading">运行记录无法读取。<button className="flows-link" onClick={() => runId && void refreshRun(runId, true)}>重试</button></div> : <div className="flows-run-banner"><div><h3>{statusLabel(run.status)} <span className="flows-mode-badge">{modeLabel(run.run.mode)}</span></h3><p>点“准备下一步”继续，AI 请求会先展示内容，确认后再发送。</p>{run.run.cancelReason && <p>{run.run.cancelReason === "definition-changed" ? "流程定义已更新，旧运行已停止。" : "本次运行已由用户取消。"}</p>}</div><div className="flows-run-actions"><button className="flows-button" disabled={busy} onClick={() => void refreshRun(run.run.id, true)}><RefreshCw size={15} />刷新运行</button>{!["completed", "cancelled"].includes(run.status) && <button className="flows-button" disabled={busy || blockedByPending} onClick={() => void cancelRun()}>取消运行</button>}</div><div className="flows-snapshot"><strong>本次分工</strong><p>本次按下面的分工执行，失败时请查看原因再处理。</p><div className="flows-match-list">{run.nodes.filter(n => n.node.kind === "agent").map(n => <div key={n.node.id}><strong>{n.node.title}</strong>{n.match ? <><span>{n.match.name} · {engineName(engineOf(n.match))} · 档案版本 {n.match.agentRevision} · {modeLabel(n.match.mode)}{n.match.providerName ? ` · ${n.match.providerName}` : ""}{n.match.model ? ` / ${n.match.model}` : ""}</span><small>{n.match.reason} · 工具：{n.match.tools.length ? n.match.tools.join("、") : "无"}</small></> : <span>{n.reason || "尚无本次分工"}</span>}</div>)}</div><label className="flows-check"><input type="checkbox" checked={snapshotAcknowledged} onChange={e => setSnapshotAcknowledged(e.target.checked)} />我已核对分工，按页面提示继续。</label><label className="flows-check"><input type="checkbox" checked={acceptUnknownPricing} onChange={e => setAcceptUnknownPricing(e.target.checked)} />价格未知时，仍允许准备发送预览。</label><button className="flows-primary" disabled={busy || blockedByPending || !snapshotAcknowledged || !run.readyNodeIds.length || ["completed", "cancelled", "blocked"].includes(run.status)} onClick={() => void prepareNext()}><ArrowRight size={15} />准备下一步</button></div></div>)}
        {graph && <>
          <div className="flows-canvas-heading"><div><strong>{view === "edit" ? "流程画布" : "本次运行的流程快照"}</strong><span>{graph.nodes.length} 个步骤 · {graph.edges.length} 条连线</span></div><p>{view === "edit" ? "拖动卡片移动；左入右出，可拖动圆点或依次点击连接。" : "运行状态由服务端更新；选中步骤查看结果与核对。"}</p><button className="flows-button" aria-label={immersive ? "退出全屏画布" : "全屏画布"} onClick={() => void toggleImmersive()}>{immersive ? <Minimize2 size={15} /> : <Maximize2 size={15} />}{immersive ? "退出全屏" : "全屏画布"}</button></div>
          <div className="flows-canvas" ref={canvasRef} tabIndex={0} aria-label="工作流画布" onContextMenu={e => e.preventDefault()} onPointerDown={e => { if (e.button === 2) rightGestureStart(e); else if (e.target === e.currentTarget) { setSelection(null); clearConnection(); gestureStart(e, "pan"); } }} onPointerMove={gestureMove} onPointerUp={gestureEnd} onPointerCancel={() => { gesture.current = null; clearConnection(); }}>
            <div className="flows-world" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}>
              <svg className="flows-edges" aria-label="流程连线">{graph.edges.map(edge => {
                const a = graph.nodes.find(n => n.id === edge.from), b = graph.nodes.find(n => n.id === edge.to); if (!a || !b) return null;
                const from = portPoint(a, edge.fromPort ?? "out"), to = portPoint(b, edge.toPort ?? "in"), path = pathFor(from, to), selected = selection?.kind === "edge" && selection.id === edge.id;
                const connected=selection?.kind==="node"&&(selection.id===edge.from||selection.id===edge.to);
                return <g key={edge.id} data-flow-edge={edge.id} className={selected ? "selected" : connected ? "is-connected" : ""}><path className="flows-edge-line" d={path} />{connected&&<path key={selection?.id} className="flows-energy" d={path} pathLength={1} aria-hidden="true"/>}<path className="flows-edge-hit" d={path} tabIndex={0} role="button" aria-label={`${a.title} 到 ${b.title} 的连线`} onPointerDown={e => { if (e.button === 0) e.stopPropagation(); }} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelection({ kind: "edge", id: edge.id }); clearConnection(); } }} onClick={e => { e.stopPropagation(); e.currentTarget.focus(); setSelection({ kind: "edge", id: edge.id }); clearConnection(); }} />{selected && view === "edit" && <>{(["from", "to"] as const).map(end => <circle key={end} className="flows-edge-handle" data-flow-edge-handle={end} data-flow-edge-id={edge.id} cx={end === "from" ? from.x + 23 : to.x - 23} cy={end === "from" ? from.y : to.y} r={6} tabIndex={busy || blockedByPending ? -1 : 0} role="button" aria-label={end === "from" ? "改接连线输出端" : "改接连线输入端"} onPointerDown={e => edgeHandlePointerDown(e, edge, end)} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); beginReconnect(edge, end); } }} />)}</>}</g>;
              })}{connection?.point && (() => { const anchor = graph.nodes.find(n => n.id === connection.anchor.nodeId); if (!anchor) return null; const fixed = portPoint(anchor, connection.anchor.port); return <path className="flows-edge-preview" d={connection.moving === "to" ? pathFor(fixed, connection.point) : pathFor(connection.point, fixed)} />; })()}</svg>
              {graph.nodes.map((node, index) => {
                const nodeView = view === "run" ? run?.nodes.find(n => n.node.id === node.id) : undefined;
                const renderPort = (port: Port, portIndex: number) => {
                  const active = connection?.anchor.nodeId === node.id && connection.anchor.port === port.port, targeted = connection?.target?.nodeId === node.id && connection.target.port === port.port;
                  return <button key={port.port} type="button" data-flow-port={port.port} data-flow-node={node.id} data-direction={port.direction} className={`flows-port ${port.direction === "in" ? "input" : "output"} ${active ? "connecting" : ""} ${connection && connection.anchor.direction !== port.direction ? "targetable" : ""} ${targeted ? "targeted" : ""}`} style={{ top: 45 + portIndex * 22 - 9 }} disabled={view !== "edit" || busy || blockedByPending} title={`${port.direction === "in" ? "输入" : "输出"}接口 ${portIndex + 1}：点击或拖动连接`} aria-label={`${node.title} ${port.direction === "in" ? "输入" : "输出"} ${portIndex + 1}`} aria-pressed={active} onPointerDown={e => portPointerDown(e, port)} onClick={e => { e.stopPropagation(); if (e.detail === 0) activatePort(port); }} />;
                };
                return <article data-flow-node-card={node.id} className={`flows-node ${node.kind === "human-review" ? "human" : "agent"} ${selection?.kind === "node" && selection.id === node.id ? "selected" : ""}`} key={node.id} style={{ left: node.x, top: node.y }} tabIndex={0} aria-label={`${node.title}，${node.kind === "agent" ? "AI 步骤" : "人工确认"}`} onKeyDown={e => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); setSelection({ kind: "node", id: node.id }); } }} onPointerDown={e => gestureStart(e, "node", node)} onClick={e => { e.stopPropagation(); setSelection({ kind: "node", id: node.id }); }}><div className="flows-node-top"><span>{node.kind === "agent" ? <Bot size={14} /> : <Users size={14} />}{node.kind === "agent" ? "AGENT" : "人工确认"}</span><small>{String(index + 1).padStart(2, "0")}</small></div><h3>{node.title}</h3><p>{node.instruction}</p><div className="flows-node-bottom">{nodeView ? <span className="flows-node-status">{statusLabel(nodeView.status)}</span> : <span>{node.kind === "agent" ? (node.selection === "fixed" ? "指定 AI 助手" : "自动匹配") : "人工决定"}</span>}<span>{node.kind === "agent" ? outputLabel(node.output) : "核对输入"}</span></div>{inputs.map((port, i) => renderPort({ nodeId: node.id, direction: "in", port }, i))}{outputs.map((port, i) => renderPort({ nodeId: node.id, direction: "out", port }, i))}</article>;
              })}
            </div>
            <div className="flows-canvas-tools"><span><Hand size={14} /> 拖动空白平移</span><button aria-label="缩小" onClick={() => zoom(.8)}><ZoomOut size={15} /></button><span>{Math.round(camera.zoom * 100)}%</span><button aria-label="放大" onClick={() => zoom(1.25)}><ZoomIn size={15} /></button><button aria-label="适配画布" title="适配画布" onClick={fit}><Maximize2 size={15} /></button></div>
            {connection && view === "edit" && <div className="flows-connect-hint" role="status">{connection.edgeId ? "正在改接；原连线在成功前保留。" : "已选择接口。"}请选择{connection.anchor.direction === "out" ? "输入" : "输出"}接口 <button onClick={clearConnection}>取消</button></div>}
            {immersive && fullscreenFallback && <div className="flows-fullscreen-notice" role="status">浏览器未允许系统全屏，已进入窗口内沉浸画布。</div>}
            {immersive && error && <div className="flows-canvas-error" role="alert">{error}</div>}
          </div>
          {canvasMenu && <div className="flows-canvas-menu" role="menu" aria-label="画布快捷菜单" ref={menuRef} style={{ left: canvasMenu.x, top: canvasMenu.y }} onKeyDown={e => { if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) { e.preventDefault(); const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")), i = items.indexOf(document.activeElement as HTMLButtonElement); if (items.length) items[e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus(); } }}>
            <small>{canvasMenu.selection?.kind === "node" ? graph.nodes.find(node => node.id === canvasMenu.selection?.id)?.title : canvasMenu.selection?.kind === "edge" ? "连线操作" : "画布快捷操作"}</small>
            <button role="menuitem" disabled={view !== "edit" || busy || blockedByPending || graph.nodes.length >= 12} onClick={() => { addNode("agent", canvasMenu.point); setCanvasMenu(null); }}>添加 AI 步骤</button>
            <button role="menuitem" disabled={view !== "edit" || busy || blockedByPending || graph.nodes.length >= 12} onClick={() => { addNode("human-review", canvasMenu.point); setCanvasMenu(null); }}>添加人工确认</button>
            {canvasMenu.selection?.kind === "node" && <><button role="menuitem" disabled={view !== "edit" || busy || blockedByPending || graph.nodes.length >= 12} onClick={() => { copyNode(canvasMenu.selection!.id); setCanvasMenu(null); }}>复制节点</button><button role="menuitem" className="danger" disabled={view !== "edit" || busy || blockedByPending} onClick={() => { removeNode(canvasMenu.selection!.id); setCanvasMenu(null); }}>删除节点</button></>}
            {canvasMenu.selection?.kind === "edge" && <button role="menuitem" className="danger" disabled={view !== "edit" || busy || blockedByPending} onClick={() => { removeEdge(canvasMenu.selection!.id); setCanvasMenu(null); canvasRef.current?.focus(); }}>删除连线</button>}
            <hr /><button role="menuitem" onClick={() => { fit(); setCanvasMenu(null); }}>查看全部节点</button><button role="menuitem" onClick={() => { zoom(1.25); setCanvasMenu(null); }}>放大画布</button><button role="menuitem" onClick={() => { zoom(.8); setCanvasMenu(null); }}>缩小画布</button><button role="menuitem" onClick={() => void toggleImmersive()}>{immersive ? "退出全屏" : "全屏画布"}</button>
          </div>}
        </>}
        {view === "edit" && errors.length > 0 && <div className="flows-validation"><strong>还需要填写</strong><ul>{errors.map((value, i) => <li key={i}>{value}</li>)}</ul></div>}
      </>}</section>
      {graph && <aside className="flows-inspector"><span className="flows-eyebrow">{view === "edit" ? "PROPERTIES" : "RUN DETAILS"}</span><fieldset className="flows-inspector-fields" disabled={busy || blockedByPending}>{selectedNode ? <><div className="flows-inspector-title"><div><h2>{view === "run" ? selectedNode.title : "步骤设置"}</h2><p>{selectedNode.kind === "agent" ? "AI 步骤" : "人工确认"}{selectedView ? " · " + statusLabel(selectedView.status) : ""}</p></div>{view === "edit" && <button className="flows-icon-button danger" aria-label="删除节点" title="删除节点" disabled={busy || blockedByPending} onClick={() => removeNode(selectedNode.id)}><Trash2 size={15} /></button>}</div>{view === "edit" ? <><label>步骤名称<input maxLength={60} value={selectedNode.title} onChange={e => patchNode(selectedNode.id, { title: e.target.value })} /></label><label>具体任务<textarea rows={5} maxLength={600} value={selectedNode.instruction} onChange={e => patchNode(selectedNode.id, { instruction: e.target.value })} /></label>{selectedNode.kind === "agent" && <><label>这一步交给谁<select value={selectedNode.selection} onChange={e => patchNode(selectedNode.id, { selection: e.target.value as FlowNode["selection"], agentId: null })}><option value="fixed">指定 AI 助手</option><option value="auto">自动匹配</option></select></label>{selectedNode.selection === "fixed" ? <><label>指定 AI 助手<select value={selectedNode.agentId ?? ""} onChange={e => patchNode(selectedNode.id, { agentId: e.target.value || null })}><option value="">请选择</option>{selectedNode.agentId && !data?.agents.some(a => a.id === selectedNode.agentId) && <option value={selectedNode.agentId}>原 AI 助手 不可用</option>}{data?.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {engineName(engineOf(agent))} · {modeLabel(agent.mode)}{agent.availability.available ? "" : " · 受阻"}</option>)}</select></label>{data?.agents.find(a => a.id === selectedNode.agentId)?.availability.reasons.map((reason, i) => <p className="flows-warning" key={i}>{reason}</p>)}<p className="flows-help">指定人选不会被自动替换；配置或模式不满足时会显示原因。</p></> : <p className="flows-help">根据助手的模型、工具和可用状态安排人选。开始运行后按这次分工执行。</p>}<label>步骤输出<select value={selectedNode.output} onChange={e => patchNode(selectedNode.id, { output: e.target.value as FlowNode["output"] })}><option value="response">使用 AI 的回答</option><option value="candidates" disabled={draft?.mode === "local-rehearsal"}>生成待确认文稿</option></select></label></>}<details className="ux-advanced"><summary>画布位置（可拖动调整）</summary><div className="flows-form-grid"><label>位置 X<input type="number" min={-5000} max={5000} value={selectedNode.x} onChange={e => patchNode(selectedNode.id, { x: Number(e.target.value) })} /></label><label>位置 Y<input type="number" min={-5000} max={5000} value={selectedNode.y} onChange={e => patchNode(selectedNode.id, { y: Number(e.target.value) })} /></label></div></details><p className="flows-help">左边接收内容，右边传给下一步。每步最多接收4条连线，合计1000字。</p></> : selectedView && <><div className="flows-detail-block"><strong>任务</strong><p>{selectedNode.instruction}</p>{selectedView.reason && <p className="flows-warning">{selectedView.reason}</p>}{selectedView.match && <p>{selectedView.match.name} · {engineName(engineOf(selectedView.match))} · 档案版本 {selectedView.match.agentRevision}<br />{selectedView.match.reason}</p>}{selectedView.workItem?.item.conversationId && <button className="flows-button" onClick={() => openConversation(selectedView)}>查看执行会话 <ArrowRight size={14} /></button>}</div>{selectedView.inputs.length > 0 && !selectedView.reviewTarget && <div className="flows-detail-block"><strong>输入引用</strong>{selectedView.inputs.map((input, i) => <div className="flows-input-ref" key={i}><span>{input.title} · {outputLabel(input.source)}</span><small>传递 {input.sentChars} / {input.originalChars} 字符{input.truncated ? " · 已截断" : ""}</small></div>)}</div>}{selectedView.review && <div className="flows-detail-block"><strong>人工确认记录</strong><p>{selectedView.review.decision === "approve" ? "已批准" : "已拒绝"} · {timeLabel(selectedView.review.at)}</p>{selectedView.review.note && <p>{selectedView.review.note}</p>}<small>摘要 {selectedView.review.digest}</small></div>}{selectedView.reviewTarget && <div className="flows-review"><strong>等待你的核对</strong><p>核对本次运行的上游全文与传递内容。批准或拒绝只作用于此摘要。</p><details onToggle={e => { const open = e.currentTarget.open; setReviewExpanded(open); if (!open) setReviewAcknowledged(false); }}><summary>展开核对全文与摘要</summary><p className="flows-digest">核对摘要：{selectedView.reviewTarget.digest}</p>{selectedView.reviewTarget.inputs.map((input, i) => <div className="flows-review-input" key={i}><strong>{input.title} · {outputLabel(input.source)}</strong><small>传递 {input.sentChars} / {input.originalChars} 字符{input.truncated ? " · 已截断" : ""}</small><small>内容摘要：{input.digest}</small><p>上游全文</p><pre>{input.fullText ?? input.text}</pre>{input.truncated && input.fullText && <><p>实际传递的内容</p><pre>{input.text}</pre></>}{input.truncated && !input.fullText && <p className="flows-warning">全文尚不可用，请刷新后再核对。</p>}</div>)}</details><label>核对说明 <span>选填</span><textarea maxLength={500} rows={3} value={reviewNote} onChange={e => setReviewNote(e.target.value)} /></label><label className="flows-check"><input type="checkbox" checked={reviewAcknowledged} disabled={!reviewExpanded || selectedView.reviewTarget.inputs.some(i => i.truncated && !i.fullText)} onChange={e => setReviewAcknowledged(e.target.checked)} />我已核对上方全文和本次传递内容。</label><div className="flows-review-actions"><button className="flows-primary" disabled={!selectedView.canReview || !reviewAcknowledged || busy || blockedByPending} onClick={() => review(selectedView, "approve")}><CheckCircle2 size={15} />批准</button><button className="flows-button danger" disabled={!selectedView.canReview || !reviewAcknowledged || busy || blockedByPending} onClick={() => review(selectedView, "reject")}>拒绝</button></div></div>}</>}</> : selectedEdge ? <><div className="flows-inspector-title"><div><h2>连线设置</h2><p>{graph.nodes.find(n => n.id === selectedEdge.from)?.title} → {graph.nodes.find(n => n.id === selectedEdge.to)?.title}</p></div>{view === "edit" && <button className="flows-icon-button danger" aria-label="删除连线" title="删除连线" disabled={busy || blockedByPending} onClick={() => removeEdge(selectedEdge.id)}><Trash2 size={15} /></button>}</div>{view === "edit" ? <><label>传递内容<select value={selectedEdge.source} onChange={e => patchEdge(selectedEdge.id, { source: e.target.value as FlowEdge["source"] })}><option value="response">使用 AI 的回答</option><option value="candidates" disabled={graph.nodes.find(n => n.id === selectedEdge.from)?.kind !== "agent" || graph.nodes.find(n => n.id === selectedEdge.from)?.output !== "candidates"}>生成待确认文稿</option></select></label><label>最多传递字符<input type="number" min={50} max={1000} value={selectedEdge.maxChars} onChange={e => patchEdge(selectedEdge.id, { maxChars: Number(e.target.value) })} /></label><p className="flows-help">同一步接收的内容合计最多1000字，超出的部分会截短，确认前可查看。</p></> : <div className="flows-detail-block"><p>{outputLabel(selectedEdge.source)} · 最多 {selectedEdge.maxChars} 字符</p></div>}</> : <div className="flows-inspector-empty"><Crosshair size={21} /><h2>选择一个步骤或连线</h2><p>点击画布中的卡片或连接线，在这里查看设置。</p></div>}</fieldset></aside>}
    </div>
    {runPreview && draft && <div className="flows-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) setRunPreview(null); }}><section className="flows-modal" role="dialog" aria-modal="true" aria-labelledby="flows-run-title"><h2 id="flows-run-title">确认本次分工</h2><p>确认每一步由谁完成，再准备运行。AI 请求仍会先请你确认。</p><div className="flows-modal-summary"><strong>{draft.title} · 版本 {runPreview.definitionRevision}</strong><span>{modeLabel(draft.mode)} · {draft.nodes.length} 个步骤 · 预览有效至 {timeLabel(runPreview.expiresAt)}</span>{runPreview.matches.map(match => <div className="flows-preview-match" key={match.nodeId}><strong>{draft.nodes.find(n => n.id === match.nodeId)?.title ?? "AI 步骤"}：{match.name} · 档案版本 {match.agentRevision}</strong><span>{engineName(engineOf(match))} · {modeLabel(match.mode)}{match.providerName ? ` · ${match.providerName}` : ""}{match.model ? ` / ${match.model}` : ""}</span><small>{match.reason} · 工具：{match.tools.length ? match.tools.join("、") : "无"}</small></div>)}{runPreview.notices.map((message, index) => <p key={index}>{message}</p>)}<small>快照摘要：{runPreview.payloadHash}</small></div><label className="flows-check"><input type="checkbox" checked={runAcknowledged} onChange={e => setRunAcknowledged(e.target.checked)} />我已核对本次分工，同意准备运行。</label><div className="flows-modal-actions"><button className="flows-button" disabled={busy} onClick={() => setRunPreview(null)}>返回</button><button className="flows-primary" disabled={!runAcknowledged || busy || blockedByPending} onClick={createRun}>确认分工并准备运行</button></div></section></div>}
    {reviewOpen && <ReviewCenter onClose={closeReview} onOpen={openReviewTarget} />}
    {plannerOpen && <WorkflowPlanner providers={w.state.providers} agents={data?.agents ?? []} onClose={closePlanner} onUse={usePlannedDraft} initialPlanId={reviewDestination?.kind === "planner" ? reviewDestination.planId : undefined} />}
    {sourceOpen && <SourceObservation onClose={closeSources} onWorkflow={useObservedWorkflow} initialPrefill={sourcePrefill} initialEventId={reviewDestination?.kind === "source" ? reviewDestination.eventId : undefined} initialSourceId={reviewDestination?.kind === "source" ? reviewDestination.sourceId : undefined} />}
    {rulesOpen && <AutomationRules onClose={closeRules} onSource={sourceFromRule} initialRuleId={reviewDestination?.kind === "rule" ? reviewDestination.ruleId : undefined} initialCandidateId={reviewDestination?.kind === "rule" ? reviewDestination.candidateId : undefined} expectedRevision={reviewDestination?.kind === "rule" ? reviewDestination.revision : undefined} />}
    {workshopOpen && <ContentWorkshop onClose={closeWorkshop} onWorkflow={useObservedWorkflow} initialDocument={reviewDestination?.kind === "document" ? { id: reviewDestination.documentId, revision: reviewDestination.revision } : undefined} />}
  </div>;
}
