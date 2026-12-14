import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { KeyRound, RefreshCw, ShieldCheck } from "lucide-react";
import type { FounderState, ManagedGrant, ManagementResult } from "../../shared/founder";
import { api, ApiError, openManagementUnlock, setManagementToken, useWorkspace } from "../workspace";
import "./founder.css";

type FormMode = "setup" | "credential" | "disable" | "recover";
type RevokeAttempt = Pick<ManagedGrant, "kind" | "id" | "revision"> & { operationId: string };
const pendingKey = "duli.founder.grant-revocations.v1";
const modeTitle: Record<FormMode, string> = { setup: "开启管理保护", credential: "更换管理口令", disable: "关闭管理保护", recover: "使用恢复码重设口令" };
const grantStatus: Record<string, string> = { active: "生效中", revoked: "已撤回", expired: "已到期", closed: "已关闭", "source-changed": "来源已变更" };
const formatTime = (value?: string) => value && !Number.isNaN(Date.parse(value)) ? new Date(value).toLocaleString("zh-CN") : "—";

// Only the non-secret revocation envelope is retained to retry the same request after a reload.
function readAttempts(): RevokeAttempt[] {
  try {
    const values: unknown = JSON.parse(sessionStorage.getItem(pendingKey) || "[]");
    if (!Array.isArray(values)) return [];
    return values.filter((value): value is RevokeAttempt => value && (value.kind === "local-read" || value.kind === "diagnostics") && typeof value.id === "string" && Number.isInteger(value.revision) && typeof value.operationId === "string");
  } catch { return []; }
}

export default function FounderPanel() {
  const workspace = useWorkspace();
  const [state, setState] = useState<FounderState | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [stateError, setStateError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [mode, setMode] = useState<FormMode | null>(null);
  const [formRevision, setFormRevision] = useState<number | null>(null);
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [recoveryInput, setRecoveryInput] = useState("");
  const [acknowledge, setAcknowledge] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");
  const [recoverySaved, setRecoverySaved] = useState(false);
  const [copyNotice, setCopyNotice] = useState("");
  const [attempts, setAttempts] = useState<RevokeAttempt[]>(readAttempts);
  const attemptsRef = useRef(attempts);
  const busyRef = useRef(false);
  const readVersion = useRef(0);
  const mounted = useRef(false);
  const recoveryDialog = useRef<HTMLDialogElement>(null);

  const refreshState = useCallback(async () => {
    if (!mounted.current || document.hidden || busyRef.current) return;
    const version = ++readVersion.current;
    setRefreshing(true);
    try {
      const result = await api<FounderState>("/founder/state", "GET", undefined, AbortSignal.timeout(15000));
      if (!mounted.current || version !== readVersion.current) return;
      setState(result);
      setStateError("");
    } catch (reason) {
      if (!mounted.current || version !== readVersion.current) return;
      setStateError((reason as Error).message || "暂时无法读取管理状态。");
    } finally {
      if (mounted.current && version === readVersion.current) { setLoading(false); setRefreshing(false); }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const visible = () => { if (!document.hidden) void refreshState(); };
    const changed = () => void refreshState();
    void refreshState();
    const timer = window.setInterval(() => { if (!document.hidden) void refreshState(); }, 10000);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("duli-management-changed", changed);
    return () => { mounted.current = false; readVersion.current++; window.clearInterval(timer); document.removeEventListener("visibilitychange", visible); window.removeEventListener("duli-management-changed", changed); };
  }, [refreshState]);

  useEffect(() => {
    if (!busy && !recoveryCode) return;
    workspace.setNavigationGuard(() => false);
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => { workspace.setNavigationGuard(null); window.removeEventListener("beforeunload", beforeUnload); };
  }, [busy, recoveryCode]);

  useEffect(() => {
    const element = recoveryDialog.current;
    if (recoveryCode && element && !element.open) element.showModal();
  }, [recoveryCode]);

  function writeAttempts(next: RevokeAttempt[]) {
    attemptsRef.current = next;
    setAttempts(next);
    try { sessionStorage.setItem(pendingKey, JSON.stringify(next)); } catch { /* The current tab can still retry in memory. */ }
  }
  function clearFields() {
    setPassword(""); setNewPassword(""); setConfirmation(""); setRecoveryInput(""); setAcknowledge(false);
  }
  function openForm(next: FormMode) {
    if (!state || busyRef.current || recoveryCode) return;
    clearFields(); setFormRevision(state.revision); setMode(next); setActionError(""); setNotice("");
  }
  function begin(label: string) {
    if (busyRef.current || recoveryCode) return false;
    busyRef.current = true; readVersion.current++; setRefreshing(false); setBusy(label); setActionError(""); setNotice("");
    return true;
  }
  function end() {
    busyRef.current = false;
    if (mounted.current) { setBusy(""); void refreshState(); }
  }
  function managementChanged() { window.dispatchEvent(new Event("duli-management-changed")); }

  async function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!mode || !state || stateError || formRevision === null || state.revision !== formRevision) return;
    if ((mode === "setup") !== !state.enabled) return;
    if (mode !== "disable" && (newPassword.length < 10 || newPassword.length > 128 || newPassword !== confirmation)) {
      setActionError("新口令须为 10 至 128 个字符，且两次输入一致。"); return;
    }
    if ((mode === "setup" || mode === "disable") && !acknowledge) { setActionError("请先阅读并勾选确认事项。"); return; }
    if (!begin(mode)) return;
    const endpoint = `/founder/${mode}`;
    const body = mode === "setup" ? { password: newPassword, revision: formRevision, acknowledge: true }
      : mode === "credential" ? { password, newPassword, revision: formRevision }
      : mode === "disable" ? { password, revision: formRevision }
      : { recoveryCode: recoveryInput, newPassword, revision: formRevision };
    try {
      if (mode === "disable") {
        await api(endpoint, "POST", body);
        setManagementToken(undefined);
        clearFields(); setMode(null);
        setNotice("关闭请求已处理；请以刷新后的保护状态为准。");
      } else {
        const result = await api<ManagementResult>(endpoint, "POST", body);
        setManagementToken(result.token);
        if (result.state) { setState(result.state); setStateError(""); }
        clearFields(); setMode(null);
        if (result.recoveryCode) { setRecoverySaved(false); setCopyNotice(""); setRecoveryCode(result.recoveryCode); }
        else setActionError("操作已返回，但未收到恢复码。请核对当前保护状态；本页面无法重新显示该恢复码。");
      }
      managementChanged();
    } catch (reason) {
      setActionError("操作结果未确认，输入已保留。请先核对当前状态，再决定是否重新操作：" + ((reason as Error).message || "请求失败"));
      if (reason instanceof ApiError && reason.code === "FOUNDER_SESSION_REQUIRED") openManagementUnlock();
    } finally { end(); }
  }

  async function control(path: "lock" | "lock-all" | "sessions/revoke", sessionId?: string, current = false) {
    if (path === "lock-all" && !window.confirm("确认撤销全部管理权限？之后需重新解锁。")) return;
    if (path === "sessions/revoke" && !window.confirm("确认撤销这个管理权限？")) return;
    if (!begin(path)) return;
    try {
      await api(`/founder/${path}`, "POST", sessionId ? { id: sessionId } : {});
      if (path !== "sessions/revoke" || current) setManagementToken(undefined);
      setNotice("请求已处理；请以刷新后的会话状态为准。");
      managementChanged();
    } catch (reason) {
      setActionError("会话操作结果未确认，请刷新后核对：" + ((reason as Error).message || "请求失败"));
      if (reason instanceof ApiError && reason.code === "FOUNDER_SESSION_REQUIRED") openManagementUnlock();
    }
    finally { end(); }
  }

  async function revoke(attempt: RevokeAttempt, first: boolean, title?: string) {
    if (first && !window.confirm(`确认撤回授权「${title || attempt.id}」？`)) return;
    if (!begin("grant")) return;
    if (first) writeAttempts([...attemptsRef.current, attempt]);
    try {
      await api("/founder/grants/revoke", "POST", attempt);
      writeAttempts(attemptsRef.current.filter(value => value.operationId !== attempt.operationId));
      setNotice("撤回请求已处理；请以刷新后的授权状态为准。");
    } catch (reason) {
      setActionError("撤回结果未确认。可核对下方状态，或使用原操作编号重试：" + ((reason as Error).message || "请求失败"));
    } finally { end(); }
  }

  async function copyRecoveryCode() {
    try { await navigator.clipboard.writeText(recoveryCode); setCopyNotice("已复制，请妥善保存。"); }
    catch { setCopyNotice("无法自动复制，请选择上方文字手动复制。"); }
  }

  const revisionChanged = Boolean(state && formRevision !== null && state.revision !== formRevision);
  const formUnavailable = Boolean(mode && state && ((mode === "setup") !== !state.enabled));
  return <section className="founder-panel" aria-labelledby="founder-title">
    <div className="founder-heading"><div className="founder-title-row"><span className="founder-icon"><ShieldCheck size={21} /></span><div><h2 id="founder-title">本机设置保护</h2></div></div><button type="button" className="founder-button" onClick={() => void refreshState()} disabled={refreshing || Boolean(busy)}><RefreshCw size={14} />{refreshing ? "读取中…" : "刷新状态"}</button></div>
    <p className="founder-lead">为修改授权和重要设置增加本机口令保护，需要时再开启。</p>
    {stateError && <div className="founder-error" role="alert">管理状态读取失败：{stateError}{state ? "。下方为上次成功读取的内容，当前状态未确认。" : "。当前状态未确认。"}</div>}
    {loading && !state ? <p className="founder-empty">正在读取管理状态…</p> : !state ? <p className="founder-empty">暂时无法取得管理状态，请重试。</p> : <>
      <div className="founder-status">
        <div><span>保护状态</span><strong>{stateError ? "未确认" : state.enabled ? "已开启" : "未开启"}</strong></div>
        <div><span>当前窗口的管理权限</span><strong>{stateError ? "未确认" : !state.enabled ? "不需要" : state.session ? "已解锁" : "未解锁"}</strong><small>{!stateError && state.session ? `有效至 ${formatTime(state.session.expiresAt)}` : ""}</small></div>
      </div>
      <div className="founder-boundary"><strong>哪些操作受保护</strong><p>{state.protectedActions.length ? state.protectedActions.join("、") : "当前没有列出的受保护变更。"}。保护仅针对上述变更；它不是操作系统级防护。</p><p>锁定或撤销管理权限不会撤回已有工具授权，也不会停止正在运行的任务；需要时请分别撤回授权或停止任务。</p>{state.gaps.map((gap, index) => <p key={index}>{gap}</p>)}</div>
      <div className="founder-actions founder-main-actions">
        {!state.enabled ? <button type="button" className="founder-primary" disabled={Boolean(busy) || Boolean(stateError)} onClick={() => openForm("setup")}>开启管理保护</button> : <>
          {!state.session && <button type="button" className="founder-primary" disabled={Boolean(busy) || Boolean(stateError)} onClick={openManagementUnlock}>解锁管理权限</button>}
          {state.session && <button type="button" className="founder-button" disabled={Boolean(busy)} onClick={() => void control("lock")}>锁定本窗口</button>}
          <button type="button" className="founder-button" disabled={Boolean(busy)} onClick={() => void control("lock-all")}>撤销全部管理权限</button>
          <button type="button" className="founder-button" disabled={Boolean(busy) || Boolean(stateError)} onClick={() => openForm("credential")}>更换口令</button>
          <button type="button" className="founder-button" disabled={Boolean(busy) || Boolean(stateError)} onClick={() => openForm("recover")}>使用恢复码</button>
          <button type="button" className="founder-danger" disabled={Boolean(busy) || Boolean(stateError)} onClick={() => openForm("disable")}>关闭保护</button>
        </>}
      </div>
      {notice && <p className="founder-notice" role="status">{notice}</p>}
      {actionError && <p className="founder-error" role="alert">{actionError}</p>}
      {mode && <form className="founder-form" onSubmit={event => void submitForm(event)}>
        <div className="founder-subheading"><div><h3>{modeTitle[mode]}</h3></div><button type="button" className="founder-text-button" disabled={Boolean(busy)} onClick={() => { setMode(null); clearFields(); setActionError(""); }}>收起</button></div>
        {mode === "setup" && <p>管理口令独立于学习使用。启用后会生成一次性显示的恢复码，请准备安全保存。</p>}
        {mode === "credential" && <p>更换口令后会生成新的恢复码，请重新保存。</p>}
        {mode === "disable" && <p>关闭后，上述变更将不再要求管理口令；请输入当前口令确认。</p>}
        {mode === "recover" && <p>输入先前保存的恢复码并设置新口令；完成后请保存新恢复码。</p>}
        {formUnavailable && <p className="founder-warning">保护状态已改变，请收起此表单并重新选择操作。</p>}
        {revisionChanged && <p className="founder-warning">保护设置已变化，当前输入仍在。请先重新核对版本。 <button type="button" className="founder-text-button" onClick={() => { setFormRevision(state.revision); setAcknowledge(false); }}>重新核对</button></p>}
        {(mode === "credential" || mode === "disable") && <label className="founder-field">当前管理口令<input type="password" autoComplete="current-password" maxLength={128} value={password} onChange={event => setPassword(event.target.value)} required disabled={Boolean(busy)} /></label>}
        {mode === "recover" && <label className="founder-field">恢复码<input type="password" autoComplete="off" value={recoveryInput} onChange={event => setRecoveryInput(event.target.value)} required disabled={Boolean(busy)} /></label>}
        {mode !== "disable" && <div className="founder-form-grid"><label className="founder-field">新管理口令<span>10 至 128 个字符</span><input type="password" autoComplete="new-password" minLength={10} maxLength={128} value={newPassword} onChange={event => setNewPassword(event.target.value)} required disabled={Boolean(busy)} /></label><label className="founder-field">再次输入新口令<input type="password" autoComplete="new-password" minLength={10} maxLength={128} value={confirmation} onChange={event => setConfirmation(event.target.value)} required disabled={Boolean(busy)} /></label></div>}
        {(mode === "setup" || mode === "disable") && <label className="founder-check"><input type="checkbox" checked={acknowledge} onChange={event => setAcknowledge(event.target.checked)} disabled={Boolean(busy)} />{mode === "setup" ? "我了解受保护操作的范围，并会保存下一步显示的恢复码。" : "我了解关闭后，上述变更不再要求管理口令。"}</label>}
        <div className="founder-actions"><button className={mode === "disable" ? "founder-danger" : "founder-primary"} disabled={Boolean(busy) || Boolean(stateError) || revisionChanged || formUnavailable}>{busy === mode ? "正在处理…" : modeTitle[mode]}</button></div>
      </form>}

      {state.enabled && state.session && <div className="founder-list-section"><div className="founder-subheading"><div><h3>本应用实例的管理权限</h3></div></div>{state.sessions.length ? <div className="founder-list">{state.sessions.map(session => <div className="founder-list-row" key={session.id}><div><strong>{session.current ? "本窗口" : "其他会话"}</strong><p>创建于 {formatTime(session.createdAt)} · 到期 {formatTime(session.expiresAt)}</p></div><button type="button" className="founder-button" disabled={Boolean(busy)} onClick={() => void control("sessions/revoke", session.id, session.current)}>撤销会话</button></div>)}</div> : <p className="founder-empty">没有可显示的管理权限。</p>}</div>}

      <div className="founder-list-section"><div className="founder-subheading"><div><h3>本机授权</h3><p>撤回授权不需要解锁；状态以服务端返回为准。</p></div></div>
        {state.grants.length ? <div className="founder-list">{state.grants.map(grant => {
          const pending = attempts.some(value => value.kind === grant.kind && value.id === grant.id);
          return <div className="founder-list-row" key={`${grant.kind}:${grant.id}`}><div><strong>{grant.title}</strong><p>{grant.kind === "local-read" ? "本机资料读取" : "开发诊断"} · {grant.scope}</p><p>{grantStatus[grant.status] || grant.status} · 到期 {formatTime(grant.expiresAt)}{grant.currentSession ? " · 本应用实例" : ""}</p></div>{grant.status === "active" && !pending && <button type="button" className="founder-danger" disabled={Boolean(busy)} onClick={() => void revoke({ kind: grant.kind, id: grant.id, revision: grant.revision, operationId: crypto.randomUUID() }, true, grant.title)}>撤回授权</button>}{pending && <span className="founder-pending">撤回待核对</span>}</div>;
        })}</div> : <p className="founder-empty">当前没有可显示的授权。</p>}
        {attempts.length > 0 && <div className="founder-pending-list"><strong>待核对的撤回请求</strong><p>结果尚未确认。重试会使用同一操作编号；也可先刷新授权状态。</p>{attempts.map(attempt => <div className="founder-pending-row" key={attempt.operationId}><div><span>{attempt.kind === "local-read" ? "本机资料读取" : "开发诊断"} · {attempt.id}</span><small>操作编号 {attempt.operationId}</small></div><div className="founder-actions"><button type="button" className="founder-button" disabled={Boolean(busy)} onClick={() => void revoke(attempt, false)}>重试上次操作</button><button type="button" className="founder-text-button" disabled={Boolean(busy)} onClick={() => { if (window.confirm("只清除此窗口中的待重试记录，不会撤销上次操作。确认已核对授权状态？")) writeAttempts(attemptsRef.current.filter(value => value.operationId !== attempt.operationId)); }}>清除记录</button></div></div>)}</div>}
      </div>
      <details className="founder-audits"><summary>管理操作记录（元数据）</summary>{state.audits.length ? <div className="founder-audit-list">{state.audits.map(audit => <div key={audit.id}><strong>{audit.action}</strong><span>{({committed:'已生效',returned:'已返回',denied:'已拒绝',issued:'已创建',revoked:'已撤销'} as Record<string,string>)[audit.outcome] ?? audit.outcome}{audit.target ? ` · ${audit.target}` : ""}</span><time>{formatTime(audit.at)}</time></div>)}</div> : <p>暂无可显示的记录。</p>}</details>
    </>}
    {recoveryCode && <dialog ref={recoveryDialog} className="founder-dialog founder-recovery-dialog" aria-labelledby="founder-recovery-title" onCancel={event => event.preventDefault()}>
      <div className="founder-dialog-head"><span className="founder-dialog-icon"><KeyRound size={19} /></span><div><h2 id="founder-recovery-title">保存恢复码</h2></div></div>
      <div className="founder-dialog-body"><p>此恢复码仅在这一步显示。请复制并妥善保存；它可用于重设管理口令，也不是操作系统级防护。</p><label className="founder-field">恢复码<textarea aria-label="恢复码" readOnly rows={3} value={recoveryCode} onFocus={event => event.currentTarget.select()} /></label><div className="founder-actions"><button type="button" className="founder-button" onClick={() => void copyRecoveryCode()}>复制恢复码</button>{copyNotice && <span className="founder-copy-notice" role="status">{copyNotice}</span>}</div><label className="founder-check"><input type="checkbox" checked={recoverySaved} onChange={event => setRecoverySaved(event.target.checked)} />我已将恢复码妥善保存，并了解离开后无法再次查看。</label><div className="founder-actions"><button type="button" className="founder-primary" disabled={!recoverySaved} onClick={() => { setRecoveryCode(""); setRecoverySaved(false); setCopyNotice(""); }}>已保存，继续</button></div></div>
    </dialog>}
  </section>;
}
