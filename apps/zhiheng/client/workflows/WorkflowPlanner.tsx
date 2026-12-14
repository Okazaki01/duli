import {supportsTextConversation,usesOpenAiResponsesForTools} from '../../shared/reasoning';
import { useEffect, useRef, useState } from "react";
import { Bot, RefreshCw, Sparkles, X } from "lucide-react";
import type { Provider } from "../../shared/contracts";
import type { WorkflowPlanDetail, WorkflowPlanningInput, WorkflowPlanSummary } from "../../shared/workflow-planning";
import { workflowInputSchema, type WorkflowInput, type WorkflowsState } from "../../shared/workflows";
import { api } from "../workspace";
import "./WorkflowPlanner.css";

type Props = {
  providers: Provider[];
  agents: WorkflowsState["agents"];
  onClose: () => void;
  onUse: (draft: WorkflowInput) => boolean;
  initialPlanId?: string;
};

const labels: Record<WorkflowPlanSummary["status"], string> = {
  preview: "待确认", running: "规划中", ready: "可载入草稿", invalid: "结构未通过核对",
  cancelled: "已取消", unknown: "结果待确认 · 待核对", failed: "失败", interrupted: "已中断", expired: "预览已过期",
};
const terminal = (status: WorkflowPlanSummary["status"]) => status !== "preview" && status !== "running";
const displayTime = (value: string) => Number.isNaN(Date.parse(value)) ? value : new Date(value).toLocaleString("zh-CN");
const cost = (value: number | null) => value === null ? "未知" : `约 $${(value / 1_000_000).toFixed(6)}`;
const requestOutputLimit = (body: string) => { try { const data = JSON.parse(body); const value = data.max_completion_tokens ?? data.max_tokens; return typeof value === "number" ? `${value} token` : "未设置（由服务商处理）"; } catch { return "见请求 JSON"; } };
const planPath = (id: string) => `/workflow-planner/plans/${encodeURIComponent(id)}`;
const attemptedKey = "duli.workflow-planner.attempted";

function readAttempts() {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(attemptedKey) ?? "[]");
    return new Set<string>(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
  } catch { return new Set<string>(); }
}

export default function WorkflowPlanner({ providers, agents, onClose, onUse, initialPlanId }: Props) {
  const usableProviders = providers.filter(p => p.enabled && (p.hasKey || p.authMode==='chatgpt-plan') && supportsTextConversation(p) && (p.type === "openai-chat" || usesOpenAiResponsesForTools(p)));
  const usableAgents = agents.filter(a => a.enabled && a.mode === "live");
  const [input, setInput] = useState<WorkflowPlanningInput>({ title: "", goal: "", sourceText: "", providerId: usableProviders[0]?.id ?? "", agentIds: [], maxOutputTokens: null });
  const [detail, setDetail] = useState<WorkflowPlanDetail | null>(null);
  const [history, setHistory] = useState<WorkflowPlanSummary[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [error, setError] = useState("");
  const [preparing, setPreparing] = useState(false), [submitting, setSubmitting] = useState(false), [cancelling, setCancelling] = useState(false), [loadingDraft, setLoadingDraft] = useState(false), [loadingHistory, setLoadingHistory] = useState(false);
  const [expanded, setExpanded] = useState(false), [acknowledged, setAcknowledged] = useState(false), [acceptUnknown, setAcceptUnknown] = useState(false);
  const [attempts, setAttempts] = useState(readAttempts);
  const mounted = useRef(false), selectedId = useRef<string | null>(null), detailRef = useRef<WorkflowPlanDetail | null>(null), dispatchId = useRef<string | null>(null), cancellingIds = useRef(new Set<string>()), historySequence = useRef(0), loadSequence = useRef(0);
  const dialogRef = useRef<HTMLElement>(null);
  const active = submitting || detail?.state.status === "running";
  const missingAgentIds = input.agentIds.filter(id => !usableAgents.some(a => a.id === id));

  function resetConsent() { setExpanded(false); setAcknowledged(false); setAcceptUnknown(false); }
  function showDetail(next: WorkflowPlanDetail) {
    if (!mounted.current || selectedId.current !== next.preview.id) return;
    const old = detailRef.current;
    // A slower progress read must not replace an already observed terminal result.
    if (old && old.preview.id === next.preview.id && terminal(old.state.status) && !terminal(next.state.status)) return;
    detailRef.current = next; setDetail(next);
  }
  async function refreshHistory() {
    const seq = ++historySequence.current;
    try {
      const result = await api<WorkflowPlanSummary[]>("/workflow-planner/history", "GET", undefined, AbortSignal.timeout(10000));
      if (mounted.current && seq === historySequence.current) { setHistory(result); setHistoryError(""); }
    } catch (e) { if (mounted.current && seq === historySequence.current) setHistoryError("无法读取规划记录：" + (e as Error).message); }
  }
  async function refreshPlan(id: string, reportError = false) {
    try {
      const result = await api<WorkflowPlanDetail>(planPath(id), "GET", undefined, AbortSignal.timeout(10000));
      showDetail(result);
      return result;
    } catch (e) { if (mounted.current && reportError) setError("无法查询此记录：" + (e as Error).message + "。请稍后查询同一记录，不要重新发送。"); return null; }
  }
  async function requestCancel(id: string) {
    if (cancellingIds.current.has(id)) return;
    cancellingIds.current.add(id);
    if (mounted.current) { setCancelling(true); setError(""); }
    try {
      const result = await api<WorkflowPlanDetail>(`${planPath(id)}/cancel`, "POST", {}, AbortSignal.timeout(10000));
      showDetail(result);
      if (mounted.current) void refreshHistory();
    } catch (e) {
      if (mounted.current) { await refreshPlan(id); setError("取消结果尚未确认：" + (e as Error).message + "。请查询此记录的实际状态。"); }
    } finally { cancellingIds.current.delete(id); if (mounted.current) setCancelling(false); }
  }
  function cancelOnExit() {
    const id = dispatchId.current;
    if (id) void requestCancel(id);
  }
  useEffect(() => {
    mounted.current = true; void refreshHistory(); if (initialPlanId) void openHistory(initialPlanId);
    dialogRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const pagehide = () => {
      const id = dispatchId.current;
      if (id) void fetch(`/api${planPath(id)}/cancel`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", keepalive: true }).catch(() => {});
    };
    window.addEventListener("pagehide", pagehide);
    return () => { mounted.current = false; loadSequence.current++; historySequence.current++; window.removeEventListener("pagehide", pagehide); cancelOnExit(); };
  }, []);
  useEffect(() => {
    if (!active || !detail) return;
    const id = detail.preview.id;
    let stopped = false, timer: number | undefined;
    const poll = async () => {
      await refreshPlan(id);
      if (!stopped) timer = window.setTimeout(() => void poll(), 700);
    };
    timer = window.setTimeout(() => void poll(), 700);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [active, detail?.preview.id]);

  function change(patch: Partial<WorkflowPlanningInput>) {
    if (active || preparing || loadingDraft) return;
    setInput(previous => ({ ...previous, ...patch }));
    selectedId.current = null; detailRef.current = null; setDetail(null); setError(""); resetConsent();
  }
  async function prepare() {
    if (active || preparing || loadingDraft) return;
    if (input.title.trim().length < 2 || input.goal.trim().length < 2 || !usableProviders.some(p => p.id === input.providerId) || input.maxOutputTokens !== null && (!Number.isInteger(input.maxOutputTokens) || input.maxOutputTokens < 1 || input.maxOutputTokens > 1000000)) {
      setError("请填写至少两个字的标题和目标、选择可用模型；输出上限可留空或填写 1–1000000。"); return;
    }
    if (missingAgentIds.length) { setError("请先取消当前不可用的历史 AI 助手 选择，再准备预览。"); return; }
    setPreparing(true); setError(""); selectedId.current = null; detailRef.current = null; setDetail(null); resetConsent();
    const seq = ++loadSequence.current;
    try {
      const result = await api<WorkflowPlanDetail>("/workflow-planner/previews", "POST", input, AbortSignal.timeout(30000));
      if (mounted.current && seq === loadSequence.current) { selectedId.current = result.preview.id; showDetail(result); void refreshHistory(); }
    } catch (e) { if (mounted.current && seq === loadSequence.current) setError("无法准备预览：" + (e as Error).message); }
    finally { if (mounted.current && seq === loadSequence.current) setPreparing(false); }
  }
  async function openHistory(id: string) {
    if (active || preparing || loadingDraft) return;
    const seq = ++loadSequence.current;
    setLoadingHistory(true); setError(""); resetConsent(); selectedId.current = id; detailRef.current = null; setDetail(null);
    try {
      const result = await api<WorkflowPlanDetail>(planPath(id), "GET", undefined, AbortSignal.timeout(10000));
      if (result.preview.id !== id) throw Error("返回的规划记录与指定对象不匹配。");
      if (mounted.current && seq === loadSequence.current) { setInput(result.preview.input); showDetail(result); }
    } catch (e) { if (mounted.current && seq === loadSequence.current) setError("无法打开规划记录：" + (e as Error).message); }
    finally { if (mounted.current && seq === loadSequence.current) setLoadingHistory(false); }
  }
  async function generate() {
    if (!detail || active || dispatchId.current || preparing || !expanded || !acknowledged || attempts.has(detail.preview.id) || detail.state.status !== "preview" || (detail.preview.estimatedCostMicros === null && !acceptUnknown)) return;
    const { id, payloadHash } = detail.preview;
    const nextAttempts = new Set(attempts); nextAttempts.add(id); setAttempts(nextAttempts);
    try { window.localStorage.setItem(attemptedKey, JSON.stringify([...nextAttempts].slice(-200))); } catch { /* The server also enforces one dispatch per preview. */ }
    dispatchId.current = id; setSubmitting(true); setError("");
    try {
      const result = await api<WorkflowPlanDetail>(`${planPath(id)}/generate`, "POST", { payloadHash, acknowledge: true, acceptUnknownPricing: acceptUnknown });
      showDetail(result);
    } catch (e) {
      const found = await refreshPlan(id);
      if (mounted.current) setError(found && terminal(found.state.status) ? "请求已结束，请核对下方实际状态。" : "发送结果尚未确认：" + (e as Error).message + "。本次不会重发，请查询同一记录。");
    } finally {
      if (dispatchId.current === id) dispatchId.current = null;
      if (mounted.current) { setSubmitting(false); void refreshHistory(); }
    }
  }
  async function useDraft() {
    if (!detail || detail.state.status !== "ready" || !detail.state.proposalHash || active || loadingDraft) return;
    setLoadingDraft(true); setError("");
    try {
      const result = await api<WorkflowInput>(`${planPath(detail.preview.id)}/draft`, "POST", { proposalHash: detail.state.proposalHash, acknowledge: true }, AbortSignal.timeout(15000));
      if (!mounted.current) return;
      const parsed = workflowInputSchema.safeParse(result);
      if (!parsed.success || parsed.data.nodes.some(n => n.selection === "fixed" || n.agentId !== null)) { setError("返回的草稿结构或人选不符合要求，未载入画布。请刷新记录后核对。"); return; }
      if (onUse(parsed.data)) onClose();
    } catch (e) { if (mounted.current) { await refreshPlan(detail.preview.id); setError("无法载入草稿，请核对模型、AI 助手 和规划状态：" + (e as Error).message); } }
    finally { if (mounted.current) setLoadingDraft(false); }
  }

  const preview = detail?.preview, state = detail?.state;
  const alreadySent = preview ? attempts.has(preview.id) : false;
  const canGenerate = !!preview && state?.status === "preview" && !alreadySent && expanded && acknowledged && (preview.estimatedCostMicros !== null || acceptUnknown) && !active && !preparing;

  return <div className="planner-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="planner-dialog" role="dialog" aria-modal="true" aria-labelledby="planner-title" ref={dialogRef} onKeyDown={e => {
      if (e.key === "Escape") { e.stopPropagation(); onClose(); }
      if (e.key === "Tab") {
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]'));
        const first = items[0], last = items[items.length - 1];
        if (first && last && e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (first && last && !e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }}>
      <header className="planner-head"><div><h2 id="planner-title">AI 规划新工作流</h2><p>填写目标，核对一次模型请求，再将结果载入新的未保存草稿。</p></div><button className="flows-icon-button" aria-label="关闭 AI 规划" title="关闭" onClick={onClose}><X size={17} /></button></header>
      <div className="planner-notice">不会自动读取教材或笔记。你填写的内容及选中的 AI 助手 名称、职责和待确认文稿工具状态会发送给所选模型。</div>
      {error && <div className="flows-alert" role="alert">{error}</div>}
      <div className="planner-columns"><div className="planner-main">
        <fieldset className="planner-fields" disabled={active || preparing || loadingDraft || loadingHistory}>
          <div className="planner-section-title"><span>01</span><div><h3>描述要完成的事</h3><p>只使用你在这里输入的背景。</p></div></div>
          <label>新流程标题<input aria-label="新流程标题" maxLength={100} value={input.title} onChange={e => change({ title: e.target.value })} placeholder="例如：审查一份学习计划" /></label>
          <label>流程目标<textarea aria-label="流程目标" rows={3} maxLength={600} value={input.goal} onChange={e => change({ goal: e.target.value })} placeholder="希望各步骤共同完成什么？" /></label>
          <label>手填背景 <span>选填，最多 600 字</span><textarea aria-label="手填背景" rows={3} maxLength={600} value={input.sourceText} onChange={e => change({ sourceText: e.target.value })} placeholder="输入可以发送给模型的背景或摘要" /></label>
          <div className="planner-grid"><label>规划模型<select aria-label="规划模型" value={input.providerId} onChange={e => change({ providerId: e.target.value })}><option value="">请选择模型</option>{input.providerId && !usableProviders.some(p => p.id === input.providerId) && <option value={input.providerId}>历史模型不可用，请重新选择</option>}{usableProviders.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}</select></label><label>输出上限（token，可留空）<input aria-label="规划输出上限" type="number" min={1} max={1000000} step={1} value={input.maxOutputTokens ?? ""} onChange={e => change({ maxOutputTokens: e.target.value === "" ? null : Number(e.target.value) })} /></label></div><p className="planner-muted">留空即可沿用模型设置。模型也未填写时，由服务商决定。</p>
          {!usableProviders.length && <p className="planner-warning">请先在「AI 模型设置」连接 OpenAI 或兼容 Chat 的文本模型。</p>}
          <div className="planner-agents-head"><strong>可选 AI 助手 元数据</strong><span>已选 {input.agentIds.length} / 8 · 默认不选</span></div>
          <p className="planner-muted">只提供名称、职责及待确认文稿工具状态供规划参考；不会指定执行人选。</p>
          {!usableAgents.length && !missingAgentIds.length ? <p className="planner-muted">暂无已启用的使用 AI 模型 AI 助手；也可以不选 AI 助手 继续。</p> : <div className="planner-agent-list">{usableAgents.map(a => <label className="planner-check planner-agent" key={a.id}><input type="checkbox" aria-label={`选择 AI 助手 ${a.name}`} checked={input.agentIds.includes(a.id)} disabled={!input.agentIds.includes(a.id) && input.agentIds.length >= 8} onChange={e => change({ agentIds: e.target.checked ? [...input.agentIds, a.id] : input.agentIds.filter(id => id !== a.id) })} /><span><strong>{a.name}</strong><small>{a.responsibility}</small><small>待确认文稿工具：{a.candidateExtension ? "启用" : "未启用"}</small></span></label>)}{missingAgentIds.map(id => <label className="planner-check planner-agent" key={id}><input type="checkbox" aria-label={`取消不可用的 AI 助手 ${detail?.preview.agents.find(a => a.id === id)?.name ?? id}`} checked onChange={() => change({ agentIds: input.agentIds.filter(agentId => agentId !== id) })} /><span><strong>{detail?.preview.agents.find(a => a.id === id)?.name ?? id}</strong><small className="planner-warning">历史选择当前不可用；可以取消选择。</small></span></label>)}</div>}
          <button className="flows-primary planner-prepare" disabled={!usableProviders.length} onClick={() => void prepare()}><Sparkles size={15} />准备外发预览</button>
        </fieldset>
        {preparing && <p role="status" className="planner-muted">正在准备预览，尚未调用模型…</p>}
        {loadingHistory && <p role="status" className="planner-muted">正在读取规划记录…</p>}
        {preview && state && <section className="planner-preview" aria-label="规划预览与结果">
          <div className="planner-section-title"><span>02</span><div><h3>核对与规划</h3><p>{labels[state.status]}{state.gatewayStatus ? ` · ${state.gatewayStatus}` : ""}</p></div></div>
          <div className="planner-meta"><strong>{preview.providerName} · {preview.model}</strong><span>有效至 {displayTime(preview.expiresAt)}</span><span>预计输入 {preview.estimatedInputTokens} token · 输出上限 {requestOutputLimit(preview.bodyJson)} · 预计费用 {cost(preview.estimatedCostMicros)}</span><span>{preview.pricingLabel}</span>{preview.warnings.map((warning, i) => <p className="planner-warning" key={i}>{warning}</p>)}</div>
          <details key={`request-${preview.id}`} onToggle={e => { const isOpen = e.currentTarget.open; setExpanded(isOpen); if (!isOpen) setAcknowledged(false); }}><summary>展开准确外发请求 JSON</summary><p className="planner-muted">下列是发往所选模型的请求内容，不含密钥。请求摘要：{preview.requestHash}</p><pre>{preview.bodyJson}</pre></details>
          {state.status === "preview" && <><label className="planner-check"><input type="checkbox" checked={acknowledged} disabled={!expanded || alreadySent || active} onChange={e => setAcknowledged(e.target.checked)} />我已展开并核对准确请求、模型和费用状态，同意本次调用。</label>{preview.estimatedCostMicros === null && <label className="planner-check"><input type="checkbox" checked={acceptUnknown} disabled={alreadySent || active} onChange={e => setAcceptUnknown(e.target.checked)} />我了解本次费用未知，仍同意发送。</label>}<div className="planner-actions"><button className="flows-primary" disabled={!canGenerate} onClick={() => void generate()}><Bot size={15} />确认并调用一次</button>{alreadySent && <span className="planner-warning">本预览已发起过调用，不会再次发送。</span>}</div></>}
          {(active || state.cancelRequested) && <div className="planner-live"><span role="status">{state.cancelRequested ? "已请求停止，实际结果以记录状态为准。" : "正在规划；正文将在下方实时显示。"}</span>{active && <button className="flows-button" disabled={cancelling || state.cancelRequested} onClick={() => void requestCancel(preview.id)}>{cancelling ? "正在请求停止…" : "停止本次规划"}</button>}</div>}
          <div className="planner-result-state"><strong>{labels[state.status]}</strong><span>{state.message}</span>{state.error && <span className="planner-warning">{state.error}</span>}{state.usage && <span>实际用量：输入 {state.usage.inputTokens} · 输出 {state.usage.outputTokens} · 合计 {state.usage.totalTokens} token</span>}{state.finishReason && <span>结束原因：{state.finishReason}</span>}<button className="flows-link" onClick={() => void refreshPlan(preview.id, true)}>查询此记录状态</button></div>
          {state.text && <section className="planner-result-state" key={`text-${preview.id}`}><strong>模型返回正文 {active ? "· 正在接收" : ""}</strong><div style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",lineHeight:1.8}}>{state.text}</div></section>}
          {state.reasoning && <details key={`reasoning-${preview.id}`}><summary>供应商返回的思考内容 {active ? "· 正在接收" : ""}</summary><pre>{state.reasoning}</pre></details>}
          {state.proposal && <div className="planner-structure"><h4>草稿结构摘要</h4><p>{state.proposal.nodes.length} 个步骤 · {state.proposal.edges.length} 条连线 · 所有执行人选待后续分工</p><p>每个步骤的默认输入字数由独砺按连线数量分配，可在画布中调整。</p><ol>{state.proposal.nodes.map(node => <li key={node.id}><strong>{node.title}</strong> <span>{node.kind === "agent" ? "AI 步骤" : "人工确认"}</span></li>)}</ol><p>{state.proposal.edges.map(edge => `${state.proposal!.nodes.find(n => n.id === edge.from)?.title ?? "步骤"} → ${state.proposal!.nodes.find(n => n.id === edge.to)?.title ?? "步骤"}`).join("；")}</p><details key={`proposal-${preview.id}`}><summary>查看完整草稿内容</summary><pre>{JSON.stringify(state.proposal, null, 2)}</pre></details></div>}
          {state.status === "ready" && state.proposal && state.proposalHash && <div className="planner-load"><p>载入后是新建、未保存的定义；不会自动创建运行。可继续调整并通过现有流程保存。</p><button className="flows-primary" disabled={active || loadingDraft} onClick={() => void useDraft()}>{loadingDraft ? "正在核对并载入…" : "载入新流程草稿"}</button></div>}
        </section>}
      </div><aside className="planner-history" aria-label="规划历史"><div className="planner-history-head"><div><h3>规划记录</h3></div><button className="flows-icon-button" aria-label="刷新规划记录" title="刷新规划记录" onClick={() => void refreshHistory()}><RefreshCw size={14} /></button></div><p>记录可重新查看；不会自动继续调用。</p>{historyError && <p role="alert" className="planner-warning">{historyError}</p>}{history === null ? <p className="planner-muted">正在读取…</p> : !history.length ? <p className="planner-muted">暂无规划记录。</p> : <div className="planner-history-list">{history.map(item => <button key={item.id} disabled={active || preparing || loadingDraft} className={detail?.preview.id === item.id ? "selected" : ""} onClick={() => void openHistory(item.id)}><strong>{item.title}</strong><span>{labels[item.status]} · {displayTime(item.createdAt)}</span><small>{item.providerName} · {item.model}</small></button>)}</div>}</aside></div>
    </section>
  </div>;
}
