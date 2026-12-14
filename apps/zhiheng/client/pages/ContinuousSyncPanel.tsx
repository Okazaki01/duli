import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { syncDomains, type SyncDomain, type SyncEnablePreview, type SyncPhase, type SyncState } from '../../shared/continuous-sync';
import { api, useWorkspace } from '../workspace';
import './continuous-sync.css';

type Overview = { origin: string; accountId: string; intervalSeconds: number; domains: SyncState[] };
const domains: Record<SyncDomain, { title: string; scope: string; anchor: string }> = {
  profile: { title: '学习档案', scope: '称呼、考试目标、科目和建档信息', anchor: 'cloud-profile-heading' },
  plan: { title: '学习计划', scope: '计划项目、标题、日期和完成状态', anchor: 'cloud-plan-heading' },
  reading: { title: '阅读进度', scope: '教材与章节标识及完成标记', anchor: 'cloud-reading-heading' },
  history: { title: '学习记录', scope: "题目引用、答案、自评、复习、草稿、已交卷模考、旧演示题选择和原操作结果", anchor: 'cloud-history-heading' },
};
const phases: Record<SyncPhase, string> = {
  PAUSED: '已停止', SYNCED: '已同步', CHECKING: '正在检查', OFFLINE: '暂时离线', CONFLICT: '两端变化，已暂停',
  CLOUD_DELETED: '账号副本已删除，已暂停', UNKNOWN: "上次操作结果未知，已暂停", RECOVERY_PAUSED: "服务恢复标记或版本变化，已暂停", LOCAL_INVALID: '本机副本无效',
};
function explanation(phase: SyncPhase) {
  switch (phase) {
    case 'CONFLICT': return '两端都有修改。请到对应的手动副本面板核对并处理，使两端一致后重新预览。';
    case 'CLOUD_DELETED': return '不会自动重建已删除的账号副本。请到手动副本面板核对，重新保存后再决定是否启用。';
    case 'UNKNOWN': return "不会自动重发上次操作。请到手动副本面板核对上次操作结果。";
    case 'RECOVERY_PAUSED': return "服务恢复标记变化或账号版本低于基线。请先核对并处理两端，再重新预览。";
    case 'LOCAL_INVALID': return '请到对应的手动副本面板核对本机记录。';
    default: return '';
  }
}

export default function ContinuousSyncPanel({ accountId, origin, enabled }: { accountId: string; origin: string; enabled: boolean }) {
  const { beginMutation, endMutation, setToast, workspaceBusy } = useWorkspace();
  const [overview, setOverview] = useState<Overview | null>(null), [preview, setPreview] = useState<SyncEnablePreview | null>(null);
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [consent, setConsent] = useState(false), [expired, setExpired] = useState(false);
  const mounted = useRef(false), blocked = useRef(true), locked = useRef(false), loadingRef = useRef(false), generation = useRef(0), scopeVersion = useRef(0);
  const previewRef = useRef<SyncEnablePreview | null>(null);
  const request = <T,>(path: string, method = 'GET', body?: unknown) => api<T>('/account/sync' + path, method, body, undefined, false, accountId);
  function valid(value: Overview) {
    return value.accountId === accountId && value.origin === origin && Array.isArray(value.domains) &&
      value.domains.length === syncDomains.length && syncDomains.every(domain => value.domains.filter(item => item.domain === domain && item.accountId === accountId && item.origin === origin).length === 1);
  }
  function updatePreview(value: SyncEnablePreview | null) { previewRef.current = value; setPreview(value); setConsent(false); }
  function cancelTicket(id: string) { void request('/cancel-preview', 'POST', { id }).catch(() => {}); }
  async function load(showLoading = false) {
    const ticket = ++generation.current;
    if (showLoading && mounted.current) { loadingRef.current = true; setLoading(true); }
    try {
      const next = await request<Overview>('');
      if (!valid(next)) throw new Error('账号来源或同步状态不匹配，请重新连接。');
      if (!mounted.current || ticket !== generation.current) return false;
      setOverview(next); setError(''); blocked.current = false; return true;
    } catch (failure) {
      if (mounted.current && ticket === generation.current) setError((failure as Error).message || '持续同步状态暂时无法读取。');
      return false;
    } finally { if (mounted.current && ticket === generation.current && showLoading) { loadingRef.current = false; setLoading(false); } }
  }
  useEffect(() => {
    mounted.current = true; scopeVersion.current++; void load(true);
    const timer = window.setInterval(() => { if (!locked.current && !blocked.current && !loadingRef.current) void load(); }, 10000);
    const invalidate = () => {
      scopeVersion.current++; generation.current++; blocked.current = true;
      const old = previewRef.current; if (old) { updatePreview(null); cancelTicket(old.id); }
      loadingRef.current = false; setOverview(null); setLoading(false); setError('账号登录或服务来源已变化，请刷新后重新核对。');
    };
    window.addEventListener('duli-account-changed', invalidate);
    return () => {
      window.clearInterval(timer); window.removeEventListener('duli-account-changed', invalidate);
      mounted.current = false; blocked.current = true; generation.current++; scopeVersion.current++;
      const old = previewRef.current; previewRef.current = null; if (old) cancelTicket(old.id);
    };
  }, [accountId, origin, enabled]);
  useEffect(() => {
    if (!preview) { setExpired(false); return; }
    const delay = Date.parse(preview.expiresAt) - Date.now();
    if (!Number.isFinite(delay) || delay <= 0) { setExpired(true); return; }
    setExpired(false); const timer = window.setTimeout(() => setExpired(true), delay);
    return () => window.clearTimeout(timer);
  }, [preview?.id, preview?.expiresAt]);
  async function exclusive(name: string, work: () => Promise<void>) {
    if (locked.current || !beginMutation()) return;
    const scope = scopeVersion.current; generation.current++; locked.current = true; setBusy(name); setError('');
    try { await work(); } catch (failure) {
      if (mounted.current && scope === scopeVersion.current) setError((failure as Error).message || '操作失败，请重试。');
    } finally { locked.current = false; if (mounted.current) setBusy(''); endMutation(); }
  }
  async function releasePreview() {
    const old = previewRef.current; if (!old) return;
    await request('/cancel-preview', 'POST', { id: old.id });
    if (mounted.current && previewRef.current?.id === old.id) updatePreview(null);
  }
  function prepare(domain: SyncDomain) {
    if (!enabled || blocked.current || !overview) return;
    const scope = scopeVersion.current;
    void exclusive('preview-' + domain, async () => {
      await releasePreview(); if (!mounted.current || scope !== scopeVersion.current || blocked.current) return;
      const next = await request<SyncEnablePreview>('/preview', 'POST', { domain });
      if (!mounted.current || scope !== scopeVersion.current || blocked.current) { cancelTicket(next.id); return; }
      if (next.accountId !== accountId || next.origin !== origin || next.domain !== domain || !next.generation ||
        !Number.isFinite(next.bytes) || next.bytes < 0 || !Number.isFinite(Date.parse(next.expiresAt))) {
        cancelTicket(next.id); throw new Error('同步预览来源或内容不匹配，请重新预览。');
      }
      updatePreview(next);
    });
  }
  function enableSync() {
    const selected = preview;
    if (!selected || !enabled || !consent || expired || blocked.current || selected.origin !== origin || selected.accountId !== accountId ||
      Date.parse(selected.expiresAt) <= Date.now()) return;
    const scope = scopeVersion.current;
    void exclusive('enable', async () => {
      try { await request('/enable', 'POST', { id: selected.id, fingerprint: selected.fingerprint, allowFutureChanges: true }); }
      catch (failure) { cancelTicket(selected.id); if (mounted.current && scope === scopeVersion.current) updatePreview(null); throw failure; }
      if (!mounted.current || scope !== scopeVersion.current) return;
      updatePreview(null); const loaded = await load();
      if (loaded && mounted.current && scope === scopeVersion.current) setToast(domains[selected.domain].title + '持续同步已启用。');
    });
  }
  function disableSync(domain: SyncDomain) {
    if (blocked.current || !overview) return;
    const scope = scopeVersion.current;
    void exclusive('disable-' + domain, async () => {
      try { await releasePreview(); } catch {
        const old = previewRef.current; if (old) { cancelTicket(old.id); updatePreview(null); }
      }
      if (!mounted.current || scope !== scopeVersion.current || blocked.current) return;
      await request('/disable', 'POST', { domain });
      if (!mounted.current || scope !== scopeVersion.current) return;
      const loaded = await load();
      if (loaded && mounted.current && scope === scopeVersion.current) setToast(domains[domain].title + '持续同步已停止。');
    });
  }
  function checkNow() {
    if (blocked.current || !overview) return;
    const scope = scopeVersion.current;
    void exclusive('check', async () => {
      await releasePreview();
      if (!mounted.current || scope !== scopeVersion.current || blocked.current) return;
      const next = await request<Overview>('/check', 'POST', {});
      if (!valid(next)) throw new Error('账号来源或同步状态不匹配，请重新连接。');
      if (mounted.current && scope === scopeVersion.current) setOverview(next);
    });
  }
  const disabled = !!busy || workspaceBusy || loading || blocked.current;
  return <section className="panel continuous-sync" aria-labelledby="continuous-sync-heading">
    <div className="section-title"><h2 id="continuous-sync-heading">持续同步</h2>
      <button className="text-button" type="button" disabled={!!busy || workspaceBusy} onClick={() => void load(true)}><RefreshCw size={14} />刷新状态</button>
    </div>
    <p>先选择一种资料，手动上传或下载一份并核对一致，再开启该项自动同步。</p>
    <p>每30秒检查更新。停止同步后，已经发送但尚未确认的操作还需要查看结果。</p>
    {!enabled && <p className="continuous-sync-warning">当前服务未开放持续同步授权。已有设置仍可查看或停止。</p>}
    {loading && <p role="status">正在读取同步状态…</p>}
    {overview && <>
      <dl><div><dt>服务来源</dt><dd>{overview.origin}</dd></div><div><dt>账号标识</dt><dd><code>{overview.accountId}</code></dd></div></dl>
      <div className="continuous-sync-grid">{syncDomains.map(domain => {
        const state = overview.domains.find(item => item.domain === domain)!;
        return <article key={domain} className="continuous-sync-item">
          <div className="continuous-sync-item-heading"><h3>{domains[domain].title}</h3><strong>{state.enabled ? '已启用' : '已停止'}</strong></div>
          <p>{domains[domain].scope}</p><p className={['CONFLICT', 'CLOUD_DELETED', 'UNKNOWN', 'RECOVERY_PAUSED', 'LOCAL_INVALID'].includes(state.phase) ? 'continuous-sync-warning' : undefined}>
            {phases[state.phase] ?? state.phase} · {state.message}</p>
          {explanation(state.phase) && <p>{explanation(state.phase)}</p>}
          {state.lastCheckedAt && <p>上次检查 {state.lastCheckedAt}</p>}
          <div className="button-row">
            <a className="text-button" href={'#' + domains[domain].anchor}>打开手动副本面板</a>
            <button className="secondary" type="button" disabled={disabled || !enabled} onClick={() => prepare(domain)}>{state.enabled ? '重新预览启用' : '预览启用'}</button>
            {state.enabled && <button className="text-button danger" type="button" disabled={disabled} onClick={() => disableSync(domain)}>停止同步</button>}
          </div>
        </article>;
      })}</div>
      <button className="secondary" type="button" disabled={disabled || !enabled} onClick={checkNow}>{busy === 'check' ? '正在检查…' : '立即检查已启用项'}</button>
    </>}
    {preview && <div className="continuous-sync-preview">
      <h3>确认启用{domains[preview.domain].title}持续同步</h3>
      <p>本机与账号当前副本一致后才能启用。确认后该项后续变化将自动在两端传输。</p>
      <dl><div><dt>同步范围</dt><dd>{domains[preview.domain].scope}</dd></div><div><dt>服务来源</dt><dd>{preview.origin}</dd></div>
        <div><dt>账号标识</dt><dd><code>{preview.accountId}</code></dd></div><div><dt>当前副本大小</dt><dd>{preview.bytes.toLocaleString()} 字节</dd></div>
        <div><dt>账号版本</dt><dd>{preview.cloudRevision}</dd></div><div><dt>服务恢复标记</dt><dd><code>{preview.generation}</code></dd></div>
        <div><dt>预览有效期至</dt><dd>{preview.expiresAt}</dd></div></dl>
      <label className="continuous-sync-consent"><input type="checkbox" checked={consent} disabled={disabled || expired}
        onChange={event => setConsent(event.target.checked)} />我授权后续自动传输所选{domains[preview.domain].title}范围内的变化。</label>
      {expired && <p className="continuous-sync-warning" role="alert">预览已过期，请重新预览。</p>}
      <div className="button-row"><button className="primary" type="button" disabled={disabled || !enabled || !consent || expired} onClick={enableSync}>确认启用持续同步</button>
        <button className="text-button" type="button" disabled={!!busy || workspaceBusy} onClick={() => void exclusive('cancel', releasePreview)}>取消预览</button></div>
    </div>}
    {error && <p className="account-error" role="alert">{error}</p>}
  </section>;
}
