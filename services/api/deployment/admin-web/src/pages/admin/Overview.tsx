import { useEffect, useState } from 'react';
import { Activity, ArrowRight, Database, Gauge, MessageSquareText, Shield, Users } from 'lucide-react';
import { AdminPageHeader } from '../../components/admin/AdminPageHeader';
import { usePanel } from '../../lib/panel';
import { bytes, date, RefreshButton, uptime, useSnapshot } from '../../lib/live-pages';

export default function Overview() {
  const {go}=usePanel();
  const {data,error,checked,refresh}=useSnapshot();
  const r=data?.resources;
  const [history,setHistory]=useState<{time:string;value:number}[]>([]);
  useEffect(()=>{
    const value=data?.resources.cpuPercent;
    if(!checked||typeof value!=='number'||!Number.isFinite(value))return;
    const time=checked.toISOString();
    setHistory(previous=>previous.at(-1)?.time===time?previous:[...previous,{time,value}].slice(-20));
  },[checked,data]);
  const x=(index:number)=>history.length<2?320:40+index*560/(history.length-1);
  const y=(value:number)=>170-Math.min(100,Math.max(0,value))*1.4;
  const points=history.map((item,index)=>({x:x(index),y:y(item.value),...item}));
  const line=points.map((point,index)=>(index?'L':'M')+point.x+' '+point.y).join(' ');
  const area=points.length>1?line+' L '+points.at(-1)!.x+' 170 L '+points[0].x+' 170 Z':'';
  const metrics=[
    {label:'处理器使用率', value:typeof r?.cpuPercent==='number'?r.cpuPercent.toFixed(1)+'%':'—', detail:'当前 CPU'},
    {label:'内存可用',value:bytes(r?.memoryAvailableBytes),detail:'总计 '+bytes(r?.memoryTotalBytes)},
    {label:'数据盘可用',value:bytes(r?.dataDiskAvailableBytes),detail:'总计 '+bytes(r?.dataDiskTotalBytes)},
    {label:'运行时长',value:uptime(r?.uptimeSeconds),detail:'服务器'},
  ];
  const entries=[
    {id:'accounts' as const, icon:Users, title:'账户管理', text:'查看注册账号和维护状态'},
    {id:'super' as const, icon:Shield, title:'超级账户', text:'查看客户端登录验证码'},
    {id:'feedback' as const, icon:MessageSquareText, title:'用户反馈', text:'阅读官网和软件反馈'},
    {id:'resources' as const, icon:Gauge, title:'资源与服务', text:'查看服务状态和日志'},
    {id:'knowledge' as const, icon:Database, title:'知识库管理', text:'进入平台公共知识库'},
  ];
  return <div className="flex flex-col gap-4 md:gap-6" data-ocid="overview.page">
    <AdminPageHeader ocid="overview" title="总览" eyebrow="ADMIN / OVERVIEW" description="掌握服务器当前状态，快速进入管理功能。" actions={<RefreshButton onClick={refresh}/>}/>
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" role="status">
      <Activity className="h-4 w-4 text-primary"/>{error||(!data?'正在读取服务器状态…':'最近更新 '+date(checked?.toISOString()))}
      {error&&data&&<span>以下为上次读取的数据。</span>}
    </div>
    <section aria-label="服务器概况" className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {metrics.map(item=><article key={item.label} className="data-card min-w-0 p-5"><h2 className="text-xs text-muted-foreground">{item.label}</h2><p className="mt-4 font-display text-3xl tabular-nums text-foreground">{item.value}</p><p className="mt-4 text-xs text-muted-foreground">{item.detail}</p></article>)}
    </section>
    <section className="data-card min-w-0 p-5 md:p-6" aria-label="CPU 趋势">
      <h2 className="font-display text-base font-semibold">CPU 趋势</h2>
      <p className="mt-1 text-xs text-muted-foreground">仅展示打开此页面后取得的最近 20 次实际采样，每次约间隔 15 秒。</p>
      <figure className="chart-stage mt-4 rounded-md border border-border/50">
        <div className="chart-floor" aria-hidden="true"/>
        <svg viewBox="0 0 640 205" role="img" aria-label={history.length?'最近 '+history.length+' 次 CPU 使用率采样':'等待采样'} className="h-48 w-full sm:h-60">
          <defs><linearGradient id="cpu-area" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#d6b171" stopOpacity=".35"/><stop offset="100%" stopColor="#d6b171" stopOpacity="0"/></linearGradient></defs>
          {[0,50,100].map(value=><g key={value}><line x1="40" y1={y(value)} x2="600" y2={y(value)} stroke="currentColor" opacity=".14" strokeDasharray="3 6"/><text x="4" y={y(value)+4} fill="currentColor" opacity=".65" fontSize="11">{value}%</text></g>)}
          {area&&<path d={area} fill="url(#cpu-area)"/>}
          {points.length>1&&<path d={line} fill="none" stroke="#d6b171" strokeWidth="2.4" strokeLinejoin="round"/>}
          {points.map(point=><circle key={point.time} cx={point.x} cy={point.y} r="4" fill="#e9d1a6" stroke="#a7834f"><title>{date(point.time)+' · '+point.value.toFixed(1)+'%'}</title></circle>)}
          {points.length===0&&<text x="320" y="108" textAnchor="middle" fill="currentColor" opacity=".7" fontSize="12">等待采样</text>}
          {points.length===1&&<text x="320" y="195" textAnchor="middle" fill="currentColor" opacity=".7" fontSize="11">已有一个样本，等待下一次采样</text>}
          {points.length>1&&<><text x="40" y="195" fill="currentColor" opacity=".65" fontSize="10">{date(points[0].time)}</text><text x="600" y="195" textAnchor="end" fill="currentColor" opacity=".65" fontSize="10">{date(points.at(-1)!.time)}</text></>}
        </svg>
      </figure>
    </section>
    <section className="min-w-0"><h2 className="mb-4 font-display text-base font-semibold text-foreground">管理功能</h2>
      <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">{entries.map(({id,icon:Icon,title,text})=><li key={id}><button type="button" onClick={()=>go(id)} className="entry-card h-full w-full p-5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><span className="hex-plate" aria-hidden="true"><Icon className="h-[18px] w-[18px]"/></span><span className="mt-4 block font-display font-semibold text-foreground">{title}</span><span className="mt-1 block text-sm text-muted-foreground">{text}</span><span className="entry-rule mt-4"/><span className="mt-3 flex items-center justify-between text-xs text-muted-foreground">进入板块<ArrowRight className="h-4 w-4"/></span></button></li>)}</ul>
    </section>
  </div>;
}
