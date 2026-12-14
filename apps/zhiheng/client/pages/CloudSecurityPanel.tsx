import { useEffect, useRef, useState, type FormEvent } from 'react';
import { roleCommandSchema, type ControlScope, type GovernanceAudit, type GovernanceReceipt, type RoleCommand, type SecurityState } from '../../../../packages/contracts/src/governance';
import { api, ApiError } from '../workspace';
import './CloudSecurityPanel.css';

type AccountView = { id: string; email: string; displayName: string; active: boolean; revision: number };
type SavedRole = { origin: string; accountId: string; request: RoleCommand; createdAt: string };
type SavedPassword = { origin: string; accountId: string; operationId: string; createdAt: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const scopeName = (scope: ControlScope) => scope === 'platform-admin' ? '平台管理' : '账号安全';
const detail = (error: unknown) => (error as Error)?.message || '请求未完成，请稍后重试。';
const dateText = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value;
const nonnegative = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

function validState(value: SecurityState, accountId: string) {
  return value?.accountId === accountId && nonnegative(value.credentialRevision) && typeof value.initialized === 'boolean' &&
    value.role?.name === 'platform_admin' && typeof value.role.active === 'boolean' && nonnegative(value.role.revision) &&
    (value.controlSession === null || ((value.controlSession?.scope === 'account-security' || value.controlSession?.scope === 'platform-admin') && Number.isFinite(Date.parse(value.controlSession.expiresAt))));
}
function validAccount(value: AccountView, id: string) {
  return value?.id.toLowerCase() === id.toLowerCase() && typeof value.email === 'string' && typeof value.displayName === 'string' &&
    typeof value.active === 'boolean' && nonnegative(value.revision);
}
function validReceipt(value: GovernanceReceipt, id: string) {
  return value?.operationId?.toLowerCase() === id.toLowerCase() && /^[a-f0-9]{64}$/.test(value.requestHash) &&
    (value.status === 'APPLIED' || value.status === 'REJECTED') && (value.kind === 'role' || value.kind === 'password') &&
    typeof value.targetId === 'string' && uuid.test(value.targetId) &&
    (value.status !== 'REJECTED' || typeof value.code === 'string') &&
    (value.status !== 'APPLIED' || (nonnegative(value.revision) && (value.kind !== 'role' || typeof value.active === 'boolean')));
}
function validAudit(value: GovernanceAudit) {
  return Array.isArray(value?.items) && value.items.every(item => typeof item?.id === 'string' && /^[1-9][0-9]{0,18}$/.test(item.id) &&
    (item.actorId === null || typeof item.actorId === 'string') && (item.subjectId === null || typeof item.subjectId === 'string') &&
    typeof item.action === 'string' && (item.outcome === 'ALLOW' || item.outcome === 'DENY') && typeof item.reason === 'string' &&
    (item.operationId === null || typeof item.operationId === 'string') && typeof item.at === 'string' && Number.isFinite(Date.parse(item.at))) &&
    (value.nextCursor === null || (typeof value.nextCursor === 'string' && /^[1-9][0-9]{0,18}$/.test(value.nextCursor)));
}
async function roleDigest(command: RoleCommand) {
  // The service hashes the schema-parsed object in schema field order.
  const bytes = new TextEncoder().encode(JSON.stringify(roleCommandSchema.parse(command)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export default function CloudSecurityPanel({ accountId, origin, enabled }: { accountId: string; origin: string; enabled: boolean }) {
  const [clientId] = useState(() => crypto.randomUUID());
  const [state, setState] = useState<SecurityState | null>(null), [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [password, setPassword] = useState(''), [scope, setScope] = useState<ControlScope>('account-security');
  const [newPassword, setNewPassword] = useState(''), [confirmPassword, setConfirmPassword] = useState('');
  const [targetId, setTargetId] = useState(''), [target, setTarget] = useState<AccountView | null>(null), [reason, setReason] = useState(''), [ack, setAck] = useState(false);
  const [saved, setSaved] = useState<SavedRole[]>([]), [storageError, setStorageError] = useState('');
  const [savedPasswords, setSavedPasswords] = useState<SavedPassword[]>([]), [passwordReceipts, setPasswordReceipts] = useState<Record<string, GovernanceReceipt>>({});
  const [missingPasswords, setMissingPasswords] = useState<string[]>([]), [allowedPasswords, setAllowedPasswords] = useState<string[]>([]);
  const [receipts, setReceipts] = useState<Record<string, GovernanceReceipt>>({}), [receiptId, setReceiptId] = useState(''), [history, setHistory] = useState<GovernanceReceipt | null>(null);
  const [audit, setAudit] = useState<GovernanceAudit | null>(null), [auditAll, setAuditAll] = useState(false), [auditLoading, setAuditLoading] = useState(false);
  const [now, setNow] = useState(Date.now());
  const alive = useRef(false), epoch = useRef(0), lock = useRef(false), auditSequence = useRef(0), stateSequence = useRef(0), scopeValid = useRef(false);
  const prefix = 'duli-cloud-role-v1:' + encodeURIComponent(origin) + ':' + accountId + ':';
  const passwordPrefix = 'duli-cloud-password-v1:' + encodeURIComponent(origin) + ':' + accountId + ':';
  const request = <T,>(path: string, method = 'GET', body?: unknown, query?: Record<string, string>) => {
    const params = new URLSearchParams({ clientId, ...query });
    return api<T>('/account/governance/' + path + '?' + params.toString(), method, body, undefined, false, accountId);
  };
  const current = (ticket: number) => alive.current && epoch.current === ticket;
  const session = state?.controlSession;
  const seconds = session ? Math.max(0, Math.ceil((Date.parse(session.expiresAt) - now) / 1000)) : 0;
  const accountControl = session?.scope === 'account-security' && seconds > 0;
  const adminControl = session?.scope === 'platform-admin' && seconds > 0 && state?.role.active === true;
  const passwordBlocked = savedPasswords.some(item => !allowedPasswords.includes(item.operationId));

  function clearPrivileged() {
    auditSequence.current++;
    setTarget(null); setTargetId(''); setReason(''); setAck(false); setAudit(null); setAuditAll(false); setAuditLoading(false);
  }
  function readSaved() {
    if (!scopeValid.current) return null;
    try {
      const items: SavedRole[] = [], passwords: SavedPassword[] = [];
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key || (!key.startsWith(prefix) && !key.startsWith(passwordPrefix))) continue;
        const raw = localStorage.getItem(key);
        if (!raw) throw new Error();
        if (key.startsWith(passwordPrefix)) {
          const value = JSON.parse(raw) as SavedPassword;
          if (!value || Object.keys(value).sort().join(',') !== 'accountId,createdAt,operationId,origin' || value.origin !== origin || value.accountId !== accountId ||
              typeof value.operationId !== 'string' || !uuid.test(value.operationId) || key !== passwordPrefix + value.operationId ||
              typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) throw new Error();
          passwords.push(value);
        } else {
          const value = JSON.parse(raw) as SavedRole, parsed = roleCommandSchema.safeParse(value?.request);
          if (value?.origin !== origin || value.accountId !== accountId || !parsed.success ||
              key !== prefix + parsed.data.operationId || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) throw new Error();
          items.push({ origin, accountId, request: parsed.data, createdAt: value.createdAt });
        }
      }
      setSaved(items.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      setSavedPasswords(passwords.sort((a, b) => a.createdAt.localeCompare(b.createdAt))); setStorageError('');
      return { roles: items, passwords };
    } catch {
      setStorageError('无法读取或核对本账号的安全操作记录；为避免丢失记录，暂不能发送角色或密码操作。');
      return null;
    }
  }
  async function loadState(showLoading = false) {
    const ticket = epoch.current, sequence = ++stateSequence.current;
    if (showLoading && current(ticket)) setLoading(true);
    try {
      const next = await request<SecurityState>('state');
      if (!validState(next, accountId)) throw new Error('安全状态与当前账号不匹配，请重新连接。');
      if (current(ticket) && sequence === stateSequence.current) { scopeValid.current = true; setState(next); setNow(Date.now()); setError(''); readSaved(); }
    } catch (problem) {
      if (current(ticket) && sequence === stateSequence.current) { scopeValid.current = false; setState(null); setSaved([]); setSavedPasswords([]); setReceipts({}); setPasswordReceipts({}); clearPrivileged(); setError(detail(problem)); }
    } finally { if (current(ticket) && showLoading) setLoading(false); }
  }
  useEffect(() => {
    alive.current = true; epoch.current++;
    if (enabled) void loadState(true);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const poll = window.setInterval(() => { if (enabled && scopeValid.current && !lock.current) void loadState(); }, 10000);
    const storageChanged = (event: StorageEvent) => { if (scopeValid.current && (event.key === null || event.key.startsWith(prefix) || event.key.startsWith(passwordPrefix))) readSaved(); };
    const accountChanged = () => {
      epoch.current++; stateSequence.current++; scopeValid.current = false; setState(null); clearPrivileged(); setPassword(''); setNewPassword(''); setConfirmPassword('');
      setSaved([]); setSavedPasswords([]); setStorageError(''); setReceipts({}); setPasswordReceipts({}); setMissingPasswords([]); setAllowedPasswords([]); setHistory(null); setReceiptId(''); setLoading(false); setBusy('');
      setError('账号会话已变化，请刷新安全状态。');
    };
    window.addEventListener('storage', storageChanged);
    window.addEventListener('duli-account-changed', accountChanged);
    window.addEventListener('duli-web-auth-changed', accountChanged);
    return () => {
      alive.current = false; epoch.current++; stateSequence.current++; scopeValid.current = false; window.clearInterval(timer); window.clearInterval(poll); auditSequence.current++;
      window.removeEventListener('storage', storageChanged);
      window.removeEventListener('duli-account-changed', accountChanged);
      window.removeEventListener('duli-web-auth-changed', accountChanged);
      if (enabled) void request('close', 'POST', {}).catch(() => {});
    };
  }, [accountId, origin, enabled]);
  useEffect(() => {
    if (!adminControl) clearPrivileged();
  }, [adminControl]);
  useEffect(() => {
    if (!accountControl) { setNewPassword(''); setConfirmPassword(''); }
  }, [accountControl]);

  async function run(name: string, action: (ticket: number) => Promise<void>) {
    if (lock.current || !enabled) return;
    lock.current = true; setBusy(name); setError(''); setNotice('');
    const ticket = epoch.current;
    try { await action(ticket); }
    catch (problem) {
      if (current(ticket)) {
        if (problem instanceof ApiError && (problem.code === 'CONTROL_SESSION_REQUIRED' || problem.code === 'PLATFORM_ADMIN_REQUIRED')) {
          setState(previous => previous ? { ...previous, controlSession: null } : null); clearPrivileged();
        }
        setError(detail(problem));
      }
    } finally { lock.current = false; if (current(ticket)) setBusy(''); }
  }
  async function reauthenticate(event: FormEvent) {
    event.preventDefault();
    if (password.length < 1 || password.length > 128 || (scope === 'platform-admin' && !state?.role.active)) return;
    const input = password; setPassword('');
    await run('reauth', async ticket => {
      stateSequence.current++;
      if (session) {
        setState(previous => previous ? { ...previous, controlSession: null } : null); clearPrivileged();
        try { await request('close', 'POST', {}); }
        catch (problem) { throw new Error('此页面的旧安全会话已关闭，服务端关闭尚未确认。' + detail(problem)); }
        if (!current(ticket)) return;
      }
      const result = await request<{ scope: ControlScope; expiresAt: string }>('reauth', 'POST', { password: input, scope });
      if (!current(ticket)) { void request('close', 'POST', {}).catch(() => {}); return; }
      if (result.scope !== scope || !Number.isFinite(Date.parse(result.expiresAt))) { void request('close', 'POST', {}).catch(() => {}); throw new Error("安全会话结果无法核对，请重新核对。"); }
      setState(previous => previous ? { ...previous, controlSession: result } : null); setNow(Date.now());
      setNotice('已开启' + scopeName(result.scope) + '临时操作权限，到期时间固定。');
    });
  }
  async function closeControl() {
    await run('close', async ticket => {
      stateSequence.current++;
      setState(previous => previous ? { ...previous, controlSession: null } : null); clearPrivileged();
      try { await request('close', 'POST', {}); }
      catch (problem) { throw new Error('此页面的安全会话已关闭，服务端关闭尚未确认。' + detail(problem)); }
      if (current(ticket)) setNotice('短时安全会话已关闭。');
    });
  }
  async function changePassword(event: FormEvent) {
    event.preventDefault();
    if (!accountControl || passwordBlocked || storageError || newPassword.length < 12 || newPassword.length > 128 || newPassword !== confirmPassword ||
        !window.confirm('更改密码后，所有设备的基础登录会话都会撤销，需要重新登录。确定继续吗？')) return;
    const input = newPassword, operationId = crypto.randomUUID();
    setNewPassword(''); setConfirmPassword('');
    await run('password', async ticket => {
      const existing = readSaved();
      if (!existing || existing.passwords.some(item => !allowedPasswords.includes(item.operationId))) throw new Error('请先核对之前的密码操作，本次没有发送。');
      const item: SavedPassword = { origin, accountId, operationId, createdAt: new Date().toISOString() };
      try {
        const key = passwordPrefix + operationId, serialized = JSON.stringify(item);
        localStorage.setItem(key, serialized);
        if (localStorage.getItem(key) !== serialized) throw new Error();
      } catch { throw new Error('无法保存密码操作编号，本次没有发送。'); }
      setAllowedPasswords([]);
      if (current(ticket)) readSaved();
      if (!current(ticket)) return;
      let receipt: GovernanceReceipt;
      try { receipt = await request<GovernanceReceipt>('password', 'POST', { newPassword: input, operationId }); }
      catch (problem) { throw new Error('密码更改结果尚未确认，切勿自动重试。操作编号 ' + operationId + "。请重新登录后查询操作结果。" + detail(problem)); }
      if (!validReceipt(receipt, operationId) || receipt.kind !== 'password' || receipt.targetId.toLowerCase() !== accountId.toLowerCase())
        throw new Error("密码更改操作结果无法核对。操作编号 " + operationId + '，请重新登录后查询。');
      if (receipt.status !== 'APPLIED') {
        if (current(ticket)) setPasswordReceipts(previous => ({ ...previous, [operationId]: receipt }));
        throw new Error('密码更改未通过：' + receipt.code + "。请核对操作结果。");
      }
      if (current(ticket)) {
        clearPrivileged(); setState(null);
        window.dispatchEvent(new Event('duli-account-changed'));
        window.dispatchEvent(new Event('duli-web-auth-changed'));
      }
    });
  }
  async function lookupAccount(event: FormEvent) {
    event.preventDefault(); const id = targetId.trim();
    if (!adminControl || !uuid.test(id)) return;
    await run('account', async ticket => {
      const result = await request<AccountView>('accounts/' + encodeURIComponent(id));
      if (!validAccount(result, id)) throw new Error('目标账号信息无法核对。');
      if (current(ticket)) { setTarget(result); setReason(''); setAck(false); }
    });
  }
  async function verifyRoleReceipt(result: GovernanceReceipt, item: SavedRole) {
    if (!validReceipt(result, item.request.operationId) || result.kind !== 'role' || result.targetId.toLowerCase() !== item.request.targetId.toLowerCase() ||
        result.requestHash !== await roleDigest(item.request) || (result.status === 'APPLIED' && result.active !== item.request.active))
      throw new Error("操作结果与原角色请求不符，已保留上次操作。");
  }
  async function lookupRole(item: SavedRole) {
    try {
      const result = await request<GovernanceReceipt>('operations/' + encodeURIComponent(item.request.operationId));
      await verifyRoleReceipt(result, item); return result;
    } catch (problem) {
      if (problem instanceof ApiError && problem.status === 404 && problem.code === 'OPERATION_NOT_FOUND') return null;
      throw problem;
    }
  }
  async function sendRole(item: SavedRole, ticket: number) {
    let result: GovernanceReceipt;
    try { result = await request<GovernanceReceipt>('roles', 'POST', item.request); }
    catch (problem) {
      if (current(ticket) && problem instanceof ApiError && (problem.code === 'CONTROL_SESSION_REQUIRED' || problem.code === 'PLATFORM_ADMIN_REQUIRED')) {
        setState(previous => previous ? { ...previous, controlSession: null } : null); clearPrivileged();
      }
      throw problem;
    }
    await verifyRoleReceipt(result, item);
    if (current(ticket)) { setReceipts(previous => ({ ...previous, [item.request.operationId]: result })); setTarget(null); setAck(false); setNotice("已取得角色操作结果，请核对后确认。"); void loadState(); }
  }
  async function submitRole(event: FormEvent) {
    event.preventDefault();
    if (!target || !adminControl || !ack || !reason.trim() || reason.trim().length > 200) return;
    const original = target, why = reason.trim();
    if (!window.confirm(`请确认${original.active ? '撤销' : '授予'}平台管理员：\n${original.displayName} · ${original.email}\n账号 ${original.id}\n当前角色版本 ${original.revision}\n理由：${why}`)) return;
    await run('role', async ticket => {
      const existing = readSaved();
      if (!existing || existing.roles.length) throw new Error('请先核对并确认已有角色操作，未发送新请求。');
      const item: SavedRole = { origin, accountId, request: roleCommandSchema.parse({ operationId: crypto.randomUUID(), targetId: original.id,
        active: !original.active, expectedRevision: original.revision, reason: why }), createdAt: new Date().toISOString() };
      try {
        const key = prefix + item.request.operationId, serialized = JSON.stringify(item);
        localStorage.setItem(key, serialized);
        if (localStorage.getItem(key) !== serialized) throw new Error();
      } catch { throw new Error("无法持久保存角色上次操作，本次没有发送。"); }
      if (current(ticket)) readSaved();
      if (!current(ticket)) return;
      try { await sendRole(item, ticket); }
      catch (problem) { throw new Error("角色操作结果尚未确认，上次操作已保留。请先查询操作结果。" + detail(problem)); }
    });
  }
  async function checkSaved(item: SavedRole, retry: boolean) {
    await run('receipt:' + item.request.operationId, async ticket => {
      const items = readSaved(), original = items?.roles.find(value => value.request.operationId === item.request.operationId);
      if (!original || JSON.stringify(original) !== JSON.stringify(item)) throw new Error("上次操作已变化，请刷新后核对。");
      const result = await lookupRole(original);
      if (!current(ticket)) return;
      if (result) { setReceipts(previous => ({ ...previous, [original.request.operationId]: result })); setNotice("已取得最终结果操作结果，请核对后确认。"); return; }
      if (!retry) { setNotice("尚未查到操作结果，操作结果仍未确认。上次操作已保留。"); return; }
      if (!adminControl) throw new Error('请先开启平台管理临时操作权限，再决定是否重试。');
      if (!window.confirm(`尚未查到操作结果。将使用上次操作和同一操作编号 ${original.request.operationId} 重试。\n目标 ${original.request.targetId}\n${original.request.active ? '授予' : '撤销'}平台管理员，原版本 ${original.request.expectedRevision}\n理由：${original.request.reason}\n确定重试吗？`)) return;
      if (!current(ticket) || Date.now() >= Date.parse(session!.expiresAt)) throw new Error("临时操作权限已失效，请重新核对。");
      const stillSaved = readSaved()?.roles.find(value => value.request.operationId === original.request.operationId);
      if (!stillSaved || JSON.stringify(stillSaved) !== JSON.stringify(original)) throw new Error("上次操作状态已变化，请刷新后核对，未发送重试。");
      try { await sendRole(original, ticket); }
      catch (problem) { throw new Error("重试结果尚未确认，上次操作继续保留。" + detail(problem)); }
    });
  }
  async function acknowledge(item: SavedRole) {
    await run('ack:' + item.request.operationId, async ticket => {
      const receipt = receipts[item.request.operationId];
      if (!receipt) throw new Error("请先查询并核对操作结果。");
      await verifyRoleReceipt(receipt, item);
      if (!current(ticket)) return;
      try {
        const key = prefix + item.request.operationId, raw = localStorage.getItem(key);
        if (!raw || JSON.stringify(JSON.parse(raw)) !== JSON.stringify(item)) throw new Error();
        localStorage.removeItem(key);
        if (localStorage.getItem(key) !== null) throw new Error();
      } catch { throw new Error("无法更新本地上次操作记录，请保留操作结果并稍后重试。"); }
      readSaved(); setReceipts(previous => { const next = { ...previous }; delete next[item.request.operationId]; return next; });
      setNotice("操作结果已确认。需要新的变更时，请重新查询目标账号。");
    });
  }
  async function checkPassword(item: SavedPassword) {
    await run('password-receipt:' + item.operationId, async ticket => {
      const original = readSaved()?.passwords.find(value => value.operationId === item.operationId);
      if (!original || JSON.stringify(original) !== JSON.stringify(item)) throw new Error('密码操作编号已变化，请刷新后核对。');
      let result: GovernanceReceipt;
      try { result = await request<GovernanceReceipt>('operations/' + encodeURIComponent(item.operationId)); }
      catch (problem) {
        if (problem instanceof ApiError && problem.status === 404 && problem.code === 'OPERATION_NOT_FOUND') {
          if (current(ticket)) {
            setMissingPasswords(previous => [...new Set([...previous, item.operationId])]);
            setNotice("尚未查到密码操作结果，结果仍未确认。请退出并用当前密码重新登录核对；不能按原编号重发密码。");
          }
          return;
        }
        throw problem;
      }
      if (!validReceipt(result, item.operationId) || result.kind !== 'password' || result.targetId.toLowerCase() !== accountId.toLowerCase())
        throw new Error("密码操作结果无法核对，提醒已保留。");
      if (current(ticket)) {
        setPasswordReceipts(previous => ({ ...previous, [item.operationId]: result }));
        setMissingPasswords(previous => previous.filter(id => id !== item.operationId));
        setAllowedPasswords(previous => previous.filter(id => id !== item.operationId));
        setNotice("已取得密码操作结果，请核对后确认。");
      }
    });
  }
  async function acknowledgePassword(item: SavedPassword) {
    await run('password-ack:' + item.operationId, async ticket => {
      const receipt = passwordReceipts[item.operationId];
      if (!receipt || !validReceipt(receipt, item.operationId) || receipt.kind !== 'password' || receipt.targetId.toLowerCase() !== accountId.toLowerCase())
        throw new Error("请先查询并核对密码操作结果。");
      if (!current(ticket)) return;
      try {
        const key = passwordPrefix + item.operationId, raw = localStorage.getItem(key);
        if (!raw || JSON.stringify(JSON.parse(raw)) !== JSON.stringify(item)) throw new Error();
        localStorage.removeItem(key);
        if (localStorage.getItem(key) !== null) throw new Error();
      } catch { throw new Error("无法更新本地操作提醒，请保留操作结果并稍后重试。"); }
      readSaved(); setPasswordReceipts(previous => { const next = { ...previous }; delete next[item.operationId]; return next; });
      setMissingPasswords(previous => previous.filter(id => id !== item.operationId));
      setAllowedPasswords(previous => previous.filter(id => id !== item.operationId));
      setNotice("密码操作结果已确认。");
    });
  }
  function allowAnotherPassword() {
    if (!savedPasswords.length || savedPasswords.some(item => !missingPasswords.includes(item.operationId))) return;
    if (!window.confirm('请确认你已经退出并使用当前密码重新登录核对。之前的密码操作结果仍未确认，提醒会继续保留。新的密码更改将使用新的操作编号。确定继续吗？')) return;
    setAllowedPasswords(savedPasswords.map(item => item.operationId));
    setNotice('之前的密码操作仍未确认；如再次更改，请重新核对新密码和提示。');
  }
  async function lookupHistory(event: FormEvent) {
    event.preventDefault(); const id = receiptId.trim(); if (!uuid.test(id)) return;
    await run('history', async ticket => {
      const result = await request<GovernanceReceipt>('operations/' + encodeURIComponent(id));
      if (!validReceipt(result, id)) throw new Error("操作结果无法核对。");
      if (current(ticket)) setHistory(result);
    });
  }
  async function loadAudit(all: boolean, before?: string) {
    if (all && !adminControl) return;
    const ticket = epoch.current, sequence = ++auditSequence.current; setAuditLoading(true); setError('');
    try {
      const result = await request<GovernanceAudit>('audit', 'GET', undefined, { all: all ? '1' : '0', ...(before ? { before } : {}) });
      if (!validAudit(result)) throw new Error('安全记录记录无法核对。');
      if (current(ticket) && sequence === auditSequence.current) setAudit(previous => before && previous ? { items: [...previous.items, ...result.items], nextCursor: result.nextCursor } : result);
    } catch (problem) {
      if (current(ticket) && sequence === auditSequence.current) {
        if (problem instanceof ApiError && (problem.code === 'CONTROL_SESSION_REQUIRED' || problem.code === 'PLATFORM_ADMIN_REQUIRED')) {
          setState(previous => previous ? { ...previous, controlSession: null } : null); clearPrivileged();
        }
        setError(detail(problem));
      }
    }
    finally { if (current(ticket) && sequence === auditSequence.current) setAuditLoading(false); }
  }

  return <section className="panel cloud-security" aria-labelledby="cloud-security-heading">
    <div className="section-title"><div><h2 id="cloud-security-heading">云端账号安全</h2></div>
      <button className="text-button" type="button" disabled={!enabled || loading || !!busy} onClick={() => void loadState(true)}>刷新</button></div>
    <p>修改账号密码、查看登录安全记录。平台管理员还可管理账号角色。</p>
    {!enabled ? <p>当前账号服务未提供云端账号安全能力。</p> : <>
      {loading && <p role="status">正在读取安全状态…</p>}
      {error && <p className="cloud-security-error" role="alert">{error}</p>}
      {notice && <p className="cloud-security-notice" role="status">{notice}</p>}
      {storageError && <p className="cloud-security-error" role="alert">{storageError}</p>}
      {state && <>
        <div className="cloud-security-status"><div><span>账号身份</span><strong>{state.role.active ? '平台管理员' : '普通账号'}</strong><small>角色版本 {state.role.revision}</small></div>
          <div><span>临时操作权限</span><strong>{session ? scopeName(session.scope) + (seconds ? ' · 已开启' : ' · 已失效') : '未开启'}</strong>
            {session && <small>固定到期 {dateText(session.expiresAt)} · 剩余 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</small>}</div></div>
        {!state.initialized && <p>平台管理尚未初始化；普通账号安全与我的安全记录仍可使用。</p>}
        {session && <button type="button" className="secondary" disabled={!!busy} onClick={() => void closeControl()}>关闭临时操作权限</button>}
        <form className="cloud-security-form" onSubmit={event => void reauthenticate(event)}>
          <h3>先验证当前密码</h3><p>选择操作并验证当前密码，验证通过后10分钟内可以进行该项操作。</p>
          <label>要进行的操作<select value={scope} disabled={!!busy} onChange={event => { setScope(event.target.value as ControlScope); setPassword(''); }}><option value="account-security">修改自己的密码</option>{state.role.active && <option value="platform-admin">管理平台账号和角色</option>}</select></label>
          <label>当前账号密码<input type="password" autoComplete="current-password" minLength={1} maxLength={128} required value={password} disabled={!!busy} onChange={event => setPassword(event.target.value)} /></label>
          <button className="secondary" type="submit" disabled={!!busy}>{busy === 'reauth' ? "正在核对…" : "验证密码"}</button>
        </form>
        <form className="cloud-security-form" onSubmit={event => void changePassword(event)}>
          <h3>更改云账号密码</h3><p>改密前请先验证当前密码。修改成功后，所有设备都需要重新登录。</p>
          <label>新密码<input type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={newPassword} disabled={!accountControl || !!busy} onChange={event => setNewPassword(event.target.value)} /></label>
          <label>再次输入新密码<input type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={confirmPassword} disabled={!accountControl || !!busy} onChange={event => setConfirmPassword(event.target.value)} /></label>
          {newPassword && confirmPassword && newPassword !== confirmPassword && <p className="cloud-security-error">两次输入的密码不一致。</p>}
          {!accountControl && <p>先在上方选择“修改自己的密码”，验证当前密码。</p>}
          {passwordBlocked && <p>请先在下方核对已有密码操作。</p>}
          <button className="secondary" type="submit" disabled={!accountControl || passwordBlocked || !!storageError || !!busy || !newPassword || newPassword !== confirmPassword}>{busy === 'password' ? '正在更改…' : '确认更改密码'}</button>
        </form>
        {state.role.active && <div className="cloud-security-form"><h3>平台管理员角色</h3><p>按账号 ID 精确查询。变更前请核对目标、当前版本和理由。</p>
          {!adminControl && <p>请先开启平台管理范围的临时操作权限。</p>}
          <form onSubmit={event => void lookupAccount(event)}><label>目标账号 ID<input value={targetId} placeholder="账号 UUID" disabled={!adminControl || !!busy} onChange={event => { setTargetId(event.target.value); setTarget(null); setAck(false); }} /></label>
            <button className="secondary" type="submit" disabled={!adminControl || !!busy || !uuid.test(targetId.trim())}>查询目标账号</button></form>
          {target && <form className="cloud-security-target" onSubmit={event => void submitRole(event)}><h4>核对角色变更</h4>
            <dl><div><dt>目标账号</dt><dd>{target.displayName} · {target.email}<br /><code>{target.id}</code></dd></div><div><dt>当前角色与版本</dt><dd>{target.active ? '平台管理员' : '普通账号'} · 版本 {target.revision}</dd></div><div><dt>拟执行</dt><dd>{target.active ? '撤销' : '授予'}平台管理员</dd></div></dl>
            <label>变更理由<textarea value={reason} maxLength={200} required disabled={!!busy} onChange={event => { setReason(event.target.value); setAck(false); }} /></label>
            <label className="cloud-security-check"><input type="checkbox" checked={ack} disabled={!!busy} onChange={event => setAck(event.target.checked)} />我已核对目标、版本、变更和理由。</label>
            <button className="primary" type="submit" disabled={!adminControl || !!busy || !ack || !reason.trim() || !!saved.length || !!storageError}>确认角色变更</button>
          </form>}
        </div>}
      </>}
      {!!saved.length && <div className="cloud-security-form"><h3>待核对的角色操作</h3><p>上次操作按当前服务和账号保留。请先查询操作结果；若尚未找到，可重新核对平台管理权限后确认按原编号重试。</p>
        {saved.map(item => <div className="cloud-security-pending" key={item.request.operationId}><dl>
          <div><dt>操作编号</dt><dd><code>{item.request.operationId}</code></dd></div><div><dt>目标账号</dt><dd><code>{item.request.targetId}</code></dd></div>
          <div><dt>请求</dt><dd>{item.request.active ? '授予' : '撤销'}平台管理员 · 目标原版本 {item.request.expectedRevision}</dd></div>
          <div><dt>理由</dt><dd>{item.request.reason}</dd></div><div><dt>保存时间</dt><dd>{dateText(item.createdAt)}</dd></div></dl>
          {receipts[item.request.operationId] && <ReceiptView receipt={receipts[item.request.operationId]} />}
          <div className="cloud-security-actions"><button className="secondary" disabled={!!busy} onClick={() => void checkSaved(item, false)}>查询操作结果</button>
            {!receipts[item.request.operationId] && <button className="secondary" disabled={!!busy || !adminControl} onClick={() => void checkSaved(item, true)}>查询后按上次操作重试</button>}
            {receipts[item.request.operationId] && <button className="secondary" disabled={!!busy} onClick={() => void acknowledge(item)}>确认操作结果</button>}</div></div>)}
      </div>}
      {!!savedPasswords.length && <div className="cloud-security-form"><h3>待核对的密码操作</h3>
        <p>这里只保留操作编号，不保存密码。基础登录即可查询本人的操作结果；密码操作不能按原编号重发。</p>
        {savedPasswords.map(item => <div className="cloud-security-pending" key={item.operationId}><dl>
          <div><dt>操作编号</dt><dd><code>{item.operationId}</code></dd></div><div><dt>记录时间</dt><dd>{dateText(item.createdAt)}</dd></div></dl>
          {passwordReceipts[item.operationId] && <ReceiptView receipt={passwordReceipts[item.operationId]} />}
          {missingPasswords.includes(item.operationId) && <p>尚未查到操作结果，结果仍未确认。请退出并用当前密码重新登录核对。</p>}
          <div className="cloud-security-actions"><button className="secondary" disabled={!!busy} onClick={() => void checkPassword(item)}>查询操作结果</button>
            {passwordReceipts[item.operationId] && <button className="secondary" disabled={!!busy} onClick={() => void acknowledgePassword(item)}>确认收到操作结果</button>}</div>
        </div>)}
        {passwordBlocked && savedPasswords.every(item => missingPasswords.includes(item.operationId)) && <button className="secondary" type="button" disabled={!!busy} onClick={allowAnotherPassword}>已重新登录核对，准备新的密码操作</button>}
      </div>}
      <form className="cloud-security-form" onSubmit={event => void lookupHistory(event)}><h3>查询自己的操作结果</h3><p>基础登录即可查询本人操作；输入原操作编号。</p>
        <label>操作编号<input value={receiptId} placeholder="操作 UUID" onChange={event => { setReceiptId(event.target.value); setHistory(null); }} disabled={!!busy} /></label>
        <button className="secondary" type="submit" disabled={!!busy || !uuid.test(receiptId.trim())}>查询操作结果</button>{history && <ReceiptView receipt={history} />}</form>
      <div className="cloud-security-form"><h3>安全记录</h3><p>我的安全记录包含与你相关的账号安全操作。平台管理员可在管理会话中明确选择查看全部。</p>
        <div className="cloud-security-actions"><button className="secondary" disabled={auditLoading} onClick={() => { setAuditAll(false); setAudit(null); void loadAudit(false); }}>查看我的安全记录</button>
          {adminControl && <button className="secondary" disabled={auditLoading} onClick={() => { setAuditAll(true); setAudit(null); void loadAudit(true); }}>查看全部审计</button>}</div>
        {auditLoading && <p role="status">正在读取审计记录…</p>}
        {audit && <><p>当前范围：{auditAll ? '全部账号' : '本人'}</p>{!audit.items.length && <p>暂无安全记录记录。</p>}
          <div className="cloud-security-audit">{audit.items.map(item => <article key={item.id}><strong>{item.action} · {item.outcome === 'ALLOW' ? '允许' : '拒绝'}</strong><small>{dateText(item.at)} · {item.reason}</small><small>操作者 {item.actorId ?? '系统'} · 对象 {item.subjectId ?? '—'}{item.operationId ? ' · 操作 ' + item.operationId : ''}</small></article>)}</div>
          {audit.nextCursor && <button className="secondary" disabled={auditLoading} onClick={() => void loadAudit(auditAll, audit.nextCursor!)}>加载更早记录</button>}</>}
      </div>
    </>}
  </section>;
}

function ReceiptView({ receipt }: { receipt: GovernanceReceipt }) {
  return <div className="cloud-security-receipt" role="status"><strong>{receipt.status === 'APPLIED' ? '操作已应用' : '操作已拒绝'}</strong>
    <p>类型 {receipt.kind === 'role' ? '平台角色' : '密码'} · 操作编号 <code>{receipt.operationId}</code></p>
    <p>目标 <code>{receipt.targetId}</code>{receipt.revision !== undefined ? ' · 版本 ' + receipt.revision : ''}{receipt.code ? ' · 原因 ' + receipt.code : ''}</p>
    {receipt.kind === 'role' && receipt.active !== undefined && <p>平台管理员：{receipt.active ? '已启用' : '已停用'}</p>}
  </div>;
}
