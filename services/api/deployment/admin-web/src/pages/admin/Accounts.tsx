import { useEffect, useState } from 'react';
import { ShieldAlert, Users } from 'lucide-react';
import { AdminPageHeader } from '../../components/admin/AdminPageHeader';
import { api } from '../../lib/panel';
import { date, RefreshButton } from '../../lib/live-pages';

type Account={displayName:string;email:string;loginName:string|null;createdAt:string;activeSessions:number};
type AccountsResult={accounts:Account[];maintenance:boolean;nextOffset:number|null};
type Action='disconnect'|'maintenance'|null;
type AccessResult={maintenance:boolean;disconnected:number};

export default function Accounts(){
  const [offset,setOffset]=useState(0),[reload,setReload]=useState(0),[data,setData]=useState<AccountsResult|null>(null);
  const [fetching,setFetching]=useState(true),[error,setError]=useState(''),[notice,setNotice]=useState(''),[pending,setPending]=useState<Action>(null),[saving,setSaving]=useState(false);
  useEffect(()=>{
    const ctl=new AbortController();setFetching(true);setError('');setData(null);setPending(null);
    void api<AccountsResult>('accounts',{offset},ctl.signal).then(next=>{if(!ctl.signal.aborted){setData(next);setFetching(false);}})
      .catch(()=>{if(!ctl.signal.aborted){setError('暂时无法读取用户，请刷新。');setFetching(false);}});
    return ()=>ctl.abort();
  },[offset,reload]);
  const update=async()=>{
    if(!pending||!data||saving)return;
    const action=pending, enabled=!data.maintenance;
    setSaving(true);setNotice('');
    try{
      const result=await api<AccessResult>('client-access',action==='disconnect'?{operation:'disconnect'}:{operation:'maintenance',enabled});
      setNotice(action==='disconnect'?'已下线 '+result.disconnected+' 个会话。':result.maintenance?'已开启维护，下线 '+result.disconnected+' 个会话。':'维护已结束，用户可以重新登录。');
      setPending(null);setReload(n=>n+1);
    }catch{setNotice('操作结果暂时无法确认，请刷新查看当前状态。');setPending(null);setReload(n=>n+1);}
    finally{setSaving(false);}
  };
  return <div data-ocid="accounts.page">
    <AdminPageHeader ocid="accounts" title="账户管理" eyebrow="ADMIN / ACCOUNTS" description="查看注册账号和有效登录会话，管理客户端维护状态。" actions={<RefreshButton onClick={()=>setReload(n=>n+1)}/>}/>
    <section className="server-plate mb-5 p-5" aria-label="客户端访问">
      <div className="flex flex-wrap items-center justify-between gap-3"><div><p className="text-xs text-muted-foreground">客户端访问状态</p><h2 className="mt-1 font-display text-lg font-semibold">{!data?'正在读取':data.maintenance?'维护中':'允许登录'}</h2></div><span className={'rounded-sm border px-3 py-1 text-xs '+(data?.maintenance?'border-warning/40 text-warning':'border-primary/40 text-primary')}>{!data?'状态未确认':data.maintenance?'维护中':'正常'}</span></div>
      <p className="mt-3 text-sm text-muted-foreground">开启维护会让所有客户端下线，并暂停登录和注册；用户仍可在本机学习。</p>
      <div className="mt-4 flex flex-wrap gap-2"><button type="button" disabled={!data||fetching||saving} onClick={()=>setPending('disconnect')} className="rounded-md border border-border px-4 py-2 text-sm hover:bg-primary/5 disabled:opacity-40">一键下线</button>
        <button type="button" disabled={!data||fetching||saving} onClick={()=>setPending('maintenance')} className="rounded-md border border-primary/40 px-4 py-2 text-sm text-primary hover:bg-primary/10 disabled:opacity-40">{data?.maintenance?'结束维护':'开启维护'}</button></div>
      {pending&&data&&<section role="alertdialog" aria-modal="false" aria-labelledby="access-confirm-title" className="inset-well mt-4 rounded-md p-4">
        <h3 id="access-confirm-title" className="flex items-center gap-2 font-display font-semibold"><ShieldAlert className="h-4 w-4 text-warning"/>{pending==='disconnect'?'确认让客户端下线？':data.maintenance?'确认结束维护？':'确认开启维护？'}</h3>
        <p className="mt-2 text-sm text-muted-foreground">{pending==='disconnect'?'所有当前客户端会话将退出，用户可以重新登录。':data.maintenance?'结束后允许用户重新登录和注册。':'所有客户端会话将退出，并暂停登录和注册，直到你结束维护。'}</p>
        <div className="mt-3 flex gap-2"><button type="button" disabled={saving} onClick={()=>void update()} className="rounded-md border border-warning/50 px-4 py-2 text-sm text-warning disabled:opacity-40">{saving?'正在更新…':'确认操作'}</button><button type="button" disabled={saving} onClick={()=>setPending(null)} className="rounded-md border border-border px-4 py-2 text-sm">取消</button></div>
      </section>}
      {(notice||error)&&<p role="status" className="mt-3 text-sm text-muted-foreground">{error||notice}</p>}
    </section>
    <section className="data-card min-w-0 overflow-hidden" aria-label="注册账号">
      <h2 className="flex items-center gap-2 px-5 py-4 font-display font-semibold"><Users className="h-4 w-4 text-primary"/>注册账号</h2>
      {error?<p className="p-5 text-sm">{error}</p>:fetching?<p role="status" className="p-5 text-sm">正在读取账号…</p>:!data?.accounts.length?<p className="p-5 text-sm text-muted-foreground">暂无注册账号。</p>:<div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead className="border-y border-border text-xs text-muted-foreground"><tr>{['账号','邮箱 / 登录名','注册时间','有效登录会话'].map(x=><th key={x} className="px-4 py-3">{x}</th>)}</tr></thead><tbody>{data.accounts.map((item,index)=><tr key={(item.email||item.loginName||'account')+index} className="border-b border-border/40"><td className="px-4 py-3">{item.displayName}</td><td className="px-4 py-3">{item.loginName||item.email}</td><td className="px-4 py-3">{date(item.createdAt)}</td><td className="px-4 py-3">{item.activeSessions}</td></tr>)}</tbody></table></div>}
    </section>
    <div className="mt-5 flex items-center gap-3"><button type="button" disabled={!offset||fetching||saving} onClick={()=>setOffset(n=>Math.max(0,n-40))} className="rounded-md border border-border px-4 py-2 text-sm disabled:opacity-40">上一页</button><span className="text-xs text-muted-foreground">第 {Math.floor(offset/40)+1} 页</span><button type="button" disabled={!data||data.nextOffset===null||fetching||saving} onClick={()=>data?.nextOffset!==null&&setOffset(data!.nextOffset!)} className="rounded-md border border-border px-4 py-2 text-sm disabled:opacity-40">下一页</button></div>
  </div>;
}
