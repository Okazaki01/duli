import {useEffect, useRef, useState, type FormEvent} from 'react';
import {BookOpen, Globe2, RefreshCw, Search} from 'lucide-react';
import {api, useWorkspace} from '../workspace';
import type {PublicCatalog, PublicSearchResults} from '../../../../packages/contracts/src/platform-knowledge';
import './published-library.css';

type Catalog = {status:'signed-out'|'closed';libraries:[]} | ({status:'published';viewerId:string}&PublicCatalog);
export default function PublishedLibraries({ defaultLibrary }: {
  defaultLibrary?: string;
} = {}) {
  const {go}=useWorkspace();
  const [catalog,setCatalog]=useState<Catalog|null>(null), [library,setLibrary]=useState('');
  const [query,setQuery]=useState(''), [results,setResults]=useState<PublicSearchResults|null>(null);
  const [problem,setProblem]=useState(''), [busy,setBusy]=useState(false), [revision,setRevision]=useState(0);
  const activeSearch=useRef<AbortController|null>(null);
  function resetQuery(){
    activeSearch.current?.abort();activeSearch.current=null;
    setBusy(false);setResults(null);setProblem('');setQuery('');
  }
  function reload(){resetQuery();setCatalog(null);setLibrary('');setRevision(n=>n+1);}
  useEffect(()=>{
    const controller=new AbortController();
    void api<Catalog>('/account/public-knowledge','GET',undefined,controller.signal).then(data=>{
      if(!controller.signal.aborted){
        setCatalog(data);
        setLibrary(data.libraries.some(item=>item.id===defaultLibrary)?defaultLibrary!:data.libraries[0]?.id??'');
      }
    }).catch(e=>{if(!controller.signal.aborted)setProblem((e as Error).message);});
    window.addEventListener('duli-account-changed',reload);
    return ()=>{controller.abort();activeSearch.current?.abort();window.removeEventListener('duli-account-changed',reload);};
  },[revision,defaultLibrary]);
  async function search(event:FormEvent){
    event.preventDefault();
    if(catalog?.status!=='published'||!library||!query.trim()||busy)return;
    activeSearch.current?.abort();const controller=new AbortController();activeSearch.current=controller;
    setBusy(true);setProblem('');setResults(null);
    try{
      const data=await api<PublicSearchResults>('/account/public-knowledge/search','POST',
        {libraryId:library,query:query.trim()},controller.signal,false,catalog.viewerId);
      if(!controller.signal.aborted)setResults(data);
    }catch(e){if(!controller.signal.aborted)setProblem((e as Error).message);}
    finally{if(!controller.signal.aborted)setBusy(false);}
  }
  return <article className="kb-published" aria-label="平台公共库">
    <header><div className="kb-published-title"><Globe2 size={21}/><h1>平台公共库</h1></div>
      <button type="button" onClick={reload} aria-label="刷新公共资料"><RefreshCw size={14}/>刷新</button></header>
    <p className="kb-published-intro">查找平台已发布的资料，查看原文摘录和出处。</p>
    {problem&&<p className="kb-published-error" role="alert">{problem}</p>}
    {!catalog&&!problem&&<p role="status">正在读取公共目录…</p>}
    {catalog?.status==='signed-out'&&<div className="kb-published-panel"><BookOpen size={23}/>
      <div><h2>登录后查看公共资料</h2><p>使用独砺账号检查平台已开放的知识库。</p></div>
      <button type="button" onClick={()=>go('account')}>前往账号与设备</button></div>}
    {(catalog?.status==='closed'||(catalog?.status==='published'&&!catalog.libraries.length))&&
      <div className="kb-published-panel"><BookOpen size={23}/><div><h2>暂时没有可查的公共资料</h2><p>平台开放资料后，刷新即可查看。</p></div></div>}
    {catalog?.status==='published'&&catalog.libraries.length>0&&<section className="kb-public-search">
      <form onSubmit={search}>
        <label>公共知识库<select value={library} onChange={e=>{resetQuery();setLibrary(e.target.value);}}>
          {catalog.libraries.map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
        <label>搜索词<input maxLength={500} value={query} onChange={e=>{activeSearch.current?.abort();activeSearch.current=null;setBusy(false);setResults(null);setProblem('');setQuery(e.target.value);}} placeholder="输入要找的内容"/></label>
        <button disabled={busy||!query.trim()}><Search size={14}/>{busy?'搜索中…':'在公共库搜索'}</button>
      </form><small>点击搜索会将这里填写的搜索词发送给平台。</small>
      {results&&<section aria-label="公共资料检索结果" aria-live="polite">
        <h2>{results.hits.length?'找到的摘录':'没有找到匹配的摘录'}</h2>
        {results.hits.map((hit,i)=><article key={hit.documentId+'/'+hit.fragmentId+'/'+i}><strong>{hit.title}</strong><p>{hit.text}</p>
          <details><summary>出处编号</summary><small>文档 {hit.documentId} · 片段 {hit.fragmentId}</small></details></article>)}</section>}
    </section>}
  </article>;
}
