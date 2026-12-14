import { useEffect, useState } from 'react';
import { Activity, Clock, Server } from 'lucide-react';
import { AdminPageHeader } from '../../components/admin/AdminPageHeader';
import { ResourceGauge } from '../../components/admin-resources/ResourceGauge';
import { useAdminPrefs } from '../../hooks/useAdminPrefs';
import { api } from '../../lib/panel';
import { bytes, date, healthStatuses, RefreshButton, serviceName, serviceStatuses, uptime, useSnapshot } from '../../lib/live-pages';

const checks:Record<string,string>={OK:'正常',WARNING:'需要留意',CRITICAL:'需要处理'};
const issues:Record<string,string>={
  CERTIFICATE_EXPIRING:'证书进入续期窗口',CERTIFICATE_EXPIRING_CRITICAL:'证书即将到期，请立即处理',
  DNS_CREDENTIAL_SETUP_REQUIRED:'自动续期授权尚未就绪',CERTIFICATE_RENEWAL_FAILED:'最近一次续期有异常',
  CERTIFICATE_RENEWAL_INTERRUPTED:'最近一次续期检查中断',CERTIFICATE_RENEWAL_TIMER_INACTIVE:'续期定时任务未运行',
  DNS_CLEANUP_ATTENTION_REQUIRED:'证书验证记录需要核对',CERTIFICATE_PUBLICATION_RECOVERY_REQUIRED:'证书启用结果需要恢复核对',
  CERTIFICATE_MAINTENANCE_UNAVAILABLE:'证书维护信息暂不可读取',CERTIFICATE_METADATA_UNAVAILABLE:'证书信息暂不可读取',
  CERTIFICATE_DEPLOYMENT_OUT_OF_SYNC:'新证书已签发，服务启用结果需要核对',CERTIFICATE_SERVED_PAIR_MISMATCH:'实际证书与当前版本不一致',
};
type LogResult={ok:boolean;text:string;truncated:boolean};

export default function Resources() {
  const {data,error,checked,refresh}=useSnapshot();
  const {reduced}=useAdminPrefs();
  const [source,setSource]=useState('api'),[log,setLog]=useState<LogResult|null>(null),[logError,setLogError]=useState(''),[logKey,setLogKey]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();setLog(null);setLogError('');
    void api<LogResult>('logs/'+source,undefined,ctl.signal).then(setLog).catch(()=>{if(!ctl.signal.aborted)setLogError('日志暂时不可读取。');});
    return ()=>ctl.abort();
  },[source,logKey]);
  const r=data?.resources, cert=data?.maintenance?.certificate, maint=data?.maintenance;
  const mem=typeof r?.memoryTotalBytes==='number'&&typeof r.memoryAvailableBytes==='number'&&r.memoryTotalBytes>0
    ?Math.round((r.memoryTotalBytes-r.memoryAvailableBytes)*100/r.memoryTotalBytes):undefined;
  const certChecked=cert?.checkedAtUtc?Date.parse(cert.checkedAtUtc):NaN;
  const certStale=!Number.isFinite(certChecked)||Date.now()-certChecked>15*60000||certChecked-Date.now()>5*60000;
  const maintenanceChecked=maint?.atUtc?Date.parse(maint.atUtc):NaN;
  const maintenanceCurrent=Number.isFinite(maintenanceChecked)&&Date.now()-maintenanceChecked<=15*60000&&maintenanceChecked-Date.now()<=5*60000;
  return <div data-ocid="resources.page" className="flex flex-col gap-5">
    <AdminPageHeader ocid="resources" title="资源与服务" eyebrow="ADMIN / RESOURCES" description="查看服务器、服务健康情况和运行日志。" actions={<RefreshButton onClick={refresh}/>}/>
    <p role="status" className="text-xs text-muted-foreground">{error||(!data?'正在读取服务器状态…':'最近更新 '+date(checked?.toISOString()))}{error&&data?' 以下为上次读取的数据。':''}</p>
    {data&&<>
      <section className="server-plate p-5 md:p-6" aria-label="服务器状态">
        <div className="flex items-start gap-3"><span className="gauge-hub flex h-10 w-10 items-center justify-center text-primary"><Server className="h-[18px] w-[18px]"/></span>
          <div><h2 className="font-display text-lg font-semibold">服务器</h2><p className="text-xs text-muted-foreground"><Clock className="mr-1 inline h-3 w-3"/>运行 {uptime(r?.uptimeSeconds)}</p></div></div>
        <div className="mt-5 grid grid-cols-2 gap-4 md:max-w-md">
          {typeof r?.cpuPercent==='number'?<ResourceGauge label="CPU" percent={r.cpuPercent} detail="处理器使用率" reduced={reduced} ocid="resources.cpu"/>:<p>CPU 数据暂不可用</p>}
          {mem!==undefined?<ResourceGauge label="内存" percent={mem} detail={'可用 '+bytes(r?.memoryAvailableBytes)+' / '+bytes(r?.memoryTotalBytes)} reduced={reduced} ocid="resources.memory"/>:<p>内存数据暂不可用</p>}
        </div>
        <dl className="mt-5 grid gap-3 border-t border-border/60 pt-4 text-sm sm:grid-cols-2"><div><dt className="text-muted-foreground">系统盘可用 / 总计</dt><dd className="mt-1 font-mono">{bytes(r?.diskAvailableBytes)} / {bytes(r?.diskTotalBytes)}</dd></div><div><dt className="text-muted-foreground">数据盘可用 / 总计</dt><dd className="mt-1 font-mono">{bytes(r?.dataDiskAvailableBytes)} / {bytes(r?.dataDiskTotalBytes)}</dd></div></dl>
        {r?.load?.length===3&&<p className="mt-4 text-xs text-muted-foreground">系统负载（1 / 5 / 15 分钟） {r.load.join(' / ')}</p>}
      </section>
      <section aria-label="服务运行情况" className="data-card min-w-0 overflow-hidden"><h2 className="px-5 py-4 font-display font-semibold">服务运行情况</h2>
        <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead className="border-y border-border/60 text-xs text-muted-foreground"><tr>{['服务','运行状态','健康状态','CPU','内存'].map(x=><th className="px-4 py-3" key={x}>{x}</th>)}</tr></thead><tbody>{data.containers.map(item=><tr className="border-b border-border/40" key={item.name}><td title={item.name} className="px-4 py-3">{serviceName(item.name)}</td><td className="px-4 py-3">{serviceStatuses[item.status]??item.status}</td><td className="px-4 py-3">{healthStatuses[item.health]??item.health}</td><td className="px-4 py-3">{item.stats?.CPUPerc||'—'}</td><td className="px-4 py-3">{item.stats?.MemUsage||'—'}</td></tr>)}</tbody></table></div>
        {!data.containers.length&&<p className="p-5 text-sm text-muted-foreground">暂未返回服务信息。</p>}
      </section>
      <section className="data-card p-5" aria-label="证书与自动续期"><div className="flex items-center gap-2"><Activity className="h-4 w-4 text-primary"/><h2 className="font-display font-semibold">证书与自动续期</h2></div>
        {!cert?.domain?<p className="mt-3 text-sm text-muted-foreground">证书维护信息暂不可读取。</p>:<div className="mt-3 space-y-2 text-sm">
          <p>{cert.domain} · {certStale?'检查信息已过时，请重新核对':checks[cert.status??'']??'等待核对'}</p>
          <p className="text-muted-foreground">到期 {date(cert.expiresAtUtc)}{typeof cert.daysRemaining==='number'?' · 剩余 '+cert.daysRemaining+' 天':''}</p>
          {cert.renewal?.manager==='caddy'?<p className="text-muted-foreground">由 Caddy 自动续期。</p>:<p className="text-muted-foreground">{cert.timerActive?'自动检查定时任务运行中。':'自动检查定时任务尚未运行或未提供状态。'}</p>}
          {cert.lastRenewedAtUtc&&<p className="text-muted-foreground">最近正式续期 {date(cert.lastRenewedAtUtc)}</p>}
          {cert.issues?.map(issue=><p key={issue} className="text-warning">{issues[issue]??issue}</p>)}
        </div>}
        {maint?.atUtc&&<p className="mt-3 text-xs text-muted-foreground">最近维护检查 {maintenanceCurrent?(checks[maint.status??'']??'等待检查'):'信息已过时，请核对'} · {date(maint.atUtc)}</p>}
      </section>
    </>}
    <section className="data-card min-w-0 p-5" aria-label="运行日志">
      <h2 className="font-display font-semibold">运行日志</h2>
      <div className="mt-4 flex flex-wrap items-center gap-3"><label htmlFor="log-source" className="text-sm text-muted-foreground">日志来源</label><select id="log-source" value={source} onChange={e=>setSource(e.target.value)} className="rounded-md border border-border bg-background px-3 py-2 text-sm"><option value="api">账号服务</option><option value="edge">网络入口</option><option value="database">数据库</option></select><RefreshButton onClick={()=>setLogKey(n=>n+1)}/></div>
      <pre className="inset-well mt-4 max-h-[30rem] overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed">{logError||(!log?'正在读取日志…':(log.text||'暂无日志')+(log.truncated?'\n[内容已截断]':'')+(!log.ok?'\n[日志读取失败]':''))}</pre>
    </section>
  </div>;
}
