import { useEffect, useRef, useState, type FormEvent } from "react";
import { Activity, Cable, ChevronDown, Clipboard, Clock3, Download, Eye, EyeOff, RefreshCw, ShieldCheck, Square } from "lucide-react";
import type { BridgeAudit, BridgeConnection, BridgeGrant, BridgeInput, BridgePreview, BridgeState } from "../../shared/developer-bridge";
import { Heading } from "../components/ui";
import { api, ApiError, useWorkspace } from "../workspace";
import "./bridge.css";
import FeedbackCenter from "./FeedbackCenter";

type BridgeField = BridgeInput["fields"][number];
type Issued = { grant: BridgeGrant; connection: BridgeConnection };
type SavedPreview = { document: unknown; documentJson: string; redactionNotes: string[] };

const fieldOptions: { id: BridgeField; title: string; detail: string }[] = [
  { id: "runtime", title: "运行信息", detail: "应用与本机服务的固定诊断字段" },
  { id: "models", title: "模型连接状态", detail: "全局字段，不随项目范围筛选" },
  { id: "executions", title: "AI 助手 运行摘要", detail: "选择项目时，仅包含该项目的摘要" },
];
const statusLabels: Record<BridgeGrant["status"], string> = {
  active: "有效", revoked: "已停止", expired: "已过期", closed: "应用会话已结束", "source-changed": "来源已变化",
};
const auditLabels: Record<BridgeAudit["action"], string> = {
  'source-candidate': '提交源码候选',
  proposal:"提交候选", issued: "创建授权", read: "诊断读取", denied: "读取被拒绝", revoked: "停止授权",
};
const auditOutcomes: Record<string, string> = {
  SOURCE_CANDIDATE_RECORDED:"源码候选已记录", PROPOSAL_RECORDED:"候选已记录", ISSUED: "已创建", DELIVERED: "已交付", REVOKED: "已停止", BRIDGE_READ_LIMIT: "次数已用完",
  BRIDGE_SOURCE_CHANGED: "来源已变化", BRIDGE_GRANT_INACTIVE: "授权已失效", BRIDGE_READ_FAILED: "读取失败",
};
const timeLabel = (value?: string) => value && !Number.isNaN(Date.parse(value))
  ? new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(value))
  : "—";
const fieldLabel = (field: BridgeField) => fieldOptions.find((option) => option.id === field)?.title ?? field;

function validateInput(input: BridgeInput, state: BridgeState) {
  if (!state.workspaces.some((workspace) => workspace.id === input.workspaceId)) return "请选择一个可用的本机空间或 AI 助手 项目。";
  if (input.purpose.trim().length < 2 || input.purpose.trim().length > 200) return "使用目的应为 2 至 200 字。";
  if (input.clientName.trim().length < 2 || input.clientName.trim().length > 80) return "本机工具名称应为 2 至 80 字。";
  if (!input.fields.length) return "请至少选择一个诊断字段。";
  if (!Number.isInteger(input.ttlMinutes) || input.ttlMinutes < 1 || input.ttlMinutes > 30 ||
      !Number.isInteger(input.maxReads) || input.maxReads < 1 || input.maxReads > 30)
    return "期限和读取次数都应为 1 至 30 的整数。";
  return "";
}

// The connection, including its short-lived token, exists only in this page's memory.
export default function BridgeConsole() {
  const w = useWorkspace();
  const [input, setInput] = useState<BridgeInput>({ workspaceId: "local", purpose: "", clientName: "", fields: ["runtime"], ttlMinutes: 10, maxReads: 5 });
  const [snapshot, setSnapshot] = useState<BridgeState | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [stateError, setStateError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<BridgePreview | null>(null);
  const [consent, setConsent] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueUncertain, setIssueUncertain] = useState(false);
  const attempt = useRef<{ previewId: string; payloadHash: string; operationId: string } | null>(null);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [showConnection, setShowConnection] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState("");
  const revokingRef = useRef("");
  const [historyPreview, setHistoryPreview] = useState<{ grantId: string; preview: SavedPreview } | null>(null);
  const [historyLoading, setHistoryLoading] = useState("");
  const historySequence = useRef(0);
  const refreshSequence = useRef(0);
  const mounted = useRef(false);
  const [now, setNow] = useState(Date.now());

  async function refreshState(showLoading = false) {
    const sequence = ++refreshSequence.current;
    if (mounted.current) {
      if (showLoading) setLoading(true);
      setRefreshing(true);
    }
    try {
      const next = await api<BridgeState>("/developer-bridge/state");
      if (mounted.current && sequence === refreshSequence.current) {
        setSnapshot(next);
        setStateError("");
      }
    } catch (e) {
      if (mounted.current && sequence === refreshSequence.current) setStateError((e as Error).message);
    } finally {
      if (mounted.current && sequence === refreshSequence.current) { setLoading(false); setRefreshing(false); }
    }
  }

  useEffect(() => {
    mounted.current = true;
    void refreshState(true);
    const refreshTimer = window.setInterval(() => void refreshState(), 5000);
    const clockTimer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      mounted.current = false;
      window.clearInterval(refreshTimer);
      window.clearInterval(clockTimer);
    };
  }, []);

  useEffect(() => {
    if (!issued && !issueUncertain && !issuing) return;
    w.setNavigationGuard(() => window.confirm(issuing
      ? "签发仍在进行。离开后请在授权历史中检查结果并按需停止，确定离开吗？"
      : issueUncertain
      ? "本次签发结果尚未确认。离开后请在授权历史中检查并按需停止，确定离开吗？"
      : "离开后当前连接配置将从页面内存清除，不能再次取回；授权不会因离开页面自动停止。确定离开吗？"));
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => { w.setNavigationGuard(null); window.removeEventListener("beforeunload", beforeUnload); };
  }, [Boolean(issued), issueUncertain, issuing]);

  const currentGrant = issued ? snapshot?.grants.find((grant) => grant.id === issued.grant.id) ?? issued.grant : null;
  const expired = Boolean(currentGrant && Date.parse(currentGrant.expiresAt) <= now);
  const exhausted = Boolean(currentGrant && currentGrant.readsUsed >= currentGrant.maxReads && !currentGrant.feedback);
  const usable = Boolean(currentGrant && currentGrant.status === "active" && currentGrant.currentSession && !expired && !exhausted);
  const previewExpired = Boolean(preview && Date.parse(preview.expiresAt) <= now);
  const validation = snapshot ? validateInput(input, snapshot) : "";

  useEffect(() => {
    if (issued && currentGrant && !usable) {
      setIssued(null);
      setShowConnection(false);
      setCopied(false);
      setNotice("当前连接已停止、到期或用尽读取次数，页面内的连接配置已清除。可在授权历史中查看状态。");
    }
  }, [issued, currentGrant, usable]);

  function editInput(next: BridgeInput) {
    if (issueUncertain || preparing || issuing) return;
    setInput(next);
    setPreview(null);
    setConsent(false);
    setError("");
    attempt.current = null;
  }

  async function prepare(event: FormEvent) {
    event.preventDefault();
    if (!snapshot || validation) { setError(validation || "请先加载授权状态。"); return; }
    if (preparing || issuing || issueUncertain || issued || !w.beginMutation()) return;
    setPreparing(true); setError(""); setNotice(""); setPreview(null); setConsent(false);
    try {
      const next = await api<BridgePreview>("/developer-bridge/previews", "POST", { ...input, purpose: input.purpose.trim(), clientName: input.clientName.trim() });
      if (!mounted.current) return;
      setPreview(next);
      attempt.current = { previewId: next.id, payloadHash: next.payloadHash, operationId: crypto.randomUUID() };
    } catch (e) { if (mounted.current) setError((e as Error).message); }
    finally { if (mounted.current) setPreparing(false); w.endMutation(); }
  }

  async function issue() {
    if (!preview || !attempt.current || !consent || issuing || issued || (!issueUncertain && previewExpired) || !w.beginMutation()) return;
    const request = attempt.current;
    setIssuing(true); setError(""); setNotice("");
    try {
      const result = await api<Issued>("/developer-bridge/grants", "POST", { ...request, acknowledge: true });
      if (!mounted.current) return;
      setIssued(result);
      setShowConnection(false);
      setCopied(false);
      setNow(Date.now());
      setSnapshot((old) => old ? { ...old, grants: [result.grant, ...old.grants.filter((grant) => grant.id !== result.grant.id)] } : old);
      setPreview(null); setConsent(false); setIssueUncertain(false); attempt.current = null;
      setNotice(result.grant.feedback?"诊断与提案连接已创建；仅允许读取本次快照和追加最多3份候选，不执行修改。":"短期只读连接已创建。请将配置交给你选择的本机工具；离开页面后无法再次取回。");
      void refreshState();
    } catch (e) {
      if (!mounted.current) return;
      if (!(e instanceof ApiError) || e.status >= 500) {
        setIssueUncertain(true);
        setError("本次签发结果尚未确认。可以重试同一次签发，或刷新授权历史并按需停止；不会自动重复签发。");
        void refreshState();
      } else {
        setError(`${(e as Error).message}${issueUncertain ? " 本次结果仍需在历史中确认。" : ""}`);
      }
    } finally { if (mounted.current) setIssuing(false); w.endMutation(); }
  }

  function abandonUncertain() {
    if (!window.confirm("请先检查下方授权历史并按需停止可能已创建的授权。放弃后无法再用这次操作取回连接配置。继续吗？")) return;
    setIssueUncertain(false); setPreview(null); setConsent(false); attempt.current = null; setError("");
    setNotice("已放弃本次签发草稿；授权是否存在以历史记录为准。");
  }

  async function revoke(grant: BridgeGrant) {
    if (revokingRef.current) return;
    revokingRef.current = grant.id; setRevoking(grant.id); setError(""); setNotice("");
    try {
      await api(`/developer-bridge/grants/${encodeURIComponent(grant.id)}/revoke`, "POST", { revision: grant.revision });
      if (!mounted.current) return;
      if (issued?.grant.id === grant.id) { setIssued(null); setShowConnection(false); setCopied(false); }
      setNotice("授权已停止，后续读取将被拒绝；已经读取或复制的内容无法追回。");
      await refreshState();
    } catch (e) {
      if (mounted.current) { setError((e as Error).message); await refreshState(); }
    } finally { revokingRef.current = ""; if (mounted.current) setRevoking(""); }
  }

  async function openHistoryPreview(grantId: string) {
    const sequence = ++historySequence.current;
    if (historyPreview?.grantId === grantId) { setHistoryPreview(null); setHistoryLoading(""); return; }
    setHistoryPreview(null); setHistoryLoading(grantId); setError("");
    try {
      const saved = await api<SavedPreview>(`/developer-bridge/grants/${encodeURIComponent(grantId)}/preview`);
      if (mounted.current && sequence === historySequence.current) setHistoryPreview({ grantId, preview: saved });
    } catch (e) { if (mounted.current && sequence === historySequence.current) setError((e as Error).message); }
    finally { if (mounted.current && sequence === historySequence.current) setHistoryLoading(""); }
  }

  async function copyConnection() {
    if (!issued || !usable) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(issued.connection, null, 2));
      if (mounted.current) { setCopied(true); setNotice("已复制连接配置。请只粘贴到你选择的本机工具中。"); }
    } catch { if (mounted.current) setError("无法复制到剪贴板。请展开配置后手动复制，或下载配置文件。"); }
  }

  function downloadConnection() {
    if (!issued || !usable) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(issued.connection, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = "duli-diagnostics-mcp.json";
    document.body.appendChild(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice("已下载连接配置。文件包含短期令牌，请只交给你选择的本机工具并妥善处理文件副本。");
  }

  function forgetConnection() {
    if (!window.confirm("清除后无法再次取回这份配置，授权仍会保持有效直至停止、到期或应用退出。确定清除吗？")) return;
    setIssued(null); setShowConnection(false); setCopied(false);
    setNotice("页面内的连接配置已清除。授权仍可在下方历史中停止。");
  }

  const audits = snapshot ? [...snapshot.audits].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 12) : [];
  return <div className="developer-bridge">
    <Heading eyebrow="LOCAL · DEVELOPER BRIDGE" title="反馈与修复" description="记录反馈，为所选本机工具建立短期诊断连接，并核对修复候选与验证结果。" />
    <FeedbackCenter onPrepare={ticket=>{if(issued||issueUncertain||preparing||issuing){setError("请先处理下方现有连接或未确认签发，再选择另一反馈。");return;}editInput({...input,purpose:'反馈诊断：'+ticket.title.slice(0,150),feedback:{ticketId:ticket.id,revision:ticket.revision,allowProposal:true}});setNotice("已绑定反馈 v"+ticket.revision+"；请核对下方字段、反馈全文和候选权限，再决定签发。");document.getElementById('db-setup-title')?.scrollIntoView({behavior:'smooth'});}} />
    <div className="db-hero">
      <div className="db-hero-icon"><Cable size={22} /></div>
      <div><strong>一份有限的诊断快照，一条由你掌控的连接</strong><p>自动采集只含固定诊断字段；绑定反馈时还包含你明确选择的问题正文，请自行去掉私人信息。此通道不调用模型、不执行文件或命令，也不修改全局客户端配置。</p></div>
      <span className="db-hero-badge"><ShieldCheck size={14} /> {input.feedback?"本机 · 诊断与提案":"本机 · 只读"}</span>
    </div>
    {stateError && <div className="db-alert db-error" role="alert">状态读取失败：{stateError} <button type="button" onClick={() => void refreshState(true)}>重新加载</button></div>}
    {error && <div className="db-alert db-error" role="alert">{error}</div>}
    {notice && <div className="db-alert db-notice" role="status">{notice}</div>}
    {loading && !snapshot ? <section className="db-panel"><p className="db-muted">正在读取本机空间和授权状态…</p></section>
      : !snapshot ? <section className="db-panel"><h2>暂时无法读取状态</h2><p className="db-muted">请确认独砺本机服务正在运行，然后重试。</p><button type="button" className="secondary db-button" onClick={() => void refreshState(true)}>重新加载</button></section>
      : <>
        <div className="db-grid">
          <section className="db-panel db-setup" aria-labelledby="db-setup-title">
            <div className="db-section-heading"><div><span className="db-step">01 / 设置范围</span><h2 id="db-setup-title">准备诊断授权</h2><p>只选择这次本机诊断真正需要的信息。</p></div><ShieldCheck size={20} /></div>
            {issued && <p className="db-hint">当前页面已有连接配置。请先复制、下载或清除这份配置，再准备新的授权。</p>}
            {issueUncertain && <div className="db-warning">签发结果尚未确认，输入已锁定。可重试同一次签发，也可刷新下方历史并停止可能已创建的授权。</div>}
            <form onSubmit={(event) => void prepare(event)}>
              {input.feedback&&<div className="db-warning"><strong>已绑定反馈 v{input.feedback.revision}</strong><p>将共享下方预览中的问题正文，并允许此工具追加最多3份修复候选。候选不执行修改或发布。</p><button type="button" disabled={preparing||issuing||issueUncertain||Boolean(issued)} onClick={()=>{const {feedback,...rest}=input;editInput(rest);}}>取消反馈绑定，改为只读</button></div>}
              <fieldset className="db-fields" disabled={preparing || issuing || issueUncertain || Boolean(issued)}>
                <label>授权空间<select value={input.workspaceId} onChange={(event) => editInput({ ...input, workspaceId: event.target.value })}>
                  {snapshot.workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.kind === "project" ? `AI 助手 项目 · ${workspace.name}` : workspace.name}</option>)}
                </select></label>
                <div className="db-pair"><label>本机工具名称<input value={input.clientName} maxLength={80} placeholder="例如：本机开发工具" onChange={(event) => editInput({ ...input, clientName: event.target.value })} /></label>
                  <label>使用目的<input value={input.purpose} maxLength={200} placeholder="例如：排查运行状态" onChange={(event) => editInput({ ...input, purpose: event.target.value })} /></label></div>
                <p className="db-small">名称与用途会用于授权记录。请勿在此填写密钥、个人资料或其他私密内容。</p>
                <div><span className="db-label">允许读取的诊断字段</span><div className="db-options">{fieldOptions.map((option) => <label className="db-option" key={option.id}>
                  <input type="checkbox" checked={input.fields.includes(option.id)} onChange={(event) => editInput({ ...input, fields: event.target.checked ? [...input.fields, option.id] : input.fields.filter((field) => field !== option.id) })} />
                  <span><strong>{option.title}</strong><small>{option.detail}</small></span>
                </label>)}</div></div>
                <p className="db-scope-note">项目范围只筛选 AI 助手 运行摘要；模型连接状态始终是全局字段。</p>
                <div className="db-pair"><label>有效期限 <span>1–30 分钟</span><input type="number" min={1} max={30} step={1} value={input.ttlMinutes} onChange={(event) => editInput({ ...input, ttlMinutes: Number(event.target.value) })} /></label>
                  <label>最多读取次数 <span>1–30 次</span><input type="number" min={1} max={30} step={1} value={input.maxReads} onChange={(event) => editInput({ ...input, maxReads: Number(event.target.value) })} /></label></div>
              </fieldset>
              <p className="db-small">每次读取请求都会计入额度，失败也可能消耗一次。连接器不会自动重试读取。</p>
              <div className="db-actions"><button className="primary" type="submit" disabled={preparing || issuing || issueUncertain || Boolean(issued) || Boolean(stateError)}>{preparing ? "正在准备…" : "预览将要共享的内容"}</button>{validation && <span className="db-inline-help">{validation}</span>}</div>
            </form>
          </section>
          <aside className="db-side">
            <section className="db-panel db-connector"><div className="db-side-heading"><span className="db-side-icon"><Activity size={17} /></span><div><h3>本机连接器</h3><p>STDIO · diagnostics_read{input.feedback?" + feedback_proposal_create":""}</p></div></div><div className={`db-indicator ${snapshot.connector.available ? "is-ready" : ""}`}><i />{snapshot.connector.available ? "可用" : "不可用"}</div><p>{snapshot.connector.message}</p></section>
            <section className="db-panel db-principles"><h3>连接边界</h3><ul><li><Clock3 size={15} /><span>读取次数仅限制读取；绑定反馈的候选最多3份。整个授权到期或主动停止后失效。</span></li><li><ShieldCheck size={15} /><span>失焦不会停止；退出独砺后失效。</span></li><li><Square size={15} /><span>可随时停止未来读取；已读或已复制的内容无法追回。</span></li></ul><p>此通道独立于原后台任务诊断，不会启用该诊断。</p></section>
          </aside>
        </div>
        {preview && <section className="db-panel db-preview" aria-labelledby="db-preview-title">
          <div className="db-section-heading"><div><span className="db-step">02 / 核对与同意</span><h2 id="db-preview-title">确认脱敏预览</h2><p>以下 JSON 是这次授权将提供的诊断内容，请完整核对。</p></div><span className="db-time">预览有效至 {timeLabel(preview.expiresAt)}</span></div>
          <div className="db-preview-meta"><span>空间 <strong>{preview.workspaceName}</strong></span><span>工具 <strong>{preview.input.clientName}</strong></span><span>用途 <strong>{preview.input.purpose}</strong></span><span>字段 <strong>{preview.input.fields.map(fieldLabel).join("、")}</strong></span><span>期限 <strong>{preview.input.ttlMinutes} 分钟</strong></span><span>次数 <strong>{preview.input.maxReads} 次</strong></span></div>
          <pre className="db-json">{preview.documentJson}</pre>
          {preview.redactionNotes.length > 0 && <ul className="db-redactions">{preview.redactionNotes.map((note, index) => <li key={index}>{note}</li>)}</ul>}
          {previewExpired && !issueUncertain && <p className="db-warning">预览已过期，请重新准备预览后再签发。</p>}
          {!snapshot.connector.available && <p className="db-warning">本机连接器当前不可用，恢复后才能签发连接配置。</p>}
          <label className="db-consent"><input type="checkbox" checked={consent} disabled={issuing || issueUncertain} onChange={(event) => setConsent(event.target.checked)} /><span>{preview.input.feedback?"我已核对诊断与反馈全文，同意所选本机工具读取以上内容，并追加最多3份修复候选；不授予文件或命令权限。":"我已核对以上内容，同意所选本机工具在指定期限和次数内进行只读诊断。"}</span></label>
          <div className="db-actions"><button type="button" className="primary" onClick={() => void issue()} disabled={!consent || issuing || Boolean(issued) || Boolean(stateError) || !snapshot.connector.available || (previewExpired && !issueUncertain)}>{issuing ? "正在签发…" : issueUncertain ? "重试同一次签发" : preview.input.feedback ? "同意并签发诊断与提案连接" : "同意并签发只读连接"}</button>
            {issueUncertain && <button type="button" className="secondary db-button" onClick={abandonUncertain} disabled={issuing}>已查看历史，放弃此草稿</button>}</div>
        </section>}
        {issued && currentGrant && <section className="db-panel db-connection" aria-labelledby="db-connection-title">
          <div className="db-section-heading"><div><span className="db-step">03 / 连接本机工具</span><h2 id="db-connection-title">连接配置已就绪</h2><p>请复制或下载后交给你选择的本机工具。配置含短期令牌，只保存在本页内存中。</p></div><span className="db-badge-active">{currentGrant.feedback?"诊断与提案":"只读"} · {statusLabels[currentGrant.status]}</span></div>
          <div className="db-connection-facts"><span><Clock3 size={15} /> 到期 {timeLabel(currentGrant.expiresAt)}</span><span><Activity size={15} /> 已读取 {currentGrant.readsUsed} / {currentGrant.maxReads} 次</span></div>
          <p className="db-warning">离开或刷新页面后无法取回配置，但可从授权历史停止连接。剪贴板或下载文件中的副本需自行处理。</p>
          <div className="db-actions"><button type="button" className="primary" onClick={() => void copyConnection()} disabled={!usable}><Clipboard size={15} />{copied ? "已复制，再次复制" : "复制 MCP 配置"}</button><button type="button" className="secondary db-button" onClick={downloadConnection} disabled={!usable}><Download size={15} />下载配置</button><button type="button" className="secondary db-button" onClick={() => setShowConnection(!showConnection)}>{showConnection ? <EyeOff size={15} /> : <Eye size={15} />}{showConnection ? "收起配置" : "展开查看配置"}</button></div>
          {showConnection && <pre className="db-json db-secret">{JSON.stringify(issued.connection, null, 2)}</pre>}
          <div className="db-connection-foot"><button type="button" className="db-text-button" onClick={forgetConnection}>清除本页配置</button><button type="button" className="db-stop" onClick={() => void revoke(currentGrant)} disabled={Boolean(revoking)}><Square size={13} />{revoking === currentGrant.id ? "正在停止…" : "停止此授权"}</button></div>
        </section>}
        <div className="db-bottom-grid">
          <section className="db-panel" aria-labelledby="db-history-title"><div className="db-section-heading"><div><span className="db-step">授权管理</span><h2 id="db-history-title">授权记录</h2><p>连接令牌不会保存在历史中，可在此停止仍有效的授权。</p></div><button type="button" className="db-refresh" onClick={() => void refreshState()} disabled={refreshing}><RefreshCw size={14} />{refreshing ? "刷新中" : "刷新"}</button></div>
            {!snapshot.grants.length ? <div className="db-empty">还没有反馈与修复授权。</div> : <div className="db-history">{snapshot.grants.map((grant) => <article className="db-history-item" key={grant.id}>
              <div className="db-history-title"><strong>{grant.clientName}</strong><span className={grant.status === "active" ? "db-badge-active" : "db-badge"}>{statusLabels[grant.status]}</span></div>
              <p>{grant.workspaceName} · {grant.purpose}</p><p>字段：{grant.fields.map(fieldLabel).join("、")}{grant.feedback?" · 反馈 v"+grant.feedback.revision+" / 可追加3份候选":""}{grant.source?" · 源码副本 v"+grant.source.revision+" / "+grant.source.paths.length+" 个文件 / 可追加3份源码候选":""}</p><p>读取 {grant.readsUsed} / {grant.maxReads} 次 · 到期 {timeLabel(grant.expiresAt)}{!grant.currentSession ? " · 非当前应用会话" : ""}</p>
              <div className="db-history-actions"><button type="button" className="db-text-button" onClick={() => void openHistoryPreview(grant.id)} disabled={Boolean(historyLoading)}>{historyLoading === grant.id ? "读取预览…" : historyPreview?.grantId === grant.id ? "收起脱敏预览" : "查看脱敏预览"}<ChevronDown size={14} /></button>{grant.status === "active" && <button type="button" className="db-stop" onClick={() => void revoke(grant)} disabled={Boolean(revoking)}>{revoking === grant.id ? "正在停止…" : "停止授权"}</button>}</div>
              {historyPreview?.grantId === grant.id && <div className="db-history-preview"><p>该授权的脱敏诊断内容</p><pre className="db-json">{historyPreview.preview.documentJson}</pre>{historyPreview.preview.redactionNotes.length > 0 && <ul className="db-redactions">{historyPreview.preview.redactionNotes.map((note, index) => <li key={index}>{note}</li>)}</ul>}</div>}
            </article>)}</div>}
          </section>
          <section className="db-panel" aria-labelledby="db-audit-title"><div className="db-section-heading"><div><span className="db-step">最近活动</span><h2 id="db-audit-title">读取与审计</h2><p>页面每 5 秒刷新一次状态和最近记录。</p></div></div>
            {!audits.length ? <div className="db-empty">暂无审计记录。</div> : <div className="db-audit-list">{audits.map((audit) => <div className="db-audit" key={audit.id}><span className="db-audit-icon"><Activity size={13} /></span><div><strong>{auditLabels[audit.action]}</strong><p>{audit.clientName} · {auditOutcomes[audit.outcome] ?? audit.outcome}</p><time>{timeLabel(audit.at)}</time></div></div>)}</div>}
          </section>
        </div>
      </>}
  </div>;
}
