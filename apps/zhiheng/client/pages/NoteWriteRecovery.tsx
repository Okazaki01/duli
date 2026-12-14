import { useEffect, useRef, useState } from 'react';
import type { NoteWriteOverview, NoteWriteReceipt, NoteWriteRequest, NoteWriteResult, PendingNoteWrite } from '../../shared/note-writes';
import { api, ApiError, useWorkspace } from '../workspace';
import './note-write.css';

export type UncertainNoteWrite = { request: NoteWriteRequest; targetTitle: string };

const actionName = { create: '新建账号笔记', update: '修改账号笔记', delete: '删除账号笔记' } as const;

export function noteWriteReceiptMessage(receipt: NoteWriteReceipt): string {
  if (receipt.status === 'APPLIED') {
    return receipt.deleted ? '原删除请求已确认成功。请刷新列表查看账号当前状态。' : '原保存请求已确认成功。请刷新列表查看账号当前状态。';
  }
  switch (receipt.code) {
    case 'VERSION_CONFLICT': return "上次操作未执行，账号笔记已有新版本。请刷新列表核对，草稿会保留。";
    case 'NOT_FOUND': return "上次操作未执行，账号笔记不存在或已删除。草稿会保留。";
    case 'OPERATION_ID_RESERVED': return "上次操作未执行，操作编号已被占用。请刷新列表核对，草稿会保留。";
    case 'REVISION_EXHAUSTED': return "上次操作未执行，笔记版本已达到上限。草稿会保留。";
  }
}

type Props = {
  accountId: string;
  origin: string;
  enabled: boolean;
  refreshKey: number;
  disabled?: boolean;
  uncertain: UncertainNoteWrite | null;
  onPendingChange: (pending: boolean | null, refreshKey: number) => void;
  onUncertainResolved: (operationId: string) => void;
  onResolved: (receipt: NoteWriteReceipt, request: NoteWriteRequest) => void | Promise<void>;
  onRestoreDraft: (request: NoteWriteRequest) => void;
};

function RequestFields({ request, title }: { request: NoteWriteRequest; title: string }) {
  return <div className="note-write-recovery__details">
    <dl>
      <div><dt>动作</dt><dd>{actionName[request.kind]}</dd></div>
      <div><dt>标题</dt><dd>{request.kind === 'delete' ? title || '未记录标题' : request.title}</dd></div>
      {request.kind !== 'create' && <>
        <div><dt>目标笔记 ID</dt><dd>{request.noteId}</dd></div>
        <div><dt>原版本</dt><dd>{request.expectedRevision}</dd></div>
      </>}
      <div><dt>操作编号</dt><dd>{request.operationId}</dd></div>
    </dl>
    {request.kind !== 'delete' && <><p>保存的正文</p><pre>{request.body}</pre></>}
  </div>;
}

export default function NoteWriteRecovery({ accountId, origin, enabled, refreshKey, disabled = false, uncertain,
  onPendingChange, onUncertainResolved, onResolved, onRestoreDraft }: Props) {
  const { beginMutation, endMutation } = useWorkspace();
  const [overview, setOverview] = useState<NoteWriteOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [loadError, setLoadError] = useState('');
  const locked = useRef(false), generation = useRef(0), identity = useRef(0), mounted = useRef(false);
  // Callback changes in the parent must not cause another fetch.
  const callbacks = useRef({ onPendingChange, onUncertainResolved, onResolved });
  callbacks.current = { onPendingChange, onUncertainResolved, onResolved };

  async function load() {
    const ticket = ++generation.current;
    setLoading(true);
    setLoadError('');
    callbacks.current.onPendingChange(null, refreshKey);
    try {
      const next = await api<NoteWriteOverview>('/account/note-writes', 'GET', undefined, undefined, false, accountId);
      if (ticket !== generation.current) return;
      if (next.accountId !== accountId || next.origin !== origin) throw new Error('恢复记录与当前账号或服务不匹配，请重新连接后核对。');
      setOverview(next);
      callbacks.current.onPendingChange(!!next.pending || !!next.delivery, refreshKey);
    } catch (error) {
      if (ticket !== generation.current) return;
      setLoadError((error as Error)?.message || '恢复记录读取失败。');
      callbacks.current.onPendingChange(null, refreshKey);
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    identity.current++;
    void load();
    return () => { generation.current++; identity.current++; };
  }, [accountId, origin, enabled, refreshKey]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function exclusive(work: (current: () => boolean) => Promise<void>) {
    if (locked.current || disabled || !beginMutation()) return;
    const ticket = identity.current;
    const current = () => ticket === identity.current;
    locked.current = true; setBusy(true); setMessage('');
    try { await work(current); }
    catch (error) { if (current()) setMessage((error as Error)?.message || '操作未完成，请核对后重试。'); }
    finally { locked.current = false; if (mounted.current) setBusy(false); endMutation(); }
  }

  async function reconcile(item: PendingNoteWrite, retry: boolean) {
    await exclusive(async current => {
      if (retry && !window.confirm('将按展开的原动作、原版本与保存的原文，使用原操作编号重试。确定继续吗？')) return;
      try {
        const result = await api<NoteWriteResult>('/account/note-writes/reconcile', 'POST', {
          operationId: item.request.operationId, retry, ...(retry ? { requestHash: item.requestHash } : {}),
        }, undefined, false, accountId);
        if (!current()) return;
        if (result.status === 'UNKNOWN') setMessage("尚未查到上次操作的结果，记录继续保留。请核对上次操作后决定是否重试。");
        else {
          if (result.receipt.operationId !== item.request.operationId || result.receipt.kind !== item.request.kind)
            throw new Error("返回的操作结果与上次操作不一致，记录继续保留。");
          setMessage(noteWriteReceiptMessage(result.receipt));
          callbacks.current.onUncertainResolved(item.request.operationId);
          await callbacks.current.onResolved(result.receipt, item.request);
        }
        if (current()) await load();
      } catch (error) {
        if (!current()) return;
        if (error instanceof ApiError && error.status === 404) {
          setMessage("尚未查到上次操作的结果，记录继续保留。请核对上次操作后决定是否重试。");
          return;
        }
        await load();
        throw error;
      }
    });
  }

  async function retryUncertain(item: UncertainNoteWrite) {
    await exclusive(async current => {
      if (!window.confirm('将使用展开的原动作、原版本和原文，按原操作编号重试。确定继续吗？')) return;
      let result: NoteWriteResult;
      try { result = await api<NoteWriteResult>('/account/note-writes', 'POST', item, undefined, false, accountId); }
      catch (error) { if (current()) await load(); throw error; }
      if (!current()) return;
      if (result.status === 'UNKNOWN') setMessage("结果仍未确认，上次操作继续保留。");
      else {
        if (result.receipt.operationId !== item.request.operationId || result.receipt.kind !== item.request.kind)
          throw new Error("返回的操作结果与上次操作不一致，上次操作继续保留。");
        callbacks.current.onUncertainResolved(item.request.operationId);
        setMessage(noteWriteReceiptMessage(result.receipt));
        await callbacks.current.onResolved(result.receipt, item.request);
      }
      if (current()) await load();
    });
  }

  async function acknowledge(item: PendingNoteWrite & { receipt: NoteWriteReceipt }) {
    await exclusive(async current => {
      try {
        await api('/account/note-writes/acknowledge', 'POST', {
          operationId: item.request.operationId, requestHash: item.requestHash,
        }, undefined, false, accountId);
      } catch (error) { if (current()) await load(); throw error; }
      if (!current()) return;
      callbacks.current.onUncertainResolved(item.request.operationId);
      setMessage('已确认查看原操作结果。账号笔记以当前列表为准。');
      await callbacks.current.onResolved(item.receipt, item.request);
      if (current()) await load();
    });
  }

  const pending = overview?.pending;
  const delivery = overview?.delivery;
  const separateUncertain = uncertain && pending?.request.operationId !== uncertain.request.operationId && delivery?.request.operationId !== uncertain.request.operationId ? uncertain : null;
  const controlsDisabled = disabled || busy || loading;
  if (enabled && overview && !pending && !delivery && !separateUncertain && !loading && !loadError && !overview.rejectedDrafts.length) {
    return <div className="ux-status" role="status"><span>{message || '笔记保存状态正常'}</span>
      <button className="text-button" disabled={controlsDisabled} onClick={() => void exclusive(load)}>刷新状态</button></div>;
  }
  return <section className="panel note-write-recovery" aria-label="待确认的笔记操作">
    <div className="section-title"><h2>待确认的笔记操作</h2>
      <button className="text-button" type="button" disabled={controlsDisabled} onClick={() => void exclusive(load)}>重新查看结果</button></div>
    <p>先查看上次操作结果。需要重试时，请核对上次提交的内容。</p>
    {!enabled && <p>当前服务尚不支持直接写入的持久恢复。旧版保存或删除结果不明时，请先刷新账号笔记核对；完整上次操作核对需升级服务。</p>}
    {!enabled && (pending || uncertain) && <p className="account-error">此账号仍有未确认的原写入请求。请恢复原服务的写入恢复能力，再核对该请求；在此之前暂停新的笔记写入。</p>}
    {message && <p className="note-feedback" role="status">{message}</p>}
    {loadError && <p className="account-error" role="alert">{loadError} 请刷新恢复状态；读取前暂停新的笔记写入。</p>}
    {loading && <p role="status">正在读取写入恢复状态…</p>}
    {overview && <dl className="note-write-recovery__scope"><div><dt>目标服务</dt><dd>{overview.origin}</dd></div><div><dt>账号 ID</dt><dd>{overview.accountId}</dd></div></dl>}
    {overview && !pending && !delivery && !separateUncertain && !loading && !loadError && <p>笔记操作已处理完毕。</p>}
    {pending && <article className="note-write-recovery__item">
      <h3>{actionName[pending.request.kind]} · 结果待核对</h3>
      <p>上次操作保存于 {new Date(pending.createdAt).toLocaleString()}。在处理完成前，不能开始新的账号笔记写入。</p>
      <button className="secondary" type="button" disabled={controlsDisabled || !enabled} onClick={() => void reconcile(pending, false)}>查看上次操作结果</button>
      <details className="note-write-recovery__retry"><summary>查看上次内容并重试</summary>
        <RequestFields request={pending.request} title={pending.targetTitle} />
        <button className="secondary" type="button" disabled={controlsDisabled || !enabled} onClick={() => void reconcile(pending, true)}>确认重试上次操作</button>
      </details>
    </article>}
    {delivery && <article className="note-write-recovery__item">
      <h3>{actionName[delivery.request.kind]} · 已有结果，待确认</h3>
      <p role="status">{noteWriteReceiptMessage(delivery.receipt)}</p>
      <details><summary>查看上次提交的内容</summary><RequestFields request={delivery.request} title={delivery.targetTitle} /></details>
      <button className="secondary" type="button" disabled={controlsDisabled} onClick={() => void acknowledge(delivery)}>我已看到结果</button>
    </article>}
    {separateUncertain && <article className="note-write-recovery__item">
      <h3>{actionName[separateUncertain.request.kind]} · 本次提交的回复未收到</h3>
      <p>本机尚未显示这次请求的恢复记录。可核对下方保留的上次操作，并按同一操作编号重试；在取得结果前不会建立新请求。</p>
      <details className="note-write-recovery__retry"><summary>查看上次内容并重试</summary>
        <RequestFields request={separateUncertain.request} title={separateUncertain.targetTitle} />
        <button className="secondary" type="button" disabled={controlsDisabled || !enabled || !!pending || !!delivery || !overview || !!loadError} onClick={() => void retryUncertain(separateUncertain)}>确认重试上次操作</button>
      </details>
    </article>}
    {!!overview?.rejectedDrafts.length && <div className="note-write-recovery__drafts">
      <h3>未执行请求的原稿</h3>
      <p>这些新建或修改请求已被拒绝，原稿保存在本机。确认已阅结果后，仍可展开并重新载入草稿。</p>
      {overview.rejectedDrafts.map(item => <details key={item.request.operationId}>
        <summary>{item.targetTitle || '未命名原稿'}</summary>
        <RequestFields request={item.request} title={item.targetTitle} />
        <button className="secondary" type="button" disabled={controlsDisabled} onClick={() => onRestoreDraft(item.request)}>将这份原稿载入编辑框</button>
      </details>)}
    </div>}
  </section>;
}
