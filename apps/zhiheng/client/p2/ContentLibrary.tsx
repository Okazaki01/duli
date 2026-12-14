import { useEffect, useRef, useState } from 'react';
import { BookOpen, Check, Download, FileUp } from 'lucide-react';
import { learningUnits, unitNames, type ContentPack, type InstalledPack, type LearningUnit } from '../../shared/p2-contracts';
import { collectionMaxBytes, type CollectionPreview } from '../../shared/content-collections';
import type { PackSourceStatus, SignedCollectionPreview, SourceCardPreview, WithdrawalPreview } from '../../shared/content-sources';
import type { UpdatePreview } from '../../shared/content-issuer';
import { Heading } from '../components/ui';
import { api, ApiError, useWorkspace } from '../workspace';
import ContentVersions from './ContentVersions';
import ContentCollections, { CollectionImportModal } from './ContentCollections';
import ContentSources, { SourceFileModal, type SourceFilePreview } from './ContentSources';
import ContentIssuer from './ContentIssuer';
import './p2.css';

type PackPreview = { key: string; digest: string; pack: ContentPack; existing: boolean; notice: string };
type BackupSummary = { added: {attempts:number;tasks:number;notes:number}; existingKept:number; displayName:string; p2Included:boolean; p2Notice:string; coreNotice?:string; profileKept:boolean; fingerprint:string };

function restrictedSource(status?: PackSourceStatus) {
  return status?.status === 'withdrawn' || status?.status === 'source_disabled' || status?.status === 'signature_missing';
}

function SourceNotice({ status }: { status?: PackSourceStatus }) {
  if (!status || status.status === 'unverified') return <p className="p2-source-state">来源尚未登记核对，内容和授权为提供方声明。</p>;
  if (status.status === 'verified') return <p className="p2-source-state">已登记来源 {status.sourceName} · 签名核对通过。专业内容仍需按资料的审核声明核对。</p>;
  if (status.status === 'withdrawn') return <div className="p2-source-state p2-source-state-warning" role="status">
    <strong>已收到来源撤回通知</strong><p>{status.sourceName} · {status.reason}</p>
    <p>截至本机已收到的通知，该版本仅供历史回看。可复制已有草稿。</p>
  </div>;
  return <div className="p2-source-state p2-source-state-warning" role="status">
    <strong>{status.status === 'source_disabled' ? '此来源已停用' : '此版本等待来源签名核对'}</strong>
    <p>来源 {status.sourceName} · 当前版本仅供历史回看，可复制已有草稿。</p>
  </div>;
}

function PackDetails({ pack }: { pack: ContentPack }) {
  return <div className="p2-details">
    <dl>
      <div><dt>年度与版本</dt><dd>{pack.year} · {pack.id}@{pack.version}</dd></div>
      <div><dt>大纲</dt><dd>{pack.syllabus.status === 'verified' ? `作者声明已核验 · ${pack.syllabus.version}` : '未核验'} · {pack.syllabus.source}</dd></div>
      <div><dt>法规日期</dt><dd>{pack.regulationAsOf}（包内登记日期，需自行核验适用性）</dd></div>
      <div><dt>来源与权利</dt><dd>{pack.source.author} · {pack.source.title} · {pack.source.locator}<br/>{pack.source.rights === 'original' ? '作者声明原创' : '作者声明已授权'}：{pack.source.rightsStatement}</dd></div>
      <div><dt>审核</dt><dd>{pack.review.status === 'reviewed' ? `作者声明已审核 · ${pack.review.reviewer} · ${pack.review.reviewedAt?.slice(0,10)}` : '未经专业审核'} · {pack.review.scope}</dd></div>
    </dl>
    <p className="p2-note">来源、授权与审核为内容提供方声明；独砺校验格式与版本一致性，不认证专业质量。</p>
    <details><summary>查看各科已包含和尚未包含的内容</summary>
    <div className="p2-coverage">{pack.coverage.map(c => <div key={c.unit}><strong>{unitNames[c.unit]}</strong><p>已包含：{c.covered.join('、')}</p><p>尚未包含：{c.gaps.join('、')}</p></div>)}</div></details>
  </div>;
}

export default function ContentLibrary() {
  const w = useWorkspace(), data = w.state.p2;
  const [year, setYear] = useState(w.state.profile.targetYear);
  const [unit, setUnit] = useState<LearningUnit | 'all'>('all');
  const [selectedKey, setSelectedKey] = useState('');
  const [lessonId, setLessonId] = useState('');
  const [practice, setPractice] = useState(false);
  const [draft, setDraft] = useState('');
  const [completed, setCompleted] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [draftExit, setDraftExit] = useState<{ proceed: () => void } | null>(null);
  const [draftRevision,setDraftRevision]=useState(0);
  const [answer, setAnswer] = useState(false);
  const [pending, setPending] = useState(false);
  const [filePreview, setFilePreview] = useState<PackPreview | null>(null);
  const [collectionPreview, setCollectionPreview] = useState<CollectionPreview | null>(null);
  const [sourcePreview, setSourcePreview] = useState<SourceFilePreview | null>(null);
  const [sourceRefresh, setSourceRefresh] = useState(0);
  const [fileLoading, setFileLoading] = useState(false);
  const [backup, setBackup] = useState<{input:unknown;summary:BackupSummary}|null>(null);
  const [backupChanged, setBackupChanged] = useState(false);
  const [ackImport, setAckImport] = useState(false);
  const [localError, setLocalError] = useState('');
  const fileRequest = useRef(0);
  useEffect(() => () => { fileRequest.current++; }, []);
  useEffect(()=>{
    w.setNavigationGuard(dirty ? ()=>window.confirm('当前草稿尚未保存。离开将丢失草稿，确定继续吗？') : null);
    const beforeUnload=(event:BeforeUnloadEvent)=>{if(dirty){event.preventDefault();event.returnValue='';}};
    window.addEventListener('beforeunload',beforeUnload);
    return ()=>{w.setNavigationGuard(null);window.removeEventListener('beforeunload',beforeUnload);};
  },[dirty]);
  if (!data) return <section className="panel"><h2>年度内容暂不可用</h2><p>请刷新页面后重试。</p></section>;
  const years = [...new Set([data.targetYear, ...data.packs.map(p => p.pack.year)])].sort((a,b)=>b-a);
  const groups = new Map<string, InstalledPack[]>();
  data.packs.filter(pack => pack.pack.year === year).forEach(pack => {
    const versions = groups.get(pack.pack.id) ?? [];
    versions.push(pack);
    groups.set(pack.pack.id, versions);
  });
  const available = [...groups.entries()].map(([id, versions]) => {
    versions.sort((a, b) => a.importedAt.localeCompare(b.importedAt));
    const preferred = data.packSelections?.find(selection => selection.id === `${year}/${id}`);
    const pack = versions.find(version => version.key === preferred?.packKey) ?? versions[0];
    return { id, versions, pack, preferred };
  }).filter(group => unit === 'all' || group.versions.some(version => version.pack.coverage.some(coverage => coverage.unit === unit)));
  const selected = data.packs.find(pack => pack.key === selectedKey && pack.pack.year === year);
  const selectedVersions = selected ? data.packs.filter(pack => pack.pack.id === selected.pack.id).sort((a, b) => a.importedAt.localeCompare(b.importedAt)) : [];
  const selectedPreference = selected && data.packSelections?.find(selection => selection.id === `${selected.pack.year}/${selected.pack.id}`);
  const selectedSource = selected && data.sourceStatuses?.find(status => status.key === selected.key && status.digest === selected.digest);
  const sourceReadOnly = restrictedSource(selectedSource);
  const lessons = selected?.pack.lessons.filter(l=>unit==='all'||l.unit===unit) ?? [];
  const lesson = lessons.find(l=>l.id===lessonId);
  const needsPractice = !!selected && (selected.pack.year!==data.targetYear || selected.pack.review.status!=='reviewed' || selected.pack.syllabus.status!=='verified');
  const visible = !!selected && (sourceReadOnly || !needsPractice || practice);
  function leaveDraft(proceed: () => void) {
    if (dirty) setDraftExit({ proceed });
    else proceed();
  }
  function changeFilter(nextYear: number, nextUnit: LearningUnit | 'all') {
    if(pending||w.workspaceBusy)return;
    leaveDraft(() => {
      setYear(nextYear); setUnit(nextUnit); setSelectedKey(''); setLessonId(''); setPractice(false); setDirty(false); setAnswer(false);
    });
  }
  function choosePack(pack: InstalledPack) {
    if(pending||w.workspaceBusy)return;
    if (selectedKey === pack.key) return;
    leaveDraft(() => {
      setSelectedKey(pack.key); setLessonId(''); setPractice(false); setDirty(false); setAnswer(false); setLocalError('');
    });
  }
  function chooseLesson(id: string) {
    if(pending||w.workspaceBusy)return;
    if (!selected) return;
    leaveDraft(() => {
      const saved = data!.progress.find(p=>p.packKey===selected.key && p.lessonId===id);
      setLessonId(id); setDraft(saved?.draft ?? ''); setDraftRevision(saved?.revision ?? 0); setCompleted(saved?.completed ?? false); setDirty(false); setAnswer(false);
    });
  }
  async function setPreferred() {
    if (!selected || sourceReadOnly || selectedPreference?.packKey === selected.key || pending || !w.beginMutation()) return;
    setPending(true); setLocalError('');
    try {
      await api('/learning/content/selection', 'PUT', {
        packKey: selected.key, digest: selected.digest, expectedRevision: selectedPreference?.revision ?? 0,
      });
      try { await w.refresh(); w.setToast('已设置常用版本。'); }
      catch { setLocalError('常用版本已保存，请刷新页面后查看。'); }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'CONTENT_SELECTION_CHANGED') {
        await w.refresh().catch(() => {});
        setLocalError('常用版本已在其他窗口修改，请查看当前选择后重试。');
      } else {
        setLocalError(error instanceof Error ? error.message : '暂时无法保存常用版本，请重试。');
      }
    } finally { setPending(false); w.endMutation(); }
  }
  async function save() {
    if (!selected || !lesson || sourceReadOnly || pending || !w.beginMutation()) return;
    setPending(true); setLocalError('');
    try {
      const saved=await api<{revision:number}>('/learning/content/progress','PUT',{packKey:selected.key,lessonId:lesson.id,draft,completed,acknowledgePractice:practice,expectedRevision:draftRevision});
      setDraftRevision(saved.revision);
      await w.refresh(); setDirty(false); w.setToast('当前内容版本的草稿与学习状态已保存。');
    } catch (error) { setLocalError((error as Error).message); if(error instanceof ApiError)await w.refresh().catch(()=>{}); }
    finally { setPending(false); w.endMutation(); }
  }
  async function previewFile(file?: File) {
    const request = ++fileRequest.current;
    setFilePreview(null); setCollectionPreview(null); setSourcePreview(null); setAckImport(false); setLocalError('');
    if (!file) { setFileLoading(false); return; }
    setFileLoading(true);
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('学习资料文件不能超过 10 MB。');
      const input: unknown = JSON.parse(await file.text());
      const format = typeof input === 'object' && input !== null && 'format' in input ? input.format : undefined;
      if (format === 'DULI_CONTENT_SOURCE') {
        const result = await api<SourceCardPreview>('/learning/sources/preview', 'POST', input);
        if (request === fileRequest.current) setSourcePreview({ kind: 'source', value: result });
      } else if (format === 'DULI_SIGNED_COLLECTION') {
        const result = await api<SignedCollectionPreview>('/learning/sources/collections/preview', 'POST', input);
        if (request === fileRequest.current) setSourcePreview({ kind: 'collection', value: result });
      } else if (format === 'DULI_CONTENT_WITHDRAWALS') {
        const result = await api<WithdrawalPreview>('/learning/sources/withdrawals/preview', 'POST', input);
        if (request === fileRequest.current) setSourcePreview({ kind: 'withdrawal', value: result });
      } else if (format === 'DULI_SIGNED_UPDATE') {
        const result = await api<UpdatePreview>('/learning/updates/preview', 'POST', input);
        if (request === fileRequest.current) setSourcePreview({ kind: 'update', value: result });
      } else if (format === 'DULI_LEARNING_COLLECTION') {
        if (file.size > collectionMaxBytes) throw new Error('学习资料集不能超过 8 MB。');
        const result = await api<CollectionPreview>('/learning/collections/preview', 'POST', input);
        if (request === fileRequest.current) setCollectionPreview(result);
      } else {
        if (file.size > 2 * 1024 * 1024) throw new Error('单个资料包不能超过 2 MB。');
        const result = await api<PackPreview>('/learning/content/preview', 'POST', input);
        if (request === fileRequest.current) setFilePreview(result);
      }
    } catch (error) {
      if (request === fileRequest.current) setLocalError(error instanceof SyntaxError ? '文件不是有效的 JSON，请选择学习资料文件。' : (error as Error).message);
    } finally {
      if (request === fileRequest.current) setFileLoading(false);
    }
  }
  async function importFile() {
    if (!filePreview || !ackImport || pending || !w.beginMutation()) return;
    setPending(true); setLocalError('');
    try {
      const result = await api<{key:string;reused:boolean}>('/learning/content/import','POST',{pack:filePreview.pack,digest:filePreview.digest,acknowledge:true});
      await w.refresh(); setFilePreview(null); setAckImport(false);
      w.setToast(result.reused?'该内容版本已存在，未重复导入。':'内容包已导入本机。');
    } catch (error) { setLocalError((error as Error).message); }
    finally { setPending(false); w.endMutation(); }
  }
  async function previewBackup(file?: File) {
    if(!file||pending||!w.beginMutation())return;
    setBackup(null);setBackupChanged(false);setLocalError('');setPending(true);
    try {
      if(file.size>10*1024*1024)throw new Error('学习备份不能超过 10 MB。');
      const input:unknown=JSON.parse(await file.text());
      if(new TextEncoder().encode(JSON.stringify({backup:input,fingerprint:'0'.repeat(64)})).byteLength>10*1024*1024)throw new Error('备份连同确认信息超过 10 MB，请选择较小的学习备份。');
      const summary=await api<BackupSummary>('/import/preview','POST',input);
      setBackup({input,summary});
    } catch(error) {setLocalError(error instanceof SyntaxError?'文件不是有效的 JSON，请选择学习备份。':(error as Error).message);}
    finally {setPending(false);w.endMutation();}
  }
  async function restoreBackup() {
    if(!backup||pending||!w.beginMutation())return;
    setPending(true);setLocalError('');
    try {
      const result=await api<BackupSummary>('/import/confirm','POST',{backup:backup.input,fingerprint:backup.summary.fingerprint});
      await w.refresh();setBackup(null);setSourceRefresh(value => value + 1);
      w.setToast(`学习备份已合并：新增 ${result.added.attempts} 条作答、${result.added.tasks} 项计划、${result.added.notes} 篇笔记。`);
    } catch(error) {setLocalError((error as Error).message);if(error instanceof ApiError&&error.code==='BACKUP_PREVIEW_CHANGED')setBackupChanged(true);}
    finally {setPending(false);w.endMutation();}
  }
  async function refreshBackupPreview() {
    if(!backup||pending||!w.beginMutation())return;
    setPending(true);setLocalError('');
    try {const summary=await api<BackupSummary>('/import/preview','POST',backup.input);setBackup({...backup,summary});setBackupChanged(false);}
    catch(error) {setLocalError((error as Error).message);}
    finally {setPending(false);w.endMutation();}
  }
  async function downloadSelectedPack() {
    if (!selected || sourceReadOnly || pending || !w.beginMutation()) return;
    setPending(true); setLocalError('');
    try {
      const file = await api<{ filename: string; contents: string }>('/learning/content/export', 'POST', {packKey:selected.key,digest:selected.digest});
      const blob = new Blob([file.contents], {type:'application/json;charset=utf-8'});
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      const filename = file.filename.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 175);
      anchor.href = url;
      anchor.download = filename.toLowerCase().endsWith('.json') ? filename : `${filename || '独砺学习包'}.json`;
      document.body.appendChild(anchor);
      try { anchor.click(); }
      finally { anchor.remove(); window.setTimeout(()=>URL.revokeObjectURL(url), 30000); }
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : '学习包下载失败，请重试。');
      if (error instanceof ApiError) await w.refresh().catch(()=>{});
    } finally { setPending(false); w.endMutation(); }
  }
  return <div className="p2-page">
    <Heading eyebrow="ANNUAL CONTENT" title="学习资料" description="选择资料包和科目，阅读内容并记录学习心得。" />
    <section className="p2-status panel">
      <div><span className="eyebrow">目标年度 {data.targetYear}</span><h2>{data.verifiedPackKeys.length ? `有 ${data.verifiedPackKeys.length} 个资料包声明大纲已核验、内容已审核` : '目标年度暂无已核验的资料包'}</h2><p>请核对资料的年份、来源和适用日期。</p></div>
      <button className="secondary" onClick={()=>w.setSettings(true)}>调整学习档案</button>
    </section>
    {localError && <p className="p2-error" role="alert">{localError}</p>}
    <div className="p2-layout">
      <section className="panel p2-catalog">
        <div className="p2-title"><div><h2>本机内容</h2></div><BookOpen size={20}/></div>
        <div className="p2-filter"><label>内容年度<select aria-label="内容年度" value={year} onChange={e=>changeFilter(Number(e.target.value),unit)}>{years.map(y=><option key={y} value={y}>{y}{y===data.targetYear?' · 目标年度':''}</option>)}</select></label>
          <label>科目与试卷<select aria-label="科目与试卷" value={unit} onChange={e=>changeFilter(year,e.target.value as LearningUnit|'all')}><option value="all">全部单元</option>{learningUnits.map(id=><option key={id} value={id}>{unitNames[id]}</option>)}</select></label></div>
        <div className="p2-pack-list">{available.map(group=>{
          const status = data.sourceStatuses?.find(item => item.key === group.pack.key && item.digest === group.pack.digest);
          const sourceLabel = status?.status === 'withdrawn' ? '已撤回 · ' : status?.status === 'source_disabled' ? '来源已停用 · '
            : status?.status === 'signature_missing' ? '待核对来源签名 · ' : status?.status === 'verified' ? '来源签名已核对 · ' : '';
          return <button key={group.id} type="button" className={'p2-pack '+(group.id===selected?.pack.id?'selected':'')} onClick={()=>choosePack(group.pack)}><strong>{group.pack.pack.title}</strong><span>{group.pack.pack.year} 年资料 · {group.versions.length} 个版本</span><small>{group.preferred ? `常用 ${group.pack.pack.version} · ` : ''}{sourceLabel}{group.pack.pack.review.status==='reviewed'?'作者声明已审核':'未经专业审核'} · {group.pack.pack.lessons.length} 个材料</small></button>;
        })}
          {!available.length&&<div className="p2-empty"><strong>{year} 年暂无所选内容</strong><p>可以导入明确来源的本地内容包，或自行选择其他年度作为演练，不会自动替换目标年度。</p></div>}</div>
        <ContentCollections packs={data.packs}/>
        <ContentIssuer packs={data.packs} refreshKey={sourceRefresh} onChanged={() => setSourceRefresh(value => value + 1)}/>
        <ContentSources refreshKey={sourceRefresh} onChanged={() => setSourceRefresh(value => value + 1)}/>
        <div className="p2-import"><h3><FileUp size={16}/> 导入本地学习资料</h3><p>选择资料包、资料集、来源说明、撤回通知或更新文件 JSON，检查内容后确认。</p><input type="file" aria-label="选择学习资料 JSON" accept=".json,application/json" disabled={pending || fileLoading || w.workspaceBusy} onChange={e=>{void previewFile(e.target.files?.[0]); e.currentTarget.value='';}}/>{fileLoading && <p role="status">正在检查学习资料…</p>}</div>
        <div className="p2-import"><h3><FileUp size={16}/> 恢复学习备份</h3><p>选择学习备份文件（JSON 格式），先预览恢复后的变化。资料中心文件和模型密钥不包含在学习备份中。</p><input type="file" aria-label="选择学习备份 JSON" accept=".json,application/json" disabled={pending} onChange={e=>{void previewBackup(e.target.files?.[0]);e.currentTarget.value='';}}/></div>
      </section>
      <section className="panel p2-reading">
        {!selected ? <div className="p2-empty"><BookOpen size={28}/><h2>选择学习资料</h2><p>点击左侧资料包，查看来源和内容后开始学习。</p></div> : <>
          <span className="eyebrow">{selected.pack.year} · {selected.pack.id}@{selected.pack.version}</span><h2>{selected.pack.title}</h2>
          <SourceNotice status={selectedSource}/>
          <ContentVersions key={selected.key} selected={selected} versions={selectedVersions} preferred={selectedPreference} busy={pending || w.workspaceBusy} preferredDisabled={sourceReadOnly} onSelectVersion={choosePack} onSetPreferred={() => void setPreferred()}/>
          <PackDetails pack={selected.pack}/><button type="button" className="secondary" disabled={pending || w.workspaceBusy || sourceReadOnly} onClick={() => void downloadSelectedPack()}><Download size={16}/>下载学习包 JSON</button>
          {needsPractice&&!sourceReadOnly&&<label className="p2-check p2-alert"><input type="checkbox" checked={practice} disabled={pending} onChange={event => { const checked = event.target.checked; if (checked) setPractice(true); else leaveDraft(() => { setPractice(false); setLessonId(''); setDirty(false); }); }}/>我了解此包并非目标年度或尚未完成大纲与内容审核，仍以演练模式阅读。</label>}
          {visible&&<><h3>选择学习材料</h3><div className="p2-lesson-list">{lessons.map(item=><button key={item.id} className={item.id===lessonId?'selected':''} onClick={()=>chooseLesson(item.id)}><span>{unitNames[item.unit]} · {item.chapter}</span><strong>{item.title}</strong><small>{item.minutes} 分钟{data.progress.some(p=>p.packKey===selected.key&&p.lessonId===item.id&&p.completed)?' · 已自评完成':''}</small></button>)}{!lessons.length&&<p>这个资料包没有所选科目的内容，请选择其他科目。</p>}</div></>}
          {visible&&lesson&&<article className="p2-article"><div className="p2-title"><h3>{lesson.title}</h3><span>{unitNames[lesson.unit]} · {lesson.minutes} 分钟</span></div><p className="p2-prewrap">{lesson.body}</p><h4>材料与练习</h4><p className="p2-prewrap">{lesson.example}</p><label>我的草稿<textarea aria-label="我的草稿" rows={7} maxLength={20000} value={draft} disabled={pending} readOnly={sourceReadOnly} onChange={e=>{setDraft(e.target.value);setDirty(true);}} placeholder="记录思路、计算和待核实的问题…"/></label><button className="secondary" type="button" onClick={()=>setAnswer(!answer)}>{answer?'收起参考复盘':'查看参考复盘'}</button>{answer&&<div className="p2-reference"><strong>参考复盘</strong><p className="p2-prewrap">{lesson.referenceAnswer}</p></div>}<label className="p2-check"><input type="checkbox" checked={completed} disabled={pending || sourceReadOnly} onChange={e=>{setCompleted(e.target.checked);setDirty(true);}}/>我已完成本材料的阅读与自评（不代表考试评分或掌握度）</label><button className="primary" disabled={pending || sourceReadOnly} onClick={()=>void save()}><Check size={16}/>保存学习记录</button>{dirty&&<span className="p2-unsaved">有未保存的修改{sourceReadOnly ? '，可复制草稿留存' : ''}</span>}</article>}
        </>}
      </section>
    </div>
    {draftExit && <div className="modal-backdrop"><section className="modal panel p2-modal" role="alertdialog" aria-modal="true" aria-labelledby="p2-draft-exit-title">
      <h2 id="p2-draft-exit-title">当前草稿还没有保存</h2>
      <p>可以留在当前材料保存草稿，或放弃本次修改后继续切换。</p>
      <div className="p2-actions">
        <button type="button" className="secondary" autoFocus onClick={() => setDraftExit(null)}>留在当前材料</button>
        <button type="button" className="primary" disabled={pending || w.workspaceBusy} onClick={() => { draftExit.proceed(); setDraftExit(null); }}>放弃修改并切换</button>
      </div>
    </section></div>}
    {sourcePreview && <SourceFileModal key={`${sourcePreview.kind}-${sourcePreview.value.fingerprint}`} preview={sourcePreview} onClose={() => setSourcePreview(null)} onApplied={() => { setSourcePreview(null); setSourceRefresh(value => value + 1); }}/>}
    {collectionPreview && <CollectionImportModal preview={collectionPreview} onClose={() => setCollectionPreview(null)}/>}
    {filePreview&&<div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-import-title"><h2 id="p2-import-title">确认内容包信息</h2>{localError&&<p role="alert" className="p2-error">{localError}</p>}<p>{filePreview.existing?'此版本已存在；确认后不会重复导入。':'请核对以下内容后导入本机。'}</p><PackDetails pack={filePreview.pack}/><p className="p2-digest">版本摘要：{filePreview.digest}</p><label className="p2-check"><input type="checkbox" checked={ackImport} onChange={e=>setAckImport(e.target.checked)}/>我已查看来源、权利、审核声明及覆盖缺口。</label><div className="p2-actions"><button className="secondary" disabled={pending} onClick={()=>setFilePreview(null)}>取消</button><button className="primary" disabled={!ackImport||pending} onClick={()=>void importFile()}>确认导入</button></div></section></div>}
    {backup&&<div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-backup-title"><h2 id="p2-backup-title">预览学习备份</h2><p>合并后预计新增：{backup.summary.added.attempts} 条作答、{backup.summary.added.tasks} 项计划、{backup.summary.added.notes} 篇笔记；保留已有记录 {backup.summary.existingKept} 项。</p><p>{backup.summary.profileKept?'保留当前已完成建档及基础档案。':`将使用备份中的学习档案（${backup.summary.displayName}）。`}</p><p>{backup.summary.p2Included?'备份包含年度内容和补充的学习情况。':'这是旧版备份，不含年度内容和补充的学习情况。'}{backup.summary.p2Notice}</p>{backup.summary.coreNotice&&<p>{backup.summary.coreNotice}</p>}<p>模型密钥、资料中心文件和后台任务不包含在本次恢复中。</p>{localError&&<p role="alert" className="p2-error">{localError}</p>}<div className="p2-actions"><button className="secondary" disabled={pending} onClick={()=>setBackup(null)}>取消</button>{backupChanged?<button className="primary" disabled={pending} onClick={()=>void refreshBackupPreview()}>重新预览学习备份</button>:<button className="primary" disabled={pending} onClick={()=>void restoreBackup()}>确认恢复学习备份</button>}</div></section></div>}
  </div>;
}
