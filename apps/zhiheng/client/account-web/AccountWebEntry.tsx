import React, { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountWebError, archiveOld, authenticate, clearSession, confirmDelivery, currentSession, health, identity, lookupReceipt, logout, readRecovery, retryOriginal, setSession, type Archived, type Pending, type WebUser } from './api';
import './account-web.css';

type Context = { user: WebUser; signOut: () => Promise<void>; capabilities: string[] };
const AccountContext = createContext<Context | null>(null);
export function useAccountWeb() {
  const value = useContext(AccountContext);
  if (!value) throw new Error('账号学习会话不可用。');
  return value;
}
function verifiedIdentity(data: any): { user: WebUser; csrf: string } {
  if (!data?.user || typeof data.user.id !== 'string' || typeof data.user.email !== 'string' || typeof data.user.displayName !== 'string' || typeof data.csrfToken !== 'string')
    throw new Error('账号会话返回的数据无法核对。');
  return { user: data.user, csrf: data.csrfToken };
}

export default function AccountWebEntry({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<WebUser | null>(null), [generation, setGeneration] = useState('');
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [checking, setChecking] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [register, setRegister] = useState(false), [email, setEmail] = useState(''), [password, setPassword] = useState(''), [displayName, setDisplayName] = useState('');
  const [adminCode, setAdminCode] = useState('');
  const flow = useRef(0);
  const bootstrap = useCallback(async () => {
    const attempt = ++flow.current;
    clearSession(); setUser(null); setGeneration(''); setCapabilities([]); setChecking(true); setError('');
    try {
      const info = await health();
      if (attempt !== flow.current) return;
      if (typeof info?.syncGeneration !== 'string' || !/^[0-9a-f-]{36}$/i.test(info.syncGeneration)) throw new Error("账号服务尚未配置学习数据服务恢复标记。");
      setGeneration(info.syncGeneration);
      setCapabilities(Array.isArray(info.capabilities) ? info.capabilities.filter((value: unknown): value is string => typeof value === 'string') : []);
      try {
        const data = verifiedIdentity(await identity());
        if (attempt !== flow.current) return;
        setSession(data.user, data.csrf, info.syncGeneration); setUser(data.user);
      } catch (problem) { if (!(problem instanceof AccountWebError && problem.status === 401)) throw problem; }
    } catch (problem) { if (attempt === flow.current) setError((problem as Error).message || '账号服务暂时不可用。'); }
    finally { if (attempt === flow.current) setChecking(false); }
  }, []);
  useEffect(() => { void bootstrap(); }, [bootstrap]);
  useEffect(() => {
    const changed = () => { void bootstrap(); };
    window.addEventListener('duli-web-auth-changed', changed);
    return () => window.removeEventListener('duli-web-auth-changed', changed);
  }, [bootstrap]);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy || !generation) return;
    const attempt = ++flow.current;
    setBusy(true); setError('');
    try {
      const data = verifiedIdentity(await authenticate(register ? 'register' : 'login', { email: email.trim().toLowerCase(), password,
        ...(!register && adminCode.trim() ? { adminCode: adminCode.trim() } : {}),
        ...(register ? { displayName: displayName.trim() } : {}) }));
      if (attempt !== flow.current) { clearSession(true); void bootstrap(); return; }
      setPassword(''); setAdminCode(''); setSession(data.user, data.csrf, generation, true); setUser(data.user);
    } catch (problem) { if (attempt === flow.current) setError((problem as Error).message); }
    finally { setPassword(''); setBusy(false); }
  }
  async function signOut() {
    if (busy) return;
    const attempt = ++flow.current;
    setBusy(true); setError('');
    const closing = logout();
    clearSession(true); setUser(null); setPassword('');
    try { await closing; }
    catch { if (attempt === flow.current) setError('本页账号内容已关闭，服务端退出尚未确认。请在网络恢复后重新登录并检查设备会话。'); }
    finally { setBusy(false); if (attempt !== flow.current) { clearSession(true); void bootstrap(); } }
  }
  if (checking) return <div className="startup"><p>正在核对账号会话…</p></div>;
  if (!user) return <main className="aw-auth"><section className="panel aw-auth-card">
    <h1>继续你的学习旅程</h1>
    <p>登录后继续账号中的学习记录和笔记。桌面端资料需由你选择后再上传。</p>
    {error && <p role="alert" className="aw-error">{error}</p>}
    {!generation ? <button className="secondary" onClick={() => void bootstrap()}>重新连接</button> : <form onSubmit={event => void submit(event)}>
      {register && <label>称呼<input autoComplete="name" maxLength={40} required value={displayName} onChange={event => setDisplayName(event.target.value)} /></label>}
      <label>{register ? '邮箱' : '邮箱或登录名'}<input type={register ? 'email' : 'text'} autoComplete="username" maxLength={254} required value={email} onChange={event => setEmail(event.target.value)} /></label>
      <label>密码<input type="password" autoComplete={register ? 'new-password' : 'current-password'} minLength={register ? 12 : 1} maxLength={128} required value={password} onChange={event => setPassword(event.target.value)} /></label>
      {!register && <label>管理员验证码<input aria-label="管理员验证码" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" minLength={8} maxLength={8}
        value={adminCode} onChange={event => setAdminCode(event.target.value)} placeholder="普通账号可留空" /><small>管理员请从服务器管理网页获取当期8位验证码。</small></label>}
      <button className="primary" disabled={busy} type="submit">{busy ? '正在处理…' : register ? '创建账号' : '登录'}</button>
      <button className="text-button" disabled={busy} type="button" onClick={() => { setRegister(!register); setError(''); setPassword(''); setAdminCode(''); }}>{register ? '已有账号，返回登录' : '创建新账号'}</button>
    </form>}
  </section></main>;
  return <AccountContext.Provider value={{ user, signOut, capabilities }}><RecoveryBar key={user.id + generation} /><React.Fragment key={user.id + generation}>{children}</React.Fragment></AccountContext.Provider>;
}

function Original({ item }: { item: Pending }) {
  return <pre>{JSON.stringify({ operationId: item.operationId, generation: item.generation, path: item.path, method: item.method, body: item.body, baseRevision: item.baseRevision, ...(item.requestHash ? { requestHash: item.requestHash } : {}), createdAt: item.createdAt, delivery: item.delivery ?? 'UNKNOWN' }, null, 2)}</pre>;
}
function RecoveryBar() {
  const [pending, setPending] = useState<Pending>(), [archive, setArchive] = useState<Archived[]>([]);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const refresh = useCallback(async () => {
    try { const data = await readRecovery(); setPending(data.pending); setArchive(data.archive); }
    catch (problem) { setMessage((problem as Error).message || '无法读取浏览器恢复记录。'); }
  }, []);
  useEffect(() => { void refresh(); window.addEventListener('duli-web-pending', refresh); return () => window.removeEventListener('duli-web-pending', refresh); }, [refresh]);
  async function run(work: () => Promise<void>) { if (busy) return; setBusy(true); setMessage(''); try { await work(); await refresh(); } catch (problem) { setMessage((problem as Error).message); } finally { setBusy(false); } }
  if (!pending && !archive.length && !message) return null;
  const old = !!pending && pending.generation !== currentSession()?.generation;
  return <aside className="aw-recovery" aria-label="账号学习操作恢复" role="region">
    {pending && <><strong>{old ? "有一条服务恢复前的旧操作" : pending.delivery ? "有一条待确认的操作结果" : '有一条结果待核对的学习操作'}</strong>
      <p>处理前可以继续浏览学习内容，新的保存操作会暂时等待。上次操作保留在此浏览器的当前账号范围。</p>
      <details><summary>展开上次操作与操作结果</summary><Original item={pending} />
        {old ? <><p>账号服务已恢复过，请先查看旧操作的结果。移入历史记录后仍会保留原文，操作是否完成还需核对。</p>
          <button className="secondary" disabled={busy} onClick={() => { if (window.confirm('隔离后仍会保留原文，但无法据此判断旧操作是否执行。确定隔离吗？')) void run(async () => { await archiveOld(pending); setMessage('旧请求已隔离保留，请核对当前账号数据后再决定。'); window.dispatchEvent(new Event('duli-web-refresh')); }); }}>隔离旧请求</button></>
          : pending.delivery ? <button className="primary" disabled={busy} onClick={() => void run(async () => { await confirmDelivery(pending); window.dispatchEvent(new Event('duli-web-refresh')); setMessage("操作结果已确认，请检查当前学习数据。"); })}>确认操作结果并继续</button>
          : <div className="button-row"><button className="secondary" disabled={busy} onClick={() => void run(async () => { const receipt = await lookupReceipt(pending); if (!receipt) setMessage("尚未查到操作结果，结果仍为 结果待确认。上次操作已保留。"); })}>查询操作结果</button>
            <button className="secondary" disabled={busy} onClick={() => { if (window.confirm("将使用上方完整上次操作和相同操作编号再次发送。确定重试吗？")) void run(async () => { await retryOriginal(pending); setMessage("已取得操作结果，请核对后确认。"); }); }}>按上次操作重试</button></div>}
      </details></>}
    {!!archive.length && <details><summary>已隔离的旧请求 {archive.length} 条</summary>{archive.map(item => <details key={item.archiveKey}><summary>{item.archivedAt} · {item.method} {item.path}</summary><Original item={item} /></details>)}</details>}
    {message && <p role="status">{message}</p>}
  </aside>;
}
