import { useEffect, useMemo, useRef, useState } from 'react';
import { CloudDownload, CloudUpload, RefreshCw, Trash2 } from 'lucide-react';
import type { AccountPlanDocument, PlanTask } from '../../../../packages/contracts/src/learning-plan';
import type { CloudDocumentAction, CloudDocumentOverview, CloudDocumentPreview } from '../../shared/cloud-document';
import { planDifference, planSubjectLabel, type PlanChange } from '../../shared/plan-difference';
import { api, useWorkspace } from '../workspace';
import './cloud-plan.css';

type Overview = CloudDocumentOverview<AccountPlanDocument>;
type Preview = CloudDocumentPreview<AccountPlanDocument>;
type View = 'target' | 'added' | 'changed' | 'removed' | 'completion' | 'completed-removed' | 'reopened';
type DisplayRow = { id: string; before?: PlanTask; after?: PlanTask };
const endpoint = '/account/learning-plan';
const actionText = { save: '保存到账号', adopt: '采用到本机', delete: '删除账号计划' };
const PAGE_SIZE = 100;

function Pager({ page, pages, onChange, label }: { page: number; pages: number; onChange: (page: number) => void; label: string }) {
  if (pages <= 1) return null;
  return <div className="cloud-plan-pager" aria-label={label + '分页'}>
    <button type="button" className="text-button" disabled={page <= 1} onClick={() => onChange(page - 1)}>上一页</button>
    <label>第 <input key={page} type="number" min={1} max={pages} defaultValue={page} aria-label={label + '页码'}
      onBlur={event => {
        const requested = Number(event.currentTarget.value);
        if (!Number.isInteger(requested)) { event.currentTarget.value = String(page); return; }
        const target = Math.max(1, Math.min(pages, requested));
        event.currentTarget.value = String(target);
        onChange(target);
      }}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} /> 页 / 共 {pages} 页</label>
    <button type="button" className="text-button" disabled={page >= pages} onClick={() => onChange(page + 1)}>下一页</button>
  </div>;
}

function TaskDetails({ task, label }: { task: PlanTask; label?: string }) {
  return <div className="cloud-plan-task-details">
    {label && <span className="cloud-plan-task-label">{label}</span>}
    <strong>{task.title}</strong>
    <p>{planSubjectLabel(task.subject)} · {task.dueDate} · {task.minutes}分钟 · {task.done ? '已完成' : '未完成'}</p>
    <details><summary>查看项目标识</summary><code>{task.id}</code></details>
  </div>;
}

function TaskRows({ rows, label, beforeLabel = '原计划', afterLabel = '目标计划' }: {
  rows: DisplayRow[]; label: string; beforeLabel?: string; afterLabel?: string;
}) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const visible = rows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  if (!rows.length) return <p className="cloud-plan-empty">此分类没有计划项目。</p>;
  return <>
    <ul className="cloud-plan-tasks" aria-label={label}>
      {visible.map(row => <li key={row.id}>
        {row.before && <TaskDetails task={row.before} label={row.after ? beforeLabel : undefined} />}
        {row.after && <TaskDetails task={row.after} label={row.before ? afterLabel : undefined} />}
      </li>)}
    </ul>
    <Pager label={label} page={currentPage} pages={pages} onChange={setPage} />
  </>;
}

function rowsOfTasks(tasks: PlanTask[]): DisplayRow[] {
  return orderRows(tasks.map(task => ({ id: task.id, after: task })));
}
function rowsOfChanges(changes: PlanChange[]): DisplayRow[] {
  return orderRows(changes.map(item => ({ id: item.before.id, before: item.before, after: item.after })));
}
function orderRows(rows: DisplayRow[]) {
  return rows.sort((left, right) => {
    const first = left.after ?? left.before!;
    const second = right.after ?? right.before!;
    return first.dueDate.localeCompare(second.dueDate) || first.title.localeCompare(second.title) || first.id.localeCompare(second.id);
  });
}

function PreviewDetails({ preview }: { preview: Preview }) {
  const [view, setView] = useState<View>(preview.action === 'delete' ? 'removed' : 'target');
  const source = preview.action === 'adopt' ? preview.local : preview.remote;
  const completeComparison = source !== undefined && (preview.action === 'save' || source !== null);
  const target = preview.action === 'delete' ? null : preview.document;
  const comparable = completeComparison && (preview.action === 'delete' || target !== null);
  const difference = useMemo(() => comparable ? planDifference(source?.tasks ?? [], target?.tasks ?? []) : null,
    [comparable, source, target]);
  const rows = useMemo(() => {
    if (!difference) return [];
    switch (view) {
      case 'added': return rowsOfTasks(difference.added);
      case 'changed': return rowsOfChanges(difference.changed);
      case 'removed': return orderRows(difference.removed.map(task => ({ id: task.id, before: task })));
      case 'completion': return rowsOfChanges(difference.completionChanged);
      case 'completed-removed': return orderRows(difference.completedRemoved.map(task => ({ id: task.id, before: task })));
      case 'reopened': return rowsOfChanges(difference.completedReopened);
      default: return rowsOfTasks(target?.tasks ?? []);
    }
  }, [difference, target, view]);
  const sourceLabel = preview.action === 'adopt' ? '本机原计划' : '账号原计划';
  const targetLabel = preview.action === 'adopt' ? '将采用的账号计划' : preview.action === 'delete' ? '删除后的账号副本' : '将保存的本机计划';
  if (!difference) return <p className="account-error" role="alert">计划信息暂时无法完整对比，请重新预览。</p>;

  return <>
    {preview.action === 'save' && <p>确认后，账号中的计划副本将由本机的 {target?.tasks.length ?? 0} 项整体替换。</p>}
    {preview.action === 'adopt' && <p className="cloud-plan-impact">确认后，本机当前 {source?.tasks.length ?? 0} 项将由账号的 {target?.tasks.length ?? 0} 项整体替换。</p>}
    {preview.action === 'delete' && <p>将删除账号副本中的 {source?.tasks.length ?? 0} 项，本机计划继续保留。</p>}
    <p className="cloud-plan-summary">{sourceLabel}变为{targetLabel}时，新增 {difference.added.length} 项，修改 {difference.changed.length} 项，移除 {difference.removed.length} 项。</p>
    {(difference.completedRemoved.length > 0 || difference.completionChanged.length > 0) &&
      <p className="cloud-plan-impact" role="status">其中已完成项被移除 {difference.completedRemoved.length} 项，完成状态变化 {difference.completionChanged.length} 项，已完成改为未完成 {difference.completedReopened.length} 项。</p>}
    <div className="cloud-plan-filters" aria-label="计划预览分类">
      {([
        ['target', '目标计划', target?.tasks.length ?? 0], ['added', '新增', difference.added.length],
        ['changed', '修改', difference.changed.length], ['removed', '移除', difference.removed.length],
        ['completion', '完成状态变化', difference.completionChanged.length],
      ] as const).map(([name, title, count]) => <button key={name} type="button" className="text-button"
        aria-pressed={view === name} onClick={() => setView(name)}>{title} {count}</button>)}
      {difference.completedRemoved.length > 0 && <button type="button" className="text-button"
        aria-pressed={view === 'completed-removed'} onClick={() => setView('completed-removed')}>已完成项移除 {difference.completedRemoved.length}</button>}
      {difference.completedReopened.length > 0 && <button type="button" className="text-button"
        aria-pressed={view === 'reopened'} onClick={() => setView('reopened')}>已完成改未完成 {difference.completedReopened.length}</button>}
    </div>
    <TaskRows key={view} rows={rows} label={view === 'target' ? '目标计划' : '计划差异'} beforeLabel={sourceLabel} afterLabel={targetLabel} />
  </>;
}

export default function CloudPlanPanel({ accountId, enabled }: { accountId: string; enabled: boolean }) {
  const { refresh, beginMutation, endMutation, setToast } = useWorkspace();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const locked = useRef(false);
  const mounted = useRef(false);
  const previewRef = useRef<Preview | null>(null);

  function updatePreview(value: Preview | null) {
    previewRef.current = value;
    setPreview(value);
  }
  async function load() {
    const ticket = ++generation.current;
    try {
      const next = await api<Overview>(endpoint);
      if (mounted.current && ticket === generation.current) setOverview(next);
      return true;
    } catch (failure) {
      if (mounted.current && ticket === generation.current) setError((failure as Error).message);
      return false;
    }
  }
  useEffect(() => {
    mounted.current = true;
    if (enabled) void load();
    return () => {
      mounted.current = false;
      generation.current++;
      const old = previewRef.current;
      previewRef.current = null;
      if (old) void api(endpoint + '/cancel-preview', 'POST', { id: old.id }).catch(() => {});
    };
  }, [accountId, enabled]);
  async function exclusive(name: string, work: () => Promise<void>) {
    if (locked.current || !beginMutation()) return;
    locked.current = true;
    setBusy(name);
    setError('');
    try { await work(); } catch (failure) { if (mounted.current) setError((failure as Error).message); }
    finally { locked.current = false; if (mounted.current) setBusy(''); endMutation(); }
  }
  async function releasePreview() {
    const previous = previewRef.current;
    if (!previous) return;
    await api(endpoint + '/cancel-preview', 'POST', { id: previous.id });
    if (mounted.current) updatePreview(null);
  }
  function prepare(action: CloudDocumentAction) {
    void exclusive(action, async () => {
      await releasePreview();
      const ticket = generation.current;
      const next = await api<Preview>(endpoint + '/preview', 'POST', { action });
      if (!mounted.current || ticket !== generation.current) {
        await api(endpoint + '/cancel-preview', 'POST', { id: next.id }).catch(() => {});
        return;
      }
      updatePreview(next);
    });
  }
  function confirm() {
    if (!preview) return;
    void exclusive('confirm', async () => {
      let result: { reused?: boolean };
      try {
        result = await api(endpoint + '/confirm', 'POST', { id: preview.id, operationId: preview.operationId, fingerprint: preview.fingerprint });
      } catch (failure) { await load(); throw failure; }
      const action = preview.action;
      updatePreview(null);
      try { await refresh(); } catch { setError('本次操作已完成，本机列表暂时无法刷新，请稍后重试。'); }
      const loaded = await load();
      if (!loaded || !mounted.current) return;
      setToast(result.reused ? "上次操作已处理，请核对当前账号计划。"
        : action === 'save' ? '学习计划已保存到账号。' : action === 'adopt' ? '已采用账号计划，请核对本机安排。' : '账号计划已删除，本机计划仍保留。');
    });
  }
  function reconcile(retry: boolean) {
    const pending = overview?.pending;
    if (!pending) return;
    void exclusive('reconcile', async () => {
      try {
        const result = await api<{ status: string }>(endpoint + '/reconcile', 'POST', {
          operationId: pending.operationId, retry, ...(retry ? { confirmOriginalRequest: true } : {}),
        });
        if (result.status !== 'UNKNOWN') {
          if (mounted.current) setOverview(current => current ? { ...current, pending: undefined } : current);
          const old = previewRef.current;
          if (old) await api(endpoint + '/cancel-preview', 'POST', { id: old.id }).catch(() => {});
          updatePreview(null);
        }
        const loaded = await load();
        if (loaded && mounted.current) setToast(result.status === 'UNKNOWN' ? "尚未取得操作结果，请核对上次操作后决定是否重试。" : '原计划请求已核对完成。');
      } catch (failure) { await load(); throw failure; }
    });
  }

  const comparisonReady = preview && (preview.action === 'adopt'
    ? preview.local !== null && preview.document !== null
    : preview.remote !== undefined && (preview.action === 'delete' ? preview.remote !== null : preview.document !== null));
  return <section className="panel cloud-plan" aria-labelledby="cloud-plan-heading">
    <div className="section-title"><h2 id="cloud-plan-heading">云端学习计划</h2>
      <button className="text-button" type="button" disabled={!!busy || !enabled} onClick={() => void exclusive('refresh', async () => { await load(); })}><RefreshCw size={14} />刷新账号计划</button>
    </div>
    <p className="cloud-plan-description">按需保存或采用整份计划，确认前可逐页核对新增、修改和移除的项目。每份最多10000项，编码后最多8MiB。</p>
    {!enabled ? <p>当前账号服务尚未开放学习计划。</p> : <>
      {overview && <>
        <p className="cloud-plan-state">{overview.state.document
          ? `账号已保存计划 · ${overview.state.document.tasks.length} 项 · 版本 ${overview.state.revision}`
          : overview.state.deleted ? `账号计划已删除 · 版本 ${overview.state.revision}` : '账号中尚未保存学习计划'}</p>
        {overview.localError && <p className="account-error">{overview.localError}</p>}
        <div className="button-row">
          <button className="secondary" type="button" disabled={!!busy || !overview.local || !!overview.pending} onClick={() => prepare('save')}><CloudUpload size={15} />预览保存计划到账号</button>
          <button className="secondary" type="button" disabled={!!busy || !overview.local || !overview.state.document || !!overview.pending} onClick={() => prepare('adopt')}><CloudDownload size={15} />预览采用账号计划</button>
          <button className="text-button danger" type="button" disabled={!!busy || !overview.state.document || !!overview.pending} onClick={() => prepare('delete')}><Trash2 size={15} />删除账号计划</button>
        </div>
      </>}
      {!overview && !error && <p role="status">正在读取账号计划…</p>}
      {overview?.pending && <div className="cloud-plan-preview">
        <h3>原计划请求待核对</h3>
        <p>原动作是{overview.pending.kind === 'save' ? '保存计划到账号' : '删除账号计划'}，基于账号版本 {overview.pending.expectedRevision}。</p>
        {overview.pending.kind === 'save' && <TaskRows key={overview.pending.operationId} rows={rowsOfTasks(overview.pending.document.tasks)} label="上次操作计划" />}
        {overview.pending.kind === 'delete' && <p>重试删除将删除账号计划，本机计划继续保留。</p>}
        <div className="button-row">
          <button className="secondary" type="button" disabled={!!busy} onClick={() => reconcile(false)}>查看上次操作结果</button>
          <button className="primary" type="button" disabled={!!busy} onClick={() => reconcile(true)}>确认重试上次操作</button>
        </div>
      </div>}
      {preview && !overview?.pending && <div className="cloud-plan-preview">
        <h3>确认{actionText[preview.action]}</h3>
        <p>{preview.origin} · 账号计划版本 {preview.cloudRevision}</p>
        <PreviewDetails key={preview.id} preview={preview} />
        <div className="button-row">
          <button className="primary" type="button" disabled={!!busy || !comparisonReady} onClick={confirm}>{busy === 'confirm' ? '正在处理…' : '确认' + actionText[preview.action]}</button>
          <button className="text-button" type="button" disabled={!!busy} onClick={() => void exclusive('cancel', releasePreview)}>取消本次预览</button>
          <button className="text-button" type="button" disabled={!!busy} onClick={() => prepare(preview.action)}>重新预览</button>
        </div>
      </div>}
    </>}
    {error && <p className="account-error" role="alert">{error}</p>}
  </section>;
}
