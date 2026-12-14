import { useEffect, useRef, useState } from "react";
import { ArrowRight, Eye, FileText, Globe2, Plus, RefreshCw, X } from "lucide-react";
import type { ObservationEvent, ObservationEventDetail, ObservationHandoffInput, ObservationHandoffPreview, ObservationHandoffResult, ObservationSource, ObservationSourceInput, ObservationState } from "../../shared/source-observation";
import type { SourceCandidatePrefill } from "../../shared/automation-rules";
import type { WorkflowDefinition, WorkflowsState } from "../../shared/workflows";
import { api, ApiError } from "../workspace";
import "./SourceObservation.css";

type Props = { onClose: () => void; onWorkflow: (workflow: WorkflowDefinition) => boolean; initialPrefill?: SourceCandidatePrefill | null; initialEventId?: string; initialSourceId?: string };
type ActiveCheck = { controller: AbortController; cancelled: boolean };
type HandoffRecovery = { kind: "preview" | "confirm"; eventId: string; preview?: ObservationHandoffPreview };
const sourcePath = (id: string) => `/source-observation/sources/${encodeURIComponent(id)}`;
const eventPath = (id: string) => `/source-observation/events/${encodeURIComponent(id)}`;
const time = (value?: string) => !value ? "尚无" : Number.isNaN(Date.parse(value)) ? value : new Date(value).toLocaleString("zh-CN");
const health: Record<ObservationSource["health"], string> = { idle: "待检查", checking: "检查中", healthy: "正常", unavailable: "失联", revisited: "历史版本重现", conflict: "冲突" };
const versionLabel = (version: string) => version.startsWith("note:") ? `笔记第 ${version.slice(5)} 版` : `页面快照 ${version.replace(/^sha256:/, "").slice(0, 8)}`;
const disposition: Record<ObservationEvent["disposition"], string> = { pending: "待处置", dismissed: "已忽略", "workflow-created": "已创建工作流", "handoff-pending": "待确认带入" };
const validUrl = (value: string) => { try { const url = new URL(value); return url.protocol === "https:" && url.hostname === "www.cicpa.org.cn" && !url.username && !url.password && !url.port && !url.hash; } catch { return false; } };
const cutsSurrogatePair = (text: string, position: number) => position > 0 && position < text.length && /[\uD800-\uDBFF]/.test(text[position - 1]) && /[\uDC00-\uDFFF]/.test(text[position]);

export default function SourceObservation({ onClose, onWorkflow, initialPrefill, initialEventId, initialSourceId }: Props) {
  const [state, setState] = useState<ObservationState | null>(null);
  const stateRef = useRef<ObservationState | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [kind, setKind] = useState<ObservationSourceInput["kind"]>("local-note");
  const [name, setName] = useState(""), [noteId, setNoteId] = useState(""), [url, setUrl] = useState("");
  const [publicDns, setPublicDns] = useState(false), [mode, setMode] = useState<"off" | "observe">("off");
  const [creating, setCreating] = useState(false), [pendingSource, setPendingSource] = useState<ObservationSourceInput | null>(null);
  const [foreground, setForeground] = useState(false), [visible, setVisible] = useState(!document.hidden);
  const [lockedIds, setLockedIds] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null), [detail, setDetail] = useState<ObservationEventDetail | null>(null), [detailLoading, setDetailLoading] = useState(false);
  const [dismissNote, setDismissNote] = useState(""), [title, setTitle] = useState(""), [goal, setGoal] = useState(""), [templateId, setTemplateId] = useState("");
  const [start, setStart] = useState(1), [length, setLength] = useState(1);
  const [preview, setPreview] = useState<ObservationHandoffPreview | null>(null), [expanded, setExpanded] = useState(false), [acknowledged, setAcknowledged] = useState(false);
  const [action, setAction] = useState<"dismiss" | "preview" | "confirm" | "open" | null>(null), [confirmUncertain, setConfirmUncertain] = useState(false);
  const [created, setCreated] = useState<WorkflowDefinition | null>(null);
  const mounted = useRef(false), dialog = useRef<HTMLElement>(null), sourceTarget = useRef<HTMLElement>(null), eventTarget = useRef<HTMLButtonElement>(null), stateSeq = useRef(0), detailSeq = useRef(0), selectedRef = useRef<string | null>(null);
  const controllers = useRef(new Set<AbortController>()), locks = useRef(new Set<string>()), checks = useRef(new Map<string, ActiveCheck>());
  const handoffController = useRef<AbortController | null>(null), recovery = useRef<HandoffRecovery | null>(null);
  const canClose = !creating && action !== "dismiss" && action !== "open";

  async function request<T>(path: string, method = "GET", body?: unknown, timeout = 15000, suppliedController?: AbortController): Promise<T> {
    const controller = suppliedController ?? new AbortController(); controllers.current.add(controller);
    const timer = window.setTimeout(() => controller.abort(), timeout);
    try { return await api<T>(path, method, body, controller.signal); }
    finally { window.clearTimeout(timer); controllers.current.delete(controller); }
  }
  async function refresh(showLoading = false) {
    const seq = ++stateSeq.current;
    if (showLoading && mounted.current) setLoading(true);
    try {
      const next = await request<ObservationState>("/source-observation/state");
      if (mounted.current && stateSeq.current === seq) { stateRef.current = next; setState(next); }
      return next;
    } catch (e) {
      if (mounted.current && seq === stateSeq.current) setError("读取来源观察失败：" + (e as Error).message);
      return null;
    } finally { if (mounted.current && stateSeq.current === seq) setLoading(false); }
  }
  function updateSource(next: ObservationSource) {
    const old = stateRef.current;
    if (!old) return;
    const existing = old.sources.find(source => source.id === next.id);
    if (existing && (existing.revision > next.revision || existing.checkSequence > next.checkSequence)) return;
    stateSeq.current++;
    const updated = { ...old, sources: existing ? old.sources.map(source => source.id === next.id ? next : source) : [...old.sources, next] };
    stateRef.current = updated; if (mounted.current) setState(updated);
  }
  function acquire(id: string) {
    if (locks.current.has(id)) return false;
    locks.current.add(id); if (mounted.current) setLockedIds([...locks.current]); return true;
  }
  function release(id: string) { locks.current.delete(id); if (mounted.current) setLockedIds([...locks.current]); }
  function cancelCheck(id: string, active: ActiveCheck) {
    if (active.cancelled) return;
    active.cancelled = true; active.controller.abort();
    // The server also receives an explicit stop, so aborting the browser request is not mistaken for stopping the fetch.
    void api<ObservationSource>(`${sourcePath(id)}/stop`, "POST", {}, AbortSignal.timeout(10000)).then(updateSource).catch(() => {});
  }
  function cancelChecks() { checks.current.forEach((active, id) => cancelCheck(id, active)); }
  async function loadInitial(retry = false) {
    const sources = await refresh(true);
    if (!mounted.current || !sources || (!retry && selectedRef.current !== null)) return;
    if (initialSourceId && !sources.sources.some(source => source.id === initialSourceId)) { setError("指定来源已不存在，请返回审查中心刷新。"); return; }
    if (initialEventId) {
      const event = sources.events.find(value => value.id === initialEventId);
      if (!event || (initialSourceId && event.sourceId !== initialSourceId)) { setError("指定观察事件不存在或不属于该来源，请返回审查中心刷新。"); return; }
      await loadEvent(initialEventId, true, true); return;
    }
    if (initialSourceId) { window.requestAnimationFrame(() => { sourceTarget.current?.scrollIntoView({ block: "center" }); sourceTarget.current?.focus({ preventScroll: true }); }); return; }
    if (!initialPrefill) return;
    const result = await loadEvent(initialPrefill.eventId);
    if (!mounted.current || selectedRef.current !== initialPrefill.eventId || !result) return;
    if (result.current && result.event.disposition === "pending" && !result.pendingHandoff) {
      setStart(initialPrefill.start + 1); setLength(initialPrefill.length);
      setTitle(initialPrefill.title); setGoal(initialPrefill.goal);
      setNotice("已带入规则候选的范围、标题和目标，请核对来源后自行准备预览。");
    } else {
      setNotice("来源候选已有处置或不再是当前版本，显示原有状态；没有自动创建或覆盖带入。");
    }
  }
  useEffect(() => {
    mounted.current = true; void loadInitial();
    dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const visibility = () => {
      const next = !document.hidden; setVisible(next);
      if (!next) { cancelChecks(); handoffController.current?.abort(); }
      else {
        void refresh();
        if (recovery.current) { const pending = recovery.current; recovery.current = null; void recoverHandoff(pending); }
      }
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      mounted.current = false; stateSeq.current++; detailSeq.current++;
      document.removeEventListener("visibilitychange", visibility); cancelChecks();
      controllers.current.forEach(controller => controller.abort());
    };
  }, []);
  useEffect(() => {
    if (!foreground || !visible) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      for (const source of stateRef.current?.sources ?? []) if (source.mode === "observe") void checkSource(source);
    }, 60000);
    return () => window.clearInterval(timer);
  }, [foreground, visible]);
  useEffect(() => {
    if (initialEventId && selectedId === initialEventId && detail?.event.id === initialEventId) {
      eventTarget.current?.scrollIntoView({ block: "center" }); eventTarget.current?.focus({ preventScroll: true });
    }
  }, [initialEventId, selectedId, detail?.event.id]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (canClose) onClose(); return; }
      if (event.key !== "Tab" || !dialog.current) return;
      const items = Array.from(dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')).filter(item => item.getClientRects().length > 0);
      if (!items.length) return;
      const index = items.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && index <= 0) { event.preventDefault(); items[items.length - 1].focus(); }
      else if (!event.shiftKey && (index === items.length - 1 || index < 0)) { event.preventDefault(); items[0].focus(); }
    };
    window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [canClose, onClose]);

  async function createSource(input: ObservationSourceInput) {
    if (creating) return;
    setCreating(true); setError(""); setNotice("");
    try {
      const result = await request<ObservationSource>("/source-observation/sources", "POST", input);
      if (!mounted.current) return;
      setPendingSource(null); setName(""); setUrl(""); setNoteId(""); setMode("off"); setPublicDns(false);
      updateSource(result); setNotice("来源已创建。首次检查会建立基线，不会调用模型。"); await refresh();
    } catch (e) {
      if (!mounted.current) return;
      if (!(e instanceof ApiError) || e.status >= 500) {
        setPendingSource(input); setError("创建来源的结果尚未确认，请使用原操作重试；不会生成新的操作 ID。" + (e as Error).message);
      } else { setPendingSource(null); setError("无法创建来源：" + (e as Error).message); }
    } finally { if (mounted.current) setCreating(false); }
  }
  function submitSource() {
    if (name.trim().length < 2 || name.trim().length > 80 || (kind === "local-note" && !noteId) || (kind === "official-page" && !validUrl(url.trim()))) {
      setError("请填写来源名称，并选择本机笔记或填写 https://www.cicpa.org.cn 下的单个网址。"); return;
    }
    const base = { name: name.trim(), mode, operationId: crypto.randomUUID() };
    const input: ObservationSourceInput = kind === "local-note" ? { ...base, kind, noteId } : { ...base, kind, url: url.trim(), publicDns };
    void createSource(input);
  }
  async function changeMode(source: ObservationSource, nextMode: "off" | "observe") {
    if (source.mode === nextMode || !acquire(source.id)) return;
    setError("");
    try {
      const current = stateRef.current?.sources.find(item => item.id === source.id);
      if (!current || current.revision !== source.revision) { await refresh(); setError("来源版本已变化，请刷新后重试。"); return; }
      const result = await request<ObservationSource>(sourcePath(source.id), "PATCH", { revision: source.revision, mode: nextMode });
      if (mounted.current) { updateSource(result); setNotice(nextMode === "off" ? "来源已关闭。" : "来源已设为仅观察；前台观察仍需单独勾选。"); }
    } catch (e) { if (mounted.current) { await refresh(); setError("来源状态未更新，请核对最新版本：" + (e as Error).message); } }
    finally { release(source.id); }
  }
  async function checkSource(source: ObservationSource) {
    if (document.hidden || !mounted.current || !acquire(source.id)) return;
    const active: ActiveCheck = { controller: new AbortController(), cancelled: false };
    checks.current.set(source.id, active); setError("");
    const timer = window.setTimeout(() => cancelCheck(source.id, active), 30000);
    try {
      const current = stateRef.current?.sources.find(item => item.id === source.id);
      if (!current || current.revision !== source.revision || (foreground && current.mode !== source.mode)) { await refresh(); return; }
      const result = await api<ObservationSource>(`${sourcePath(source.id)}/check`, "POST", {}, active.controller.signal);
      if (mounted.current && !active.cancelled) { updateSource(result); await refresh(); }
    } catch (e) {
      if (mounted.current && !active.cancelled) { await refresh(); setError("检查结果未确认，请查看最新状态：" + (e as Error).message); }
    } finally {
      window.clearTimeout(timer); if (checks.current.get(source.id) === active) checks.current.delete(source.id); release(source.id);
    }
  }
  async function loadEvent(id: string, reset = true, locateOnly = false) {
    const seq = ++detailSeq.current; selectedRef.current = id; setSelectedId(id); setDetailLoading(true);
    if (reset) { setDetail(null); setPreview(null); setExpanded(false); setAcknowledged(false); setConfirmUncertain(false); setCreated(null); setDismissNote(""); setTitle(""); setGoal(""); setTemplateId(""); setStart(1); setLength(1); }
    try {
      const next = await request<ObservationEventDetail>(eventPath(id));
      if (mounted.current && seq === detailSeq.current && selectedRef.current === id) {
        setDetail(next);
        if (next.pendingHandoff && !locateOnly) { setPreview(next.pendingHandoff); setTitle(next.pendingHandoff.title); setGoal(next.pendingHandoff.goal); setTemplateId(next.pendingHandoff.templateId ?? ""); setStart(next.pendingHandoff.start + 1); setLength(next.pendingHandoff.length); }
        else if (reset) { const initialLength = Math.min(400, Math.max(1, next.text.length)); setLength(cutsSurrogatePair(next.text, initialLength) ? initialLength - 1 : initialLength); }
      }
      return next;
    } catch (e) { if (mounted.current && seq === detailSeq.current) setError("无法读取候选：" + (e as Error).message); return null; }
    finally { if (mounted.current && seq === detailSeq.current) setDetailLoading(false); }
  }
  async function recoverHandoff(pending: HandoffRecovery) {
    if (selectedRef.current !== pending.eventId) return;
    const latest = await loadEvent(pending.eventId, false); await refresh();
    if (!mounted.current || selectedRef.current !== pending.eventId) return;
    if (latest?.event.disposition === "workflow-created") {
      setConfirmUncertain(false); setNotice("工作流定义已创建并保存；请打开已有工作流。"); setError("");
    } else if (latest?.pendingHandoff) {
      setPreview(latest.pendingHandoff); setConfirmUncertain(true);
      setError("已恢复这次已确认的带入；请核对后用同一预览继续。");
    } else if (pending.kind === "confirm") {
      setPreview(pending.preview ?? null); setConfirmUncertain(true);
      setError("创建结果尚未确认；请查询或重试同一预览，不要更换预览 ID。");
    } else setError("预览读取已停止；请重新准备并核对带入内容。");
  }
  async function dismiss() {
    if (!detail || action) return;
    setAction("dismiss"); setError("");
    try {
      await request<ObservationEvent>(`${eventPath(detail.event.id)}/dismiss`, "POST", { acknowledge: true, note: dismissNote });
      if (mounted.current) { setNotice("已记录忽略决定。"); await loadEvent(detail.event.id, false); await refresh(); }
    } catch (e) { if (mounted.current) { await loadEvent(detail.event.id, false); await refresh(); setError("忽略结果未确认，请查看候选的处置记录：" + (e as Error).message); } }
    finally { if (mounted.current) setAction(null); }
  }
  async function prepare() {
    if (!detail || action || preview) return;
    const input: ObservationHandoffInput = { title: title.trim(), goal: goal.trim(), templateId: templateId || null, start: start - 1, length };
    if (input.title.length < 2 || input.goal.length < 2 || !Number.isInteger(start) || start < 1 || !Number.isInteger(length) || length < 1 || length > 400 || start - 1 + length > detail.text.length || cutsSurrogatePair(detail.text, input.start) || cutsSurrogatePair(detail.text, input.start + length)) {
      setError("请填写标题和目标，并选择正文范围内 1–400 个字符；起止位置不能切开一个字符。"); return;
    }
    setAction("preview"); setError(""); setNotice(""); setExpanded(false); setAcknowledged(false);
    const controller = new AbortController(); handoffController.current = controller;
    try {
      const result = await request<ObservationHandoffPreview>(`${eventPath(detail.event.id)}/handoff-preview`, "POST", input, 30000, controller);
      if (mounted.current) { setPreview(result); await loadEvent(detail.event.id, false); await refresh(); }
    } catch (e) {
      if (mounted.current && document.hidden && controller.signal.aborted) { recovery.current = { kind: "preview", eventId: detail.event.id }; setError("页面已隐藏，预览读取已停止；返回后查询候选状态。"); }
      else if (mounted.current) { const latest = await loadEvent(detail.event.id, false); await refresh(); setError(latest?.pendingHandoff ? "已从候选记录恢复本次预览，请展开核对。" : "预览结果未确认，请刷新候选记录后再操作：" + (e as Error).message); }
    } finally { if (handoffController.current === controller) handoffController.current = null; if (mounted.current) setAction(null); }
  }
  async function fetchWorkflow(id: string) {
    const next = await request<WorkflowsState>("/workflows/state");
    const workflow = next.workflows.find(item => item.id === id);
    if (!workflow) throw new Error("工作流尚未出现在列表中，请稍后重试打开。");
    return workflow;
  }
  function useWorkflow(workflow: WorkflowDefinition) { if (onWorkflow(workflow)) onClose(); }
  async function openCreated() {
    const id = created?.id ?? detail?.event.workflowId;
    if (!id || action) return;
    setAction("open"); setError("");
    try { const workflow = created ?? await fetchWorkflow(id); if (mounted.current) { setCreated(workflow); useWorkflow(workflow); } }
    catch (e) { if (mounted.current) setError("无法打开已创建的工作流：" + (e as Error).message); }
    finally { if (mounted.current) setAction(null); }
  }
  async function confirm() {
    if (!detail || !preview || !expanded || !acknowledged || action) return;
    const original = preview; const id = detail.event.id;
    setAction("confirm"); setError(""); setNotice("");
    const controller = new AbortController(); handoffController.current = controller;
    try {
      const result = await request<ObservationHandoffResult>(`${eventPath(id)}/handoff-confirm`, "POST", { previewId: original.id, payloadHash: original.payloadHash, acknowledge: true }, 30000, controller);
      if (!mounted.current) return;
      setConfirmUncertain(false); setCreated(result.workflow); setDetail(old => old ? { ...old, event: result.event } : old);
      setNotice("工作流定义已创建并保存，尚未运行。可以打开画布继续核对。"); void refresh(); useWorkflow(result.workflow);
    } catch (e) {
      if (!mounted.current) return;
      if (document.hidden && controller.signal.aborted) {
        recovery.current = { kind: "confirm", eventId: id, preview: original }; setConfirmUncertain(true);
        setError("页面已隐藏，确认读取已停止；返回后查询结果并保留同一预览。"); return;
      }
      setConfirmUncertain(true); const latest = await loadEvent(id, false); await refresh();
      if (latest?.event.disposition === "workflow-created") { setConfirmUncertain(false); setNotice("工作流定义已创建并保存；请打开已有工作流。 "); }
      else if (e instanceof ApiError && e.status < 500 && latest?.event.disposition === "pending") { setPreview(null); setConfirmUncertain(false); setExpanded(false); setAcknowledged(false); setError("本次确认未通过：" + e.message + "。请重新准备并核对预览。"); }
      else { setPreview(latest?.pendingHandoff ?? original); setError("创建结果尚未确认，请查询或使用同一预览重试；不会更换预览 ID。" + (e as Error).message); }
    } finally { if (handoffController.current === controller) handoffController.current = null; if (mounted.current) setAction(null); }
  }
  const source = detail && state?.sources.find(item => item.id === detail.event.sourceId);
  const canPrepare = Boolean(detail?.current && source && source.health !== "unavailable" && source.health !== "revisited" && source.health !== "conflict" && source.health !== "checking" && detail.event.disposition === "pending");
  const canConfirm = Boolean(detail?.event.disposition === "handoff-pending" || (detail?.current && source && source.health !== "unavailable" && source.health !== "revisited" && source.health !== "conflict" && source.health !== "checking"));
  const selectedExcerpt = detail && Number.isInteger(start) && Number.isInteger(length) && start >= 1 && length >= 1 && length <= 400 && start - 1 + length <= detail.text.length && !cutsSurrogatePair(detail.text, start - 1) && !cutsSurrogatePair(detail.text, start - 1 + length) ? detail.text.slice(start - 1, start - 1 + length) : "";
  const createdId = created?.id ?? (detail?.event.disposition === "workflow-created" ? detail.event.workflowId : undefined);

  return <div className="observation-backdrop"><section className="observation-dialog" ref={dialog} role="dialog" aria-modal="true" aria-labelledby="observation-title">
    <header className="observation-header"><div><h2 id="observation-title">资料来源与更新</h2><p>观察单篇本机笔记或中注协官网的单一网页，由你决定是否带入工作流。</p></div><button className="observation-icon" aria-label="关闭来源与观察" disabled={!canClose} onClick={onClose}><X size={19} /></button></header>
    <div className="observation-body">
      <div className="observation-intro"><Eye size={18} /><div><strong>观察只记录变化，不会自动调用模型或运行工作流</strong><p>本机笔记不会因观察上传。创建工作流时，仅带入你选定的最多 400 个字符；后续运行仍需另行确认。</p></div></div>
      {error && <div className="observation-alert" role="alert">{error}</div>}{notice && <div className="observation-notice" role="status">{notice}</div>}
      {initialPrefill && state && selectedId === initialPrefill.eventId && !detail && !detailLoading && <button className="observation-button" onClick={() => void loadInitial(true)}><RefreshCw size={14} />重试读取带入来源</button>}
      {loading && !state ? <p className="observation-muted">正在读取来源与候选…</p> : !state ? <button className="observation-button" onClick={() => void loadInitial(true)}><RefreshCw size={15} />重试读取</button> : <>
        <div className="observation-overview"><div><h3>我的来源</h3><p>{state.notice || "按需手动检查，也可在此面板开启前台观察。"}</p></div><label className="observation-check"><input type="checkbox" checked={foreground} onChange={e => { setForeground(e.target.checked); if (!e.target.checked) cancelChecks(); }} />前台观察（每 60 秒）<small>仅面板打开且页面可见时检查“仅观察”来源；离开或隐藏即停止。</small></label></div>
        <details className="observation-add"><summary><Plus size={16} />添加来源</summary><div className="observation-add-form"><fieldset disabled={creating || !!pendingSource}>
          <div className="observation-form-grid"><label>来源名称<input maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="为这个来源命名" /></label><label>来源类型<select value={kind} onChange={e => setKind(e.target.value as ObservationSourceInput["kind"])}><option value="local-note">本机笔记</option><option value="official-page">中注协官网网页</option></select></label></div>
          {kind === "local-note" ? <label>选择单篇本机笔记<select value={noteId} onChange={e => setNoteId(e.target.value)}><option value="">请选择笔记</option>{state.notes.map(note => <option value={note.id} key={note.id}>{note.title} · {note.subject} · 版本 {note.revision}</option>)}</select>{!state.notes.length && <small>当前没有可选的本机笔记。</small>}</label> : <><label>单个官网网址<input type="url" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://www.cicpa.org.cn/…" /></label><label className="observation-check"><input type="checkbox" checked={publicDns} onChange={e => setPublicDns(e.target.checked)} />使用 Cloudflare DNS 查询固定官网域名<small>只将固定域名 www.cicpa.org.cn 交给 Cloudflare DNS，不发送网址路径或笔记。</small></label></>}
          <label>初始模式<select value={mode} onChange={e => setMode(e.target.value as "off" | "observe")}><option value="off">关闭（默认）</option><option value="observe">仅观察</option></select></label><button className="observation-primary" type="button" onClick={submitSource}><Plus size={15} />创建来源</button>
        </fieldset>{pendingSource && <div className="observation-pending"><p>来源创建结果尚未确认，保留原操作 ID。</p><button className="observation-button" disabled={creating} onClick={() => void createSource(pendingSource)}>查询／重试同次创建</button></div>}</div></details>
        <div className="observation-sources">{!state.sources.length ? <p className="observation-empty">还没有来源。添加一篇本机笔记或一个官网网页开始观察。</p> : state.sources.map(item => <article className="observation-source" key={item.id} data-source-id={item.id} ref={item.id === initialSourceId ? sourceTarget : undefined} tabIndex={-1}><div className="observation-source-top"><span className="observation-source-icon">{item.kind === "local-note" ? <FileText size={17} /> : <Globe2 size={17} />}</span><div><h4>{item.name}</h4><p>{item.kind === "local-note" ? "本机笔记" : "中注协官网网页"} · {item.mode === "off" ? "已关闭" : health[item.health]}</p></div><span className={"observation-health " + item.health}>{item.mode === "off" ? "已关闭" : health[item.health]}</span></div><p className="observation-locator">{item.kind === "official-page" ? item.url : state.notes.find(note => note.id === item.noteId)?.title ?? "原笔记不可用"}</p>{item.message && <p className="observation-message">{item.message}</p>}<p className="observation-meta">上次检查：{time(item.lastCheckedAt)} · 上次成功：{time(item.lastSuccessAt)} · 已观察 {item.observedVersions} 个版本</p><div className="observation-source-actions"><label>模式<select aria-label={`${item.name}模式`} value={item.mode} disabled={lockedIds.includes(item.id)} onChange={e => void changeMode(item, e.target.value as "off" | "observe")}><option value="off">关闭</option><option value="observe">仅观察</option></select></label><button className="observation-button" disabled={lockedIds.includes(item.id) || !visible || item.mode === "off"} title={item.mode === "off" ? "请先切换为仅观察" : "手动检查此来源"} onClick={() => void checkSource(item)}><RefreshCw size={14} />手动检查</button>{checks.current.has(item.id) && <button className="observation-button" onClick={() => { const active = checks.current.get(item.id); if (active) cancelCheck(item.id, active); }}>停止检查</button>}</div></article>)}</div>
        <div className="observation-candidates-heading"><div><h3>观察候选</h3><p>基线和变化留在这里，由你决定忽略或准备带入。</p></div><button className="observation-button" onClick={() => void refresh()}><RefreshCw size={14} />刷新记录</button></div>
        <div className="observation-candidates"><div className="observation-list">{!state.events.length ? <p className="observation-empty">还没有观察候选。首次成功检查会记录基线。</p> : state.events.map(event => <button className={"observation-event " + (selectedId === event.id ? "selected" : "")} key={event.id} data-event-id={event.id} ref={event.id === initialEventId ? eventTarget : undefined} disabled={!!action} onClick={() => void loadEvent(event.id)}><span><strong>{event.title}</strong><small>{event.sourceName} · {event.kind === "baseline" ? "首次基线" : "变化"}</small></span><span className="observation-event-status">{disposition[event.disposition]}</span><small>{versionLabel(event.version)} · {time(event.observedAt)}</small></button>)}</div>
          <div className="observation-detail">{detailLoading ? <p className="observation-muted">正在读取候选…</p> : !detail ? <p className="observation-empty">选择一条候选，查看正文和处置记录。</p> : <>
            <span className="observation-eyebrow">{detail.event.kind === "baseline" ? "BASELINE / 首次基线" : "CHANGE / 变化"}</span><h4>{detail.event.title}</h4><p className="observation-meta">{detail.event.sourceName} · {versionLabel(detail.event.version)} · {detail.event.chars} 字符 · {time(detail.event.observedAt)}</p><details className="observation-text"><summary>版本与校验记录</summary><p>来源：{detail.event.sourceLocator}</p><p>版本：{detail.event.version}</p><p className="observation-hash">内容摘要：{detail.event.contentHash}</p></details><p className="observation-disposition">处置：{disposition[detail.event.disposition]}{detail.event.decisionAt ? ` · ${time(detail.event.decisionAt)}` : ""}{detail.event.decisionNote ? ` · ${detail.event.decisionNote}` : ""}</p>
            <details className="observation-text"><summary>展开来源正文（纯文本）</summary><pre>{detail.text}</pre></details>
            {createdId ? <div className="observation-complete"><strong>工作流定义已创建</strong><p>尚未运行。每个候选只创建一份工作流。</p><button className="observation-primary" disabled={!!action} onClick={() => void openCreated()}>打开已有工作流 <ArrowRight size={15} /></button></div> : <>
              {!canPrepare && !preview && detail.event.disposition === "pending" && <p className="observation-warning">此候选不是可用的当前版本，或来源失联／存在冲突。请先检查并恢复来源，不能使用旧快照创建工作流。</p>}
              {!preview && detail.event.disposition === "pending" && <div className="observation-dismiss"><label>忽略备注（可选）<input maxLength={300} value={dismissNote} onChange={e => setDismissNote(e.target.value)} /></label><button className="observation-button" disabled={!!action} onClick={() => void dismiss()}>忽略此候选</button></div>}
              {(canPrepare || preview) && <div className="observation-handoff"><h4>准备带入工作流</h4><p>位置从 1 开始；只复制所选片段，不会修改原文。</p><fieldset disabled={!!preview || !!action}><div className="observation-form-grid"><label>起始位置<input type="number" min={1} max={Math.max(1, detail.text.length)} value={start} onChange={e => setStart(Number(e.target.value))} /></label><label>长度（最多 400）<input type="number" min={1} max={400} value={length} onChange={e => setLength(Number(e.target.value))} /></label></div><p className="observation-excerpt-label">实际摘录 · {selectedExcerpt.length} 字符</p><pre className="observation-excerpt">{selectedExcerpt || "请选择正文范围内的有效片段。"}</pre><label>工作流标题<input aria-label="工作流标题" value={title} maxLength={100} onChange={e => setTitle(e.target.value)} placeholder="填写你自己的标题" /></label><label>工作目标<textarea aria-label="工作目标" value={goal} maxLength={600} rows={3} onChange={e => setGoal(e.target.value)} placeholder="填写你希望达成的目标" /></label><label>工作流模板<select value={templateId} onChange={e => setTemplateId(e.target.value)}><option value="">默认：分析 → 审查 → 人工确认</option>{state.templates.map(template => <option key={template.id} value={template.id}>{template.title} · 版本 {template.revision}</option>)}</select></label><p className="observation-muted">选择已有模板会保留其中固定指定的 AI 助手，不会覆盖原工作流。默认模板不包含候选工具。</p><button className="observation-primary" disabled={!canPrepare} onClick={() => void prepare()}>准备准确带入预览</button></fieldset>
                {preview && <><details className="observation-preview" onToggle={e => { const open = e.currentTarget.open; setExpanded(open); if (!open) setAcknowledged(false); }}><summary>展开并核对本次带入预览</summary><dl><div><dt>标题</dt><dd>{preview.title}</dd></div><div><dt>目标</dt><dd>{preview.goal}</dd></div><div><dt>模板</dt><dd>{preview.templateName}{preview.templateRevision ? ` · 版本 ${preview.templateRevision}` : ""}</dd></div><div><dt>来源版本</dt><dd>{preview.sourceRevision} · 正文位置 {preview.start + 1}，长度 {preview.length}</dd></div><div><dt>预览有效至</dt><dd>{time(preview.expiresAt)}</dd></div></dl><p>实际摘录</p><pre>{preview.excerpt}</pre><p>实际带入的来源文本</p><pre>{preview.sourceText}</pre><p>固定 AI 助手</p>{preview.fixedAssignments.length ? <ul>{preview.fixedAssignments.map((assignment, i) => <li key={i}>{assignment.title} · {assignment.agentName ?? assignment.agentId}</li>)}</ul> : <p>无固定 AI 助手</p>}<p className="observation-hash">预览摘要 {preview.payloadHash}</p></details><label className="observation-check"><input type="checkbox" checked={acknowledged} disabled={!expanded || !!action} onChange={e => setAcknowledged(e.target.checked)} />我已核对以上带入内容和模板，同意创建新的工作流定义。</label>{detail.event.disposition === "handoff-pending" && <p className="observation-notice">这次带入已经确认，重试只会补齐同一个工作流定义。</p>}{!canConfirm && <p className="observation-warning">当前来源不可用或候选已不是当前版本，请先检查来源并刷新。已有预览不会自动创建。</p>}<div className="observation-confirm-actions"><button className="observation-primary" disabled={!expanded || !acknowledged || !!action || (!canConfirm && !confirmUncertain)} onClick={() => void confirm()}>{confirmUncertain ? "查询／重试同次确认" : "确认创建工作流"}</button><button className="observation-button" disabled={!!action} onClick={() => { void loadEvent(detail.event.id, false); void refresh(); }}>刷新候选状态</button></div><p className="observation-muted">只创建定义，不运行。若结果尚未确认，将保留同一预览重试。</p></>}
              </div>}
            </>}
          </>}</div></div>
      </>}
    </div>
  </section></div>;
}
