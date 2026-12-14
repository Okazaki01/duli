import { useEffect, useRef, useState } from 'react';
import type { AccountExamCommand, AccountExamPublication, AccountExamReceipt, AccountExamState } from '../../../../packages/contracts/src/account-exams';
import { learningUnits, unitNames, type LearningUnit } from '../../shared/p2-contracts';
import type { AnswerValue, PublicCoreExam, PublicCoreQuestion } from '../../shared/learning-core';
import { api, useWorkspace } from '../workspace';
import { executeWebExam, isAccountWeb, previewWebExam, readWebExam, readWebExams } from '../account-web/api';
import { AnswerEditor, ReferenceYear, useDirtyGuard } from './common';
import './account-exams.css';

type Answers = Record<string, Record<string, AnswerValue>>;
type Summary = { id: string; title: string; status: string; revision: number; deadline: string };
type DesktopPending = { command: AccountExamCommand; requestHash: string; generation: string; createdAt: string };
type Overview = { items: Summary[]; nextCursor?: string | null; pending?: DesktopPending | null; generation?: string; accountId?: string; origin?: string };
type Preview = { id: string; fingerprint: string; kind: 'publish' | 'connect'; publication?: AccountExamPublication; state?: AccountExamState; expiresAt: string };
const phase = (status: string) => ({ draft: '进行中', submitted: '已交卷', cancelled: '已取消', deleted: '已删除' })[status] ?? '状态待确认';
const receiptMessage = (receipt: AccountExamReceipt) => receipt.status === 'APPLIED'
  ? `操作已完成，账号场次状态为${phase(receipt.phase)}。`
  : ({ NOT_FOUND: '未找到账号场次。', VERSION_CONFLICT: '账号场次已有变化，请刷新并核对当前答卷。', EXAM_TERMINAL: '账号场次已结束，不能继续此操作。', CREATION_CONFLICT: '模考创建记录不一致，请核对原场次。', EXAM_SOURCE_INVALID: '模考来源或答案无法核对。' })[receipt.code] ?? '操作未完成，请刷新后检查模考状态。';
function pendingDescription(command: AccountExamCommand, items: Summary[]) {
  const label = { publish: '发布', save: '保存答卷', submit: '交卷', cancel: '取消场次', delete: '删除已结束场次' }[command.kind];
  const title = command.kind === 'publish' ? command.publication.title : items.find(item => item.id === command.examId)?.title;
  return title ? `${label}“${title}”` : label;
}

export default function AccountExamsPanel({ initialExamId }: { initialExamId?: string }) {
  const w = useWorkspace(), web = isAccountWeb(), core = w.state.learningCore!;
  const [overview, setOverview] = useState<Overview>({ items: [] }), [identity, setIdentity] = useState('');
  const [selected, setSelected] = useState<AccountExamState | null>(null), [questions, setQuestions] = useState<PublicCoreQuestion[]>([]);
  const [answers, setAnswers] = useState<Answers>({}), [lateDraft, setLateDraft] = useState<Answers | null>(null), [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null), [webPreview, setWebPreview] = useState<{ publication: AccountExamPublication; exam: PublicCoreExam } | null>(null);
  const [unit, setUnit] = useState<LearningUnit>('paper1'), [minutes, setMinutes] = useState(30), [allow, setAllow] = useState(false);
  const lock = useRef(false), mounted = useRef(true), owner = useRef<string | undefined>(undefined);
  function accountRequest<T = any>(path: string, method = 'GET', body?: unknown) {
    if (!owner.current) throw new Error('请先登录并刷新账号场次。');
    return api<T>(path, method, body, undefined, false, owner.current);
  }
  useDirtyGuard(dirty);
  async function run(work: () => Promise<void>) {
    if (lock.current || !w.beginMutation()) return;
    lock.current = true; setBusy(true); setError(''); setNotice('');
    try { await work(); } catch (problem) {
      if (mounted.current) setError((problem as Error).message || '账号模考暂不可用。');
      if (!web) await loadOverview().catch(() => {});
    }
    finally { lock.current = false; w.endMutation(); if (mounted.current) setBusy(false); }
  }
  async function loadOverview() {
    if (web) { const result = await readWebExams(); if (mounted.current) setOverview(result); return; }
    const status = await api('/account/status');
    if (!status.authenticated) { owner.current = undefined; setIdentity('请先到账号与设备登录，再连接账号模考。'); setOverview({ items: [] }); return; }
    owner.current = status.user.id;
    const result = await accountRequest<Overview>('/account/exams');
    if (mounted.current) { setIdentity(`${status.user.displayName} · ${status.user.email}`); setOverview(result); }
  }
  async function loadMore() {
    if (!overview.nextCursor) return;
    const page = web ? await readWebExams(overview.nextCursor) : await accountRequest<Overview>('/account/exams?cursor=' + encodeURIComponent(overview.nextCursor));
    setOverview(current => { const seen = new Set(current.items.map(item => item.id)); return { ...current, items: [...current.items, ...page.items.filter(item => !seen.has(item.id))], nextCursor: page.nextCursor }; });
  }
  useEffect(() => {
    mounted.current = true; void run(loadOverview);
    const changed = () => { owner.current = undefined; setSelected(null); setQuestions([]); setAnswers({}); setDirty(false); setPreview(null); setOverview({ items: [] }); setIdentity('账号状态已变化，请刷新后核对。'); };
    if (!web) window.addEventListener('duli-account-changed', changed);
    return () => { mounted.current = false; if (!web) window.removeEventListener('duli-account-changed', changed); };
  }, []);
  function selectState(state: AccountExamState, publicExam?: PublicCoreExam, preserveUnsaved = false) {
    const refs = state.document.publication.questions;
    const available = publicExam?.questions ?? core.questions;
    const resolved = refs.map(ref => available.find(question => question.id === ref.id && question.version === ref.version));
    if (resolved.some(question => !question)) throw new Error('当前学习内容版本无法显示这份账号答卷，请先核对内容来源。');
    if (preserveUnsaved && dirty && state.document.status !== 'draft') setLateDraft(structuredClone(answers)); else setLateDraft(null);
    setSelected(state); setQuestions(resolved as PublicCoreQuestion[]); setAnswers(structuredClone(state.document.answers)); setDirty(false);
  }
  async function loadExam(id: string, force = false) {
    if (!force && dirty && !window.confirm('重新加载会替换未保存的输入，确定继续吗？')) return;
    if (web) { const state = await readWebExam(id); selectState(state, undefined, force); await w.refresh(); }
    else { const result = await accountRequest<{ state: AccountExamState; exam: PublicCoreExam }>('/account/exams/refresh', 'POST', { examId: id }); selectState(result.state, result.exam, force); await w.refresh(); }
  }
  async function makePreview(action: 'publish' | 'connect', examId: string) {
    if (preview) { await accountRequest('/account/exams/cancel-preview', 'POST', { id: preview.id }); setPreview(null); }
    const result = await accountRequest<Preview>('/account/exams/preview', 'POST', { action, examId });
    setPreview(result); setWebPreview(null);
  }
  async function cancelPreview() {
    if (!preview) return;
    await accountRequest('/account/exams/cancel-preview', 'POST', { id: preview.id });
    setPreview(null);
  }
  async function confirmPreview() {
    if (!preview) return;
    const ticket = preview, id = ticket.kind === 'publish' ? ticket.publication?.id : ticket.state?.id;
    if (!id || dirty && !window.confirm('当前答卷仍有未保存输入，连接其他场次会替换它们。确定继续吗？') || !window.confirm(ticket.kind === 'publish' ? '确认将此本机场次发布到账户，并由账号服务接管？' : '确认连接账号场次并替换本机同场次的草稿？')) return;
    const result = await accountRequest<{ status: string; receipt?: AccountExamReceipt }>('/account/exams/confirm', 'POST', { id: ticket.id, fingerprint: ticket.fingerprint, confirmReplaceDraft: true });
    setPreview(null); await loadOverview();
    if (result.receipt?.status === 'REJECTED') { setError(receiptMessage(result.receipt)); return; }
    await loadExam(id, true); setNotice(result.receipt ? receiptMessage(result.receipt) : '账号场次已连接。');
  }
  async function makeWebPreview() {
    const creationId = crypto.randomUUID();
    const result = await previewWebExam({ unit, year: 2026, durationMinutes: minutes, operationId: creationId, allowReferenceYear: allow });
    setWebPreview(result); setPreview(null);
  }
  async function applyWebPreview() {
    if (!webPreview || !window.confirm('确认进入这份账号答卷？计时从预览生成时开始，以页面截止时间为准。')) return;
    const item = webPreview;
    const receipt = await executeWebExam({ kind: 'publish', operationId: crypto.randomUUID(), publication: item.publication });
    if (receipt.status === 'REJECTED') { setError(receiptMessage(receipt)); return; }
    setWebPreview(null); await loadExam(item.publication.id, true); await loadOverview(); setNotice(receiptMessage(receipt));
  }
  async function command(kind: 'save' | 'submit' | 'cancel' | 'delete') {
    if (!selected) return;
    if (kind === 'submit' && dirty) { setError('请先保存当前输入，再确认交卷。'); return; }
    if (kind !== 'save' && !window.confirm(kind === 'submit' ? '确认按账号中最后保存的答卷交卷？' : kind === 'cancel' ? '确认取消此账号场次？' : '确认删除此已结束的账号场次？')) return;
    const operationId = crypto.randomUUID(), examId = selected.id, expectedRevision = selected.revision;
    const input: AccountExamCommand = kind === 'save' ? { kind, operationId, examId, expectedRevision, answers } : { kind, operationId, examId, expectedRevision };
    const outcome = web ? await executeWebExam(input) : (await accountRequest<{ receipt: AccountExamReceipt }>('/account/exams/command', 'POST', input)).receipt;
    if (outcome.status === 'REJECTED') { setError(receiptMessage(outcome)); await loadOverview(); return; }
    if (kind === 'delete') { setSelected(null); setQuestions([]); setDirty(false); await w.refresh(); }
    else await loadExam(examId, true);
    await loadOverview(); setNotice(receiptMessage(outcome));
  }
  async function recover(retry: boolean) {
    const item = overview.pending;
    if (!item) return;
    if (retry && !window.confirm('将使用上次的操作内容和编号重试，确定继续吗？')) return;
    const result = await accountRequest<{ status: string; receipt?: AccountExamReceipt }>('/account/exams/reconcile', 'POST', { operationId: item.command.operationId, retry, ...(retry ? { requestHash: item.requestHash } : {}) });
    if (result.status === 'UNKNOWN') setNotice('暂时无法确认操作是否完成，上次操作已保留。请稍后再次查询。');
    else { await w.refresh(); setNotice(result.receipt ? receiptMessage(result.receipt) : '已查询账号模考操作结果。'); }
    await loadOverview();
  }
  async function retire() {
    const item = overview.pending;
    if (!item || !window.confirm('这次操作对应的账号服务状态已变化。移出待处理列表无法确认它是否完成，记录仍会保留。确定继续吗？')) return;
    await accountRequest('/account/exams/retire', 'POST', { operationId: item.command.operationId, confirmUnknown: true });
    await loadOverview(); setNotice('已将旧操作移出待处理列表并保留记录，请核对账号中的场次。');
  }
  const localDrafts = core.exams.filter(exam => exam.status === 'draft' && !exam.authority);
  return <section className="panel lc-panel account-exams">
    <div className="lc-title"><div><h2>账号模考</h2></div><button className="secondary" disabled={busy} onClick={() => void run(loadOverview)}>刷新场次</button></div>
    <p>账号服务保存场次、答卷和截止时间。到期由服务端按最后保存版本处理，未保存输入不计入。</p>
    {identity && <p>{identity}</p>}{error && <p role="alert" className="lc-error">{error}</p>}{notice && <p role="status" className="lc-notice">{notice}</p>}
    {!web && overview.pending && <div className="lc-notice"><strong>上次模考操作的结果尚未确认</strong><p>{pendingDescription(overview.pending.command, overview.items)}。请先处理这次操作，再进行其他账号模考操作。</p>
      {overview.pending.generation !== overview.generation ? <><p>账号服务状态已变化，请先核对账号中的模考场次。移出列表无法确认操作是否完成。</p><button className="secondary" disabled={busy} onClick={() => void run(retire)}>移出列表并保留记录</button></> : <div className="lc-actions"><button className="secondary" disabled={busy} onClick={() => void run(() => recover(false))}>查询操作结果</button><button className="secondary" disabled={busy} onClick={() => void run(() => recover(true))}>按上次操作重试</button></div>}
      <details><summary>查看上次操作详情</summary><pre>{JSON.stringify(overview.pending, null, 2)}</pre></details></div>}
    {web && <div className="account-exam-create"><h3>新建账号模考</h3><label>科目或试卷<select value={unit} disabled={busy} onChange={event => { const next = event.target.value as LearningUnit; setUnit(next); setMinutes(Math.min(minutes, core.examRules.durations[next])); setWebPreview(null); }}>{learningUnits.map(item => <option key={item} value={item}>{unitNames[item]}</option>)}</select></label>
      <label>答题时长（分钟）<input type="number" min={1} max={core.examRules.durations[unit]} value={minutes} disabled={busy} onChange={event => { setMinutes(Number(event.target.value)); setWebPreview(null); }} /></label>
      <ReferenceYear checked={allow} onChange={value => { setAllow(value); setWebPreview(null); }} />
      <button className="secondary" disabled={busy || !Number.isInteger(minutes) || minutes < 1 || minutes > core.examRules.durations[unit] || !allow && w.state.profile.targetYear !== 2026} onClick={() => void run(makeWebPreview)}>预览账号场次</button></div>}
    {webPreview && <div className="lc-notice"><strong>{webPreview.publication.title}</strong><p>服务端开场时间 {new Date(webPreview.publication.startedAt).toLocaleString('zh-CN')} · 截止时间 {new Date(webPreview.publication.deadline).toLocaleString('zh-CN')} · {webPreview.publication.questions.length} 题</p><p>计时从生成预览时开始，确认后继续原计时。</p><button className="primary" disabled={busy} onClick={() => void run(applyWebPreview)}>确认并进入答卷</button><button className="text-button" disabled={busy} onClick={() => setWebPreview(null)}>取消预览</button></div>}
    {!web && localDrafts.length > 0 && <div><h3>发布本机场次</h3><p>只发布你主动选择的场次，确认后由账号服务接管。</p>{localDrafts.map(exam => <div className="account-exam-row" key={exam.id}><span>{exam.title}</span><button className="secondary" disabled={busy} onClick={() => void run(() => makePreview('publish', exam.id))}>预览发布</button></div>)}</div>}
    {preview && <div className="lc-notice"><strong>{preview.kind === 'publish' ? '发布预览' : '连接预览'}</strong><p>{preview.kind === 'publish' ? '将发布选中的本机场次。' : '将按账号状态更新本机同场次，可能替换本机草稿。'} 预览有效至 {new Date(preview.expiresAt).toLocaleString('zh-CN')}</p><details><summary>展开原始场次信息</summary><pre>{JSON.stringify(preview.publication ?? preview.state, null, 2)}</pre></details><button className="primary" disabled={busy} onClick={() => void run(confirmPreview)}>确认{preview.kind === 'publish' ? '发布' : '连接'}</button><button className="text-button" disabled={busy} onClick={() => void run(cancelPreview)}>取消预览</button></div>}
    <div><h3>账号中的场次</h3><p>打开场次时由服务端核对最新状态。</p>{overview.items.map(item => <div className="account-exam-row" key={item.id}><span><strong>{item.title}</strong><small>{phase(item.status)} · 截止 {new Date(item.deadline).toLocaleString('zh-CN')}</small></span><button className="secondary" disabled={busy} onClick={() => void run(() => web ? loadExam(item.id) : makePreview('connect', item.id))}>{web ? '打开场次' : '预览连接'}</button></div>)}{!overview.items.length && <p>暂无可显示的账号场次。</p>}
      {overview.nextCursor && <button className="secondary" disabled={busy} onClick={() => void run(loadMore)}>加载更多场次</button>}
      {!web && initialExamId && <button className="secondary" disabled={busy} onClick={() => void run(() => makePreview('connect', initialExamId))}>预览接续当前场次</button>}</div>
    {selected && <div className="account-exam-editor"><div className="lc-title"><div><h3>{selected.document.publication.title}</h3><p>{phase(selected.document.status)} · 账号版本 {selected.revision} · 截止 {new Date(selected.document.publication.deadline).toLocaleString('zh-CN')}</p></div><button className="secondary" disabled={busy} onClick={() => void run(() => loadExam(selected.id))}>核对最新状态</button></div>
      {selected.document.status === 'draft' ? <><p>请先保存输入，再交卷。截止后服务端以最后保存版本为准。</p>{questions.map(question => <AnswerEditor key={question.id} question={question} prefix="account-exam" answers={answers[question.id] ?? {}} disabled={busy} onChange={value => { setAnswers(current => ({ ...current, [question.id]: value })); setDirty(true); }} />)}
        <div className="lc-actions"><button className="secondary" disabled={busy} onClick={() => void run(() => command('save'))}>保存答卷</button><button className="primary" disabled={busy || dirty} onClick={() => void run(() => command('submit'))}>确认交卷</button><button className="text-button" disabled={busy} onClick={() => void run(() => command('cancel'))}>取消场次</button>{dirty && <span>有未保存输入</span>}</div></> : <><p>{selected.document.status === 'submitted' ? '已交卷，作答记录可在错题与复习中查看。' : '此场次已结束。'}</p>{selected.document.status !== 'deleted' && <button className="text-button" disabled={busy} onClick={() => void run(() => command('delete'))}>删除已结束场次</button>}</>}
      {lateDraft && <details><summary>展开未保存的输入</summary><pre>{JSON.stringify(lateDraft, null, 2)}</pre></details>}
    </div>}
  </section>;
}
