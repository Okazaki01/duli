import { useEffect, useMemo, useRef, useState } from 'react';
import { CloudDownload, CloudUpload, RefreshCw, Trash2 } from 'lucide-react';
import type { CloudDocumentAction } from '../../shared/cloud-document';
import { readingDifference, type ReadingCatalog, type ReadingChange, type ReadingExcluded,
  type ReadingOverview, type ReadingPreview } from '../../shared/reading-difference';
import type { AccountReadingDocument } from '../../../../packages/contracts/src/learning-reading';
import { api, useWorkspace } from '../workspace';
import './cloud-reading.css';

const endpoint = '/account/learning-reading';
const PAGE_SIZE = 100;
const actionText = { save: '保存进度到账号', adopt: '采用账号进度', delete: '删除账号进度副本' };
type View = 'target' | ReadingChange['kind'] | 'conflict';
type Analysis = { rows: ReadingChange[]; compatible: boolean; conflicts: Set<string> };

function analyze(preview: ReadingPreview): Analysis | null {
  const source = preview.action === 'adopt' ? preview.local : preview.remote;
  if (source === undefined || (preview.action !== 'save' && source === null) ||
      (preview.action !== 'delete' && preview.document === null) || !preview.metadata?.catalog ||
      !Array.isArray(preview.metadata.excluded)) return null;
  const result = readingDifference(source, preview.action === 'delete' ? null : preview.document, preview.metadata.catalog, preview.action);
  const excluded = new Set(preview.metadata.excluded.map(item => item.id));
  const conflicts = new Set<string>();
  if (preview.action === 'adopt') for (const row of result.rows) {
    if (row.after && (excluded.has(row.id) || (row.before && row.before.bookId !== row.after.bookId))) conflicts.add(row.id);
  }
  return { ...result, conflicts };
}

function Pager({ page, pages, setPage, label }: { page: number; pages: number; setPage: (page: number) => void; label: string }) {
  if (pages <= 1) return null;
  return <div className="cloud-reading-pager" aria-label={label + '分页'}>
    <button className="text-button" type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
    <span>第 {page} 页 / 共 {pages} 页</span>
    <button className="text-button" type="button" disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页</button>
  </div>;
}

function ReadingRows({ rows, label, beforeLabel, afterLabel, conflicts, showKind = true }: {
  rows: ReadingChange[]; label: string; beforeLabel?: string; afterLabel?: string; conflicts?: Set<string>; showKind?: boolean;
}) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const kinds: Record<ReadingChange['kind'], string> = {
    added: '新增标记', removed: '从账号副本移除', completed: '标记为已完成', reopened: '回退为未完成',
    unchanged: '状态不变', retained: '仅本机保留', incompatible: '来源不匹配',
  };
  if (!rows.length) return <p className="cloud-reading-empty">此分类没有记录。</p>;
  return <>
    <ul className="cloud-reading-records" aria-label={label}>
      {rows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE).map(row => {
        const record = row.after ?? row.before!;
        const reopened = row.before?.completed === true && row.after?.completed === false;
        const conflict = conflicts?.has(row.id) === true;
        return <li key={row.id} className={reopened || conflict || row.kind === 'incompatible' ? 'cloud-reading-record-warning' : undefined}>
          <strong>{row.label}</strong>
          {showKind && <span className="cloud-reading-kind">{reopened ? '回退为未完成' : kinds[row.kind]}{conflict ? ' · 本机记录冲突' : ''}</span>}
          <div className="cloud-reading-states">
            {row.before && <span>{beforeLabel || '原状态'} {row.before.completed ? '已完成' : '未完成'}</span>}
            {row.after && <span>{afterLabel || '目标状态'} {row.after.completed ? '已完成' : '未完成'}</span>}
          </div>
          <details><summary>查看来源标识</summary><dl>
            <div><dt>记录标识</dt><dd><code>{record.id}</code></dd></div>
            <div><dt>教材标识</dt><dd><code>{record.bookId}</code></dd></div>
            <div><dt>章节标识</dt><dd><code>{record.chapterId}</code></dd></div>
            <div><dt>教材 SHA-256</dt><dd><code>{record.sha256}</code></dd></div>
            {row.before && row.after && row.before.bookId !== row.after.bookId &&
              <div><dt>本机教材标识</dt><dd><code>{row.before.bookId}</code></dd></div>}
          </dl></details>
        </li>;
      })}
    </ul>
    <Pager label={label} page={currentPage} pages={pages} setPage={setPage} />
  </>;
}

function ExcludedRows({ items }: { items: ReadingExcluded[] }) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  return <>
    <ul className="cloud-reading-excluded-list">
      {items.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE).map((item, index) =>
        <li key={`${(currentPage - 1) * PAGE_SIZE + index}-${item.id}`}><span>{item.reason}</span><code>{item.id}</code></li>)}
    </ul>
    <Pager label="本机排除项" page={currentPage} pages={pages} setPage={setPage} />
  </>;
}

function ExcludedInfo({ items }: { items: ReadingExcluded[] }) {
  const reasons = new Map<string, number>();
  for (const item of items) reasons.set(item.reason, (reasons.get(item.reason) ?? 0) + 1);
  if (!items.length) return <p className="cloud-reading-state">本机没有被排除的旧来源或无效记录。</p>;
  return <div className="cloud-reading-excluded">
    <p>本机有 {items.length} 条旧来源或无效记录未纳入本次上传，这些记录仍保留在本机。</p>
    <ul>{[...reasons].map(([reason, count]) => <li key={reason}>{reason} · {count} 条</li>)}</ul>
    <details><summary>查看排除项标识</summary><ExcludedRows items={items} /></details>
  </div>;
}

function SavedRequest({ document, catalog }: { document: AccountReadingDocument; catalog: ReadingCatalog }) {
  const rows = useMemo(() => readingDifference(null, document, catalog, 'save').rows, [document, catalog]);
  return <>
    <p>上次操作包含 {document.records.length} 条进度 · 目录版本 {document.catalogVersion} · 内容年度 {document.contentYear}</p>
    <p>名称按当前目录显示，来源请以每条记录的标识为准。</p>
    <ReadingRows rows={rows} label="保存的上次操作记录" afterLabel="上次操作状态" showKind={false} />
  </>;
}

function PreviewDetails({ preview, analysis }: { preview: ReadingPreview; analysis: Analysis }) {
  const [view, setView] = useState<View>(preview.action === 'delete' ? 'removed' : 'target');
  const { rows, conflicts } = analysis;
  const reopened = rows.filter(row => row.before?.completed === true && row.after?.completed === false);
  const categories: [View, string, number][] = [
    ['target', '目标记录', rows.filter(row => row.after).length],
    ['added', '新增标记', rows.filter(row => row.kind === 'added').length],
    ['completed', '标记为已完成', rows.filter(row => row.kind === 'completed').length],
    ['reopened', '回退为未完成', reopened.length],
    ['removed', '从账号副本移除', rows.filter(row => row.kind === 'removed').length],
    ['retained', '仅本机保留', rows.filter(row => row.kind === 'retained').length],
    ['unchanged', '状态不变', rows.filter(row => row.kind === 'unchanged').length],
    ['incompatible', '来源不匹配', rows.filter(row => row.kind === 'incompatible').length],
    ['conflict', '本机记录冲突', conflicts.size],
  ];
  const displayed = view === 'target' ? rows.filter(row => row.after) : view === 'conflict' ? rows.filter(row => conflicts.has(row.id))
    : view === 'reopened' ? reopened : rows.filter(row => row.kind === view);
  const sourceLabel = preview.action === 'adopt' ? '本机原状态' : '账号原状态';
  const targetLabel = preview.action === 'adopt' ? '采用后状态' : '保存的状态';
  return <>
    {preview.action === 'save' && <p>确认后将本机当前有效进度的 {preview.document?.records.length ?? 0} 条记录保存到账号，原账号副本会被整份替换。</p>}
    {preview.action === 'adopt' && <p>账号列出的 {preview.document?.records.length ?? 0} 条完成状态将合并到本机。本机未列出的记录和所有笔记继续保留。</p>}
    {preview.action === 'adopt' && preview.document?.records.length === 0 && <p className="cloud-reading-impact">账号副本为空，本次采用不会改变本机进度。</p>}
    {preview.action === 'delete' && <p>将删除账号中的阅读进度副本，本机进度和笔记继续保留。</p>}
    {preview.document && <p>副本目录版本 {preview.document.catalogVersion} · 内容年度 {preview.document.contentYear} · 本机目录版本 {preview.metadata.catalog.version} · 内容年度 {preview.metadata.catalog.year}</p>}
    {preview.action === 'adopt' && !analysis.compatible && <p className="cloud-reading-impact" role="alert">目录版本、内容年度、教材 SHA-256 或章节存在不匹配，整批采用已停用。</p>}
    {preview.action === 'adopt' && conflicts.size > 0 && <p className="cloud-reading-impact" role="alert">有 {conflicts.size} 条目标记录与本机排除项或已有记录来源冲突，整批采用已停用。请查看本机记录冲突。</p>}
    {preview.action === 'adopt' && reopened.length > 0 && <p className="cloud-reading-impact" role="alert">有 {reopened.length} 条本机已完成记录将回退为未完成，请逐项核对。</p>}
    <div className="cloud-reading-filters" aria-label="阅读进度预览分类">
      {categories.map(([name, title, count]) => <button className={name === 'reopened' && count ? 'text-button cloud-reading-filter-warning' : 'text-button'}
        key={name} type="button" aria-pressed={view === name} onClick={() => setView(name)}>{title} {count}</button>)}
    </div>
    <ReadingRows key={view} rows={displayed} label={categories.find(item => item[0] === view)?.[1] ?? '进度记录'}
      beforeLabel={sourceLabel} afterLabel={targetLabel} conflicts={conflicts} />
  </>;
}

export default function CloudReadingPanel({ accountId, enabled }: { accountId: string; enabled: boolean }) {
  const { refresh, beginMutation, endMutation, setToast, workspaceBusy } = useWorkspace();
  const [overview, setOverview] = useState<ReadingOverview | null>(null);
  const [preview, setPreview] = useState<ReadingPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [expired, setExpired] = useState(false);
  const [retryConfirmed, setRetryConfirmed] = useState(false);
  const generation = useRef(0), scopeVersion = useRef(0), locked = useRef(false), mounted = useRef(false);
  const blocked = useRef(true), previewRef = useRef<ReadingPreview | null>(null);
  const request = <T,>(path: string, method = 'GET', body?: unknown) => api<T>(endpoint + path, method, body, undefined, false, accountId);

  function updatePreview(value: ReadingPreview | null) {
    previewRef.current = value;
    setPreview(value);
  }
  function cancelTicket(id: string) {
    void request('/cancel-preview', 'POST', { id }).catch(() => {});
  }
  async function load() {
    const ticket = ++generation.current;
    blocked.current = true;
    if (mounted.current) setLoading(true);
    try {
      const next = await request<ReadingOverview>('');
      if (next.accountId !== accountId || !next.metadata?.catalog || !Array.isArray(next.metadata.excluded))
        throw new Error('账号或阅读目录信息不完整，请重新连接后刷新。');
      if (!mounted.current || ticket !== generation.current) return false;
      const old = previewRef.current;
      if (old && (old.origin !== next.origin || !!next.pending)) { updatePreview(null); cancelTicket(old.id); }
      setOverview(next);
      setLoadFailed(false);
      setError('');
      blocked.current = false;
      return true;
    } catch (failure) {
      if (mounted.current && ticket === generation.current) {
        setLoadFailed(true);
        setError((failure as Error).message || '阅读进度暂时无法读取。');
      }
      return false;
    } finally {
      if (mounted.current && ticket === generation.current) setLoading(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    scopeVersion.current++;
    if (enabled) void load();
    const accountChanged = () => {
      scopeVersion.current++;
      generation.current++;
      blocked.current = true;
      const old = previewRef.current;
      if (old) { updatePreview(null); cancelTicket(old.id); }
      setOverview(null);
      setLoading(false);
      setLoadFailed(true);
      setMessage('');
      setError('账号登录或服务来源已变化，请刷新后重新预览。');
    };
    window.addEventListener('duli-account-changed', accountChanged);
    return () => {
      window.removeEventListener('duli-account-changed', accountChanged);
      mounted.current = false;
      blocked.current = true;
      scopeVersion.current++;
      generation.current++;
      const old = previewRef.current;
      previewRef.current = null;
      if (old) cancelTicket(old.id);
    };
  }, [accountId, enabled]);
  useEffect(() => {
    setRetryConfirmed(false);
  }, [overview?.pending?.operationId]);
  useEffect(() => {
    if (!preview) { setExpired(false); return; }
    const delay = Date.parse(preview.expiresAt) - Date.now();
    if (!Number.isFinite(delay) || delay <= 0) { setExpired(true); return; }
    setExpired(false);
    const timer = window.setTimeout(() => setExpired(true), delay);
    return () => window.clearTimeout(timer);
  }, [preview?.id, preview?.expiresAt]);

  async function exclusive(name: string, work: () => Promise<void>) {
    if (locked.current || !beginMutation()) return;
    const scope = scopeVersion.current;
    locked.current = true;
    setBusy(name);
    setError('');
    setMessage('');
    try { await work(); }
    catch (failure) {
      if (mounted.current && scope === scopeVersion.current) setError((failure as Error).message || '操作失败，请重试。');
    } finally {
      locked.current = false;
      if (mounted.current) setBusy('');
      endMutation();
    }
  }
  async function releasePreview() {
    const old = previewRef.current;
    if (!old) return;
    await request('/cancel-preview', 'POST', { id: old.id });
    if (mounted.current && previewRef.current?.id === old.id) updatePreview(null);
  }
  function prepare(action: CloudDocumentAction) {
    if (blocked.current || !overview) return;
    void exclusive(action, async () => {
      await releasePreview();
      const ticket = generation.current, scope = scopeVersion.current;
      if (blocked.current) return;
      const next = await request<ReadingPreview>('/preview', 'POST', { action });
      if (!mounted.current || ticket !== generation.current || scope !== scopeVersion.current || blocked.current) {
        cancelTicket(next.id);
        return;
      }
      if (next.accountId !== accountId || next.origin !== overview.origin || !analyze(next)) {
        cancelTicket(next.id);
        throw new Error('账号来源或阅读进度信息已变化，请刷新后重新预览。');
      }
      updatePreview(next);
    });
  }
  const analysis = useMemo(() => preview ? analyze(preview) : null, [preview]);
  const canConfirm = !!preview && !!analysis && !!overview && !blocked.current && !loading && !loadFailed &&
    preview.accountId === accountId && preview.origin === overview.origin && !overview.pending && !expired &&
    Number.isFinite(Date.parse(preview.expiresAt)) && Date.parse(preview.expiresAt) > Date.now() &&
    (preview.action !== 'adopt' || (analysis.compatible && analysis.conflicts.size === 0));
  function confirm() {
    if (!preview || !canConfirm || blocked.current || Date.parse(preview.expiresAt) <= Date.now()) return;
    const selected = preview, scope = scopeVersion.current;
    void exclusive('confirm', async () => {
      let result: { reused?: boolean };
      try {
        result = await request('/confirm', 'POST', { id: selected.id, operationId: selected.operationId, fingerprint: selected.fingerprint });
      } catch (failure) {
        cancelTicket(selected.id);
        if (mounted.current && scope === scopeVersion.current) { updatePreview(null); await load(); }
        throw failure;
      }
      if (!mounted.current || scope !== scopeVersion.current) return;
      updatePreview(null);
      let refreshFailed = false;
      try { await refresh(); } catch { refreshFailed = true; }
      if (!mounted.current || scope !== scopeVersion.current) return;
      const loaded = await load();
      if (!loaded || !mounted.current || scope !== scopeVersion.current) return;
      if (refreshFailed) setError('本次操作已完成，本机列表暂时无法刷新，请稍后重试。');
      setToast(result.reused ? "上次操作已处理，请核对当前阅读进度。"
        : selected.action === 'save' ? '阅读进度已保存到账号。' : selected.action === 'adopt' ? '已采用账号阅读进度，请核对本机记录。' : '账号阅读进度副本已删除，本机记录仍保留。');
    });
  }
  function reconcile(retry: boolean) {
    const pending = overview?.pending;
    if (!pending || blocked.current || (retry && !retryConfirmed)) return;
    const scope = scopeVersion.current;
    void exclusive('reconcile', async () => {
      try {
        const result = await request<{ status: string }>('/reconcile', 'POST', {
          operationId: pending.operationId, retry, ...(retry ? { confirmOriginalRequest: true } : {}),
        });
        if (!mounted.current || scope !== scopeVersion.current) return;
        if (result.status !== 'UNKNOWN') {
          const old = previewRef.current;
          if (old) { updatePreview(null); cancelTicket(old.id); }
        }
        const loaded = await load();
        if (loaded && mounted.current && scope === scopeVersion.current) {
          if (result.status === 'UNKNOWN') setMessage("尚未查到上次操作结果，上次操作继续保留。请核对后决定是否重试。");
          else setToast('原阅读进度请求已核对完成。');
        }
      } catch (failure) {
        if (mounted.current && scope === scopeVersion.current) await load();
        throw failure;
      }
    });
  }

  const controlsDisabled = !!busy || workspaceBusy || loading || loadFailed;
  return <section className="panel cloud-reading" aria-labelledby="cloud-reading-heading">
    <div className="section-title"><h2 id="cloud-reading-heading">云端阅读进度</h2>
      <button className="text-button" type="button" disabled={!!busy || workspaceBusy || !enabled}
        onClick={() => void exclusive('refresh', async () => { await releasePreview(); await load(); })}><RefreshCw size={14} />刷新账号进度</button>
    </div>
    <p className="cloud-reading-description">按需保存、采用或删除阅读进度副本。仅发送进度标记和目录、教材版本标识，教材正文和笔记正文留在本机。</p>
    <p className="cloud-reading-description">每份最多 10000 条，编码后不超过 256 KiB，两项上限同时生效。</p>
    {!enabled ? <p>当前账号服务尚未开放阅读进度副本。</p> : <>
      {loading && <p role="status">正在读取账号阅读进度…</p>}
      {overview && <>
        <p className="cloud-reading-state">{overview.state.document
          ? `账号已保存阅读进度 · ${overview.state.document.records.length} 条 · 版本 ${overview.state.revision}`
          : overview.state.deleted ? `账号阅读进度副本已删除 · 版本 ${overview.state.revision}` : '账号中尚未保存阅读进度'}</p>
        {overview.localError && <p className="account-error" role="alert">{overview.localError}</p>}
        <ExcludedInfo items={(preview?.metadata ?? overview.metadata).excluded} />
        <div className="button-row">
          <button className="secondary" type="button" disabled={controlsDisabled || !overview.local || !!overview.pending} onClick={() => prepare('save')}><CloudUpload size={15} />预览保存进度</button>
          <button className="secondary" type="button" disabled={controlsDisabled || !overview.local || !overview.state.document || !!overview.pending} onClick={() => prepare('adopt')}><CloudDownload size={15} />预览采用账号进度</button>
          <button className="text-button danger" type="button" disabled={controlsDisabled || !overview.state.document || !!overview.pending} onClick={() => prepare('delete')}><Trash2 size={15} />删除账号副本</button>
        </div>
      </>}
      {overview?.pending && <div className="cloud-reading-preview">
        <h3>原阅读进度请求待核对</h3>
        <p>原动作是{overview.pending.kind === 'save' ? '保存进度到账号' : '删除账号进度副本'} · 账号版本 {overview.pending.expectedRevision}</p>
        <p>服务来源 {overview.origin}</p>
        <details><summary>查看上次操作标识</summary><code>{overview.pending.operationId}</code></details>
        {overview.pending.kind === 'save' ? <SavedRequest key={overview.pending.operationId} document={overview.pending.document} catalog={overview.metadata.catalog} />
          : <p>上次操作仅删除账号副本，本机阅读进度和笔记继续保留。</p>}
        {message && <p role="status">{message}</p>}
        <div className="button-row"><button className="secondary" type="button" disabled={controlsDisabled} onClick={() => reconcile(false)}>查看上次操作结果</button></div>
        <label className="cloud-reading-retry"><input type="checkbox" checked={retryConfirmed} disabled={controlsDisabled} onChange={event => setRetryConfirmed(event.target.checked)} />
          我已核对上述上次操作，确认按原内容重试</label>
        <button className="primary" type="button" disabled={controlsDisabled || !retryConfirmed} onClick={() => reconcile(true)}>确认重试上次操作</button>
      </div>}
      {preview && !overview?.pending && <div className="cloud-reading-preview">
        <h3>确认{actionText[preview.action]}</h3>
        <p>{preview.origin} · 账号进度版本 {preview.cloudRevision}</p>
        {analysis ? <PreviewDetails key={preview.id} preview={preview} analysis={analysis} />
          : <p className="account-error" role="alert">阅读进度信息无法完整对比，请重新预览。</p>}
        {expired && <p className="cloud-reading-impact" role="alert">本次预览已过期，请重新预览。</p>}
        <div className="button-row">
          <button className="primary" type="button" disabled={controlsDisabled || !canConfirm} onClick={confirm}>{busy === 'confirm' ? '正在处理…' : '确认' + actionText[preview.action]}</button>
          <button className="text-button" type="button" disabled={!!busy || workspaceBusy} onClick={() => void exclusive('cancel', releasePreview)}>取消本次预览</button>
          <button className="text-button" type="button" disabled={controlsDisabled} onClick={() => prepare(preview.action)}>重新预览</button>
        </div>
      </div>}
    </>}
    {error && <p className="account-error" role="alert">{error}</p>}
  </section>;
}
