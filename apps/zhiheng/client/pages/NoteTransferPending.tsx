import { useEffect, useRef, useState } from 'react';
import type { NoteTransferPending, NoteTransferResult } from '../../shared/note-transfers';
import { api, useWorkspace } from '../workspace';
import './note-transfer.css';

export function transferMessage(result: NoteTransferResult) {
  if (result.status === 'UNKNOWN') return "尚未查到上次操作提交，记录继续保留。可核对保存的原文后，手动重试上次操作。";
  if (result.proof.deleted) return '原创建已确认成功，账号副本随后已被删除。';
  return result.proof.currentRevision > 1 ? '原创建已确认成功，账号副本已有后续修改。请刷新账号笔记查看当前内容。' : '原创建已确认成功，可刷新账号笔记查看。';
}
type Pending = NoteTransferPending & { sourceState: 'same' | 'changed' | 'deleted' };
export default function NoteTransferPendingPanel({ accountId, enabled }: { accountId: string; enabled: boolean }) {
  const [items, setItems] = useState<Pending[]>([]), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const { beginMutation, endMutation } = useWorkspace();
  const lock = useRef(false), generation = useRef(0);
  async function load() {
    const ticket = ++generation.current;
    const result = await api<{ items: Pending[]; accountId: string }>('/account/note-transfers', 'GET', undefined, undefined, false, accountId);
    if (ticket === generation.current && result.accountId === accountId) setItems(result.items);
  }
  useEffect(() => {
    if (enabled) void load().catch(error => setMessage(error.message));
    return () => { generation.current++; };
  }, [accountId, enabled]);
  async function act(item?: Pending, retry = false) {
    if (lock.current || !beginMutation()) return;
    lock.current = true; setBusy(true);
    try {
      if (item) {
        if (retry && !window.confirm("将按此处保存的标题与正文重发上次操作。即使本机原文已修改或删除，发送的仍是这份旧副本。确定继续吗？")) return;
        const result = await api<NoteTransferResult>('/account/note-transfers/reconcile', 'POST', {
          operationId: item.operationId, retry, ...(retry ? { requestHash: item.requestHash } : {}),
        }, undefined, false, accountId);
        setMessage(transferMessage(result));
      }
      await load();
    } catch (error) { setMessage((error as Error).message); }
    finally { lock.current = false; setBusy(false); endMutation(); }
  }
  if (!enabled) return null;
  if (!items.length && !message && !busy) return null;
  return <section className="panel note-transfers" aria-label="笔记待确认请求">
    <div className="section-title"><h2>笔记复制结果</h2><button className="text-button" disabled={busy} onClick={() => act()}>刷新待确认笔记</button></div>
    <p>查看笔记是否复制成功。重试前，请确认这里保存的笔记内容。</p>
    {message && <p className="note-feedback" role="status">{message}</p>}
    {!items.length ? <p>没有等待确认的笔记复制。</p> : items.map(item => <article key={item.operationId}>
      <h3>{item.request.title}</h3>
      <p>本机原文{item.sourceState === 'same' ? '仍为原版本' : item.sourceState === 'changed' ? '已有修改' : '已删除'} · {new Date(item.createdAt).toLocaleString()}</p>
      {item.legacy && <p>这条旧交换记录缺少历史原文。仅在创建摘要匹配时确认提交，未查到时保留待人工核对。</p>}
      <details><summary>{item.legacy ? '查看当前核对内容' : "查看上次提交的内容"}</summary>
        <pre>{item.request.body}</pre><small>操作编号 {item.operationId}</small>
        {!item.legacy && <div><button className="secondary" disabled={busy} onClick={() => act(item, true)}>重试此笔记上次操作</button></div>}
      </details>
      <button className="text-button" disabled={busy} onClick={() => act(item)}>核对此笔记上次操作</button>
    </article>)}
  </section>;
}
