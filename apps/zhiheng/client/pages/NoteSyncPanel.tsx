import { useEffect, useState } from 'react';
import { api, useWorkspace, type AccountNote } from '../workspace';

type Link = { id: string; localId: string; cloudId: string; generation: string; phase: string; message: string; enabled: boolean; pending?: { request: unknown; requestHash: string; generation: string } };
type Preview = { id: string; fingerprint: string; title: string; bytes: number; localId: string; cloudId: string; origin: string; accountId: string };
export default function NoteSyncPanel({ accountId, origin, enabled }: { accountId: string; origin: string; enabled: boolean }) {
  const w = useWorkspace();
  const [links, setLinks] = useState<Link[]>([]), [notes, setNotes] = useState<AccountNote[]>([]), [cursor, setCursor] = useState<string | null>(null);
  const [localId, setLocalId] = useState(''), [cloudId, setCloudId] = useState(''), [preview, setPreview] = useState<Preview | null>(null);
  const [consent, setConsent] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const request = <T,>(path: string, method = 'GET', body?: unknown) => api<T>('/account/note-sync' + path, method, body, undefined, false, accountId);
  async function load() {
    const result = await request<{ items: Link[] }>(''); setLinks(result.items);
  }
  async function page(next?: string) {
    const value = await api<{ items: AccountNote[]; nextCursor: string | null }>('/account/notes-page' + (next ? '?cursor=' + encodeURIComponent(next) : ''), 'GET', undefined, undefined, false, accountId);
    setNotes(previous => next ? [...new Map([...previous, ...value.items].map(note => [note.id, note])).values()] : value.items); setCursor(value.nextCursor);
  }
  useEffect(() => { if (enabled) void Promise.all([load(), page()]).catch(e => setError((e as Error).message)); }, [accountId, origin, enabled]);
  async function act(work: () => Promise<void>) {
    if (busy || !w.beginMutation()) return;
    setBusy(true); setError('');
    try { await work(); await load(); await w.refresh(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); w.endMutation(); }
  }
  if (!enabled) return null;
  return <section className="panel" aria-labelledby="note-sync-heading">
    <div className="section-title"><h2 id="note-sync-heading">逐条笔记持续同步</h2><button className="secondary" disabled={busy || w.workspaceBusy} onClick={() => void act(async () => { await request('/check', 'POST'); })}>检查所选笔记</button></div>
    <p>先复制笔记，使两端内容一致，再选择一对笔记。启用后，每隔约 30 秒检查这一对笔记的修改和删除。</p>
    {error && <p role="alert" className="lc-error">{error}</p>}
    <div className="form-grid">
      <label>本机笔记<select value={localId} disabled={busy} onChange={e => { setLocalId(e.target.value); setPreview(null); setConsent(false); }}><option value="">选择本机笔记</option>{w.state.notes.map(note => <option key={note.id} value={note.id}>{note.title}</option>)}</select></label>
      <label>账号笔记<select value={cloudId} disabled={busy} onChange={e => { setCloudId(e.target.value); setPreview(null); setConsent(false); }}><option value="">选择账号笔记</option>{notes.map(note => <option key={note.id} value={note.id}>{note.title}</option>)}</select></label>
    </div>
    <div className="button-row">{cursor && <button className="secondary" disabled={busy} onClick={() => void act(() => page(cursor))}>加载更多账号笔记</button>}<button className="secondary" disabled={busy || !localId || !cloudId || w.workspaceBusy} onClick={() => void act(async () => { setPreview(await request<Preview>('/preview', 'POST', { localId, cloudId })); setConsent(false); })}>预览这对笔记</button></div>
    {preview && <div className="lc-notice"><h3>{preview.title}</h3><p>{preview.origin} · 账号 {preview.accountId} · 正文约 {preview.bytes.toLocaleString()} 字节</p><p>本机 {preview.localId}<br />账号 {preview.cloudId}</p><label className="checkbox-row"><input type="checkbox" checked={consent} disabled={busy} onChange={e => setConsent(e.target.checked)} />允许这一对笔记后续双向修改及删除传播，两端冲突时暂停。</label><button className="primary" disabled={!consent || busy || w.workspaceBusy} onClick={() => void act(async () => { await request('/enable', 'POST', { id: preview.id, fingerprint: preview.fingerprint, authorizeChangesAndDeletion: true }); setPreview(null); setConsent(false); })}>启用这对笔记同步</button></div>}
    {links.map(link => <article className="note-card" key={link.id}><h3>{w.state.notes.find(note => note.id === link.localId)?.title ?? '本机笔记已删除'}</h3><p>{link.message}</p><small>本机 {link.localId} · 账号 {link.cloudId}</small><div className="button-row">{link.enabled && <button className="secondary" disabled={busy} onClick={() => void act(async () => { await request('/disable', 'POST', { id: link.id }); })}>停止同步</button>}{link.pending && <><button className="secondary" disabled={busy} onClick={() => void act(async () => { const result = await request<{ status: string }>('/reconcile', 'POST', { id: link.id, retry: false }); if (result.status === 'UNKNOWN') w.setToast("尚未查到提交，上次操作继续保留。"); })}>核对上次操作</button><button className="secondary" disabled={busy} onClick={() => { if (window.confirm('确认按保存的原内容、原编号重试这一条笔记请求吗？')) void act(async () => { await request('/reconcile', 'POST', { id: link.id, retry: true, requestHash: link.pending!.requestHash }); }); }}>确认重试上次操作</button><button className="secondary" disabled={busy} onClick={() => { if (window.confirm("只有服务恢复标记已变化时才能隔离旧请求。隔离后需要重新核对两端笔记，继续吗？")) void act(async () => { await request('/retire', 'POST', { id: link.id, confirmUnknown: true }); }); }}>隔离恢复前旧请求</button></>}</div>{link.pending && <details><summary>查看保存的上次操作</summary><pre>{JSON.stringify(link.pending.request, null, 2)}</pre></details>}</article>)}
    {!links.length && <p className="lc-muted">尚未建立笔记同步关系。</p>}
  </section>;
}
