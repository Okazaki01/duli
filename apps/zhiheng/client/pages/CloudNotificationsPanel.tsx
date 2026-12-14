import { useEffect, useRef, useState } from 'react';
import { notificationPageSchema, notificationReadSchema, notificationReceiptSchema,
  type CloudNotification, type NotificationOverview } from '../../../../packages/contracts/src/notifications';
import { api } from '../workspace';
import './CloudNotificationsPanel.css';

const kindNames: Record<CloudNotification['kind'], string> = {
  PROCESSING: '反馈进入处理中', RESOLVED: '反馈已解决', TEXT_EXPIRED: '反馈正文已到期', FEEDBACK_SCOPE_CHANGED: '反馈范围已变化',
};
const statusNames: Record<CloudNotification['currentStatus'], string> = {
  open: '待处理', processing: '处理中', resolved: '已解决', withdrawn: '已撤回', expired: '已过期',
};
const dateText = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value;
const errorText = (problem: unknown) => (problem as Error)?.message || '请稍后重试。';

type Props = {
  accountId: string;
  origin: string;
  enabled: boolean;
  onOpenTicket: (ticketId: string) => void;
  canOpenTicket?: boolean;
};

export default function CloudNotificationsPanel({ accountId, origin, enabled, onOpenTicket, canOpenTicket = true }: Props) {
  const [clientId] = useState(() => crypto.randomUUID());
  const [overview, setOverview] = useState<NotificationOverview | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false), [page, setPage] = useState(1);
  const [busy, setBusy] = useState(''), [valid, setValid] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const alive = useRef(false), epoch = useRef(0), lock = useRef<object | null>(null), validRef = useRef(false);
  const active = useRef(new Set<AbortController>()), overviewRef = useRef<NotificationOverview | null>(null);
  const cursors = useRef<(string | undefined)[]>([undefined]), unreadRef = useRef(false), pageRef = useRef(1);
  const current = (ticket: number) => alive.current && epoch.current === ticket;
  const view = overview?.accountId === accountId && overview.origin === origin ? overview : null;

  async function request<T>(path: string, method = 'GET', body?: unknown, query: Record<string, string> = {}) {
    const controller = new AbortController();
    active.current.add(controller);
    try {
      return await api<T>('/account/notifications/' + path + '?' + new URLSearchParams({ clientId, ...query }).toString(),
        method, body, controller.signal, false, accountId);
    } finally { active.current.delete(controller); }
  }
  function invalidate() {
    epoch.current++; active.current.forEach(controller => controller.abort()); active.current.clear();
    lock.current = null; validRef.current = false; overviewRef.current = null;
    cursors.current = [undefined]; pageRef.current = 1; unreadRef.current = false;
    setOverview(null); setValid(false); setBusy(''); setPage(1); setUnreadOnly(false); setNotice('');
  }
  async function loadPage(ticket: number, target: number, unread: boolean) {
    validRef.current = false; if (current(ticket)) setValid(false);
    try {
      const before = cursors.current[target - 1];
      if (target > 1 && !before) throw new Error('通知页码已失效，请刷新。');
      const raw = await request<NotificationOverview>('state', 'GET', undefined,
        { unread: unread ? '1' : '0', ...(before ? { before } : {}) });
      const parsed = notificationPageSchema.safeParse({ items: raw?.items, nextCursor: raw?.nextCursor, unreadCount: raw?.unreadCount });
      if (!parsed.success || raw.accountId !== accountId || raw.origin !== origin ||
          !notificationReadSchema.safeParse({ generation: raw.generation }).success ||
          new Set(parsed.data.items.map(item => item.id)).size !== parsed.data.items.length ||
          (unread && parsed.data.items.some(item => item.readAt !== null)))
        throw new Error('通知与当前账号或服务来源无法核对，请重新连接。');
      if (!current(ticket)) return false;
      const next: NotificationOverview = { ...parsed.data, accountId: raw.accountId, origin: raw.origin, generation: raw.generation };
      cursors.current = [...cursors.current.slice(0, target), next.nextCursor ?? undefined];
      pageRef.current = target; overviewRef.current = next; validRef.current = true;
      setPage(target); setOverview(next); setValid(true); setError('');
      return true;
    } catch (problem) {
      if (current(ticket)) { validRef.current = false; setValid(false); setError('读取通知失败，显示的信息可能已过期。' + errorText(problem)); }
      return false;
    }
  }
  async function run(name: string, work: (ticket: number) => Promise<void>) {
    if (!enabled || lock.current || !alive.current) return;
    const owner = {}, ticket = epoch.current; lock.current = owner; setBusy(name); setError(''); setNotice('');
    try { await work(ticket); }
    catch (problem) { if (current(ticket)) setError(errorText(problem)); }
    finally { if (lock.current === owner) { lock.current = null; if (current(ticket)) setBusy(''); } }
  }
  async function refresh() {
    await run('refresh', async ticket => { cursors.current = [undefined]; await loadPage(ticket, 1, unreadRef.current); });
  }
  async function changeFilter(unread: boolean) {
    await run('filter', async ticket => {
      unreadRef.current = unread; setUnreadOnly(unread); cursors.current = [undefined]; pageRef.current = 1;
      overviewRef.current = null; setOverview(null); setPage(1); await loadPage(ticket, 1, unread);
    });
  }
  async function move(target: number) {
    await run('page', async ticket => { await loadPage(ticket, target, unreadRef.current); });
  }
  async function markRead(item: CloudNotification) {
    if (!validRef.current || !overviewRef.current || item.readAt || !navigator.onLine) return;
    await run('read:' + item.id, async ticket => {
      const previous = overviewRef.current;
      if (!validRef.current || !previous) return;
      try {
        const result = notificationReceiptSchema.safeParse(await request<unknown>(encodeURIComponent(item.id) + '/read', 'PUT', { generation: previous.generation }));
        if (!result.success || result.data.id !== item.id || result.data.sourceRevision !== item.sourceRevision)
          throw new Error("返回的通知操作结果无法核对。");
        if (!current(ticket)) return;
        const confirmed: NotificationOverview = { ...previous,
          items: unreadRef.current ? previous.items.filter(entry => entry.id !== item.id) : previous.items.map(entry => entry.id === item.id ? { ...entry, readAt: result.data.readAt } : entry),
          unreadCount: Math.max(0, previous.unreadCount - 1) };
        overviewRef.current = confirmed; setOverview(confirmed);
        const refreshed = await loadPage(ticket, pageRef.current, unreadRef.current);
        if (current(ticket)) setNotice(refreshed ? "已标记这条通知已阅。反馈处理状态与进度记录已阅需在反馈详情中分别选择。" : '这条通知已标记已阅，但列表刷新失败，请稍后手动刷新。');
      } catch (problem) {
        if (current(ticket)) {
          validRef.current = false; setValid(false);
          setError('标记结果尚未确认，请先刷新收件箱核对；仍未读时可以再次标记。' + errorText(problem));
        }
      }
    });
  }

  useEffect(() => {
    alive.current = true; epoch.current++; validRef.current = false; overviewRef.current = null;
    cursors.current = [undefined]; pageRef.current = 1; unreadRef.current = false;
    setOverview(null); setValid(false); setPage(1); setUnreadOnly(false); setError(''); setNotice('');
    if (enabled) void refresh();
    const changed = () => { invalidate(); setError('账号会话已变化，请重新连接后刷新通知。'); };
    const becameOnline = () => setOnline(true), becameOffline = () => setOnline(false);
    window.addEventListener('duli-account-changed', changed); window.addEventListener('duli-web-auth-changed', changed);
    window.addEventListener('online', becameOnline); window.addEventListener('offline', becameOffline);
    return () => {
      alive.current = false; epoch.current++; active.current.forEach(controller => controller.abort()); active.current.clear(); lock.current = null;
      window.removeEventListener('duli-account-changed', changed); window.removeEventListener('duli-web-auth-changed', changed);
      window.removeEventListener('online', becameOnline); window.removeEventListener('offline', becameOffline);
    };
  }, [accountId, origin, enabled]);

  return <section className="panel cloud-notifications" aria-labelledby="cloud-notifications-heading">
    <div className="section-title"><div><h2 id="cloud-notifications-heading">云端通知</h2></div>
      <button className="text-button" type="button" disabled={!enabled || !!busy} onClick={() => void refresh()}>刷新通知</button></div>
    <p>这里只显示反馈相关的状态通知。打开反馈不会自动标记通知已阅。</p>
    {!enabled ? <p>当前账号服务尚未开放云端通知。</p> : <>
      {!online && <p className="cloud-notifications-warning" role="status">设备当前离线，通知可能无法更新。联网后可手动刷新。</p>}
      {error && <p className="cloud-notifications-error" role="alert">{error}</p>}
      {notice && <p className="cloud-notifications-notice" role="status">{notice}</p>}
      <div className="cloud-notifications-toolbar">
        <div><strong>未读 {view ? view.unreadCount : '—'} 条</strong>{view && !valid && <small> · 上次读取，可能已过期</small>}</div>
        <div className="cloud-notifications-filters" aria-label="通知筛选">
          <button type="button" className={!unreadOnly ? 'primary' : 'secondary'} aria-pressed={!unreadOnly} disabled={!!busy || !unreadOnly} onClick={() => void changeFilter(false)}>全部通知</button>
          <button type="button" className={unreadOnly ? 'primary' : 'secondary'} aria-pressed={unreadOnly} disabled={!!busy || unreadOnly} onClick={() => void changeFilter(true)}>仅看未读</button>
        </div>
      </div>
      {busy && !busy.startsWith('read:') && <p role="status">正在读取通知…</p>}
      {view && !view.items.length && !busy && <p>{unreadOnly ? '暂无未读通知。' : '暂无云端通知。'}</p>}
      {!view && !busy && !error && <p>通知尚未加载，请刷新。</p>}
      {!!view?.items.length && <div className="cloud-notifications-list">{view.items.map(item => <article className="cloud-notifications-item" key={item.id}>
        <div className="cloud-notifications-heading"><div><strong>{kindNames[item.kind]}</strong><span>{item.readAt ? '已读' : '未读'}</span></div><time dateTime={item.createdAt}>{dateText(item.createdAt)}</time></div>
        <p>{item.source === 'feedback' ? '反馈处理' : "修复进度记录"} · 历史版本 {item.sourceRevision}</p>
        <p>当前工单状态：{statusNames[item.currentStatus]} · 反馈编号 <code>{item.ticketId}</code></p>
        {item.readAt && <p>通知已阅时间：{dateText(item.readAt)}</p>}
        <div className="cloud-notifications-actions"><button className="secondary" type="button" disabled={!!busy || !valid || !canOpenTicket} onClick={() => onOpenTicket(item.ticketId)}>查看对应反馈</button>
          {!item.readAt && <button className="secondary" type="button" disabled={!!busy || !valid || !online} onClick={() => void markRead(item)}>{busy === 'read:' + item.id ? '正在标记…' : '标记通知已阅'}</button>}</div>
      </article>)}</div>}
      {!canOpenTicket && <p>当前账号服务尚未开放文字反馈详情。</p>}
      {view && <div className="cloud-notifications-pager" aria-label="通知分页"><button className="secondary" type="button" disabled={!!busy || !valid || page <= 1} onClick={() => void move(page - 1)}>上一页</button>
        <span>第 {page} 页 · 每页最多 50 条</span><button className="secondary" type="button" disabled={!!busy || !valid || !view.nextCursor} onClick={() => void move(page + 1)}>下一页</button></div>}
    </>}
  </section>;
}
