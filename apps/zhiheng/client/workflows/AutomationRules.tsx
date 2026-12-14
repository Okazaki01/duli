import { useEffect, useRef, useState } from "react";
import { ArrowRight, ClipboardList, Plus, RefreshCw, X } from "lucide-react";
import { automationRuleInputSchema, type AutomationRule, type AutomationRuleInput, type AutomationState, type RuleCandidate, type RulePreview, type SourceCandidatePrefill } from "../../shared/automation-rules";
import { api, ApiError } from "../workspace";
import "./AutomationRules.css";

type Props = { onClose: () => void; onSource: (prefill: SourceCandidatePrefill) => void; initialRuleId?: string; initialCandidateId?: string; expectedRevision?: number };
type Form = Omit<AutomationRuleInput, "keywords" | "excerptChars" | "maxTotal" | "maxPerDay" | "expiresAt"> & {
  keywordsText: string; excerptChars: string; maxTotal: string; maxPerDay: string; expiresAt: string;
};
type Editing = { id: string; revision: number } | null;
type PendingCreate = { input: AutomationRuleInput; operationId: string };
const pendingKey = "duli.automation-rule.pending-create.v1";
const rulePath = (id: string) => `/automation-rules/rules/${encodeURIComponent(id)}`;
const time = (value?: string) => !value ? "—" : Number.isNaN(Date.parse(value)) ? value : new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(value));
const status: Record<AutomationRule["effective"], string> = { off: "已停用", active: "生效中", expired: "已过期 · 需修改后重审", exhausted: "额度已耗尽", "source-changed": "来源设置已变化 · 需重审" };
const fieldLabel: Record<AutomationRuleInput["matchField"], string> = { title: "标题", body: "正文", both: "标题与正文" };
const modeLabel: Record<AutomationRuleInput["matchMode"], string> = { any: "任一关键词", all: "全部关键词" };
function ruleStatus(rule: AutomationRule, now: number) {
  const prefix = rule.enabled ? "" : "已停用 · ";
  if (Date.parse(rule.expiresAt) <= now) return prefix + "已过期 · 需修改后重审";
  if (rule.totalCreated >= rule.maxTotal) return prefix + "总额度已耗尽";
  if (rule.todayCreated >= rule.maxPerDay) return prefix + "今日额度已耗尽";
  return status[rule.effective];
}

function localDate(value: Date) {
  if (Number.isNaN(value.getTime())) return "";
  return new Date(value.getTime() - value.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function blankForm(): Form {
  return { name: "", goal: "", sourceIds: [], keywordsText: "", matchField: "both", matchMode: "any", includeBaseline: false, excerptChars: "200", maxTotal: "20", maxPerDay: "5", expiresAt: localDate(new Date(Date.now() + 7 * 86400000)) };
}
function formOf(rule: AutomationRule): Form {
  return { name: rule.name, goal: rule.goal, sourceIds: [...rule.sourceIds], keywordsText: rule.keywords.join("\n"), matchField: rule.matchField, matchMode: rule.matchMode, includeBaseline: rule.includeBaseline, excerptChars: String(rule.excerptChars), maxTotal: String(rule.maxTotal), maxPerDay: String(rule.maxPerDay), expiresAt: localDate(new Date(rule.expiresAt)) };
}
function readPending(): PendingCreate | null {
  try {
    const raw = sessionStorage.getItem(pendingKey);
    if (!raw) return null;
    const value = JSON.parse(raw) as PendingCreate;
    const parsed = automationRuleInputSchema.safeParse(value.input);
    return parsed.success && typeof value.operationId === "string" && /^[0-9a-f-]{36}$/i.test(value.operationId) ? { input: parsed.data, operationId: value.operationId } : null;
  } catch { return null; }
}
function keepPending(value: PendingCreate | null) {
  try { if (value) sessionStorage.setItem(pendingKey, JSON.stringify(value)); else sessionStorage.removeItem(pendingKey); return true; }
  catch { return false; }
}
function previewProblem(state: AutomationState | null, rule: AutomationRule | undefined, preview: RulePreview | null, now: number): string {
  if (!state || !rule || !preview || rule.id !== preview.ruleId || rule.revision !== preview.ruleRevision) return "规则版本已变化，请重新预演。";
  if (Date.parse(preview.expiresAt) <= now || !Number.isFinite(Date.parse(preview.expiresAt))) return "预演已过期，请重新预演。";
  if (Date.parse(rule.expiresAt) <= now || !Number.isFinite(Date.parse(rule.expiresAt))) return "规则已过期，请修改期限并重新预演。";
  if (rule.totalCreated >= rule.maxTotal) return "这条规则的累计总额度已耗尽。";
  if (rule.sourceIds.some(id => { const source = state.sources.find(item => item.id === id); return !source || source.mode !== "observe" || source.health !== "healthy"; })) return "来源尚未启用或当前不可用，请先检查来源并重新预演。";
  if (rule.sourceIds.some(id => {
    const source = state.sources.find(item => item.id === id), row = preview.rows.find(item => item.sourceId === id);
    return !source || !row || source.revision !== row.sourceRevision || (source.currentEventId ?? null) !== row.eventId;
  })) return "来源设置或当前版本已变化，请重新预演。";
  return "";
}

export default function AutomationRules({ onClose, onSource, initialRuleId, initialCandidateId, expectedRevision }: Props) {
  const [state, setState] = useState<AutomationState | null>(null), [loading, setLoading] = useState(true);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [entryWarning, setEntryWarning] = useState("");
  const [form, setForm] = useState<Form>(blankForm), [baseline, setBaseline] = useState(() => JSON.stringify(form));
  const [editing, setEditing] = useState<Editing>(null), [preview, setPreview] = useState<RulePreview | null>(null), [previewRule, setPreviewRule] = useState<AutomationRule | null>(null);
  const [expanded, setExpanded] = useState(false), [acknowledged, setAcknowledged] = useState(false), [now, setNow] = useState(Date.now());
  const [pendingCreate, setPendingCreate] = useState<PendingCreate | null>(readPending), [pendingStored, setPendingStored] = useState(true);
  const [busy, setBusy] = useState(false), [dismissNotes, setDismissNotes] = useState<Record<string, string>>({});
  const mounted = useRef(false), stateSeq = useRef(0), busyRef = useRef(false), dialog = useRef<HTMLElement>(null), candidateTarget = useRef<HTMLElement>(null);
  const currentRule = editing ? state?.rules.find(item => item.id === editing.id) : undefined;
  const dirty = JSON.stringify(form) !== baseline;
  const changedRevision = !!editing && (!currentRule || currentRule.revision !== editing.revision);
  const stale = previewProblem(state, currentRule, preview, now);

  async function refresh(showLoading = false) {
    const seq = ++stateSeq.current;
    if (showLoading && mounted.current) setLoading(true);
    try {
      const next = await api<AutomationState>("/automation-rules/state", "GET", undefined, AbortSignal.timeout(15000));
      if (mounted.current && stateSeq.current === seq) setState(next);
      return next;
    } catch (e) {
      if (mounted.current && stateSeq.current === seq) setError("读取规则和候选失败，请刷新后核对：" + (e as Error).message);
      return null;
    } finally { if (mounted.current && stateSeq.current === seq) setLoading(false); }
  }
  function applyRule(rule: AutomationRule) {
    stateSeq.current++;
    setState(old => old ? { ...old, rules: old.rules.some(item => item.id === rule.id) ? old.rules.map(item => item.id === rule.id ? rule : item) : [...old.rules, rule] } : old);
  }
  function begin() { if (busyRef.current) return false; busyRef.current = true; setBusy(true); setError(""); setNotice(""); return true; }
  function end() { busyRef.current = false; if (mounted.current) setBusy(false); }
  function selectForm(rule?: AutomationRule) {
    const next = rule ? formOf(rule) : blankForm();
    setForm(next); setBaseline(JSON.stringify(next)); setEditing(rule ? { id: rule.id, revision: rule.revision } : null);
    setPreview(null); setExpanded(false); setAcknowledged(false); setError("");
  }
  function mayLeaveForm() { return !dirty || window.confirm("规则表单有未保存的修改，离开后将丢失。继续吗？"); }
  function close() { if (!busyRef.current && (pendingStored || !pendingCreate) && mayLeaveForm()) onClose(); }

  useEffect(() => {
    mounted.current = true; void (async () => {
      const next = await refresh(true); if (!mounted.current || !next || !initialRuleId) return;
      const rule = next.rules.find(value => value.id === initialRuleId), candidate = initialCandidateId ? next.candidates.find(value => value.id === initialCandidateId) : undefined;
      if (initialCandidateId && (!candidate || candidate.ruleId !== initialRuleId || (expectedRevision !== undefined && candidate.ruleRevision !== expectedRevision))) { setEntryWarning("指定规则候选或生成版本不存在，请返回审查中心刷新。"); return; }
      if (!rule) setEntryWarning("指定规则已不存在；候选快照仍可查看。");
      else if (expectedRevision !== undefined && rule.revision !== expectedRevision) setEntryWarning(`规则当前为版本 ${rule.revision}，提醒对应版本 ${expectedRevision}；请查看准确候选，重新选择规则前不要将旧提醒用于新配置。`);
      else selectForm(rule);
      if (initialCandidateId) window.requestAnimationFrame(() => { candidateTarget.current?.scrollIntoView({ block: "center" }); candidateTarget.current?.focus({ preventScroll: true }); });
    })(); dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const visibility = () => { if (!document.hidden && !busyRef.current) void refresh(); };
    const timer = window.setInterval(() => { if (!document.hidden && !busyRef.current) void refresh(); }, 30000);
    document.addEventListener("visibilitychange", visibility);
    return () => { mounted.current = false; stateSeq.current++; window.clearInterval(timer); document.removeEventListener("visibilitychange", visibility); };
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), preview ? 1000 : 15000);
    return () => window.clearInterval(timer);
  }, [preview]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (event.key !== "Tab" || !dialog.current) return;
      const items = Array.from(dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')).filter(item => item.getClientRects().length > 0);
      if (!items.length) return;
      const index = items.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && index <= 0) { event.preventDefault(); items[items.length - 1].focus(); }
      else if (!event.shiftKey && (index === items.length - 1 || index < 0)) { event.preventDefault(); items[0].focus(); }
    };
    window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  });
  useEffect(() => {
    if (!pendingCreate) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload); return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [pendingCreate]);

  function change(patch: Partial<Form>) { setForm(previous => ({ ...previous, ...patch })); setPreview(null); setExpanded(false); setAcknowledged(false); }
  function inputFromForm(): AutomationRuleInput | null {
    const expires = new Date(form.expiresAt), expiresMs = expires.getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now() || expiresMs > Date.now() + 30 * 86400000) { setError("有效期须在未来，且最多为 30 天。"); return null; }
    const keywords = form.keywordsText.split(/\r?\n/).map(word => word.trim()).filter(Boolean);
    const result = automationRuleInputSchema.safeParse({ name: form.name, goal: form.goal, sourceIds: form.sourceIds, keywords, matchField: form.matchField, matchMode: form.matchMode, includeBaseline: form.includeBaseline, excerptChars: Number(form.excerptChars), maxTotal: Number(form.maxTotal), maxPerDay: Number(form.maxPerDay), expiresAt: expires.toISOString() });
    if (!result.success) { setError("请核对名称和目标（至少 2 字）、1–4 个来源、最多 8 个每项不超过 40 字的关键词，以及摘录和额度范围。"); return null; }
    if (state && result.data.sourceIds.some(id => !state.sources.some(source => source.id === id))) { setError("选中的来源已不可用，请移除后保存。"); return null; }
    return result.data;
  }
  async function create(value: PendingCreate, recovery = false) {
    if (!begin()) return;
    const stored = keepPending(value); setPendingStored(stored); setPendingCreate(value);
    try {
      const result = await api<AutomationRule>("/automation-rules/rules", "POST", { ...value.input, operationId: value.operationId }, AbortSignal.timeout(15000));
      keepPending(null);
      if (!mounted.current) return;
      setPendingCreate(null); setPendingStored(true); applyRule(result); selectForm(result); setNotice("规则已保存，默认停用。请先预演并核对，再决定是否启用。"); await refresh();
    } catch (e) {
      const definitive = !recovery && e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
      if (definitive) { keepPending(null); if (mounted.current) { setPendingCreate(null); setPendingStored(true); } }
      if (mounted.current) {
        await refresh();
        setError(definitive ? "无法创建规则：" + (e as Error).message : "创建结果尚未确认。请查看最新列表，并仅用原操作重试；不会生成新的操作 ID。" + (e as Error).message + (stored ? "" : " 本页无法保存重试信息，请保持面板打开。"));
      }
    } finally { end(); }
  }
  async function save() {
    if (busyRef.current || pendingCreate || changedRevision) return;
    const input = inputFromForm(); if (!input) return;
    if (!editing) { void create({ input, operationId: crypto.randomUUID() }); return; }
    if (!begin()) return;
    try {
      const result = await api<AutomationRule>(rulePath(editing.id), "PUT", { ...input, revision: editing.revision }, AbortSignal.timeout(15000));
      if (mounted.current) { applyRule(result); selectForm(result); setNotice("规则已保存并停用；需要重新预演并明确启用。"); await refresh(); }
    } catch (e) { if (mounted.current) { await refresh(); setPreview(null); setError("保存结果未确认或规则已变化，请核对同一规则的最新状态：" + (e as Error).message); } }
    finally { end(); }
  }
  async function runPreview() {
    if (!editing || !currentRule || dirty || changedRevision || pendingCreate || !begin()) return;
    const reviewedRule = currentRule;
    setPreview(null); setExpanded(false); setAcknowledged(false);
    try {
      const result = await api<RulePreview>(`${rulePath(editing.id)}/preview`, "POST", { revision: editing.revision }, AbortSignal.timeout(15000));
      if (mounted.current) { setPreviewRule(reviewedRule); setPreview(result); setNow(Date.now()); setNotice("预演不会写入候选；请展开完整结果核对。"); await refresh(); }
    } catch (e) { if (mounted.current) { await refresh(); setError("预演失败，请核对最新规则与来源：" + (e as Error).message); } }
    finally { end(); }
  }
  async function enable() {
    if (!editing || !preview || dirty || !expanded || !acknowledged || stale || pendingCreate || !begin()) return;
    const original = preview;
    try {
      const latest = await refresh();
      const rule = latest?.rules.find(item => item.id === original.ruleId);
      const problem = latest ? previewProblem(latest, rule, original, Date.now()) : "无法读取最新状态，请刷新并重新预演。";
      if (problem) { if (mounted.current) { setPreview(null); setError(problem); } return; }
      const result = await api<AutomationRule>(`${rulePath(original.ruleId)}/enable`, "POST", { revision: original.ruleRevision, previewId: original.id, resultHash: original.resultHash, acknowledge: true }, AbortSignal.timeout(15000));
      if (mounted.current) { applyRule(result); selectForm(result); setNotice("规则已启用；只处理启用后的新观察事件，不补发历史，也不会运行工作流。"); await refresh(); }
    } catch (e) {
      if (mounted.current) { setPreview(null); setExpanded(false); setAcknowledged(false); await refresh(); setError("启用结果未确认或预演已失效，请查询同一规则的最新状态；不会自动重复启用。" + (e as Error).message); }
    } finally { end(); }
  }
  async function disable(rule: AutomationRule) {
    if (!begin()) return;
    try {
      const result = await api<AutomationRule>(`${rulePath(rule.id)}/disable`, "POST", { revision: rule.revision }, AbortSignal.timeout(15000));
      if (mounted.current) { applyRule(result); if (editing?.id === rule.id && !dirty) selectForm(result); else { setPreview(null); setExpanded(false); setAcknowledged(false); } setNotice("规则已停用。已有候选和计数保留。"); await refresh(); }
    } catch (e) { if (mounted.current) { await refresh(); setPreview(null); setError("停用结果未确认，请查看同一规则的最新状态：" + (e as Error).message); } }
    finally { end(); }
  }
  async function stopAll() {
    if (busyRef.current || !window.confirm("停用全部已启用规则？已有候选和累计额度保留，之后不会自动恢复旧规则。") || !begin()) return;
    try {
      const result = await api<{ stopped: number }>("/automation-rules/stop-all", "POST", {}, AbortSignal.timeout(15000));
      if (mounted.current) { setPreview(null); setExpanded(false); setAcknowledged(false); const latest = await refresh(); const rule = editing && latest?.rules.find(item => item.id === editing.id); if (rule && !dirty) selectForm(rule); setNotice(`已停用 ${result.stopped} 条规则，不会自动恢复。`); }
    } catch (e) { if (mounted.current) { await refresh(); setPreview(null); setError("全部停用的结果未确认，请刷新并逐条核对：" + (e as Error).message); } }
    finally { end(); }
  }
  async function dismiss(candidate: RuleCandidate) {
    if (!begin()) return;
    try {
      await api<RuleCandidate>(`/automation-rules/candidates/${encodeURIComponent(candidate.id)}/dismiss`, "POST", { acknowledge: true, note: dismissNotes[candidate.id] ?? "" }, AbortSignal.timeout(15000));
      if (mounted.current) { setNotice("候选已忽略；累计额度不会退回，来源候选的处置不受影响。"); await refresh(); }
    } catch (e) { if (mounted.current) { await refresh(); setError("忽略结果未确认，请查看此候选的最新状态：" + (e as Error).message); } }
    finally { end(); }
  }

  return <div className="automation-backdrop"><section className="automation-dialog" role="dialog" aria-modal="true" aria-labelledby="automation-title" ref={dialog}>
    <header className="automation-header"><div><h2 id="automation-title">自动规则</h2><p>为已登记的来源设置有限规则，核对预演后接收本机候选。</p></div><button className="automation-icon" aria-label="关闭规则与接单" disabled={busy || (!!pendingCreate && !pendingStored)} onClick={close}><X size={19} /></button></header>
    <div className="automation-body">
      <div className="automation-intro"><ClipboardList size={18} /><div><strong>启用后只生成本机候选，由你决定下一步</strong><p>仅处理启用后的新观察事件，不补发历史；不会自动启动工作流、执行任务、AI 助手 或模型。来源仍需在“来源与观察”中检查。</p></div></div>
      {entryWarning && <div className="automation-warning" role="alert">{entryWarning}</div>}{error && <div className="automation-alert" role="alert">{error}</div>}{notice && <div className="automation-notice" role="status">{notice}</div>}
      {pendingCreate && <div className="automation-pending"><strong>规则创建结果尚未确认</strong><p>先查看最新列表；重试会使用原来的操作 ID 和相同内容。{pendingStored ? "本次重试信息保留在当前浏览器会话。" : "无法保存重试信息，请保持面板打开。"}</p><button className="automation-button" disabled={busy} onClick={() => void refresh()}>刷新规则状态</button> <button className="automation-button" disabled={busy} onClick={() => void create(pendingCreate, true)}>查询／重试同次创建</button></div>}
      {loading && !state ? <p className="automation-muted" role="status">正在读取规则和本机候选…</p> : !state ? <button className="automation-button" onClick={() => void refresh(true)}><RefreshCw size={14} />重试读取</button> : <>
        <div className="automation-section-head"><div><h3>我的规则</h3><p>{state.notice || "新规则默认停用；保存修改会停用规则，需重新预演。"}</p></div><div className="automation-actions"><button className="automation-button" disabled={busy} onClick={() => void refresh()}><RefreshCw size={14} />刷新状态</button><button className="automation-button" disabled={busy || !state.rules.some(rule => rule.enabled)} onClick={() => void stopAll()}>全部停用</button></div></div>
        <div className="automation-layout"><aside className="automation-rule-list" aria-label="规则列表"><button className="automation-new" disabled={busy || !!pendingCreate} onClick={() => { if (mayLeaveForm()) selectForm(); }}><Plus size={15} />新建规则</button>{!state.rules.length ? <p className="automation-empty">还没有规则。选择已登记的来源，先保存一条停用规则。</p> : state.rules.map(rule => <button key={rule.id} className={"automation-rule-item " + (editing?.id === rule.id ? "selected" : "")} disabled={busy || !!pendingCreate} aria-label={`选择规则 ${rule.name}`} onClick={() => { if ((editing?.id !== rule.id || editing.revision !== rule.revision) && mayLeaveForm()) selectForm(rule); }}><strong>{rule.name}</strong><span>{ruleStatus(rule, now)} · 版本 {rule.revision}</span><small>已生成 {rule.totalCreated} / {rule.maxTotal} · 今日 {rule.todayCreated} / {rule.maxPerDay}</small></button>)}</aside>
          <div className="automation-editor"><div className="automation-editor-head"><div><span className="automation-eyebrow">{editing ? "EDIT RULE" : "NEW RULE"}</span><h3>{editing ? "规则设置" : "创建规则"}</h3></div>{currentRule && <span className={"automation-status " + currentRule.effective}>{ruleStatus(currentRule, now)}</span>}</div>
            {currentRule && <div className="automation-rule-meta"><span>这条规则累计生成 {currentRule.totalCreated} / {currentRule.maxTotal} · 今日 {currentRule.todayCreated} / {currentRule.maxPerDay}（北京时间）</span><span>有效至 {time(currentRule.expiresAt)}（北京时间）</span>{currentRule.message && <span>{currentRule.message}</span>}{currentRule.enabled && <button className="automation-button" disabled={busy} onClick={() => void disable(currentRule)}>停用此规则</button>}</div>}
            {currentRule?.enabled && currentRule.sourceIds.some(id => { const source = state.sources.find(item => item.id === id); return !source || source.mode !== "observe" || source.revision !== currentRule.approvedSources[id]; }) && <p className="automation-warning">来源设置已变化，请重新预演并核对后启用。</p>}
            {changedRevision && <p className="automation-warning">规则版本已变化；表单保留当前输入，请重新选择规则核对最新状态后再编辑。</p>}
            <fieldset className="automation-fields" disabled={busy || !!pendingCreate}>
              <label>规则名称<input aria-label="规则名称" maxLength={80} value={form.name} onChange={e => change({ name: e.target.value })} placeholder="例如：审计准则变化" /></label>
              <label>工作目标<textarea aria-label="规则工作目标" maxLength={600} rows={3} value={form.goal} onChange={e => change({ goal: e.target.value })} placeholder="以后带入工作流时希望完成什么？" /></label>
              <div className="automation-sources"><div className="automation-sources-head"><strong>选择已登记来源</strong><span>{form.sourceIds.length} / 4 · 至少 1 个</span></div>{!state.sources.length ? <p className="automation-empty">暂无已登记来源，请先在“来源与观察”中添加。</p> : state.sources.map(source => <label className="automation-check automation-source" key={source.id}><input type="checkbox" aria-label={`选择来源 ${source.name}`} checked={form.sourceIds.includes(source.id)} disabled={!form.sourceIds.includes(source.id) && form.sourceIds.length >= 4} onChange={e => change({ sourceIds: e.target.checked ? [...form.sourceIds, source.id] : form.sourceIds.filter(id => id !== source.id) })} /><span><strong>{source.name}</strong><small>{source.kind === "local-note" ? "本机笔记" : "中注协官网网页"} · {source.mode === "off" ? "来源已关闭" : "仅观察"} · 版本 {source.revision}</small></span></label>)}{form.sourceIds.filter(id => !state.sources.some(source => source.id === id)).map(id => <label className="automation-check automation-source" key={id}><input type="checkbox" checked onChange={() => change({ sourceIds: form.sourceIds.filter(value => value !== id) })} /><span><strong>来源不可用 · {id}</strong><small>请取消此选择。</small></span></label>)}</div>
              <label>关键词（每行一个，最多 8 个）<textarea aria-label="规则关键词" rows={3} value={form.keywordsText} onChange={e => change({ keywordsText: e.target.value })} placeholder="留空匹配全部；仍受来源、基线、额度和期限约束" /><small>按原文精确包含并区分大小写；每项最多 40 字，首尾空格会移除。空行不计入关键词。</small></label>
              <div className="automation-grid"><label>匹配字段<select aria-label="规则匹配字段" value={form.matchField} onChange={e => change({ matchField: e.target.value as Form["matchField"] })}><option value="title">标题</option><option value="body">正文</option><option value="both">标题与正文</option></select></label><label>匹配方式<select aria-label="规则匹配方式" value={form.matchMode} onChange={e => change({ matchMode: e.target.value as Form["matchMode"] })}><option value="any">任一关键词</option><option value="all">全部关键词</option></select></label></div>
              <label className="automation-check"><input type="checkbox" checked={form.includeBaseline} onChange={e => change({ includeBaseline: e.target.checked })} />允许启用后新观察到的首次基线匹配</label>
              <div className="automation-grid automation-numbers"><label>摘录字符数（20–400）<input aria-label="规则摘录字符数" type="number" min={20} max={400} step={1} value={form.excerptChars} onChange={e => change({ excerptChars: e.target.value })} /></label><label>总额度（1–100）<input aria-label="规则总额度" type="number" min={1} max={100} step={1} value={form.maxTotal} onChange={e => change({ maxTotal: e.target.value })} /></label><label>每日额度（1–20）<input aria-label="规则每日额度" type="number" min={1} max={20} step={1} value={form.maxPerDay} onChange={e => change({ maxPerDay: e.target.value })} /></label></div>
              <label>规则有效期（未来最多 30 天，本机时间）<input aria-label="规则有效期" type="datetime-local" value={form.expiresAt} onChange={e => change({ expiresAt: e.target.value })} /></label>
              <p className="automation-muted">总额度按这条规则累计，编辑不会清零；忽略候选不退额度。每日额度按北京时间计算。</p><div className="automation-actions"><button className="automation-primary" disabled={changedRevision} onClick={() => void save()}>{editing ? "保存修改并停用" : "创建停用规则"}</button>{editing && <button className="automation-button" disabled={dirty || changedRevision} onClick={() => void runPreview()}>预演规则</button>}</div>{editing && dirty && <p className="automation-muted">请先保存当前修改，再预演。保存启用中的规则会将其停用。</p>}
            </fieldset>
            {preview && previewRule && <section className="automation-preview" aria-label="规则预演"><div className="automation-section-head"><div><h3>预演结果</h3><p>这次预演不写入候选，也不补发历史。</p></div></div><details key={preview.id} onToggle={e => { const open = e.currentTarget.open; setExpanded(open); if (!open) setAcknowledged(false); }}><summary>展开完整预演并核对</summary><div className="automation-preview-content"><p>{preview.notice}</p><dl><div><dt>规则与目标</dt><dd>{previewRule.name} · 版本 {preview.ruleRevision}<br />{previewRule.goal}</dd></div><div><dt>匹配条件</dt><dd>{fieldLabel[previewRule.matchField]} · {modeLabel[previewRule.matchMode]} · {previewRule.keywords.length ? previewRule.keywords.join("、") : "空关键词，匹配全部"} · {previewRule.includeBaseline ? "包含新基线" : "不含基线"}</dd></div><div><dt>额度</dt><dd>这条规则累计 {preview.limits.alreadyCreated} / {preview.limits.maxTotal}；今日 {preview.limits.todayCreated} / {preview.limits.maxPerDay}（北京时间）</dd></div><div><dt>期限</dt><dd>规则至 {time(previewRule.expiresAt)}；预演至 {time(preview.expiresAt)}（北京时间）</dd></div><div><dt>预演摘要</dt><dd className="automation-hash">{preview.resultHash}</dd></div></dl><div className="automation-evaluations">{preview.rows.map((row, index) => <article key={`${row.sourceId}-${index}`}><strong>{row.sourceName} · {row.matched ? "匹配" : "不匹配"}</strong><p>来源版本 {row.sourceRevision} · {row.eventId ? row.eventTitle : "尚无当前事件"}</p><p>理由：{row.reason}</p><p>摘录位置 {row.start + 1}，长度 {row.length} · 内容摘要 {row.contentHash ?? "无"}</p><pre>{row.excerpt || "（无摘录）"}</pre></article>)}</div></div></details><label className="automation-check"><input type="checkbox" aria-label="确认规则预演" checked={acknowledged} disabled={!expanded || !!stale || busy} onChange={e => setAcknowledged(e.target.checked)} />我已展开并核对全部来源、匹配理由、准确摘录、额度和期限，同意启用此规则。</label>{stale && <p className="automation-warning">{stale}</p>}<button className="automation-primary" disabled={!expanded || !acknowledged || !!stale || busy || dirty || !!pendingCreate} onClick={() => void enable()}>确认并启用规则</button></section>}
          </div></div>
        <section className="automation-candidates" aria-label="本机规则候选"><div className="automation-section-head"><div><h3>本机候选</h3><p>只能忽略，或查看来源并自行核对带入；忽略不会退回额度。</p></div><span>{state.candidates.filter(item => item.disposition === "pending").length} 条待处理</span></div>{!state.candidates.length ? <p className="automation-empty">暂无规则候选。只有启用后新观察到的匹配事件才会产生候选。</p> : <div className="automation-candidate-list">{state.candidates.map(candidate => <article className="automation-candidate" key={candidate.id} data-candidate-id={candidate.id} ref={candidate.id === initialCandidateId ? candidateTarget : undefined} tabIndex={-1}><div className="automation-candidate-head"><div><strong>{candidate.ruleName}</strong><p>{candidate.sourceName} · {candidate.sourceTitle}</p></div><span>{candidate.disposition === "dismissed" ? "已忽略" : "待处理"}</span></div><p className="automation-muted">生成于 {time(candidate.createdAt)} · 来源版本 {candidate.sourceVersion} · 规则版本 {candidate.ruleRevision}</p>{!candidate.current && <p className="automation-warning">来源事件已处置或不再是当前版本；请查看原状态，不能直接使用旧快照带入。</p>}{candidate.workflowId && <p className="automation-notice">来源事件已有工作流定义，查看来源可打开原有记录。</p>}{candidate.note && <p className="automation-muted">忽略备注：{candidate.note}</p>}<details><summary>查看候选快照（纯文本）</summary><div className="automation-snapshot"><p>目标：{candidate.goal}</p><p>位置 {candidate.start + 1}，长度 {candidate.length} · 内容摘要 {candidate.contentHash}</p><pre>{candidate.excerpt}</pre></div></details><div className="automation-candidate-actions">{candidate.disposition === "pending" && <><label>忽略备注（可选）<input aria-label={`忽略备注 ${candidate.ruleName}`} maxLength={300} value={dismissNotes[candidate.id] ?? ""} onChange={e => setDismissNotes(old => ({ ...old, [candidate.id]: e.target.value }))} /></label><button className="automation-button" disabled={busy} onClick={() => void dismiss(candidate)}>忽略候选</button></>}<button className="automation-button" disabled={busy || (!!pendingCreate && !pendingStored)} onClick={() => { if (mayLeaveForm()) onSource({ eventId: candidate.eventId, start: candidate.start, length: candidate.length, title: candidate.ruleName, goal: candidate.goal }); }}>查看来源并带入 <ArrowRight size={14} /></button></div></article>)}</div>}</section>
        <details className="automation-audit"><summary>查看规则工作轨迹</summary>{!state.audit.length ? <p className="automation-muted">暂无规则轨迹。</p> : <ol>{state.audit.map(item => <li key={item.id}><strong>{time(item.at)} · {state.rules.find(rule => rule.id === item.ruleId)?.name ?? "规则"}</strong><p>{item.message}</p></li>)}</ol>}</details>
      </>}
    </div>
  </section></div>;
}
