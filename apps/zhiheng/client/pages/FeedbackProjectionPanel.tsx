import { useEffect, useRef, useState } from 'react';
import { PROJECTION_POLICY, projectionSnapshotSchema, type ProjectionOptions, type ProjectionSnapshot,
  type ProjectionState } from '../../../../packages/contracts/src/feedback-projection';
import type { CloudFeedbackTicket, FeedbackCommand, FeedbackPreview } from '../../../../packages/contracts/src/cloud-feedback';

type Request = <T,>(path: string, method?: string, body?: unknown, query?: Record<string, string>) => Promise<T>;
type ProjectionPreview = FeedbackPreview & { policy: typeof PROJECTION_POLICY };
type Props = {
  accountId: string; origin: string; ticket: CloudFeedbackTicket; request: Request; refreshToken: number;
  blocked: boolean; pending: boolean; now: number;
  onPreview: (state: ProjectionState, proposalId: string, deliveryId?: string) => Promise<ProjectionPreview | null>;
  onConfirm: (preview: ProjectionPreview) => Promise<void>;
  onCommand: (command: FeedbackCommand) => Promise<void>;
  onPreviewChange: (active: boolean) => void;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const revision = (value: unknown, zero = false): value is number => Number.isSafeInteger(value) && (value as number) >= (zero ? 0 : 1);
const dateText = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value;
const decisionNames: Record<string, string> = { pending: '待批准', approved: '已批准', rejected: '已拒绝' };
const verificationNames: Record<string, string> = { passed: '通过', failed: '未通过', unknown: '未知' };
const evidenceNames: Record<string, string> = { current: '采样时一致', changed: '采样时已变化', unavailable: '采样时不可用' };
const localNames: Record<string, string> = { matches: '当前一致', changed: '当前已变化', unavailable: '当前不可用', 'not-checked': '尚未核对' };
const adoptionNames: Record<string, string> = { 'user-adopted': '用户已采用', 'user-rejected': '用户已拒绝' };
const projectionNames: Record<ProjectionState['status'], string> = { empty: "尚无进度记录", reported: '已有上报快照',
  'projection-withdrawn': "进度记录已撤回", 'scope-changed': "反馈范围已变化，进度记录已清除" };
const localTicketNames: Record<string, string> = { open: '未解决', resolved: '已解决', withdrawn: '已撤回' };
const deliveryNames: Record<string, string> = { active: '有效', withdrawn: '已撤回' };
const messageOf = (error: unknown) => (error as Error)?.message || '请求未完成，请稍后重试。';

function validState(value: ProjectionState, ticket: CloudFeedbackTicket) {
  return value?.ticketId === ticket.id && value.ownerId === ticket.ownerId && revision(value.feedbackRevision) &&
    revision(value.contentRevision) && revision(value.revision, true) && revision(value.seenRevision, true) &&
    value.seenRevision <= value.revision && typeof value.canPublish === 'boolean' && Object.hasOwn(projectionNames, value.status) &&
    value.reporter === 'owner-reported' && (value.reportedAt === null || Number.isFinite(Date.parse(value.reportedAt))) &&
    (value.source === null || (uuid.test(value.source?.ticketId) && revision(value.source.revision))) &&
    (value.localEvidenceStatus === undefined || Object.hasOwn(localNames, value.localEvidenceStatus)) &&
    (value.snapshot === null || projectionSnapshotSchema.safeParse(value.snapshot).success) &&
    (value.status === 'reported' ? value.snapshot !== null && value.reportedAt !== null : value.snapshot === null) &&
    Array.isArray(value.events) && value.events.every(event=>/^[1-9][0-9]*$/.test(event.id)&&revision(event.revision)&&typeof event.kind==='string'&&Number.isFinite(Date.parse(event.at))) &&
    (value.nextCursor===null||/^[1-9][0-9]*$/.test(value.nextCursor));
}
function validOptions(value: ProjectionOptions, state: ProjectionState) {
  return typeof value?.available === 'boolean' && Array.isArray(value.proposals) &&
    (value.reason === undefined || typeof value.reason === 'string') &&
    (!value.available || (!!value.source && !!state.source && value.source.ticketId === state.source.ticketId && value.source.revision === state.source.revision)) &&
    value.proposals.every(proposal => uuid.test(proposal.id) && revision(proposal.revision) && typeof proposal.title === 'string' &&
      typeof proposal.decision === 'string' && Array.isArray(proposal.deliveries) && proposal.deliveries.every(delivery =>
        uuid.test(delivery.id) && revision(delivery.revision) && typeof delivery.title === 'string' && typeof delivery.evidenceStatus === 'string'));
}

/** Displays every field that can be sent, including fields normally folded in a details element. */
export function ProjectionMetadata({ snapshot }: { snapshot: ProjectionSnapshot }) {
  const { source, localTicket, approval, delivery, runtime } = snapshot;
  return <dl className="feedback-projection-metadata">
    <div><dt>来源反馈编号</dt><dd><code>{source.ticketId}</code></dd></div><div><dt>来源反馈版本</dt><dd>{source.revision}</dd></div>
    <div><dt>本机反馈编号</dt><dd><code>{localTicket.id}</code></dd></div><div><dt>本机反馈版本</dt><dd>{localTicket.revision}</dd></div>
    <div><dt>本机反馈状态</dt><dd>{localTicketNames[localTicket.status]}</dd></div>
    <div><dt>批准记录编号</dt><dd><code>{approval.id}</code></dd></div><div><dt>批准记录版本</dt><dd>{approval.revision}</dd></div>
    <div><dt>批准决定</dt><dd>{decisionNames[approval.decision]}</dd></div><div><dt>批准关联反馈版本</dt><dd>{approval.ticketRevision}</dd></div>
    <div><dt>批准内容摘要</dt><dd><code>{approval.contentHash}</code></dd></div>
    <div><dt>用户人工验证</dt><dd>{approval.verification ? verificationNames[approval.verification.result] : '未记录'}</dd></div>
    {approval.verification && <><div><dt>验证版本</dt><dd>{approval.verification.version}</dd></div><div><dt>验证时间</dt><dd>{dateText(approval.verification.at)}</dd></div>
      <div><dt>验证来源</dt><dd>用户记录（{approval.verification.source}）</dd></div></>}
    <div><dt>交付记录</dt><dd>{delivery ? '已选择' : '未选择'}</dd></div>
    {delivery && <><div><dt>交付编号</dt><dd><code>{delivery.id}</code></dd></div><div><dt>交付版本</dt><dd>{delivery.revision}</dd></div>
      <div><dt>交付状态</dt><dd>{deliveryNames[delivery.status]}</dd></div><div><dt>交付关联提案</dt><dd><code>{delivery.proposalId}</code> · 版本 {delivery.proposalRevision}</dd></div>
      <div><dt>交付关联反馈版本</dt><dd>{delivery.ticketRevision}</dd></div><div><dt>交付内容摘要</dt><dd><code>{delivery.contentHash}</code></dd></div>
      <div><dt>交付事实摘要</dt><dd><code>{delivery.factsHash}</code></dd></div><div><dt>交付类型</dt><dd>{delivery.kind}</dd></div>
      <div><dt>运行记录编号</dt><dd><code>{delivery.runId}</code></dd></div><div><dt>修改前摘要</dt><dd><code>{delivery.beforeHash}</code></dd></div>
      <div><dt>修改后摘要</dt><dd><code>{delivery.afterHash}</code></dd></div><div><dt>采样时交付证据</dt><dd>{evidenceNames[delivery.evidenceStatus]}（{delivery.evidenceStatus}）</dd></div>
      <div><dt>标注目标版本</dt><dd>{delivery.targetVersion}</dd></div><div><dt>用户采用</dt><dd>{delivery.adoption ? adoptionNames[delivery.adoption] : '未记录'}</dd></div></>}
    <div><dt>实际运行版本</dt><dd>{runtime.version}</dd></div><div><dt>运行形态</dt><dd>{runtime.edition === 'desktop' ? '桌面' : '网页'} · {runtime.packaged ? '已打包' : '开发运行'}</dd></div>
    <div><dt>本次启动时间</dt><dd>{dateText(runtime.startedAt)}</dd></div><div><dt>采样摘要</dt><dd><code>{snapshot.observationHash}</code></dd></div>
    <div><dt>设备采样时间</dt><dd>{dateText(snapshot.observedAt)}</dd></div><div><dt>发布状态</dt><dd>受控（{snapshot.publication}）</dd></div>
  </dl>;
}

function SnapshotSummary({ snapshot }: { snapshot: ProjectionSnapshot }) {
  return <dl className="feedback-projection-summary">
    <div><dt>批准决定</dt><dd>{decisionNames[snapshot.approval.decision]}</dd></div>
    <div><dt>用户人工验证</dt><dd>{snapshot.approval.verification ? `${verificationNames[snapshot.approval.verification.result]} · ${snapshot.approval.verification.version} · ${dateText(snapshot.approval.verification.at)}` : '未记录'}</dd></div>
    <div><dt>采样时交付证据</dt><dd>{snapshot.delivery ? `${evidenceNames[snapshot.delivery.evidenceStatus]}（${snapshot.delivery.evidenceStatus}）` : '未选择交付'}</dd></div>
    <div><dt>用户采用</dt><dd>{snapshot.delivery?.adoption ? adoptionNames[snapshot.delivery.adoption] : '未记录'}</dd></div>
    <div><dt>标注目标版本</dt><dd>{snapshot.delivery?.targetVersion || '未记录'}</dd></div>
    <div><dt>实际运行版本</dt><dd>{snapshot.runtime.version} · {snapshot.runtime.edition === 'desktop' ? '桌面' : '网页'} · {snapshot.runtime.packaged ? '已打包' : '开发运行'}</dd></div>
    <div><dt>设备采样时间</dt><dd>{dateText(snapshot.observedAt)}</dd></div>
    <div><dt>发布状态</dt><dd>受控（{snapshot.publication}）</dd></div>
  </dl>;
}

export default function FeedbackProjectionPanel({ accountId, origin, ticket, request, refreshToken, blocked, pending, now,
  onPreview, onConfirm, onCommand, onPreviewChange }: Props) {
  const [state, setState] = useState<ProjectionState | null>(null), [options, setOptions] = useState<ProjectionOptions | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [reload,setReload]=useState(0),[eventsLoading,setEventsLoading]=useState(false);
  const [proposalId, setProposalId] = useState(''), [deliveryId, setDeliveryId] = useState('');
  const [preview, setPreview] = useState<ProjectionPreview | null>(null), [consent, setConsent] = useState(false);
  const sequence = useRef(0);
  const own = ticket.ownerId === accountId;
  const selectedProposal = options?.proposals.find(item => item.id === proposalId);
  const previewExpired = !!preview && (!Number.isFinite(Date.parse(preview.expiresAt)) || Date.parse(preview.expiresAt) <= now);

  useEffect(() => {
    const current = ++sequence.current; let mounted = true;
    setState(null); setOptions(null); setError(''); setLoading(true); setEventsLoading(false);setPreview(null); setConsent(false); setProposalId(''); setDeliveryId('');
    const load = async () => {
      try {
        const result = await request<ProjectionState>('projection-state', 'GET', undefined, { ticketId: ticket.id });
        if (!validState(result, ticket)) throw new Error("进度记录状态与当前反馈无法核对，请刷新。");
        if (!mounted || current !== sequence.current) return;
        setState(result);
        // Only the owner may enumerate this device's local proposals or deliveries.
        if (own) {
          const local = await request<ProjectionOptions>('projection-options', 'GET', undefined, { ticketId: ticket.id });
          if (!validOptions(local, result)) throw new Error('本机可选记录与反馈来源无法核对，请刷新。');
          if (mounted && current === sequence.current) setOptions(local);
        }
      } catch (problem) { if (mounted && current === sequence.current) setError('读取状态失败。' + messageOf(problem)); }
      finally { if (mounted && current === sequence.current) setLoading(false); }
    };
    void load();
    return () => { mounted = false; sequence.current++; };
  }, [accountId, origin, ticket.id, ticket.ownerId, refreshToken,reload]);
  useEffect(() => { if (pending) { setPreview(null); setConsent(false); } }, [pending]);
  useEffect(() => { onPreviewChange(!!preview); return () => onPreviewChange(false); }, [!!preview, onPreviewChange]);

  async function prepare() {
    if (blocked || loading || !own || !state?.canPublish || !options?.available || !selectedProposal) return;
    const current = sequence.current;
    const value = await onPreview(state, proposalId, deliveryId || undefined);
    if (current === sequence.current && value) { setPreview(value); setConsent(false); }
  }
  async function transition(kind: 'withdraw-projection' | 'acknowledge-projection') {
    if (!state || !own || blocked || loading || state.revision < 1) return;
    if (kind === 'withdraw-projection' && !window.confirm("撤回会清除当前在线进度记录快照，保留必要操作结果与来源版本记录。确定撤回吗？")) return;
    await onCommand({ kind, operationId: crypto.randomUUID(), ticketId: ticket.id, expectedRevision: state.revision });
  }
  async function moreEvents(){
    if(!state?.nextCursor||eventsLoading||blocked)return;
    const current=sequence.current,original=state;setEventsLoading(true);
    try{
      const next=await request<ProjectionState>('projection-state','GET',undefined,{ticketId:ticket.id,before:original.nextCursor!});
      if(!validState(next,ticket)||next.revision!==original.revision)throw new Error("进度记录记录已变化，请刷新后查看。");
      if(current===sequence.current)setState(previous=>previous&&previous.revision===original.revision?{...previous,events:[...previous.events,...next.events.filter(event=>!previous.events.some(old=>old.id===event.id))],nextCursor:next.nextCursor}:previous);
    }catch(problem){if(current===sequence.current)setError(messageOf(problem));}
    finally{if(current===sequence.current)setEventsLoading(false);}
  }

  return <section className="feedback-projection" aria-label="设备进度记录">
    <h4>设备进度记录</h4>
    <button className="text-button" type="button" disabled={loading||blocked||!!preview} onClick={()=>setReload(value=>value+1)}>刷新进度记录与本机核对</button>
    <p>这里记录账号本人确认的设备快照。当前本机核对结果单独显示，批准、采用和修复执行遵循原本机授权。平台发布依据相应准入状态。</p>
    {loading && <p role="status">正在读取进度记录状态…</p>}
    {error && <p className="cloud-feedback-error" role="alert">{error}</p>}
    {state && <>
      <dl className="feedback-projection-summary"><div><dt>进度记录状态</dt><dd>{projectionNames[state.status]} · 版本 {state.revision}</dd></div>
        <div><dt>上报性质</dt><dd>账号本人确认的设备快照（{state.reporter}）</dd></div>
        <div><dt>服务端接收时间</dt><dd>{state.snapshot && state.reportedAt ? dateText(state.reportedAt) : '当前无上报快照'}</dd></div>
        <div><dt>本机当前核对</dt><dd>{localNames[state.localEvidenceStatus || 'not-checked']}</dd></div>
        <div><dt>进度记录已阅版本</dt><dd>{state.seenRevision}</dd></div></dl>
      {state.snapshot && <><SnapshotSummary snapshot={state.snapshot} /><details><summary>查看完整上报元数据</summary><ProjectionMetadata snapshot={state.snapshot} /></details></>}
      <details className="cloud-feedback-events"><summary>进度记录处理记录</summary>
        {!state.events.length&&<p>暂无进度记录处理记录。</p>}
        {state.events.map(event=><article key={event.id}><strong>{({PUBLISH_PROJECTION:'上报快照',WITHDRAW_PROJECTION:'撤回快照',ACKNOWLEDGE_PROJECTION:"进度记录已阅",FEEDBACK_SCOPE_CHANGED:'反馈范围变化，清除快照'} as Record<string,string>)[event.kind]||event.kind} · 版本 {event.revision}</strong><span>{dateText(event.at)}</span></article>)}
        {state.nextCursor&&<button className="text-button" type="button" disabled={eventsLoading||blocked} onClick={()=>void moreEvents()}>加载更早进度记录记录</button>}
      </details>
      {!own && <p>此反馈属于其他账号，仅可查看上报内容。</p>}
      {own && <>
        <div className="cloud-feedback-actions">
          {state.status === 'reported' && <button type="button" className="secondary" disabled={blocked || loading || !!preview} onClick={() => void transition('withdraw-projection')}>撤回进度记录</button>}
          {state.revision > 0 && <button type="button" className="secondary" disabled={blocked || loading || !!preview || state.seenRevision >= state.revision}
            onClick={() => void transition('acknowledge-projection')}>标记进度记录已阅</button>}
        </div>
        {!state.canPublish && <p>当前反馈没有可上报的关联来源，或正文状态不允许上报。</p>}
        {options && !options.available && <p>{options.reason || "当前环境不可读取本机记录。网页仅可查看、撤回进度记录和标记已阅。"}</p>}
        {state.canPublish && options?.available && !options.proposals.length && <p>关联的本机反馈尚无可选择的批准记录。</p>}
        {state.canPublish && options?.available && options.proposals.length > 0 && !preview && <div className="feedback-projection-select">
          <label>选择本机批准记录<select value={proposalId} disabled={blocked || loading} onChange={event => { setProposalId(event.target.value); setDeliveryId(''); }}>
            <option value="">请选择</option>{options.proposals.map(item => <option key={item.id} value={item.id}>{item.title} · {decisionNames[item.decision] || item.decision} · 版本 {item.revision}</option>)}</select></label>
          {selectedProposal && <label>选择本机交付记录（可不选）<select value={deliveryId} disabled={blocked || loading} onChange={event => setDeliveryId(event.target.value)}>
            <option value="">不选择交付</option>{selectedProposal.deliveries.map(item => <option key={item.id} value={item.id}>{item.title} · {evidenceNames[item.evidenceStatus] || item.evidenceStatus} · 版本 {item.revision}</option>)}</select></label>}
          <button className="secondary" type="button" disabled={blocked || loading || !proposalId} onClick={() => void prepare()}>预览所选元数据</button>
        </div>}
        {preview && preview.command.kind === 'publish-projection' && <div className="cloud-feedback-preview feedback-projection-preview">
          <h4>确认本次设备快照</h4><p>服务来源 {preview.origin} · 账号 <code>{preview.accountId}</code>。以下为本次设备采样，采样时间与本机当前核对分别记录。</p>
          <SnapshotSummary snapshot={preview.command.snapshot} /><details><summary>查看本次全部元数据</summary><ProjectionMetadata snapshot={preview.command.snapshot} /></details>
          <p>{PROJECTION_POLICY.notice}</p>
          <label className="cloud-feedback-check"><input type="checkbox" checked={consent} disabled={blocked || previewExpired} onChange={event => setConsent(event.target.checked)} />我已核对本次全部元数据，同意按上述规则上报设备快照。</label>
          {previewExpired && <p className="cloud-feedback-error" role="alert">预览已失效，请重新预览。</p>}
          <div className="cloud-feedback-actions"><button type="button" className="primary" disabled={blocked || !consent || previewExpired} onClick={() => void onConfirm(preview)}>确认上报快照</button>
            <button type="button" className="text-button" disabled={blocked} onClick={() => { setPreview(null); setConsent(false); }}>返回选择</button></div>
        </div>}
      </>}
    </>}
  </section>;
}
