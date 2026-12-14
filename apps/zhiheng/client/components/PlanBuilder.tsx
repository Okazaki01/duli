import {useState,useRef} from 'react';
import {Sparkles,X,ArrowRight,Check,LoaderCircle} from 'lucide-react';
import {api,date,subjectName,useWorkspace} from '../workspace';
import type {PlanPreview} from '../../shared/hub-contracts';
export default function PlanBuilder({compact=false}:{compact?:boolean}){
 const w=useWorkspace(),[open,setOpen]=useState(false),[preview,setPreview]=useState<(PlanPreview&{fingerprint:string})|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');const operation=useRef('');
 if(w.state.learningCore)return <button className={compact?'text-button':'primary'} disabled={w.workspaceBusy} onClick={()=>w.go('plan')}><Sparkles size={15}/>{compact?'规划学习阶段':'制定阶段学习计划'}<ArrowRight size={16}/></button>;
 async function prepare(){setOpen(true);setBusy(true);setError('');setPreview(null);operation.current=crypto.randomUUID();try{setPreview(await api('/study/plan/preview','POST',{startDate:date(),days:7}));}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 async function apply(){if(!preview||busy||!w.beginMutation())return;setBusy(true);setError('');try{const result=await api('/study/plan/apply','POST',{startDate:preview.startDate,days:preview.days,fingerprint:preview.fingerprint,operationId:operation.current});await w.refresh();setOpen(false);w.setToast(`已加入 ${result.added} 项学习任务；已有计划保留。`);}catch(e){setError((e as Error).message);}finally{setBusy(false);w.endMutation();}}
 return <><button className={compact?'text-button':'primary'} onClick={prepare} disabled={!w.state.studyHub?.stageAvailable||w.workspaceBusy}><Sparkles size={15}/>{compact?'规划未来 7 天':'生成一周学习建议'}{!compact&&<ArrowRight size={16}/>}</button>
 {open&&<div className="modal-backdrop"><section className="modal panel plan-builder" role="dialog" aria-modal="true" aria-label="一周学习计划预览"><div className="section-title"><h2>为下一周，留出进步的时间</h2><button className="icon-button" aria-label="关闭计划预览" disabled={busy} onClick={()=>setOpen(false)}><X size={20}/></button></div><p className="muted">按你的科目、每日 {w.state.profile.dailyMinutes} 分钟预算和最近错题安排。只添加任务，不覆盖已有计划。</p>
 {busy&&!preview&&<p><LoaderCircle className="spin" size={16}/>正在整理学习建议…</p>}{error&&<p role="alert" className="warning-text">{error}<button className="text-button" disabled={busy} onClick={prepare}>重新预览</button></p>}
 {preview&&<><div className="plan-preview-list">{preview.items.map(item=><div key={item.key}><time>{item.dueDate.slice(5)}</time><span><strong>{item.title}</strong><small>{subjectName(item.subject)} · {item.reason}</small></span><b>{item.minutes} 分钟</b></div>)}{!preview.items.length&&<p>当前预算已安排完成，或这些建议已加入计划。无需重复添加。</p>}</div><p className="muted tiny">{preview.note}</p><button className="primary" onClick={apply} disabled={busy||!preview.items.length}><Check size={16}/>{busy?'正在加入…':`将 ${preview.items.length} 项加入计划`}</button></>}
 </section></div>}
 </>;
}
