import {supportsTextConversation} from '../../shared/reasoning';
import {useEffect,useRef,useState} from 'react';
import {ArrowLeft,BookOpen,GraduationCap,MessageSquareText,Plus,RefreshCw,Send} from 'lucide-react';
import type {ClassroomLesson,ClassroomPreview,ClassroomStatus} from '../../shared/classroom';
import type {RetrievalEvidence,RetrievalResult} from '../../shared/ai-contracts';
import type {TeacherProfile} from '../../shared/teachers';
import {api,useWorkspace} from '../workspace';
import AiMentor from './AiMentor';
import TutorHistory from './TutorHistory';
import BookPdfCanvas from '../components/BookPdfCanvas';
import MemorySources from '../components/MemorySources';
import './classroom.css';

export default function Classroom(){
  const w=useWorkspace();
  const [legacy,setLegacy]=useState<'history'|'comparison'|null>(null),[status,setStatus]=useState<ClassroomStatus|null>(null),[lessons,setLessons]=useState<ClassroomLesson[]>([]),[lessonId,setLessonId]=useState<string|null>(null);
  const [teachers,setTeachers]=useState<TeacherProfile[]>([]),[teacherId,setTeacherId]=useState(''),[providerId,setProviderId]=useState('');
  const [question,setQuestion]=useState(''),[query,setQuery]=useState(''),[candidates,setCandidates]=useState<RetrievalEvidence[]>([]),[selected,setSelected]=useState<string[]>([]);
  const books=w.state.learningCore?.catalog.books??[],[bookId,setBookId]=useState(books[0]?.id??''),[chapterId,setChapterId]=useState(books[0]?.chapters[0]?.id??''),[kind,setKind]=useState<'answer'|'question'>('answer');
  const [preview,setPreview]=useState<ClassroomPreview|null>(null),[consent,setConsent]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [useMemory,setUseMemory]=useState(true),[sourceTarget,setSourceTarget]=useState<{lessonId:string;index:number}|null>(null),[targetReady,setTargetReady]=useState(false);
  const transcript=useRef<HTMLDivElement>(null),returnSequence=useRef(0),ownerVersion=useRef(0),refreshVersion=useRef(0);
  const [reference,setReference]=useState<{bookId:string;title:string;page:number;pages:number}|null>(null);
  const lesson=lessons.find(item=>item.id===lessonId),teacher=teachers.find(item=>item.id===teacherId);
  const publicKnowledge=lesson?.knowledge;
  const book=books.find(item=>item.id===(lesson?.course?.bookId??bookId)),chapter=book?.chapters.find(item=>item.id===(lesson?.course?.chapterId??chapterId));
  const providers=w.state.providers.filter(p=>p.enabled&&supportsTextConversation(p)&&['openai-chat','openai-responses'].includes(p.type));
  async function refresh(){const version=++refreshVersion.current;const [s,l,t]=await Promise.all([api<ClassroomStatus>('/classroom/status'),api<ClassroomLesson[]>('/classroom/lessons'),api<TeacherProfile[]>('/ai/teachers')]);if(version!==refreshVersion.current)return;setStatus(s);setLessons(l);setTeachers(t.filter(x=>x.enabled&&!x.archived));}
  useEffect(()=>{
    const reload=()=>{ownerVersion.current++;newLesson();setBusy(false);setLessons([]);void refresh().catch(e=>setError(e.message));};
    void refresh().catch(e=>setError(e.message));
    window.addEventListener('duli-account-changed',reload);
    return()=>{ownerVersion.current++;refreshVersion.current++;window.removeEventListener('duli-account-changed',reload);};
  },[]);
  useEffect(()=>{if(teachers.length&&!teachers.some(value=>value.id===teacherId))setTeacherId(teachers[0].id);},[teachers,teacherId]);
  useEffect(()=>{if(!providerId&&providers.length)setProviderId(providers[0].id);},[providerId,providers]);
  useEffect(()=>{if(!lesson||lesson.status!=='running')return;const timer=window.setInterval(()=>{void api<ClassroomLesson>(`/classroom/lessons/${lesson.id}`).then(value=>setLessons(old=>old.map(x=>x.id===value.id?value:x))).catch(e=>setError(e.message));},1200);return()=>window.clearInterval(timer);},[lesson?.id,lesson?.status]);
  useEffect(()=>{const entry=w.classroomReturn;if(!entry)return;
    const seq=++returnSequence.current,match=/^m:(\d+)$/.exec(entry.turnId??''),index=match?Number(match[1]):NaN;
    setLegacy(null);setLessonId(entry.id);setKind('question');setQuestion(entry.prompt);setCandidates([]);setSelected([]);setUseMemory(true);
    setPreview(null);setConsent(false);setReference(null);setError('');setTargetReady(false);
    setSourceTarget(Number.isSafeInteger(index)?{lessonId:entry.id,index}:null);
    w.setClassroomReturn(null);
    void refresh().then(()=>{if(seq===returnSequence.current)setTargetReady(true);}).catch(e=>{if(seq===returnSequence.current)setError(e.message);});
  },[w.classroomReturn]);
  useEffect(()=>{
    if(!sourceTarget||!targetReady||legacy||lesson?.id!==sourceTarget.lessonId)return;
    const message=lesson.messages[sourceTarget.index];
    if(!message||message.role!=='user'){setError('未找到该课堂的原始作答，请核对课程记录。');setSourceTarget(null);return;}
    const frame=requestAnimationFrame(()=>transcript.current?.querySelector<HTMLElement>(`[data-message-index="${sourceTarget.index}"]`)?.scrollIntoView({block:'center',behavior:'smooth'}));
    return()=>cancelAnimationFrame(frame);
  },[sourceTarget,targetReady,legacy,lesson?.id,lesson?.messages.length]);
  function invalidate(){setPreview(null);setConsent(false);}
  function newLesson(){returnSequence.current++;setSourceTarget(null);setLessonId(null);setKind('answer');setQuestion('');setCandidates([]);setSelected([]);setUseMemory(true);invalidate();setReference(null);setError('');}
  async function search(text=query){if(text.trim().length<2||!book||!chapter)return;setBusy(true);setError('');try{const result=await api<RetrievalResult>('/classroom/excerpts/search','POST',{query:text.trim(),bookId:book.id,chapterId:chapter.id});const matched=result.evidence.filter(e=>e.bookId===book.id&&e.pdfPage>=chapter.startPage&&e.pdfPage<=chapter.endPage);setCandidates(old=>[...new Map([...old,...matched].map(item=>[item.id,item])).values()]);invalidate();if(!matched.length)setError('本节没有找到匹配的摘录，可以换个词再查或核对原页范围。');}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  async function prepare(){
    if(publicKnowledge||!teacher||!providerId||!question.trim())return;
    const version=ownerVersion.current;
    setBusy(true);setError('');
    try{
      const source={...(lessonId?{lessonId}:{}),bookId:book?.id,chapterId:chapter?.id};
      const p=await api<ClassroomPreview>('/classroom/previews','POST',{...source,kind:lesson?.messages.length?kind:'lesson',question,providerId,teacherId:teacher.id,teacherRevision:teacher.revision,evidenceIds:selected,skipMemory:!useMemory});
      if(version!==ownerVersion.current)return;
      setPreview(p);setLessonId(p.lessonId);setConsent(false);await refresh();
    }catch(e){if(version===ownerVersion.current)setError((e as Error).message);}
    finally{if(version===ownerVersion.current)setBusy(false);}
  }
  async function start(){
    if(!preview||!consent)return;
    const version=ownerVersion.current;
    setBusy(true);setError('');
    try{
      const value=await api<ClassroomLesson>(`/classroom/previews/${preview.id}/start`,'POST',{confirmed:true});
      if(version!==ownerVersion.current)return;
      setLessons(old=>[value,...old.filter(x=>x.id!==value.id)]);setLessonId(value.id);
      setQuestion('');setCandidates([]);setSelected([]);setUseMemory(true);invalidate();
    }catch(e){if(version===ownerVersion.current)setError((e as Error).message);}
    finally{if(version===ownerVersion.current)setBusy(false);}
  }
  async function stop(){if(!lessonId)return;setBusy(true);try{const value=await api<ClassroomLesson>(`/classroom/lessons/${lessonId}/stop`,'POST',{});setLessons(old=>old.map(x=>x.id===value.id?value:x));}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  function chooseLesson(id:string){const item=lessons.find(l=>l.id===id);
    if(item?.instructor&&teachers.some(t=>t.id===item.instructor?.id))setTeacherId(item.instructor.id);
    if(item?.providerId&&providers.some(p=>p.id===item.providerId))setProviderId(item.providerId);
    returnSequence.current++;setSourceTarget(null);setLessonId(id);setKind('answer');setQuestion('');setCandidates([]);setSelected([]);setUseMemory(true);invalidate();setError('');}
  if(legacy)return <><div className="classroom-old"><button className="secondary" onClick={()=>setLegacy(null)}><ArrowLeft size={15}/>返回导师课堂</button><span>{legacy==='history'?'旧导师记录和原依据':'旧题按两个时点分别对照'}</span></div>{legacy==='history'?<TutorHistory/>:<AiMentor comparisonOnly/>}</>;
  return <div className="classroom-workspace">
    <header className="classroom-heading"><div><span className="classroom-kicker">DULI · DEEPTUTOR CLASSROOM</span><h1>导师课堂</h1><p>选择教材章节，老师带你讲解、检查并继续学习。</p></div><div className="classroom-header-actions"><button className="secondary" onClick={()=>setLegacy('comparison')}>旧题规则对照</button><button className="secondary" onClick={()=>setLegacy('history')}>旧导师历史</button></div></header>
    <div className="classroom-layout"><aside className="classroom-sidebar"><div className="classroom-side-title"><strong>我的课程</strong><button aria-label="新建课程" onClick={newLesson}><Plus size={17}/></button></div>{!lessons.length&&<p>还没有课程。提出一个想学的主题即可开始。</p>}{lessons.map(item=><button key={item.id} className={'classroom-lesson '+(item.id===lessonId?'selected':'')} onClick={()=>chooseLesson(item.id)}><BookOpen size={16}/><span><strong>{item.title}</strong><small>{item.status==='running'?'进行中':item.status==='unknown'?'结果待核对':item.status==='failed'?'未完成':item.status==='draft'?'草稿':'已保存'}</small></span></button>)}</aside>
    <main className="classroom-main"><div className="classroom-status"><span className={status?.available?'ready':''}>{status?.message??'正在检查本机课堂…'}</span><button onClick={()=>void refresh().catch(e=>setError(e.message))} aria-label="刷新课堂状态"><RefreshCw size={14}/></button></div>
      {status&&!status.available&&<div className="classroom-setup"><p>在 PowerShell 中运行以下命令准备本机课堂组件，完成后点击刷新：</p>{status.setupCommand?<input aria-label="课堂组件准备命令" readOnly value={status.setupCommand} onFocus={e=>e.currentTarget.select()}/>:<p>当前安装中缺少组件准备脚本，请检查独砺安装包。</p>}</div>}
      <div className="classroom-class-title"><span><GraduationCap size={22}/></span><div><h2>{lesson?.title??'开始一节新课'}</h2><p>课堂记录保存在本机。选择练习后可带着问题回到这里。</p></div></div>
      {!lesson?.course&&!publicKnowledge&&<div className="classroom-config"><label>选择教材<select value={book?.id??''} disabled={!!lessonId} onChange={e=>{const next=books.find(item=>item.id===e.target.value);setBookId(e.target.value);setChapterId(next?.chapters[0]?.id??'');setCandidates([]);setSelected([]);invalidate();}}>{books.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}</select></label><label>选择章节<select value={chapter?.id??''} disabled={!!lessonId} onChange={e=>{setChapterId(e.target.value);setCandidates([]);setSelected([]);invalidate();}}>{book?.chapters.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}</select></label></div>}
      {publicKnowledge&&<details className="classroom-sources" open={!lesson?.messages.length||undefined}>
        <summary>WeKnora 公共库摘录 · {publicKnowledge.sources.length} 条</summary>
        <p>{publicKnowledge.workspaceName} · 这节历史课程仅供查看，不能继续发送或新建相关练习。</p>
        {publicKnowledge.sources.map((source,index)=><article key={source.id}><strong>据 {index+1} · {source.title}</strong><p>{source.text}</p><small>片段 {source.fragmentId}</small></article>)}
      </details>}
      {lesson?.course&&<div className="classroom-course"><strong>{lesson.course.bookTitle} · {lesson.course.chapterTitle}</strong><span>PDF {lesson.course.startPage}—{lesson.course.endPage} 页</span><p>学习阶段：{({ready:'准备开课',explaining:'老师正在讲解', 'awaiting-answer':'等待随堂作答',reviewing:'老师正在讲评',unknown:'上次结果待核对'} as const)[lesson.course.phase]}</p><div className="classroom-steps"><span>1 学习目标</span><span>2 原文讲解</span><span>3 随堂检查</span></div><button className="text-button" onClick={()=>setReference({bookId:lesson.course!.bookId,title:lesson.course!.bookTitle,page:lesson.course!.startPage,pages:book?.pages??lesson.course!.endPage})}>打开本节原页</button></div>}
      {error&&<p className="classroom-error" role="alert">{error}</p>}{lesson?.error&&<p className="classroom-error" role="alert">{lesson.error}</p>}
      <div className="classroom-transcript" ref={transcript}>
        {!lesson?.messages.length&&<div className="classroom-empty"><MessageSquareText size={25}/><strong>{publicKnowledge?'历史课程尚无消息':'选择章节和原文后开始本节学习'}</strong><span>{publicKnowledge?'可查看这节课程保存的摘录。':'老师会先给目标，再讲原文，最后安排随堂检查。'}</span></div>}
        {lesson?.messages.map((m,i)=>{
          const targeted=sourceTarget?.lessonId===lesson.id&&sourceTarget.index===i;
          return <article key={i} data-message-index={i} className={'classroom-message '+m.role+(targeted?' classroom-message-target':'')}>
            <strong>{m.role==='assistant'?'导师':m.kind==='answer'?'我的随堂作答':'我'}</strong>{targeted&&<span className="classroom-source-target">已定位来源</span>}<p>{m.text}</p>
            {m.citations&&<small>{m.citations.unmatched?'本段含未能匹配原文的引述。':m.citations.evidenceIds.length?'标记的短引已与所选原文核对。':'本段未提供可逐字核对的短引。'}{m.citations.evidenceIds.map(id=>{const e=lesson.evidence.find(source=>source.id===id);return e&&<button className="text-button" key={id} onClick={()=>setReference({bookId:e.bookId,title:e.bookTitle,page:e.pdfPage,pages:books.find(b=>b.id===e.bookId)?.pages??e.pdfPage})}>{e.bookTitle} · PDF {e.pdfPage}</button>;})}</small>}
            {m.citations&&lesson.knowledge?.sources.filter(source=>m.citations!.evidenceIds.includes(source.id)).map(source=>
              <small key={source.id}>WeKnora · {source.title} · 片段 {source.fragmentId}</small>)}
            {m.role==='user'&&<MemorySources items={m.memories??[]} disabled={busy||lesson.status==='running'}/>}
            {m.sentText&&<details><summary>本轮发送的完整课堂内容</summary><pre>{m.sentText}</pre></details>}
            {m.role==='assistant'&&!publicKnowledge&&<button className="text-button" onClick={()=>w.openHarnessEntry({presetId:'question-analysis',classroomId:lesson.id,prompt:`围绕下面课堂内容出一道练习题，引导我作答并讲评：\n\n${m.text}`})}>去练习这一步</button>}
          </article>;
        })}
        {lesson?.status==='running'&&<p role="status">老师正在讲解，连接中断时会尝试恢复课堂进度… <button className="text-button" disabled={busy} onClick={()=>void stop()}>停止本轮</button></p>}
      </div>
      {lesson?.evidence.length? <details className="classroom-sources"><summary>本课程已选教材依据 · {lesson.evidence.length} 条</summary>{lesson.evidence.map(e=><article key={e.id}><strong>{e.bookTitle} · PDF 第 {e.pdfPage} 页</strong><p>{e.text}</p><button className="text-button" onClick={()=>setReference({bookId:e.bookId,title:e.bookTitle,page:e.pdfPage,pages:book?.pages??e.pdfPage})}>查看本机原页</button></article>)}</details>:null}
      {!publicKnowledge&&<><div className="classroom-config"><label>任课老师<select value={teacherId} disabled={busy||lesson?.status==='running'} onChange={e=>{setTeacherId(e.target.value);const selectedTeacher=teachers.find(t=>t.id===e.target.value);if(selectedTeacher?.providerId&&providers.some(p=>p.id===selectedTeacher.providerId))setProviderId(selectedTeacher.providerId);invalidate();}}>{teachers.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label><label>教学模型<select value={providerId} disabled={busy||lesson?.status==='running'} onChange={e=>{setProviderId(e.target.value);invalidate();}}>{!providers.length&&<option value="">请先配置兼容模型</option>}{providers.map(p=><option key={p.id} value={p.id}>{p.name} / {p.model}</option>)}</select></label></div>
      <details className="classroom-evidence" open={!lesson?.messages.length||undefined}><summary>选择本节教材摘录{!lesson?.messages.length?'（开课必选）':'（本轮可选）'}</summary><p>检索在本机进行；只有勾选并在发送前确认的摘录会进入课堂。章节页码可能为估计，请核对原页。</p><div className="classroom-search"><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="输入本节概念"/><button className="secondary" disabled={busy||query.trim().length<2||!chapter} onClick={()=>void search()}>搜索教材</button><button className="secondary" disabled={busy||!chapter} onClick={()=>{const text=chapter?.title??'';setQuery(text);void search(text);}}>查本节</button></div>{candidates.map(e=><article key={e.id}><label><input type="checkbox" checked={selected.includes(e.id)} disabled={!selected.includes(e.id)&&selected.length>=24} onChange={()=>{setSelected(v=>v.includes(e.id)?v.filter(x=>x!==e.id):[...v,e.id]);invalidate();}}/><strong>{e.bookTitle} · PDF 第 {e.pdfPage} 页</strong></label><p>{e.text}</p><button className="text-button" onClick={()=>setReference({bookId:e.bookId,title:e.bookTitle,page:e.pdfPage,pages:book?.pages??e.pdfPage})}>查看本机原页</button></article>)}</details>
      {!preview?<>
        {!!lesson?.messages.length&&<div className="classroom-round-kind"><label><input type="radio" name="classroom-kind" checked={kind==='answer'} onChange={()=>setKind('answer')}/>回答随堂检查</label><label><input type="radio" name="classroom-kind" checked={kind==='question'} onChange={()=>setKind('question')}/>追问老师</label></div>}
        <label className="classroom-use-memory"><input type="checkbox" checked={useMemory} disabled={busy||lesson?.status==='running'} onChange={e=>setUseMemory(e.target.checked)}/>本轮使用相关记忆</label>
        <div className="classroom-compose"><textarea value={question} onChange={e=>setQuestion(e.target.value)} placeholder={lesson?.messages.length?'写下你的作答或追问…':'告诉老师你的基础或想先学的内容…'} rows={3} aria-label="课堂问题"/><button className="primary" disabled={busy||lesson?.status==='running'||!question.trim()||!teacher||!providerId||!status?.available||(!lesson?.messages.length&&!selected.length)} onClick={()=>void prepare()}><Send size={15}/>检查发送内容</button></div>
      </>:<section className="classroom-review"><h3>确认本轮课堂</h3><p>将发送给 {preview.providerName} / {preview.providerModel}。继续课程时，上游还会使用该课程先前的对话和已确认摘录。</p>
        <MemorySources items={preview.memories??[]} disabled={busy}/>
        <details open><summary>本轮完整内容与选中摘录</summary><pre>{preview.prompt}</pre></details>{preview.history.length>0&&<details><summary>查看本课程此前发送的内容与回答</summary>{preview.history.map((m,i)=><pre key={i}>{m.sentText??m.text}</pre>)}</details>}
        <label><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/>我已核对本轮内容，同意发送给所选模型。</label><div><button className="secondary" disabled={busy} onClick={invalidate}>返回修改</button><button className="primary" disabled={busy||!consent} onClick={()=>void start()}>{busy?'正在连接…':'确认并开始上课'}</button></div></section>}</>}
    </main></div>{reference&&<div className="classroom-reader-backdrop" role="dialog" aria-modal="true" aria-label="教材原页"><div className="classroom-reader"><header><strong>{reference.title} · PDF 第 {reference.page} 页</strong><div><button className="secondary" disabled={reference.page<=1} onClick={()=>setReference({...reference,page:reference.page-1})}>上一页</button><button className="secondary" disabled={reference.page>=reference.pages} onClick={()=>setReference({...reference,page:reference.page+1})}>下一页</button><button className="secondary" onClick={()=>setReference(null)}>返回课堂</button></div></header><BookPdfCanvas url={'/api/learning/core/textbooks/'+encodeURIComponent(reference.bookId)+'/pdf'} page={reference.page} label={reference.title+' · PDF 第 '+reference.page+' 页'}/></div></div>}
  </div>;
}
