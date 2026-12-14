import {useEffect,useState,type FormEvent} from 'react';
import {Fingerprint,KeyRound,Lock,ShieldCheck} from 'lucide-react';
import {AdminPageHeader} from '../../components/admin/AdminPageHeader';
import {api} from '../../lib/panel';

interface CodeRow {id:string;displayName:string;loginName:string;intervalSeconds:number;code:string|null;remainingMs:number;settingsPending?:boolean;pending:boolean;checking:boolean;locked:boolean;blocked:boolean}
type Result={admins:CodeRow[];enforced:boolean};
type Entry=CodeRow&{deadline:number};
function AccountCard({row,now,save,busy}:{row:Entry;now:number;save:(owner:string,seconds:number)=>Promise<void>;busy:boolean}){
  const [interval,setIntervalText]=useState(String(row.intervalSeconds));
  useEffect(()=>setIntervalText(String(row.intervalSeconds)),[row.intervalSeconds]);
  const seconds=Math.max(0,Math.ceil((row.deadline-now)/1000));
  const show=seconds>0 && !!row.code&&!busy&&!row.checking&&!row.locked&&!row.settingsPending;
  const hint=busy?'正在保存间隔…':row.settingsPending?'服务器正在确认间隔设置':row.checking?'正在校验登录':row.locked?'尝试次数较多，请稍后再试':show?'有效期剩余 '+seconds+' 秒':row.blocked?'当前状态暂不签发':row.pending?'正在签发新码':'正在等待服务器更新';
  async function submit(e:FormEvent){e.preventDefault();const n=Number(interval);if(!busy&&Number.isInteger(n)&&n>=15&&n<=300)await save(row.id,n);}
  return <article className="dev-zone overflow-hidden rounded-lg shadow-dev-zone">
    <div className="dev-zone-band flex flex-wrap items-center justify-between gap-2 px-5 py-3"><span className="dev-badge"><Lock size={13}/>开发者专属</span><span className="font-mono text-xs tracking-widest text-muted-foreground">SUPER ACCOUNT</span></div>
    <div className="grid gap-5 p-5 md:p-6 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <section className="flex flex-col gap-5 rounded-lg border border-accent/30 bg-card/60 p-5">
        <div className="flex items-center gap-4"><span className="hex-plate h-14 w-12 shrink-0 text-accent"><ShieldCheck size={25}/></span><div className="min-w-0"><p className="text-xs text-muted-foreground">独砺超级账号</p><h2 className="break-words font-display text-xl font-semibold">{row.displayName||row.loginName}</h2></div></div>
        <dl className="inset-well grid gap-3 rounded-md p-4 text-sm"><div><dt className="text-muted-foreground">登录名</dt><dd className="break-all">{row.loginName}</dd></div>
          <div><dt className="flex items-center gap-1 text-muted-foreground"><Fingerprint size={14}/>账号 ID</dt><dd className="break-all font-mono text-xs">{row.id}</dd></div></dl>
      </section>
      <section className="rounded-lg border border-border bg-card/60 p-5"><h3 className="flex items-center gap-2 font-semibold"><KeyRound size={18} className="text-primary"/>客户端登录验证码</h3>
        <p className="mt-1 text-sm text-muted-foreground">在独砺客户端登录时填写。使用后或到期会自动换码。</p>
        <div className="inset-well my-4 rounded-md px-4 py-3">
          <span data-ocid="super.live_code" aria-label="当前验证码" className="font-mono text-2xl tracking-[0.14em] text-primary sm:text-3xl">{show?row.code:'— — — —'}</span>
          <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
        </div>
        <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-sm">刷新间隔（秒）<input type="number" min={15} max={300} step={1} required value={interval} onChange={e=>setIntervalText(e.target.value)} className="panel-input w-28"/></label>
          <button disabled={busy||Number(interval)===row.intervalSeconds} className="panel-primary">保存间隔</button>
        </form>
      </section>
    </div>
  </article>;
}
export default function SuperAccount(){
  const [rows,setRows]=useState<Entry[]>([]),[enforced,setEnforced]=useState<boolean|null>(null),[now,setNow]=useState(performance.now());
  const [visible,setVisible]=useState(!document.hidden),[error,setError]=useState(''),[notice,setNotice]=useState(''),[loaded,setLoaded]=useState(false);
  const [busy,setBusy]=useState(false),[generation,setGeneration]=useState(0);
  useEffect(()=>{
    const visibility=()=>{setRows([]);setLoaded(false);setVisible(!document.hidden);};
    document.addEventListener('visibilitychange',visibility);return()=>document.removeEventListener('visibilitychange',visibility);
  },[]);
  useEffect(()=>{
    if(!visible||busy)return;
    const c=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function poll(){
      const at=performance.now();
      try{
        const data=await api<Result>('codes',{},c.signal);
        if(c.signal.aborted||document.hidden)return;
        setEnforced(data.enforced);setNow(performance.now());
        setRows(data.admins.map(row=>({...row,deadline:at+Math.max(0,row.remainingMs)})));setError('');setLoaded(true);
      }catch{if(!c.signal.aborted){setRows([]);setError('未能读取有效验证码，正在重新连接。');}}
      if(!c.signal.aborted)timer=setTimeout(poll,1000);
    }
    void poll();const clock=setInterval(()=>setNow(performance.now()),250);
    return()=>{c.abort();clearTimeout(timer);clearInterval(clock);};
  },[visible,busy,generation]);
  async function save(id:string,seconds:number){
    setBusy(true);setNotice('');
    setRows(previous=>previous.map(row=>({...row,code:null,remainingMs:0,deadline:0})));
    try{await api('settings',{ownerId:id,intervalSeconds:seconds});setNotice('间隔已保存。');}
    catch{setNotice('未能确认设置，请核对服务器返回的间隔。');}
    finally{setBusy(false);setGeneration(n=>n+1);}
  }
  return <div data-ocid="super.page"><AdminPageHeader ocid="super" title="超级账户区块" eyebrow="ADMIN / SUPER" description="查看真实账号的客户端登录验证码，管理换码间隔。"
    actions={enforced!==null?<span className="dev-badge">{enforced?'客户端登录需要验证码':'验证码校验未启用'}</span>:undefined}/>
    {(error||notice)&&<p className="mb-3 text-sm text-muted-foreground" role="status">{error||notice}</p>}
    <div className="grid gap-4">{rows.map(row=><AccountCard key={row.id} row={row} now={now} busy={busy} save={save}/>)}</div>
    {!rows.length&&!error&&<p className="inset-well rounded-lg p-6 text-muted-foreground">{loaded?'当前没有超级账号。':'正在读取服务器状态…'}</p>}
  </div>;
}
