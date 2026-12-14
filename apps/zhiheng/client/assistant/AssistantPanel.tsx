import {supportsTextConversation} from '../../shared/reasoning';
import {questionForHarness} from '../learning-core/common';
import {useEffect,useRef,useState} from 'react';
import {ArrowUpRight,Send,X,LifeBuoy,Trash2,CornerUpLeft} from 'lucide-react';
import {api,ApiError,useWorkspace,type Page} from '../workspace';
import {findNavigationTrail,navigation,navigationTree} from '../navigation';
import {directOpen,offlineAction,type AssistantState,type AssistantTurn,type AssistantContext} from '../../shared/product-assistant';
import type {HarnessHistory} from '../../shared/harness';
import {readSurface,toggleAssistant,type AssistantSurface} from './surface';
import './assistant.css';

export function Beacon(){
  return <svg className="assistant-beacon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" d="M9 3.5a9 9 0 0 0-4 14M15 20.5a9 9 0 0 0 4-14M7 15.2a6 6 0 0 1 1.6-8.3M17 8.8a6 6 0 0 1-1.6 8.3"/>
    <path d="m12 5.8 3.5 6.2-3.5 6.2L8.5 12z" fill="#daa277"/><circle cx="12" cy="12" r="1.35" fill="#fff0d5"/>
  </svg>;
}
export function AssistantButton(){return <button type="button" className="assistant-entry" title="你的助手 (Ctrl+Alt+J)" onClick={toggleAssistant}><Beacon/>你的助手</button>;}
function title(id:string){return navigation.find(p=>p.id===id)?.label??'功能目录';}
const phases:Record<string,string>={prepared:'委派已准备',starting:'正在准备运行','awaiting-confirmation':'等待确认',sending:'正在发送',succeeded:'已完成',failed:'失败',interrupted:'已中断',cancelled:'已停止',unknown:'等待核对回执',running:'执行中',starting_pending:'等待回执',stopping:'正在停止'};
function shortReply(t:AssistantTurn){const route=navigation.find(p=>p.id===t.action);
  if(!route||t.method!=='local')return t.answer;
  return '入口在「'+[...(findNavigationTrail(navigationTree,route.id)??[]).map(v=>v.label),route.label].join(' → ')+'」。';}

export default function AssistantPanel(){
  const w=useWorkspace();
  const [open,show]=useState(false),[state,setState]=useState<AssistantState|null>(null),[text,edit]=useState('');
  const [error,fail]=useState(''),[busy,setBusy]=useState(false),[surface,setSurface]=useState<AssistantSurface>({});
  const [attached,attach]=useState(true),[failureId,chooseFailure]=useState(''),[clearConfirm,confirmClear]=useState(false);
  const [returnPage,rememberPage]=useState<Page|null>(null),[results,setResults]=useState<Record<string,string>>({});
  const lock=useRef(false),end=useRef<HTMLDivElement>(null),input=useRef<HTMLTextAreaElement>(null),trigger=useRef<HTMLElement|null>(null);
  const pending=useRef<{signature:string;id:string}|null>(null),events=useRef(Promise.resolve()),abort=useRef<AbortController|null>(null);
  const mounted=useRef(true),currentPage=useRef(w.page);currentPage.current=w.page;
  const providers=w.state.providers.filter(p=>p.enabled&&supportsTextConversation(p)&&!/image-|embedding|whisper|tts-/i.test(p.model));
  function update(t:AssistantTurn){setState(old=>old?{...old,turns:[...old.turns.filter(item=>item.id!==t.id),t].sort((a,b)=>a.at.localeCompare(b.at))}:old);}
  function close(){show(false);confirmClear(false);trigger.current?.isConnected&&trigger.current.focus({preventScroll:true});}
  useEffect(()=>{
    mounted.current=true;
    const toggle=()=>{if(!document.querySelector('dialog[open],[aria-modal="true"]')){trigger.current=document.activeElement as HTMLElement;show(v=>!v);}};
    const key=(e:KeyboardEvent)=>{if(e.ctrlKey&&e.altKey&&e.code==='KeyJ'&&!e.repeat){e.preventDefault();toggle();}};
    const receipt=(e:Event)=>{const {taskId,phase,conversationId,sessionId}= (e as CustomEvent).detail;
      events.current=events.current.then(async()=>{const turn=await api<AssistantTurn>('/assistant/receipts','POST',{taskId,phase,conversationId,sessionId});if(mounted.current){update(turn);if(turn.phase==='succeeded')await fetchResult(turn);}})
        .catch(()=>{if(mounted.current)fail('委派状态暂未保存，请在 Harness 核对实际执行。');});};
    window.addEventListener('duli:assistant-toggle',toggle);window.addEventListener('keydown',key);window.addEventListener('duli:assistant-harness',receipt);
    return ()=>{mounted.current=false;abort.current?.abort();window.removeEventListener('duli:assistant-toggle',toggle);window.removeEventListener('keydown',key);window.removeEventListener('duli:assistant-harness',receipt);};
  },[]);
  useEffect(()=>{if(!open)return;let live=true;api<AssistantState>('/assistant').then(s=>{if(live)setState(s);}).catch(e=>{if(live)fail(e.message);});
    input.current?.focus();return()=>{live=false;};},[open]);
  useEffect(()=>{if(!open)return;const refresh=()=>setSurface(readSurface());refresh();attach(true);chooseFailure('');
    window.addEventListener('duli:assistant-context-changed',refresh);return()=>window.removeEventListener('duli:assistant-context-changed',refresh);},[open,w.page]);
  useEffect(()=>{if(open)end.current?.scrollIntoView({block:'nearest'});},[open,state?.turns.length]);
  function locate(target:Page,eye=false){
    const before=w.page;if(!w.go(target))return;
    if(before!==target)rememberPage(before);close();
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const el=document.querySelector<HTMLElement>(eye?'.eye-toggle':'main h1,main h2');
      if(!el)return;el.scrollIntoView({block:'nearest'});el.animate([{outline:'2px solid #dfad75'},{outline:'2px solid transparent'}],{duration:1050});}));
  }
  async function ask(value=text,local=false){
    const question=value.trim();if(!question||!state||lock.current)return;
    lock.current=true;setBusy(true);fail('');const controller=new AbortController();abort.current=controller;
    try{
      const s=attached?readSurface():{},ctx:AssistantContext={};
      if(s.question)ctx.question=s.question;if(s.asset)ctx.asset=s.asset;if(s.workflow)ctx.workflow=s.workflow;
      const failures=s.failures??[],specific=failures.find(f=>f.id===failureId)??(failures.length===1?failures[0]:undefined);
      if(failures.length)ctx.failures=failures.length;
      if(specific)ctx.failure={id:specific.id,name:specific.name,message:specific.message.slice(0,600)};
      if(offlineAction(question)==='duplicates'&&s.compare)ctx.duplicateReport=await s.compare(controller.signal);
      const payload={epoch:state.epoch,providerId:local?null:state.providerId,text:question,origin:w.page,context:ctx,previous:state.turns.at(-1)?.id};
      const signature=JSON.stringify(payload);
      if(pending.current?.signature!==signature)pending.current={signature,id:crypto.randomUUID()};
      const t=await api<AssistantTurn>('/assistant/ask','POST',{...payload,id:pending.current.id},controller.signal);
      pending.current=null;edit('');update(t);
      if(w.page===currentPage.current&&directOpen(question)&&(t.action==='eye'||navigation.some(p=>p.id===t.action)))
        locate(t.action==='eye'?'dashboard':t.action as Page,t.action==='eye');
    }catch(e){if(e instanceof ApiError&&!['PROVIDER_RESULT_UNKNOWN','PROVIDER_REQUEST_IN_PROGRESS'].includes(e.code??''))pending.current=null;
      fail((e as Error).message);}finally{lock.current=false;setBusy(false);abort.current=null;}
  }
  async function act(t:AssistantTurn){
    fail('');
    if(t.action==='teach'){
      const ref=t.context.question,core=w.state.learningCore;
      const attempt=ref?.attempt?core?.attempts.find(a=>a.id===ref.attempt&&a.question.id===ref.id&&a.question.version===ref.version):undefined;
      const q=attempt?.question??core?.questions.find(q=>q.id===ref?.id&&q.version===ref?.version);
      if(ref&&!q){fail('这道题的原版本无法定位，请重新选题。');return;}
      const payload=q?[t.text,questionForHarness(q,attempt?.answers)].join('\n\n'):t.text;
      if(w.openHarnessEntry({...(q?{studyQuestion:{id:q.id,version:q.version,attemptId:attempt?.id}}:{}),presetId:attempt?'mistake-review':q?'question-analysis':'study-qa',prompt:payload}))close();
      return;
    }
    if(t.action==='delegate'){
      const references=[...(t.context.asset?[t.context.asset]:[]),...(t.context.workflow?[t.context.workflow]:[])];
      const hasDsh=/\bdsh\b/i.test(t.text);
      const engine=hasDsh?'dsh':undefined;
      if(w.openHarnessEntry({assistantTask:{id:t.id,prompt:t.text,origin:t.origin,engine,conversationId:t.conversationId,sessionId:t.sessionId,phase:t.phase,references}}))close();return;
    }
    if(t.action==='diagnose'){locate(t.context.failure||t.context.failures?'assets':'diagnostics');return;}
    if(t.action==='duplicates'){locate('assets');return;}
    if(t.action==='eye'){locate('dashboard',true);return;}
    if(navigation.some(p=>p.id===t.action))locate(t.action as Page);
  }
  async function fetchResult(t:AssistantTurn){
    try{const h=await api<{turns:HarnessHistory[]}>('/harness/conversations/'+t.conversationId);
      const run=h.turns.find(r=>r.id===t.sessionId);
      setResults(v=>({...v,[t.id]:run?.status==='succeeded'&&run.stopConfirmed&&run.result?run.result:'当前状态：'+(phases[run?.status??'']??run?.status??'尚未获得执行回执')}));
    }catch(e){fail((e as Error).message);}
  }
  if(!open)return null;
  return <aside className="pa-panel" aria-label="你的助手面板" onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();close();}}}>
    <header><Beacon/><h2>你的助手</h2><button aria-label="关闭助手" onClick={close}><X size={16}/></button></header>
    <div className="pa-location">{title(w.page)} {surface.title&&<label><input type="checkbox" checked={attached} onChange={e=>attach(e.target.checked)}/>{surface.title}</label>}
    {attached&&(surface.failures?.length??0)>1&&<select aria-label="选择失败记录" value={failureId} onChange={e=>chooseFailure(e.target.value)}><option value="">选择失败记录</option>{surface.failures?.map(f=><option key={f.id} value={f.id}>{f.name}</option>)}</select>}</div>
    <div className="pa-scroll" aria-live="polite">
      {!state?.turns.length&&<section className="pa-start"><LifeBuoy size={24}/><h3>有什么需要帮忙？</h3>{['护眼强度在哪调？','在哪看错题？','刚才的导入为什么失败？'].map(s=><button key={s} disabled={!state||busy} onClick={()=>void ask(s)}>{s}<ArrowUpRight size={13}/></button>)}</section>}
      {state?.turns.map(t=><article key={t.id}><p className="pa-user">{t.text}</p><small>{t.method==='model'?'模型回复':'本机帮助'}</small><p>{shortReply(t)}</p>
      {t.action!=='none'&&<button className="pa-action" onClick={()=>void act(t)}>{t.action==='delegate'?(t.sessionId?'查看执行':'委派给 Harness'):t.action==='teach'?(t.context.question?.attempt?'带作答去复盘':t.context.question?'带题去拆解':'去学习问答'):t.action==='eye'?'带我去调护眼强度':t.action==='diagnose'?(t.context.failures?'查看导入记录':'打开问题排查'):t.action==='duplicates'?'打开资产中心':'打开'+title(t.action)}<ArrowUpRight size={13}/></button>}
      {t.action==='delegate'&&t.phase&&<p><small>{phases[t.phase]??'请核对执行记录'}</small>{t.sessionId&&<button onClick={()=>void fetchResult(t)}>查看回执</button>}</p>}
      {t.sessionId&&['starting','awaiting-confirmation','running','sending'].includes(t.phase??'')&&<button onClick={async()=>{try{await api('/harness/sessions/'+t.sessionId+'/stop','POST',{});setState(await api<AssistantState>('/assistant'));}catch(e){fail((e as Error).message);}}}>停止这次执行</button>}
      {t.action==='diagnose'&&attached&&t.context.failure?.id&&surface.retryable?.includes(t.context.failure.id)&&<button onClick={()=>{if(readSurface().retry?.(t.context.failure!.id!))close();else fail('这项导入状态已变化，请在资产中心核对。');}}>重新校验并继续导入</button>}
      {results[t.id]&&<details open><summary>执行回执</summary><p>{results[t.id]}</p></details>}</article>)}
      <div ref={end}/>
    </div>
    <footer>{error&&<p role="alert">{error} {state?.providerId&&text.trim()&&<button disabled={busy} onClick={()=>void ask(text,true)}>这次用本机帮助</button>}</p>}
      {returnPage&&returnPage!==w.page&&<button onClick={()=>{if(w.go(returnPage)){rememberPage(null);close();}}}><CornerUpLeft size={12}/>返回{title(returnPage)}</button>}
      <div className="pa-compose"><textarea ref={input} rows={2} aria-label="向你的助手提问" placeholder="问功能、查问题，或交给 Harness…" value={text} onChange={e=>edit(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void ask();}}}/>
      <button aria-label="发送给助手" disabled={busy||!state||!text.trim()} onClick={()=>void ask()}><Send size={15}/></button></div>
      <div className="pa-settings"><select aria-label="助手模型" disabled={busy||!state} value={state?.providerId??''} onChange={async e=>{
        const id=e.target.value||null;try{const value=await api<{providerId:string|null}>('/assistant/model','PUT',{providerId:id});setState(s=>s?{...s,...value}:s);}catch(e){fail((e as Error).message);}
      }}><option value="">本机帮助 · 离线</option>{state?.providerId&&!providers.some(p=>p.id===state.providerId)&&<option disabled value={state.providerId}>原模型已停用</option>}{providers.map(p=><option key={p.id} value={p.id}>{p.supplierName??p.name} · {p.model}</option>)}</select>
      <button aria-label="清空助手记录" disabled={busy||!state?.turns.length} onClick={()=>confirmClear(!clearConfirm)}><Trash2 size={13}/></button></div>
      {state?.providerId&&<small>模型使用本次提问、页面名称及同模型上次提问和功能名。</small>}
      {clearConfirm&&<button onClick={async()=>{try{await events.current;setState(await api<AssistantState>('/assistant/history','DELETE'));setResults({});pending.current=null;confirmClear(false);}catch(e){fail((e as Error).message);}}}>确认清空助手对话</button>}
      {busy&&<small role="status">正在处理…</small>}
    </footer>
  </aside>;
}
