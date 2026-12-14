import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, Globe2, KeyRound, RefreshCw, Settings2 } from 'lucide-react';
import { api, useWorkspace } from '../workspace';
import PublishedLibraries from './PublishedLibraries';
import './knowledge-workspace.css';

type View = 'personal' | 'published';
type FrameState = { status: 'opening' | 'login' | 'error'; detail?: string } | { status: 'ready'; url: string };
const views = [
  { id: 'personal', page: 'kb-personal', title: '我的知识库', icon: BookOpen },
  { id: 'published', page: 'kb-public', title: '平台公共库', icon: Globe2 },
] as const;

function NativeWorkbench() {
  const { go } = useWorkspace();
  const [state, setState] = useState<FrameState>({ status: 'opening' });
  const [attempt, setAttempt] = useState(0);
  const [editing,setEditing]=useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setState({status:'opening'});
    void api<{url:string}>('/knowledge-system/native/open','POST',{view:'personal'},controller.signal).then(({url})=>{
      const target=new URL(url);
      if(target.protocol!=='http:'||target.hostname!=='127.0.0.1'||target.pathname!=='/__duli/start')throw Error('本机知识库返回了无效入口。');
      if(active)setState({status:'ready',url});
    }).catch(error=>{
      if(!active)return;
      setState(error.status===401||error.code==='ACCOUNT_LOGIN_REQUIRED'
        ? {status:'login'} : {status:'error',detail:error.message});
    });
    const changed=()=>{active=false;controller.abort();setEditing(false);setState({status:'opening'});setAttempt(n=>n+1);};
    window.addEventListener('duli-account-changed',changed);
    return ()=>{active=false;controller.abort();window.removeEventListener('duli-account-changed',changed);};
  },[attempt]);
  useEffect(()=>{
    if(state.status!=='ready')return;
    const origin=new URL(state.url).origin;
    const receive=(event:MessageEvent)=>{
      if(event.source===frame.current?.contentWindow&&event.origin===origin&&event.data?.type==='duli-knowledge-login'){
        setState({status:'login'});
      }
    };
    window.addEventListener('message',receive);
    return()=>window.removeEventListener('message',receive);
  },[state]);
  if(state.status==='ready')return <>
    <div className="kw-modelbar"><span>资料和索引保存在这台电脑。</span><button type="button" aria-expanded={editing} onClick={()=>setEditing(!editing)}><Settings2 size={14}/>问答模型</button></div>
    {editing&&<PrivateModelSettings onDone={()=>{setEditing(false);setAttempt(n=>n+1);}}/>}
    <iframe ref={frame} className="kw-native-frame" title="WeKnora 我的知识库"
      src={state.url} sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" referrerPolicy="no-referrer" />
  </>;
  return <section className="kw-native-state" aria-live="polite">
    {state.status==='login'?<><KeyRound size={28}/><h2>使用独砺账号登录</h2>
      <p>还没有账号？请回到独砺「账号与设备」注册，登录后即可打开自己的知识库。</p>
      <button type="button" onClick={()=>go('account')}>前往独砺登录或注册</button></>:
    state.status==='error'?<><BookOpen size={26}/><h2>本机知识库暂时无法打开</h2><p role="alert">{state.detail}</p>
      <button type="button" onClick={()=>setAttempt(n=>n+1)}><RefreshCw size={14}/>重试</button></>:
    <><BookOpen size={26}/><p role="status">正在打开本机 WeKnora…</p></>}
  </section>;
}

function PrivateModelSettings({onDone}:{onDone:()=>void}){
  const endpoint='/knowledge-system/native/model';
  const [baseUrl,setBaseUrl]=useState(''),[model,setModel]=useState(''),[key,setKey]=useState('');
  const [configured,setConfigured]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    void api<{configured:boolean;baseUrl?:string;model?:string}>(endpoint,'GET',undefined,controller.signal).then(value=>{
      if(!controller.signal.aborted){setBaseUrl(value.baseUrl??'');setModel(value.model??'');setConfigured(value.configured);}
    }).catch(err=>{if(!controller.signal.aborted)setError(err.message);});
    return()=>controller.abort();
  },[]);
  async function apply(remove=false){
    setBusy(true);setError('');
    try{
      await api(endpoint,remove?'DELETE':'PUT',remove?undefined:{baseUrl,model,apiKey:key});
      setKey('');onDone();
    }catch(err){setError((err as Error).message);}
    finally{setBusy(false);}
  }
  return <form className="kw-model-settings" onSubmit={event=>{event.preventDefault();void apply();}}>
    <p>使用自己的 OpenAI Chat 兼容服务。提问时，问题和命中的资料摘录会发送给所选供应商。</p>
    <label>API 地址<input type="url" required value={baseUrl} placeholder="https://example.com/v1" onChange={e=>setBaseUrl(e.target.value)}/></label>
    <label>模型名<input required value={model} onChange={e=>setModel(e.target.value)}/></label>
    <label>API Key<input type="password" autoComplete="off" required value={key} onChange={e=>setKey(e.target.value)}/></label>
    <button type="submit" disabled={busy}>保存并应用</button>
    {configured&&<button type="button" disabled={busy} onClick={()=>void apply(true)}>断开此模型</button>}
    {error&&<p role="alert">{error}</p>}
  </form>;
}

export default function KnowledgeWorkspace({ view }: {view: View}) {
  const {go}=useWorkspace();
  return <main className="knowledge-workspace" aria-label="知识库工作区">
    <header className="kw-native-heading">
      <button type="button" className="kw-native-back" aria-label="返回独砺" onClick={()=>go('dashboard')}><ArrowLeft size={17}/></button>
      <nav aria-label="知识库功能">{views.map(({id,page,title,icon:Icon})=><button key={id} type="button"
        aria-current={view===id?'page':undefined} onClick={()=>go(page)}><Icon size={16}/>{title}</button>)}</nav>
    </header>
    {view==='published'?<div className="kw-public-shell"><PublishedLibraries/></div>:<NativeWorkbench/>}
  </main>;
}
