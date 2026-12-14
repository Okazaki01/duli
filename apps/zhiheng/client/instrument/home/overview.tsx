import MasteryDeck from "./MasteryDeck";
import { useEffect, useRef, useState } from "react";
import {date, api, subjectName, useWorkspace} from '../../workspace';
import PlanBuilder from '../../components/PlanBuilder';
import LearningPortrait from '../../components/LearningPortrait';
import type {MasteryReport} from './mastery-data';
import { useMotionEnabled } from "../motion";
import { FolioArt } from "./FolioArt";
import { drawPointer } from "./dial-light";
import { useDialRotor } from "./dial-rotor";
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Check,
  PenLine,
  Sparkles,
  ListChecks,
  RotateCcw,
} from "lucide-react";

type Subject = {
  id: string;
  name: string;
  percent: number;
  completed: number;
  total: number;
};
export type OverviewProps = {books:Subject[];report:MasteryReport;read:(id:string)=>void;openResume:()=>void;
  resume:{name:string;chapter:string;detail:string;progress:string;fraction:number;action:string};
};

const subjects = ["会计", "审计", "财管", "税法", "经济法", "战略"];
const angles = subjects.map((_, index) => -Math.PI / 2 + (index * Math.PI) / 3);
const circle = 2 * Math.PI;

function drawDial(
  ctx: CanvasRenderingContext2D,
  size: number,
  books: Subject[],
  selected: number | null,
) {
  const r = size * 0.43;
  ctx.translate(size / 2, size / 2);
  function ring(
    radius: number,
    ink: string | CanvasGradient,
    thickness = 1,
    from = 0,
    to = circle,
  ) {
    ctx.beginPath();
    ctx.arc(0, 0, radius * r, from, to);
    ctx.strokeStyle = ink;
    ctx.lineWidth = thickness;
    ctx.stroke();
  }
  function disc(radius: number, ink: string | CanvasGradient, sides?: number) {
    ctx.beginPath();
    if (sides) {
      for (let i = 0; i < sides; i++) {
        const a = ((i + 0.5) * circle) / sides;
        ctx.lineTo(Math.cos(a) * r * radius, Math.sin(a) * r * radius);
      }
      ctx.closePath();
    } else ctx.arc(0, 0, radius * r, 0, circle);
    ctx.fillStyle = ink;
    ctx.fill();
  }
  const metal = ctx.createConicGradient(Math.PI / 10, 0, 0);
  metal.addColorStop(0, "#191b23");
  metal.addColorStop(0.1, "#48515a");
  metal.addColorStop(0.22, "#1c1e27");
  metal.addColorStop(0.39, "#27262c");
  metal.addColorStop(0.54, "#714638");
  metal.addColorStop(0.63, "#2b2c32");
  metal.addColorStop(0.78, "#62666a");
  metal.addColorStop(0.91, "#34343a");
  metal.addColorStop(1, "#191b23");
  ctx.shadowColor = "#000";
  ctx.shadowOffsetY = 11;
  ctx.shadowBlur = 22;
  disc(1.05, metal, 24);
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  disc(0.988, "#111318", 24);
  ring(0.976, "#808286");
  ring(0.961, "#050608", 2);
  ring(0.945, metal, r * 0.028);
  const face = ctx.createRadialGradient(-r * 0.36, -r * 0.72, 0, 0, 0, r);
  face.addColorStop(0, "#414751");
  face.addColorStop(0.62, "#222630");
  face.addColorStop(1, "#15191f");
  disc(0.924, face);
  for (let i = 0; i < 120; i++) {
    const a = (circle * i) / 120;
    const major = i % 5 === 0;
    const inner = major ? 0.873 : 0.899;
    ctx.beginPath();
    ctx.strokeStyle = major ? "#b3adb0" : "#6a707a";
    ctx.lineWidth = major ? 1.2 : 0.62;
    ctx.moveTo(Math.cos(a) * r * inner, Math.sin(a) * r * inner);
    ctx.lineTo(Math.cos(a) * r * 0.922, Math.sin(a) * r * 0.922);
    ctx.stroke();
  }
  ring(0.849, "#06080b", 3);
  ring(0.835, "#7b7580");
  ring(0.785, "#0d1016", r * 0.048);
  ring(0.745, "#484c56");
  angles.forEach((angle, index) => {
    const start = angle - Math.PI / 6 + 0.047;
    const end = angle + Math.PI / 6 - 0.047;
    const value = books[index].percent / 100;
    const active = selected === index || (selected === null && index === 0);
    ring(0.779, "#32343c", r * 0.033, start, end);
    if (value > 0) {
      ctx.shadowBlur = active ? 11 : 3;
      ctx.shadowColor = "#ff744c";
      ring(
        0.779,
        active ? "#ff9a6a" : "#b86650",
        r * 0.032,
        start,
        start + (end - start) * value,
      );
      ctx.shadowBlur = 0;
    }
  });
  const inner = ctx.createRadialGradient(0, r * 0.2, 0, 0, 0, r * 0.67);
  inner.addColorStop(0, "#090c10");
  inner.addColorStop(0.72, "#111720");
  inner.addColorStop(1, "#2b3037");
  disc(0.724, metal);
  disc(0.698, inner);
  ring(0.695, "#737682");
  ring(0.676, "#121720", 2);
  ctx.setLineDash([1.5, 4]);
  ring(0.631, "#646a73");
  ctx.setLineDash([]);
  ring(0.55, "#2b333c");
  for (let i = 0; i < 10; i++)
    ring(0.989 + i * 0.004, i % 2 ? "#c3b6a817" : "#080b102b", 0.65);
  ring(0.977, "#c8e4e5a3", 1.25, Math.PI * 1.13, Math.PI * 1.55);
  ring(0.977, "#ffad80b0", 1.15, 0.1, 0.72);
  ring(0.512, "#96755c70", 0.7);
  for (let i = 0; i < 6; i++) {
    const a = angles[i] + Math.PI / 6;
    ctx.save();
    ctx.rotate(a);
    ctx.translate(r * 0.938, 0);
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.014, 0, circle);
    ctx.fillStyle = "#0b0e12";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.0155, 0.6, 3.5);
    ctx.strokeStyle = "#85888d";
    ctx.lineWidth = 0.75;
    ctx.stroke();
    ctx.restore();
  }
  ctx.strokeStyle = "#29333c";
  ctx.lineWidth = 0.8;
  for (let i = 0; i < angles.length; i++) {
    const angle = angles[i];
    ctx.beginPath();
    ctx.moveTo(Math.cos(angle) * r * 0.55, Math.sin(angle) * r * 0.55);
    ctx.lineTo(Math.cos(angle) * r * 0.694, Math.sin(angle) * r * 0.694);
    ctx.stroke();
  }
}

function SubjectMap({
  books,
  read,
  onSweep,
}: Pick<OverviewProps, "books" | "read"> & { onSweep: () => void }) {
  const workspace=useWorkspace();
  const [selected, setSelected] = useState<number | null>(null);
  const [replay, setReplay] = useState(0);
  const moving = useMotionEnabled();
  const lastAction = useRef("");
  const handAngle = useRef<number | null>(null);
  const plot = useRef<HTMLCanvasElement>(null);
  const plotArea = useRef<HTMLDivElement>(null);
  const rotor = useRef<HTMLDivElement>(null);
  const rotorControl = useDialRotor(plotArea, rotor);
  const active = selected === null ? null : books[selected];
  useEffect(() => {
    const canvas = plot.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const action = `${selected ?? "all"}/${replay}`;
    const animate = moving && lastAction.current !== action;
    const sameSelection =
      lastAction.current.split("/")[0] === String(selected ?? "all");
    lastAction.current = action;
    const target = angles[selected ?? 0];
    const sweep = handAngle.current === null || (sameSelection && animate);
    const from = sweep ? target - circle * 0.76 : (handAngle.current ?? target);
    const distance = sweep
      ? circle * 0.76
      : Math.atan2(Math.sin(target - from), Math.cos(target - from));
    const began = performance.now();
    const duration = Math.abs(distance) > Math.PI ? 1480 : 890;
    const base = document.createElement("canvas");
    let frame = 0,
      size = 0,
      factor = 1;
    function paint(now: number) {
      if (!ctx || !canvas || !size) return;
      const t = animate
        ? Math.min(1, Math.max(0, (now - began) / duration))
        : 1;
      const ease = 1 - Math.pow(1 - t, 3);
      handAngle.current = t === 1 ? target : from + distance * ease;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(base, 0, 0);
      ctx.setTransform(factor, 0, 0, factor, 0, 0);
      drawPointer(
        ctx,
        size,
        handAngle.current,
        t,
        Math.sign(distance) || 1,
        selected === null && t === 1,
      );
      if (t < 1) frame = requestAnimationFrame(paint);
    }
    const render = () => {
      if (
        !canvas.clientWidth ||
        (size === canvas.clientWidth &&
          factor === Math.min(window.devicePixelRatio || 1, 2))
      )
        return;
      cancelAnimationFrame(frame);
      size = canvas.clientWidth;
      factor = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(size * factor);
      canvas.height = canvas.width;
      base.width = canvas.width;
      base.height = canvas.height;
      const baseCtx = base.getContext("2d");
      if (!baseCtx) return;
      baseCtx.setTransform(factor, 0, 0, factor, 0, 0);
      drawDial(baseCtx, size, books, selected);
      paint(performance.now());
    };
    render();
    const observer = new ResizeObserver(render);
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [books, selected, moving, replay]);
  return (
    <section
      className="subject-map"
      aria-labelledby="subject-map-heading"
      onPointerDown={rotorControl.onTouchStart}
      onPointerMove={rotorControl.onTouchMove}
      onPointerUp={rotorControl.onTouchEnd}
      onPointerCancel={rotorControl.onTouchEnd}
    >
      <header className="map-header">
        <div>
          <Activity size={16} />
          <div className="processor-title">
            <h2 id="subject-map-heading">中央处理器</h2>
            <span>六科学习进度</span>
          </div>
        </div>
        <div className="dial-actions">
          <button
            type="button"
            className="icon dial-replay"
            aria-label="重播仪表动效"
            title={moving ? "重播仪表动效" : "静态模式"}
            disabled={!moving}
            onClick={() => {
              setReplay((value) => value + 1);
              onSweep();
            }}
          >
            <RotateCcw size={14} />
          </button>
          <button className="text-button" onClick={() => workspace.go("analytics")}>
            学习统计
            <ArrowUpRight size={14} />
          </button>
        </div>
      </header>
      <div
        className="subject-plot"
        ref={plotArea}
        tabIndex={0}
        role="group"
        aria-label={
          moving
            ? "科目进度仪表，方向键调节转速，空格停止"
            : "科目进度仪表，动效已关闭"
        }
        onKeyDown={rotorControl.onRotorKey}
      >
        <canvas ref={plot} aria-hidden="true" />
        <div ref={rotor} className="dial-rotor" aria-hidden="true" />
        <div className="plot-center" aria-live="polite">
          <span>{active?.name ?? "已读章节"}</span>
          <strong key={active?.name ?? "all"}>
            {active ? active.completed : books.reduce((total,item)=>total+item.completed,0)}
          </strong>
          <small>
            {active ? (active.total ? `共 ${active.total} 章` : '暂无章节目录') : `共 ${books.reduce((total,item)=>total+item.total,0)} 章`}
          </small>
          {active && (
            <button
              className="dial-open-reader"
              onClick={() => read(active.id)}
            >
              打开教材 <ArrowUpRight size={11} />
            </button>
          )}
        </div>
        {books.map((book, index) => (
          <button
            key={book.name}
            className="plot-station"
            aria-label={`选择${book.name}，已阅读 ${book.completed}/${book.total} 章`}
            aria-pressed={selected === index}
            style={{
              left: `${50 + 38 * Math.cos(angles[index])}%`,
              top: `${50 + 38 * Math.sin(angles[index])}%`,
            }}
            onClick={() => {
              setSelected(selected === index ? null : index);
              onSweep();
            }}
          >
            <span>{subjects[index]}</span>
            <strong>{book.percent}%</strong>
          </button>
        ))}
      </div>
    </section>
  );
}

function offsetDay(day:string,offset:number){
  const value=new Date(day+'T12:00:00Z');value.setUTCDate(value.getUTCDate()+offset);return value.toISOString().slice(0,10);
}

function HomeUtilities(){
  const workspace=useWorkspace(),hub=workspace.state.studyHub;
  const [panel,setPanel]=useState<'mentor'|'cards'|'progress'|null>(null);
  return <section className="home-utilities" aria-label="学习工具">
    <header><h2>学习工具</h2><div className="home-util-tabs" role="group" aria-label="学习工具分类">
      {([{id:'mentor',label:'学习问答'},{id:'cards',label:'知识卡与复盘'},{id:'progress',label:'学习画像'}] as const).map(item=><button key={item.id} aria-pressed={panel===item.id} onClick={()=>setPanel(panel===item.id?null:item.id)}>{item.label}</button>)}
    </div></header>
    {panel==='mentor'&&<div className="home-tool-panel">
      <div className="home-tool-title"><Sparkles size={18}/><strong>学习问答</strong><button className="home-link" onClick={()=>workspace.go('mentor')}>打开导师课堂 <ArrowUpRight size={14}/></button></div>
      <form className="home-mentor-form" onSubmit={e=>{e.preventDefault();if(workspace.prompt.trim()&&workspace.openHarnessEntry({presetId:'study-qa',prompt:workspace.prompt}))workspace.setPrompt('');}}>
        <textarea aria-label="首页学习问题" placeholder="写下问题，带到 Harness 继续…" value={workspace.prompt} onChange={e=>workspace.setPrompt(e.target.value)} rows={3}/>
        <button type="submit" aria-label="带到学习问答" title="带到学习问答" disabled={!workspace.prompt.trim()}><ArrowUpRight size={15}/></button>
      </form>
    </div>}
    {panel==='cards'&&<div className="home-tool-panel home-recommendations"><div className="home-tool-title"><BookOpen size={17}/><strong>知识卡与复盘</strong><button className="home-link" onClick={()=>workspace.go('learn')}>打开知识地图 <ArrowUpRight size={14}/></button></div>
      {hub?.recommendations.length?hub.recommendations.slice(0,3).map(item=><button key={item.id} onClick={()=>void workspace.openLesson(item.lessonId)}><span><strong>{item.title}</strong><small>{item.reason}</small></span><ArrowUpRight size={15}/></button>):<p className="home-muted">当前阶段暂无知识卡推荐。</p>}
    </div>}
    {panel==='progress'&&<div className="home-tool-panel"><LearningPortrait/><button className="home-link" onClick={()=>workspace.go('analytics')}>查看完整学习分析 <ArrowUpRight size={14}/></button></div>}
  </section>;
}

export function Overview({books,report,read,openResume,resume}:OverviewProps) {
  const workspace=useWorkspace(),state=workspace.state;
  const today=date(),[week,setWeek]=useState(today),[selectedDay,setSelectedDay]=useState(today),[pulse,setPulse]=useState(0);
  const motion=useMotionEnabled(),days=Array.from({length:7},(_,index)=>offsetDay(week,index));
  const tasks=state.tasks.filter(task=>task.dueDate===selectedDay);
  const accountWeb=state.runtime?.mode==='account-web';
  const completed=books.reduce((sum,item)=>sum+item.completed,0),total=books.reduce((sum,item)=>sum+item.total,0);
  const due=state.learningCore?.statistics.dueReviews??workspace.wrong.length;
  return <div className="study-desk page home instrument-home">
    <header className="overview-heading"><div><div className="target-line"><span className="status-dot"/>{state.profile.displayName}的个人学习空间 · {state.profile.stage==='professional'?'专业阶段':'综合阶段'} · 目标 {state.profile.targetYear}</div><h1>学习首页</h1></div>
      <div className="overview-date"><button className="rank-jump" onClick={()=>document.querySelector('.mastery-deck')?.scrollIntoView({block:'start',behavior:motion?'smooth':'auto'})}>掌握评级 <ArrowRight size={13}/></button><CalendarDays size={16}/><time dateTime={today}>{new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'long',timeZone:'Asia/Shanghai'}).format(new Date())}</time><button className="home-link home-goals" onClick={()=>workspace.setSettings(true)}><PenLine size={14}/>学习目标</button></div>
    </header>
    <div className="instrument-desk">
      <section className="resume-brief" aria-label="继续学习" data-reflect=""><FolioArt pulse={pulse}/><header><span><BookOpen size={16}/>{resume.action==='继续阅读'?'继续上次阅读':'学习起点'}</span></header>
        <div className="resume-content"><div className="resume-chapter"><span>{resume.name}</span></div><h2>{resume.chapter}</h2><p>{resume.detail}</p><button className="btn signal" disabled={workspace.workspaceBusy} onClick={openResume}>{resume.action}<ArrowUpRight size={17}/></button></div>
        <div className="resume-gauge" aria-label={`阅读进度 ${resume.progress}`}><div><span>阅读进度</span><strong>{resume.progress}</strong></div><div className="gauge-ticks" aria-hidden="true">{Array.from({length:32},(_,index)=><i key={index} className={index/32<resume.fraction?'filled':''}/>)}</div></div>
      </section>
      <SubjectMap books={books} read={read} onSweep={()=>setPulse(value=>value+1)}/>
      <section className="schedule-board" aria-labelledby="schedule-heading"><header><div><h2 id="schedule-heading">学习日程</h2><span>{selectedDay} · {tasks.length} 项</span></div><button className="icon" aria-label="打开学习计划" onClick={()=>workspace.go('plan')}><ArrowUpRight size={16}/></button></header>
        <div className="home-week-control"><button aria-label="上一周" onClick={()=>setWeek(offsetDay(week,-7))}><ChevronLeft size={15}/></button><div className="home-week">{days.map(day=><button key={day} aria-label={`查看 ${day} 计划`} aria-pressed={day===selectedDay} onClick={()=>setSelectedDay(day)}><small>{new Intl.DateTimeFormat('zh-CN',{weekday:'short',timeZone:'Asia/Shanghai'}).format(new Date(day+'T12:00:00Z')).replace('周','')}</small><strong>{day.slice(-2)}</strong><i className={state.tasks.some(task=>task.dueDate===day)?'has-tasks':''}/></button>)}</div><button aria-label="下一周" onClick={()=>setWeek(offsetDay(week,7))}><ChevronRight size={15}/></button></div>
        <div className="schedule-line">{tasks.length?tasks.map(task=><article className={`home-task ${task.done?'done':''}`} key={task.id}><button className="home-task-check" disabled={workspace.workspaceBusy} aria-label={`${task.done?'取消完成':'完成'} ${task.title}`} onClick={()=>void workspace.action(()=>api('/tasks/'+task.id,'PATCH',{done:!task.done}))}>{task.done&&<Check size={13}/>}</button><div><strong>{task.title}</strong><small>{subjectName(task.subject)} · {task.minutes} 分钟</small></div></article>):<div className="home-empty"><p>{selectedDay===today?'今天还没有安排学习任务。':'这一天还没有学习任务。'}</p><button className="home-link" onClick={()=>workspace.go('plan')}>打开学习计划 <ArrowRight size={14}/></button></div>}</div>
        <div className="home-schedule-foot"><span>计划 {tasks.reduce((sum,task)=>sum+task.minutes,0)} 分钟</span><PlanBuilder compact/></div>
      </section>
    </div>
    <section className="home-band" aria-label="学习概况" data-reflect="">
      <button onClick={()=>workspace.go('study')}><BookOpen size={18}/><div><span>已读章节</span><strong>{completed}<small> / {total} 章</small></strong></div><ArrowUpRight size={15}/></button>
      <button onClick={()=>workspace.go('review')}><ListChecks size={18}/><div><span>到期复习</span><strong>{due}<small> 题</small></strong></div><ArrowUpRight size={15}/></button>
      <button onClick={()=>workspace.go('library')}><PenLine size={18}/><div><span>个人笔记</span><strong>{state.notes.length}<small> 篇</small></strong></div><ArrowUpRight size={15}/></button>
    </section>
    {!accountWeb&&state.p2&&!state.p2.setup.completed&&<button className="home-enrollment" onClick={()=>workspace.setSettings(true)}>完善备考档案，生成适合自己的阶段计划 <ArrowRight size={14}/></button>}
    <MasteryDeck report={report} onPractice={()=>workspace.go('practice')}/>
    {!accountWeb&&<HomeUtilities/>}
  </div>;
}

