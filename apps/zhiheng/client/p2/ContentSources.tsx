import { useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import type { CollectionImportResult, CollectionPreview } from '../../shared/content-collections';
import type {
  ContentSourceCard, ContentSourceRecord, ContentSourceSnapshot, SignedCollectionPreview,
  SourceCardPreview, WithdrawalPreview,
} from '../../shared/content-sources';
import type { UpdatePreview } from '../../shared/content-issuer';
import { api, ApiError, useWorkspace } from '../workspace';
import { CollectionContents } from './ContentCollections';
import { readWithdrawal, WithdrawalEntries } from './ContentIssuer';

export type SourceFilePreview =
  | { kind: 'source'; value: SourceCardPreview }
  | { kind: 'collection'; value: SignedCollectionPreview }
  | { kind: 'withdrawal'; value: WithdrawalPreview }
  | { kind: 'update'; value: UpdatePreview };

function downloadSource(card: ContentSourceCard) {
  const blob = new Blob([JSON.stringify(card, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `资料来源-${card.fingerprint.slice(0, 16)}.json`;
  document.body.appendChild(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 30000); }
}

function displayDate(value: string) {
  return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function errorMessage(error: unknown, unknownResult: string) {
  return error instanceof ApiError && error.status < 500 && error.status !== 408 && error.status !== 429
    ? error.message
    : unknownResult;
}

export default function ContentSources({ refreshKey, onChanged }: { refreshKey: number; onChanged?: () => void }) {
  const workspace = useWorkspace();
  const [snapshot, setSnapshot] = useState<ContentSourceSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const requestId = useRef(0);
  const mounted = useRef(true);
  const busy = pending || workspace.workspaceBusy;

  async function load() {
    const request = ++requestId.current;
    setLoading(true);
    setError('');
    try {
      const next = await api<ContentSourceSnapshot>('/learning/sources');
      if (mounted.current && requestId.current === request) setSnapshot(next);
    } catch (failure) {
      if (mounted.current && requestId.current === request) {
        setError(failure instanceof Error ? failure.message : '暂时无法读取资料来源，请重试。');
      }
    } finally {
      if (mounted.current && requestId.current === request) setLoading(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; requestId.current++; };
  }, [refreshKey]);

  async function changeActive(source: ContentSourceRecord) {
    if (busy || !workspace.beginMutation()) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      await api(`/learning/sources/${encodeURIComponent(source.card.fingerprint)}/active`, 'PUT', {
        active: !source.active, revision: source.revision, acknowledge: true,
      });
      const results = await Promise.allSettled([workspace.refresh(), load()]);
      onChanged?.();
      if (mounted.current) setNotice(results.some(result => result.status === 'rejected')
        ? '来源状态已保存，请刷新页面查看。'
        : source.active ? '已停止接受此来源的新资料。' : '已重新启用此来源。');
    } catch (failure) {
      if (mounted.current) setError(errorMessage(failure, '来源状态暂时没有确认，请刷新后重试。'));
    } finally {
      if (mounted.current) setPending(false);
      workspace.endMutation();
    }
  }

  return <section className="p2-import p2-sources" aria-label="资料来源">
    <details>
      <summary>资料来源</summary>
      <p>导入来源说明，核对完整指纹后登记。签名与本机已收到的撤回通知会显示在资料中。</p>
      {loading && <p role="status">正在读取资料来源…</p>}
      {error && <div><p className="p2-error" role="alert">{error}</p><button type="button" className="secondary" disabled={busy || loading} onClick={() => void load()}>重新读取</button></div>}
      {notice && <p role="status">{notice}</p>}
      {snapshot && snapshot.sources.length === 0 && <p>尚未登记来源。可在下方选择来源说明 JSON。</p>}
      {snapshot?.sources.map(source => {
        const withdrawal = snapshot.withdrawals.find(item => item.fingerprint === source.card.fingerprint);
        return <details className="p2-source-card" key={source.card.fingerprint}>
          <summary>{source.card.name} · {source.active ? '已启用' : '已停用'}</summary>
          <p>来源指纹</p><code className="p2-source-fingerprint">{source.card.fingerprint}</code>
          <p>适用资料 ID</p><p className="p2-source-fingerprint">{source.card.packIds.join('、')}</p>
          {withdrawal ? <div>
            <p>已收到撤回通知，序号 {withdrawal.sequence}，接收时间 {displayDate(withdrawal.receivedAt)}</p>
            {withdrawal.entries.length ? <ul>{withdrawal.entries.map(entry => <li key={`${entry.packKey}/${entry.digest}`}>
              {entry.packKey} · {entry.reason}
            </li>)}</ul> : <p>该通知没有撤回条目。</p>}
          </div> : <p>本机尚未收到此来源的撤回通知。</p>}
          <div className="p2-source-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => downloadSource(source.card)}><Download size={15}/>下载来源说明</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void changeActive(source)}>
              {source.active ? '停用此来源' : '重新启用此来源'}
            </button>
          </div>
        </details>;
      })}
    </details>
  </section>;
}

export function SourceFileModal({ preview, onClose, onApplied }: {
  preview: SourceFilePreview;
  onClose: () => void;
  onApplied: () => void;
}) {
  const workspace = useWorkspace();
  const [enteredFingerprint, setEnteredFingerprint] = useState('');
  const [acknowledge, setAcknowledge] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const busy = pending || workspace.workspaceBusy;
  const canConfirm = acknowledge && (preview.kind !== 'source' ||
    enteredFingerprint.trim().toLowerCase() === preview.value.card.fingerprint);

  async function apply() {
    if (!canConfirm || busy || !workspace.beginMutation()) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      let message: string;
      if (preview.kind === 'source') {
        await api('/learning/sources/register', 'POST', {
          card: preview.value.card, fingerprint: preview.value.fingerprint,
          expectedFingerprint: enteredFingerprint.trim().toLowerCase(), acknowledge: true,
        }, AbortSignal.timeout(30000));
        message = '来源已登记。可以选择该来源的签名资料集。';
      } else if (preview.kind === 'collection') {
        const result = await api<CollectionImportResult>('/learning/sources/collections/import', 'POST', {
          file: preview.value.file, fingerprint: preview.value.fingerprint, acknowledge: true,
        }, AbortSignal.timeout(30000));
        message = result.reused ? '签名资料集已导入，本次未重复添加。'
          : `签名资料集已导入，新增 ${result.added} 个版本，保留 ${result.existing} 个已有版本。`;
      } else if (preview.kind === 'withdrawal') {
        const result = await api<{ sequence: number; reused: boolean }>('/learning/sources/withdrawals/import', 'POST', {
          file: preview.value.file, fingerprint: preview.value.fingerprint, acknowledge: true,
        }, AbortSignal.timeout(30000));
        message = result.reused ? `撤回通知 ${result.sequence} 已接收。` : `已接收撤回通知 ${result.sequence}。`;
      } else {
        const result = await api<{ keys: string[]; added: number; existing: number; withdrawalSequence: number; reused: boolean }>('/learning/updates/import', 'POST', {
          file: preview.value.file, fingerprint: preview.value.fingerprint, acknowledge: true,
        }, AbortSignal.timeout(30000));
        message = result.reused ? '此更新已接收，本次未重复添加。'
          : `更新已接收，新增 ${result.added} 个版本，保留 ${result.existing} 个已有版本，撤回通知序号 ${result.withdrawalSequence}。`;
      }
      try {
        await workspace.refresh();
        workspace.setToast(message);
        onApplied();
      } catch {
        setNotice(`${message}请刷新页面查看。`);
      }
    } catch (failure) {
      setError(errorMessage(failure, '结果暂时没有确认，请保留当前预览并再次确认。'));
    } finally {
      setPending(false);
      workspace.endMutation();
    }
  }

  const title = preview.kind === 'source' ? '核对资料来源'
    : preview.kind === 'collection' ? '确认签名资料集' : preview.kind === 'withdrawal' ? '确认撤回通知' : '确认签名更新';
  const updateWithdrawal = preview.kind === 'update' ? readWithdrawal(preview.value.file.withdrawal.statement.payloadBase64) : null;
  return <div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-source-file-title">
    <h2 id="p2-source-file-title">{title}</h2>
    {preview.kind === 'source' && <>
      <p>来源名称 {preview.value.card.name}</p>
      <p>来源指纹</p><code className="p2-source-fingerprint">{preview.value.card.fingerprint}</code>
      <p>此来源可管理的资料 ID</p><p className="p2-source-fingerprint">{preview.value.card.packIds.join('、')}</p>
      <p>{preview.value.affectedKeys.length ? `本机已有 ${preview.value.affectedKeys.length} 个相关版本：${preview.value.affectedKeys.join('、')}` : '本机暂无此范围内的资料版本。'}</p>
      {preview.value.existing && <p>此来源已登记，确认后会核对现有登记。</p>}
      <label className="p2-source-input">从可信渠道核对的完整指纹
        <input aria-label="核对来源指纹" value={enteredFingerprint} maxLength={64} disabled={busy}
          onChange={event => setEnteredFingerprint(event.target.value)} autoComplete="off"/>
      </label>
      <p className="p2-note">请通过与资料文件不同的可信渠道核对指纹及范围，再登记此来源。</p>
    </>}
    {preview.kind === 'collection' && <>
      <p>已登记来源 {preview.value.sourceName} · 签名核对通过</p>
      <p>来源指纹</p><code className="p2-source-fingerprint">{preview.value.file.statement.sourceFingerprint}</code>
      <p>将新增 {preview.value.added} 个版本，保留已有 {preview.value.existing} 个版本。</p>
      <CollectionContents mode="export" preview={{
        collection: preview.value.file.collection, fingerprint: preview.value.fingerprint,
        added: preview.value.added, existing: preview.value.existing, entries: [],
      } satisfies CollectionPreview}/>
    </>}
    {preview.kind === 'withdrawal' && <>
      <p>已登记来源 {preview.value.sourceName} · 签名核对通过</p>
      <p>通知序号 {preview.value.statement.sequence} · 发布 {displayDate(preview.value.statement.issuedAt)}</p>
      {preview.value.alreadyReceived && <p>本机已接收此通知。</p>}
      {preview.value.statement.entries.length ? <ul className="p2-source-withdrawals">{preview.value.statement.entries.map(entry =>
        <li key={`${entry.packKey}/${entry.digest}`}><strong>{entry.packKey}</strong><br/>{entry.reason}<br/><span>内容摘要 {entry.digest}</span></li>)}</ul>
        : <p>此通知没有撤回条目。</p>}
      <p>{preview.value.affectedKeys.length ? `本机受影响的版本：${preview.value.affectedKeys.join('、')}` : '本机当前没有受影响的已安装版本。'}</p>
      <p>应用后，受影响版本的历史内容和学习记录可只读回看。</p>
    </>}
    {preview.kind === 'update' && <>
      <p>已登记来源 {preview.value.sourceName} · 签名核对通过</p>
      <p>撤回通知序号 {preview.value.withdrawalSequence}</p>
      <WithdrawalEntries statement={updateWithdrawal}/>
      <p>{preview.value.affectedKeys.length ? `本机受影响的版本：${preview.value.affectedKeys.join('、')}` : '本机当前没有受影响的已安装版本。'}</p>
      <p>将新增 {preview.value.added} 个版本，保留已有 {preview.value.existing} 个版本。</p>
      {preview.value.file.collection ? <CollectionContents mode="export" preview={{
        collection: preview.value.file.collection.collection, fingerprint: preview.value.fingerprint,
        added: preview.value.added, existing: preview.value.existing, entries: [],
      } satisfies CollectionPreview}/> : <p>本次更新仅包含撤回通知。</p>}
      <p>应用后，受影响版本的历史内容和学习记录可只读回看。</p>
    </>}
    {error && <p className="p2-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <label className="p2-check"><input type="checkbox" checked={acknowledge} disabled={busy} onChange={event => setAcknowledge(event.target.checked)}/>
      {preview.kind === 'source' ? '我已核对来源指纹及资料范围。'
        : preview.kind === 'collection' ? '我已查看资料内容、来源及使用授权。'
          : preview.kind === 'withdrawal' ? '我已查看撤回范围及原因。' : '我已核对更新内容、来源和撤回范围。'}
    </label>
    <div className="p2-actions">
      <button type="button" className="secondary" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="primary" disabled={!canConfirm || busy || (preview.kind === 'update' && !updateWithdrawal)} onClick={() => void apply()}>
        {pending ? '正在处理…' : preview.kind === 'source' ? '登记来源' : preview.kind === 'collection' ? '确认导入签名资料集' : preview.kind === 'withdrawal' ? '接收撤回通知' : '确认接收更新'}
      </button>
    </div>
  </section></div>;
}
