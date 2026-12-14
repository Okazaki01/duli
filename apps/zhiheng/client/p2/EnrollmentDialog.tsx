import { useRef, useState } from 'react';
import { X } from 'lucide-react';
import { subjects, type SubjectId } from '../../shared/contracts';
import { enrollmentInputSchema, type EnrollmentInput, type EnrollmentPreview } from '../../shared/p2-contracts';
import { api, ApiError, date, useWorkspace } from '../workspace';
import './p2.css';

const weekdays = ['周日','周一','周二','周三','周四','周五','周六'];
function toggle<T>(list: T[], item: T): T[] { return list.includes(item) ? list.filter(v=>v!==item) : [...list,item]; }
function enrollmentNotice(message: string) {
  const known: Record<string,string> = {
    '按规则生成，不调用模型；通过年限是个人目标，不是成绩有效期保证。': '计划按本机规则生成。你填写的完成年限只是个人目标，成绩有效期请向官方核对。',
    '仅预览未来最多7天；其余年度安排作为档案目标保存，不虚构未来大纲或考试日期。': '这里最多预览未来 7 天，其他安排会保存在学习档案中。未来的大纲和考试日期请以官方公布为准。',
    '目标年度暂无同时声明大纲已核验、内容已审核的包；所有本地导入声明仍需用户核验来源。': '目标年份暂无声明已核对大纲并完成审核的资料包。请自行核对导入资料的来源。',
    '部分已过科目距目标年度已达5年；请向官方核对成绩有效性，应用不代为认定。': '部分已通过科目距目标年份已有 5 年，请向官方确认成绩是否仍然有效。',
    '综合报考资格与专业合格证明需自行核验；不依据画像自动认定资格。': '请向官方核对综合阶段报考资格和专业阶段合格证明。',
  };
  const year = /^(\d{4}) 年暂无内容包。计划只安排自主复习，不静默改用其他年度。$/.exec(message);
  return year ? `${year[1]} 年暂时没有资料包，计划只安排自主复习。` : known[message] ?? message;
}

export default function EnrollmentDialog() {
  const w = useWorkspace(), saved = w.state.p2?.setup;
  const existing = saved?.value;
  const [input, setInput] = useState<EnrollmentInput>(()=>({
    profile: { ...w.state.profile, subjects: [...w.state.profile.subjects] },
    revision: saved?.revision ?? 0, startDate: date(), days: 7,
    setup: existing ? { ...existing, studiedSubjects:[...existing.studiedSubjects], passedSubjects:existing.passedSubjects.map(p=>({...p})), unavailableWeekdays:[...existing.unavailableWeekdays], annualSubjects:[...existing.annualSubjects], annualPapers:[...existing.annualPapers] } : {
      foundation:'new',occupation:'unspecified',studiedSubjects:[],passedSubjects:[],yearsToComplete:3,
      weekdayMinutes:w.state.profile.dailyMinutes,weekendMinutes:w.state.profile.dailyMinutes,unavailableWeekdays:[],
      annualSubjects:[...w.state.profile.subjects],annualPapers:['paper1','paper2'],
    },
  }));
  const [preview,setPreview]=useState<EnrollmentPreview|null>(null);
  const [dirty,setDirty]=useState(false);
  const [pending,setPending]=useState(false), [error,setError]=useState(''), [resetting,setResetting]=useState(false);
  const operation = useRef<string>('');
  const [confirmAttempted,setConfirmAttempted]=useState(false);
  function change(value: EnrollmentInput) { setInput(value);setPreview(null);setError('');setDirty(true);operation.current='';setConfirmAttempted(false); }
  function profile(changes: Partial<EnrollmentInput['profile']>) { change({...input,profile:{...input.profile,...changes}}); }
  function setup(changes: Partial<EnrollmentInput['setup']>) { change({...input,setup:{...input.setup,...changes}}); }
  function annualSubjects(ids: SubjectId[]) { change({...input,profile:{...input.profile,subjects:ids.length?ids:input.profile.subjects},setup:{...input.setup,annualSubjects:ids}}); }
  function onClose() { if(!pending && (!dirty || window.confirm('档案修改尚未保存，确定关闭吗？'))) w.setSettings(false); }
  async function makePreview(event: React.FormEvent) {
    event.preventDefault(); if(pending) return;
    const validation=enrollmentInputSchema.safeParse(input);
    if(!validation.success) { setError(validation.error.issues.map(i=>i.message).join('；'));return; }
    if(!w.beginMutation())return;
    setPending(true);setError('');
    try {
      const result=await api<EnrollmentPreview>('/learning/enrollment/preview','POST',validation.data);
      setPreview(result);operation.current=crypto.randomUUID();setConfirmAttempted(false);
    } catch(err) { setError((err as Error).message); if(err instanceof ApiError && err.code==='PROFILE_CHANGED')await w.refresh().catch(()=>{}); }
    finally {setPending(false);w.endMutation();}
  }
  async function confirm() {
    if(!preview||pending||!w.beginMutation())return;
    setPending(true);setError('');setConfirmAttempted(true);
    try {
      const result=await api<{taskIds:string[];reused:boolean}>('/learning/enrollment/confirm','POST',{input:preview.input,fingerprint:preview.fingerprint,operationId:operation.current});
      await w.refresh();w.setSettings(false);w.setToast(`学习档案已保存，${result.reused?'上次已保存':'新增'} ${result.taskIds.length} 项学习计划。`);
    } catch(err) {setError((err as Error).message+' 如网络中断，可重试同一次确认；如数据已变化，请返回修改并重新预览。');if(err instanceof ApiError && err.code==='PROFILE_CHANGED')await w.refresh().catch(()=>{});}
    finally {setPending(false);w.endMutation();}
  }
  async function reset() {
    if(pending||!w.beginMutation())return;
    setPending(true);setError('');
    try {
      await api('/learning/enrollment/reset','POST',{revision:input.revision});
      await w.refresh();w.setSettings(false);w.setToast('已清空补充的学习情况，原有档案、计划和学习记录仍然保留。');
    } catch(err) {setError((err as Error).message);}
    finally {setPending(false);w.endMutation();}
  }
  return <div className="modal-backdrop"><section className="modal panel p2-modal p2-enrollment" role="dialog" aria-modal="true" aria-labelledby="settings-title">
    <div className="section-title"><div><h2 id="settings-title">你的学习档案</h2></div><button className="icon-button" aria-label="关闭学习档案" disabled={pending} onClick={onClose}><X size={20}/></button></div>
    <p className="p2-note">填写学习目标和可用时间，先预览，再确认保存。</p>
    {error&&<p role="alert" className="p2-error">{error}</p>}
    {!preview ? <form onSubmit={e=>void makePreview(e)}><fieldset disabled={pending} className="p2-fieldset">
      <div className="form-row"><label>称呼<input value={input.profile.displayName} maxLength={24} required onChange={e=>profile({displayName:e.target.value})}/></label><label>考试体系<input value="中国 CPA" disabled/></label></div>
      <div className="form-row"><label>学习阶段<select aria-label="学习阶段" value={input.profile.stage} onChange={e=>profile({stage:e.target.value as 'professional'|'comprehensive'})}><option value="professional">专业阶段</option><option value="comprehensive">综合阶段</option></select></label><label>目标考试年度<input aria-label="目标考试年度" type="number" min={2026} max={2040} required value={input.profile.targetYear} onChange={e=>profile({targetYear:Number(e.target.value)})}/></label></div>
      <div className="form-row"><label>目前基础（可跳过）<select value={input.setup.foundation} onChange={e=>setup({foundation:e.target.value as EnrollmentInput['setup']['foundation']})}><option value="unspecified">暂不填写</option><option value="new">刚开始接触</option><option value="some">有一些基础</option><option value="experienced">已有较多学习经验</option></select></label><label>当前状态（可跳过）<select value={input.setup.occupation} onChange={e=>setup({occupation:e.target.value as EnrollmentInput['setup']['occupation']})}><option value="unspecified">暂不填写</option><option value="working">在职</option><option value="student">在校</option><option value="other">其他</option></select></label></div>
      <details className="p2-optional"><summary>填写学习经历（可选）{input.setup.studiedSubjects.length||input.setup.passedSubjects.length?' · 已填写':''}</summary>
      <fieldset className="p2-choice"><legend>曾学习的科目（可跳过）</legend>{subjects.map(s=><label key={s.id}><input type="checkbox" checked={input.setup.studiedSubjects.includes(s.id)} onChange={()=>setup({studiedSubjects:toggle(input.setup.studiedSubjects,s.id)})}/>{s.short}</label>)}</fieldset>
      <fieldset className="p2-choice"><legend>已通过的科目和年份（可跳过）</legend>{subjects.map(s=>{const passed=input.setup.passedSubjects.find(p=>p.subject===s.id);return <div className="p2-passed" key={s.id}><label><input type="checkbox" checked={!!passed} onChange={e=>{const next=e.target.checked?[...input.setup.passedSubjects,{subject:s.id,year:input.profile.targetYear}]:input.setup.passedSubjects.filter(p=>p.subject!==s.id);const annual=input.setup.annualSubjects.filter(id=>!next.some(p=>p.subject===id));change({...input,profile:{...input.profile,subjects:annual.length?annual:input.profile.subjects},setup:{...input.setup,passedSubjects:next,annualSubjects:annual}});}}/>{s.short}</label>{passed&&<input type="number" aria-label={s.name+'通过年份'} min={2000} max={2040} value={passed.year} onChange={e=>setup({passedSubjects:input.setup.passedSubjects.map(p=>p.subject===s.id?{...p,year:Number(e.target.value)}:p)})}/>}</div>;})}<p>有效期与报考资格请向官方核对。</p></fieldset></details>
      <fieldset className="p2-choice"><legend>{input.profile.targetYear} 年准备报考{input.profile.stage==='professional'?'科目':'试卷'}</legend>{input.profile.stage==='professional'?subjects.map(s=><label key={s.id}><input type="checkbox" disabled={input.setup.passedSubjects.some(p=>p.subject===s.id)} checked={input.setup.annualSubjects.includes(s.id)} onChange={()=>annualSubjects(toggle(input.setup.annualSubjects,s.id))}/>{s.name}</label>):(['paper1','paper2'] as const).map((p,i)=><label key={p}><input type="checkbox" checked={input.setup.annualPapers.includes(p)} onChange={()=>setup({annualPapers:toggle(input.setup.annualPapers,p)})}/>综合试卷{ i===0?'一':'二'}</label>)}</fieldset>
      <div className="form-row"><label>希望几年完成<input type="number" min={1} max={10} value={input.setup.yearsToComplete} onChange={e=>setup({yearsToComplete:Number(e.target.value)})}/></label><label>自定考试日期（可不填）<input type="date" value={input.setup.examDate??''} onChange={e=>setup({examDate:e.target.value||undefined})}/></label></div>
      <div className="form-row"><label>工作日每天能学几分钟<input type="number" min={0} max={480} value={input.setup.weekdayMinutes} onChange={e=>{const n=Number(e.target.value);change({...input,profile:{...input.profile,dailyMinutes:Math.max(10,Math.round((5*n+2*input.setup.weekendMinutes)/7))},setup:{...input.setup,weekdayMinutes:n}});}}/></label><label>周末每天能学几分钟<input type="number" min={0} max={480} value={input.setup.weekendMinutes} onChange={e=>{const n=Number(e.target.value);change({...input,profile:{...input.profile,dailyMinutes:Math.max(10,Math.round((5*input.setup.weekdayMinutes+2*n)/7))},setup:{...input.setup,weekendMinutes:n}});}}/></label></div>
      <details className="p2-optional"><summary>设置不学习的日子（可选）{input.setup.unavailableWeekdays.length?` · 已选 ${input.setup.unavailableWeekdays.length} 天`:''}</summary>
      <fieldset className="p2-choice"><legend>不安排学习的星期</legend>{weekdays.map((name,day)=><label key={name}><input type="checkbox" checked={input.setup.unavailableWeekdays.includes(day)} onChange={()=>setup({unavailableWeekdays:toggle(input.setup.unavailableWeekdays,day)})}/>{name}</label>)}</fieldset></details>
      <div className="form-row"><label>从哪天开始<input type="date" value={input.startDate} required onChange={e=>change({...input,startDate:e.target.value})}/></label><label>安排几天<input type="number" min={1} max={7} value={input.days} onChange={e=>change({...input,days:Number(e.target.value)})}/></label></div>
      <div className="p2-actions"><button className="secondary" type="button" onClick={onClose}>稍后再说</button><button className="primary" type="submit">预览学习计划</button></div>
      {saved?.completed&&<div className="p2-reset">{!resetting?<button className="text-button" type="button" onClick={()=>setResetting(true)}>重新填写学习情况</button>:<><span>清空补充的学习情况，原有档案、计划和学习记录仍然保留。</span><button type="button" className="secondary" onClick={()=>setResetting(false)}>取消</button><button type="button" className="secondary" onClick={()=>void reset()}>确认重置</button></>}</div>}
    </fieldset></form> : <div className="p2-plan-preview"><h3>确认你的学习计划</h3><p>目标 {preview.input.profile.targetYear} · {preview.input.profile.stage==='professional'?'专业阶段':'综合阶段'} · {preview.input.startDate} 起 {preview.input.days} 天</p><ul className="p2-notices">{preview.notices.map(n=><li key={n}>{enrollmentNotice(n)}</li>)}</ul>{preview.items.length?<div className="p2-plan-list">{preview.items.map(item=><div key={item.dueDate+item.subject}><strong>{item.dueDate} · {item.title}</strong><span>{item.minutes} 分钟</span><p>{item.reason}</p></div>)}</div>:<div className="p2-empty"><strong>本次没有新增待办</strong><p>可能没有可用时间、已有同类任务，或超出自定考试日期。你仍可以保存档案。</p></div>}<div className="p2-actions"><button className="secondary" disabled={pending} onClick={()=>{setPreview(null);setError('');}}>返回修改</button><button className="primary" disabled={pending} onClick={()=>void confirm()}>{confirmAttempted?'重试确认':'确认并保存'}</button></div></div>}
  </section></div>;
}
