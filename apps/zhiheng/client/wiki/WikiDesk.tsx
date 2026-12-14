import {useEffect, useRef, useState} from 'react';
import {BookOpen, Check, FilePlus2, Plus, RefreshCw, Search, ShieldCheck, Trash2} from 'lucide-react';
import type {RetrievalEvidence, RetrievalResult} from '../../shared/ai-contracts';
import {supportsTextConversation} from '../../shared/reasoning';
import {wikiClaimsSchema, wikiMaterialSchema, wikiSubjects, type ClaimCheck, type WikiClaim, type WikiMaterial, type WikiPage, type WikiPreview, type WikiRuntimeStatus, type WikiSource, type WikiSummary} from '../../shared/wiki';
import {api, date, useWorkspace} from '../workspace';
import './wiki.css';

type WikiList = {pages: WikiSummary[]; runtime: WikiRuntimeStatus};
type SubjectKey = 'accounting'|'audit'|'finance'|'tax'|'law'|'strategy';
const retrievalSubject: Record<WikiMaterial['subject'], SubjectKey> = {
  '会计':'accounting', '审计':'audit', '财务成本管理':'finance', '税法':'tax', '经济法':'law', '公司战略与风险管理':'strategy',
};
const statusText: Record<WikiPage['status'], string> = {
  compiling:'正在生成', checking:'正在本机复核', reviewed:'复核已完成', 'compile-error':'生成失败', 'check-error':'复核失败',
};
const isActive = (status?: WikiPage['status']) => status === 'compiling' || status === 'checking';
const makeId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
const emptySource = (): WikiSource => ({id:makeId('source'), title:'', locator:'', text:''});
const emptyClaim = (sourceId = ''): WikiClaim => ({id:makeId('claim'), section:'', text:'', citations:sourceId ? [{sourceId, quote:''}] : []});
const emptyMaterial = (): WikiMaterial => ({title:'', subject:'会计', asOf:date(), scope:'', sources:[emptySource()]});
const messageOf = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试。';

function reviewLabel(check?: ClaimCheck): {label:string; tone:string} {
  if (!check) return {label:'等待本机复核', tone:'waiting'};
  if (check.choice === null) return {label:check.reason.includes('超过') ? '过长未判' : '未判', tone:'warning'};
  if (check.choice === 'contradicted') return {label:'模型提示有疑', tone:'warning'};
  if (check.choice === 'not_stated') return {label:'资料未说明', tone:'unknown'};
  return {label:check.priority === 'review' ? '模型倾向支持 · 需复核' : '模型倾向支持', tone:'lean'};
}

export default function WikiDesk() {
  const w = useWorkspace();
  const providers = w.state.providers.filter(p => p.enabled && supportsTextConversation(p));
  const [list, setList] = useState<WikiList | null>(null);
  const [page, setPage] = useState<WikiPage | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [baseRevision, setBaseRevision] = useState<number | null>(null);
  const [material, setMaterial] = useState<WikiMaterial>(emptyMaterial);
  const [claims, setClaims] = useState<WikiClaim[]>([]);
  const [dirty, setDirty] = useState(false);
  const [onlyFlagged,setOnlyFlagged]=useState(false);
  const [providerId, setProviderId] = useState('');
  const [preview, setPreview] = useState<WikiPreview | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [searchYear, setSearchYear] = useState('2026');
  const [searchResult, setSearchResult] = useState<RetrievalResult | null>(null);
  const [searchTried, setSearchTried] = useState(false);
  const selectedRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const busyRef = useRef(false);
  const polling = useRef(false);
  const alive = useRef(true);
  const sequence = useRef(0);
  const createOperation = useRef<{fingerprint:string; id:string} | null>(null);

  function setChanged() {
    dirtyRef.current = true;
    setDirty(true);
    setPreview(null);
    setConsent(false);
    setError('');
    setNotice('');
  }
  function usePage(value: WikiPage, updateEditor: boolean) {
    setPage(value);
    if (updateEditor && !dirtyRef.current) {
      setMaterial(value.material);
      setClaims(value.compiled?.claims ?? []);
      setBaseRevision(value.revision);
    }
  }
  async function refreshList(showError = true) {
    try {
      const value = await api<WikiList>('/wiki');
      if (alive.current) {setList(value); if (showError) setError('');}
      return value;
    } catch (problem) {
      if (alive.current && showError) setError(messageOf(problem));
      return null;
    }
  }
  async function refreshPage(id: string) {
    const request = sequence.current;
    try {
      const value = await api<WikiPage>(`/wiki/pages/${encodeURIComponent(id)}`);
      if (alive.current && request === sequence.current && selectedRef.current === id) usePage(value, true);
    } catch (problem) {
      if (alive.current && request === sequence.current && selectedRef.current === id) setError(messageOf(problem));
    }
  }
  useEffect(() => {
    alive.current = true;
    void refreshList();
    return () => { alive.current = false; sequence.current++; };
  }, []);
  useEffect(() => {
    if (!list?.pages.some(item => isActive(item.status)) && !isActive(page?.status)) return;
    const timer = window.setInterval(() => {
      if (polling.current) return;
      polling.current = true;
      const id = selectedRef.current;
      void Promise.all([refreshList(false), id ? refreshPage(id) : Promise.resolve()]).finally(() => {polling.current = false;});
    }, 2000);
    return () => window.clearInterval(timer);
  }, [list?.pages, page?.status]);
  useEffect(() => {
    if (!providerId && providers.length) setProviderId(providers[0].id);
  }, [providerId, providers]);
  useEffect(() => {
    if (!dirty && !preview) return;
    w.setNavigationGuard(() => window.confirm('Wiki 有未保存的编辑或尚未确认的生成内容。离开将丢失这些内容，确定继续吗？'));
    const before = (event: BeforeUnloadEvent) => {event.preventDefault(); event.returnValue = '';};
    window.addEventListener('beforeunload', before);
    return () => {w.setNavigationGuard(null); window.removeEventListener('beforeunload', before);};
  }, [dirty, preview]);

  function maySwitch() {
    return !(dirtyRef.current || preview) || window.confirm('当前编辑尚未保存，切换会丢失内容。确定继续吗？');
  }
  function startNew(copyMaterial?: WikiMaterial) {
    if (busyRef.current || !maySwitch()) return;
    sequence.current++;
    selectedRef.current = null;
    setSelectedId(null); setPage(null); setBaseRevision(null);
    setMaterial(copyMaterial ? structuredClone(copyMaterial) : emptyMaterial());
    setClaims([]); setPreview(null); setConsent(false); setSearchResult(null); setSearchTried(false);
    dirtyRef.current = !!copyMaterial; setDirty(!!copyMaterial);
    setNotice(copyMaterial ? '已复制资料到新草稿，可重新预览生成或手工编写结论。原页面仍保留。' : '');
    setError('');
    createOperation.current = null;
  }
  async function selectPage(id: string) {
    if (busyRef.current || id === selectedRef.current || !maySwitch()) return;
    const request = ++sequence.current;
    await run('读取页面', async () => {
      const value = await api<WikiPage>(`/wiki/pages/${encodeURIComponent(id)}`);
      if (!alive.current || request !== sequence.current) return;
      dirtyRef.current = false; setDirty(false);
      selectedRef.current = id; setSelectedId(id); setPage(value);
      setBaseRevision(value.revision); setMaterial(value.material); setClaims(value.compiled?.claims ?? []);
      setPreview(null); setConsent(false); setSearchResult(null); setSearchTried(false); setNotice('');
      createOperation.current = null;
    });
  }
  async function run(label: string, action: () => Promise<void>) {
    if (busyRef.current || !w.beginMutation()) return;
    busyRef.current = true; setBusy(label); setError(''); setNotice('');
    try { await action(); }
    catch (problem) {if (alive.current) setError(messageOf(problem));}
    finally { busyRef.current = false; if (alive.current) setBusy(''); w.endMutation(); }
  }
  function validMaterial(): WikiMaterial {
    const result = wikiMaterialSchema.safeParse(material);
    if (!result.success) throw Error('请填写页面标题、有效业务日期、题设范围，以及每份来源的标题、位置和原文；网址需为完整的 http 或 https 地址。');
    return result.data;
  }
  function validClaims(): WikiClaim[] {
    const result = wikiClaimsSchema.safeParse(claims);
    if (!result.success) throw Error('请至少填写一条结论，并补齐每条结论的章节、内容和已添加引用的原文短引。');
    return result.data;
  }
  function installPage(value: WikiPage) {
    sequence.current++;
    selectedRef.current = value.id;
    setSelectedId(value.id); setPage(value); setBaseRevision(value.revision);
    setMaterial(value.material); setClaims(value.compiled?.claims ?? []);
    dirtyRef.current = false; setDirty(false); setPreview(null); setConsent(false);
    createOperation.current = null;
    void refreshList(false);
  }
  async function saveManual() {
    await run('保存中', async () => {
      const prepared = validMaterial(), authored = validClaims();
      if (selectedId) {
        if (baseRevision === null) throw Error('缺少页面版本，请刷新后重试。');
        const value = await api<WikiPage>(`/wiki/pages/${encodeURIComponent(selectedId)}`, 'PUT', {revision:baseRevision, material:prepared, claims:authored});
        installPage(value);
        setNotice('修订已保存，将在本机重新编译并复核。');
      } else {
        const fingerprint = JSON.stringify({material:prepared, claims:authored});
        if (!createOperation.current || createOperation.current.fingerprint !== fingerprint)
          createOperation.current = {fingerprint, id:crypto.randomUUID()};
        const value = await api<WikiPage>('/wiki/drafts', 'POST', {operationId:createOperation.current.id, material:prepared, claims:authored});
        installPage(value);
        setNotice('手工草稿已保存在本机，将自动编译并复核。');
      }
    });
  }
  async function preparePreview() {
    await run('准备预览', async () => {
      const prepared = validMaterial();
      if (!providerId) throw Error('请选择用于生成的模型；手工草稿不需要模型。');
      const result = await api<WikiPreview>('/wiki/previews', 'POST', {providerId, material:prepared});
      setPreview(result); setConsent(false);
    });
  }
  async function compilePreview() {
    if (!preview || !consent) return;
    await run('提交生成', async () => {
      const value = await api<WikiPage>(`/wiki/previews/${encodeURIComponent(preview.id)}/compile`, 'POST', {confirmed:true});
      installPage(value);
      setNotice('生成已开始；完成后会自动进行本机复核。');
    });
  }
  async function retryCheck() {
    if (!page || dirty) return;
    await run('重试复核', async () => {
      const value = await api<WikiPage>(`/wiki/pages/${encodeURIComponent(page.id)}/check`, 'POST', {revision:page.revision});
      installPage(value);
      setNotice('已重新发起本机复核。');
    });
  }
  async function markClaim(claimId: string, checked: boolean) {
    if (!page || dirty) return;
    await run('保存人工标记', async () => {
      const value = await api<WikiPage>(`/wiki/pages/${encodeURIComponent(page.id)}/marks`, 'POST', {revision:page.revision, claimId, checked});
      installPage(value);
    });
  }
  async function searchBooks() {
    await run('检索教材', async () => {
      const year = Number(searchYear);
      if (query.trim().length < 2 || query.trim().length > 200) throw Error('请输入 2 至 200 个字的检索词。');
      if (!Number.isInteger(year) || year < 2026 || year > 2040) throw Error('教材检索年份须为 2026 至 2040。');
      const result = await api<RetrievalResult>('/ai/retrieval/search', 'POST', {
        query:query.trim(), year, subjects:[retrievalSubject[material.subject]], limit:12, strategy:'hybrid',
      });
      setSearchResult(result); setSearchTried(true);
    });
  }
  function toggleEvidence(evidence: RetrievalEvidence) {
    setChanged();
    setMaterial(old => {
      if (old.sources.some(s => s.evidenceId === evidence.id))
        return {...old, sources:old.sources.filter(s => s.evidenceId !== evidence.id)};
      const source: WikiSource = {id:makeId('source'), title:evidence.bookTitle, locator:`PDF 第 ${evidence.pdfPage} 页`,
        text:evidence.text, evidenceId:evidence.id, bookId:evidence.bookId, pdfPage:evidence.pdfPage};
      const sources = old.sources.filter(s => s.title || s.locator || s.text || s.evidenceId);
      return {...old, sources:[...sources, source]};
    });
  }
  function patchSource(id: string, patch: Partial<WikiSource>) {
    setChanged(); setMaterial(old => ({...old, sources:old.sources.map(source => source.id === id ? {...source, ...patch} : source)}));
  }
  function patchClaim(id: string, patch: Partial<WikiClaim>) {
    setChanged(); setClaims(old => old.map(claim => claim.id === id ? {...claim, ...patch} : claim));
  }
  const editingLocked = Boolean(busy) || Boolean(page && isActive(page.status));
  const sourceCount = material.sources.length;

  return <div className="wiki-desk">
    <header className="wiki-heading"><div><h1>考点 Wiki</h1><p>整理原文、生成或手写考点，并逐条复核。</p></div><button type="button" className="secondary wiki-button" onClick={() => startNew()} disabled={!!busy}><FilePlus2 size={15}/>新建页面</button></header>
    <div className="wiki-layout">
      <aside className="wiki-sidebar"><div className="wiki-sidebar-head"><strong>页面</strong><button type="button" title="刷新页面列表" aria-label="刷新页面列表" disabled={!!busy} onClick={() => {void refreshList(); if (selectedRef.current) void refreshPage(selectedRef.current);}}><RefreshCw size={15}/></button></div>
        {!list && !error && <p className="wiki-muted">正在读取本机页面…</p>}
        {list && !list.pages.length && <p className="wiki-muted">还没有页面。粘贴一段资料，或从本机教材中选择摘录。</p>}
        <div className="wiki-page-list">{list?.pages.map(item => <button type="button" key={item.id} className={'wiki-page-item'+(item.id === selectedId ? ' selected' : '')} onClick={() => void selectPage(item.id)} disabled={!!busy}>
          <BookOpen size={15}/><span><strong>{item.title}</strong><small>{item.subject} · {statusText[item.status]}</small><small>{item.count} 条结论 · {item.flagged} 条待关注 · {item.checkedByEditor} 条人工已查</small></span>
        </button>)}</div>
      </aside>
      <section className="wiki-main" aria-label="考点编辑与复核">
        <div className="wiki-runtime"><div><ShieldCheck size={16}/><span>{!list ? '正在检查本机复核组件' : list.runtime.available ? 'Laya 本机复核组件可用' : '本机复核组件未就绪'}</span></div><button type="button" className="wiki-link" onClick={() => void refreshList()} disabled={!!busy}>刷新状态</button></div>
        {list && !list.runtime.available && <div className="wiki-setup"><strong>准备本机复核组件</strong><p>在 PowerShell 中运行以下命令，完成后刷新状态并重试复核。安装时按脚本说明下载组件。</p><input aria-label="本机复核组件安装命令" readOnly value={list.runtime.setupCommand} onFocus={event => event.currentTarget.select()}/></div>}
        {error && <div className="wiki-error" role="alert">{error} <button type="button" className="wiki-link" onClick={() => setError('')}>关闭</button></div>}
        {notice && <p className="wiki-notice" role="status">{notice}</p>}
        <div className="wiki-title-row"><div><span className="wiki-kicker">{selectedId ? `页面 · 修订 ${page?.revision ?? '…'}` : '新建页面'}</span><h2>{page?.material.title || '整理新的考点资料'}</h2><p>手工编辑和 Laya 复核均在本机进行；模型结论仅供参考，人工核查单独记录。</p></div>{page && <span className={'wiki-status '+(page.status.includes('error') ? 'error' : '')}>{statusText[page.status]}</span>}</div>
        {page?.error && <div className="wiki-error" role="alert">{page.error}</div>}
        {page?.status === 'compile-error' && <div className="wiki-recovery"><span>可以直接手工补写结论并保存修订，或复制资料后重新生成。</span><button type="button" className="secondary wiki-button" onClick={() => startNew(page.material)} disabled={!!busy}>基于资料重新生成</button></div>}
        {page?.status === 'check-error' && <div className="wiki-recovery"><span>本机复核未完成；页面和编辑仍然保留。</span><button type="button" className="secondary wiki-button" disabled={!!busy || dirty} onClick={() => void retryCheck()}>重试本机复核</button></div>}
        {dirty && <div className="wiki-unsaved">有未保存的修改。保存后将重新编译和复核；现有结果仅对应上一次保存版本。</div>}
        {page?.compiled&&<details className="wiki-reading"><summary>阅读已编译草稿 · 修订 {page.revision}</summary>
          <p>{page.compiled.scope}</p>{[...new Set(page.compiled.claims.map(c=>c.section))].map(section=><div key={section}><h3>{section}</h3>
            <ul>{page.compiled!.claims.filter(c=>c.section===section).map(c=><li key={c.id}>{c.text}
              <small>{[...new Set(c.citations.map(cite=>cite.sourceId))].map(id=>{const src=page.material.sources.find(s=>s.id===id);return src?[src.title,src.locator].join(' · '):'来源待补';}).join(' / ')}</small>
            </li>)}</ul></div>)}</details>}
        <section className="wiki-section"><div className="wiki-section-head"><div><h3>页面与资料</h3></div><span className="wiki-muted">{sourceCount} 份来源</span></div>
          <div className="wiki-grid"><label>页面标题<input value={material.title} disabled={editingLocked} onChange={event => {setChanged();setMaterial({...material,title:event.target.value});}} placeholder="例如：固定资产处置"/></label><label>科目<select value={material.subject} disabled={editingLocked} onChange={event => {setChanged();setMaterial({...material,subject:event.target.value as WikiMaterial['subject']});setSearchResult(null);setSearchTried(false);}}>{wikiSubjects.map(subject => <option key={subject}>{subject}</option>)}</select></label><label>业务日期<input type="date" value={material.asOf} disabled={editingLocked} onChange={event => {setChanged();setMaterial({...material,asOf:event.target.value});}}/></label></div>
          <label className="wiki-field">题设与范围<textarea rows={2} value={material.scope} disabled={editingLocked} onChange={event => {setChanged();setMaterial({...material,scope:event.target.value});}} placeholder="说明讨论的业务、条件和适用范围"/></label>
          <details className="wiki-retrieval"><summary><Search size={15}/>从本机教材选择原文</summary><p>检索在本机进行。勾选后保留原书、页码和完整摘录；仅在模型生成前确认发送的内容时才会向所选模型发送。</p><div className="wiki-search"><label>检索词<input value={query} disabled={editingLocked} onChange={event => setQuery(event.target.value)} onKeyDown={event => {if (event.key === 'Enter') {event.preventDefault();void searchBooks();}}} placeholder="输入考点关键词"/></label><label className="wiki-year">教材年份<input type="number" min="2026" max="2040" value={searchYear} disabled={editingLocked} onChange={event => setSearchYear(event.target.value)}/></label><button type="button" className="secondary wiki-button" disabled={editingLocked || query.trim().length<2} onClick={() => void searchBooks()}><Search size={14}/>搜索教材</button></div>
            {searchResult && <p className="wiki-muted">{searchResult.notice}</p>}{searchTried && !searchResult?.evidence.length && <p className="wiki-muted">未找到匹配摘录，可换个关键词或检查教材索引。</p>}
            <div className="wiki-evidence">{searchResult?.evidence.map(evidence => <article key={evidence.id}><label><input type="checkbox" disabled={editingLocked} checked={material.sources.some(source => source.evidenceId === evidence.id)} onChange={() => toggleEvidence(evidence)}/><strong>{evidence.bookTitle} · PDF 第 {evidence.pdfPage} 页</strong></label>{evidence.chapterTitle && <small>{evidence.chapterTitle}</small>}<p>{evidence.text}</p>{!!evidence.warnings.length && <small>{evidence.warnings.join('；')}</small>}</article>)}</div>
          </details>
          <div className="wiki-source-list">{material.sources.map((source,index) => <article key={source.id} className="wiki-source"><div className="wiki-card-head"><strong>来源 {index+1} <small>{source.evidenceId ? '本机教材摘录' : '手工资料'}</small></strong><button type="button" className="wiki-link" disabled={editingLocked} onClick={() => {setChanged();setMaterial(old => ({...old,sources:old.sources.filter(item => item.id !== source.id)}));}}><Trash2 size={14}/>移除</button></div>
            <div className="wiki-grid wiki-grid-two"><label>来源标题<input value={source.title} disabled={editingLocked || !!source.evidenceId} onChange={event => patchSource(source.id,{title:event.target.value})} placeholder="文件、教材或法规名称"/></label><label>来源位置<input value={source.locator} disabled={editingLocked || !!source.evidenceId} onChange={event => patchSource(source.id,{locator:event.target.value})} placeholder="条号、章节或页码"/></label></div>
            <label className="wiki-field">来源原文<textarea rows={4} value={source.text} disabled={editingLocked} readOnly={!!source.evidenceId} onChange={event => patchSource(source.id,{text:event.target.value})} placeholder="粘贴用于判断的原文"/></label>
            {source.evidenceId ? <div className="wiki-inline-note">教材摘录保留本机证据标识，原文和位置不可直接改写。<button type="button" className="wiki-link" disabled={editingLocked} onClick={() => patchSource(source.id,{evidenceId:undefined,bookId:undefined,pdfPage:undefined})}>转为手工来源并编辑</button></div> : <details className="wiki-extra"><summary>补充出处信息（选填）</summary><div className="wiki-grid"><label>网址<input value={source.url ?? ''} disabled={editingLocked} onChange={event => patchSource(source.id,{url:event.target.value || undefined})} placeholder="https://…"/></label><label>文件日期<input value={source.documentDate ?? ''} disabled={editingLocked} onChange={event => patchSource(source.id,{documentDate:event.target.value || undefined})} placeholder="例如 2025-01-01"/></label><label>生效日期<input value={source.effectiveDate ?? ''} disabled={editingLocked} onChange={event => patchSource(source.id,{effectiveDate:event.target.value || undefined})} placeholder="例如 2025-07-01"/></label></div></details>}
          </article>)}</div><button type="button" className="secondary wiki-button" disabled={editingLocked} onClick={() => {setChanged();setMaterial(old => ({...old,sources:[...old.sources,emptySource()]}));}}><Plus size={14}/>添加手工来源</button>
        </section>
        <section className="wiki-section"><div className="wiki-section-head"><div><h3>考点结论与复核</h3></div><div className="wiki-filter"><span className="wiki-muted">{claims.length} 条结论</span>{page?.compiled&&!dirty&&<button type="button" className="wiki-link" aria-pressed={onlyFlagged} onClick={()=>setOnlyFlagged(v=>!v)}>{onlyFlagged?'显示全部结论':'只看优先复核'}</button>}</div></div><p className="wiki-muted">先核对标记的结论和原文。修正后保存，复核会随新修订更新。</p>
          {!claims.length && <div className="wiki-empty">可手工添加结论，或在下方选择模型，根据资料生成。</div>}
          {onlyFlagged&&!dirty&&page?.compiled&&!Object.values(page.checks).some(c=>c.priority==='review')&&<p className="wiki-muted">本页没有优先复核项。</p>}
          <div className="wiki-claim-list">{claims.map((claim,index) => {
            const check = !dirty ? page?.checks[claim.id] : undefined;
            if(onlyFlagged&&!dirty&&page?.compiled&&check?.priority!=='review')return null;
            const usedSources=material.sources.filter(source=>claim.citations.some(c=>c.sourceId===source.id));
            const human = !!check && page?.human[claim.id]?.key === check.key;
            const review = reviewLabel(check);
            return <article key={claim.id} className="wiki-claim"><div className="wiki-card-head"><div><strong>结论 {index+1}</strong>{page && !dirty && <span className={'wiki-badge '+review.tone}>{review.label}</span>}{check && !check.quoteOk && <span className="wiki-badge warning">引用错误</span>}{human && <span className="wiki-human"><Check size={12}/>人工已查</span>}</div><button type="button" className="wiki-link" disabled={editingLocked} onClick={() => {setChanged();setClaims(old => old.filter(item => item.id !== claim.id));}}><Trash2 size={14}/>移除</button></div>
              <div className="wiki-grid wiki-claim-fields"><label>章节标题<input value={claim.section} disabled={editingLocked} onChange={event => patchClaim(claim.id,{section:event.target.value})} placeholder="例如：确认条件"/></label><label>结论内容<textarea rows={2} value={claim.text} disabled={editingLocked} onChange={event => patchClaim(claim.id,{text:event.target.value})} placeholder="写一条可核对的结论"/></label></div>
              <div className="wiki-citations">{claim.citations.map((citation,i) => <div className="wiki-citation" key={i}><label>引用来源<select value={citation.sourceId} disabled={editingLocked} onChange={event => patchClaim(claim.id,{citations:claim.citations.map((item,n) => n === i ? {...item,sourceId:event.target.value} : item)})}><option value="">请选择来源</option>{material.sources.map((source,n) => <option key={source.id} value={source.id}>{[source.title||`来源 ${n+1}`,source.locator].filter(Boolean).join(' · ')}</option>)}{citation.sourceId && !material.sources.some(source => source.id === citation.sourceId) && <option value={citation.sourceId}>原来源已移除</option>}</select></label><label>原文短引<textarea rows={2} value={citation.quote} disabled={editingLocked} onChange={event => patchClaim(claim.id,{citations:claim.citations.map((item,n) => n === i ? {...item,quote:event.target.value} : item)})} placeholder="粘贴来源中的连续短引"/></label><button type="button" className="wiki-link" aria-label={`移除结论 ${index+1} 的引用 ${i+1}`} disabled={editingLocked} onClick={() => patchClaim(claim.id,{citations:claim.citations.filter((_,n) => n !== i)})}>移除</button></div>)}</div>
              <button type="button" className="wiki-link" disabled={editingLocked || !material.sources.length} onClick={() => patchClaim(claim.id,{citations:[...claim.citations,{sourceId:material.sources[0]?.id ?? '',quote:''}]})}><Plus size={13}/>添加引用</button>
              {!!usedSources.length&&<details className="wiki-evidence-view"><summary>核对所引原文</summary>{usedSources.map(source=><div key={source.id}><strong>{source.title} · {source.locator}</strong><p>{source.text}</p>{source.evidenceId&&source.bookId&&source.pdfPage&&<button type="button" className="wiki-link" onClick={()=>w.openTextbookReference({bookId:source.bookId!,page:source.pdfPage!})}>打开教材原页</button>}</div>)}</details>}
              {check && <div className="wiki-check"><span>{check.reason}</span>{check.probabilities && <small>模型分数　支持 {check.probabilities.supported.toFixed(2)} · 矛盾 {check.probabilities.contradicted.toFixed(2)} · 未说明 {check.probabilities.not_stated.toFixed(2)}</small>}<button type="button" className="secondary wiki-button" disabled={editingLocked} onClick={() => void markClaim(claim.id,!human)}>{human ? '撤销人工已查' : '标记人工已查'}</button></div>}
            </article>;
          })}</div><button type="button" className="secondary wiki-button" disabled={editingLocked} onClick={() => {setChanged();setClaims(old => [...old,emptyClaim(material.sources[0]?.id)]);}}><Plus size={14}/>添加结论</button>
        </section>
        <section className="wiki-section wiki-actions"><div className="wiki-section-head"><div><h3>保存或生成</h3></div></div>
          <div className="wiki-action-row"><div><strong>{selectedId ? '保存人工修订' : '保存手工草稿'}</strong><p>原文与结论保存在本机，随后自动进行本机复核，不调用外部模型。</p></div><button type="button" className="secondary wiki-button" disabled={editingLocked || !claims.length} onClick={() => void saveManual()}>{busy || (selectedId ? '保存修订' : '保存手工草稿')}</button></div>
          {!selectedId && <div className="wiki-action-row"><div><strong>用模型生成考点</strong><p>先查看实际发送内容，确认后再向所选模型发送资料。</p></div><label>生成模型<select value={providerId} disabled={editingLocked} onChange={event => {setProviderId(event.target.value);setPreview(null);setConsent(false);}}><option value="">请选择模型</option>{providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name} / {provider.model}</option>)}</select></label><button type="button" className="primary wiki-button" disabled={editingLocked || !providerId} onClick={() => void preparePreview()}>查看发送内容</button></div>}
          {!selectedId && !providers.length && <p className="wiki-muted">尚无可用文本模型。可以先保存手工草稿，或到模型配置中添加模型。</p>}
          {preview && <div className="wiki-preview"><h4>确认模型生成</h4><p>目标：<strong>{preview.providerName} / {preview.model}</strong></p><p>下列资料和完整提示词将发送给目标模型。请检查是否包含不希望发送的内容。</p><details open><summary>来源与原文 · {preview.material.sources.length} 份</summary>{preview.material.sources.map(source => <article key={source.id}><strong>{source.title} · {source.locator}</strong><pre>{source.text}</pre></article>)}</details><details open><summary>实际提示词</summary><pre>{preview.prompt}</pre></details><label className="wiki-consent"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)}/>我已核对目标模型、来源和提示词，同意发送。</label><div className="wiki-preview-actions"><button type="button" className="secondary wiki-button" disabled={!!busy} onClick={() => {setPreview(null);setConsent(false);}}>返回修改</button><button type="button" className="primary wiki-button" disabled={!!busy || !consent} onClick={() => void compilePreview()}>{busy || '确认发送并生成'}</button></div></div>}
        </section>
        {page?.compiled && <details className="wiki-compiled"><summary>查看 Markdown 源文</summary><pre>{page.compiled.markdown}</pre></details>}
      </section>
    </div>
  </div>;
}
