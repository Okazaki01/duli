import { useEffect, useMemo, useRef, useState } from 'react';
import { CloudDownload, CloudUpload, RefreshCw, Trash2 } from 'lucide-react';
import type { AccountHistoryDocument } from '../../../../packages/contracts/src/learning-history';
import type { CloudDocumentAction } from '../../shared/cloud-document';
import { historyDifference, type HistoryMetadata, type HistoryOverview, type HistoryPreview } from '../../shared/history-difference';
import { api, ApiError, useWorkspace } from '../workspace';
import './cloud-history.css';

const endpoint = '/account/learning-history';
const PAGE_SIZE = 100;
const actionText = { save: '保存学习记录到账号', adopt: '采用账号学习记录', delete: '删除账号学习记录副本' };
type Category = 'attempts' | 'drafts' | 'exams' | 'operations' | 'legacyAttempts';
const categoryText: Record<Category, string> = { attempts: '作答', drafts: '草稿', exams: '已交卷模考', operations: "原操作结果",legacyAttempts:'旧演示题选择' };
const categories: Category[] = ['attempts', 'drafts', 'exams', 'operations','legacyAttempts'];

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const same = (left: unknown, right: unknown) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const validMetadata = (metadata: HistoryMetadata | undefined): metadata is HistoryMetadata => !!metadata && Array.isArray(metadata.questions) && Array.isArray(metadata.excluded) && Array.isArray(metadata.activeExams);
const validDocument = (document: AccountHistoryDocument | null | undefined): document is AccountHistoryDocument => !!document && categories.every(key => Array.isArray(document[key]));

function analyze(preview: HistoryPreview) {
  if (!validMetadata(preview.metadata) || preview.local === undefined || preview.remote === undefined ||
    (preview.action !== 'delete' && !validDocument(preview.document)) ||
    (preview.local !== null && !validDocument(preview.local)) || (preview.remote !== null && !validDocument(preview.remote))) return null;
  if (preview.action !== 'adopt') return { conflicts: [] as string[], changes: [] as { kind: string; id: string; fields: string[] }[], versionMismatch: false };
  if (!validDocument(preview.local) || !validDocument(preview.document)) return null;
  const local = preview.local, cloud = preview.document;
  const difference = historyDifference(local, cloud, preview.metadata);
  const conflicts = new Set(difference.conflicts);
  const localAttemptOps = new Map(local.attempts.map(item => [item.operationId, item.id]));
  const localExamOps = new Map(local.exams.map(item => [item.operationId, item.id]));
  for (const item of cloud.attempts) if (localAttemptOps.has(item.operationId) && localAttemptOps.get(item.operationId) !== item.id) conflicts.add(item.id);
  const oldExams = new Map(local.exams.map(item => [item.id, item]));
  for (const item of cloud.exams) {
    const old = oldExams.get(item.id);
    if (localExamOps.has(item.operationId) && localExamOps.get(item.operationId) !== item.id) conflicts.add(item.id);
    if (old) {
      const { status: _oldStatus, ...oldFacts } = old;
      const { status: _newStatus, ...newFacts } = item;
      if (!same(oldFacts, newFacts)) conflicts.add(item.id);
    }
  }
  const oldOperations = new Map(local.operations.map(item => [item.id, item]));
  for (const item of cloud.operations) if (oldOperations.has(item.id) && !same(oldOperations.get(item.id), item)) conflicts.add(item.id);
  return { conflicts: [...conflicts], changes: difference.changes,
    versionMismatch: local.contentVersion !== cloud.contentVersion || local.gradingVersion !== cloud.gradingVersion };
}

function Pager({ page, pages, setPage, label }: { page: number; pages: number; setPage: (value: number) => void; label: string }) {
  if (pages <= 1) return null;
  return <div className="cloud-history-pager" aria-label={label + '分页'}>
    <button type="button" className="text-button" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
    <span>第 {page} 页 / 共 {pages} 页 · 每页最多 100 条</span>
    <button type="button" className="text-button" disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页</button>
  </div>;
}

function DocumentRows({ document, label, metadata }: { document: AccountHistoryDocument; label: string; metadata: HistoryMetadata }) {
  const [category, setCategory] = useState<Category>('attempts');
  const [page, setPage] = useState(1);
  const names = useMemo(() => new Map(metadata.questions.map(item => [item.version + '/' + item.id, item.title])), [metadata.questions]);
  const rows = document[category];
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE)), current = Math.min(page, pages);
  return <div className="cloud-history-document">
    <p>{label} · 内容版本 {document.contentVersion} · 评分版本 {document.gradingVersion}</p>
    <div className="cloud-history-filters" aria-label={label + '分类'}>
      {categories.map(key => <button key={key} type="button" className="text-button" aria-pressed={key === category}
        onClick={() => { setCategory(key); setPage(1); }}>{categoryText[key]} {document[key].length}</button>)}
    </div>
    {!rows.length ? <p>此分类没有记录。</p> : <>
      <ul className="cloud-history-records" aria-label={label + categoryText[category]}>
        {rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE).map(item => {
          const title = 'question' in item ? names.get(item.question.version + '/' + item.question.id) ?? item.question.id
            : 'title' in item ? item.title : "原操作结果";
          return <li key={item.id}>
            <strong>{title}</strong><span className="cloud-history-id">{item.id}</span>
            <details><summary>{category === 'operations' ? "展开上次操作和操作结果" : '展开完整记录与自有文本'}</summary>
              {'requestJson' in item ? <>
                <dl><div><dt>请求 SHA-256</dt><dd><code>{item.requestHash}</code></dd></div>
                  <div><dt>操作结果</dt><dd><pre>{JSON.stringify(item.result, null, 2)}</pre></dd></div></dl>
                <p>上次操作全文</p><pre>{item.requestJson}</pre>
              </> : <><p>完整记录包括题目引用、答案及适用的自评和复习安排</p><pre>{JSON.stringify(item, null, 2)}</pre></>}
            </details>
          </li>;
        })}
      </ul>
      <Pager label={label + categoryText[category]} page={current} pages={pages} setPage={setPage} />
    </>}
  </div>;
}

function MetadataLists({ metadata }: { metadata: HistoryMetadata }) {
  const [excludedPage, setExcludedPage] = useState(1), [examPage, setExamPage] = useState(1);
  const excludedPages = Math.max(1, Math.ceil(metadata.excluded.length / PAGE_SIZE));
  const examPages = Math.max(1, Math.ceil(metadata.activeExams.length / PAGE_SIZE));
  const ep = Math.min(excludedPage, excludedPages), ap = Math.min(examPage, examPages);
  return <div className="cloud-history-metadata">
    {metadata.legacyNotice&&<p>{metadata.legacyNotice}</p>}
    <p>本机排除项 {metadata.excluded.length} 条 · 进行中模考 {metadata.activeExams.length} 场</p>
    <p>排除项未进入本次副本，仍留在本机。进行中模考不会随本包接续。</p>
    {metadata.excluded.length > 0 && <details><summary>查看本机排除项及原因</summary><ul>
      {metadata.excluded.slice((ep - 1) * PAGE_SIZE, ep * PAGE_SIZE).map((item, index) => <li key={index}><span>{item.reason}</span><code>{item.id}</code></li>)}
    </ul><Pager label="排除项" page={ep} pages={excludedPages} setPage={setExcludedPage} /></details>}
    {metadata.activeExams.length > 0 && <details><summary>查看进行中模考</summary><ul>
      {metadata.activeExams.slice((ap - 1) * PAGE_SIZE, ap * PAGE_SIZE).map(item => <li key={item.id}><strong>{item.title}</strong><span>截止 {item.deadline}</span><code>{item.id}</code></li>)}
    </ul><Pager label="进行中模考" page={ap} pages={examPages} setPage={setExamPage} /></details>}
  </div>;
}

function Changes({ changes, conflicts }: { changes: { kind: string; id: string; fields: string[] }[]; conflicts: string[] }) {
  const [page, setPage] = useState(1), [conflictPage, setConflictPage] = useState(1);
  const pages = Math.max(1, Math.ceil(changes.length / PAGE_SIZE)), current = Math.min(page, pages);
  const conflictPages = Math.max(1, Math.ceil(conflicts.length / PAGE_SIZE)), currentConflict = Math.min(conflictPage, conflictPages);
  const cleared = changes.filter(item => item.fields.includes('清除本机自评')).length;
  return <>
    {cleared > 0 && <p className="cloud-history-warning" role="alert">有 {cleared} 条本机自评将被清除，请逐项核对后再决定。</p>}
    {conflicts.length > 0 && <div className="cloud-history-warning" role="alert"><p>有 {conflicts.length} 条记录存在来源、题目版本或校验值不符，或不可变事实冲突，整批采用已停用。</p>
      <details><summary>查看冲突标识</summary><ul>{conflicts.slice((currentConflict - 1) * PAGE_SIZE, currentConflict * PAGE_SIZE).map(id => <li key={id}><code>{id}</code></li>)}</ul>
        <Pager label="冲突记录" page={currentConflict} pages={conflictPages} setPage={setConflictPage} /></details></div>}
    {changes.length > 0 && <details><summary>查看 {changes.length} 项采用变化</summary><ul className="cloud-history-changes">
      {changes.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE).map(item => <li key={item.kind + item.id}>
        <strong>{item.kind} · {item.fields.join('、')}</strong><code>{item.id}</code>
      </li>)}
    </ul><Pager label="采用变化" page={current} pages={pages} setPage={setPage} /></details>}
  </>;
}

export default function CloudHistoryPanel({ accountId, origin, enabled }: { accountId: string; origin: string; enabled: boolean }) {
  const { refresh, beginMutation, endMutation, setToast, workspaceBusy } = useWorkspace();
  const [consent, setConsent] = useState(false), [overview, setOverview] = useState<HistoryOverview | null>(null);
  const [preview, setPreview] = useState<HistoryPreview | null>(null), [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false), [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [message, setMessage] = useState(''), [expired, setExpired] = useState(false), [retryConfirmed, setRetryConfirmed] = useState(false);
  const [retireAvailable, setRetireAvailable] = useState(false), [retireConfirmed, setRetireConfirmed] = useState(false);
  const generation = useRef(0), scopeVersion = useRef(0), locked = useRef(false), mounted = useRef(false), blocked = useRef(true);
  const previewRef = useRef<HistoryPreview | null>(null), consentRef = useRef(false);
  const request = <T,>(path: string, method = 'GET', body?: unknown) => api<T>(endpoint + path, method, body, undefined, false, accountId);
  function updatePreview(value: HistoryPreview | null) { previewRef.current = value; setPreview(value); }
  function cancelTicket(id: string) { void request('/cancel-preview', 'POST', { id }).catch(() => {}); }
  async function load() {
    if (!consentRef.current) return false;
    const ticket = ++generation.current;
    blocked.current = true;
    if (mounted.current) setLoading(true);
    try {
      const next = await request<HistoryOverview>('');
      if (next.accountId !== accountId || next.origin !== origin || !validMetadata(next.metadata) ||
        (next.local !== null && !validDocument(next.local)) || (next.state.document !== null && !validDocument(next.state.document)))
        throw new Error('账号来源或学习记录信息不完整，请重新连接后刷新。');
      if (!mounted.current || ticket !== generation.current || !consentRef.current) return false;
      const old = previewRef.current;
      if (old && (old.origin !== next.origin || !!next.pending)) { updatePreview(null); cancelTicket(old.id); }
      setOverview(next); setLoadFailed(false); setError(''); blocked.current = false;
      return true;
    } catch (failure) {
      if (mounted.current && ticket === generation.current) { setLoadFailed(true); setError((failure as Error).message || '学习记录暂时无法读取。'); }
      return false;
    } finally { if (mounted.current && ticket === generation.current) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true; scopeVersion.current++;
    const invalidate = () => {
      scopeVersion.current++; generation.current++; blocked.current = true; consentRef.current = false;
      const old = previewRef.current; if (old) { updatePreview(null); cancelTicket(old.id); }
      setConsent(false); setOverview(null); setLoading(false); setLoadFailed(false); setMessage('');
      setError('账号登录或服务来源已变化，请重新确认后读取。');
    };
    window.addEventListener('duli-account-changed', invalidate);
    return () => {
      window.removeEventListener('duli-account-changed', invalidate); mounted.current = false; blocked.current = true;
      scopeVersion.current++; generation.current++; consentRef.current = false;
      const old = previewRef.current; previewRef.current = null; if (old) cancelTicket(old.id);
    };
  }, [accountId, origin, enabled]);
  useEffect(() => { setRetryConfirmed(false); setRetireAvailable(false); setRetireConfirmed(false); }, [overview?.pending?.operationId]);
  useEffect(() => {
    if (!preview) { setExpired(false); return; }
    const delay = Date.parse(preview.expiresAt) - Date.now();
    if (!Number.isFinite(delay) || delay <= 0) { setExpired(true); return; }
    setExpired(false); const timer = window.setTimeout(() => setExpired(true), delay);
    return () => window.clearTimeout(timer);
  }, [preview?.id, preview?.expiresAt]);
  function setTransferConsent(value: boolean) {
    consentRef.current = value; setConsent(value);
    if (value) { setError(''); void load(); return; }
    generation.current++; scopeVersion.current++; blocked.current = true; setLoading(false); setOverview(null); setMessage(''); setError('');
    const old = previewRef.current; if (old) { updatePreview(null); cancelTicket(old.id); }
  }
  async function exclusive(name: string, work: () => Promise<void>) {
    if (locked.current || !beginMutation()) return;
    const scope = scopeVersion.current; locked.current = true; setBusy(name); setError(''); setMessage('');
    try { await work(); } catch (failure) {
      if (mounted.current && scope === scopeVersion.current) setError((failure as Error).message || '操作失败，请重试。');
    } finally { locked.current = false; if (mounted.current) setBusy(''); endMutation(); }
  }
  async function releasePreview() {
    const old = previewRef.current; if (!old) return;
    await request('/cancel-preview', 'POST', { id: old.id });
    if (mounted.current && previewRef.current?.id === old.id) updatePreview(null);
  }
  function prepare(action: CloudDocumentAction) {
    if (blocked.current || !overview || !consentRef.current) return;
    void exclusive(action, async () => {
      await releasePreview();
      const ticket = generation.current, scope = scopeVersion.current;
      if (blocked.current) return;
      const next = await request<HistoryPreview>('/preview', 'POST', { action });
      if (!mounted.current || ticket !== generation.current || scope !== scopeVersion.current || blocked.current) { cancelTicket(next.id); return; }
      if (next.accountId !== accountId || next.origin !== origin || !analyze(next)) { cancelTicket(next.id); throw new Error('账号来源或学习记录信息已变化，请刷新后重新预览。'); }
      updatePreview(next);
    });
  }
  const analysis = useMemo(() => preview ? analyze(preview) : null, [preview]);
  const canConfirm = !!preview && !!analysis && !!overview && consent && !blocked.current && !loading && !loadFailed &&
    preview.accountId === accountId && preview.origin === origin && !overview.pending && !expired &&
    Number.isFinite(Date.parse(preview.expiresAt)) && Date.parse(preview.expiresAt) > Date.now() &&
    (preview.action !== 'adopt' || (!analysis.versionMismatch && analysis.conflicts.length === 0));
  function confirm() {
    if (!preview || !canConfirm || blocked.current || Date.parse(preview.expiresAt) <= Date.now()) return;
    const selected = preview, scope = scopeVersion.current;
    void exclusive('confirm', async () => {
      let result: { reused?: boolean };
      try { result = await request('/confirm', 'POST', { id: selected.id, operationId: selected.operationId, fingerprint: selected.fingerprint }); }
      catch (failure) { cancelTicket(selected.id); if (mounted.current && scope === scopeVersion.current) { updatePreview(null); await load(); } throw failure; }
      if (!mounted.current || scope !== scopeVersion.current) return;
      updatePreview(null); let refreshFailed = false;
      try { await refresh(); } catch { refreshFailed = true; }
      if (!mounted.current || scope !== scopeVersion.current) return;
      const loaded = await load();
      if (!loaded || !mounted.current || scope !== scopeVersion.current) return;
      if (refreshFailed) setError('操作已完成，本机列表暂时无法刷新，请稍后重试。');
      setToast(result.reused ? "上次操作已处理，请核对当前学习记录。" : selected.action === 'save' ? '学习记录已保存到账号。'
        : selected.action === 'adopt' ? '已采用账号学习记录，请核对本机记录。' : '账号学习记录副本已删除，本机记录仍保留。');
    });
  }
  function reconcile(retry: boolean) {
    const pending = overview?.pending; if (!pending || blocked.current || (retry && !retryConfirmed)) return;
    const scope = scopeVersion.current;
    void exclusive('reconcile', async () => {
      try {
        const result = await request<{ status: string }>('/reconcile', 'POST', { operationId: pending.operationId, retry, ...(retry ? { confirmOriginalRequest: true } : {}) });
        if (!mounted.current || scope !== scopeVersion.current) return;
        const loaded = await load();
        if (loaded && mounted.current && scope === scopeVersion.current) {
          if (result.status === 'UNKNOWN') setMessage("尚未查到上次操作结果，上次操作继续保留。请核对后决定是否重试。");
          else setToast('原学习记录请求已核对完成。');
        }
      } catch (failure) {
        if (mounted.current && scope === scopeVersion.current) {
          if (failure instanceof ApiError && failure.code === 'HISTORY_RECOVERY_GENERATION_CHANGED') setRetireAvailable(true);
          await load();
        }
        throw failure;
      }
    });
  }
  function retire() {
    const pending = overview?.pending; if (!pending || blocked.current || !retireConfirmed || !retireAvailable) return;
    const scope = scopeVersion.current;
    void exclusive('retire', async () => {
      const result = await api<{ status: string; operationId: string }>('/account/recovery/retire', 'POST',
        { domain: 'history', operationId: pending.operationId, confirmUnknown: true }, undefined, false, accountId);
      if (!mounted.current || scope !== scopeVersion.current) return;
      if (result.status !== 'UNKNOWN_ARCHIVED' || result.operationId !== pending.operationId) throw new Error("隔离操作结果不匹配，请继续核对上次操作。");
      window.dispatchEvent(new CustomEvent('duli-recovery-retired', { detail: { domain: 'history', operationId: result.operationId } }));
      const loaded = await load();
      if (loaded && mounted.current && scope === scopeVersion.current) setMessage('旧代次请求已隔离归档，结果仍为未知，原文保留在本机。');
    });
  }
  const disabled = !!busy || workspaceBusy || loading || loadFailed;
  return <section className="panel cloud-history" aria-labelledby="cloud-history-heading">
    <div className="section-title"><h2 id="cloud-history-heading">云端学习记录</h2>
      <button className="text-button" type="button" disabled={!!busy || workspaceBusy || !enabled || !consent}
        onClick={() => void exclusive('refresh', async () => { await releasePreview(); await load(); })}><RefreshCw size={14} />刷新学习记录</button>
    </div>
    <p>按需保存、采用或删除学习记录副本。副本包含题目版本与校验值、用户答案、自评、复习安排、草稿、已交卷模考及原操作结果，不含题面和客观题判分结果。</p>
    <p>本机未列入账号副本的记录继续保留。进行中模考和结果未知的其他请求不随本包接续。</p>
    {!enabled ? <p>当前账号服务尚未开放学习记录副本。</p> : <>
      <label className="cloud-history-consent"><input type="checkbox" checked={consent} disabled={!!busy || workspaceBusy}
        onChange={event => setTransferConsent(event.target.checked)} />我同意为读取、预览和本次交换传输上述自有文本与记录。</label>
      {loading && <p role="status">正在读取账号学习记录…</p>}
      {overview && <>
        <p>{overview.state.document ? `账号已保存学习记录 · 版本 ${overview.state.revision}`
          : overview.state.deleted ? `账号学习记录副本已删除 · 版本 ${overview.state.revision}` : '账号中尚未保存学习记录'}</p>
        {overview.localError && <p className="account-error" role="alert">{overview.localError}</p>}
        <MetadataLists metadata={preview?.metadata ?? overview.metadata} />
        <div className="button-row">
          <button className="secondary" type="button" disabled={disabled || !overview.local || !!overview.pending} onClick={() => prepare('save')}><CloudUpload size={15} />预览保存记录</button>
          <button className="secondary" type="button" disabled={disabled || !overview.local || !overview.state.document || !!overview.pending} onClick={() => prepare('adopt')}><CloudDownload size={15} />预览采用账号记录</button>
          <button className="text-button danger" type="button" disabled={disabled || !overview.state.document || !!overview.pending} onClick={() => prepare('delete')}><Trash2 size={15} />删除账号副本</button>
        </div>
      </>}
      {overview?.pending && <div className="cloud-history-box">
        <h3>原学习记录请求待核对</h3><p>原动作 {overview.pending.kind === 'save' ? '保存学习记录到账号' : '删除账号学习记录副本'} · 账号版本 {overview.pending.expectedRevision}</p>
        <dl><div><dt>服务来源</dt><dd>{overview.origin}</dd></div><div><dt>账号标识</dt><dd><code>{accountId}</code></dd></div>
          <div><dt>操作标识</dt><dd><code>{overview.pending.operationId}</code></dd></div></dl>
        {overview.pending.kind === 'save' ? <DocumentRows key={overview.pending.operationId} document={overview.pending.document} label="原保存请求" metadata={overview.metadata} />
          : <p>上次操作删除账号副本，本机学习记录继续保留。</p>}
        {message && <p role="status">{message}</p>}
        <button className="secondary" type="button" disabled={disabled} onClick={() => reconcile(false)}>查看上次操作结果</button>
        <label className="cloud-history-consent"><input type="checkbox" checked={retryConfirmed} disabled={disabled} onChange={event => setRetryConfirmed(event.target.checked)} />我已核对原账号和上次操作，确认按原内容重试。</label>
        <button className="primary" type="button" disabled={disabled || !retryConfirmed} onClick={() => reconcile(true)}>确认重试上次操作</button>
        {retireAvailable && <div className="cloud-history-recovery">
          <p className="cloud-history-warning">服务恢复标记已变化，旧请求不能重发。隔离只适用于新服务恢复标记，不能证明旧请求未执行，上次操作全文将以未知状态保留在本机。</p>
          <label className="cloud-history-consent"><input type="checkbox" checked={retireConfirmed} disabled={disabled} onChange={event => setRetireConfirmed(event.target.checked)} />我已核对原账号和上次操作，同意隔离旧代次请求并保留未知结果。</label>
          <button className="secondary" type="button" disabled={disabled || !retireConfirmed} onClick={retire}>已核对并隔离旧代次请求</button>
        </div>}
      </div>}
      {preview && !overview?.pending && <div className="cloud-history-box">
        <h3>确认{actionText[preview.action]}</h3><p>{preview.origin} · 账号记录版本 {preview.cloudRevision}</p>
        {preview.action === 'save' && <p>将本机有效记录保存到账号并整份替换原账号副本，请核对两份记录。</p>}
        {preview.action === 'adopt' && <p>账号列出的记录将合并到本机，未列出的本机记录保留。同一作答的自评与复习安排以及草稿采用云端内容。</p>}
        {preview.action === 'delete' && <p>将删除账号学习记录副本，本机记录保留。</p>}
        {analysis && preview.action === 'adopt' && <>
          {analysis.versionMismatch && <p className="cloud-history-warning" role="alert">内容或评分版本不匹配，整批采用已停用。</p>}
          <Changes changes={analysis.changes} conflicts={analysis.conflicts} />
        </>}
        {preview.document && <DocumentRows key={preview.id + '-target'} document={preview.document} label={preview.action === 'save' ? '将保存的本机记录' : '将采用的账号记录'} metadata={preview.metadata} />}
        {preview.action === 'adopt' && preview.local && <details><summary>查看采用前的本机记录</summary><DocumentRows document={preview.local} label="采用前本机记录" metadata={preview.metadata} /></details>}
        {preview.action !== 'adopt' && preview.remote && <details><summary>查看原账号副本</summary><DocumentRows document={preview.remote} label="原账号副本" metadata={preview.metadata} /></details>}
        {expired && <p className="cloud-history-warning" role="alert">本次预览已过期，请重新预览。</p>}
        <div className="button-row">
          <button className="primary" type="button" disabled={disabled || !canConfirm} onClick={confirm}>{busy === 'confirm' ? '正在处理…' : '确认' + actionText[preview.action]}</button>
          <button className="text-button" type="button" disabled={!!busy || workspaceBusy} onClick={() => void exclusive('cancel', releasePreview)}>取消本次预览</button>
          <button className="text-button" type="button" disabled={disabled} onClick={() => prepare(preview.action)}>重新预览</button>
        </div>
      </div>}
      {!overview?.pending && message && <p role="status">{message}</p>}
    </>}
    {error && <p className="account-error" role="alert">{error}</p>}
  </section>;
}
