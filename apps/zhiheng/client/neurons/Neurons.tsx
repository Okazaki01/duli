import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, BookOpen, Database, Download, Maximize, Minimize, Orbit, RefreshCw, Search, Upload, X } from 'lucide-react';
import { subjects } from '../../shared/contracts';
import { edgeNames, type NeuronGraph } from '../../shared/neurons';
import { api, useWorkspace } from '../workspace';
import { NeuronScene } from './NeuronScene';
import './neurons.css';

type State = NeuronGraph & {storage:string;sources:{file:string;count:number;sha256:string}[]};
const shortProject=(name:string)=>name.split(/[\\/]/).filter(Boolean).at(-1)||name;
function exportJson(state:State){
  const data={version:1,memories:state.nodes.filter(n=>n.kind==='memory'),projects:state.nodes.filter(n=>n.kind==='project'),edges:state.edges,stats:state.stats,sources:state.sources};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  const a=document.createElement('a');a.href=url;a.download='独砺-神经元.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export default function Neurons(){
  const w=useWorkspace(),{openHarnessEntry,go}=w;
  const [panel,setPanel]=useState(false),[fullscreen,setFullscreen]=useState(false);
  const [data,setData]=useState<State|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [selected,select]=useState<string|null>(null),[query,setQuery]=useState(''),[subject,setSubject]=useState('全部');
  const [limit,setLimit]=useState(40),[edgeLimit,setEdgeLimit]=useState(40),[evidenceLimit,setEvidenceLimit]=useState(10);
  const input=useRef<HTMLInputElement>(null),seq=useRef(0);
  async function load(path='/neurons',body?:unknown){
    const id=++seq.current;setBusy(true);setError('');
    try{
      const value=await api<State>(path,body?'POST':'GET',body);
      if(id===seq.current){setData(value);select(old=>value.nodes.some(n=>n.id===old)?old:null);}
    }catch(e){if(id===seq.current)setError((e as Error).message);}
    finally{if(id===seq.current)setBusy(false);}
  }
  useEffect(()=>{void load();return()=>{seq.current++;};},[]);
  const nodes=useMemo(()=>new Map(data?.nodes.map(n=>[n.id,n])),[data]);
  const item=selected?nodes.get(selected):null;
  const rows=useMemo(()=>{
    const search=query.trim().toLowerCase();
    return (data?.nodes??[]).filter(n=>n.kind==='memory'&&(subject==='全部'||(n.subject||'未归科')===subject)
      &&(!search||[n.title,n.body,n.project,...n.keywords,...(n.evidence??[]).flatMap(e=>[e.question??'',e.user,e.assistant])]
        .some(value=>value.toLowerCase().includes(search))));
  },[data,query,subject]);
  const links=useMemo(()=>data?.edges.filter(e=>e.source===selected||e.target===selected)??[],[data,selected]);
  const scoped=useMemo(()=>{
    if(!data||subject==='全部')return data;
    const visible=new Set(data.nodes.filter(n=>n.kind==='memory'&&(n.subject||'未归科')===subject).map(n=>n.id));
    for(const edge of data.edges)if(edge.kind==='project'&&visible.has(edge.target))visible.add(edge.source);
    return {nodes:data.nodes.filter(n=>visible.has(n.id)),edges:data.edges.filter(e=>visible.has(e.source)&&visible.has(e.target))};
  },[data,subject]);
  const counts=useMemo(()=>{const result=new Map<string,number>();for(const n of data?.nodes??[])if(n.kind==='memory'){
    const key=n.subject||'未归科';result.set(key,(result.get(key)??0)+1);
  }return result;},[data]);
  const focus=(id:string)=>{if(subject!=='全部'&&!scoped?.nodes.some(n=>n.id===id))setSubject('全部');select(id);setEdgeLimit(40);setEvidenceLimit(10);setPanel(true);};
  useEffect(()=>{
    if(!w.neuronFocus||!data)return;
    if(data.nodes.some(node=>node.id===w.neuronFocus)){
      setSubject('全部');select(w.neuronFocus);setEdgeLimit(40);setEvidenceLimit(10);setPanel(true);
    }else setError('没有找到这条记忆，请刷新后重试。');
    w.setNeuronFocus(null);
  },[w.neuronFocus,data,w.setNeuronFocus]);
  function openClassroom(id:string,turnId?:string){if(go('mentor'))w.setClassroomReturn({id,prompt:'',turnId});}
  const scope=(value:string)=>{setSubject(value);select(null);setLimit(40);setPanel(false);};
  const [view,setView]=useState<'directory'|'sources'>('directory');
  const toggleView=(next:typeof view)=>{setPanel(!(panel&&!item&&view===next));setView(next);select(null);};
  const close=()=>{select(null);setPanel(false);};
  useEffect(()=>{
    const change=()=>setFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange',change);
    return ()=>{document.removeEventListener('fullscreenchange',change);if(document.fullscreenElement)void document.exitFullscreen().catch(()=>{});};
  },[]);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape'&&!e.isComposing&&!document.fullscreenElement){
      if(panel)close();else go('dashboard');
    }};
    window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);
  },[panel,go]);
  return <main className="neuron-page" aria-label="神经元星图">
    <header className="neuron-heading"><div className="neuron-identity"><button title="返回学习首页" aria-label="返回学习首页" onClick={()=>go('dashboard')}><ArrowLeft size={17}/></button><div><h1>神经元</h1><p>{data ? data.stats.memories+' 条记忆 · '+data.stats.projects+' 个项目 · '+data.edges.length+' 条连线':'个人记忆星图'}</p></div></div>
      <div className="neuron-actions"><button disabled={!data} aria-expanded={panel&&!item&&view==='directory'} onClick={()=>toggleView('directory')}><Search size={15}/>搜索</button>
        <button disabled={!data} aria-expanded={panel&&!item&&view==='sources'} onClick={()=>toggleView('sources')}><Database size={15}/>记忆库</button>
        {document.fullscreenEnabled&&<button title={fullscreen?'退出全屏':'切换全屏'} aria-label={fullscreen?'退出全屏':'切换全屏'} onClick={()=>{void (fullscreen?document.exitFullscreen():document.documentElement.requestFullscreen()).catch(()=>setError('当前窗口无法切换系统全屏。'));}}>{fullscreen?<Minimize size={14}/>:<Maximize size={14}/>}</button>}
      </div>
      <input hidden ref={input} type="file" accept=".json,.md" onChange={async e=>{
        const f=e.target.files?.[0];e.target.value='';if(!f)return;
        if(f.size>12*1024*1024){setError('请选择 12 MiB 以内的记忆导出文件。');return;}
        try{await load('/neurons/import',{name:f.name,text:await f.text()});}catch{setError('读取文件失败，请重新选择。');}
      }}/>
    </header>
    {error&&<p className="neuron-error" role="alert">{error} <button onClick={()=>void load()}>重新读取</button></p>}
    {busy&&<p className="neuron-loading" role="status">正在读取记忆与连线…</p>}
    {data&&<>
    <nav className="neuron-regions" aria-label="六科脑区">
      <button aria-pressed={subject==='全部'} onClick={()=>scope('全部')}><Orbit size={16}/>全库</button>
      {subjects.map((s,i)=><button key={s.id} data-orbit={i} aria-pressed={s.name===subject} onClick={()=>scope(s.name)}><i aria-hidden="true"/>{s.short}<small>{counts.get(s.name)??0}</small></button>)}
      <button aria-pressed={subject==='未归科'} onClick={()=>scope('未归科')}>未归科 <small>{counts.get('未归科')??0}</small></button>
    </nav>
    <div className="neuron-grid">
      <section className="neuron-map" aria-label="三维星空">
        {scoped&&<NeuronScene nodes={scoped.nodes} edges={scoped.edges} selected={selected} onSelect={focus}/>}
        {!data.stats.memories&&!panel&&<button className="neuron-connect" onClick={()=>toggleView('sources')}>接入记忆库 <ArrowUpRight size={14}/></button>}
      </section>
      {panel&&<aside className="neuron-inspector" aria-label="记忆档案">
      {item?<><header><button onClick={()=>{select(null);setView('directory');}}><ArrowLeft size={14}/>目录</button><small>{item.kind==='project'?'项目索引':'记忆原文'}</small><button aria-label="关闭档案" onClick={close}><X size={14}/></button></header>
        <div className="neuron-scroll" key={item.id}><h2>{item.kind==='project'?shortProject(item.title):item.title}</h2>
        {item.kind==='memory'&&!item.evidence?.length&&<p className="neuron-body">{item.body}</p>}
        <dl><dt>来源</dt><dd>{item.kind==='project'?'成员项目字段 · 首条出处：':''}{item.source}</dd><dt>项目</dt><dd>{item.project||'未标项目'}</dd>
        {item.time&&<><dt>来源时间</dt><dd>{item.time}</dd></>}
        {!!item.keywords.length&&<><dt>关键词</dt><dd>{item.keywords.join(' · ')}</dd></>}</dl>
        {item.conversationId&&<button onClick={()=>openHarnessEntry({conversationId:item.conversationId})}>打开原会话 <ArrowUpRight size={13}/></button>}
        {item.classroomId&&<button onClick={()=>openClassroom(item.classroomId!)}>打开原课堂 <ArrowUpRight size={13}/></button>}
        {item.kind==='memory'&&<button onClick={()=>openHarnessEntry({memoryDraft:{title:item.title,text:'记忆原文：\n'+item.body+'\n\n出处：'+item.source+'\n\n我的问题：'}})}>引用到新对话 <ArrowUpRight size={13}/></button>}
        {!!item.evidence?.length&&<section className="neuron-evidence" aria-label="真实回合证据"><h3>真实回合 <small>{item.evidence.length}</small></h3>
          {item.evidence.slice(0,evidenceLimit).map((e,i)=><details className="neuron-evidence-round" key={e.turnId} open={item.evidence?.length===1||undefined}>
            <summary><span>{item.classroomId?(e.activity==='answer'?'随堂作答':e.activity==='lesson'?'开课':'课堂追问'):'对话回合'} {i+1}</span><small>{e.at}{e.highlights?.length?' · 已记重点':''}</small></summary>
            {e.question&&<div><strong>课堂原题</strong><p>{e.question}</p></div>}
            {e.user&&<div><strong>{item.classroomId&&e.activity==='answer'?'我的作答':'我的原话'}</strong><p>{e.user}</p></div>}
            {e.assistant&&<div><strong>{item.classroomId?'导师反馈':'助手回答'}</strong><p>{e.assistant}</p></div>}
            {!!e.highlights?.length&&<div><strong>记下的重点</strong>{e.highlights.map((quote,index)=><blockquote key={index}>{quote}</blockquote>)}</div>}
            {item.conversationId&&<button onClick={()=>openHarnessEntry({conversationId:item.conversationId,executionId:e.turnId})}>定位原回合 <ArrowUpRight size={13}/></button>}
            {item.classroomId&&<button onClick={()=>openClassroom(item.classroomId!,e.turnId)}>定位原回合 <ArrowUpRight size={13}/></button>}
          </details>)}
          {item.evidence.length>evidenceLimit&&<button onClick={()=>setEvidenceLimit(n=>n+10)}>显示更多回合（剩余 {item.evidence.length-evidenceLimit}）</button>}
        </section>}
        <h3>连到了哪里 <small>{links.length}</small></h3>
        {!links.length&&<p>这条记忆尚未找到符合规则的连线。</p>}
        {links.slice(0,edgeLimit).map((edge,i)=>{const other=nodes.get(edge.source===item.id?edge.target:edge.source)!;
          return <button className="neuron-link" key={i} onClick={()=>focus(other.id)}><small>{edgeNames[edge.kind]}{edge.kind==='reference'?(edge.source===item.id?' · 本条引用对方':' · 对方引用本条'):''}</small><strong>{other.kind==='project'?shortProject(other.title):other.title}</strong><span>{edge.why}</span></button>;})}
        {links.length>edgeLimit&&<button onClick={()=>setEdgeLimit(n=>n+40)}>继续查看连线（剩余 {links.length-edgeLimit}）</button>}</div></>:
      <><header><button aria-pressed={view==='directory'} onClick={()=>setView('directory')}><BookOpen size={14}/>记忆目录</button>
        <button aria-pressed={view==='sources'} onClick={()=>setView('sources')}><Database size={14}/>来源</button><button aria-label="关闭档案" onClick={close}><X size={14}/></button></header>
      <div className="neuron-scroll">{view==='sources'?<>
        <h2>本机记忆库</h2><p>读取当前用户的 Codex MEMORY.md，或导入自己的 JSON。同名文件再次导入会更新这个来源。</p>
        <button disabled={busy} onClick={()=>void load('/neurons/codex',{})}>读取本机 Codex 记忆</button>
        <div className="neuron-file-actions"><button disabled={busy} onClick={()=>input.current?.click()}><Upload size={14}/>导入记忆</button>
        <button disabled={!data.stats.memories||busy} onClick={()=>exportJson(data)}><Download size={14}/>导出 JSON</button>
        <button disabled={busy} onClick={()=>void load()}><RefreshCw size={14}/>刷新</button></div>
        <p>JSON 支持记录数组及 memories 数组。每条需要 body、content、text 或 memory 正文；可附 id、project、library、keywords、subject 和 createdAt。</p>
        <h3>已导入</h3>{data.sources.map(s=><div className="neuron-source" key={s.file}><strong>{s.file}</strong><small>{s.count} 条 · SHA-256 {s.sha256}</small></div>)}
        <h3>保存位置</h3><p>{data.storage}</p><p>独砺会话和课堂按回合自动记录，每个会话或课程对应一个星点；原话、回答及记下的重点保存在本机加密记忆中。</p>
        </>:<>
        <label className="neuron-search"><Search size={15}/><input value={query} placeholder="搜索正文、项目或关键词" aria-label="搜索记忆" onChange={e=>{setQuery(e.target.value);setLimit(40);}}/></label>
        {!data.stats.memories?<><h2>接入第一份记忆</h2><p>选择自己的 JSON 或 MEMORY.md，也可以直接读取本机 Codex 记忆。</p><button disabled={busy} onClick={()=>void load('/neurons/codex',{})}>读取本机 Codex 记忆</button></>:
        <>{!rows.length&&<p>没有找到符合条件的记忆。</p>}{rows.slice(0,limit).map(n=><button className="neuron-record" key={n.id} onClick={()=>focus(n.id)}><small>{shortProject(n.project)||n.library}</small><strong>{n.title}</strong></button>)}
        {rows.length>limit&&<button onClick={()=>setLimit(n=>n+40)}>显示更多（剩余 {rows.length-limit}）</button>}</>}
        </>}</div></>}
      </aside>}
    </div>
    {data.stats.isolatedRatio>0.1&&<p className="neuron-error">{data.stats.isolated} 条记忆暂时独立。可在原文件补上真实项目、关键词或来源日期后重新导入。</p>}
    </>}
  </main>;
}
