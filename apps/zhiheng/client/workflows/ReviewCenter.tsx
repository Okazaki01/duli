import { useEffect, useRef, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import type { ReviewAcknowledgement, ReviewAction, ReviewActionPreview, ReviewActionReceipt, ReviewCategory, ReviewItem, ReviewModule, ReviewReport, ReviewState, ReviewTarget } from "../../shared/review-center";
import { api, ApiError, useWorkspace } from "../workspace";
import DeliveryInbox from './DeliveryInbox';
import "./ReviewCenter.css";

type Props = { onClose: () => void; onOpen: (target: ReviewTarget) => void | Promise<void> };
const modules: Record<ReviewModule, string> = { workflows: "工作流", workforce: "任务", executions: "执行记录", sources: "来源观察", rules: "规则与候选", content: "内容工坊", planning: "工作流规划", models: "模型调用", budgets: "用量记录" };
const categories: Record<ReviewCategory, string> = { risk: "风险", review: "待核对", blocked: "受阻", running: "运行中", complete: "已结束", info: "工作轨迹" };
const actions: Record<ReviewAction, string> = { "cancel-workflow": "取消工作流", "stop-execution": "请求停止执行", "disable-rule": "停用规则", "pause-source": "关闭来源观察", "cancel-plan": "取消规划" };
const ackOf = (item: ReviewItem): ReviewAcknowledgement => ({ key: item.key, fingerprint: item.fingerprint, occurrence: item.occurrence });
const pendingKey = "duli.review-center.pending-action.v1";
const pendingPayloadKey = "duli.review-center.pending-payload.v1";
function readPending(): string | null { try { return sessionStorage.getItem(pendingKey); } catch { return null; } }
function storePending(id: string | null) { try { if (id) sessionStorage.setItem(pendingKey, id); else sessionStorage.removeItem(pendingKey); return true; } catch { return false; } }
const when = (value: string) => Number.isNaN(Date.parse(value)) ? value : new Date(value).toLocaleString("zh-CN");

export default function ReviewCenter({ onClose, onOpen }: Props) {
  const workspace=useWorkspace();
  const [state, setState] = useState<ReviewState | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(true);
  const [category, setCategory] = useState<ReviewCategory | "all">("all"), [module, setModule] = useState<ReviewModule | "all">("all");
  const [unread, setUnread] = useState(false), [attention, setAttention] = useState(true), [needsAction, setNeedsAction] = useState(false), [query, setQuery] = useState(""), [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0), [busy, setBusy] = useState(""), [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<ReviewActionPreview | null>(null), [expanded, setExpanded] = useState(false), [consent, setConsent] = useState(false);
  const [pending, setPending] = useState<string | null>(readPending), [pendingStored, setPendingStored] = useState(true), [receipt, setReceipt] = useState<ReviewActionReceipt | null>(null);
  const [reportScope, setReportScope] = useState<"attention" | "all">("attention"), [reportFormat, setReportFormat] = useState<"md" | "json">("md"), [report, setReport] = useState<ReviewReport | null>(null);
  const dialog = useRef<HTMLElement>(null), snapshot = useRef<string | null>(null), actionLock = useRef(false), pollQueue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    let stopped = false, timer: number | undefined, controller: AbortController | undefined, scheduled = false, resumeImmediately = false, abortedByVisibility = false;
    const poll = async () => {
      if (stopped || document.hidden || scheduled) return;
      scheduled = true;
      const task = pollQueue.current.then(async () => {
        if (stopped || document.hidden) return;
        controller = new AbortController(); abortedByVisibility = false;
        const timeout = window.setTimeout(() => controller?.abort(), 15000);
        try {
          const params = new URLSearchParams({ offset: String(offset), limit: "30", category, module, unread: String(unread), attention: String(attention), needsAction: String(needsAction), q: query });
          if (offset && snapshot.current) params.set("snapshotHash", snapshot.current);
          const next = await api<ReviewState>("/review-center/state?" + params, "GET", undefined, controller.signal);
          if (!stopped && !document.hidden) { snapshot.current = next.snapshotHash; setState(next); setError(""); }
        } catch (e) {
          if (!stopped && !document.hidden && !abortedByVisibility) setError(offset && e instanceof ApiError && e.status === 409 ? "数据快照已变化，分页结果无法继续使用。请返回第一页刷新。" : "审查状态读取失败；下方若有旧数据，仅代表上次成功读取：" + (e as Error).message);
        } finally { window.clearTimeout(timeout); }
      });
      pollQueue.current = task.catch(() => {}); await task; scheduled = false;
      if (!stopped) {
        setLoading(false);
        if (!document.hidden) { const delay = resumeImmediately ? 0 : 10000; resumeImmediately = false; timer = window.setTimeout(() => void poll(), delay); }
      }
    };
    const visibility = () => { if (document.hidden) { window.clearTimeout(timer); abortedByVisibility = true; controller?.abort(); } else if (scheduled) resumeImmediately = true; else void poll(); };
    setLoading(true); void poll(); document.addEventListener("visibilitychange", visibility);
    return () => { stopped = true; window.clearTimeout(timer); controller?.abort(); document.removeEventListener("visibilitychange", visibility); };
  }, [category, module, unread, attention, needsAction, query, offset, reload]);
  useEffect(() => {
    dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !actionLock.current && (!pending || pendingStored)) { event.preventDefault(); event.stopPropagation(); onClose(); return; }
      if (event.key !== "Tab" || !dialog.current) return;
      const elements = Array.from(dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [tabindex="0"]')).filter(el => el.getClientRects().length);
      const index = elements.indexOf(document.activeElement as HTMLElement); if (!elements.length) return;
      if (event.shiftKey && index <= 0) { event.preventDefault(); elements[elements.length - 1].focus(); }
      else if (!event.shiftKey && (index < 0 || index === elements.length - 1)) { event.preventDefault(); elements[0].focus(); }
    };
    window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [onClose, pending, pendingStored]);
  function changeFilter(fn: () => void) { snapshot.current = null; setOffset(0); setState(null); fn(); }
  function refresh() { setReload(value => value + 1); }
  async function request(label: string, run: () => Promise<void>) {
    if (actionLock.current) return; actionLock.current = true; setBusy(label); setError(""); setNotice("");
    try { await run(); } catch (e) { setError((e as Error).message); }
    finally { actionLock.current = false; setBusy(""); }
  }
  const staleError = (e: unknown) => "对象可能已变化，请刷新审查列表后重新打开：" + (e as Error).message;
  async function open(item: ReviewItem) { await request("open", async () => {
    try { const target = await api<ReviewTarget>("/review-center/resolve", "POST", ackOf(item), AbortSignal.timeout(10000)); await onOpen(target); }
    catch (e) { throw Error(staleError(e)); }
  }); }
  async function acknowledge(item: ReviewItem) { await request("ack", async () => {
    try { await api("/review-center/ack", "POST", ackOf(item), AbortSignal.timeout(10000)); setNotice("已记录已阅；仍需处理的问题会继续显示。"); refresh(); }
    catch (e) { throw Error(staleError(e)); }
  }); }
  async function prepare(item: ReviewItem, action: ReviewAction) { await request("preview", async () => {
    if (pending) throw Error("已有结果未确认的操作，请先查询原操作。");
    try { const value = await api<ReviewActionPreview>("/review-center/action-previews", "POST", { ...ackOf(item), action }, AbortSignal.timeout(10000)); setPreview(value); setExpanded(false); setConsent(false); }
    catch (e) { throw Error(staleError(e)); }
  }); }
  async function perform() { if (!preview || !expanded || !consent || pending) return; await request("action", async () => {
    const operationId = crypto.randomUUID();
    let stored = storePending(operationId);try{sessionStorage.setItem(pendingPayloadKey,JSON.stringify({previewId:preview.id,payloadHash:preview.payloadHash,operationId,acknowledge:true}));}catch{stored=false;} setPendingStored(stored); setPending(operationId);
    if (!stored) { setPending(null); setPendingStored(true); throw Error("无法保存操作 ID，本次没有发送；请检查浏览器会话存储后重试。"); }
    try {
      const result = await api<ReviewActionReceipt>("/review-center/actions", "POST", { previewId: preview.id, payloadHash: preview.payloadHash, operationId, acknowledge: true }, AbortSignal.timeout(20000));
      setReceipt(result); setPreview(null); setConsent(false);
      if (result.status === "returned") { storePending(null); setPending(null); setPendingStored(true); refresh(); }
      else setError("操作结果尚未确认，请查询同一操作 ID；不会自动重新发送。");
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) { storePending(null); setPending(null); setPendingStored(true); setPreview(null); throw Error("操作未接受，请刷新并重新核对：" + e.message); }
      throw Error("操作结果尚未确认，请查询同一操作 ID；不会自动重新发送：" + (e as Error).message);
    }
  }); }
  async function lookup() { if (!pending) return; await request("lookup", async () => {
    const result = await api<ReviewActionReceipt>("/review-center/actions/" + encodeURIComponent(pending), "GET", undefined, AbortSignal.timeout(10000)); setReceipt(result);
    if (result.status === "returned") { storePending(null); setPending(null); setPendingStored(true); setNotice("已查询到原操作结果，请核对实际状态。"); refresh(); }
    else setError("原操作仍未确认，请稍后查询同一操作 ID。");
  }); }
  async function retryOriginal(){if(!pending)return;await request("retry",async()=>{let payload;try{payload=JSON.parse(sessionStorage.getItem(pendingPayloadKey)??"null");}catch{}if(!payload||payload.operationId!==pending)throw Error("上次操作内容不可用，请查询原操作结果并从原模块核对。");try{const result=await api<ReviewActionReceipt>("/review-center/actions","POST",payload,AbortSignal.timeout(20000));setReceipt(result);if(result.status==="returned"){storePending(null);setPending(null);refresh();}else setError("原编号已有操作结果；不会再次执行。请核对原模块状态，操作结果保留。");}catch(e){if(e instanceof ApiError&&e.status>=400&&e.status<500&&e.status!==408&&e.status!==429){storePending(null);setPending(null);setPreview(null);}throw e;}});}
  function keepReceiptAndContinue(){if(!receipt||receipt.id!==pending)return;storePending(null);setPending(null);setPreview(null);setError("");setNotice("原操作结果仍保留，解除本页等待不表示动作成功，也不清除业务风险。");refresh();}
  async function makeReport() { if (!state || error) return; await request("report", async () => {
    const result = await api<ReviewReport>("/review-center/reports", "POST", { snapshotHash: state.snapshotHash, scope: reportScope, format: reportFormat }, AbortSignal.timeout(20000)); setReport(result);
  }); }
  async function downloadReport() { if (!report) return; await request("download", async () => {
    const response = await fetch("/api/review-center/reports/" + encodeURIComponent(report.id) + "/file", { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw Error("下载失败（" + response.status + "），请重新查询报告。");
    const blob = await response.blob(), url = URL.createObjectURL(blob), a = document.createElement("a"); a.href = url; a.download = report.filename; a.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }); }

  return <div className="review-center-backdrop"><section className="review-center-dialog" role="dialog" aria-modal="true" aria-labelledby="review-center-title" ref={dialog}>
    <header className="review-center-header"><div><span>WORKFLOWS / REVIEW</span><h2 id="review-center-title">检查与人工处理</h2><p>集中查看本机状态，进入原模块核对；已阅不等于已处理。</p></div><button className="review-center-icon" aria-label="关闭审查与接管" disabled={!!busy || (!!pending && !pendingStored)} onClick={onClose}><X size={19} /></button></header>
    <div className="review-center-body">
      <DeliveryInbox onOpenFeedback={ticketId=>{if(workspace.openFeedback(ticketId))onClose();}}/>
      {error && <p className="review-center-error" role="alert">{error}</p>}{notice && <p className="review-center-notice" role="status">{notice}</p>}
      {pending && <div className="review-center-warning"><strong>操作结果尚未确认</strong><p>操作 ID：{pending}。请查询同一操作结果，不会自动重发。{pendingStored ? "当前浏览器会话保留此 ID。" : "无法保存 ID，请保持面板打开。"}</p><button disabled={!!busy} onClick={() => void lookup()}>查询原操作</button> <button disabled={!!busy} onClick={() => void retryOriginal()}>重试上次操作（同编号）</button>{receipt?.id===pending && <button disabled={!!busy} onClick={keepReceiptAndContinue}>保留操作结果，解除本页等待</button>}</div>}
      {receipt && <div className="review-center-notice"><strong>操作结果 · {receipt.status}</strong><p>{receipt.message}</p><p>操作 {receipt.id} · {when(receipt.requestedAt)}</p></div>}
      {state && <><details><summary>最近操作结果（最多 50 条）</summary>{state.recentActions.map(r=><div key={r.id}><strong>{actions[r.action]} · {r.status}</strong><p>{r.message}</p><small>请求编号：{r.id}</small></div>)}</details><div className="review-center-stats" aria-label="审查统计">{[["待处理", state.needsAction], ["风险", state.risk], ["运行中", state.running], ["已结束", state.complete], ["未读", state.unread]].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>
        <div className={state.coverageComplete ? "review-center-coverage" : "review-center-warning"}><strong>{state.coverageComplete ? "模块读取范围完整" : "存在模块读取缺口，不能判定全部完成"}</strong><p>{state.notice}</p>{state.coverage.filter(c => !c.complete || c.gaps.length).map(c => <div key={c.module}>{modules[c.module]}：{c.gaps.length ? c.gaps.map(g => g.message).join("；") : "读取不完整"}</div>)}<small>采集时间 {when(state.collectedAt)} · 快照 {state.snapshotHash}</small></div></>}
      <div className="review-center-filters"><label>类别<select aria-label="类别" value={category} onChange={e => changeFilter(() => setCategory(e.target.value as typeof category))}><option value="all">全部类别</option>{Object.entries(categories).map(([key, value]) => <option key={key} value={key}>{value}</option>)}</select></label><label>模块<select aria-label="模块" value={module} onChange={e => changeFilter(() => setModule(e.target.value as typeof module))}><option value="all">全部模块</option>{Object.entries(modules).map(([key, value]) => <option key={key} value={key}>{value}</option>)}</select></label><label>关键词<input aria-label="关键词" value={query} onChange={e => changeFilter(() => setQuery(e.target.value))} placeholder="标题、状态或摘要" /></label><label className="review-center-check"><input type="checkbox" checked={unread} onChange={e => changeFilter(() => setUnread(e.target.checked))} />仅未读</label><label className="review-center-check"><input type="checkbox" checked={attention} onChange={e => changeFilter(() => setAttention(e.target.checked))} />需要关注（待处理或未读）</label><label className="review-center-check"><input type="checkbox" checked={needsAction} onChange={e => changeFilter(() => setNeedsAction(e.target.checked))} />仅待处理</label><button disabled={!!busy} onClick={refresh}><RefreshCw size={14} />刷新</button></div>
      {loading && state && <p role="status">正在更新列表；下方为上次读取结果。</p>}{loading && !state ? <p role="status">正在读取审查状态…</p> : !state ? <p>暂无可用状态，请刷新重试。</p> : <><div className="review-center-list" aria-label="审查条目">{!state.items.length ? <p className="review-center-empty">当前筛选没有条目。{!state.coverageComplete && "部分模块读取不完整。"}</p> : state.items.map(item => <article className={"review-center-item " + (item.needsAction ? "attention" : "")} key={item.key} data-review-key={item.key}>
        <div className="review-center-item-head"><div><strong>{item.title}</strong><p>{modules[item.module]} · {categories[item.category]} · {item.state} {item.unread ? "· 未读" : "· 已阅"}</p></div>{item.needsAction && <span>待处理</span>}</div><p>{item.summary}</p><p className="review-center-meta">{item.versionLabel} · 发生序号 {item.occurrence} · {when(item.observedAt)}</p>
        <details><summary>{item.category === "info" ? "展开工作轨迹" : "展开详情与对象"}</summary><dl>{item.details.map((detail, index) => <div key={index}><dt>{detail.label}</dt><dd>{detail.value}</dd></div>)}</dl>{item.riskFlags.map((flag, index) => <p className="review-center-risk" key={index}>{flag}</p>)}<p className="review-center-meta">条目 {item.key} · 指纹 {item.fingerprint}</p><pre>{JSON.stringify(item.target, null, 2)}</pre></details>
        <div className="review-center-actions">{item.target.kind !== "gap" && <button disabled={!!busy || loading || !!error} onClick={() => void open(item)}>{item.target.kind === "model" || item.target.kind === "budget" ? "打开模型配置" : "打开原对象"}</button>}{item.unread && <button disabled={!!busy || loading || !!error} onClick={() => void acknowledge(item)}>标记已阅</button>}{item.actions.map(action => <button key={action} disabled={!!busy || !!pending || loading || !!error} onClick={() => void prepare(item, action)}>{actions[action]}</button>)}</div>
      </article>)}</div><div className="review-center-pagination"><button disabled={!!busy || loading || offset <= 0} onClick={() => setOffset(Math.max(0, offset - 30))}>上一页</button><span>{state.filteredTotal ? state.offset + 1 : 0}–{Math.min(state.offset + state.items.length, state.filteredTotal)} / {state.filteredTotal}</span><button disabled={!!busy || loading || offset + state.items.length >= state.filteredTotal || !!error} onClick={() => setOffset(offset + 30)}>下一页</button>{offset > 0 && <button onClick={() => { snapshot.current = null; setOffset(0); }}>返回第一页</button>}</div></>}
      {preview && <section className="review-center-preview"><h3>核对接管操作</h3><details onToggle={e => { setExpanded(e.currentTarget.open); if (!e.currentTarget.open) setConsent(false); }}><summary>展开准确对象与影响</summary><p>{preview.title}</p><p>{preview.effect}</p><pre>{JSON.stringify(preview.target, null, 2)}</pre><p>有效至 {when(preview.expiresAt)} · 摘要 {preview.payloadHash}</p></details><label className="review-center-check"><input type="checkbox" checked={consent} disabled={!expanded || !!busy} onChange={e => setConsent(e.target.checked)} />我已核对对象和操作影响，确认执行此操作。</label><div className="review-center-actions"><button disabled={!expanded || !consent || !!busy || !!pending} onClick={() => void perform()}>确认接管操作</button><button disabled={!!busy} onClick={() => { setPreview(null); setConsent(false); }}>取消</button></div></section>}
      <section className="review-center-report"><h3>按需生成本机汇报</h3><p>汇报使用当前快照与本机元数据，不调用模型或发送给第三方。模块缺口会保留在汇报中。</p><div className="review-center-actions"><label>范围<select aria-label="汇报范围" value={reportScope} onChange={e => setReportScope(e.target.value as typeof reportScope)}><option value="attention">需要关注</option><option value="all">全部</option></select></label><label>格式<select aria-label="汇报格式" value={reportFormat} onChange={e => setReportFormat(e.target.value as typeof reportFormat)}><option value="md">Markdown</option><option value="json">JSON</option></select></label><button disabled={!state || !!error || !!busy || loading} onClick={() => void makeReport()}>生成汇报</button>{report && <button disabled={!!busy} onClick={() => void downloadReport()}>下载 {report.filename}</button>}</div>{report && <p>共 {report.items} 条 · {report.coverageComplete ? "读取范围完整" : "包含读取缺口"} · SHA-256 {report.sha256}</p>}</section>
    </div></section></div>;
}
