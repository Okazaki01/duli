import { useEffect, useMemo, useRef, useState } from 'react';
import type { FeedbackProposal } from '../../shared/feedback';
import type {
  DeliveryEvidence, DeliveryFacts, DeliveryOption, DeliveryPreview, DeliveryState, DeliveryView,
} from '../../shared/repair-delivery';
import { api, ApiError } from '../workspace';
import './repair-delivery.css';

type DeliveryAttempt = {
  path: string;
  body: Record<string, unknown>;
  label: string;
  kind: 'create' | 'adoption' | 'withdraw' | 'ack';
  uncertain: boolean;
};
type DeliverySession = {
  pending?: DeliveryAttempt;
  busy: boolean;
  listeners: Set<() => void>;
};

// A card can unmount while its request is still running. Keep its exact payload
// in page memory so returning to the card never generates a replacement ID.
const deliverySessions = new Map<string, DeliverySession>();
function sessionFor(scope: string) {
  let session = deliverySessions.get(scope);
  if (!session) {
    session = { busy: false, listeners: new Set() };
    deliverySessions.set(scope, session);
  }
  return session;
}
function publish(session: DeliverySession) {
  for (const listener of session.listeners) listener();
}
const date = (value?: string) => value && !Number.isNaN(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : '—';
const evidenceKey = (value: DeliveryEvidence) => JSON.stringify(value);
const evidenceLabel = (value: DeliveryEvidence) => value.kind === 'source' ? "AI 助手 源码候选与固定测试" : 'JSON 工作副本与固定断言';
const evidenceStatus: Record<DeliveryView['evidenceStatus'], string> = {
  current: '与当前记录一致', changed: '原记录已变化', unavailable: '暂时无法核对原记录',
};
const reasonMessages: Record<string, string> = {
  DELIVERY_VERIFICATION_REQUIRED: '请先完成这次测试，并记录当前反馈的人工通过验证。',
  DELIVERY_EVIDENCE_CHANGED: '源码、副本、测试或人工验证已变化，请重新核对。',
  DELIVERY_EVIDENCE_UNAVAILABLE: '原始证据暂时无法读取，请在原模块核对。',
  REPAIR_CHANGED: '工作副本或关联反馈已变化，请重新核对。',
  REPAIR_BUSY: '工作副本有未完成或结果未知的操作，请先核对。',
  REPAIR_FILE_UNSAFE: '工作副本暂时无法安全读取，请在原模块核对。',
  CODE_WORKSPACE_CHANGED: '源码副本或关联反馈已变化，请重新核对。',
  CODE_WORKSPACE_BUSY: '源码副本有未完成或结果未知的操作，请先核对。',
  CODE_WORKSPACE_FILE: '源码副本暂时无法安全读取，请在原模块核对。',
};
function explainReason(reason: string) {
  return reasonMessages[reason] ?? (/^[A-Z_0-9]+$/.test(reason) ? '原记录暂时不可用，请在原模块核对。' : reason);
}

/** Read only when this surface is open and the app is visible. */
export function useDeliveryState(proposalId: string | undefined, open: boolean) {
  const [state, setState] = useState<DeliveryState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const alive = useRef(false);
  const key = useRef(proposalId);
  key.current = proposalId;

  async function refresh() {
    const request = ++sequence.current;
    const expected = proposalId;
    if (alive.current) setLoading(true);
    try {
      const query = expected ? '?proposalId=' + encodeURIComponent(expected) : '';
      const next = await api<DeliveryState>('/repair-deliveries/state' + query, 'GET', undefined, AbortSignal.timeout(15000), true);
      if (!alive.current || request !== sequence.current || key.current !== expected) return;
      setState(next);
      setError('');
    } catch (exception) {
      if (alive.current && request === sequence.current && key.current === expected)
        setError('读取交付记录失败，请刷新后核对。' + (exception as Error).message);
    } finally {
      if (alive.current && request === sequence.current && key.current === expected) setLoading(false);
    }
  }

  useEffect(() => {
    alive.current = true;
    setState(null);
    setError('');
    if (open && !document.hidden) void refresh();
    const changed = () => { if (open && !document.hidden) void refresh(); };
    const visible = () => { if (open && !document.hidden) void refresh(); };
    window.addEventListener('duli-deliveries-changed', changed);
    window.addEventListener('duli-management-changed', changed);
    document.addEventListener('visibilitychange', visible);
    const timer = open ? window.setInterval(() => { if (!document.hidden) void refresh(); }, 5000) : undefined;
    return () => {
      alive.current = false;
      sequence.current++;
      if (timer !== undefined) window.clearInterval(timer);
      window.removeEventListener('duli-deliveries-changed', changed);
      window.removeEventListener('duli-management-changed', changed);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [proposalId, open]);

  return { state, loading, error, refresh };
}

export function useDeliveryActions(scope: string, afterSuccess: (attempt: DeliveryAttempt) => void) {
  const session = useMemo(() => sessionFor(scope), [scope]);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const mounted = useRef(false);
  const afterRef = useRef(afterSuccess);
  afterRef.current = afterSuccess;
  const [, render] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const current = (value: DeliverySession) => mounted.current && sessionRef.current === value;

  useEffect(() => {
    mounted.current = true;
    const update = () => { if (current(session)) render(value => value + 1); };
    session.listeners.add(update);
    update();
    return () => { mounted.current = false; session.listeners.delete(update); };
  }, [session]);

  async function send(attempt: DeliveryAttempt) {
    if (session.busy || session.pending && session.pending !== attempt) return;
    session.pending = attempt;
    session.busy = true;
    publish(session);
    if (current(session)) { setError(''); setNotice(''); }
    try {
      await api(attempt.path, 'POST', attempt.body, AbortSignal.timeout(20000));
      if (session.pending === attempt) session.pending = undefined;
      if (current(session)) {
        setNotice(attempt.kind === 'ack' ? '已记录已阅。' : '操作已记录，请核对更新后的状态。');
        afterRef.current(attempt);
      }
      window.dispatchEvent(new Event('duli-deliveries-changed'));
    } catch (exception) {
      const knownRejection = exception instanceof ApiError && exception.status >= 400 &&
        exception.status < 500 && ![408, 429].includes(exception.status);
      if (knownRejection && !attempt.uncertain) session.pending = undefined;
      else attempt.uncertain = true;
      if (current(session)) setError(attempt.uncertain
        ? "操作结果尚未确认。请重试上次操作，或刷新核对后结束等待。"
        : (exception as Error).message);
    } finally {
      session.busy = false;
      publish(session);
    }
  }

  function submit(kind: DeliveryAttempt['kind'], path: string, body: Record<string, unknown>, label: string) {
    if (session.busy || session.pending) return;
    void send({ kind, path, body: { ...body, operationId: crypto.randomUUID() }, label, uncertain: false });
  }
  function retry() { if (session.pending) void send(session.pending); }
  function finishPending() {
    if (session.busy || !session.pending) return;
    if (!window.confirm('请先刷新并核对实际交付记录。结束等待不会撤销已发生的操作，继续吗？')) return;
    session.pending = undefined;
    setError('');
    setNotice('已结束本页等待，请以实际记录为准。');
    publish(session);
  }
  return { busy: session.busy, pending: session.pending, error, notice, submit, retry, finishPending };
}

export function PendingDelivery({ pending, busy, retry, finish, refresh }: {
  pending?: DeliveryAttempt; busy: boolean; retry: () => void; finish: () => void; refresh: () => void;
}) {
  if (!pending) return null;
  return <div className="rd-warning" role="status">
    <strong>有结果尚未确认的操作</strong>
    <p>{pending.label} · {String(pending.body.operationId)}</p>
    <p>同一请求可按原内容重试，刷新后也可核对记录。</p>
    <div className="rd-actions">
      <button type="button" disabled={busy} onClick={retry}>重试上次操作</button>
      <button type="button" disabled={busy} onClick={refresh}>刷新核对</button>
      <button type="button" disabled={busy} onClick={finish}>已核对，结束等待</button>
    </div>
  </div>;
}

export function DeliveryEvidenceDetails({ facts }: { facts: DeliveryFacts }) {
  return <div className="rd-details">
    <p><strong>关联修复</strong> {evidenceLabel(facts.evidence)}</p>
    <p><strong>测试结果</strong> {facts.testSummary}</p>
    <p><strong>用户验证</strong> {facts.verification.result === 'passed' ? '通过' : facts.verification.result} · {facts.verification.version} · {date(facts.verification.at)}</p>
    <p className="rd-notes">{facts.verification.notes || '未填写验证说明。'}</p>
    <p className="rd-hashes">反馈 {facts.ticketId} · v{facts.ticketRevision}<br/>提案 {facts.proposalId} · v{facts.proposalRevision}<br/>副本 {facts.workspaceId} · v{facts.workspaceRevision}<br/>合同 {facts.contractId}<br/>运行 {facts.evidence.runId}<br/>修改前 {facts.beforeHash}<br/>修改后 {facts.afterHash}</p>
  </div>;
}

export function RuntimeComparison({ value }: { value: DeliveryView }) {
  const runtime = value.runtime;
  return <div className="rd-runtime">
    <span>交付版本标注 <strong>{value.record.targetVersion}</strong></span>
    <span>当前程序报告 <strong>{runtime.version}</strong> · {runtime.edition === 'desktop' ? '桌面程序' : '本机 Web'} · {runtime.packaged ? '打包运行' : '开发运行'}</span>
    <span>{value.versionMatches ? '版本号一致' : '版本号不同'}，请结合实际采用记录核对。</span>
  </div>;
}

export async function downloadDelivery(id: string, format: 'md' | 'json') {
  const response = await fetch('/api/repair-deliveries/' + encodeURIComponent(id) + '/export?format=' + format,
    { signal: AbortSignal.timeout(20000) });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw Error(body?.message ?? '导出失败，请刷新后重试。');
  }
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = '独砺修复交付-' + id.slice(0, 8) + '.' + format;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function DeliveryCard({ value, busy, pending, submit, onOpenFeedback, canManage = false }: {
  value: DeliveryView;
  busy: boolean;
  pending: boolean;
  submit?: (kind: 'adoption' | 'withdraw' | 'ack', path: string, body: Record<string, unknown>, label: string) => void;
  onOpenFeedback?: (ticketId: string) => void;
  canManage?: boolean;
}) {
  const [note, setNote] = useState('');
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const record = value.record;
  async function exportFile(format: 'md' | 'json') {
    setExporting(true);
    setExportError('');
    try { await downloadDelivery(record.id, format); }
    catch (exception) { setExportError((exception as Error).message); }
    finally { setExporting(false); }
  }
  function adopt(status: 'user-adopted' | 'user-rejected') {
    submit?.('adoption', '/repair-deliveries/' + encodeURIComponent(record.id) + '/adoption',
      { revision: record.revision, status, note, acknowledge: true }, status === 'user-adopted' ? '记录已采用' : '记录未采用');
  }
  function withdraw() {
    if (!window.confirm('确认撤回这条交付记录？历史记录会保留。')) return;
    submit?.('withdraw', '/repair-deliveries/' + encodeURIComponent(record.id) + '/withdraw',
      { revision: record.revision, note, acknowledge: true }, '撤回交付记录');
  }
  return <article className="rd-record">
    <div className="rd-record-heading"><div><strong>{record.title}</strong><small>{date(record.createdAt)}</small></div>
      <span className={'rd-badge ' + (value.evidenceStatus === 'current' && record.status === 'active' ? 'is-current' : '')}>
        {record.status === 'withdrawn' ? '已撤回' : evidenceStatus[value.evidenceStatus]}
      </span></div>
    <p className="rd-summary">{record.summary}</p>
    {value.reason && <p className="rd-warning">{explainReason(value.reason)}</p>}
    <RuntimeComparison value={value}/>
    <p className="rd-muted">人工采用 {record.adoption ? (record.adoption.status === 'user-adopted' ? '用户记录已采用' : '用户记录未采用') + ' · ' + date(record.adoption.at) : '尚未记录'}。</p>
    {record.adoption?.note && <p className="rd-muted">{record.adoption.note}</p>}
    {record.withdrawn && <p className="rd-muted">撤回 {date(record.withdrawn.at)} · {record.withdrawn.note || '未填写说明'}</p>}
    <details><summary>查看关联测试、验证与版本</summary><DeliveryEvidenceDetails facts={record.facts}/><p className="rd-hashes">交付记录 {record.id}<br/>证据摘要 {record.factsHash}</p></details>
    {!!record.history?.length && <details><summary>查看记录历史（{record.history.length} 条）</summary>
      {record.history.map(item => <div className="rd-history-entry" key={item.revision}>
        <strong>v{item.revision} · {{ created: '创建记录', adoption: '记录采用选择', withdrawn: '撤回记录' }[item.action]}</strong>
        <span>{date(item.at)}</span>{item.note && <p>{item.note}</p>}
      </div>)}
    </details>}
    <div className="rd-actions">
      {value.unread && submit && <button type="button" disabled={busy || pending} onClick={() => submit('ack', '/repair-deliveries/' + encodeURIComponent(record.id) + '/ack', { fingerprint: value.fingerprint, acknowledge: true }, '标记已阅')}>标记已阅</button>}
      {onOpenFeedback && <button type="button" disabled={busy} onClick={() => onOpenFeedback(record.facts.ticketId)}>打开关联反馈</button>}
      <button type="button" disabled={exporting} onClick={() => void exportFile('md')}>导出说明</button>
      <button type="button" disabled={exporting} onClick={() => void exportFile('json')}>导出 JSON</button>
    </div>
    {exportError && <p className="rd-error" role="alert">{exportError}</p>}
    {submit && canManage && record.status === 'active' && <details className="rd-manage"><summary>记录人工采用或撤回</summary>
      <label>说明（可选）<textarea rows={2} maxLength={1500} value={note} disabled={busy || pending} onChange={event => setNote(event.target.value)}/></label>
      <p className="rd-muted">人工采用是用户记录。当前程序版本由应用单独报告。</p>
      <div className="rd-actions">
        <button type="button" disabled={busy || pending || value.evidenceStatus !== 'current'} onClick={() => adopt('user-adopted')}>记录已采用</button>
        <button type="button" disabled={busy || pending} onClick={() => adopt('user-rejected')}>记录未采用</button>
        <button type="button" disabled={busy || pending} onClick={withdraw}>撤回此记录</button>
      </div>
    </details>}
  </article>;
}

export default function RepairDeliveryPanel({ proposal, active }: { proposal: FeedbackProposal; active: boolean }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const [targetVersion, setTargetVersion] = useState('');
  const [title, setTitle] = useState(proposal.content.title);
  const [summary, setSummary] = useState('');
  const [preview, setPreview] = useState<DeliveryPreview | null>(null);
  const [consent, setConsent] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [formError, setFormError] = useState('');
  const mounted = useRef(false);
  const sequence = useRef(0);
  const proposalRef = useRef(proposal.id);
  proposalRef.current = proposal.id;
  const { state, loading, error, refresh } = useDeliveryState(proposal.id, open);
  const actions = useDeliveryActions('proposal:' + proposal.id, attempt => {
    if (attempt.kind === 'create') { setPreview(null); setConsent(false); }
    void refresh();
  });
  const canCreate = active && proposal.decision === 'approved';
  const option = state?.options.find(item => evidenceKey(item.evidence) === selected);
  const validVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(targetVersion.trim()) && targetVersion.trim().length <= 80;
  const formValid = !!option?.eligible && validVersion && title.trim().length >= 2 && title.trim().length <= 120 && summary.trim().length >= 2 && summary.trim().length <= 1500;
  const busy = actions.busy || preparing;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; sequence.current++; };
  }, []);
  useEffect(() => {
    setSelected(''); setTargetVersion(''); setTitle(proposal.content.title); setSummary('');
    setPreview(null); setConsent(false); setFormError(''); setPreparing(false);
    sequence.current++;
  }, [proposal.id, proposal.decisionRevision]);

  function edit() { setPreview(null); setConsent(false); setFormError(''); }
  async function prepare() {
    if (!option || !formValid || !canCreate || busy || actions.pending || error) return;
    const number = ++sequence.current, expected = proposal.id;
    setPreparing(true); setFormError(''); setPreview(null); setConsent(false);
    try {
      const value = await api<DeliveryPreview>('/repair-deliveries/previews', 'POST', {
        proposalId: expected, evidence: option.evidence, targetVersion: targetVersion.trim(), title: title.trim(), summary: summary.trim(),
      }, AbortSignal.timeout(20000));
      if (mounted.current && sequence.current === number && proposalRef.current === expected) setPreview(value);
    } catch (exception) {
      if (mounted.current && sequence.current === number && proposalRef.current === expected) setFormError((exception as Error).message);
    } finally {
      if (mounted.current && sequence.current === number && proposalRef.current === expected) setPreparing(false);
    }
  }
  function create() {
    if (!preview || !consent || busy || actions.pending || Date.parse(preview.expiresAt) <= Date.now()) return;
    actions.submit('create', '/repair-deliveries', { previewId: preview.id, payloadHash: preview.payloadHash, acknowledge: true }, '创建交付记录');
  }

  return <section className="rd-panel rd-proposal">
    <button type="button" className="rd-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span><small>DELIVERY / RECORD</small><strong>修复交付记录</strong><em>关联验证与用户采用</em></span><b>{open ? '收起 −' : '打开 +'}</b>
    </button>
    {open && <div className="rd-body">
      <p className="rd-intro">选择已完成的修复与人工确认，生成可回看的本机交付记录。版本标注、当前程序和用户采用分别显示。</p>
      {error && <p className="rd-error" role="alert">{error}</p>}
      {formError && <p className="rd-error" role="alert">{formError}</p>}
      {actions.error && <p className="rd-error" role="alert">{actions.error}</p>}
      {actions.notice && <p className="rd-notice" role="status">{actions.notice}</p>}
      <PendingDelivery pending={actions.pending} busy={busy} retry={actions.retry} finish={actions.finishPending} refresh={() => void refresh()}/>
      <div className="rd-section">
        <div className="rd-section-heading"><div><small>01 / PREPARE</small><h4>准备交付记录</h4></div><button type="button" disabled={loading} onClick={() => void refresh()}>{loading ? '正在刷新…' : '刷新状态'}</button></div>
        {!canCreate && <p className="rd-warning">当前反馈或建议版本不可创建新交付记录，已有记录仍可查看。</p>}
        {!state ? <p className="rd-empty">{error ? '暂时无法读取修复记录。' : '正在读取修复记录…'}</p> : <>
          <p className="rd-muted">当前程序报告 {state.runtime.version} · {state.runtime.edition === 'desktop' ? '桌面程序' : '本机 Web'} · {state.runtime.packaged ? '打包运行' : '开发运行'}</p>
          <label>选择修复证据<select aria-label="选择修复证据" value={selected} disabled={busy || !!actions.pending || !canCreate} onChange={event => { setSelected(event.target.value); edit(); }}>
            <option value="">请选择修复与测试记录</option>
            {state.options.map((item: DeliveryOption) => <option key={evidenceKey(item.evidence)} value={evidenceKey(item.evidence)} disabled={!item.eligible}>{item.title}{item.eligible ? '' : ' · 当前不可用'}</option>)}
          </select></label>
          {!state.options.length && <p className="rd-empty">暂无可选修复。请先完成工作副本测试和用户验证。</p>}
          {state.options.filter(item => !item.eligible && item.reason).map(item => <p className="rd-muted" key={evidenceKey(item.evidence)}>{item.title} · {explainReason(item.reason!)}</p>)}
          <div className="rd-grid"><label>交付版本标注<input aria-label="交付版本标注" placeholder="例如 0.31.0" maxLength={80} value={targetVersion} disabled={busy || !!actions.pending || !canCreate} onChange={event => { setTargetVersion(event.target.value); edit(); }}/></label>
            <label>交付标题<input aria-label="交付标题" minLength={2} maxLength={120} value={title} disabled={busy || !!actions.pending || !canCreate} onChange={event => { setTitle(event.target.value); edit(); }}/></label></div>
          <label>交付说明<textarea aria-label="交付说明" minLength={2} maxLength={1500} rows={3} value={summary} disabled={busy || !!actions.pending || !canCreate} onChange={event => { setSummary(event.target.value); edit(); }}/></label>
          <p className="rd-muted">版本由你标注。版本号一致只表示字符串相同，实际采用需单独记录。</p>
          <button type="button" disabled={!formValid || !canCreate || busy || !!actions.pending || !!error} onClick={() => void prepare()}>{preparing ? '正在准备…' : '预览交付记录'}</button>
        </>}
      </div>
      {preview && <div className="rd-section rd-preview">
        <h4>核对交付内容</h4>
        <p><strong>{preview.input.title}</strong> · 用户标注 {preview.input.targetVersion}</p>
        <p className="rd-summary">{preview.input.summary}</p>
        <p>当前程序报告 {preview.runtime.version} · {preview.runtime.edition === 'desktop' ? '桌面程序' : '本机 Web'} · {preview.runtime.packaged ? '打包运行' : '开发运行'}</p>
        <DeliveryEvidenceDetails facts={preview.facts}/>
        <p className="rd-muted">预览有效至 {date(preview.expiresAt)}。版本号与人工采用由你分别核对。</p>
        <label className="rd-check"><input type="checkbox" checked={consent} disabled={busy || !!actions.pending} onChange={event => setConsent(event.target.checked)}/>我已核对交付说明、修复证据和版本标注。</label>
        <button type="button" disabled={!consent || busy || !!actions.pending || Date.parse(preview.expiresAt) <= Date.now()} onClick={create}>确认创建交付记录</button>
      </div>}
      <div className="rd-section">
        <div className="rd-section-heading"><div><small>02 / HISTORY</small><h4>交付历史</h4></div><span className="rd-counter">{state?.deliveries.length ?? 0} 条</span></div>
        {!state ? <p className="rd-empty">{error ? '请刷新以查看记录。' : '正在读取记录…'}</p> : !state.deliveries.length ? <p className="rd-empty">暂无交付记录。</p> : state.deliveries.map(value =>
          <DeliveryCard key={value.record.id} value={value} busy={busy} pending={!!actions.pending} submit={actions.submit} canManage/>)}
        <p className="rd-muted">导出文件包含交付说明与用户验证说明，请按需保存。</p>
      </div>
    </div>}
  </section>;
}
