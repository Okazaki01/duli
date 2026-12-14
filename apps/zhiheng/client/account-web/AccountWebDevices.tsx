import { useEffect, useState, type FormEvent } from 'react';
import { api, useWorkspace } from '../workspace';
import { revokeSession, sessions } from './api';
import { useAccountWeb } from './AccountWebEntry';
import CloudSecurityPanel from '../pages/CloudSecurityPanel';
import CloudFeedbackPanel from '../pages/CloudFeedbackPanel';
import CloudNotificationsPanel from '../pages/CloudNotificationsPanel';

type Device = { id: string; deviceLabel: string; createdAt: string; lastSeenAt: string; current: boolean };
export default function AccountWebDevices({ modal = false }: { modal?: boolean }) {
  const w = useWorkspace(), { user, signOut, capabilities } = useAccountWeb();
  const [name, setName] = useState(w.state.profile.displayName), [minutes, setMinutes] = useState(w.state.profile.dailyMinutes);
  const [ticketEntry, setTicketEntry] = useState<{ ticketId: string; nonce: string }>();
  const [devices, setDevices] = useState<Device[]>([]), [error, setError] = useState(''), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  async function load() { try { const result = await sessions(); setDevices(result.items); } catch (problem) { setError((problem as Error).message); } }
  useEffect(() => { if (!modal) void load(); }, [modal]);
  async function save(event: FormEvent) {
    event.preventDefault(); if (busy || !w.beginMutation()) return;
    setBusy(true); setError(''); setMessage('');
    try { await api('/profile', 'PUT', { ...w.state.profile, displayName: name, dailyMinutes: minutes }); await w.refresh(); setMessage('基础学习档案已保存到账号。'); }
    catch (problem) { setError((problem as Error).message); }
    finally { setBusy(false); w.endMutation(); }
  }
  async function revoke(device: Device) {
    if (busy || !window.confirm('确定退出此设备的账号会话吗？')) return;
    if (device.current) { await signOut(); return; }
    setBusy(true); setError('');
    try { await revokeSession(device.id); await load(); setMessage('设备会话已撤销。'); }
    catch (problem) { setError((problem as Error).message); }
    finally { setBusy(false); }
  }
  return <div className={modal ? 'modal-backdrop' : undefined}><section className={modal ? 'panel modal aw-profile' : 'aw-devices'} role={modal ? 'dialog' : undefined} aria-modal={modal || undefined} aria-label={modal ? '基础学习档案' : undefined}>
    <div className="section-title"><div><h1>{modal ? '基础学习档案' : '账号与设备'}</h1></div>{modal && <button className="text-button" onClick={() => w.setSettings(false)}>关闭</button>}</div>
    <p>当前账号 {user.displayName} · {user.email}</p><p>学习记录和笔记保存在此账号。桌面版的本机记录需要由你主动选择交换。</p>
    {error && <p role="alert" className="aw-error">{error}</p>}{message && <p role="status">{message}</p>}
    <section className="panel aw-device-panel"><h2>基础学习档案</h2><p>这里的修改保留现有建档配置。完整建档可预览考试安排与学习计划，并一起保存。</p><button className="secondary" onClick={()=>w.setSettings(true)}>完整学习建档</button>
      <form onSubmit={event => void save(event)}><label>学习称呼<input value={name} maxLength={24} required disabled={busy} onChange={event => setName(event.target.value)} /></label>
        <label>每日学习分钟<input type="number" value={minutes} min={10} max={480} required disabled={busy} onChange={event => setMinutes(Number(event.target.value))} /></label>
        <button className="primary" type="submit" disabled={busy}>保存基础档案</button></form></section>
    {!modal && <section className="panel aw-device-panel"><div className="section-title"><h2>登录设备</h2><button className="text-button" disabled={busy} onClick={() => void load()}>刷新</button></div>
      {devices.map(device => <div className="aw-device" key={device.id}><div><strong>{device.deviceLabel}{device.current ? ' · 当前设备' : ''}</strong><small>最近使用 {new Date(device.lastSeenAt).toLocaleString('zh-CN')}</small></div><button className="secondary" disabled={busy} onClick={() => void revoke(device)}>{device.current ? '退出当前设备' : '撤销会话'}</button></div>)}
      {!devices.length && <p>没有可显示的设备会话。</p>}<button className="secondary" disabled={busy} onClick={() => void signOut()}>退出账号</button></section>}
    {!modal && <CloudSecurityPanel key={'security-' + user.id + window.location.origin} accountId={user.id} origin={window.location.origin} enabled />}
    {!modal && <CloudNotificationsPanel key={'notifications-' + user.id + window.location.origin} accountId={user.id} origin={window.location.origin}
      enabled={capabilities.includes('account-notifications-v1')} canOpenTicket={capabilities.includes('account-feedback-v1')}
      onOpenTicket={ticketId => setTicketEntry({ ticketId, nonce: crypto.randomUUID() })} />}
    {!modal && <CloudFeedbackPanel key={'feedback-' + user.id + window.location.origin} accountId={user.id} origin={window.location.origin} enabled initialTicketEntry={ticketEntry}
      onTicketEntryConsumed={nonce => setTicketEntry(previous => previous?.nonce === nonce ? undefined : previous)} />}
  </section></div>;
}
