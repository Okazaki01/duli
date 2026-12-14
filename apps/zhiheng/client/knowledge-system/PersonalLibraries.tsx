import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertCircle, BookOpen, CheckCircle2, Download, FileText, FolderOpen, FolderPlus, LoaderCircle, RotateCcw, Search, Trash2, Upload, X } from 'lucide-react';
import { personalLibraryMaxFileBytes, type PersonalLibrary, type PersonalLibraryDocument, type PersonalLibraryHit } from '../../shared/personal-library';
import './private-library.css';

const base = '/api/knowledge-system/private';
const indexLabels = {
  pending: '正在建立本机索引', text: '可搜索正文', semantic: '本机语义索引已就绪',
  'no-text': '未提取到正文', failed: '索引未完成，可重新导入重试',
};
const libraryPath = (id: string) => `${base}/libraries/${encodeURIComponent(id)}`;
const documentPath = (library: string, document: string) => `${libraryPath(library)}/documents/${encodeURIComponent(document)}`;

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', ...init });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new RequestError(data?.message || '操作未完成，请重试。', response.status);
  if (data === null) throw new Error('服务返回的数据无法读取，请重试。');
  return data as T;
}

function message(error: unknown) {
  return error instanceof RequestError ? error.message : '本机服务连接中断，请重试。';
}

function bytesText(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let amount = bytes / 1024, unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++; }
  return `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: amount < 10 ? 1 : 0 }).format(amount)} ${units[unit]}`;
}

function dateText(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '日期未知' : new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

type UploadItem = {
  id: string;
  libraryId: string;
  file: File;
  state: 'waiting' | 'uploading' | 'done' | 'duplicate' | 'error';
  detail?: string;
};

export default function PersonalLibraries() {
  const [libraries, setLibraries] = useState<PersonalLibrary[] | null>(null);
  const [librariesError, setLibrariesError] = useState('');
  const [selected, setSelected] = useState('');
  const [documents, setDocuments] = useState<PersonalLibraryDocument[] | null>(null);
  const [documentsError, setDocumentsError] = useState('');
  const [creating, setCreating] = useState(false);
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState('');
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  const [hits, setHits] = useState<PersonalLibraryHit[] | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [confirmId, setConfirmId] = useState('');
  const [deleteBusy, setDeleteBusy] = useState<string[]>([]);
  const [actionError, setActionError] = useState('');
  const [downloadBusy, setDownloadBusy] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const selectedRef = useRef('');
  const selectionEpoch = useRef(0);
  const librariesSequence = useRef(0);
  const documentsSequence = useRef(0);
  const searchSequence = useRef(0);
  const queue = useRef<UploadItem[]>([]);
  const queueRunning = useRef(false);
  const creatingLock = useRef(false);
  const deletionLocks = useRef(new Set<string>());
  const controllers = useRef(new Set<AbortController>());

  function chooseLibrary(id: string) {
    if (selectedRef.current === id) return;
    selectedRef.current = id;
    selectionEpoch.current++;
    documentsSequence.current++;
    searchSequence.current++;
    setSelected(id);
    setDocuments(null);
    setDocumentsError('');
    setQuery('');
    setSearched('');
    setHits(null);
    setSearchBusy(false);
    setSearchError('');
    setConfirmId('');
    setActionError('');
    setDownloadBusy('');
  }

  async function tracked<T>(operation: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    controllers.current.add(controller);
    try { return await operation(controller.signal); }
    finally { controllers.current.delete(controller); }
  }

  async function refreshLibraries() {
    const sequence = ++librariesSequence.current;
    try {
      const result = await tracked(signal => request<{ libraries: PersonalLibrary[] }>(base, { signal }));
      if (!mounted.current || sequence !== librariesSequence.current) return;
      setLibraries(result.libraries);
      setLibrariesError('');
      if (!selectedRef.current && result.libraries.length) chooseLibrary(result.libraries[0].id);
    } catch (error) {
      if (mounted.current && sequence === librariesSequence.current) setLibrariesError(message(error));
    }
  }

  async function refreshDocuments(libraryId: string) {
    if (!libraryId || selectedRef.current !== libraryId) return;
    const sequence = ++documentsSequence.current;
    setDocumentsError('');
    try {
      const result = await tracked(signal => request<{ documents: PersonalLibraryDocument[] }>(`${libraryPath(libraryId)}/documents`, { signal }));
      if (mounted.current && selectedRef.current === libraryId && sequence === documentsSequence.current) setDocuments(result.documents);
    } catch (error) {
      if (mounted.current && selectedRef.current === libraryId && sequence === documentsSequence.current) setDocumentsError(message(error));
    }
  }

  useEffect(() => {
    mounted.current = true;
    void refreshLibraries();
    return () => {
      mounted.current = false;
      librariesSequence.current++;
      documentsSequence.current++;
      searchSequence.current++;
      for (const controller of controllers.current) controller.abort();
    };
  }, []);

  useEffect(() => { if (selected) void refreshDocuments(selected); }, [selected]);
  const indexing = !!documents?.some(document => document.indexState === 'pending');
  useEffect(() => {
    if (!selected || !indexing) return;
    const timer = window.setInterval(() => void refreshDocuments(selected), 1500);
    return () => window.clearInterval(timer);
  }, [selected, indexing]);

  async function createLibrary(event: FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name || creatingLock.current) return;
    creatingLock.current = true;
    const epoch = selectionEpoch.current;
    setCreatingBusy(true);
    setCreateError('');
    try {
      const library = await tracked(signal => request<PersonalLibrary>(`${base}/libraries`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }), signal,
      }));
      if (!mounted.current) return;
      librariesSequence.current++;
      setLibraries(previous => [...(previous ?? []), library]);
      setNewName('');
      setCreating(false);
      if (selectionEpoch.current === epoch) chooseLibrary(library.id);
      void refreshLibraries();
    } catch (error) {
      if (mounted.current) {
        if (error instanceof RequestError && error.status < 500) setCreateError(error.message);
        else {
          setCreateError('创建结果未确认，正在刷新资料库。请先核对后再重试，避免重复创建。');
          void refreshLibraries();
        }
      }
    } finally {
      creatingLock.current = false;
      if (mounted.current) setCreatingBusy(false);
    }
  }

  function updateQueue(id: string, update: Partial<UploadItem>) {
    queue.current = queue.current.map(item => item.id === id ? { ...item, ...update } : item);
    if (mounted.current) setUploads(queue.current);
  }

  async function processQueue() {
    if (queueRunning.current || !mounted.current) return;
    queueRunning.current = true;
    try {
      while (mounted.current) {
        const item = queue.current.find(entry => entry.state === 'waiting');
        if (!item) break;
        updateQueue(item.id, { state: 'uploading', detail: undefined });
        try {
          const result = await tracked(signal => request<{ document: PersonalLibraryDocument; duplicate: boolean }>(
            `${libraryPath(item.libraryId)}/documents?name=${encodeURIComponent(item.file.name)}`,
            { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: item.file, signal },
          ));
          if (!mounted.current) break;
          updateQueue(item.id, { state: result.duplicate ? 'duplicate' : 'done', detail: result.duplicate ? `已存在：${result.document.name}` : undefined });
          void refreshLibraries();
          if (selectedRef.current === item.libraryId) void refreshDocuments(item.libraryId);
        } catch (error) {
          if (!mounted.current) break;
          const detail = error instanceof RequestError && error.status < 500
            ? error.message : '传输结果未确认，请重试；已导入的文件会自动识别。';
          updateQueue(item.id, { state: 'error', detail });
          if (selectedRef.current === item.libraryId) void refreshDocuments(item.libraryId);
          void refreshLibraries();
        }
      }
    } finally { queueRunning.current = false; }
  }

  function addFiles(files: FileList | null) {
    const libraryId = selectedRef.current;
    if (!files || !libraryId) return;
    const items: UploadItem[] = Array.from(files, file => {
      const tooLarge = file.size > personalLibraryMaxFileBytes;
      const supported = /\.(txt|md|markdown|pdf|docx)$/i.test(file.name);
      return { id: crypto.randomUUID(), libraryId, file, state: tooLarge || !supported ? 'error' : 'waiting',
        detail: tooLarge ? '单个文件不能超过 1 GiB。' : !supported ? '请选择 TXT、Markdown、PDF 或 DOCX 文件。' : undefined };
    });
    queue.current = [...queue.current, ...items];
    setUploads(queue.current);
    void processQueue();
  }

  function retryUpload(id: string) {
    updateQueue(id, { state: 'waiting', detail: undefined });
    void processQueue();
  }

  async function search(event: FormEvent) {
    event.preventDefault();
    const libraryId = selectedRef.current, value = query.trim();
    if (!libraryId || !value) return;
    const sequence = ++searchSequence.current;
    setSearchBusy(true);
    setSearchError('');
    setHits(null);
    setSearched(value);
    try {
      const result = await tracked(signal => request<{ hits: PersonalLibraryHit[] }>(`${libraryPath(libraryId)}/search`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: value }), signal,
      }));
      if (mounted.current && selectedRef.current === libraryId && sequence === searchSequence.current) setHits(result.hits);
    } catch (error) {
      if (mounted.current && selectedRef.current === libraryId && sequence === searchSequence.current) setSearchError(message(error));
    } finally {
      if (mounted.current && selectedRef.current === libraryId && sequence === searchSequence.current) setSearchBusy(false);
    }
  }

  async function removeDocument(libraryId: string, documentId: string) {
    const operation = `${libraryId}/${documentId}`;
    if (deletionLocks.current.has(operation)) return;
    deletionLocks.current.add(operation);
    setDeleteBusy(previous => [...previous, operation]);
    setActionError('');
    try {
      await tracked(signal => request<{ deleted: boolean }>(documentPath(libraryId, documentId), { method: 'DELETE', signal }));
      if (!mounted.current) return;
      if (selectedRef.current === libraryId) {
        setConfirmId(previous => previous === documentId ? '' : previous);
        setHits(previous => previous?.filter(hit => hit.documentId !== documentId) ?? null);
        void refreshDocuments(libraryId);
      }
      void refreshLibraries();
    } catch (error) {
      if (mounted.current && selectedRef.current === libraryId) {
        setActionError(`${message(error)} 请刷新资料列表核对后重试。`);
        void refreshDocuments(libraryId);
      }
    } finally {
      deletionLocks.current.delete(operation);
      if (mounted.current) setDeleteBusy(previous => previous.filter(item => item !== operation));
    }
  }

  async function download(libraryId: string, document: PersonalLibraryDocument) {
    const path = `${documentPath(libraryId, document.id)}/file`, epoch = selectionEpoch.current;
    setActionError('');
    setDownloadBusy(document.id);
    try {
      const response = await tracked(signal => fetch(path, { method: 'HEAD', cache: 'no-store', signal }));
      if (!response.ok) throw new Error('原件暂时无法取回，请刷新资料列表后重试。');
      if (!mounted.current || selectedRef.current !== libraryId || selectionEpoch.current !== epoch) return;
      // The browser saves the same-origin response directly, without buffering large originals in React.
      const link = window.document.createElement('a');
      link.href = path;
      link.download = document.name;
      window.document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (error) {
      if (mounted.current && selectedRef.current === libraryId && selectionEpoch.current === epoch) {
        setActionError(error instanceof Error && error.message !== 'Failed to fetch' ? error.message : '原件暂时无法取回，请重试。');
      }
    } finally {
      if (mounted.current && selectedRef.current === libraryId && selectionEpoch.current === epoch) setDownloadBusy('');
    }
  }

  const currentLibrary = libraries?.find(library => library.id === selected);
  const currentUploads = uploads.filter(item => item.libraryId === selected);
  const completeUploads = currentUploads.some(item => item.state === 'done' || item.state === 'duplicate');

  return <section className="personal-kb" aria-labelledby="personal-kb-title">
    <header className="personal-kb-heading">
      <div className="personal-kb-heading-icon"><BookOpen size={22} aria-hidden="true" /></div>
      <div><h1 id="personal-kb-title">我的知识库</h1>
        <p>资料和索引保存在这台电脑。导入后可搜索 TXT、Markdown、Word 和带文字的 PDF。</p></div>
    </header>
    <div className="personal-kb-layout">
      <aside className="personal-kb-sidebar" aria-label="个人资料库">
        <div className="personal-kb-sidebar-title"><h2>资料库</h2><span>{libraries ? `${libraries.length} 个` : ''}</span></div>
        {librariesError && <div className="personal-kb-error" role="alert">{librariesError} <button type="button" onClick={() => void refreshLibraries()}>重试</button></div>}
        {!libraries && !librariesError && <p className="personal-kb-muted">正在读取资料库…</p>}
        {libraries && <div className="personal-kb-library-list">
          {libraries.map(library => <button type="button" key={library.id} className={library.id === selected ? 'is-selected' : ''}
            aria-current={library.id === selected ? 'true' : undefined} onClick={() => chooseLibrary(library.id)}>
            <FolderOpen size={16} aria-hidden="true" /><span title={library.name}>{library.name}</span><small>{library.documentCount}</small>
          </button>)}
          {libraries.length === 0 && <p className="personal-kb-muted">还没有资料库，先创建一个吧。</p>}
        </div>}
        {!creating ? <button className="personal-kb-new" type="button" onClick={() => { setCreating(true); setCreateError(''); }}><FolderPlus size={16} aria-hidden="true" />新建资料库</button> :
          <form className="personal-kb-create" onSubmit={event => void createLibrary(event)}>
            <label htmlFor="personal-library-name">资料库名称</label>
            <input id="personal-library-name" value={newName} maxLength={80} autoFocus placeholder="例如：税法复习" onChange={event => setNewName(event.target.value)} />
            {createError && <p className="personal-kb-inline-error" role="alert">{createError}</p>}
            <div><button className="personal-kb-primary" type="submit" disabled={!newName.trim() || creatingBusy}>{creatingBusy ? '创建中…' : '创建'}</button>
              <button className="personal-kb-text-button" type="button" disabled={creatingBusy} onClick={() => { setCreating(false); setNewName(''); setCreateError(''); }}>取消</button></div>
          </form>}
      </aside>

      <div className="personal-kb-content">
        {!selected ? <div className="personal-kb-empty"><FolderOpen size={26} aria-hidden="true" /><p>{librariesError ? '资料库暂时无法读取。' : libraries ? '创建或选择资料库后开始整理。' : '正在准备资料库…'}</p></div> : <>
          <div className="personal-kb-content-heading"><div><span>当前资料库</span><h2>{currentLibrary?.name ?? '正在读取…'}</h2>
            <p>{documents ? `${documents.length} 份资料` : '资料列表加载中'}</p></div>
            <button className="personal-kb-primary personal-kb-upload-button" type="button" onClick={() => input.current?.click()}><Upload size={16} aria-hidden="true" />导入文件</button>
            <input ref={input} type="file" multiple accept=".txt,.md,.markdown,.pdf,.docx" hidden onChange={event => { addFiles(event.currentTarget.files); event.currentTarget.value = ''; }} />
          </div>

          <form className="personal-kb-search" onSubmit={event => void search(event)}>
            <Search size={17} aria-hidden="true" /><label className="personal-kb-sr-only" htmlFor="personal-library-query">搜索当前资料库</label>
            <input id="personal-library-query" value={query} maxLength={200} placeholder="输入关键词或问题" onChange={event => {
              setQuery(event.target.value); searchSequence.current++; setHits(null); setSearched(''); setSearchBusy(false); setSearchError('');
            }} />
            <button type="submit" disabled={!query.trim() || searchBusy}>{searchBusy ? '搜索中…' : '搜索'}</button>
          </form>
          {searchError && <div className="personal-kb-error" role="alert">{searchError}</div>}
          {hits && <section className="personal-kb-results" aria-live="polite"><div className="personal-kb-section-title"><h3>搜索结果</h3><span>“{searched}” · {hits.length} 条{hits.length === 30 ? '（最多显示 30 条）' : ''}</span>
            <button type="button" onClick={() => { setHits(null); setSearched(''); setQuery(''); }}>清除搜索</button></div>
          {hits.length === 0 ? <p className="personal-kb-muted">没有找到相关内容。可换一个关键词，或等资料索引完成再搜索。</p> : <ul>
              {hits.map(hit => <li key={hit.documentId}><div><FileText size={15} aria-hidden="true" /><strong>{hit.name}</strong><span>{hit.locator}</span></div><p>{hit.snippet}</p></li>)}
            </ul>}</section>}

          {currentUploads.length > 0 && <section className="personal-kb-imports" aria-label="导入状态" aria-live="polite">
            <div className="personal-kb-section-title"><h3>导入状态</h3>{completeUploads && <button type="button" onClick={() => {
              queue.current = queue.current.filter(item => item.libraryId !== selected || (item.state !== 'done' && item.state !== 'duplicate'));
              setUploads(queue.current);
            }}>清除已完成</button>}</div>
            <ul>{currentUploads.map(item => <li key={item.id} className={`is-${item.state}`}>
              {item.state === 'uploading' ? <LoaderCircle className="personal-kb-spin" size={16} aria-hidden="true" /> : item.state === 'error' ? <AlertCircle size={16} aria-hidden="true" /> : item.state === 'done' || item.state === 'duplicate' ? <CheckCircle2 size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />}
              <div><strong title={item.file.name}>{item.file.name}</strong><small>{item.state === 'waiting' ? '等待导入' : item.state === 'uploading' ? '正在导入' : item.state === 'done' ? '已导入' : item.state === 'duplicate' ? '已存在' : '未完成'}{item.detail ? ` · ${item.detail}` : ''}</small></div>
              {item.state === 'error' && <>
                {item.file.size <= personalLibraryMaxFileBytes && /\.(txt|md|markdown|pdf|docx)$/i.test(item.file.name) && <button type="button" onClick={() => retryUpload(item.id)}>重试</button>}
                <button type="button" title="移除导入记录" aria-label={`移除 ${item.file.name} 的导入记录`} onClick={() => {
                  queue.current = queue.current.filter(entry => entry.id !== item.id); setUploads(queue.current);
                }}><X size={14} aria-hidden="true" /></button>
              </>}
            </li>)}</ul>
            <p>中断后可重新选择文件重试，已导入的文件会自动识别。</p>
          </section>}

          <section className="personal-kb-documents" aria-label="资料列表"><div className="personal-kb-section-title"><h3>资料列表</h3><span>单个文件最大 1 GiB</span>
            <button type="button" onClick={() => { setDocuments(null); void refreshDocuments(selected); }}><RotateCcw size={14} aria-hidden="true" />刷新</button></div>
            {documentsError && <div className="personal-kb-error" role="alert">{documentsError} <button type="button" onClick={() => void refreshDocuments(selected)}>重试</button></div>}
            {actionError && <div className="personal-kb-error" role="alert">{actionError}</div>}
            {!documents && !documentsError && <p className="personal-kb-muted personal-kb-list-message">正在读取资料…</p>}
            {documents?.length === 0 && <div className="personal-kb-empty personal-kb-empty-docs"><FileText size={25} aria-hidden="true" /><strong>这里还没有资料</strong><p>导入自己的学习文件，随时在本机查看。</p><button type="button" onClick={() => input.current?.click()}>导入文件</button></div>}
            {documents && documents.length > 0 && <ul className="personal-kb-document-list">{documents.map(document => {
              const removing = deleteBusy.includes(`${selected}/${document.id}`);
              return <li key={document.id}><div className="personal-kb-file-icon"><FileText size={18} aria-hidden="true" /></div>
                <div className="personal-kb-document-info"><strong title={document.name}>{document.name}</strong><small>{bytesText(document.bytes)} · {dateText(document.createdAt)} · <span className={document.status === 'searchable' ? 'is-searchable' : 'is-original'}>{document.indexState ? indexLabels[document.indexState] : document.status === 'searchable' ? '可搜索正文' : '仅保留原件'}</span></small>
                  {confirmId === document.id && <div className="personal-kb-confirm" role="group" aria-label={`确认移除 ${document.name}`}><span>从此资料库移除这份文件？</span><button type="button" disabled={removing} onClick={() => void removeDocument(selected, document.id)}>{removing ? '移除中…' : '确认移除'}</button><button type="button" disabled={removing} onClick={() => setConfirmId('')}>取消</button></div>}</div>
                <div className="personal-kb-document-actions"><button type="button" disabled={downloadBusy === document.id || removing} aria-label={`取回原件：${document.name}`} onClick={() => void download(selected, document)}><Download size={15} aria-hidden="true" /><span>{downloadBusy === document.id ? '准备中…' : '取回原件'}</span></button>
                  <button type="button" disabled={removing} aria-label={`移除：${document.name}`} onClick={() => { setActionError(''); setConfirmId(document.id); }}><Trash2 size={15} aria-hidden="true" /><span>移除</span></button></div>
              </li>;
            })}</ul>}
          </section>
        </>}
      </div>
    </div>
  </section>;
}
