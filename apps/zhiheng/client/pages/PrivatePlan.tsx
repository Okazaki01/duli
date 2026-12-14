import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, CircleUserRound, RefreshCw } from 'lucide-react';
import { planIssues, planUsageUrl, type ChatGptPlanState } from '../../shared/chatgpt-plan';
import { api, useWorkspace } from '../workspace';

const endpoint = '/chatgpt-plan';
export default function PrivatePlan() {
  const w = useWorkspace();
  const [state, setState] = useState<ChatGptPlanState | null>(null);
  const [busy,setBusy] = useState(''), [error,setError] = useState(''), [reply,setReply] = useState('');
  const [model,setModel] = useState('');
  const current = useRef(true), sequence = useRef(0), lastCatalog = useRef('');
  const sync = useRef(w.refresh); sync.current = w.refresh;
  const welcome = useRef<HTMLDialogElement>(null);
  function accept(next: ChatGptPlanState) {
    setState(next);
    const signature = JSON.stringify([next.active,next.models.map(m=>m.id)]);
    if (lastCatalog.current !== signature) {
      if (lastCatalog.current) void sync.current().catch(()=>{});
      lastCatalog.current=signature; setReply('');
    }
    setModel(old=>next.models.some(m=>m.id===old)?old:next.models[0]?.id??'');
  }
  async function load() {
    const n = ++sequence.current;
    try {
      const next = await api<ChatGptPlanState>(endpoint);
      if (current.current && sequence.current === n) {accept(next); setError('');}
    } catch(e) {if (current.current && sequence.current === n) setError((e as Error).message);}
  }
  useEffect(()=>{current.current=true; void load(); return ()=>{current.current=false; sequence.current++;};},[]);
  useEffect(()=>{
    if (!state?.pending || busy) return;
    const timer=setTimeout(()=>void load(),1200); return ()=>clearTimeout(timer);
  },[state,busy,error]);
  useEffect(()=>{if (state?.welcome && !welcome.current?.open) welcome.current?.showModal();},[state?.welcome]);
  async function act(name:string, data:unknown={}) {
    if (busy) return;
    setBusy(name); setError(''); setReply(''); ++sequence.current;
    try {
      const next=await api<ChatGptPlanState>(endpoint+'/'+name,'POST',data);
      if (current.current) accept(next);
    } catch(e) {if (current.current) setError((e as Error).message);}
    finally {if (current.current) setBusy('');}
  }
  async function test() {
    if (!model || busy) return;
    setBusy('test'); setError(''); setReply('');
    try {
      const result=await api<{model:string;reply:string}>(endpoint+'/test','POST',{modelId:model,operationId:crypto.randomUUID()});
      if (current.current) setReply(result.model+' 已用套餐完成请求。模型回复：'+result.reply);
    } catch(e) {if (current.current) setError((e as Error).message);}
    finally {if (current.current) setBusy('');}
  }
  const account=state?.accounts.find(a=>a.id===state.active);
  const status=state?.pending?'等待浏览器授权':account?.canUsePlan?'套餐已授权':account?.connected?'已登录':'尚未连接';
  return <section className="mc-plan" aria-label="私人订阅">
    <header className="mc-plan-head"><span className="mc-plan-icon"><CircleUserRound size={21}/></span>
      <div><h2>ChatGPT 私人订阅</h2><p>登录自己的 ChatGPT 账号，在独砺使用套餐内的模型和额度。</p></div>
      {state && <span className={'mc-plan-state'+(account?.canUsePlan?' ready':'')}>{status}</span>}</header>
    {!state && !error && <p role="status">正在读取本机连接…</p>}
    {error && <p className="mc-alert" role="alert">{error} {!state && <button onClick={()=>void load()}>重试</button>}</p>}
    {state && <>
      {state.issue && <p className="mc-inline-note" role="status">{planIssues[state.issue]}</p>}
      {!state.available && !state.issue && <p className="mc-inline-note">{planIssues.PLAN_DESKTOP}</p>}
      {state.pending ? <div className="mc-plan-actions"><span role="status">请在系统浏览器完成登录，然后回到这里。</span>
        <button className="mc-button" disabled={!!busy} onClick={()=>void act('cancel')}>取消等待</button></div> :
        <div className="mc-plan-actions">
          {state.accounts.length>0 && <label>账号 <select aria-label="订阅账号" value={state.active??''} disabled={!!busy}
            onChange={e=>{const a=state.accounts.find(x=>x.id===e.target.value); if(a) void act(a.connected?'select':'start',{id:a.id});}}>
            <option value="" disabled>选择已保存的账号</option>{state.accounts.map(a=><option key={a.id} value={a.id}>{a.label}{a.connected?'':'（已退出）'}</option>)}</select></label>}
          <button className="mc-plan-signin" disabled={!state.available||!!busy} onClick={()=>void act('start',account&&!account.canUsePlan?{id:account.id}:{})}>Continue with ChatGPT</button>
          {account?.connected && <button className="mc-text-button" disabled={!!busy} onClick={()=>void act('disconnect',{id:account.id})}>退出此账号</button>}
        </div>}
      {account?.canUsePlan && <div className="mc-plan-models"><div className="mc-plan-actions"><strong>套餐模型</strong>
        <button className="mc-text-button" disabled={!!busy} onClick={()=>void act('models')}><RefreshCw size={12}/> 刷新列表</button></div>
        {state.models.length ? <div className="mc-plan-actions"><select aria-label="套餐模型" disabled={!!busy} value={model} onChange={e=>{setModel(e.target.value);setReply('');}}>
          {state.models.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select>
          <button className="mc-button" disabled={!!busy||!model} onClick={()=>void test()}>{busy==='test'?'正在等待回复…':'用套餐测试一次'}</button></div>:
          <p>当前账号还没有返回可选模型。</p>}
        {reply && <p className="mc-notice" role="status">{reply}</p>}
        {state.models.length>0 && <p>在工作台的模型列表中，选择「ChatGPT 私人订阅」下的模型即可使用。</p>}
      </div>}
    </>}
    <footer>授权保存在当前 Windows 用户下。<a href={planUsageUrl} target="_blank" rel="noreferrer">管理 ChatGPT 用量 <ArrowUpRight size={12}/></a></footer>
    {state?.welcome && <dialog className="mc-plan-welcome" ref={welcome} onCancel={event=>{event.preventDefault();void act('welcome');}}>
      <h3>已连接你的 ChatGPT 套餐</h3><p>选用私人订阅下的模型时，请求会使用这个账号的额度。你可以随时在 ChatGPT 用量设置中调整。</p>
      <button autoFocus className="mc-button mc-button-primary" disabled={!!busy} onClick={()=>void act('welcome')}>知道了</button></dialog>}
  </section>;
}
