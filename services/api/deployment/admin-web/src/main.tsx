import {useEffect,useState,type FormEvent} from 'react';
import {createRoot} from 'react-dom/client';
import {ShieldCheck} from 'lucide-react';
import {PanelContext,PanelError,api,sessionToken,type Page} from './lib/panel';
import {AdminLayout,AdminNotFound} from './components/admin/AdminLayout';
import {adminNavFor} from './components/admin/adminNav';
import {BrandMark} from './components/BrandMark';
import Overview from './pages/admin/Overview';
import Resources from './pages/admin/Resources';
import Accounts from './pages/admin/Accounts';
import Feedback from './pages/admin/FeedbackLog';
import Super from './pages/admin/SuperAccount';
import Knowledge from './pages/admin/KnowledgeBase';
import './index.css';

const pages={overview:Overview,resources:Resources,accounts:Accounts,feedback:Feedback,super:Super,knowledge:Knowledge};
type Phase='loading'|'login'|'ready'|'unavailable';
type Config={webLogin:boolean;knowledgeStart:string|null};
function App(){
  const [phase,setPhase]=useState<Phase>('loading'),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  const [config,setConfig]=useState<Config|null>(null),[retry,setRetry]=useState(0);
  const [path,setPath]=useState(location.pathname);
  function enter(token:string,next:Config){
    sessionToken(token);
    if(new URLSearchParams(location.search).get('continue')==='knowledge'&&next.knowledgeStart){
      location.replace(next.knowledgeStart);return;
    }
    setNotice('');setPhase('ready');
  }
  useEffect(()=>{
    const controller=new AbortController();
    const end=()=>{sessionToken('');setPhase('login');setNotice('登录已失效，请重新登录。');};
    const navigate=()=>setPath(location.pathname);
    const restored=(e:PageTransitionEvent)=>{if(e.persisted)location.reload();};
    window.addEventListener('duli-session-ended',end);window.addEventListener('popstate',navigate);window.addEventListener('pageshow',restored);
    (async()=>{
      setPhase('loading');
      try{
        const next=await api<Config>('config',undefined,controller.signal);
        if(!next.webLogin)throw Error('需要网页后台。');
        setConfig(next);
        const s=await api<{csrf:string}>('session',undefined,controller.signal);
        if(!controller.signal.aborted)enter(s.csrf,next);
      }catch(err){
        if(controller.signal.aborted)return;
        if(err instanceof PanelError && err.status===401){setNotice('');setPhase('login');}
        else{setPhase('unavailable');setNotice('暂时无法连接管理服务。');}
      }
    })();
    return ()=>{controller.abort();window.removeEventListener('duli-session-ended',end);window.removeEventListener('popstate',navigate);window.removeEventListener('pageshow',restored);};
  },[retry]);
  async function login(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(!config||busy)return;
    const form=event.currentTarget,values=new FormData(form);
    setBusy(true);setNotice('');
    try{const s=await api<{csrf:string}>('login',{loginName:String(values.get('username')).trim(),password:values.get('password')});enter(s.csrf,config);}
    catch(err){setNotice(err instanceof PanelError&&err.status===429?'尝试过于频繁，请稍后再试。':err instanceof PanelError&&[400,401].includes(err.status)?'账号或密码不正确。':'暂时无法登录，请稍后重试。');}
    finally{const password=form.elements.namedItem("password") as HTMLInputElement|null;if(password)password.value="";setBusy(false);}
  }
  async function logout(){
    if(busy)return;setBusy(true);
    try{await api('logout',{});sessionToken('');setPhase('login');setNotice('已退出后台。');}
    catch{setNotice('退出结果未确认，请刷新页面核对。');}finally{setBusy(false);}
  }
  function go(key:Page){const url=key==='overview'?'/admin/':'/admin/'+key;if(path!==url){history.pushState(null,'',url);setPath(url);}setNotice('');}
  if(phase==='ready'&&config){
    const Current=pages[adminNavFor(path)?.id as Page]??AdminNotFound;
    return <PanelContext.Provider value={{go,knowledgeStart:config.knowledgeStart}}>
      <AdminLayout pathname={path} logout={logout}>{notice&&<p role="status">{notice}</p>}<Current/></AdminLayout>
    </PanelContext.Provider>;
  }
  return <main className="admin-shell flex min-h-screen items-center justify-center p-4">
    <section className="dev-zone w-full max-w-md overflow-hidden rounded-lg shadow-dev-zone">
      <header className="dev-zone-band flex items-center gap-4 px-6 py-5"><BrandMark className="h-10 w-10"/>
        <div><p className="font-mono text-xs tracking-widest text-primary">DULI CONTROL</p><h1 className="font-display text-xl font-semibold">独砺管理后台</h1></div></header>
      <div className="px-6 py-6">
        {phase==='login'&&<form onSubmit={login} className="grid gap-4"><p className="flex items-center gap-2 text-sm text-muted-foreground"><ShieldCheck size={16}/>使用独砺超级账号登录</p>
          <label className="grid gap-1 text-sm">独砺超级账号<input id="login-name" className="panel-input" name="username" autoComplete="username" required/></label>
          <label className="grid gap-1 text-sm">密码<input id="login-password" className="panel-input" name="password" type="password" autoComplete="current-password" required/></label>
          <button id="sign-in-button" className="panel-primary" disabled={busy}>{busy?'正在登录…':'登录后台'}</button>
        </form>}
        {phase==='loading'&&<p role="status">正在连接管理服务…</p>}
        {notice&&<p role="status" className="mt-3 text-sm text-muted-foreground">{notice}</p>}
        {phase==='unavailable'&&<button className="panel-primary mt-3" onClick={()=>setRetry(i=>i+1)}>重新连接</button>}
      </div>
    </section>
  </main>;
}
createRoot(document.getElementById('root')!).render(<App/>);
