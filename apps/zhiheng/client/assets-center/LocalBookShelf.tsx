import {useEffect,useRef,useState} from 'react';
import {ArrowLeft,BookOpen,ChevronLeft,ChevronRight,Folder,Search} from 'lucide-react';
import {api} from '../workspace';
import type {ShelfBook,ShelfFolder} from '../../shared/book-shelf';
import BookPdfCanvas from '../components/BookPdfCanvas';
import './book-shelf.css';

function BookReader({book,guide,back}:{book:ShelfBook;guide:boolean;back:()=>void}){
  const [page,setPage]=useState(1),[jump,setJump]=useState('1'),[query,setQuery]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[searched,setSearched]=useState(false);
  const [hits,setHits]=useState<{page:number;snippet:string;quality:string}[]>([]);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  function go(n:number){if(Number.isInteger(n)&&n>=1&&n<=book.pages){setPage(n);setJump(String(n));}}
  async function search(e:React.FormEvent){
    e.preventDefault();if(query.trim().length<2)return;
    pending.current?.abort();const controller=new AbortController();pending.current=controller;
    setError('');setBusy(true);setSearched(false);setHits([]);
    try{const result=await api<{hits:typeof hits}>('/book-shelf/search','POST',{bookId:book.id,query:query.trim()},controller.signal);
      if(!controller.signal.aborted){setHits(result.hits);setSearched(true);}
    }catch(reason){if(!controller.signal.aborted)setError((reason as Error).message);}
    finally{if(!controller.signal.aborted)setBusy(false);}
  }
  return <section className="bs-reader" aria-label="本机原书阅读">
    <div className="bs-toolbar"><button type="button" onClick={back}><ArrowLeft size={14}/>返回文件夹</button><h3>{book.title}</h3>
    <form onSubmit={e=>{e.preventDefault();go(Number(jump));}} aria-label="原书翻页">
      <button type="button" aria-label="上一页" disabled={page<=1} onClick={()=>go(page-1)}><ChevronLeft size={14}/></button>
      <input type="number" aria-label="原书页码" min={1} max={book.pages} value={jump} onChange={e=>setJump(e.target.value)}/>
      <span>/ {book.pages}</span><button type="submit">跳页</button>
      <button type="button" aria-label="下一页" disabled={page>=book.pages} onClick={()=>go(page+1)}><ChevronRight size={14}/></button>
    </form></div>
    {guide&&<section className="bs-find"><form onSubmit={search}><Search size={15}/><input aria-label="在本册中语义检索" value={query} maxLength={200} placeholder="用一句话查本册内容" onChange={e=>setQuery(e.target.value)}/>
      <button disabled={busy||query.trim().length<2}>{busy?'正在检索…':'查本册'}</button></form>
      {error&&<p role="alert">{error}</p>}
      {searched&&<details open key={hits.map(h=>h.page).join('-')}><summary>相关原页 · {hits.length} 项</summary>
      {hits.map(hit=><button type="button" className="bs-hit" key={hit.page} onClick={()=>go(hit.page)}><b>第 {hit.page} 页</b><span>{hit.snippet}</span></button>)}</details>}
    </section>}
    <BookPdfCanvas url={book.pdfUrl} page={page} label={book.title+' · PDF 第 '+page+' 页'}/>
  </section>;
}

export default function LocalBookShelf(){
  const [folders,setFolders]=useState<ShelfFolder[]|null>(null),[folderId,choose]=useState<string|null>(null);
  const [book,setBook]=useState<ShelfBook|null>(null),[error,setError]=useState(''),[revision,reload]=useState(0);
  useEffect(()=>{const ctrl=new AbortController();setError('');
    api<ShelfFolder[]>('/book-shelf','GET',undefined,ctrl.signal).then(f=>{if(!ctrl.signal.aborted)setFolders(f);}).catch(e=>{if(!ctrl.signal.aborted)setError(e.message);});
    return()=>ctrl.abort();},[revision]);
  const folder=folders?.find(f=>f.id===folderId);
  return <section className="bs-library" aria-label="本机资源书架">
    {!book&&<div className="bs-breadcrumb"><button type="button" disabled={!folder} onClick={()=>choose(null)}>资源文件夹</button>{folder&&<><ChevronRight size={13}/><strong>{folder.name}</strong></>}</div>}
    {error?<p role="alert">{error} <button onClick={()=>reload(r=>r+1)}>重新读取</button></p>:!folders?<p role="status">正在读取本机书架…</p>:
    book?<BookReader key={book.id} book={book} guide={folderId==='dongao'} back={()=>setBook(null)}/>:
    folder?<>{!folder.books.length&&<p>本机尚未登记该组电子书。</p>}<div className="bs-list">
      {folder.books.map(b=><button type="button" key={b.id} disabled={!b.available} onClick={()=>setBook(b)}>
        <BookOpen size={19}/><span><strong>{b.title}</strong><small>{b.available?'PDF · '+b.pages+' 页':'本机未连接原件'}</small></span><ChevronRight size={14}/></button>)}
    </div></>:<div className="bs-folders">{folders.map(f=><button type="button" key={f.id} onClick={()=>choose(f.id)}><Folder size={26} strokeWidth={1.4}/><span><strong>{f.name}</strong><small>{f.books.filter(b=>b.available).length} 本可读</small></span><ChevronRight size={15}/></button>)}</div>}
  </section>;
}

