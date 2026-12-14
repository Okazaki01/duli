import TracePlayback from '../instrument/TracePlayback';
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { FileText, Search, X } from "lucide-react";
import type { HarnessHistory } from "../../shared/harness";
import { projectHarnessTrace, traceMatches, type TraceKind, type TraceRecord } from "../../shared/harness-trace";
import "./trace.css";

type Organize = "duration" | "turn" | "call";
type DetailTab = "概述" | "预览" | "原始内容" | "来源" | "参数" | "结果" | "Schema" | "用量" | "计时" | "原始记录";
type ListItem = { type: "heading"; id: string; label: string } | { type: "row"; row: TraceRecord };
const ROW_HEIGHT = 35;
const OVERSCAN = 12;
const kinds: Record<TraceKind, string> = { user: "用户", context: "上下文", model: "模型", thinking: "思考", assistant: "回答", tool: "工具", event: "事件" };
const statuses: Record<string, string> = { recorded: "已记录", starting: "正在启动", running: "运行中", "awaiting-confirmation": "等待确认", sending: "正在发送", stopping: "正在停止", "stop-unconfirmed": "停止尚未确认", succeeded: "已完成", cancelled: "已停止", failed: "失败", interrupted: "已中断", pending: "待确认", completed: "已完成", streaming: "接收中", requested: "请求中" };
const tabsFor = (kind: TraceKind): DetailTab[] => kind === "tool"
  ? ["概述", "参数", "结果", "Schema", "计时", "原始记录"]
  : kind === "model" ? ["概述", "用量", "计时", "来源", "原始记录"]
  : ["概述", "预览", "原始内容", "来源", "原始记录"];
const stateName = (value: string) => statuses[value] ?? value;
const timestamp = (value?: string) => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hour12: false }).format(new Date(value)) : "未记录";
const elapsed = (value?: number) => value === undefined ? "未记录" : value < 1000 ? `${value.toLocaleString("zh-CN")} 毫秒` : `${(value / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 3 })} 秒`;
const json = (value: unknown) => value === undefined || value === null ? "未记录" : JSON.stringify(value, null, 2) ?? "未记录";
const groupKey = (row: TraceRecord, mode: Organize) => mode === "turn" ? row.turnId : row.turnId + ":" + (row.stepId ?? "other");
const groupLabel = (row: TraceRecord, mode: Organize) => mode === "turn" ? `第 ${row.turn} 轮` : `第 ${row.turn} 轮 · ${row.stepId ? `模型调用 ${row.stepNumber ?? "未记录"}` : "输入与其他记录"}`;

function groupRows(rows: TraceRecord[], mode: Organize): ListItem[] {
  if (mode === "duration") return rows.map(row => ({ type: "row", row }));
  const groups = new Map<string, TraceRecord[]>();
  for (const row of rows) {
    const key = groupKey(row, mode);
    const group = groups.get(key);
    if (group) group.push(row); else groups.set(key, [row]);
  }
  const items: ListItem[] = [];
  for (const [key, group] of groups) {
    items.push({ type: "heading", id: key, label: groupLabel(group[0], mode) });
    for (const row of group) items.push({ type: "row", row });
  }
  return items;
}

type Mark = { row: TraceRecord; x: number; y: number; width: number };
const lane = (row: TraceRecord) => row.kind === "user" || row.kind === "context" ? 0 : row.kind === "tool" ? 2 : 1;
const markColor = (row: TraceRecord) => row.status === "failed" || row.status === "interrupted" ? "#d76d70" : row.kind === "user" ? "#80aee4" : row.kind === "tool" ? "#d5a35f" : row.kind === "context" ? "#82a8a1" : "#9daeb3";

function Timeline({ rows, mode, selectedId, onSelect, replay }: { replay:boolean; rows: TraceRecord[]; mode: Organize; selectedId: string | null; onSelect: (id: string) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cursor = useRef<HTMLSpanElement>(null);
  const marks = useRef<Mark[]>([]);
  const [hover, setHover] = useState<TraceRecord | null>(null);
  const timed = rows.filter(row => row.timestampQuality === "recorded" && row.at);
  const untimed = rows.length - timed.length;
  const timeBounds = timed.reduce((bounds, row) => {
    const at = Date.parse(row.at!);
    return { first: Math.min(bounds.first, at), end: Math.max(bounds.end, at + (row.durationMs ?? 0)) };
  }, { first: Infinity, end: -Infinity });
  const hasTimeScale = mode === "duration" && timed.length > 0 && timeBounds.end > timeBounds.first;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!width || !height) return;
      const scale = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.scale(scale, scale); ctx.clearRect(0, 0, width, height);
      for (let i = 0; i < 3; i++) { ctx.fillStyle = "#30393b"; ctx.fillRect(0, 11 + i * 16, width, 1); }
      const drawRows = hasTimeScale ? timed : rows;
      const left = 5, span = Math.max(1, width - 10);
      let first = 0, range = 1;
      if (hasTimeScale) {
        first = timeBounds.first;
        range = Math.max(1, timeBounds.end - first);
      }
      const groups = new Map<string, TraceRecord[]>();
      if (mode !== "duration") for (const row of drawRows) {
        const key = groupKey(row, mode), group = groups.get(key);
        if (group) group.push(row); else groups.set(key, [row]);
      }
      const groupIndexes = new Map([...groups.keys()].map((key, index) => [key, index]));
      const indexes = new Map<string, number>();
      marks.current = drawRows.map((row, index) => {
        let fraction = drawRows.length < 2 ? .5 : index / (drawRows.length - 1);
        if (hasTimeScale) fraction = (Date.parse(row.at!) - first) / range;
        else if (mode !== "duration") {
          const key = groupKey(row, mode), current = indexes.get(key) ?? 0;
          indexes.set(key, current + 1);
          fraction = ((groupIndexes.get(key) ?? 0) + (current + 1) / ((groups.get(key)?.length ?? 0) + 1)) / Math.max(1, groups.size);
        }
        const x = left + fraction * span, y = 11 + lane(row) * 16;
        const barWidth = hasTimeScale && row.durationMs !== undefined && row.durationMs > 0 ? row.durationMs / range * span : 0;
        ctx.fillStyle = markColor(row);
        if (barWidth > 1) ctx.fillRect(x, y - 3, barWidth, 6);
        else { ctx.beginPath(); ctx.arc(x, y, 2.5, 0, Math.PI * 2); ctx.fill(); }
        if (row.id === selectedId) { ctx.strokeStyle = "#e3edeb"; ctx.lineWidth = 1; ctx.strokeRect(x - 3, y - 5, Math.max(barWidth + 6, 7), 10); }
        return { row, x, y, width: barWidth };
      });
    };
    draw();
    const observer = new ResizeObserver(draw); observer.observe(canvas);
    return () => observer.disconnect();
  }, [rows, mode, selectedId, hasTimeScale]);

  const hit = (event: MouseEvent<HTMLCanvasElement>) => {
    const box = event.currentTarget.getBoundingClientRect(), x = event.clientX - box.left, y = event.clientY - box.top;
    let nearest: Mark | undefined, distance = 9;
    for (const mark of marks.current) {
      const dx = x < mark.x ? mark.x - x : x > mark.x + mark.width ? x - mark.x - mark.width : 0;
      const d = Math.hypot(dx, y - mark.y);
      if (d < distance) { nearest = mark; distance = d; }
    }
    return nearest?.row ?? null;
  };
  return <><div className="trace-timeline">
    <div className="trace-lanes" aria-hidden="true"><span>输入</span><span>模型</span><span>工具</span></div>
    <div className="live-trace-scale"><canvas ref={canvasRef} className="trace-canvas" role="img" aria-label="输入、模型和工具的轨迹概览；可在下方记录列表使用键盘选择记录" onMouseMove={e => setHover(hit(e))} onMouseLeave={() => setHover(null)} onClick={e => { const row = hit(e); if (row) onSelect(row.id); }} /><div className="live-trace-track" aria-hidden="true"><span ref={cursor} hidden/></div></div>
    <span className="trace-timeline-note">{hover ? `${kinds[hover.kind]} · ${hover.title}` : mode !== "duration" ? "按记录顺序排列" : hasTimeScale ? `按已记录时间排列${untimed ? ` · ${untimed} 条缺少准确时间，见列表` : ""}` : "无可比较的时间范围，按顺序显示"}</span>
  </div>{hasTimeScale&&replay&&<TracePlayback rows={rows} first={timeBounds.first} end={timeBounds.end} selected={selectedId} onSelect={onSelect} cursor={cursor}/>}</>;
}

function Fields({ children }: { children: React.ReactNode }) { return <dl className="trace-fields">{children}</dl>; }
function Field({ label, children }: { label: string; children: React.ReactNode }) { return <><dt>{label}</dt><dd>{children}</dd></>; }
function Content({ text }: { text?: string }) { return <pre className="trace-content">{text || "未记录"}</pre>; }
function Preview({text}:{text:string}) {
  const inline=(value:string)=>value.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part,i)=>part.startsWith('**')&&part.endsWith('**')?<strong key={i}>{part.slice(2,-2)}</strong>:part.startsWith('`')&&part.endsWith('`')?<code key={i}>{part.slice(1,-1)}</code>:part);
  const blocks:React.ReactNode[]=[];let code:string[]|null=null,language='';
  for(const [i,line] of (text||'未记录内容').split('\n').entries()){
    if(line.startsWith('```')){if(code){blocks.push(<div className="trace-code-preview" key={i}><small>{language||'代码'}</small><pre><code>{code.join('\n')}</code></pre></div>);code=null;}else{code=[];language=line.slice(3).trim().slice(0,40);}continue;}
    if(code){code.push(line);continue;}const heading=/^#{1,4}\s+(.+)$/.exec(line);
    blocks.push(heading?<h3 key={i}>{inline(heading[1])}</h3>:<p key={i}>{line?inline(line):'\u00a0'}</p>);
  }
  if(code)blocks.push(<div className="trace-code-preview" key="partial-code"><small>{language||'代码'}</small><pre><code>{code.join('\n')}</code></pre></div>);
  return <div className="trace-preview">{blocks}</div>;
}

function Inspector({ row, hiddenByFilter, onSelect, onClose, onOpenCandidate }: { row: TraceRecord; hiddenByFilter: boolean; onSelect: (id: string) => void; onClose: () => void; onOpenCandidate: (id: string) => void }) {
  const [current, setCurrent] = useState<DetailTab>("概述");
  const tabs = tabsFor(row.kind), tab = tabs.includes(current) ? current : "概述";
  const related = [...row.related];
  const inputId = row.turnId + ":input";
  if (row.id !== inputId && !related.some(item => item.id === inputId)) related.push({ id: inputId, label: "本轮输入" });
  const relatedLinks = related.length ? <div className="trace-related">{related.map(item => <button key={item.id} onClick={() => onSelect(item.id)}>{item.label} →</button>)}</div> : <span>无关联记录</span>;
  const timing = <Fields><Field label="开始时间">{row.timestampQuality === "recorded" ? timestamp(row.at) : row.timestampQuality === "ordering-only" ? "未记录（仅有排序参考）" : "未记录"}</Field><Field label="结束时间">{timestamp(row.endedAt)}</Field><Field label="耗时">{elapsed(row.durationMs)}</Field>{row.kind === "model" && <Field label="首次输出">{elapsed(row.firstOutputMs)}</Field>}</Fields>;
  return <aside className="trace-inspector" aria-label="轨迹详情" onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
    <div className="trace-inspector-head"><div><span className={"trace-kind trace-kind-" + row.kind}>{kinds[row.kind]}</span><strong>{row.title}</strong><small>第 {row.turn} 轮{row.stepNumber !== undefined ? ` · 第 ${row.stepNumber} 步` : ""}</small></div><button className="trace-close" aria-label="关闭轨迹详情" onClick={onClose}><X size={16} /></button></div>
    {hiddenByFilter && <p className="trace-filter-note">所选记录不在当前筛选结果中，详情仍保留。</p>}
    <div className="trace-detail-tabs" role="tablist" aria-label="轨迹详情类别" onKeyDown={e => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault(); const index = tabs.indexOf(tab), next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (index + (e.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
      setCurrent(tabs[next]); e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
    }}>{tabs.map((item, index) => <button key={item} id={`trace-detail-tab-${index}`} role="tab" aria-selected={tab === item} aria-controls="trace-detail-panel" tabIndex={tab === item ? 0 : -1} onClick={() => setCurrent(item)}>{item}</button>)}</div>
    <div className="trace-detail-body" id="trace-detail-panel" role="tabpanel" aria-labelledby={`trace-detail-tab-${tabs.indexOf(tab)}`} tabIndex={0}>
      {tab === "概述" && <><Fields><Field label="记录状态">{stateName(row.status)}</Field><Field label="整轮状态">{stateName(row.turnStatus)}</Field><Field label="来源">{row.source || "未记录"}</Field><Field label="时间">{row.timestampQuality === "recorded" ? timestamp(row.at) : "未记录"}</Field><Field label="耗时">{elapsed(row.durationMs)}</Field><Field label="关联">{relatedLinks}</Field></Fields>{row.text && <><h3>内容摘要</h3><Content text={row.text} /></>}{row.candidateId && <button className="trace-candidate" onClick={() => onOpenCandidate(row.candidateId!)}><FileText size={14} />查看待确认文稿</button>}</>}
      {tab === "预览" && <Preview text={row.text} />}
      {tab === "原始内容" && <Content text={row.text} />}
      {tab === "来源" && <><Fields><Field label="记录来源">{row.source || "未记录"}</Field><Field label="轮次">第 {row.turn} 轮</Field><Field label="记录 ID">{row.id}</Field><Field label="调用 ID">{row.stepId ?? "未记录"}</Field><Field label="关联">{relatedLinks}</Field></Fields></>}
      {tab === "参数" && <Content text={row.argumentsJson} />}
      {tab === "结果" && <><Content text={row.resultJson} />{row.candidateId && <button className="trace-candidate" onClick={() => onOpenCandidate(row.candidateId!)}><FileText size={14} />查看待确认文稿</button>}</>}
      {tab === "Schema" && <Content text={row.schema ? json(row.schema) : undefined} />}
      {tab === "计时" && timing}
      {tab === "用量" && <Fields><Field label="输入 token">{row.usage?.inputTokens?.toLocaleString("zh-CN") ?? "未记录"}</Field><Field label="输出 token">{row.usage?.outputTokens?.toLocaleString("zh-CN") ?? "未记录"}</Field><Field label="合计 token">{row.usage?.totalTokens?.toLocaleString("zh-CN") ?? "未记录"}</Field><Field label="用量核对状态">{row.budgetStatus ?? "未记录"}</Field></Fields>}
      {tab === "原始记录" && <><p className="trace-detail-hint">当前轨迹进度记录中的原始记录；不包含历史模型外发正文。</p><Content text={json(row.raw)} /></>}
    </div>
  </aside>;
}

export default function TracePanel({ turns, loading, visible, onOpenCandidate }: { turns: HarnessHistory[]; loading: boolean; visible: boolean; onOpenCandidate: (id: string) => void }) {
  const [mode, setMode] = useState<Organize>("duration");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<TraceKind | "all">("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0), [height, setHeight] = useState(350);
  const listRef = useRef<HTMLDivElement>(null), follow = useRef(true);
  const records = useMemo(() => projectHarnessTrace(turns), [turns]);
  const filtered = useMemo(() => records.filter(row => (kind === "all" || row.kind === kind) && (!query.trim() || traceMatches(row, query))), [records, kind, query]);
  const items = useMemo(() => groupRows(filtered, mode), [filtered, mode]);
  const orderedRows = useMemo(() => items.flatMap(item => item.type === "row" ? [item.row] : []), [items]);
  const selected = records.find(row => row.id === selectedId);
  const hiddenByFilter = Boolean(selected && !filtered.some(row => row.id === selected.id));
  const virtual = items.length > 100;
  const start = virtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN) : 0;
  const end = virtual ? Math.min(items.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN) : items.length;

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !visible) return;
    const measure = () => setHeight(list.clientHeight || 350);
    measure(); const observer = new ResizeObserver(measure); observer.observe(list);
    return () => observer.disconnect();
  }, [visible]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (visible && list && follow.current) { list.scrollTop = list.scrollHeight; setScrollTop(list.scrollTop); }
  }, [items.length, visible]);

  function resetScroll() {
    follow.current = false; setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }
  function selectRecord(id:string){
    setSelectedId(id);follow.current=false;
    const index=items.findIndex(item=>item.type==='row'&&item.row.id===id),list=listRef.current;
    if(index<0||!list)return;const top=index*ROW_HEIGHT,bottom=top+ROW_HEIGHT;
    if(top<list.scrollTop)list.scrollTop=top;else if(bottom>list.scrollTop+list.clientHeight)list.scrollTop=bottom-list.clientHeight;
    setScrollTop(list.scrollTop);
  }
  function closeDetail() {
    const id = selectedId;
    setSelectedId(null);
    window.requestAnimationFrame(() => {
      const list = listRef.current;
      const row = list && [...list.querySelectorAll<HTMLButtonElement>("[data-trace-id]")].find(button => button.dataset.traceId === id);
      (row ?? list)?.focus({ preventScroll: true });
    });
  }
  function selectWithKeyboard(event: KeyboardEvent<HTMLButtonElement>, row: TraceRecord) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const index = orderedRows.findIndex(item => item.id === row.id), next = orderedRows[index + (event.key === "ArrowUp" ? -1 : 1)];
    if (!next) return;
    setSelectedId(next.id); follow.current = false;
    const itemIndex = items.findIndex(item => item.type === "row" && item.row.id === next.id), list = listRef.current;
    if (list && itemIndex >= 0) {
      const top = itemIndex * ROW_HEIGHT, bottom = top + ROW_HEIGHT;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      setScrollTop(list.scrollTop);
      window.requestAnimationFrame(() => [...list.querySelectorAll<HTMLButtonElement>("[data-trace-id]")].find(button => button.dataset.traceId === next.id)?.focus({ preventScroll: true }));
    }
  }
  return <section className="trace-panel" aria-label="会话轨迹" onKeyDown={e => { if (e.key === "Escape" && selectedId) { e.stopPropagation(); closeDetail(); } }}>
    <div className="trace-toolbar"><div className="trace-organize" aria-label="轨迹组织方式">{([["duration", "时长"], ["turn", "轮次"], ["call", "调用"]] as const).map(([value, label]) => <button key={value} aria-pressed={mode === value} onClick={() => { setMode(value); resetScroll(); }}>{label}</button>)}</div>
      <div className="trace-filters"><label className="trace-search"><Search size={14} /><span className="sr-only">搜索轨迹</span><input value={query} placeholder="搜索轨迹" onChange={e => { setQuery(e.target.value); resetScroll(); }} /></label><label><span className="sr-only">记录类型</span><select aria-label="记录类型" value={kind} onChange={e => { setKind(e.target.value as TraceKind | "all"); resetScroll(); }}><option value="all">全部类型</option>{Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label></div>
    </div>
    <Timeline replay={visible&&turns.length>0&&turns.every(turn=>turn.stopConfirmed)} rows={filtered} mode={mode} selectedId={selectedId} onSelect={selectRecord} />
    <div className="trace-body"><div className="trace-list-column"><div className="trace-list-caption"><span>记录</span><span>{filtered.length} / {records.length}</span></div>
      <div className="trace-list" ref={listRef} tabIndex={0} aria-label="轨迹记录列表" onScroll={e => { const list = e.currentTarget; setScrollTop(list.scrollTop); follow.current = !selectedId && list.scrollHeight - list.scrollTop - list.clientHeight < 45; }}>
        {!items.length ? <div className="trace-empty">{loading ? "正在读取轨迹…" : records.length ? "没有匹配的轨迹记录。" : "本会话还没有轨迹记录。"}</div> : <div className="trace-list-space" style={{ height: items.length * ROW_HEIGHT }}>{items.slice(start, end).map((item, offset) => item.type === "heading"
          ? <div className="trace-group" key={"group:" + item.id} style={{ top: (start + offset) * ROW_HEIGHT }}>{item.label}</div>
          : <button key={item.row.id} data-trace-id={item.row.id} aria-pressed={selectedId === item.row.id} className={"trace-row " + (selectedId === item.row.id ? "is-selected " : "") + (item.row.status === "failed" || item.row.status === "interrupted" ? "is-error" : "")} style={{ top: (start + offset) * ROW_HEIGHT }} onClick={() => selectRecord(item.row.id)} onKeyDown={e => selectWithKeyboard(e, item.row)}><span className={"trace-kind trace-kind-" + item.row.kind}>{kinds[item.row.kind]}</span><strong>{item.row.title}</strong><span className="trace-row-text">{item.row.text || stateName(item.row.status)}</span><time>{item.row.timestampQuality === "recorded" && item.row.at ? new Date(item.row.at).toLocaleTimeString("zh-CN", { hour12: false }) : "未记录"}</time></button>)}</div>}
      </div>
    </div>{selected && <Inspector row={selected} hiddenByFilter={hiddenByFilter} onSelect={selectRecord} onClose={closeDetail} onOpenCandidate={onOpenCandidate} />}{selectedId && !selected && <div className="trace-missing" role="status">选中的记录暂时不可用。<button onClick={closeDetail}>关闭</button></div>}</div>
  </section>;
}
