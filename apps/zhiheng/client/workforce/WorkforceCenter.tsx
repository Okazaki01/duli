import {providerSupportsHarness} from '../../shared/model-suppliers';
import { useEffect, useRef, useState } from "react";
import { Archive, ArrowRight, Bot, CircleStop, FileText, Folder, Plus, RefreshCw, X } from "lucide-react";
import type { HarnessCandidate, HarnessSession, HarnessStatus } from "../../shared/harness";
import { engineOf, type HarnessEngine } from "../../shared/harness";
import type { ReadScope } from "../../shared/local-tools";
import type { AgentInput, AgentProfile, WorkItem, WorkItemInput, WorkItemView, WorkforceLaunch, WorkforceState } from "../../shared/workforce";
import { api, ApiError, useWorkspace } from "../workspace";
import "./workforce.css";

type AgentWithAvailability = WorkforceState["agents"][number];
type Dialog = { kind: "agent"; original?: AgentProfile; draft: AgentInput } | { kind: "item"; original?: WorkItem; draft: WorkItemInput } | { kind: "candidate"; candidate: HarnessCandidate };
type Pending = { kind: "agent" | "item" | "review"; path: string; body: Record<string, unknown>; label: string };
const books: Record<ReadScope["bookId"], string> = { accounting: "会计", audit: "审计", finance: "财务成本管理", strategy: "公司战略与风险管理", law: "经济法", tax: "税法" };
const statusNames: Record<HarnessStatus, string> = { starting: "正在启动", running: "运行中", "awaiting-confirmation": "等待确认", sending: "正在发送", stopping: "正在停止", "stop-unconfirmed": "停止尚未确认", succeeded: "执行完成", cancelled: "已停止", failed: "执行失败", interrupted: "已中断" };
const active = (session: HarnessSession) => !session.stopConfirmed || ["starting", "running", "awaiting-confirmation", "sending", "stopping", "stop-unconfirmed"].includes(session.status);
const modeName = (mode: AgentInput["mode"]) => mode === "live" ? "使用 AI 模型" : "本机演练";
const engineName = (engine: HarnessEngine) => engine === "openhands" ? "OpenHands" : "DSH";
const formatDate = (value?: string) => value && !Number.isNaN(Date.parse(value)) ? new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value)) : "—";
const blankAgent = (): AgentInput => ({ name: "", responsibility: "", engine: "dsh", mode: "live", providerId: null, enabled: true, candidateExtension: false, maxOutputTokens: null, location: "local-foreground" });
const blankItem = (): WorkItemInput => ({ title: "", objective: "", sourceNote: "", projectId: null, agentId: null, parentItemId: null, rehearsal: null });
const blankRehearsal = (): NonNullable<WorkItemInput["rehearsal"]> => ({ query: "", scopes: [{ bookId: "accounting", fromPage: 1, toPage: 1 }], allowReferenceYear: false });
const agentInput = (a: AgentProfile): AgentInput => {
  if (a.engine && a.engine !== 'dsh') throw new Error('原执行器已移除，此配置仅供查看。');
  return ({ name: a.name, responsibility: a.responsibility, engine: a.engine, mode: a.mode, providerId: a.providerId, enabled: a.enabled, candidateExtension: a.candidateExtension, maxOutputTokens: a.maxOutputTokens, location: a.location });
};
const itemInput = (item: WorkItem): WorkItemInput => ({ title: item.title, objective: item.objective, sourceNote: item.sourceNote, projectId: item.projectId, agentId: item.agentId, parentItemId: item.parentItemId, rehearsal: item.rehearsal });

function itemStatus(view: WorkItemView) {
  if (view.item.archived) return { label: "已归档", tone: "muted" };
  if (view.phase === "unknown") return { label: "结果待确认 · 待核对", tone: "attention" };
  if (view.phase === "settling") return { label: "等待结算", tone: "attention" };
  if (view.execution) {
    if (active(view.execution)) return { label: !view.execution.stopConfirmed && ["succeeded", "cancelled", "failed", "interrupted"].includes(view.execution.status) ? "停止尚未确认" : statusNames[view.execution.status], tone: "running" };
    if (view.review) return { label: view.review.decision === "accepted" ? "已人工核对" : "需要后续处理", tone: view.review.decision === "accepted" ? "ready" : "attention" };
    if (view.reviewTarget) return { label: "待人工核对", tone: "attention" };
    return { label: statusNames[view.execution.status], tone: view.execution.status === "succeeded" ? "ready" : "attention" };
  }
  if (view.item.executionId) return { label: "执行记录待读取", tone: "attention" };
  if (view.agent && (view.agent.mode === "live" ? Boolean(view.item.rehearsal) : !view.item.rehearsal)) return { label: "准备受阻", tone: "attention" };
  if (!view.availability.available) return { label: "准备受阻", tone: "attention" };
  return { label: "待准备", tone: "ready" };
}
function ErrorNotice({ value }: { value: string }) { return value ? <p className="wf-error" role="alert">{value}</p> : null; }

export default function WorkforceCenter() {
  const w = useWorkspace();
  const [data, setData] = useState<WorkforceState | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [entryError, setEntryError] = useState(""), [expectedEntry, setExpectedEntry] = useState<{ itemId: string; revision: number } | null>(null);
  const [tab, setTab] = useState<"items" | "agents">("items"), [selectedId, setSelectedId] = useState<string | null>(null), [showArchived, setShowArchived] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null), [dialogError, setDialogError] = useState(""), [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending[]>([]), [acceptUnknownPricing, setAcceptUnknownPricing] = useState(false);
  const [reviewNote, setReviewNote] = useState(""), [reviewAcknowledged, setReviewAcknowledged] = useState(false);
  const mounted = useRef(true), requestSeq = useRef(0), mutation = useRef(false), pendingRef = useRef<Pending[]>([]), entryLock = useRef(false);
  const selectedValue = data?.items.find(entry => entry.item.id === selectedId);
  const selected = expectedEntry && selectedValue?.item.id === expectedEntry.itemId && selectedValue.item.revision !== expectedEntry.revision ? undefined : selectedValue;
  const selectedAgent = selected?.agent ?? data?.agents.find(agent => agent.id === selected?.item.agentId);
  const selectedProvider = w.state.providers.find(provider => provider.id === selectedAgent?.providerId);
  const hasPending = (kind: Pending["kind"]) => pending.some(operation => operation.kind === kind);
  const agentHasActiveExecution = (id: string) => Boolean(data?.items.some(view => view.assignment?.agentId === id && view.execution && active(view.execution)));

  async function refresh(silent = false) {
    const sequence = ++requestSeq.current;
    if (!silent && mounted.current) setLoading(true);
    try {
      const next = await api<WorkforceState>("/workforce/state", "GET", undefined, AbortSignal.timeout(10000));
      if (mounted.current && sequence === requestSeq.current) { setData(next); setError(""); }
    } catch (e) { if (mounted.current && sequence === requestSeq.current) setError("无法读取任务：" + (e as Error).message); }
    finally { if (mounted.current && sequence === requestSeq.current) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; requestSeq.current++; };
  }, []);
  useEffect(() => {
    if (!data?.items.some(entry => entry.phase === "settling" || entry.execution && active(entry.execution))) return;
    const timer = window.setInterval(() => void refresh(true), 6000);
    return () => window.clearInterval(timer);
  }, [data]);
  useEffect(() => { setAcceptUnknownPricing(false); setReviewNote(""); setReviewAcknowledged(false); }, [selectedId]);
  useEffect(() => {
    const entry = w.workforceEntry; if (!entry || !data || entryLock.current) return;
    entryLock.current = true;
    void (async () => {
      try {
        const value = await api<WorkItemView>("/workforce/items/" + encodeURIComponent(entry.itemId), "GET", undefined, AbortSignal.timeout(10000));
        if (!mounted.current) return;
        if (value.item.id !== entry.itemId || value.item.revision !== entry.revision) { setSelectedId(null); setExpectedEntry(null); setEntryError(`事项 ${entry.itemId} 版本已变化（提醒为 ${entry.revision}，当前为 ${value.item.revision}），请返回审查中心刷新。`); return; }
        setEntryError(""); setExpectedEntry(entry); setTab("items"); setShowArchived(value.item.archived); setSelectedId(value.item.id);
        setData(old => old ? { ...old, items: old.items.some(v => v.item.id === value.item.id) ? old.items.map(v => v.item.id === value.item.id ? value : v) : [...old.items, value] } : old);
      } catch (e) { if (mounted.current) setEntryError("无法定位指定事项或版本：" + (e as Error).message); }
      finally { entryLock.current = false; if (mounted.current) w.setWorkforceEntry(null); }
    })();
  }, [w.workforceEntry, Boolean(data)]);
  useEffect(() => {
    if (expectedEntry && selectedValue?.item.id === expectedEntry.itemId && selectedValue.item.revision !== expectedEntry.revision) setEntryError(`事项 ${expectedEntry.itemId} 版本已变化（提醒为 ${expectedEntry.revision}，当前为 ${selectedValue.item.revision}），请返回审查中心刷新或手动选择当前版本。`);
  }, [expectedEntry, selectedValue?.item.id, selectedValue?.item.revision]);
  useEffect(() => {
    if (!pending.length) return;
    const warn = () => window.confirm("本页有结果未确认的操作。离开后无法保留同次重试内容；请先检查列表并查询／重试。仍要离开吗？");
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    w.setNavigationGuard(warn);
    window.addEventListener("beforeunload", beforeUnload);
    return () => { w.setNavigationGuard(null); window.removeEventListener("beforeunload", beforeUnload); };
  }, [pending]);

  async function selectItem(id: string) {
    setExpectedEntry(null); setEntryError(""); setSelectedId(id); setNotice("");
    const sequence = ++requestSeq.current;
    try {
      const value = await api<WorkItemView>("/workforce/items/" + encodeURIComponent(id), "GET", undefined, AbortSignal.timeout(10000));
      if (mounted.current && sequence === requestSeq.current) setData(old => old ? { ...old, items: old.items.map(entry => entry.item.id === id ? value : entry) } : old);
    } catch (e) { if (mounted.current && sequence === requestSeq.current) setError("无法刷新事项详情：" + (e as Error).message); }
    finally { if (mounted.current && sequence === requestSeq.current) setLoading(false); }
  }
  function begin() { if (mutation.current || !w.beginMutation()) return false; mutation.current = true; setBusy(true); setError(""); setDialogError(""); setNotice(""); return true; }
  function end() { mutation.current = false; if (mounted.current) setBusy(false); w.endMutation(); }
  function remember(operation: Pending) { pendingRef.current = [...pendingRef.current.filter(value => value.kind !== operation.kind), operation]; setPending(pendingRef.current); }
  function forget(kind: Pending["kind"]) { pendingRef.current = pendingRef.current.filter(value => value.kind !== kind); if (mounted.current) setPending(pendingRef.current); }
  async function sendOperation(operation: Pending) {
    if (!begin()) return;
    try {
      // The current page keeps the exact ID and payload until the server confirms the result.
      const existing = pendingRef.current.find(value => value.kind === operation.kind);
      if (existing && existing.body.operationId !== operation.body.operationId) { setError("已有未确认的同类操作，请先查询／重试原操作。"); return; }
      remember(operation);
      await api(operation.path, "POST", operation.body, AbortSignal.timeout(20000));
      forget(operation.kind);
      if (mounted.current) { setDialog(null); setReviewNote(""); setReviewAcknowledged(false); setNotice(operation.label + "已保存。"); }
      await refresh(true);
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        forget(operation.kind);
        if (mounted.current) setDialogError(e.message);
        if (mounted.current && !dialog) setError(e.message);
      } else if (mounted.current) {
        setDialog(null);
        setError("结果尚未确认：" + (e as Error).message + "。请查询／重试同次操作，操作 ID 和内容会保持不变。");
      }
    } finally { end(); }
  }
  async function update(path: string, body: unknown, success: string) {
    if (!begin()) return;
    try {
      await api(path, "PUT", body, AbortSignal.timeout(15000));
      if (mounted.current) { setDialog(null); setNotice(success); }
      await refresh(true);
    } catch (e) {
      await refresh(true);
      if (mounted.current) { setDialogError((e as Error).message); setError("保存未确认，请核对当前状态：" + (e as Error).message); }
    } finally { end(); }
  }
  function saveAgent(e: React.FormEvent) {
    e.preventDefault();
    if (!dialog || dialog.kind !== "agent") return;
    const draft = dialog.draft;
    if (draft.mode === "live" && !draft.providerId) { setDialogError("请选择此 AI 助手 使用的模型配置。"); return; }
    if (dialog.original && agentHasActiveExecution(dialog.original.id) && !window.confirm("修改此 AI 助手 会请求停止关联的未完成执行。继续保存吗？")) return;
    if (dialog.original) void update("/workforce/agents/" + encodeURIComponent(dialog.original.id), { ...draft, revision: dialog.original.revision }, "AI 助手配置已更新。");
    else if (!hasPending("agent")) void sendOperation({ kind: "agent", path: "/workforce/agents", body: { ...draft, operationId: crypto.randomUUID() }, label: "AI 助手配置「" + draft.name + "」" });
  }
  function saveItem(e: React.FormEvent) {
    e.preventDefault();
    if (!dialog || dialog.kind !== "item") return;
    const draft = dialog.draft, agent = data?.agents.find(a => a.id === draft.agentId);
    if (agent?.mode === "local-rehearsal") {
      const r = draft.rehearsal;
      if (!r || r.query.trim().length < 2) { setDialogError("请填写至少两个字的演练查询。"); return; }
      if (r.scopes.some(s => s.fromPage > s.toPage) || r.scopes.reduce((n, s) => n + s.toPage - s.fromPage + 1, 0) > 120) { setDialogError("请核对页码范围，合计不能超过 120 页。"); return; }
      if (w.state.profile.targetYear !== 2026 && !r.allowReferenceYear) { setDialogError("目标年度与资料年度不同，请确认资料仅作基础参考。"); return; }
    }
    if (dialog.original) void update("/workforce/items/" + encodeURIComponent(dialog.original.id), { ...draft, revision: dialog.original.revision, archived: dialog.original.archived }, "任务已更新。");
    else if (!hasPending("item")) void sendOperation({ kind: "item", path: "/workforce/items", body: { ...draft, operationId: crypto.randomUUID() }, label: "事项「" + draft.title + "」" });
  }
  function changeArchive(view: WorkItemView) {
    void update("/workforce/items/" + encodeURIComponent(view.item.id), { ...itemInput(view.item), revision: view.item.revision, archived: !view.item.archived }, view.item.archived ? "事项已恢复。" : "事项已归档。");
  }
  function changeEnabled(agent: AgentWithAvailability) {
    if (agentHasActiveExecution(agent.id) && !window.confirm("更改此 AI 助手 会请求停止关联的未完成执行。继续吗？")) return;
    void update("/workforce/agents/" + encodeURIComponent(agent.id), { ...agentInput(agent), enabled: !agent.enabled, revision: agent.revision }, agent.enabled ? "AI 助手 已停用。" : "AI 助手 已启用。");
  }
  async function prepare(view: WorkItemView) {
    if (!begin()) return;
    let launch: WorkforceLaunch | null = null;
    try {
      launch = await api<WorkforceLaunch>("/workforce/items/" + encodeURIComponent(view.item.id) + "/prepare", "POST", { revision: view.item.revision, acceptUnknownPricing }, AbortSignal.timeout(30000));
    } catch (e) {
      await refresh(true);
      if (mounted.current) setError("准备未完成：" + (e as Error).message + "。准备本身不会启动执行；请核对事项状态后重新准备。");
    } finally { end(); }
    if (launch && mounted.current) {
      const conversationId = launch.preview.input.conversationId;
      if (!conversationId) { setError("预览缺少会话标识，无法打开执行控制台。请刷新事项状态。"); return; }
      w.openHarnessEntry({ conversationId, preview: launch.preview });
    }
  }
  async function stop(view: WorkItemView) {
    if (!view.execution || !begin()) return;
    try { await api("/harness/sessions/" + encodeURIComponent(view.execution.id) + "/stop", "POST", {}, AbortSignal.timeout(10000)); if (mounted.current) setNotice("已请求停止，请查看实际停止状态。"); }
    catch (e) { await refresh(true); if (mounted.current) setError("停止结果未确认：" + (e as Error).message); end(); return; }
    await refresh(true); end();
  }
  async function openCandidate(id: string) {
    setError("");
    try { const candidate = await api<HarnessCandidate>("/harness/candidates/" + encodeURIComponent(id), "GET", undefined, AbortSignal.timeout(10000)); if (mounted.current) setDialog({ kind: "candidate", candidate }); }
    catch (e) { if (mounted.current) setError("无法读取待确认文稿：" + (e as Error).message); }
  }
  function review(view: WorkItemView, decision: "accepted" | "needs-followup") {
    if (!view.reviewTarget || !reviewAcknowledged || hasPending("review")) return;
    void sendOperation({ kind: "review", path: "/workforce/items/" + encodeURIComponent(view.item.id) + "/review", body: { operationId: crypto.randomUUID(), sessionId: view.reviewTarget.sessionId, digest: view.reviewTarget.digest, decision, note: reviewNote, acknowledge: true }, label: "人工核对" });
  }
  function followUp(view: WorkItemView) {
    setDialogError("");
    setDialog({ kind: "item", draft: { ...blankItem(), projectId: view.item.projectId, parentItemId: view.item.id } });
  }

  return <div className="workforce-center">
    <header className="wf-heading"><div><h1>任务</h1><p>指定一个 AI 助手，在本机前台准备、确认并核对每一次执行。</p></div><button className="wf-button" disabled={loading || busy} onClick={() => void refresh()}><RefreshCw size={15} />刷新状态</button></header>
    {entryError && <ErrorNotice value={entryError} />}{error && <ErrorNotice value={error} />}{notice && <p className="wf-notice" role="status">{notice}</p>}
    {pending.map(operation => <div className="wf-pending" key={operation.kind} role="alert"><div><strong>{operation.label}的结果尚未确认</strong><p>当前页面暂存本次内容和操作 ID。请查询／重试同一次操作；刷新或关闭页面后无法恢复这份表单，请先核对列表。</p></div><button className="wf-button" disabled={busy} onClick={() => void sendOperation(operation)}>查询／重试同次操作</button></div>)}
    {data && <div className="wf-runtime"><span className="wf-runtime-dot" /><div><strong>本机运行环境</strong>{(["dsh"] as const).map(engine => { const component = data.components?.[engine] ?? (engine === "dsh" ? data.component : undefined); return <p key={engine}>{engineName(engine)}：{component ? component.message : "状态尚未提供"}{component?.error ? " · " + component.error : ""}</p>; })}</div><button className="wf-text" onClick={() => w.go("harness")}>打开会话设置 <ArrowRight size={14} /></button></div>}
    <div className="wf-toolbar"><div className="wf-tabs" role="tablist" aria-label="工作区视图"><button role="tab" aria-selected={tab === "items"} className={tab === "items" ? "active" : ""} onClick={() => setTab("items")}>任务</button><button role="tab" aria-selected={tab === "agents"} className={tab === "agents" ? "active" : ""} onClick={() => setTab("agents")}>AI 助手配置</button></div><button className="wf-primary" disabled={busy || (tab === "items" ? hasPending("item") : hasPending("agent"))} onClick={() => { setDialogError(""); setDialog(tab === "items" ? { kind: "item", draft: blankItem() } : { kind: "agent", draft: blankAgent() }); }}><Plus size={16} />{tab === "items" ? "新建事项" : "新建 AI 助手"}</button></div>
    {loading && !data ? <div className="wf-empty" role="status">正在读取工作区…</div> : !data ? <div className="wf-empty">暂时无法读取工作区。请刷新重试。</div> : tab === "agents" ? <section className="wf-agents">
      <div className="wf-section-heading"><div><h2>AI 助手配置</h2><p>可用性仅检查配置和本机组件，并不代表模型 API 已在线；若上次保存未确认，请先检查列表。</p></div><span>{data.agents.length} 个档案</span></div>
      {!data.agents.length ? <div className="wf-empty"><Bot size={23} /><strong>还没有 AI 助手配置</strong><p>创建档案后，可在事项中手动指定。</p></div> : <div className="wf-agent-grid">{data.agents.map(agent => { const provider = w.state.providers.find(p => p.id === agent.providerId), engine = engineOf(agent), component = data.components?.[engine] ?? (engine === "dsh" ? data.component : undefined); return <article className="wf-agent" key={agent.id}><div className="wf-agent-head"><span className="wf-agent-icon"><Bot size={18} /></span><div><h3>{agent.name}</h3><span>{engineName(engine)} · {modeName(agent.mode)} · 本机前台</span></div><span className={"wf-badge " + (agent.availability.available ? "ready" : "attention")}>{agent.availability.available ? "配置就绪" : "受阻"}</span></div><p className="wf-responsibility">{agent.responsibility}</p><dl className="wf-facts"><div><dt>运行时</dt><dd>{engineName(engine)}{component?.sdkVersion ? " " + component.sdkVersion : ""} · 本机受控容器</dd></div><div><dt>模型</dt><dd>{agent.mode === "local-rehearsal" ? "固定模拟响应" : provider ? `${provider.name} · ${provider.model}${provider.enabled ? "" : " · 已停用"}` : "引用的模型不可用"}</dd></div><div><dt>输出上限</dt><dd>{agent.maxOutputTokens === null ? "未单独设置（沿用模型配置）" : `${agent.maxOutputTokens} tokens / 步`}</dd></div><div><dt>待确认文稿工具</dt><dd>{agent.candidateExtension ? "允许" : "未启用"}</dd></div></dl>{!agent.availability.available && <ul className="wf-reasons">{agent.availability.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>}<div className="wf-card-actions"><span>{agent.enabled ? "已启用" : "已停用"}</span><button className="wf-button" disabled={busy || engineOf(agent)!=="dsh"} onClick={() => { setDialogError(""); setDialog({ kind: "agent", original: agent, draft: agentInput(agent) }); }}>编辑</button><button className="wf-button" disabled={busy || engineOf(agent)!=="dsh"} onClick={() => changeEnabled(agent)}>{agent.enabled ? "停用" : "启用"}</button></div></article>; })}</div>}
    </section> : <div className="wf-layout"><section className="wf-list-panel"><div className="wf-section-heading"><div><h2>事项列表</h2><p>执行状态来自实际会话。若上次保存结果未确认，请先检查列表。</p></div><label className="wf-check wf-archive-check"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} />显示归档</label></div>
      {data.items.filter(entry => showArchived || !entry.item.archived).length ? <div className="wf-list">{data.items.filter(entry => showArchived || !entry.item.archived).map(view => { const status = itemStatus(view); return <button key={view.item.id} className={"wf-item " + (selectedId === view.item.id ? "selected" : "")} onClick={() => void selectItem(view.item.id)}><span className="wf-item-top"><strong>{view.item.title}</strong><span className={"wf-badge " + status.tone}>{status.label}</span></span><span className="wf-item-sub">{view.agent?.name ?? (view.item.agentId ? "AI 助手 不可用" : "未指定 AI 助手")} · {data.projects.find(project => project.id === view.item.projectId)?.name ?? (view.item.projectId ? "项目不可用" : "未放入项目")}</span><span className="wf-item-time">更新于 {formatDate(view.item.updatedAt)}</span></button>; })}</div> : <div className="wf-empty"><Folder size={23} /><strong>暂无任务</strong><p>写下目标与背景，手动选择负责的 AI 助手。</p></div>}
    </section><section className="wf-detail">{!selected ? <div className="wf-empty wf-detail-empty"><FileText size={24} /><strong>选择一个事项</strong><p>在这里查看目标、运行状态和人工核对记录。</p></div> : (() => { const view = selected, item = view.item, status = itemStatus(view), executed = Boolean(item.executionId || view.execution), modeMismatch = selectedAgent && (selectedAgent.mode === "live" ? Boolean(item.rehearsal) : !item.rehearsal), canPrepare = !item.archived && !executed && view.availability.available && !modeMismatch, engine = view.assignment ? engineOf(view.assignment) : view.execution ? engineOf(view.execution) : selectedAgent ? engineOf(selectedAgent) : undefined, component = engine ? data.components?.[engine] ?? (engine === "dsh" ? data.component : undefined) : undefined, parent = data.items.find(entry => entry.item.id === item.parentItemId); return <>
      <div className="wf-detail-head"><div><h2>{item.title}</h2><div className="wf-meta"><span className={"wf-badge " + status.tone}>{status.label}</span><span>{formatDate(item.updatedAt)} 更新</span></div></div><div className="wf-actions">{!executed && !item.archived && !item.workflowRef && <button className="wf-button" disabled={busy} onClick={() => { setDialogError(""); const draft = itemInput(item); if (selectedAgent?.mode === "live") draft.rehearsal = null; else if (selectedAgent?.mode === "local-rehearsal") draft.rehearsal ??= blankRehearsal(); setDialog({ kind: "item", original: item, draft }); }}>编辑</button>}<button className="wf-button" disabled={busy || Boolean(view.execution && active(view.execution))} onClick={() => changeArchive(view)}><Archive size={14} />{item.archived ? "恢复" : "归档"}</button></div></div>
      <div className="wf-detail-body">{item.workflowRef && <p className="wf-info">此事项由工作流节点管理；修改目标或分工请回到流程定义。</p>}<div className="wf-description"><h3>目标</h3><p>{item.objective}</p><h3>背景与来源说明</h3><p>{item.sourceNote || "未填写"}</p></div><dl className="wf-detail-facts"><div><dt>项目</dt><dd>{data.projects.find(project => project.id === item.projectId)?.name ?? (item.projectId ? "项目不可用" : "未放入项目")}</dd></div><div><dt>指定 AI 助手</dt><dd>{selectedAgent?.name ?? (item.agentId ? "引用的 AI 助手 不可用" : "未指定")}</dd></div><div><dt>关联父事项</dt><dd>{parent ? <button className="wf-link" onClick={() => void selectItem(parent.item.id)}>{parent.item.title}</button> : item.parentItemId ? "关联事项不可用" : "无"}</dd></div><div><dt>执行地点 / 运行时</dt><dd>{engine ? <>本机前台 · {engineName(engine)} {view.execution?.sdkVersion ?? component?.sdkVersion ?? ""}</> : "尚未指定 AI 助手"}</dd></div></dl>
        {!executed && !view.availability.available && <div className="wf-block"><strong>暂时无法准备</strong><ul>{view.availability.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul></div>}
        {!executed && modeMismatch && <div className="wf-block">AI 助手 的运行方式与事项中的资料范围不一致。请编辑事项并核对当前方式。</div>}
        {!executed && selectedAgent?.mode === "local-rehearsal" && item.rehearsal && <div className="wf-info"><strong>本机试运行</strong><p>2026 年资料 · 查询：{item.rehearsal.query}</p><p>{item.rehearsal.scopes.map(scope => `${books[scope.bookId]} ${scope.fromPage}–${scope.toPage} 页`).join("；")}</p><p>模型响应固定模拟，不调用使用 AI 模型。</p></div>}
        {!executed && selectedAgent?.mode === "live" && selectedProvider && !selectedProvider.pricing && <label className="wf-check wf-price"><input type="checkbox" checked={acceptUnknownPricing} onChange={e => setAcceptUnknownPricing(e.target.checked)} />我了解该模型费率未知，仍准备预览。</label>}
        {!executed && !item.archived && <div className="wf-execute"><div><strong>准备一次执行</strong><p>下一步会显示精确预览；每个模型步骤仍需确认。</p></div><button className="wf-primary" disabled={busy || !canPrepare || Boolean(selectedAgent?.mode === "live" && selectedProvider && !selectedProvider.pricing && !acceptUnknownPricing)} onClick={() => void prepare(view)}>准备执行 <ArrowRight size={15} /></button></div>}
        {executed && <div className="wf-execution"><div className="wf-section-heading"><div><h3>执行记录</h3><p>此事项已执行，不能改写或原地重跑。</p></div><span className={"wf-badge " + status.tone}>{status.label}</span></div>{view.assignment && <p>{view.assignment.agentName} · {engineName(engineOf(view.assignment))} · {modeName(view.assignment.mode)}{view.assignment.providerName ? " · " + view.assignment.providerName : ""}{view.assignment.model ? " · " + view.assignment.model : ""} · {view.assignment.maxOutputTokens === null ? "未单独设置（沿用模型配置）" : `${view.assignment.maxOutputTokens} tokens / 步`}</p>}{view.execution && <><p>{view.execution.message}</p>{view.execution.error && <p className="wf-warning">{view.execution.error}</p>}</>}<div className="wf-actions">{item.conversationId && <button className="wf-button" onClick={() => w.openHarnessEntry({ conversationId: item.conversationId! })}>打开会话 <ArrowRight size={14} /></button>}{view.execution && active(view.execution) && <button className="wf-button wf-stop" disabled={busy} onClick={() => void stop(view)}><CircleStop size={14} />请求停止</button>}<button className="wf-button" disabled={busy || hasPending("item")} onClick={() => followUp(view)}><Plus size={14} />创建关联后续事项</button></div><p className="wf-small">失败或后续工作请新建关联事项。若请求结果为 结果待确认，应先核对结果与用量，不能通过更换 AI 助手 重试。</p></div>}
        {view.candidates.length > 0 && <div className="wf-candidates"><h3>待确认文稿</h3><p>本地候选内容，需人工查看；不会自动发布为专业内容。</p>{view.candidates.map(candidate => <button className="wf-candidate" key={candidate.id} onClick={() => void openCandidate(candidate.id)}><FileText size={15} /><span>{candidate.title}</span><ArrowRight size={14} /></button>)}</div>}
        {view.review && <div className="wf-review-record"><h3>人工核对记录</h3><p>{view.review.decision === "accepted" ? "已核对" : "需要后续处理"} · {formatDate(view.review.at)}</p>{view.review.note && <p>{view.review.note}</p>}<small>此记录仅表示人工核对，不等于专业内容发布。</small></div>}
        {view.phase === "unknown" && <div className="wf-block"><strong>模型请求尚待确认</strong><p>请先核对供应商结果及用量，不能通过更换 AI 助手 重新发送；关联后续事项会在前序状态未解决时受阻。</p></div>}
        {view.phase === "settling" && <div className="wf-block"><strong>等待结算</strong><p>容器已确认停止，模型请求仍在结算。结算完成前，关联后续事项不能执行。</p></div>}
        {view.reviewTarget && !view.review && view.phase !== "unknown" && view.phase !== "settling" && <div className="wf-review"><h3>记录人工核对</h3><p>请先打开会话并查看结果及待确认文稿。记录会绑定当前执行结果；此操作不发布专业内容。</p><label>核对备注（可选）<textarea value={reviewNote} maxLength={500} onChange={e => setReviewNote(e.target.value)} rows={3} /></label><label className="wf-check"><input type="checkbox" checked={reviewAcknowledged} onChange={e => setReviewAcknowledged(e.target.checked)} />我已核对本次执行结果。</label><div className="wf-actions"><button className="wf-primary" disabled={busy || !reviewAcknowledged || hasPending("review")} onClick={() => review(view, "accepted")}>记录已核对</button><button className="wf-button" disabled={busy || !reviewAcknowledged || hasPending("review")} onClick={() => review(view, "needs-followup")}>需要后续处理</button></div></div>}
      </div></>; })()}</section></div>}
    {dialog && <div className="wf-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) setDialog(null); }}><section className="wf-modal" role="dialog" aria-modal="true" aria-label={dialog.kind === "candidate" ? "待确认文稿" : dialog.kind === "agent" ? "AI 助手配置" : "任务"} onKeyDown={e => { if (e.key === "Escape" && !busy) setDialog(null); if (e.key !== "Tab") return; const controls = [...e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]")]; if (!controls.length) return; if (e.shiftKey && document.activeElement === controls[0]) { e.preventDefault(); controls.at(-1)?.focus(); } else if (!e.shiftKey && document.activeElement === controls.at(-1)) { e.preventDefault(); controls[0].focus(); } }}>
      <div className="wf-modal-head"><div><span className="wf-eyebrow">{dialog.kind === "agent" ? "AGENT PROFILE" : dialog.kind === "item" ? "WORK ITEM" : "CANDIDATE"}</span><h2>{dialog.kind === "agent" ? dialog.original ? "编辑 AI 助手" : "新建 AI 助手" : dialog.kind === "item" ? dialog.original ? "编辑事项" : "新建事项" : dialog.candidate.title}</h2></div><button className="wf-close" aria-label="关闭" autoFocus={dialog.kind === "candidate"} disabled={busy} onClick={() => setDialog(null)}><X size={18} /></button></div>
      <ErrorNotice value={dialogError} />
      {dialog.kind === "candidate" ? <div className="wf-modal-body"><p className="wf-small">本地待确认文稿，尚未发布为专业内容。</p><pre className="wf-candidate-content">{dialog.candidate.content}</pre><a className="wf-primary wf-download" href={"/api/harness/candidates/" + encodeURIComponent(dialog.candidate.id) + "/download"} download>下载 Markdown</a></div> : dialog.kind === "agent" ? <form className="wf-form" onSubmit={saveAgent}>
        {dialog.original && agentHasActiveExecution(dialog.original.id) && <p className="wf-warning">保存档案会请求停止与此 AI 助手 关联的未完成执行。</p>}<label>名称<input autoFocus required minLength={2} maxLength={60} value={dialog.draft.name} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, name: e.target.value } })} /></label><label>职责<textarea required minLength={2} maxLength={600} rows={3} value={dialog.draft.responsibility} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, responsibility: e.target.value } })} /></label>
        <div className="wf-form-grid"><span className="wf-small">执行器 · DSH</span><label>运行方式<select value={dialog.draft.mode} onChange={e => { const mode = e.target.value as AgentInput["mode"]; setDialog({ ...dialog, draft: { ...dialog.draft, mode,  providerId: null, candidateExtension: false } }); }}><option value="live">使用 AI 模型</option><option value="local-rehearsal">本机试运行</option></select></label></div><p className="wf-small">本机试运行使用 DSH。执行地点为本机前台。</p>
        {dialog.draft.mode === "live" ? <><label>模型配置<select required value={dialog.draft.providerId ?? ""} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, providerId: e.target.value || null } })}><option value="">请选择模型配置</option>{dialog.draft.providerId && !w.state.providers.some(p => p.id === dialog.draft.providerId) && <option value={dialog.draft.providerId}>原模型配置已不可用</option>}{w.state.providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}{!provider.enabled ? " · 已停用" : ""}{!providerSupportsHarness(provider,engineOf(dialog.draft)) ? " · 此方式不支持" : ""}</option>)}</select></label><p className="wf-small">真实执行使用所选配置；停用、类型不支持等原因会显示为受阻。请在“AI 模型设置”管理配置。</p><label className="wf-check"><input type="checkbox" checked={dialog.draft.candidateExtension} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, candidateExtension: e.target.checked } })} />允许创建本地候选 Markdown 文稿</label></> : <p className="wf-info">演练读取用户选择的 2026 年本机资料，模型响应固定模拟；不调用供应商，也不启用待确认文稿工具。</p>}
        <label>每步输出 token 上限（可留空）<input type="number" min={1} max={1000000} step={1} value={dialog.draft.maxOutputTokens ?? ""} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, maxOutputTokens: e.target.value === "" ? null : Number(e.target.value) } })} /></label><p className="wf-small">留空即可沿用模型设置。模型也未填写时，由服务商决定。</p><label className="wf-check"><input type="checkbox" checked={dialog.draft.enabled} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, enabled: e.target.checked } })} />启用此 AI 助手</label>
        <div className="wf-modal-actions"><button type="button" className="wf-button" disabled={busy} onClick={() => setDialog(null)}>取消</button><button className="wf-primary" disabled={busy || (!dialog.original && hasPending("agent"))}>{busy ? "保存中…" : "保存档案"}</button></div>
      </form> : <form className="wf-form" onSubmit={saveItem}>
        <label>事项名称<input autoFocus required minLength={2} maxLength={100} value={dialog.draft.title} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, title: e.target.value } })} /></label><label>目标<textarea required minLength={2} maxLength={1800} rows={4} value={dialog.draft.objective} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, objective: e.target.value } })} /></label><label>背景与来源说明（可选）<textarea maxLength={600} rows={3} value={dialog.draft.sourceNote} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, sourceNote: e.target.value } })} /></label>
        <div className="wf-form-grid"><label>项目<select value={dialog.draft.projectId ?? ""} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, projectId: e.target.value || null } })}><option value="">不放入项目</option>{dialog.draft.projectId && !data?.projects.some(p => p.id === dialog.draft.projectId) && <option value={dialog.draft.projectId}>原项目不可用</option>}{data?.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label><label>手动指定 AI 助手<select value={dialog.draft.agentId ?? ""} onChange={e => { const agentId = e.target.value || null, agent = data?.agents.find(a => a.id === agentId); setDialog({ ...dialog, draft: { ...dialog.draft, agentId, rehearsal: agent?.mode === "local-rehearsal" ? dialog.draft.rehearsal ?? blankRehearsal() : null } }); }}><option value="">暂不指定</option>{dialog.draft.agentId && !data?.agents.some(a => a.id === dialog.draft.agentId) && <option value={dialog.draft.agentId}>原 AI 助手 不可用</option>}{data?.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {engineName(engineOf(agent))} · {modeName(agent.mode)}{agent.availability.available ? "" : " · 受阻"}</option>)}</select></label></div>
        {dialog.draft.agentId && data?.agents.find(a => a.id === dialog.draft.agentId)?.availability.reasons.map((reason, index) => <p className="wf-warning" key={index}>{reason}</p>)}<label>关联父事项（保存后固定）<select disabled={Boolean(dialog.original)} value={dialog.draft.parentItemId ?? ""} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, parentItemId: e.target.value || null } })}><option value="">无</option>{dialog.draft.parentItemId && !data?.items.some(v => v.item.id === dialog.draft.parentItemId) && <option value={dialog.draft.parentItemId}>原关联事项不可用</option>}{data?.items.filter(view => view.item.id !== dialog.original?.id).map(view => <option key={view.item.id} value={view.item.id}>{view.item.title}{view.item.archived ? " · 已归档" : ""}</option>)}</select></label>{dialog.original && <p className="wf-small">更换前序关联请新建关联事项。</p>}{dialog.original && data?.agents.find(a => a.id === dialog.draft.agentId)?.mode === "live" && dialog.original.rehearsal && <p className="wf-warning">当前 AI 助手 使用使用 AI 模型，保存事项将清除之前的演练资料范围。</p>}
        {data?.agents.find(a => a.id === dialog.draft.agentId)?.mode === "local-rehearsal" && dialog.draft.rehearsal && <div className="wf-rehearsal"><strong>演练资料范围</strong><p>资料年度 2026 · 当前目标年度 {w.state.profile.targetYear} · 合计 {dialog.draft.rehearsal.scopes.reduce((n, scope) => n + Math.max(0, scope.toPage - scope.fromPage + 1), 0)} / 120 页</p><label>演练查询<input required minLength={2} maxLength={120} value={dialog.draft.rehearsal.query} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, rehearsal: { ...dialog.draft.rehearsal!, query: e.target.value } } })} /></label>{w.state.profile.targetYear !== 2026 && <label className="wf-check"><input type="checkbox" checked={dialog.draft.rehearsal.allowReferenceYear} onChange={e => setDialog({ ...dialog, draft: { ...dialog.draft, rehearsal: { ...dialog.draft.rehearsal!, allowReferenceYear: e.target.checked } } })} />我了解年度不同，2026 资料仅作基础参考。</label>}{dialog.draft.rehearsal.scopes.map((scope, index) => <div className="wf-scope" key={index}><label>书籍<select value={scope.bookId} onChange={e => { const scopes = dialog.draft.rehearsal!.scopes.map((s, i) => i === index ? { bookId: e.target.value as ReadScope["bookId"], fromPage: 1, toPage: 1 } : s); setDialog({ ...dialog, draft: { ...dialog.draft, rehearsal: { ...dialog.draft.rehearsal!, scopes } } }); }}>{(Object.keys(books) as ReadScope["bookId"][]).map(id => <option key={id} value={id}>{books[id]}</option>)}</select></label><label>起始页<input required type="number" min={1} max={10000} value={scope.fromPage} onChange={e => { const scopes = dialog.draft.rehearsal!.scopes.map((s, i) => i === index ? { ...s, fromPage: Number(e.target.value) } : s); setDialog({ ...dialog, draft: { ...dialog.draft, rehearsal: { ...dialog.draft.rehearsal!, scopes } } }); }} /></label><label>结束页<input required type="number" min={1} max={10000} value={scope.toPage} onChange={e => { const scopes = dialog.draft.rehearsal!.scopes.map((s, i) => i === index ? { ...s, toPage: Number(e.target.value) } : s); setDialog({ ...dialog, draft: { ...dialog.draft, rehearsal: { ...dialog.draft.rehearsal!, scopes } } }); }} /></label>{dialog.draft.rehearsal!.scopes.length > 1 && <button type="button" className="wf-text" onClick={() => { const scopes = dialog.draft.rehearsal!.scopes.filter((_, i) => i !== index); setDialog({ ...dialog, draft: { ...dialog.draft, rehearsal: { ...dialog.draft.rehearsal!, scopes } } }); }}>移除</button>}</div>)}<button type="button" className="wf-text" disabled={dialog.draft.rehearsal.scopes.length >= 6} onClick={() => setDialog({ ...dialog, draft: { ...dialog.draft, rehearsal: { ...dialog.draft.rehearsal!, scopes: [...dialog.draft.rehearsal!.scopes, { bookId: "accounting", fromPage: 1, toPage: 1 }] } } })}>＋ 添加书页范围</button></div>}
        <p className="wf-small">使用 AI 模型模式只使用目标和你填写的背景，不接收文件输入。事项一经执行即不可改写或原地重跑。</p><div className="wf-modal-actions"><button type="button" className="wf-button" disabled={busy} onClick={() => setDialog(null)}>取消</button><button className="wf-primary" disabled={busy || (!dialog.original && hasPending("item"))}>{busy ? "保存中…" : "保存事项"}</button></div>
      </form>}
    </section></div>}
  </div>;
}
