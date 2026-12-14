import {useEffect,useRef,useState} from 'react';
import {Copy,Download,RefreshCw} from 'lucide-react';
import {api} from '../workspace';
import type {HarnessEngine,HarnessSession} from '../../shared/harness';
import type {HarnessLogGroup,HarnessLogPage} from '../../shared/harness-log';
import './harness-log.css';

type Props={engine:HarnessEngine;conversationId?:string;sessionId?:string;liveSession?:HarnessSession};
const time=(date:string)=>new Date(date).toLocaleTimeString('zh-CN',{hour12:false});
function format(groups:HarnessLogGroup[]){
  return groups.flatMap(g=>[
    [g.at,g.engine,g.appVersion?'独砺 '+g.appVersion:'',g.sdkVersion?'SDK '+g.sdkVersion:'',g.model,g.protocol,g.reasoning?'思考 '+g.reasoning:'',g.sessionId?'会话执行 '+g.sessionId:'准备记录 '+g.id].filter(Boolean).join(' · '),
    ...g.rows.map(r=>[r.at,r.level,r.stage,r.step?'步骤 '+r.step:'',r.message,r.code,r.http?'HTTP '+r.http:'',r.durationMs!==undefined?r.durationMs+' ms':'',r.runId?'模型运行 '+r.runId:'',r.providerRequestId?'供应商请求 '+r.providerRequestId:''].filter(Boolean).join(' | ')),'',
  ]).join('\n');
}
export default function HarnessLog(p:Props){
  return <LogList key={[p.engine,p.conversationId,p.sessionId].join('/')} {...p}/>;
}
function LogList({engine,conversationId,sessionId,liveSession}:Props){
  const [groups,setGroups]=useState<HarnessLogGroup[]>([]),[next,setNext]=useState<string>(),[errorsOnly,filter]=useState(false);
  const [message,notice]=useState(''),[error,fail]=useState(''),[busy,wait]=useState(true);
  const reload=useRef<(cursor?:string)=>void>(()=>{}),pages=useRef(false);
  const active=!!liveSession && !liveSession.stopConfirmed && !['failed','cancelled','interrupted','succeeded'].includes(liveSession.status);
  useEffect(()=>{
    const abort=new AbortController();let inFlight=false;
    const fetchList=async(cursor?:string)=>{
      if(inFlight||abort.signal.aborted)return;
      inFlight=true;wait(true);fail('');
      try{
        const q=new URLSearchParams({engine});if(conversationId)q.set('conversationId',conversationId);if(sessionId)q.set('sessionId',sessionId);if(cursor)q.set('before',cursor);
        const p=await api<HarnessLogPage>('/harness/logs?'+q,'GET',undefined,abort.signal);
        if(abort.signal.aborted)return;
        if(cursor)pages.current=true;
        setGroups(old=>{const all=new Map((cursor||pages.current?old:[]).map(g=>[g.id,g]));for(const g of p.groups)all.set(g.id,g);return [...all.values()].sort((a,b)=>b.at.localeCompare(a.at)||b.id.localeCompare(a.id));});
        if(cursor||!pages.current)setNext(p.next);
      }catch(e){if(!abort.signal.aborted)fail((e as Error).message);}
      finally{inFlight=false;if(!abort.signal.aborted)wait(false);}
    };
    reload.current=fetchList;void fetchList();
    const timer=active?window.setInterval(()=>{if(!document.hidden)void fetchList();},2000):undefined;
    return()=>{abort.abort();clearInterval(timer);};
  },[engine,conversationId,sessionId,active,liveSession?.status,liveSession?.steps.length]);
  const shown=groups.map(g=>({...g,rows:errorsOnly?g.rows.filter(r=>r.level!=='info'):g.rows})).filter(g=>g.rows.length);
  const exportText=()=>format(shown);
  return <section className="hc-log" aria-label="运行日志"><header><div><h3>运行日志</h3><small>{engine==='dsh'?'DSH':'OpenHands'} · {conversationId?'当前对话':sessionId?'当前执行':'未归入对话的记录'}</small></div>
    <div className="hc-log-controls"><label><input type="checkbox" checked={errorsOnly} onChange={e=>filter(e.target.checked)}/>只看异常</label>
    <button disabled={busy} onClick={()=>reload.current()} aria-label="刷新日志"><RefreshCw size={13}/></button>
    <button disabled={!shown.length} onClick={async()=>{try{await navigator.clipboard.writeText(exportText());notice('已复制当前列表。');}catch{notice('剪贴板不可用，可导出当前列表。');}}}><Copy size={13}/>复制</button>
    <button disabled={!shown.length} onClick={()=>{const url=URL.createObjectURL(new Blob(['\ufeff'+exportText()],{type:'text/plain;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='独砺-'+engine+'-运行日志.txt';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}}><Download size={13}/>导出当前列表</button></div></header>
    {error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
    {!shown.length&&!error&&<p>{busy?'正在读取日志…':errorsOnly?'当前列表未发现异常。':'暂无运行记录。准备或运行会话后会自动记录。'}</p>}
    {shown.map(g=><article key={g.id}><div className="hc-log-stamp"><strong>{new Date(g.at).toLocaleString('zh-CN',{hour12:false})}</strong>
    <span>{[g.appVersion?'独砺 '+g.appVersion:'',g.sdkVersion?'SDK '+g.sdkVersion:'',g.model,g.protocol,g.reasoning?'思考 '+g.reasoning:''].filter(Boolean).join(' · ')}</span><code>{g.sessionId??g.id}</code></div>
    <ol>{g.rows.map((r,i)=><li key={i} data-level={r.level}><time dateTime={r.at}>{time(r.at)}</time><div><small>{r.stage}{r.step?' · 第 '+r.step+' 步':''}</small><p>{r.message}</p>
    {(r.code||r.runId||r.durationMs!==undefined)&&<code>{[r.code,r.http?'HTTP '+r.http:'',r.durationMs!==undefined?r.durationMs+' ms':'',r.runId?'运行 '+r.runId:'',r.providerRequestId?'供应商请求 '+r.providerRequestId:''].filter(Boolean).join(' · ')}</code>}</div></li>)}</ol></article>)}
    {next&&<button disabled={busy} onClick={()=>reload.current(next)}>更早的日志</button>}
  </section>;
}

