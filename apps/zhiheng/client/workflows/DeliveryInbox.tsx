import { useState } from 'react';
import { DeliveryCard, PendingDelivery, useDeliveryActions, useDeliveryState } from '../developer-bridge/RepairDeliveryPanel';

/** Local delivery notices stay separate from the review center's existing modules. */
export default function DeliveryInbox({ onOpenFeedback }: { onOpenFeedback?: (ticketId: string) => void }) {
  const [open, setOpen] = useState(true);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const { state, loading, error, refresh } = useDeliveryState(undefined, true);
  const actions = useDeliveryActions('inbox', () => { void refresh(); });
  const deliveries = state?.deliveries.filter(value => !unreadOnly || value.unread) ?? [];

  return <section className="rd-panel rd-inbox" aria-label="修复交付通知">
    <button type="button" className="rd-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span><small>DELIVERY / INBOX</small><strong>修复交付通知</strong><em>查看结果、证据与用户采用记录</em></span>
      <b>{state ? state.unread + ' 条未读' : '读取中'} · {open ? '收起 −' : '展开 +'}</b>
    </button>
    {open && <div className="rd-body">
      <p className="rd-intro">交付记录由反馈中的修复证据生成。已阅与人工采用分别记录。</p>
      {error && <p className="rd-error" role="alert">{error}</p>}
      {actions.error && <p className="rd-error" role="alert">{actions.error}</p>}
      {actions.notice && <p className="rd-notice" role="status">{actions.notice}</p>}
      <PendingDelivery pending={actions.pending} busy={actions.busy} retry={actions.retry} finish={actions.finishPending} refresh={() => void refresh()}/>
      <div className="rd-section">
        <div className="rd-section-heading"><div><small>LOCAL HISTORY</small><h4>交付历史</h4></div>
          <div className="rd-actions"><label className="rd-check rd-filter"><input type="checkbox" checked={unreadOnly} onChange={event => setUnreadOnly(event.target.checked)}/>只看未读</label>
            <button type="button" disabled={loading} onClick={() => void refresh()}>{loading ? '正在刷新…' : '刷新状态'}</button></div>
        </div>
        {!state ? <p className="rd-empty">{error ? '请刷新以查看通知。' : '正在读取通知…'}</p> : !deliveries.length
          ? <p className="rd-empty">{unreadOnly ? '当前没有未读交付通知。' : '暂无修复交付记录。'}</p>
          : deliveries.map(value => <DeliveryCard key={value.record.id} value={value} busy={actions.busy}
            pending={!!actions.pending} submit={actions.submit} onOpenFeedback={onOpenFeedback}/>)}
        <p className="rd-muted">导出文件包含交付说明与用户验证说明，请按需保存。</p>
      </div>
    </div>}
  </section>;
}
