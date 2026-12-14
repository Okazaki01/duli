import { useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { collectionMaxEntries, type CollectionFile, type CollectionImportResult, type CollectionPreview } from '../../shared/content-collections';
import { unitNames, type InstalledPack } from '../../shared/p2-contracts';
import { api, ApiError, useWorkspace } from '../workspace';

type ReviewProps = {
  preview: CollectionPreview;
  mode: 'export' | 'import';
};

export function CollectionContents({ preview, mode }: ReviewProps) {
  const { collection } = preview;
  return <div className="p2-collection-preview" aria-label="资料集内容">
    <p><strong>{collection.title}</strong> · 整理者 {collection.preparedBy} · {new Date(collection.createdAt).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })}</p>
    {mode === 'import' && <p>将新增 {preview.added} 个版本，保留已有 {preview.existing} 个版本。</p>}
    <p className="p2-note">来源、权利、年度与审核由内容提供方声明。内容校验用于检查资料是否一致，请自行核对适用性与使用授权。</p>
    {collection.entries.map(entry => {
      const status = preview.entries.find(item => item.key === entry.key);
      const { pack } = entry;
      return <details className="p2-collection-entry" key={entry.key}>
        <summary>{pack.title} · {pack.year} 年 · {pack.version}{mode === 'import' ? (status?.existing ? ' · 本机已有' : ' · 将新增') : ''}</summary>
        <p>科目 {pack.coverage.map(item => unitNames[item.unit]).join('、')} · 法规日期 {pack.regulationAsOf}</p>
        <p>作者 {pack.source.author} · 来源 {pack.source.title} · {pack.source.locator}</p>
        <p>{pack.source.rights === 'original' ? '作者声明原创' : '作者声明已授权'} · {pack.source.rightsStatement}</p>
        <p>大纲 {pack.syllabus.status === 'verified' ? `作者声明已核验 ${pack.syllabus.version}` : '未核验'} · {pack.syllabus.source}</p>
        <p>审核 {pack.review.status === 'reviewed' ? `作者声明已审核 ${pack.review.reviewer} ${pack.review.reviewedAt?.slice(0, 10) ?? ''}` : '未经专业审核'} · {pack.review.scope}</p>
        {pack.coverage.map(item => <p key={item.unit}>{unitNames[item.unit]} · 已包含 {item.covered.join('、')} · 尚未包含 {item.gaps.join('、')}</p>)}
        {mode === 'import' && !!status?.otherVersionKeys.length && <p>本机同一资料的其他版本 {status.otherVersionKeys.join('、')}</p>}
        <p className="p2-digest">内容摘要 {entry.sha256}</p>
        <details className="p2-collection-lessons">
          <summary>查看全部 {pack.lessons.length} 个材料的正文、练习与参考复盘</summary>
          {pack.lessons.map(lesson => <details className="p2-collection-lesson" key={lesson.id}>
            <summary>{unitNames[lesson.unit]} · {lesson.chapter} · {lesson.title}</summary>
            <p>知识点 {lesson.knowledgePoint} · 预计 {lesson.minutes} 分钟</p>
            {lesson.relatedIds.length > 0 && <p>关联材料 {lesson.relatedIds.join('、')}</p>}
            <h5>正文</h5><p className="p2-prewrap">{lesson.body}</p>
            <h5>材料与练习</h5><p className="p2-prewrap">{lesson.example}</p>
            <h5>参考复盘</h5><p className="p2-prewrap">{lesson.referenceAnswer}</p>
          </details>)}
        </details>
      </details>;
    })}
  </div>;
}

function saveCollection(file: CollectionFile) {
  const blob = new Blob([file.contents], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  const filename = file.filename.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 175);
  anchor.href = url;
  anchor.download = filename.toLowerCase().endsWith('.json') ? filename : `${filename || '独砺学习资料集'}.json`;
  document.body.appendChild(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 30000); }
}

function requestError(error: unknown, unknownResult: string) {
  return error instanceof ApiError && error.status < 500 && error.status !== 408 && error.status !== 429
    ? error.message
    : unknownResult;
}

export default function ContentCollections({ packs }: { packs: InstalledPack[] }) {
  const workspace = useWorkspace();
  const [title, setTitle] = useState('我的学习资料集');
  const [preparedBy, setPreparedBy] = useState(workspace.state.profile.displayName ?? '');
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<CollectionPreview | null>(null);
  const [acknowledge, setAcknowledge] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const mounted = useRef(true);
  const requestId = useRef(0);
  const busy = pending || workspace.workspaceBusy;
  const blockedKeys = workspace.state.p2?.sourceStatuses?.filter(item =>
    !['unverified', 'verified'].includes(item.status)).map(item => item.key) ?? [];
  const blockedSignature = blockedKeys.join('|');

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; requestId.current++; };
  }, []);

  useEffect(() => {
    setSelected(current => current.filter(key => !blockedKeys.includes(key)));
    clearPreview();
  }, [blockedSignature]);

  function clearPreview() {
    requestId.current++;
    setPreview(null);
    setAcknowledge(false);
    setError('');
    setNotice('');
  }

  function changeSelection(key: string, checked: boolean) {
    clearPreview();
    setSelected(current => checked ? [...current, key] : current.filter(item => item !== key));
  }

  async function prepare() {
    if (busy) return;
    if (!title.trim()) { setError('请填写资料集名称。'); return; }
    if (!preparedBy.trim()) { setError('请填写整理者。'); return; }
    if (!selected.length) { setError('请至少选择一个资料包版本。'); return; }
    if (selected.length > collectionMaxEntries) { setError(`一次最多选择 ${collectionMaxEntries} 个资料包版本。`); return; }
    if (!workspace.beginMutation()) return;
    const request = ++requestId.current;
    setPending(true);
    setPreview(null);
    setAcknowledge(false);
    setError('');
    setNotice('');
    try {
      const result = await api<CollectionPreview>('/learning/collections/export/preview', 'POST', {
        title: title.trim(), preparedBy: preparedBy.trim(), packKeys: selected,
      }, AbortSignal.timeout(30000));
      if (mounted.current && requestId.current === request) setPreview(result);
    } catch (failure) {
      if (mounted.current && requestId.current === request) setError(failure instanceof Error ? failure.message : '无法生成预览，请重试。');
    } finally {
      if (mounted.current && requestId.current === request) setPending(false);
      workspace.endMutation();
    }
  }

  async function download() {
    if (!preview || !acknowledge || busy || !workspace.beginMutation()) return;
    const request = requestId.current;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const file = await api<CollectionFile>('/learning/collections/export', 'POST', {
        collection: preview.collection, fingerprint: preview.fingerprint, acknowledge: true,
      }, AbortSignal.timeout(30000));
      if (mounted.current && requestId.current === request) {
        saveCollection(file);
        setNotice('资料集已准备下载。');
        workspace.setToast('资料集已准备下载。');
      }
    } catch (failure) {
      if (mounted.current && requestId.current === request) {
        setError(requestError(failure, '下载结果暂时没有确认，请保留预览后重试。'));
      }
    } finally {
      if (mounted.current && requestId.current === request) setPending(false);
      workspace.endMutation();
    }
  }

  return <section className="p2-import p2-collections" aria-label="整理资料集">
    <details>
      <summary>整理资料集</summary>
      <p>把多个已安装的资料包版本整理为一个 JSON 文件，预览后下载。</p>
      <fieldset className="p2-fieldset p2-collection-form" disabled={busy}>
        <label>资料集名称<input aria-label="资料集名称" maxLength={120} value={title} onChange={event => { clearPreview(); setTitle(event.target.value); }}/></label>
        <label>整理者<input aria-label="资料集整理者" maxLength={120} value={preparedBy} onChange={event => { clearPreview(); setPreparedBy(event.target.value); }}/></label>
        <strong>选择资料包版本</strong>
        <p className="p2-note">已选择 {selected.length} / {collectionMaxEntries} 个版本，文件最多 8 MB。</p>
        <div className="p2-collection-options">
          {packs.map(item => <label className="p2-check" key={item.key}>
            <input type="checkbox" checked={selected.includes(item.key)} disabled={blockedKeys.includes(item.key)} onChange={event => changeSelection(item.key, event.target.checked)}/>
            <span>{item.pack.title} · {item.pack.year} 年 · {item.pack.version}{blockedKeys.includes(item.key) ? ' · 已暂停使用' : ''}</span>
          </label>)}
          {!packs.length && <p>本机暂无可整理的资料包。</p>}
        </div>
        <button type="button" className="secondary" onClick={() => void prepare()}>{pending ? '正在准备…' : '预览资料集'}</button>
      </fieldset>
      {error && !preview && <p className="p2-error" role="alert">{error}</p>}
      {notice && !preview && <p role="status">{notice}</p>}
    </details>
    {preview && <div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-collection-export-title">
      <h2 id="p2-collection-export-title">预览资料集</h2>
      <p>文件包含以下所选资料的完整正文、练习、参考复盘及明确引用。请检查是否包含私人信息。</p>
      <CollectionContents preview={preview} mode="export"/>
      {error && <p className="p2-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <label className="p2-check"><input type="checkbox" checked={acknowledge} disabled={busy} onChange={event => setAcknowledge(event.target.checked)}/>我已查看所选内容、来源与使用授权。</label>
      <div className="p2-actions">
        <button type="button" className="secondary" disabled={busy} onClick={clearPreview}>返回修改</button>
        <button type="button" className="primary" disabled={!acknowledge || busy} onClick={() => void download()}><Download size={16}/>下载资料集 JSON</button>
      </div>
    </section></div>}
  </section>;
}

export function CollectionImportModal({ preview, onClose }: { preview: CollectionPreview; onClose: () => void }) {
  const workspace = useWorkspace();
  const [acknowledge, setAcknowledge] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const busy = pending || workspace.workspaceBusy;

  async function importCollection() {
    if (!acknowledge || busy || !workspace.beginMutation()) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const result = await api<CollectionImportResult>('/learning/collections/import', 'POST', {
        collection: preview.collection, fingerprint: preview.fingerprint, acknowledge: true,
      }, AbortSignal.timeout(30000));
      try {
        await workspace.refresh();
        workspace.setToast(result.reused ? '资料集已导入，本次未重复添加。' : `资料集已导入，新增 ${result.added} 个版本，保留 ${result.existing} 个已有版本。`);
        onClose();
      } catch {
        setNotice('资料集已导入，请刷新页面查看。');
      }
    } catch (failure) {
      setError(requestError(failure, '导入结果暂时没有确认，请保留预览后再次点击确认导入。'));
    } finally {
      setPending(false);
      workspace.endMutation();
    }
  }

  return <div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-collection-import-title">
    <h2 id="p2-collection-import-title">确认资料集内容</h2>
    <p>请查看资料版本及来源后再加入本机学习资料。</p>
    <CollectionContents preview={preview} mode="import"/>
    {error && <p className="p2-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <label className="p2-check"><input type="checkbox" checked={acknowledge} disabled={busy} onChange={event => setAcknowledge(event.target.checked)}/>我已查看资料内容、来源及使用授权。</label>
    <div className="p2-actions">
      <button type="button" className="secondary" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="primary" disabled={!acknowledge || busy} onClick={() => void importCollection()}>{pending ? '正在导入…' : '确认导入资料集'}</button>
    </div>
  </section></div>;
}
