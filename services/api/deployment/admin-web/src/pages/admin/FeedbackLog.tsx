import { useEffect, useState } from 'react';
import { Inbox, MessageSquareText } from 'lucide-react';
import { AdminPageHeader } from '../../components/admin/AdminPageHeader';
import { api } from '../../lib/panel';
import { date, RefreshButton } from '../../lib/live-pages';

type Feedback = {
  id:string;origin:'website'|'software';created_at:string;category:string;
  title:string|null;description:string|null;steps:string|null;expected:string|null;actual:string|null;contact:string|null;
};
type Result={items:Feedback[];nextOffset:number|null};
const labels:Record<string,string>={usage:'使用问题',idea:'功能建议',subject:'科目建议'};
const titleOf=(item:Feedback)=>item.title||labels[item.category]||'用户反馈';

export default function FeedbackLog(){
  const [source,setSource]=useState<'all'|'website'|'software'>('all'),[offset,setOffset]=useState(0);
  const [revision,setRevision]=useState(0),[result,setResult]=useState<Result|null>(null),[error,setError]=useState('');
  const [selected,setSelected]=useState<string|null>(null);
  useEffect(()=>{
    const ctl=new AbortController();setResult(null);setSelected(null);setError('');
    void api<Result>('feedback-inbox',{source,offset},ctl.signal).then(next=>{
      if(!ctl.signal.aborted){setResult(next);setSelected(next.items[0]?next.items[0].origin+':'+next.items[0].id:null);}
    }).catch(()=>{if(!ctl.signal.aborted)setError('反馈暂时无法读取，请刷新重试。');});
    return ()=>ctl.abort();
  },[source,offset,revision]);
  const active=result?.items.find(item=>item.origin+':'+item.id===selected);
  return <div data-ocid="feedback_log.page">
    <AdminPageHeader ocid="feedback_log" title="用户反馈" eyebrow="ADMIN / FEEDBACK" description="查看官网和独砺软件用户主动提交的反馈。" actions={<RefreshButton onClick={()=>setRevision(n=>n+1)}/>}/>
    <div className="mb-4 flex flex-wrap items-center gap-3"><label htmlFor="feedback-source" className="text-sm text-muted-foreground">来源</label>
      <select id="feedback-source" value={source} onChange={e=>{setSource(e.target.value as typeof source);setOffset(0);}} className="rounded-md border border-border bg-background px-3 py-2 text-sm"><option value="all">全部来源</option><option value="website">官网</option><option value="software">独砺软件</option></select>
      <span className="text-xs text-muted-foreground">按收到时间排序</span>
    </div>
    {error?<p role="alert" className="data-card p-5 text-sm">{error}</p>:!result?<p role="status" className="data-card p-5 text-sm">正在读取反馈…</p>:!result.items.length?<section className="inset-well flex flex-col items-center rounded-md px-6 py-12 text-center"><Inbox className="h-7 w-7 text-primary"/><h2 className="mt-4 font-display font-semibold">暂无反馈</h2><p className="mt-1 text-sm text-muted-foreground">当前来源还没有可查看的反馈。</p></section>:
      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(240px,2fr)_minmax(0,3fr)]">
        <ol aria-label="反馈列表" className="data-card min-w-0 overflow-hidden divide-y divide-border">{result.items.map(item=>{
          const id=item.origin+':'+item.id;
          return <li key={id}><button type="button" aria-pressed={id===selected} onClick={()=>setSelected(id)} className={'data-row block w-full px-4 py-4 text-left transition hover:bg-primary/5 '+(id===selected?'bg-primary/10':'')}>
            <span className="flex flex-wrap items-center justify-between gap-2"><strong className="font-display text-sm">{titleOf(item)}</strong><span className="text-xs text-primary">{item.origin==='website'?'官网':'独砺软件'}</span></span>
            <span className="mt-1 block truncate text-sm text-muted-foreground">{item.description||'无正文'}</span><time className="mt-2 block text-xs text-muted-foreground">{date(item.created_at)}</time>
          </button></li>;
        })}</ol>
        {active&&<article aria-label="反馈详情" className="data-card min-w-0 p-5"><div className="flex flex-wrap items-center gap-2 text-xs text-primary"><MessageSquareText className="h-4 w-4"/>{active.origin==='website'?'官网':'独砺软件'}<time className="text-muted-foreground">{date(active.created_at)}</time></div>
          <h2 className="mt-3 font-display text-lg font-semibold">{titleOf(active)}</h2>
          <div className="mt-5 space-y-5 text-sm leading-relaxed">{([['反馈内容',active.description],['复现步骤',active.steps],['预期结果',active.expected],['实际结果',active.actual],['联系方式',active.contact]] as [string,string|null][]).filter(([,value])=>value).map(([label,value])=><section key={label}><h3 className="text-xs text-muted-foreground">{label}</h3><p className="mt-1 whitespace-pre-wrap break-words">{value}</p></section>)}</div>
        </article>}
      </div>}
    <div className="mt-5 flex items-center gap-3"><button type="button" disabled={!offset||!result} onClick={()=>setOffset(n=>Math.max(0,n-15))} className="rounded-md border border-border px-4 py-2 text-sm disabled:opacity-40">上一页</button><span className="text-xs text-muted-foreground">第 {Math.floor(offset/15)+1} 页</span><button type="button" disabled={!result||result.nextOffset===null} onClick={()=>result?.nextOffset!==null&&setOffset(result!.nextOffset!)} className="rounded-md border border-border px-4 py-2 text-sm disabled:opacity-40">下一页</button></div>
  </div>;
}
