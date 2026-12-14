import { useEffect, useRef, useState } from 'react';
import { CloudDownload, CloudUpload, RefreshCw, Trash2 } from 'lucide-react';
import type { AccountProfileDocument } from '../../../../packages/contracts/src/learning-profile';
import type { CloudProfileAction, CloudProfileOverview, CloudProfilePreview } from '../../shared/cloud-profile';
import { api, subjectName, useWorkspace } from '../workspace';
import './cloud-profile.css';

const actionText = { save: '保存到账号', adopt: '采用到本机', delete: '删除账号档案' };
function rows(document: AccountProfileDocument) {
  const profile = document.profile, setup = document.setup.value;
  const result = [
    ['称呼', profile.displayName], ['考试体系', '中国CPA'], ['目标年度', String(profile.targetYear)],
    ['阶段', profile.stage === 'professional' ? '专业阶段' : '综合阶段'],
    ['学习科目', profile.subjects.map(subjectName).join('、')], ['每日学习时间', profile.dailyMinutes + '分钟'],
    ['建档状态', document.setup.completed ? '已完成' : '待完成'],
  ];
  if (setup) result.push(
    ['基础', ({ unspecified: '未填写', new: '零基础', some: '有一定基础', experienced: '较熟悉' })[setup.foundation]],
    ['身份', ({ unspecified: '未填写', working: '在职', student: '学生', other: '其他' })[setup.occupation]],
    ['已学科目', setup.studiedSubjects.map(subjectName).join('、') || '未填写'],
    ['已过科目', setup.passedSubjects.map(item => subjectName(item.subject) + ' ' + item.year + '年').join('、') || '未填写'],
    ['目标完成年限', setup.yearsToComplete + '年'], ['工作日时间', setup.weekdayMinutes + '分钟'], ['周末时间', setup.weekendMinutes + '分钟'],
    ['禁排日', setup.unavailableWeekdays.map(value => ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][value]).join('、') || '无'],
    ['本年报考', [...setup.annualSubjects.map(subjectName), ...setup.annualPapers.map(value => value === 'paper1' ? '综合试卷一' : '综合试卷二')].join('、') || '未填写'],
    ['自定考试日期', setup.examDate || '未填写'],
  );
  return result;
}
function DocumentView({ document }: { document: AccountProfileDocument }) {
  return <dl className="cloud-profile-fields">{rows(document).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
export default function CloudProfilePanel({ accountId, enabled }: { accountId: string; enabled: boolean }) {
  const { refresh, beginMutation, endMutation, setToast } = useWorkspace();
  const [overview, setOverview] = useState<CloudProfileOverview | null>(null);
  const [preview, setPreview] = useState<CloudProfilePreview | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const generation = useRef(0), locked = useRef(false);
  async function load() {
    const ticket = ++generation.current;
    try {
      const next = await api<CloudProfileOverview>('/account/learning-profile');
      if (ticket === generation.current) setOverview(next);
    } catch (failure) { if (ticket === generation.current) setError((failure as Error).message); }
  }
  useEffect(() => { if (enabled) void load(); return () => { generation.current++; }; }, [accountId, enabled]);
  async function exclusive(name: string, work: () => Promise<void>) {
    if (locked.current || !beginMutation()) return;
    locked.current = true; setBusy(name); setError('');
    try { await work(); } catch (failure) { setError((failure as Error).message); }
    finally { locked.current = false; setBusy(''); endMutation(); }
  }
  function prepare(action: CloudProfileAction) {
    void exclusive(action, async () => setPreview(await api<CloudProfilePreview>('/account/learning-profile/preview', 'POST', { action })));
  }
  function confirm() {
    if (!preview) return;
    void exclusive('confirm', async () => {
      try {
        await api('/account/learning-profile/confirm', 'POST', { id: preview.id, operationId: preview.operationId, fingerprint: preview.fingerprint });
      } catch (failure) { await load(); throw failure; }
      const action = preview.action;
      setPreview(null);
      await refresh();
      await load();
      setToast(action === 'save' ? '学习档案已保存到账号。' : action === 'adopt' ? '已采用账号档案，请核对学习安排。' : '账号档案已删除，本机档案仍保留。');
    });
  }
  function reconcile(retry: boolean) {
    const pending = overview?.pending;
    if (!pending) return;
    void exclusive('reconcile', async () => {
      try {
        const result = await api<{ status: string }>('/account/learning-profile/reconcile', 'POST', {
          operationId: pending.operationId, retry, ...(retry ? { confirmOriginalRequest: true } : {}),
        });
        setPreview(null);
        await load();
        setToast(result.status === 'UNKNOWN' ? "尚未取得操作结果，请核对上次操作后决定是否重试。" : '原档案请求已核对完成。');
      } catch (failure) { await load(); throw failure; }
    });
  }
  return <section className="panel cloud-profile" aria-labelledby="cloud-profile-heading">
    <div className="section-title"><h2 id="cloud-profile-heading">云端学习档案</h2>
      <button className="text-button" disabled={!!busy || !enabled} onClick={() => void exclusive('refresh', load)}><RefreshCw size={14} />刷新账号档案</button></div>
    <p className="cloud-profile-description">按需保存或采用称呼、考试年度、科目和建档配置，每次先预览确认。</p>
    {!enabled ? <p>当前账号服务尚未开放学习档案。</p> : <>
      {overview && <>
        <p className="cloud-profile-state">{overview.state.document ? `账号已保存档案 · 版本 ${overview.state.revision}` : overview.state.deleted ? `账号档案已删除 · 版本 ${overview.state.revision}` : '账号中尚未保存学习档案'}</p>
        {overview.localError && <p className="account-error">{overview.localError}</p>}
        <div className="button-row">
          <button className="secondary" disabled={!!busy || !overview.local || !!overview.pending} onClick={() => prepare('save')}><CloudUpload size={15} />预览保存到账号</button>
          <button className="secondary" disabled={!!busy || !overview.state.document || !!overview.pending} onClick={() => prepare('adopt')}><CloudDownload size={15} />预览采用到本机</button>
          <button className="text-button danger" disabled={!!busy || !overview.state.document || !!overview.pending} onClick={() => prepare('delete')}><Trash2 size={15} />删除账号档案</button>
        </div>
      </>}
      {!overview && !error && <p role="status">正在读取账号档案…</p>}
      {overview?.pending && <div className="cloud-profile-preview">
        <h3>原档案请求待核对</h3>
        <p>原动作是{overview.pending.kind === 'save' ? '保存到账号' : '删除账号档案'}，基于账号版本 {overview.pending.expectedRevision}。</p>
        {overview.pending.kind === 'save' && <DocumentView document={overview.pending.document} />}
        <div className="button-row">
          <button className="secondary" disabled={!!busy} onClick={() => reconcile(false)}>查看上次操作结果</button>
          <button className="primary" disabled={!!busy} onClick={() => reconcile(true)}>确认重试上次操作</button>
        </div>
      </div>}
      {preview && !overview?.pending && <div className="cloud-profile-preview">
        <h3>确认{actionText[preview.action]}</h3>
        <p>{preview.origin} · 账号档案版本 {preview.cloudRevision}</p>
        {preview.document && <DocumentView document={preview.document} />}
        {preview.action === 'adopt' && <p>确认后将替换本机学习档案，请核对已有学习安排。</p>}
        {preview.action === 'delete' && <p>删除账号中的档案副本后，本机学习档案继续保留。</p>}
        <div className="button-row">
          <button className="primary" disabled={!!busy} onClick={confirm}>{busy === 'confirm' ? '正在处理…' : '确认' + actionText[preview.action]}</button>
          <button className="text-button" disabled={!!busy} onClick={() => setPreview(null)}>取消本次预览</button>
          <button className="text-button" disabled={!!busy} onClick={() => prepare(preview.action)}>重新预览</button>
        </div>
      </div>}
    </>}
    {error && <p className="account-error" role="alert">{error}</p>}
  </section>;
}
