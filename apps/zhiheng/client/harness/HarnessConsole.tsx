import MemorySources from '../components/MemorySources';
import type {PresetLibrary} from '../../shared/agent-presets';
import sixSubjectIcon from '../../assets/duli-six.svg';
import {MotionControl} from '../instrument/motion';
import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, ArchiveRestore, ArrowUp, AtSign, BookOpen, Bot, ChevronDown, CircleStop, Cpu, FileText, Folder, FolderPlus, Layers, Menu, MessageSquarePlus, MoreHorizontal, Plus, RotateCw, Search, Settings2, Wrench, X, MessageSquare, Activity, ArrowUpRight, Sparkles, SlidersHorizontal, Check, Terminal } from "lucide-react";
import type { HarnessActivity, HarnessCandidate, HarnessComponent, HarnessConversation, HarnessHistory, HarnessInput, HarnessPreview, HarnessProject, HarnessSession, HarnessStatus, HarnessStep } from "../../shared/harness";
import { engineOf, type HarnessEngine } from "../../shared/harness";
import type { ReadScope } from "../../shared/local-tools";
import type { SkillOption } from "../../shared/extensions";
import type { ComposerReference, ProjectLocation } from "../../shared/composer";
import {groupProviders,providerSupportsHarness} from '../../shared/model-suppliers';
import {planUsageUrl} from '../../shared/chatgpt-plan';
import { api, ApiError, useWorkspace, type AssistantHarnessTask, type HarnessEntry, type Page } from "../workspace";
import { navigation } from '../navigation';
import ReasoningControl, { reasoningDescription } from "../components/ReasoningControl";
import {requiresOpenAiResponsesForTools,requiresOpenAiToolReasoningOff,usesOpenAiResponsesForTools,validateReasoning} from '../../shared/reasoning';
import TracePanel from "./TracePanel";
import ToolDirectory from "./ToolDirectory";
import HarnessLog from "./HarnessLog";
import {harnessErrorText} from '../friendly-errors';
import ComposerInput, { type ComposerMarker } from "./ComposerInput";
import "./harness.css";
import "../extensions/extensions.css";
import "./console-design.css";

type Mode = HarnessInput["mode"];
type BookId = ReadScope["bookId"];
type Workspace = { projects: HarnessProject[]; conversations: HarnessConversation[]; candidates: Omit<HarnessCandidate, "content">[]; legacySessions: HarnessSession[]; extensions?: { id: string; version: string; name: string; source: string; license: string; tools: string[]; permissions: string[]; sha256: string; installed: boolean }[] };
type Detail = { conversation: HarnessConversation; turns: HarnessHistory[] };
type Dialog =
  | { kind: "settings" }
  | { kind:"assistant"; task:AssistantHarnessTask; prompt:string; engine:HarnessEngine; projectId:string; conversationId:string; providerId:string; acceptUnknownPricing:boolean; reasoningOff:boolean; recovery?: AssistantStart }
  | { kind: "project"; id?: string; value: string; operationId?: string; workspaceMode?: 'default' | 'custom'; workspacePath?: string; location?: ProjectLocation; locationError?: string; locationLoading?: boolean; pickerBusy?: boolean }
  | { kind: "conversation"; value: string; mode: Mode; engine: HarnessEngine; projectId: string; memoryText?:string }
  | { kind: "rename"; conversation: HarnessConversation; value: string }
  | { kind: "move"; conversation: HarnessConversation; projectId: string }
  | { kind: "candidate"; candidate: HarnessCandidate };
const dialogDescriptions: Record<Dialog['kind'], string> = {
  settings: '调整模型、工具和本轮使用的资料范围。',
  assistant: '核对任务与执行位置，准备后查看实际发送内容。',
  project: '用项目组织对话，并连接电脑上的工作文件夹。',
  conversation: '选择执行器和所属项目，开始一段独立对话。',
  rename: '为这段对话取一个容易找到的名称。',
  move: '选择项目，对话会使用对应的工作文件夹。',
  candidate: '阅读完整文稿，核对后可下载保存。',
};
const books: Record<BookId, string> = { accounting: "会计", audit: "审计", finance: "财务成本管理", strategy: "公司战略与风险管理", law: "经济法", tax: "税法" };
const statusNames: Record<HarnessStatus, string> = { starting: "正在启动", running: "运行中", "awaiting-confirmation": "等待确认", sending: "正在发送", stopping: "正在停止", "stop-unconfirmed": "停止尚未确认", succeeded: "已完成", cancelled: "已停止", failed: "失败", interrupted: "已中断" };
const activityNames: Record<HarnessActivity["status"], string> = { streaming: "接收中 · 草稿", requested: "请求中 · 草稿", running: "执行中", completed: "已完成", failed: "失败", interrupted: "已中断" };
const active = (session: HarnessSession) => !session.stopConfirmed || ["starting", "running", "awaiting-confirmation", "sending", "stopping", "stop-unconfirmed"].includes(session.status);
const status = (session: HarnessSession) => !session.stopConfirmed && ["succeeded", "cancelled", "failed", "interrupted"].includes(session.status) ? "停止尚未确认" : statusNames[session.status];
const modeName = (mode: Mode) => mode === "live" ? "使用 AI 模型" : "本机演练";
const engineName = (engine: HarnessEngine) => engine === "openhands" ? "OpenHands" : "DSH";
const date = (value?: string) => value && !Number.isNaN(Date.parse(value)) ? new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(value)) : "—";
const stepKey = (step: HarnessStep) => JSON.stringify([step.id, step.requestHash, step.bodyJson, step.estimatedInputTokens, step.maxOutputTokens, step.estimatedCostMicros, step.providerName, step.model]);
type ComposerDraft = { prompt: string; markers: ComposerMarker[]; skillIds: string[]; references: ComposerReference[]; duliTools: boolean };
type AssistantStart = {taskId:string;conversationId:string;previewId:string;payloadHash:string;operationId:string;sessionId?:string;engine?:HarnessEngine;projectId?:string;existingId?:string};
const assistantStorageKey = (id:string) => 'duli.assistant.harness.'+id;
function readAssistantStart(id:string):AssistantStart|undefined {
  try {
    const value=JSON.parse(sessionStorage.getItem(assistantStorageKey(id))??'null');
    return value && value.taskId===id && typeof value.conversationId==='string' && typeof value.previewId==='string'
      && typeof value.payloadHash==='string' && typeof value.operationId==='string' ? value : undefined;
  } catch { return undefined; }
}
function saveAssistantStart(value:AssistantStart) {
  try { sessionStorage.setItem(assistantStorageKey(value.taskId),JSON.stringify(value)); } catch { /* The current window still retains the operation in memory. */ }
}
function assistantEvent(taskId:string,phase:string,info:Record<string,unknown>={}) {
  window.dispatchEvent(new CustomEvent('duli:assistant-harness',{detail:{taskId,phase,...info}}));
}
const referenceKey = (reference: ComposerReference) => JSON.stringify(reference);

async function pageApi<T>(path: string, token: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/harness" + path, { method, headers: { "X-Duli-Harness-Page": token, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(data?.message ?? "操作失败", response.status, data?.error);
  if (data === null) throw Error("服务返回的数据无法读取，请重新查询。");
  return data as T;
}
function stopOnExit(id: string) {
  void fetch("/api/harness/sessions/" + encodeURIComponent(id) + "/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", keepalive: true }).catch(() => {});
}
function StepActivity({ item, turn, openCandidate }: { item: HarnessActivity; turn: HarnessHistory; openCandidate: (id: string) => void }) {
  const label = item.status === "completed" && !(turn.status === "succeeded" && turn.stopConfirmed) ? "步骤已完成 · 本轮未完成" : activityNames[item.status];
  if (item.kind === "assistant") return <section className="hc-answer"><div className="hc-answer-head"><span className="hc-bot-icon"><Bot size={15} /></span><strong>{turn.mode === "live" ? "模型回答" : "演练说明"}</strong><small>{label}</small></div><div className="hc-prose">{item.text || "正在接收正文…"}</div>{item.error && <p className="hc-warning">{harnessErrorText(item.error)}</p>}</section>;
  if (item.kind === "thinking") return <details className="hc-activity hc-thinking"><summary><span>思考过程</span><small>{label}</small><ChevronDown size={14} /></summary><div className="hc-prose">{item.text || "正在接收思考内容…"}</div>{item.error && <p className="hc-warning">{harnessErrorText(item.error)}</p>}</details>;
  return <details className="hc-activity hc-tool"><summary><span className="hc-tool-symbol"><Wrench size={14} /></span><span>工具 · {item.toolName || "正在接收调用"}</span><small>{label}</small><ChevronDown size={14} /></summary>
    {!item.argumentsJson && item.status === "requested" && <div className="hc-tool-part"><span>正在接收参数…</span></div>}
    {item.argumentsJson && <div className="hc-tool-part"><span>参数{item.status === "requested" ? " · 未完成" : ""}</span><pre>{item.argumentsJson}</pre></div>}
    {item.resultJson && <div className="hc-tool-part"><span>结果摘要</span><pre>{item.resultJson}</pre></div>}
    {item.error && <p className="hc-warning">{harnessErrorText(item.error)}</p>}
    {item.candidateId && <button className="hc-link" onClick={() => openCandidate(item.candidateId!)}><FileText size={14} />查看待确认文稿</button>}
  </details>;
}
function Turn({ turn, openCandidate,openLog }: { turn: HarnessHistory; openCandidate: (id: string) => void;openLog:()=>void }) {
  const w=useWorkspace();
  const evidence=new Map<string,{bookId:string;bookTitle:string;pdfPage:number;year:number}>();
  for(const tool of turn.activity??[])if(tool.kind==='tool'&&tool.toolName==='duli_textbook_search'&&tool.status==='completed'&&tool.resultJson){
    try{
      for(const e of JSON.parse(tool.resultJson).evidence)if(Object.hasOwn(books,e.bookId)&&Number.isInteger(e.pdfPage)&&e.pdfPage>0)
        evidence.set(e.bookId+'/'+e.pdfPage,e);
    }catch{/* Older records may only contain a tool summary. */}
  }
  const entries = turn.activity ?? [], lastAnswer = entries.filter(a => a.kind === "assistant" && a.text).at(-1)?.text;
  return <section className="hc-turn" data-execution-id={turn.id} tabIndex={-1}>
    <div className="hc-user-line"><div className="hc-user-message"><div className="hc-user-label"><span>你</span><time>{date(turn.createdAt)}</time></div><div className="hc-user-bubble">{turn.prompt}</div></div></div>
    <div className="hc-turn-meta"><span>{engineName(engineOf(turn))}</span>{turn.presetName&&<span>{turn.presetName} · v{turn.presetRevision}</span>}{turn.model && <span>{turn.model}</span>}<span className={'hc-turn-status '+(turn.status==='succeeded'&&turn.stopConfirmed?'is-complete':'')}>{status(turn)}</span></div>
    {turn.mode === "local-rehearsal" && <p className="hc-rehearsal-label">本机试运行 · 固定模拟模型响应</p>}
    {entries.map(item => <StepActivity key={item.id} item={item} turn={turn} openCandidate={openCandidate} />)}
    {turn.result && turn.result.trim() !== lastAnswer?.trim() && turn.status === "succeeded" && turn.stopConfirmed && <section className="hc-answer"><div className="hc-answer-head"><span className="hc-bot-icon"><Bot size={15} /></span><strong>{turn.mode === "live" ? "最终结果" : "演练结果"}</strong><small>已记录</small></div><div className="hc-prose">{turn.result}</div></section>}
    {!!turn.memorySources?.length && <MemorySources items={turn.memorySources} disabled={active(turn)}/>}
    {evidence.size>0&&<div className="hc-turn-meta"><span>本轮查到的原页</span>{[...evidence.values()].map(e=><button key={e.bookId+e.pdfPage} className="hc-link" onClick={()=>w.openTextbookReference({bookId:e.bookId,page:e.pdfPage})}>{e.bookTitle} · {e.year} · PDF {e.pdfPage}</button>)}</div>}
    {!entries.length && !turn.result && active(turn) && <p className="hc-run-state">{turn.message}</p>}
    {turn.error && <p className="hc-warning hc-turn-error">{harnessErrorText(turn.error)} <button className="hc-link" onClick={openLog}>查看日志</button></p>}
  </section>;
}

export default function HarnessConsole({entry,consumeEntry}:{entry?:HarnessEntry|null;consumeEntry?:()=>void}={}) {
  const w = useWorkspace();
  const [workflowBack,setWorkflowBack]=useState<{conversationId:string;workflowId:string;runId:string}|null>(null);
  const [assistantLink,setAssistantLink]=useState<{taskId:string;origin:string;conversationId:string;sessionId?:string}|null>(null);
  const assistantRef=useRef(assistantLink);
  assistantRef.current=assistantLink;
  const [assistantPreview,setAssistantPreview]=useState<HarnessPreview|null>(null);
  const assistantPhase=useRef('');
  const assistantPreparing=useRef(false);
  const allProviders = w.state.providers.filter(p => p.enabled && providerSupportsHarness(p,'dsh'));
  const targetYear = w.state.profile.targetYear, catalog = w.state.learningCore?.catalog.books ?? [];
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [workspaceError, setWorkspaceError] = useState("");
  const [sessions, setSessions] = useState<HarnessSession[] | null>(null);
  const [stateError, setStateError] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [legacy, setLegacy] = useState<HarnessHistory | null>(null);
  const [targetExecutionId, setTargetExecutionId] = useState<string | null>(null), [targetError, setTargetError] = useState("");
  const [historyLoading, setHistoryLoading] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [viewTab, setViewTab] = useState<"conversation" | "trace" | "tools" | "logs">("conversation");
  const selectionSeq = useRef(0);
  const [mode, setMode] = useState<Mode>("live");
  const [presetLibrary,setPresetLibrary]=useState<PresetLibrary|null>(null);
  const [studyQuestion,setStudyQuestion]=useState<HarnessEntry['studyQuestion']>();
  const [classroomDraft,setClassroomDraft]=useState<{id:string;question:string}|null>(null);
  const [draftPreset,setDraftPreset]=useState('');
  const [sharing,setSharing]=useState<{id:string;binding:string;enabled:boolean}|null>(null);
  const [recallBusy,setRecallBusy]=useState(false);
  const recallLock=useRef(false);
  const [presetBusy,setPresetBusy]=useState(false);
  const [newEngine, setNewEngine] = useState<HarnessEngine>("dsh");
  const [providerId, setProviderId] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState<string | undefined>();
  const [acceptUnknownPricing, setAcceptUnknownPricing] = useState(false);
  const [candidateExtension, setCandidateExtension] = useState(false);
  const [duliTools, setDuliTools] = useState(true);
  const [skillIds, setSkillIds] = useState<string[]>([]);
  const skillIdsRef = useRef<string[]>([]), skillSequence = useRef(0);
  const [skillLoading, setSkillLoading] = useState(false), [skillError, setSkillError] = useState("");
  const [skillRefresh, setSkillRefresh] = useState(0);
  const [maxOutputTokens, setMaxOutputTokens] = useState<number | null>(null);
  const [omitOutputLimit,setOmitOutputLimit]=useState(false);
  const [query, setQuery] = useState("");
  const [scopes, setScopes] = useState<ReadScope[]>([{ bookId: "accounting", fromPage: 1, toPage: 1 }]);
  const [allowReferenceYear, setAllowReferenceYear] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [markers, setMarkers] = useState<ComposerMarker[]>([]);
  const [references, setReferences] = useState<ComposerReference[]>([]);
  const drafts = useRef(new Map<string, ComposerDraft>());
  const [defaultWorkspacePath, setDefaultWorkspacePath] = useState("");
  const [component, setComponent] = useState<HarnessComponent | null>(null);
  const [componentFor, setComponentFor] = useState<HarnessEngine | null>(null);
  const [componentSelectionFor, setComponentSelectionFor] = useState<string | null>(null);
  const componentSeq = useRef(0);
  const [componentError, setComponentError] = useState("");
  const [installing, setInstalling] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [preview, setPreview] = useState<HarnessPreview | null>(null);
  const [previewConsent, setPreviewConsent] = useState(false);
  const prepareLock=useRef(false);
  const [preparing, setPreparing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createUncertain, setCreateUncertain] = useState(false);
  const createAttempt = useRef<{ previewId: string; operationId: string } | null>(null);
  const creatingRef = useRef(false);
  const generation = useRef(0);
  const owned = useRef<{ id: string; token: string } | null>(null);
  const [ownedId, setOwnedId] = useState("");
  const [session, setSession] = useState<HarnessSession | null>(null);
  const sessionRef = useRef<HarnessSession | null>(null);
  const activePrompt = useRef("");
  const sessionSeq = useRef(0), appliedSeq = useRef(0);
  const mounted = useRef(false), heartbeatLock = useRef(false), stopRequestedRef = useRef(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [stoppingId, setStoppingId] = useState("");
  const [sessionError, setSessionError] = useState("");
  const [streamError, setStreamError] = useState("");
  const [streamVersion, setStreamVersion] = useState(0);
  const [focused, setFocused] = useState(() => document.visibilityState === "visible" && document.hasFocus());
  const [now, setNow] = useState(Date.now());
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmUncertain, setConfirmUncertain] = useState(false);
  const confirmLock = useRef(false);
  const confirmAttempt = useRef<{ key: string; operationId: string; stepId: string; requestHash: string } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const listRef = useRef<HTMLDivElement>(null), nearBottom = useRef(true);
  const dialogRef = useRef<HTMLElement>(null);
  const currentStep = session?.steps.findLast(step => step.status === "pending");
  const reviewKey = currentStep ? stepKey(currentStep) : "";
  const currentOpen = Boolean(session && active(session));
  const otherOpen = sessions?.some(item => active(item) && item.id !== session?.id) ?? false;
  const canReview = Boolean(session?.mode === "live" && session.status === "awaiting-confirmation" && session.currentPage && currentStep?.bodyJson && !sessionError && !stopRequested && !session.stopConfirmed && focused && Date.parse(currentStep.expiresAt) > now);
  const listed = workspace?.conversations.find(c => c.id === selectedId);
  const selected = detail?.conversation.id === selectedId && (!listed || detail.conversation.revision > listed.revision) ? detail.conversation : listed;
  const legacyLocked=!!(selected&&!selected.preset&&detail?.conversation.id===selected.id&&detail.turns.length);
  const lockedPreset=selected?.preset;
  const activePresetId=lockedPreset?.id??(legacyLocked?'legacy-standard':selected?.presetChoice||draftPreset||presetLibrary?.defaultId||'');
  const currentEngine = selected ? engineOf(selected) : legacy ? engineOf(legacy) : selectedId && preview?.input.conversationId === selectedId ? engineOf(preview.input) : newEngine;
  const providers=allProviders.filter(provider=>providerSupportsHarness(provider,currentEngine));
  const providerGroups=groupProviders(providers),providerIds=providers.map(provider=>provider.id).join('|');
  const selectedProvider=providers.find(provider=>provider.id===providerId);
  useEffect(()=>{
    let alive=true;setSharing(null);
    if(providerId)void api<{binding:string;enabled:boolean}>('/harness/memory-sharing/'+providerId).then(v=>{if(alive)setSharing({id:providerId,...v});}).catch(e=>{if(alive)setError(e.message);});
    return ()=>{alive=false;};
  },[providerId,dialog?.kind]);
  async function changeSharing(id:string,binding:string,enabled:boolean){
    const v=await api<{binding:string;enabled:boolean}>('/harness/memory-sharing/'+id,'PUT',{binding,enabled});setSharing({id,...v});
  }

  const componentSelection = selectedId ?? (legacy ? "legacy:" + legacy.id : "new");
  const componentTarget = useRef({ id: componentSelection, engine: currentEngine });
  componentTarget.current = { id: componentSelection, engine: currentEngine };
  const currentComponent = componentFor === currentEngine && componentSelectionFor === componentSelection ? component : null;
  const currentComponentError = componentFor === currentEngine && componentSelectionFor === componentSelection ? componentError : "";
  const selectedActive = Boolean(session && selectedId && session.conversationId === selectedId);
  const catalogSessionId = selectedActive && session && active(session) ? session.id : legacy?.id;
  const catalogMode = selected?.mode ?? legacy?.mode ?? mode;
  const catalogPending = Boolean(selectedId && !selected) || (historyLoading && !selectedId && !legacy);
  const catalogKey = JSON.stringify([activePresetId,currentEngine, catalogMode, selectedId, legacy?.id, catalogSessionId, candidateExtension, duliTools, catalogPending]);
  const totalPages = scopes.reduce((sum, scope) => sum + Math.max(0, scope.toPage - scope.fromPage + 1), 0);

  function changed() {
    generation.current++; setPreview(null); setPreviewConsent(false); createAttempt.current = null; setError(""); setNotice("");
  }
  function updateSkillIds(ids: string[]) { skillIdsRef.current = ids; setSkillIds(ids); }
  function rememberDraft(id: string) {
    drafts.current.set(id, { prompt, markers, skillIds: skillIdsRef.current, references, duliTools });
  }
  function changeComposer(next: string, nextMarkers: ComposerMarker[]) {
    const oldSkills = new Set(markers.flatMap(marker => marker.kind === 'skill' ? [marker.skillId] : []));
    const newSkills = new Set(nextMarkers.flatMap(marker => marker.kind === 'skill' ? [marker.skillId] : []));
    const nextSkills = [...new Set([...skillIdsRef.current.filter(id => !oldSkills.has(id) || newSkills.has(id)), ...newSkills])];
    const oldReferences = new Set(markers.flatMap(marker => marker.kind === 'resource' ? [referenceKey(marker.reference)] : []));
    const newReferences = nextMarkers.flatMap(marker => marker.kind === 'resource' ? [marker.reference] : []);
    const newReferenceKeys = new Set(newReferences.map(referenceKey));
    const retained = references.filter(reference => !oldReferences.has(referenceKey(reference)) || newReferenceKeys.has(referenceKey(reference)));
    const nextReferences = [...new Map([...retained, ...newReferences].map(reference => [referenceKey(reference), reference])).values()];
    if (nextSkills.length && nextSkills.join('|') !== skillIdsRef.current.join('|')) setSkillRefresh(value => value + 1);
    changed(); setPrompt(next); setMarkers(nextMarkers); updateSkillIds(nextSkills); setReferences(nextReferences);
    drafts.current.set(selectedId ?? "", { prompt: next, markers: nextMarkers, skillIds: nextSkills, references: nextReferences, duliTools });
  }
  function resetSkills(ids: string[] = []) {
    skillSequence.current++; updateSkillIds(ids); setSkillError("");
    setSkillRefresh(value => value + 1);
  }
  async function refreshSkills(engine: HarnessEngine) {
    const sequence = ++skillSequence.current;
    setSkillLoading(true); setSkillError("");
    try {
      const result = await api<{ skills: SkillOption[] }>("/extensions/skills?engine=" + engine, "GET", undefined, AbortSignal.timeout(10000));
      if (!mounted.current || sequence !== skillSequence.current) return;
      const valid = new Set(result.skills.map(item => item.id));
      const retained = skillIdsRef.current.filter(id => valid.has(id));
      if (retained.length !== skillIdsRef.current.length) {
        changed(); updateSkillIds(retained); setMarkers(current => current.filter(marker => marker.kind !== 'skill' || retained.includes(marker.skillId)));
        setNotice("部分技能已停用或不再适用于当前环境，已移除并清除旧预览。");
      }
    } catch (e) {
      if (mounted.current && sequence === skillSequence.current) setSkillError("读取技能失败：" + (e as Error).message);
    } finally { if (mounted.current && sequence === skillSequence.current) setSkillLoading(false); }
  }
  async function refreshWorkspace() {
    try { const data = await api<Workspace>("/harness/workspace", "GET", undefined, AbortSignal.timeout(8000)); if (mounted.current) { setWorkspace(data); setWorkspaceError(""); } }
    catch (e) { if (mounted.current) setWorkspaceError((e as Error).message); }
  }
  async function refreshState() {
    try { const data = await api<{ sessions: HarnessSession[] }>("/harness/state", "GET", undefined, AbortSignal.timeout(8000)); if (mounted.current) { setSessions(data.sessions); setStateError(""); } }
    catch (e) { if (mounted.current) setStateError((e as Error).message); }
  }
  async function refreshComponent(engine = currentEngine) {
    const target = componentTarget.current;
    if (engine !== target.engine || engine !== 'dsh') return;
    const sequence = ++componentSeq.current;
    const current = () => mounted.current && sequence === componentSeq.current && componentTarget.current.id === target.id && componentTarget.current.engine === target.engine;
    try { const data = await api<HarnessComponent>("/harness/component?engine=" + engine + (selectedRef.current?'&conversationId='+encodeURIComponent(selectedRef.current):''), "GET", undefined, AbortSignal.timeout(8000)); if (current()) { setComponent(data); setComponentFor(engine); setComponentSelectionFor(target.id); setComponentError(""); } }
    catch (e) { if (current()) { setComponentFor(engine); setComponentSelectionFor(target.id); setComponentError((e as Error).message); } }
  }
  async function loadConversation(id: string, show = true, executionId?: string) {
    if (show) setHistoryLoading(true);
    try {
      const data = await api<Detail>("/harness/conversations/" + encodeURIComponent(id), "GET", undefined, AbortSignal.timeout(8000));
      if (data.conversation.id !== id) throw Error("返回的会话与指定会话不匹配。");
      if (mounted.current && selectedRef.current === id) { setDetail(data); setMode(data.conversation.mode); setError(""); if (executionId) setTargetError(data.turns.some(turn => turn.id === executionId) ? "" : `会话中没有指定执行记录 ${executionId}，请返回审查中心刷新。`); }
    } catch (e) { if (mounted.current && selectedRef.current === id) { if (executionId) setTargetError("无法定位指定执行记录：" + (e as Error).message); else setError((e as Error).message); } }
    finally { if (mounted.current && selectedRef.current === id) setHistoryLoading(false); }
  }
  function applySession(value: HarnessSession, sequence: number) {
    if (!mounted.current || sequence < appliedSeq.current || value.id !== owned.current?.id) return;
    const wasOpen = sessionRef.current && active(sessionRef.current);
    appliedSeq.current = sequence; sessionRef.current = value; setSession(value);
    const task=assistantRef.current;
    if(task && value.id===task.sessionId){
      const phase=value.status==='awaiting-confirmation'?'awaiting-confirmation':value.status==='sending'?'sending'
        :value.status==='succeeded'&&value.stopConfirmed?'succeeded'
        :value.status==='failed'&&value.stopConfirmed?'failed'
        :value.status==='interrupted'&&value.stopConfirmed?'interrupted'
        :value.status==='cancelled'&&value.stopConfirmed?'cancelled':'starting';
      const stamp=JSON.stringify([phase,value.status,value.stopConfirmed,value.result,value.error]);
      if(stamp!==assistantPhase.current){
        assistantPhase.current=stamp;
        assistantEvent(task.taskId,phase,{conversationId:task.conversationId,sessionId:value.id,status:value.status,
          ...(phase==='succeeded'?{result:value.result}:{}),...(value.error?{error:value.error}:{})});
      }
    }
    if (value.stopConfirmed) { stopRequestedRef.current = false; setStopRequested(false); setNotice(""); }
    if (wasOpen && !active(value)) { void refreshState(); void refreshWorkspace(); if (value.conversationId && selectedRef.current === value.conversationId) void loadConversation(value.conversationId, false); }
    if (confirmAttempt.current && value.steps.some(s => s.id === confirmAttempt.current!.stepId && (s.status === "completed" || s.status === "failed"))) setConfirmUncertain(false);
  }
  async function refreshSession() {
    const current = owned.current; if (!current) return;
    const sequence = ++sessionSeq.current;
    try {
      const value = await pageApi<HarnessSession>("/sessions/" + encodeURIComponent(current.id), current.token, "GET", undefined, AbortSignal.timeout(5000));
      if (owned.current?.id === current.id) { applySession(value, sequence); if (mounted.current) setSessionError(""); }
    } catch (e) { if (mounted.current && owned.current?.id === current.id && sequence >= appliedSeq.current) setSessionError((e as Error).message); }
  }
  async function beat() {
    const current = owned.current;
    if (!current || heartbeatLock.current || stopRequestedRef.current || !mounted.current || document.visibilityState !== "visible" || !document.hasFocus() || (sessionRef.current && !active(sessionRef.current))) return;
    heartbeatLock.current = true;
    try {
      const result = await pageApi<{ active: boolean }>("/sessions/" + encodeURIComponent(current.id) + "/heartbeat", current.token, "POST", { visible: true }, AbortSignal.timeout(1800));
      if (mounted.current && owned.current?.id === current.id && !result.active) { setSessionError("前台租约已失效，请查询停止状态。"); void refreshSession(); }
    } catch (e) { if (mounted.current && owned.current?.id === current.id) setSessionError((e as Error).message); }
    finally { heartbeatLock.current = false; }
  }
  useEffect(() => {
    mounted.current = true;
    void api<PresetLibrary>('/harness/presets').then(v=>{if(mounted.current)setPresetLibrary(v);}).catch(e=>{if(mounted.current)setError(e.message);});
    void refreshWorkspace(); void refreshState();
    const timer = window.setInterval(() => { setNow(Date.now()); if (owned.current) { void beat(); void refreshSession(); } }, 2000);
    const historyTimer = window.setInterval(() => { void refreshState(); void refreshWorkspace(); }, 6000);
    const visibility = () => {
      const visible = document.visibilityState === "visible", isFocused = visible && document.hasFocus(); setFocused(isFocused);
      if (!visible && owned.current && (!sessionRef.current || active(sessionRef.current))) {
        stopRequestedRef.current = true; setStopRequested(true); stopOnExit(owned.current.id); setNotice("页面已隐藏，已尝试停止；请以服务端确认状态为准。");
      } else if (isFocused) { void beat(); void refreshSession(); }
    };
    const exit = () => { if (owned.current && (!sessionRef.current || active(sessionRef.current))) stopOnExit(owned.current.id); };
    document.addEventListener("visibilitychange", visibility); window.addEventListener("focus", visibility); window.addEventListener("blur", visibility); window.addEventListener("pagehide", exit); window.addEventListener("beforeunload", exit);
    return () => {
      mounted.current = false; window.clearInterval(timer); window.clearInterval(historyTimer);
      document.removeEventListener("visibilitychange", visibility); window.removeEventListener("focus", visibility); window.removeEventListener("blur", visibility); window.removeEventListener("pagehide", exit); window.removeEventListener("beforeunload", exit);
      if (owned.current && (!sessionRef.current || active(sessionRef.current))) stopOnExit(owned.current.id); owned.current = null;
    };
  }, []);
  useEffect(() => {
    setComponent(null); setComponentFor(null); setComponentSelectionFor(null); setComponentError("");
    void refreshComponent(currentEngine);
    return () => { componentSeq.current++; };
  }, [currentEngine, componentSelection]);
  useEffect(() => {
    if (currentEngine !== 'dsh') { resetSkills(); return; }
    void refreshSkills(currentEngine);
    return () => { skillSequence.current++; };
  }, [currentEngine, componentSelection, skillRefresh]);
  const projectPath = selected?.projectId ? workspace?.projects.find(project => project.id === selected.projectId)?.workspacePath : undefined;
  useEffect(() => {
    if (projectPath) { setDefaultWorkspacePath(projectPath); return; }
    if (selected?.projectId && !workspace) { setDefaultWorkspacePath(''); return; }
    const controller = new AbortController();
    const query = selected?.projectId ? '?operationId=' + encodeURIComponent(selected.projectId) : '';
    void api<ProjectLocation>('/harness/projects/location' + query, 'GET', undefined, controller.signal)
      .then(location => { if (!controller.signal.aborted) setDefaultWorkspacePath(location.defaultPath); })
      .catch(() => { if (!controller.signal.aborted) setDefaultWorkspacePath(''); });
    return () => controller.abort();
  }, [selected?.projectId, projectPath, !!workspace]);
  useEffect(() => {
    drafts.current.set(selectedId ?? '', { prompt, markers, skillIds, references, duliTools });
  }, [selectedId, prompt, markers, skillIds, references, duliTools]);
  useEffect(() => {
    if (!selected) return;
    const valid = (reference: ComposerReference) => reference.kind !== 'file' || reference.projectId === selected.projectId;
    if (references.every(valid)) return;
    const nextReferences = references.filter(valid);
    const nextMarkers = markers.filter(marker => marker.kind !== 'resource' || valid(marker.reference));
    changed(); setReferences(nextReferences); setMarkers(nextMarkers);
    setNotice('对话所在工作区已变化，原工作区文件引用已移除，请重新选择。');
  }, [selected?.id, selected?.projectId]);
  useEffect(()=>{
    if(!entry)return;const id=entry.conversationId;setTargetExecutionId(entry.executionId ?? null);setTargetError("");
    if(entry.presetId && !id){
      if(owned.current&&sessionRef.current&&active(sessionRef.current)){setError('请先结束当前运行，再打开新会话。');consumeEntry?.();return;}
      changed(); rememberDraft(selectedId??''); selectionSeq.current++;
      owned.current=null;sessionRef.current=null;setSession(null);setOwnedId("");
      setSelectedId(null);selectedRef.current=null;setDetail(null);setLegacy(null);setAssistantLink(null);setWorkflowBack(null);
      setStudyQuestion(entry.studyQuestion);setClassroomDraft(entry.classroomId?{id:entry.classroomId,question:entry.prompt??''}:null);setDraftPreset(entry.presetId);setMode('live');setNewEngine('dsh');setPrompt(entry.prompt??'');setMarkers([]);setReferences([]);resetSkills();
      setViewTab('conversation');consumeEntry?.();return;
    }
    if(entry.assistantTask){
      const task=entry.assistantTask,previous=readAssistantStart(task.id);
      const sessionId=task.sessionId??previous?.sessionId,conversationId=task.conversationId??previous?.conversationId;
      if(sessionId&&conversationId){
        setAssistantLink({taskId:task.id,origin:task.origin,conversationId,sessionId});
        setTargetExecutionId(sessionId);selectedRef.current=conversationId;setSelectedId(conversationId);
        setLegacy(null);setDetail(null);void loadConversation(conversationId,true,sessionId);
      }else if(conversationId && task.phase && task.phase!=='draft' && !previous?.previewId){
        setAssistantLink({taskId:task.id,origin:task.origin,conversationId});
        selectedRef.current=conversationId;setSelectedId(conversationId);setLegacy(null);setDetail(null);
        setNotice('正在查看上次委派的对话。请先核对执行记录，避免重复发送。');
        void loadConversation(conversationId,true);
      }else{
        setDialog({kind:'assistant',task,prompt:task.prompt,engine:previous?.engine??task.engine??'dsh',projectId:previous?.projectId??'',
          conversationId:previous?.existingId??task.conversationId??'',providerId,acceptUnknownPricing:false,reasoningOff:false,recovery:previous});
      }
      consumeEntry?.();return;
    }
    setReasoningEffort(undefined);
    resetSkills(entry.preview?.input.skillIds ?? []);
    setMarkers([]);setReferences(entry.preview?.input.references ?? []);
    if(id){setWorkflowBack(entry.workflow?{conversationId:id,...entry.workflow}:null);selectedRef.current=id;setSelectedId(id);setLegacy(null);setDetail(null);setPrompt('');void loadConversation(id,true,entry.executionId);}
    else if(entry.executionId || entry.legacySessionId){setWorkflowBack(null);void chooseLegacy(entry.legacySessionId ?? entry.executionId!, true);}
    else if(entry.memoryDraft)setDialog({kind:'conversation',value:entry.memoryDraft.title.slice(0,48),mode:'live',engine:'dsh',projectId:'',memoryText:entry.memoryDraft.text});
    else setTargetError("未提供可定位的会话或执行记录。");
    if(entry.preview){const p=entry.preview;setMode(p.input.mode);setMaxOutputTokens(p.input.maxOutputTokens);setOmitOutputLimit(p.input.mode==='live'&&!!p.input.omitOutputLimit);setPreview(p);setPreviewConsent(false);createAttempt.current={previewId:p.id,operationId:crypto.randomUUID()};if(p.input.mode==='live'){setProviderId(p.input.providerId);setReasoningEffort(p.input.reasoningEffort);setAcceptUnknownPricing(p.input.acceptUnknownPricing);setCandidateExtension(!!p.input.candidateExtension);setDuliTools(p.input.duliTools ?? true);}else{setQuery(p.input.query);setScopes(p.input.scopes);setAllowReferenceYear(p.input.allowReferenceYear);}}
    consumeEntry?.();
  },[entry]);
  useEffect(() => {
    if (viewTab !== "conversation" || !targetExecutionId || targetError || !listRef.current) return;
    const target = Array.from(listRef.current.querySelectorAll<HTMLElement>("[data-execution-id]")).find(el => el.dataset.executionId === targetExecutionId);
    if (target) { nearBottom.current = false; target.scrollIntoView({ block: "center" }); target.focus({ preventScroll: true }); }
  }, [targetExecutionId, targetError, detail, legacy, viewTab]);
  useEffect(() => {
    if (!currentComponent?.installing) return;
    const timer = window.setInterval(() => void refreshComponent(), 3000); return () => window.clearInterval(timer);
  }, [currentComponent?.installing, currentEngine, componentSelection]);
  useEffect(() => {
    if (!ownedId || owned.current?.id !== ownedId) return;
    const controller = new AbortController(), current = owned.current;
    setStreamError("");
    void (async () => {
      try {
        const response = await fetch("/api/harness/sessions/" + encodeURIComponent(current.id) + "/stream", { headers: { "X-Duli-Harness-Page": current.token }, signal: controller.signal });
        if (!response.ok || !response.body) throw Error("实时连接不可用");
        const reader = response.body.getReader(), decoder = new TextDecoder(), separator = /\r?\n\r?\n/; let buffer = "";
        for (;;) {
          const next = await reader.read(); if (next.done) break;
          buffer += decoder.decode(next.value, { stream: true });
          if (buffer.length > 2 * 1024 * 1024) throw Error("实时状态过大");
          let match: RegExpExecArray | null;
          while ((match = separator.exec(buffer))) {
            const frame = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length);
            if (!frame.split(/\r?\n/).some(line => line === "event: session")) continue;
            const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
            const value = JSON.parse(data) as HarnessSession;
            applySession(value, ++sessionSeq.current);
          }
        }
        if (!controller.signal.aborted && sessionRef.current && active(sessionRef.current)) throw Error("实时连接已断开");
      } catch (e) {
        if (!controller.signal.aborted && mounted.current && owned.current?.id === current.id) { setStreamError((e as Error).message + "；正在查询运行状态，不会重新发送模型请求。"); void refreshSession(); }
      }
    })();
    return () => controller.abort();
  }, [ownedId, streamVersion]);
  useEffect(() => {
    if (!prompt.trim() && !preview && !createUncertain && !currentOpen) return;
    w.setNavigationGuard(() => window.confirm(currentOpen ? "离开将尝试停止当前运行，未发送的草稿也会丢失。确定离开吗？" : "未发送的草稿或确认状态会丢失，确定离开吗？"));
    const before = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", before);
    return () => { w.setNavigationGuard(null); window.removeEventListener("beforeunload", before); };
  }, [prompt, preview, createUncertain, currentOpen]);
  useEffect(() => { if (viewTab === "conversation" && nearBottom.current && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [detail, session, selectedId, legacy, viewTab]);
  useEffect(() => {
    if(currentOpen||createUncertain||creating||preparing)return;
    if(providerId&&!providers.some(provider=>provider.id===providerId)){
      changed();setProviderId(providers[0]?.id??'');setReasoningEffort(undefined);setAcceptUnknownPricing(false);
      setNotice('当前模型不再适用于此对话，模型列表已按供应商和执行器重新核对。');
    }else if(!providerId&&providers.length)setProviderId(providers[0].id);
  },[providerId,providerIds,currentEngine,currentOpen,createUncertain,creating,preparing]);
  useEffect(() => {
    if (!dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const frame = window.requestAnimationFrame(() => {
      const target = dialogRef.current?.querySelector<HTMLElement>('[data-dialog-focus]') ?? dialogRef.current?.querySelector<HTMLElement>('button, input, select, a');
      target?.focus();
    });
    return () => { window.cancelAnimationFrame(frame); if (previous?.isConnected) previous.focus(); };
  }, [dialog?.kind]);
  useEffect(() => {
    if (!sidebarOpen) return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setSidebarOpen(false); };
    window.addEventListener("keydown", escape); return () => window.removeEventListener("keydown", escape);
  }, [sidebarOpen]);

  function chooseConversation(conversation: HarnessConversation) {
    if (createUncertain || creating || preparing) return;
    selectionSeq.current++; setSidebarOpen(false); setTargetExecutionId(null); setTargetError("");
    rememberDraft(selectedId ?? ""); changed();setDraftPreset("");setStudyQuestion(undefined);setClassroomDraft(null); const saved = drafts.current.get(conversation.id); resetSkills(saved?.skillIds ?? []); setReasoningEffort(undefined); setLegacy(null); selectedRef.current = conversation.id; setSelectedId(conversation.id); setOmitOutputLimit(false);setDetail(null);
    setPrompt(saved?.prompt ?? ""); setMarkers(saved?.markers ?? []); setReferences(saved?.references ?? []); setDuliTools(saved?.duliTools ?? true); setMode(conversation.mode); nearBottom.current = true; void loadConversation(conversation.id);
  }
  async function chooseLegacy(id: string, fromEntry = false) {
    if (createUncertain || creating || preparing) return;
    if (!fromEntry) { setTargetExecutionId(null); setTargetError(""); }
    const selection = ++selectionSeq.current; setSidebarOpen(false);
    rememberDraft(selectedId ?? ""); changed(); if (!fromEntry) { resetSkills(); setPrompt(''); setMarkers([]); setReferences([]); setDuliTools(true); } setReasoningEffort(undefined); selectedRef.current = null; setSelectedId(null); setDetail(null); setLegacy(null); setHistoryLoading(true);
    try { const result = await api<HarnessHistory>("/harness/history/" + encodeURIComponent(id)); if (result.id !== id) throw Error("返回的执行记录与请求不匹配。"); if (mounted.current && selection === selectionSeq.current) setLegacy(result); }
    catch (e) { if (mounted.current && selection === selectionSeq.current) setTargetError("无法定位指定执行记录：" + (e as Error).message); }
    finally { if (mounted.current && selection === selectionSeq.current) setHistoryLoading(false); }
  }
  async function selectPreset(id:string){
    changed();
    if(!selected){setDraftPreset(id);return;}
    setPresetBusy(true);
    try{
      const value=await api<HarnessConversation>('/harness/conversations/'+selected.id,'PATCH',{revision:selected.revision,presetId:id});
      if(selectedRef.current===value.id)setDetail(d=>({conversation:value,turns:d?.conversation.id===value.id?d.turns:[]}));
      void refreshWorkspace();
    }catch(e){setError((e as Error).message);}finally{setPresetBusy(false);}
  }
  async function makeConversation(title: string, nextMode: Mode, projectId: string | null, engine: HarnessEngine, operationId:string=crypto.randomUUID(), presetId?:string,classroomId?:string,question?:HarnessEntry['studyQuestion']) {
    const value = await api<HarnessConversation>("/harness/conversations", "POST", { title, projectId, mode: nextMode, engine, operationId,...(presetId?{presetId}:{}),...(classroomId?{classroomId}:{}),...(question?{studyQuestion:question}:{}) }, AbortSignal.timeout(10000));
    if (mounted.current) { selectionSeq.current++; selectedRef.current = value.id; setSelectedId(value.id); setLegacy(null); setDetail({ conversation: value, turns: [] }); setMode(value.mode); setShowArchived(false); setSidebarOpen(false); void refreshWorkspace(); }
    return value;
  }
  function linkAssistant(task:AssistantHarnessTask,conversationId:string,sessionId?:string) {
    const value={taskId:task.id,origin:task.origin,conversationId,sessionId};
    assistantRef.current=value;setAssistantLink(value);assistantPhase.current='';
  }
  async function startAssistant(attempt:AssistantStart,task:AssistantHarnessTask,value?:HarnessPreview) {
    if(creatingRef.current)return;
    creatingRef.current=true;setCreating(true);setError('');
    try {
      const result=await api<{session:HarnessSession;pageToken:string}>('/harness/sessions','POST',
        {previewId:attempt.previewId,payloadHash:attempt.payloadHash,operationId:attempt.operationId,acknowledge:true},AbortSignal.timeout(15000));
      attempt.sessionId=result.session.id;saveAssistantStart(attempt);
      linkAssistant(task,attempt.conversationId,result.session.id);
      assistantEvent(task.id,'starting',{conversationId:attempt.conversationId,sessionId:result.session.id,status:result.session.status});
      if(!mounted.current || document.visibilityState!=='visible'){
        stopOnExit(result.session.id);
        if(mounted.current){setCreateUncertain(true);setError('页面已隐藏，已请求停止。请查看执行记录确认。');}
        return;
      }
      activePrompt.current=value?.input.prompt??task.prompt;
      owned.current={id:result.session.id,token:result.pageToken};setOwnedId(result.session.id);
      sessionRef.current=result.session;setSession(result.session);appliedSeq.current=++sessionSeq.current;
      stopRequestedRef.current=false;setStopRequested(false);setSessionError('');setCheckedFor(null);
      setConfirmUncertain(false);setCreateUncertain(false);confirmAttempt.current=null;
      setAssistantPreview(value??null);setDialog(null);
      void beat();void refreshSession();void refreshState();void loadConversation(attempt.conversationId,false);
    } catch(e) {
      if(!mounted.current)return;
      setCreateUncertain(true);
      const message=e instanceof ApiError?e.message:(e as Error).message;
      setError(message+' 本次准备结果需要核对，可重试同一次操作，或查看原对话。');
      setDialog(current=>current?.kind==='assistant'?{...current,recovery:attempt}:current);
      assistantEvent(task.id,'unknown',{conversationId:attempt.conversationId,error:message});
      void refreshState();
    } finally {creatingRef.current=false;if(mounted.current)setCreating(false);}
  }
  async function prepareAssistant() {
    if(dialog?.kind!=='assistant'||dialogBusy||creatingRef.current||assistantPreparing.current)return;
    const request=dialog;
    if(!document.hasFocus()||document.visibilityState!=='visible'){setError('请先回到此窗口，再准备任务。');return;}
    assistantPreparing.current=true;setDialogBusy(true);setError('');
    try{
      if(request.recovery?.previewId){
        const attempt=request.recovery;
        const existing=await api<Detail>('/harness/conversations/'+encodeURIComponent(attempt.conversationId));
        rememberDraft(selectedId??'');selectedRef.current=attempt.conversationId;setSelectedId(attempt.conversationId);
        setDetail(existing);setLegacy(null);setMode(existing.conversation.mode);linkAssistant(request.task,attempt.conversationId);
        await startAssistant(attempt,request.task);
        return;
      }
      const prompt=request.prompt.trim();
      if(!prompt.trim())throw Error('请输入委派内容。');
      const existing=request.conversationId?workspace?.conversations.find(c=>c.id===request.conversationId):undefined;
      if(request.conversationId && (!existing||existing.archived||existing.mode!=='live'||existing.workItemId))throw Error('这个对话不可用于委派，请重新选择。');
      const engine=existing?engineOf(existing):request.engine;
      if(engine!=='dsh')throw Error('原执行器已移除，此会话仅供查看。');
      const provider=allProviders.find(p=>p.id===request.providerId && providerSupportsHarness(p,engine));
      if(!provider)throw Error('请选择可用于此执行器的模型。');
      if((!usesOpenAiResponsesForTools(provider)&&requiresOpenAiResponsesForTools(provider)))throw Error('此模型的工具调用需要 Responses 接口，当前 Harness 暂不支持。请选择其他模型。');
      if((!usesOpenAiResponsesForTools(provider)&&requiresOpenAiToolReasoningOff(provider))&&!request.reasoningOff)throw Error('此模型调用工具时需要关闭思考，请勾选“本次工具执行关闭模型思考”。');
      if(provider.authMode!=='chatgpt-plan'&&!provider.pricing&&!request.acceptUnknownPricing)throw Error('请先确认该模型的费用未知。');
      const status=await api<{sessions:HarnessSession[]}>('/harness/state');
      if(status.sessions.some(active))throw Error('已有运行尚未结束，请先查看运行状态。');
      const component=await api<HarnessComponent>('/harness/component?engine='+engine);
      if(!component.available||!component.installed)throw Error(engineName(engine)+' 环境尚未就绪，请在运行设置中准备。');
      const attempt=request.recovery??{taskId:request.task.id,conversationId:'',previewId:'',payloadHash:'',operationId:crypto.randomUUID(),engine,projectId:request.projectId,existingId:request.conversationId};
      saveAssistantStart(attempt);
      setDialog(current=>current?.kind==='assistant'?{...current,recovery:attempt}:current);
      rememberDraft(selectedId??'');
      changed();
      let conversation:HarnessConversation;
      if(existing){
        const latest=await api<Detail>('/harness/conversations/'+encodeURIComponent(existing.id));
        if(latest.conversation.archived||latest.conversation.workItemId)throw Error('该对话已改变，请重新选择。');
        conversation=latest.conversation;chooseConversation(conversation);
      }else{
        conversation=await makeConversation('助手委派 · '+request.task.id.slice(0,8),'live',request.projectId||null,engine,request.task.id);
        const history=await api<Detail>('/harness/conversations/'+encodeURIComponent(conversation.id));
        if(history.turns.length){
          linkAssistant(request.task,conversation.id,history.turns.at(-1)?.id);
          setDialog(null);setTargetExecutionId(history.turns.at(-1)?.id??null);
          setNotice('已找到此委派的执行记录，请核对状态。');
          await loadConversation(conversation.id,true,history.turns.at(-1)?.id);
          return;
        }
        setPrompt('');setMarkers([]);setReferences([]);resetSkills();
      }
      attempt.conversationId=conversation.id;saveAssistantStart(attempt);
      linkAssistant(request.task,conversation.id);
      assistantEvent(request.task.id,'prepared',{conversationId:conversation.id});
      const input:HarnessInput={mode:'live',engine,prompt,maxOutputTokens:null,providerId:provider.id,
        acceptUnknownPricing:request.acceptUnknownPricing,conversationId:conversation.id,stream:true,
        ...(request.reasoningOff?{reasoningEffort:'off'}:{}),
        ...(engine==='dsh'?{duliTools:true}:{}),...(request.task.references?.length?{references:request.task.references}:{})};
      const prepared=await api<HarnessPreview>('/harness/previews','POST',input,AbortSignal.timeout(30000));
      attempt.previewId=prepared.id;attempt.payloadHash=prepared.payloadHash;saveAssistantStart(attempt);
      assistantEvent(request.task.id,'starting',{conversationId:conversation.id});
      await startAssistant(attempt,request.task,prepared);
    }catch(e){
      if(mounted.current)setError((e as Error).message);
    }finally{assistantPreparing.current=false;if(mounted.current)setDialogBusy(false);}
  }
  function loadProjectLocation(operationId: string) {
    setDialog(current => current?.kind === 'project' && current.operationId === operationId
      ? { ...current, locationLoading: true, locationError: '' } : current);
    void api<ProjectLocation>('/harness/projects/location?operationId=' + encodeURIComponent(operationId), 'GET', undefined, AbortSignal.timeout(10000))
      .then(location => setDialog(current => current?.kind === 'project' && current.operationId === operationId
        ? { ...current, location, locationLoading: false } : current))
      .catch(e => setDialog(current => current?.kind === 'project' && current.operationId === operationId
        ? { ...current, locationError: (e as Error).message, locationLoading: false } : current));
  }
  function openProject() {
    const operationId = crypto.randomUUID();
    setDialog({ kind: 'project', value: '', operationId, workspaceMode: 'default', workspacePath: '', locationLoading: true });
    loadProjectLocation(operationId);
  }
  async function pickProjectFolder(operationId: string) {
    setDialog(current => current?.kind === 'project' && current.operationId === operationId ? { ...current, pickerBusy: true } : current);
    try {
      const selected = await api<{ path: string | null }>('/harness/projects/pick-directory', 'POST', {}, AbortSignal.timeout(120000));
      setDialog(current => current?.kind === 'project' && current.operationId === operationId
        ? { ...current, pickerBusy: false, ...(selected.path ? { workspaceMode: 'custom', workspacePath: selected.path } : {}) } : current);
    } catch (e) {
      if (mounted.current) setError((e as Error).message);
      setDialog(current => current?.kind === 'project' && current.operationId === operationId ? { ...current, pickerBusy: false } : current);
    }
  }
  async function saveDialog() {
    if (!dialog || dialogBusy || createUncertain) return;
    setDialogBusy(true); setError("");
    try {
      if (dialog.kind === "project") {
        const value = dialog.value.trim(); if (!value) throw Error("请填写项目名称。");
        if (dialog.id) await api("/harness/projects/" + encodeURIComponent(dialog.id), "PATCH", { name: value });
        else {
          if (!dialog.operationId) throw Error('项目创建信息已失效，请重新打开创建窗口。');
          if (dialog.workspaceMode !== 'custom' && !dialog.location) throw Error('请先读取默认工作区路径。');
          const workspace = dialog.workspaceMode === 'custom' ? { mode: 'custom', path: dialog.workspacePath?.trim() ?? '' } : { mode: 'default' };
          if (workspace.mode === 'custom' && !workspace.path) throw Error('请选择或填写工作区文件夹。');
          await api("/harness/projects", "POST", { name: value, operationId: dialog.operationId, workspace });
        }
      } else if (dialog.kind === "conversation") {
        if (!dialog.value.trim()) throw Error("请填写对话名称。");
        rememberDraft(selectedId ?? ""); changed(); setReasoningEffort(undefined);
        setDraftPreset("");setStudyQuestion(undefined);setClassroomDraft(null);
        await makeConversation(dialog.value.trim(), dialog.mode, dialog.projectId || null, dialog.engine);
        resetSkills(); setPrompt(dialog.memoryText??""); setMarkers([]); setReferences([]); setDuliTools(true);
      } else if (dialog.kind === "rename" || dialog.kind === "move") {
        const c = dialog.conversation, patch = dialog.kind === "rename" ? { title: dialog.value.trim() } : { projectId: dialog.projectId || null };
        if ("title" in patch && !patch.title) throw Error("请填写对话名称。");
        // A just-finished turn also advances the revision; refresh before applying
        // this explicit metadata edit while retaining the server conflict check.
        const latest = await api<Detail>("/harness/conversations/" + encodeURIComponent(c.id));
        await api("/harness/conversations/" + encodeURIComponent(c.id), "PATCH", { revision: latest.conversation.revision, ...patch }); changed();
        if (selectedRef.current === c.id) void loadConversation(c.id, false);
      }
      setDialog(null); void refreshWorkspace();
    } catch (e) { setError((e as Error).message); void refreshWorkspace(); }
    finally { if (mounted.current) setDialogBusy(false); }
  }
  async function archiveConversation(c: HarnessConversation) {
    if (createUncertain) return;
    try {
      const latest = await api<Detail>("/harness/conversations/" + encodeURIComponent(c.id));
      await api("/harness/conversations/" + encodeURIComponent(c.id), "PATCH", { revision: latest.conversation.revision, archived: !c.archived }); changed(); await refreshWorkspace();
      if (selectedRef.current === c.id) await loadConversation(c.id, false);
    } catch (e) { setError((e as Error).message); void refreshWorkspace(); }
  }
  async function openCandidate(id: string) {
    try { const candidate = await api<HarnessCandidate>("/harness/candidates/" + encodeURIComponent(id)); if (mounted.current) setDialog({ kind: "candidate", candidate }); }
    catch (e) { if (mounted.current) setError((e as Error).message); }
  }
  async function install() {
    if (currentEngine !== "dsh" || installing || currentComponentError || !currentComponent?.available || currentComponent.installing) return;
    setInstalling(true); setError("");
    try { await api("/harness/component/install", "POST", { acknowledge: true }, AbortSignal.timeout(15000)); await refreshComponent(); }
    catch (e) { setError((e as Error).message); await refreshComponent(); }
    finally { if (mounted.current) setInstalling(false); }
  }
  function validate(): string {
    if (!prompt.trim()) return "请输入消息。";
    if (skillIds.length && (skillLoading || skillError)) return "所选技能尚未核对，请等待或重新读取后再继续。";
    if (maxOutputTokens !== null && (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 1000000)) return "每步输出上限应为空或 1 至 1000000 token。";
    if (mode === "live") {
      if (!selectedProvider) return "请选择已启用并接给 DSH 的模型。";
      if((!usesOpenAiResponsesForTools(selectedProvider)&&requiresOpenAiResponsesForTools(selectedProvider)))return '此模型的工具调用需要 Responses 接口，当前 Harness 暂不支持。请选择其他模型。';
      if((!usesOpenAiResponsesForTools(selectedProvider)&&requiresOpenAiToolReasoningOff(selectedProvider))&&validateReasoning(selectedProvider,reasoningEffort).value!=='off')return '此模型调用工具时需要关闭思考，请选择“本次关闭思考”。';

      return "";
    }
    if (query.trim().length < 2 || query.trim().length > 120) return "请在运行设置中填写 2 至 120 字的演练查询。";
    if (targetYear !== 2026 && !allowReferenceYear) return "请在运行设置中确认不同年份的资料仅作基础参考。";
    if (!scopes.length || scopes.length > 6) return "请选择 1 至 6 个资料页范围。";
    const ordered = [...scopes].sort((a, b) => a.bookId.localeCompare(b.bookId) || a.fromPage - b.fromPage);
    for (let i = 0; i < ordered.length; i++) {
      const scope = ordered[i], book = catalog.find(item => item.id === scope.bookId);
      if (!Number.isInteger(scope.fromPage) || !Number.isInteger(scope.toPage) || scope.fromPage < 1 || scope.toPage < scope.fromPage || scope.toPage > 10000 || (book && scope.toPage > book.pages)) return "请检查资料物理页范围。";
      if (i && ordered[i - 1].bookId === scope.bookId && ordered[i - 1].toPage >= scope.fromPage) return "同一本书的页码范围不能重叠。";
    }
    return totalPages > 120 ? "资料范围合计不能超过 120 页。" : "";
  }
  async function prepare() {
    const reason = validate(); if (reason) { setError(reason); return; }
    if (recallLock.current || presetBusy || prepareLock.current || preparing || creating || currentOpen || otherOpen || createUncertain || currentComponentError || !currentComponent?.installed || !currentComponent.available || !sessions || stateError || selected?.archived || legacy || (selectedId && !selected)) return;
    const revision = generation.current; prepareLock.current=true; setPreparing(true); setError(""); setNotice(""); setPreview(null); setPreviewConsent(false);
    try {
      const conversation = selectedId ? selected : await makeConversation(prompt.trim().slice(0, 30), mode, null, newEngine,undefined,mode==='live'?activePresetId:undefined,classroomDraft?.id,studyQuestion);
      if (!conversation) throw Error("对话不存在，请重新选择。");
      if (!selectedId) { drafts.current.delete(''); drafts.current.set(conversation.id, { prompt, markers, skillIds, references, duliTools }); }
      const engine = engineOf(conversation);
      if (engine !== "dsh" || engine !== currentEngine || conversation.mode !== mode) throw Error("对话执行器或运行方式已变化，请重新核对。");
      const input: HarnessInput = mode === "live" ? { mode, engine, sendPolicy:'direct', ...(activePresetId&&activePresetId!=='legacy-standard'?{presetId:activePresetId}:{}), prompt, maxOutputTokens:omitOutputLimit?null:maxOutputTokens, ...(omitOutputLimit?{omitOutputLimit:true as const}:{}), providerId, acceptUnknownPricing, candidateExtension, reasoningEffort, conversationId: conversation.id, stream: true, ...(engine === 'dsh' ? {duliTools} : {}), ...(skillIds.length ? { skillIds } : {}), ...(references.length ? { references } : {}) }
        : { mode, engine, prompt: prompt.trim(), maxOutputTokens, year: 2026, scopes, allowReferenceYear, query: query.trim(), conversationId: conversation.id, stream: true, ...(skillIds.length ? { skillIds } : {}), ...(references.length ? { references } : {}) };
      const value = await api<HarnessPreview>("/harness/previews", "POST", input, AbortSignal.timeout(30000));
      if (mounted.current && generation.current === revision && selectedRef.current === conversation.id) {
        createAttempt.current = { previewId: value.id, operationId: crypto.randomUUID() };
        if (value.input.mode==='live' && value.input.sendPolicy==='direct'&&!value.reviewMemories) await create(value);
        else setPreview(value);
      }
    } catch (e) { if (mounted.current && generation.current === revision) setError((e as Error).message); }
    finally { prepareLock.current=false; if (mounted.current) setPreparing(false); }
  }
  async function resolveRecall(choice:'skip'|'once'|'always'){
    if(!preview||!preview.provider||preview.input.mode!=='live'||recallLock.current||!focused||(createUncertain&&choice!=='once'))return;
    const revision=generation.current;
    recallLock.current=true;setRecallBusy(true);setError('');
    try{
      if(choice==='always')await changeSharing(preview.provider.id,preview.provider.configHash,true);
      const chosen=choice==='skip'?await api<HarnessPreview>('/harness/previews','POST',{...preview.input,skipMemory:true}):preview;
      if(mounted.current&&revision===generation.current&&selectedRef.current===chosen.input.conversationId)await create(chosen,choice!=='skip');
    }catch(e){if(mounted.current)setError((e as Error).message);}finally{recallLock.current=false;if(mounted.current)setRecallBusy(false);}
  }
  async function create(directPreview?:HarnessPreview,allowRecall=false) {
    const chosen = directPreview ?? preview;
    if (!chosen || (!directPreview && !previewConsent) || creatingRef.current || currentOpen || (otherOpen && !createUncertain) || stateError || !focused || document.visibilityState !== "visible" || !document.hasFocus() || (!createUncertain && Date.parse(chosen.expiresAt) <= Date.now())) { if(directPreview)setError("请回到当前窗口，再点击发送。");return; }
    const attempt = createAttempt.current?.previewId === chosen.id ? createAttempt.current : { previewId: chosen.id, operationId: crypto.randomUUID() };
    createAttempt.current = attempt; creatingRef.current = true; setCreating(true); setError(""); setNotice("");
    try {
      const value = await api<{ session: HarnessSession; pageToken: string }>("/harness/sessions", "POST", { previewId: chosen.id, payloadHash: chosen.payloadHash, operationId: attempt.operationId, acknowledge: true,...(allowRecall?{allowRecall:true}:{}) }, AbortSignal.timeout(15000));
      if (!mounted.current || document.visibilityState !== "visible") { stopOnExit(value.session.id); if (mounted.current) { setPreview(chosen); setPreviewConsent(true); setCreateUncertain(true); setError("页面已隐藏，已尝试停止新会话；请检查历史确认停止。"); void refreshState(); } return; }
      activePrompt.current = chosen.input.prompt; owned.current = { id: value.session.id, token: value.pageToken }; setOwnedId(value.session.id);
      sessionRef.current = value.session; setSession(value.session); appliedSeq.current = ++sessionSeq.current; stopRequestedRef.current = false; setStopRequested(false);
      setMaxOutputTokens(null); setOmitOutputLimit(false); drafts.current.set(chosen.input.conversationId ?? "", { prompt: '', markers: [], skillIds: [], references: [], duliTools }); setPrompt(""); setMarkers([]); updateSkillIds([]); setReferences([]); setReasoningEffort(undefined); setPreview(null); setPreviewConsent(false); setCreateUncertain(false); setSessionError(""); setCheckedFor(null); setConfirmUncertain(false); confirmAttempt.current = null;
      void beat(); void refreshSession(); void refreshState(); if (value.session.conversationId) void loadConversation(value.session.conversationId, false);
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof ApiError) setError(createUncertain ? e.message + " 上次创建仍需检查，或重试同一次操作。" : e.message);
      else { setPreview(chosen);setPreviewConsent(true);setCreateUncertain(true); setError((e as Error).message + " 创建结果尚不确定；可手动重试同一次创建，或刷新后检查并停止可能存在的会话。"); void refreshState(); }
    } finally { creatingRef.current = false; if (mounted.current) setCreating(false); }
  }
  async function stop(id: string) {
    if (stoppingId) return; setStoppingId(id); setError("");
    if (owned.current?.id === id) { stopRequestedRef.current = true; setStopRequested(true); }
    const sequence = ++sessionSeq.current;
    try {
      const value = await api<HarnessSession>("/harness/sessions/" + encodeURIComponent(id) + "/stop", "POST", {}, AbortSignal.timeout(10000));
      if (owned.current?.id === id) applySession(value, sequence);
      if (mounted.current) setNotice(value.stopConfirmed ? "停止已确认。" : "停止尚未确认，请查询状态或重试。");
    } catch (e) { if (mounted.current) setError((e as Error).message + " 停止结果尚未确认，请查询或重试。"); }
    finally { if (mounted.current) { setStoppingId(""); void refreshSession(); void refreshState(); void refreshWorkspace(); } }
  }
  async function decideTools(allow:boolean) {
    const page=owned.current, consent=session?.toolConsent;
    if (!page || !consent || confirmLock.current || !focused || document.visibilityState!=='visible' || !document.hasFocus()) return;
    confirmLock.current=true; setConfirming(true); setError("");
    const sequence=++sessionSeq.current;
    try {
      const value=await pageApi<HarnessSession>('/sessions/'+encodeURIComponent(page.id)+'/tool-consent',page.token,'POST',{consentId:consent.id,allow});
      if(mounted.current && owned.current?.id===page.id)applySession(value,sequence);
    } catch(e){if(mounted.current)setError((e as Error).message);}
    finally{confirmLock.current=false;if(mounted.current){setConfirming(false);void refreshSession();}}
  }
  async function confirmStep() {
    if (!currentStep || !session || !owned.current || !canReview || (!session.directSend && checkedFor !== reviewKey) || confirmLock.current || document.visibilityState !== "visible" || !document.hasFocus() || Date.parse(currentStep.expiresAt) <= Date.now()) return;
    const current = owned.current, attempt = confirmAttempt.current?.key === reviewKey ? confirmAttempt.current : { key: reviewKey, operationId: crypto.randomUUID(), stepId: currentStep.id, requestHash: currentStep.requestHash };
    confirmAttempt.current = attempt; confirmLock.current = true; setConfirming(true); setError(""); setNotice("");
    const sequence = ++sessionSeq.current;
    try {
      const value = await pageApi<HarnessSession>("/sessions/" + encodeURIComponent(current.id) + "/confirm", current.token, "POST", { stepId: attempt.stepId, requestHash: attempt.requestHash, operationId: attempt.operationId, acknowledgeOutbound: true });
      if (mounted.current && owned.current?.id === current.id) { applySession(value, sequence); setConfirmUncertain(false); setCheckedFor(null); }
    } catch (e) {
      if (!mounted.current || owned.current?.id !== current.id) return;
      if (e instanceof ApiError) setError(e.message);
      else { setConfirmUncertain(true); setError((e as Error).message + " 发送结果尚不确定；请查询状态，必要时手动重试同一次确认，不会自动发送。"); }
    } finally { confirmLock.current = false; if (mounted.current) { setConfirming(false); void refreshSession(); void refreshState(); } }
  }
  const turns = useMemo(() => {
    const result = legacy ? [legacy] : (detail?.turns ?? []).map(turn => session && turn.id === session.id ? { ...turn, ...session, prompt: turn.prompt || activePrompt.current } : turn);
    if (!legacy && session && selectedActive && !result.some(turn => turn.id === session.id)) result.push({ ...session, prompt: activePrompt.current });
    return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [legacy, detail, session, selectedActive]);
  const canCompose = currentEngine==='dsh' && !legacy && (!selectedId || Boolean(selected)) && !selected?.archived && !selected?.workItemId && !preview?.input.assignmentId;
  const runningElsewhere = session && active(session) && !selectedActive;

  return <div className="harness-console">
    {sidebarOpen && <button className="hc-mobile-backdrop" aria-label="关闭会话导航" onClick={() => setSidebarOpen(false)} />}
    <aside className={"hc-sidebar " + (sidebarOpen ? "hc-sidebar-open" : "")} aria-label="会话导航">
      <div className="hc-brand"><img className="hc-live-brand-icon" src={sixSubjectIcon} width="34" height="34" alt=""/><div><strong>独砺工作台</strong><small>AGENT STUDIO</small></div></div>
      <button className="hc-new-chat" onClick={() => setDialog({ kind: "conversation", value: "新对话", mode: "live", engine: "dsh", projectId: "" })} disabled={createUncertain || creating || preparing}><MessageSquarePlus size={16} /><span>新对话</span></button>
      <div className="hc-sidebar-scroll">
        <div className="hc-section-title"><span>项目 {workspace?.projects.length ? <em>{workspace.projects.length}</em> : null}</span><button title="新建项目" aria-label="新建项目" onClick={openProject}><FolderPlus size={14} /></button></div>
        {workspace && !workspace.projects.length && <p className="hc-side-empty">按项目组织资料与对话</p>}
        {workspace?.projects.map(project => <div className="hc-project" key={project.id}>
          <div className="hc-project-title" title={project.workspacePath}><Folder size={14} /><span>{project.name}</span><button title="重命名项目" aria-label={"重命名项目 " + project.name} onClick={() => setDialog({ kind: "project", id: project.id, value: project.name })}><MoreHorizontal size={15} /></button></div>
          {workspace.conversations.filter(c => c.projectId === project.id && c.archived === showArchived).map(c => <button className={"hc-chat-link " + (selectedId === c.id ? "active" : "")} key={c.id} onClick={() => chooseConversation(c)}><span>{c.title} · {engineName(engineOf(c))}</span>{session?.conversationId === c.id && active(session) && <i aria-label="运行中" />}</button>)}
          {!showArchived && <button className="hc-add-project-chat" onClick={() => setDialog({ kind: "conversation", value: "新对话", mode: "live", engine: "dsh", projectId: project.id })}><Plus size={13} />新建对话</button>}
        </div>)}
        <div className="hc-section-title hc-recent-title"><span>{showArchived ? "已归档" : "最近对话"}{workspace ? <em>{workspace.conversations.filter(c => !c.projectId && c.archived === showArchived).length}</em> : null}</span></div>
        {workspace && !workspace.conversations.filter(c => !c.projectId && c.archived === showArchived).length && <p className="hc-side-empty">{showArchived ? "暂无已归档对话" : "发起第一轮对话后将记录在这里"}</p>}
        {workspace?.conversations.filter(c => !c.projectId && c.archived === showArchived).map(c => <button className={"hc-chat-link " + (selectedId === c.id ? "active" : "")} key={c.id} onClick={() => chooseConversation(c)}><span>{c.title} · {engineName(engineOf(c))}</span>{session?.conversationId === c.id && active(session) && <i aria-label="运行中" />}</button>)}
        {!showArchived && workspace?.legacySessions.length ? <details className="hc-legacy"><summary>旧版对话记录 <span>{workspace.legacySessions.length}</span></summary>{workspace.legacySessions.map(item => <button className={"hc-chat-link " + (legacy?.id === item.id ? "active" : "")} key={item.id} onClick={() => void chooseLegacy(item.id)}><span>{engineName(engineOf(item))} · {modeName(item.mode)} · {date(item.createdAt)}</span></button>)}</details> : null}
        {!workspace && !workspaceError && <p className="hc-side-muted">正在读取会话…</p>}
        {workspaceError && <p className="hc-side-muted">无法读取会话：{workspaceError} <button className="hc-link" onClick={() => void refreshWorkspace()}>重试</button></p>}
      </div>
      <div className="hc-sidebar-footer"><button onClick={() => setShowArchived(!showArchived)}>{showArchived ? <ArchiveRestore size={15} /> : <Archive size={15} />}<span>{showArchived ? "返回最近对话" : "已归档"}</span></button><button onClick={() => setDialog({ kind: "settings" })}><Settings2 size={15} /><span>运行设置</span><span className={"hc-status-pill " + (currentComponent?.available && currentComponent.installed ? "ready" : "")}><i className={"hc-dot " + (currentComponent?.available && currentComponent.installed ? "ready" : "")} />{currentComponent?.available && currentComponent.installed ? "就绪" : "待配置"}</span></button></div>
    </aside>
    <section className="hc-main">
      <header className="hc-top"><button className="hc-mobile-menu hc-icon-button" aria-label="打开会话导航" onClick={() => setSidebarOpen(true)}><Menu size={18} /></button><div className="hc-top-title"><span className="hc-top-label">{workspace?.projects.find(project=>project.id===selected?.projectId)?.name??'个人空间'}</span><span className="hc-separator">/</span><strong>{legacy ? "旧版对话记录" : selected?.title ?? "新对话"}</strong><span className="hc-pill">{engineName(currentEngine)}</span>{selected?.archived && <span className="hc-pill">已归档</span>}</div>
        <div className="hc-top-actions"><MotionControl/>{selected && <details className="hc-menu" onClick={e => { if (e.target instanceof Element && e.target.closest("button")) e.currentTarget.removeAttribute("open"); }}><summary aria-label="对话操作" title="对话操作"><MoreHorizontal size={18} /></summary><div><button onClick={() => setDialog({ kind: "rename", conversation: selected, value: selected.title })}>重命名</button><button onClick={() => setDialog({ kind: "move", conversation: selected, projectId: selected.projectId ?? "" })}>移动到项目</button><button onClick={() => void archiveConversation(selected)}>{selected.archived ? "恢复对话" : "归档对话"}</button></div></details>}<button className="hc-icon-button" title="运行设置" aria-label="运行设置" onClick={() => setDialog({ kind: "settings" })}><Settings2 size={17} /></button></div>
      </header>
      <div className="hc-tabs-row"><div className="hc-view-tabs" role="tablist" aria-label="会话视图" onKeyDown={e => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        const tabs = ["conversation", "trace", "tools", "logs"] as const;
        const next = e.key === "Home" ? tabs[0] : e.key === "End" ? tabs[tabs.length - 1]
          : tabs[(tabs.indexOf(viewTab) + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
        setViewTab(next); document.getElementById("hc-tab-" + next)?.focus();
      }}>
        <button id="hc-tab-conversation" role="tab" aria-selected={viewTab === "conversation"} aria-controls="hc-panel-conversation" tabIndex={viewTab === "conversation" ? 0 : -1} onClick={() => setViewTab("conversation")}><MessageSquare size={14}/>对话</button>
        <button id="hc-tab-trace" role="tab" aria-selected={viewTab === "trace"} aria-controls="hc-panel-trace" tabIndex={viewTab === "trace" ? 0 : -1} onClick={() => setViewTab("trace")}><Activity size={14}/>运行过程</button>
        <button id="hc-tab-tools" role="tab" aria-selected={viewTab === "tools"} aria-controls="hc-panel-tools" tabIndex={viewTab === "tools" ? 0 : -1} onClick={() => setViewTab("tools")}><Wrench size={14}/>工具目录</button>
        <button id="hc-tab-logs" role="tab" aria-selected={viewTab === "logs"} aria-controls="hc-panel-logs" tabIndex={viewTab === "logs" ? 0 : -1} onClick={() => setViewTab("logs")}><FileText size={14}/>日志</button>
      </div>{defaultWorkspacePath&&<div className="hc-top-workspace" aria-label="工作区路径" title={defaultWorkspacePath}><Folder size={13}/><span>{defaultWorkspacePath}</span></div>}</div>
      {runningElsewhere && <div className="hc-running-banner"><span><i />另一个对话正在运行 · {status(session!)}</span><button onClick={() => { const c = workspace?.conversations.find(item => item.id === session!.conversationId); if (c) chooseConversation(c); }}>返回运行</button><button onClick={() => void stop(session!.id)} disabled={Boolean(stoppingId)}>停止</button></div>}
      {sessions?.some(item => active(item) && item.id !== session?.id) && !runningElsewhere && <div className="hc-running-banner"><span>已有未结束或停止尚未确认的运行</span><button onClick={() => void stop(sessions.find(item => active(item) && item.id !== session?.id)!.id)} disabled={Boolean(stoppingId)}>请求停止</button></div>}
      <div id="hc-panel-conversation" role="tabpanel" aria-labelledby="hc-tab-conversation" hidden={viewTab !== "conversation"} className="hc-conversation-scroll" ref={listRef} onScroll={() => { const el = listRef.current; if (el && viewTab === "conversation") nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100; }}>
        <div className="hc-thread">
          {targetExecutionId && !targetError && <p className="hc-run-state">定位执行记录：{targetExecutionId}</p>}{historyLoading && !turns.length ? <div className="hc-empty">正在读取对话…</div> : !turns.length ? <div className="hc-welcome"><div className="hc-welcome-heading"><span className="hc-welcome-mark"><img src={sixSubjectIcon} width="28" height="28" alt="" /></span><div><span>{mode==='live'?'DULI · AGENT STUDIO':'本机资料演练'}</span><h1>{mode==='live'?'把问题展开，一起想清楚。':'先跑通一份资料。'}</h1></div></div><p>{mode === "live" ? "引用教材、题目或工作区文件，让独砺 Agent 与你协同拆解、检索并沉淀学习成果。" : "选择资料范围后试跑，查看工具如何读取本机内容。"}</p>{canCompose&&!prompt.trim()&&<div className="hc-start-actions"><button onClick={()=>changeComposer('请帮我梳理这份资料的核心观点，并列出需要进一步核对的问题。',[])}><FileText size={17}/><span><strong>梳理一份资料</strong><small>抓住核心要点，列出待核对问题</small></span><ArrowUpRight size={15}/></button><button onClick={()=>changeComposer('请帮我把这个学习目标拆成可以执行和核对的步骤。',[])}><SlidersHorizontal size={17}/><span><strong>拆解学习目标</strong><small>整理阶段步骤，明确每步交付物</small></span><ArrowUpRight size={15}/></button><button onClick={()=>changeComposer('请帮我精讲这道题目的核心考点、分录逻辑以及常见陷阱。',[])}><BookOpen size={17}/><span><strong>精讲一道真题</strong><small>拆解考点条件、计算过程与易错点</small></span><ArrowUpRight size={15}/></button><button onClick={()=>changeComposer('请帮我检索本机教材中关于长期股权投资转换核算的原页依据。',[])}><Search size={17}/><span><strong>检索本机教材</strong><small>调用只读工具定位原页与准则条款</small></span><ArrowUpRight size={15}/></button></div>}{mode === "live" && !providers.length && <div className="hc-connect-note"><span><i className="hc-note-dot" />尚未连接 AI 模型，配置后即可开始对话与工具调用</span><button onClick={() => w.go("models")}>去配置模型<ArrowUpRight size={14}/></button></div>}</div> : turns.map(turn => <Turn key={turn.id} turn={turn} openLog={()=>setViewTab('logs')} openCandidate={id => void openCandidate(id)} />)}
        </div>
      </div>
      <div id="hc-panel-trace" role="tabpanel" aria-labelledby="hc-tab-trace" hidden={viewTab !== "trace"} className="hc-trace-tabpanel">
        <TracePanel key={selectedId ? "conversation:" + selectedId : legacy ? "legacy:" + legacy.id : "new"} turns={turns} loading={historyLoading} visible={viewTab === "trace"} onOpenCandidate={id => void openCandidate(id)} />
      </div>
      <div id="hc-panel-tools" role="tabpanel" aria-labelledby="hc-tab-tools" hidden={viewTab !== "tools"} className="hc-tool-tabpanel">
        {viewTab === 'tools' && <ToolDirectory key={catalogKey} engine={currentEngine} mode={catalogMode}
          candidateExtension={candidateExtension} duliTools={duliTools} conversationId={selectedId ?? undefined}
          sessionId={catalogSessionId} presetId={currentEngine==='dsh'&&catalogMode==='live'&&!selected?.workItemId?activePresetId||undefined:undefined} selectionPending={catalogPending} />}
      </div>
      <div id="hc-panel-logs" role="tabpanel" aria-labelledby="hc-tab-logs" hidden={viewTab !== "logs"} className="hc-tool-tabpanel">
        {viewTab === 'logs' && <HarnessLog engine={currentEngine} conversationId={selectedId??undefined} sessionId={legacy?.id} liveSession={selectedActive?session??undefined:undefined}/>}
      </div>
      <div className="hc-compose-area">
        {targetError && <p className="hc-inline-error" role="alert">{targetError}</p>}
        {selectedActive && session && <div className="hc-live-state"><span className={active(session) ? "hc-live-dot" : ""} />{status(session)} · {session.message}{session.error && <strong>{harnessErrorText(session.error)}</strong>}</div>}
        {selectedActive && session && !focused && active(session) && <p className="hc-warning">离开页面后会请求停止，请以运行状态显示为准。</p>}
        {selectedActive && sessionError && <div className="hc-inline-error" role="alert">状态未确认：{sessionError} <button onClick={() => void refreshSession()}>查询</button></div>}
        {selectedActive && streamError && <div className="hc-inline-error" role="status">{streamError} <button onClick={() => setStreamVersion(v => v + 1)}>重新连接</button></div>}
        {legacy && active(legacy) && <div className="hc-inline-error">这是一条历史记录，请返回当前对话进行操作。<button onClick={() => void stop(legacy.id)}>请求停止</button></div>}
        {error && <div className="hc-inline-error" role="alert">{error}<button aria-label="关闭提示" onClick={() => setError("")}><X size={14} /></button></div>}
        {notice && <div className="hc-inline-notice" role="status">{notice}<button aria-label="关闭提示" onClick={() => setNotice("")}><X size={14} /></button></div>}
      {(selected?.classroomId||!selected&&classroomDraft)&&<div className="hc-assistant-return"><span>当前练习来自导师课堂</span><button disabled={currentOpen} onClick={()=>{
        const id=selected?.classroomId??classroomDraft?.id;
        const turn=turns.at(-1);
        const question=window.getSelection()?.toString().trim()||(turn?[turn.prompt,turn.result&&'这一步的讲解：'+turn.result].filter(Boolean).join('\n\n'):classroomDraft?.question||prompt);
        if(id&&w.go('mentor'))w.setClassroomReturn({id,prompt:question});
      }}>回课堂讲这一步</button></div>}
      {assistantLink&&selectedId===assistantLink.conversationId&&<div className="hc-assistant-return"><span>你的助手 · {session&&selectedActive?status(session):'执行记录'}</span>
        <button disabled={Boolean(session&&active(session))} onClick={()=>{if(navigation.some(item=>item.id===assistantLink.origin))w.go(assistantLink.origin as Page);else w.go('dashboard');}}>返回原页面</button></div>}
      {selectedActive && session?.toolConsent && session.currentPage && <section className="hc-review">
        <strong>本轮模型请求额外权限</strong><p>{session.providerName} · {session.model}</p>
        {session.toolConsent.calls.map((call,index)=><details key={index}><summary>{call.label}</summary><pre>{call.arguments}</pre></details>)}
        <button className="hc-primary" disabled={confirming||!focused||stopRequested} onClick={()=>void decideTools(true)}>允许本次操作</button>
        <button className="hc-link" disabled={confirming||!focused||stopRequested} onClick={()=>void decideTools(false)}>拒绝并停止</button>
      </section>}
      {selectedActive && currentStep?.bodyJson && session?.status === "awaiting-confirmation" && session.mode === "live" && !session.stopConfirmed && <section className="hc-review">
          <details key={currentStep.id} open={session.directSend||assistantLink?.sessionId===session.id&&currentStep.number===1?true:undefined}><summary><strong>第 {currentStep.number} 步 · 核对外发请求</strong><span>有效至 {date(currentStep.expiresAt)}</span><ChevronDown size={15} /></summary>
            <p>{currentStep.providerName ?? session.providerName} · {currentStep.model ?? session.model} · 输入预计 {currentStep.estimatedInputTokens} token · 输出上限 {currentStep.maxOutputTokens === null ? "未设置（由服务商处理）" : `${currentStep.maxOutputTokens} token`} · {currentStep.estimatedCostMicros === null ? "费用未知" : "预计 $" + (currentStep.estimatedCostMicros / 1_000_000).toFixed(6)}</p>
            {session.reasoningEffort==='off'&&<p>本次模型思考已关闭。</p>}
            {currentStep.bodyJson&&(()=>{try{return JSON.parse(currentStep.bodyJson).include?.includes('reasoning.encrypted_content')?<p>本步骤使用 OpenAI Responses 接口，继续保留所选思考强度。</p>:null;}catch{return null;}})()}
            {assistantPreview&&currentStep.number===1&&assistantLink?.sessionId===session.id&&<><p>已选工具：{assistantPreview.tools.join('、')||'无'} · 携带当前对话 {assistantPreview.context?.previousTurns??0} 轮历史</p>{assistantPreview.resources?.map(resource=><details className="hc-skill-preview" key={resource.key}><summary>资料：{resource.title} · 查看本次内容</summary><pre>{resource.content}</pre></details>)}</>}
            <pre>{currentStep.bodyJson}</pre>{!session.directSend && <label className="hc-check"><input type="checkbox" checked={checkedFor === reviewKey} disabled={!canReview || confirming} onChange={e => setCheckedFor(e.target.checked ? reviewKey : null)} />我已核对准确请求、供应商、模型及费用，同意发送本步骤。</label>}
            <button className="hc-primary" disabled={!canReview || (!session.directSend && checkedFor !== reviewKey) || confirming} onClick={() => void confirmStep()}>{confirming ? "正在发送…" : confirmUncertain && confirmAttempt.current?.key === reviewKey ? "重试同一次确认" : session.directSend?"同意将所选内容发给此模型":"确认并发送"}</button>
            {confirmUncertain && <p className="hc-warning">发送结果尚不确定，请先查询状态；重试使用同一操作。</p>}
          </details>
        </section>}
        {preview?.reviewMemories && <section className="hc-review"><strong>本机找到了相关学习记忆</strong>
          <p>带入后，{preview.provider?.name} 的 {preview.provider?.model} 会收到下列短摘录。</p>
          <MemorySources items={preview.memories??[]}/>
          <div className="hc-send-actions"><button className="hc-primary" disabled={recallBusy||creating||!focused} onClick={()=>void resolveRecall('once')}>{createUncertain?'重试同一次发送':'本次带入并发送'}</button>
          <button className="hc-link" disabled={recallBusy||creating||!focused||createUncertain} onClick={()=>void resolveRecall('skip')}>只发送问题</button>
          <button className="hc-link" disabled={recallBusy||creating||!focused||createUncertain} onClick={()=>void resolveRecall('always')}>以后对此模型自动带入</button></div></section>}
        {preview && !preview.reviewMemories && <section className="hc-review"><details open><summary><strong>确认本轮会话</strong><span>有效至 {date(preview.expiresAt)}</span><ChevronDown size={15} /></summary>
          <p>{engineName(engineOf(preview.input))} · {modeName(preview.input.mode)}{preview.provider ? " · " + preview.provider.name + " · " + preview.provider.model + " · " + preview.provider.pricingLabel : ""}</p>{preview.input.mode === 'live' && <p>思考强度：{(() => { const input = preview.input; if (input.mode !== 'live') return ''; const provider = w.state.providers.find(p => p.id === input.providerId); return provider ? (!usesOpenAiResponsesForTools(provider)&&requiresOpenAiToolReasoningOff(provider))&&validateReasoning(provider,input.reasoningEffort).value==='off'?'关闭（当前工具请求）':reasoningDescription(provider, input.reasoningEffort) : input.reasoningEffort ?? '跟随模型配置'; })()}</p>}<p>携带历史 {preview.context?.previousTurns ?? 0} 轮 · 工具：{preview.tools.join("、")} · 最多 {preview.limits.modelSteps} 步、{preview.limits.minutes} 分钟</p>
          {preview.input.mode==='live'&&engineOf(preview.input)==='dsh'&&w.state.providers.some(p=>p.id===preview.provider?.id&&usesOpenAiResponsesForTools(p))&&<p>工具调用使用 OpenAI Responses 接口，并保留所选思考强度。</p>}
          {preview.scopes.length > 0 && <p>资料范围：{preview.scopes.map(s => s.bookTitle + " PDF " + s.fromPage + "–" + s.toPage + " 页").join("；")}</p>}
          {!!preview.skills?.length && <div><p>本轮选用 {preview.skills.length} 项技能。技能只提供文字指引，原有工具授权规则继续生效。</p>{preview.skills.map(skill => <details className="hc-skill-preview" key={skill.id}><summary>{skill.name} · 版本 {skill.version} · 查看完整正文</summary><pre>{skill.instructions}</pre></details>)}</div>}
          {!!preview.resources?.length && <div><p>本轮选用 {preview.resources.length} 项资源，请核对实际带入的内容。</p>{preview.resources.map(resource => <details className="hc-skill-preview" key={resource.key}><summary>{resource.title} · {resource.version}{resource.truncated ? resource.sentChars === resource.originalChars ? ` · 文字摘录 ${resource.sentChars} 字` : ` · 已摘取 ${resource.sentChars}/${resource.originalChars} 字` : ' · 完整正文'}</summary><pre>{resource.content}</pre></details>)}</div>}
          {preview.notices.map((item, index) => <p className="hc-review-notice" key={index}>{item}</p>)}
          <label className="hc-check"><input type="checkbox" checked={previewConsent} disabled={creating} onChange={e => setPreviewConsent(e.target.checked)} />我已核对执行器、模式、工具、资料范围及限制，同意创建本轮会话。</label>
          <button className="hc-primary" disabled={!previewConsent || creating || currentOpen || (otherOpen && !createUncertain) || Boolean(stateError) || !focused || (!createUncertain && Date.parse(preview.expiresAt) <= now)} onClick={() => void create()}>{creating ? "正在创建…" : createUncertain ? "重试同一次创建" : "同意并启动"}</button>
        </details></section>}
        {!!skillIds.length && skillError && <div className="hc-inline-error" role="alert">{skillError}<button onClick={() => void refreshSkills(currentEngine)}>重新核对技能</button></div>}
        {canCompose ? <div className="hc-composer">
          <ComposerInput value={prompt} markers={markers} skillIds={skillIds} references={references} engine={currentEngine}
            projectId={selected?.projectId ?? null} disabled={createUncertain || creating || preparing}
            placeholder={mode === 'live' ? '写下问题，@ 引用资料，/ 调用技能' : '描述本次演练，@ 引用资料，/ 调用技能'}
            onChange={changeComposer} onSubmit={() => void prepare()} onOpenExtensions={() => w.go('extensions')} />
          {references.filter(reference => !markers.some(marker => marker.kind === 'resource' && referenceKey(marker.reference) === referenceKey(reference))).map(reference => <div className="hc-bound-resource" key={referenceKey(reference)}><span>已选择{reference.kind === 'file' ? '工作区文件 ' + reference.path : reference.kind === 'asset' ? '资产' : '工作流'}</span><button type="button" className="hc-link" onClick={() => { changed(); setReferences(current => current.filter(item => referenceKey(item) !== referenceKey(reference))); }}>移除</button></div>)}

          <div className="hc-composer-bar"><div className="hc-composer-options">
            {selectedId ? <span className="hc-composer-chip hc-engine-badge"><i />{engineName(currentEngine)} · {modeName(mode)}</span> : <><span className="hc-composer-chip hc-engine-badge"><i />DSH</span><label className="hc-select-label hc-pill-select"><Cpu size={13} aria-hidden="true" /><span className="sr-only">运行方式</span><select value={mode} disabled={createUncertain || creating || preparing} onChange={e => { const next = e.target.value as Mode; changed(); setMode(next); if (next !== "live") { if (newEngine !== "dsh") { resetSkills(); setMarkers(current => current.filter(marker => marker.kind !== 'skill')); } setNewEngine("dsh"); } }}><option value="live">使用 AI 模型</option><option value="local-rehearsal">本机演练</option></select></label></>}
            {mode==='live'&&currentEngine==='dsh'&&(lockedPreset||legacyLocked?<span className="hc-composer-chip" title="本会话的预设已锁定"><Sparkles size={12} aria-hidden="true" />{lockedPreset?.name??'原版通用会话'} · 已锁定</span>:<label className="hc-select-label hc-pill-select"><Sparkles size={13} aria-hidden="true" /><span className="sr-only">Agent 预设</span><select aria-label="Agent 预设" value={activePresetId} disabled={presetBusy||preparing||creating||currentOpen||otherOpen||!!selectedId&&detail?.conversation.id!==selectedId} onChange={e=>void selectPreset(e.target.value)}>{presetLibrary?.presets.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>)}
            {mode === "live" && <label className="hc-select-label hc-pill-select hc-model-select"><Layers size={13} aria-hidden="true" /><span className="sr-only">模型</span><select aria-label="模型" value={providerId} disabled={createUncertain || creating || preparing || currentOpen || otherOpen} onChange={e => { changed(); setProviderId(e.target.value);if(providers.find(p=>p.id===e.target.value)?.authMode==='chatgpt-plan')setMaxOutputTokens(null);setOmitOutputLimit(false); setReasoningEffort(undefined); setAcceptUnknownPricing(false); }}><option value="">选择模型</option>{providerId&&!providers.some(provider=>provider.id===providerId)&&<option value={providerId} disabled>原模型当前不可用</option>}{providerGroups.map(group=><optgroup key={group.id} label={group.name}>{group.models.map(provider=><option key={provider.id} value={provider.id}>{provider.name===provider.model?provider.model:provider.name+" · "+provider.model}</option>)}</optgroup>)}</select></label>}
            {mode==="live" && selectedProvider?.authMode==="chatgpt-plan" && <a className="hc-plan-usage" href={planUsageUrl} target="_blank" rel="noreferrer" title="查看此账号的套餐用量">使用 ChatGPT 套餐 ↗</a>}
            {mode === "live" && selectedProvider && ((!usesOpenAiResponsesForTools(selectedProvider)&&requiresOpenAiResponsesForTools(selectedProvider))?<span className="hc-warning">此模型工具调用暂不可用，请选择其他模型。</span>:(!usesOpenAiResponsesForTools(selectedProvider)&&requiresOpenAiToolReasoningOff(selectedProvider))?<label className="hc-check"><input type="checkbox" checked={validateReasoning(selectedProvider,currentOpen?session?.reasoningEffort:reasoningEffort).value==='off'} disabled={createUncertain||creating||preparing||currentOpen||otherOpen} onChange={e=>{changed();setReasoningEffort(e.target.checked?'off':undefined);}}/>本次关闭思考以使用工具</label>:<ReasoningControl compact provider={selectedProvider} value={currentOpen ? session?.reasoningEffort : reasoningEffort} disabled={createUncertain || creating || preparing || currentOpen || otherOpen || Boolean(selected?.workItemId || preview?.input.assignmentId)} onChange={value => { changed(); setReasoningEffort(value); }} />)}
          </div><div className="hc-send-actions"><button type="button" className="hc-quick-trigger" title="引用资料 (@)" aria-label="引用资料" disabled={createUncertain || creating || preparing} onClick={() => { const next = (prompt && !prompt.endsWith(' ') ? prompt + ' @' : prompt + '@'); changeComposer(next, markers); document.querySelector<HTMLTextAreaElement>('.hc-composer-input textarea')?.focus(); }}><AtSign size={14} /></button><button type="button" className="hc-quick-trigger" title="调用技能 (/)" aria-label="调用技能" disabled={createUncertain || creating || preparing} onClick={() => { const next = (prompt && !prompt.endsWith(' ') ? prompt + ' /' : prompt + '/'); changeComposer(next, markers); document.querySelector<HTMLTextAreaElement>('.hc-composer-input textarea')?.focus(); }}><Terminal size={14} /></button>{currentOpen && <button className="hc-stop" disabled={Boolean(stoppingId)} onClick={() => void stop(session!.id)}><CircleStop size={15} />{stoppingId ? "停止中" : "停止"}</button>}<button className="hc-send" aria-label={mode==="live"?"发送消息":"准备本轮演练"} title={mode==="live"?"发送消息":"准备本轮演练"} disabled={recallBusy || !!preview?.reviewMemories || presetBusy || preparing || creating || currentOpen || otherOpen || createUncertain || !prompt.trim() || Boolean(currentComponentError) || !currentComponent?.installed || !currentComponent.available || !sessions || Boolean(stateError)} onClick={() => void prepare()}><ArrowUp size={17} /></button></div></div>
        </div> : <div className="hc-readonly">{selected?.workItemId ? <>这是任务的专用执行记录。{currentOpen&&selectedActive&&<button className="hc-stop" onClick={()=>void stop(session!.id)} disabled={!!stoppingId}>停止本次执行</button>}<button className="hc-link" onClick={()=>w.go('workforce')}>返回任务</button>{workflowBack?.conversationId===selectedId && <button className="hc-link" onClick={()=>{w.setWorkflowSelection({workflowId:workflowBack.workflowId,runId:workflowBack.runId});w.go('workflows');}}>返回工作流</button>}</> : currentEngine==="openhands" ? "此执行器已移除，历史对话和日志仍可查看。" : legacy ? "早期记录仅供阅读；新对话需要重新授权。" : selectedId && !selected ? "正在读取对话…" : "已归档对话仅供阅读，恢复后可继续。"}</div>}
        <div className="hc-compose-foot"><span>{currentComponentError || !currentComponent?.available || !currentComponent.installed ? <button className="hc-link" onClick={() => setDialog({ kind: "settings" })}><i className="hc-foot-dot" />{engineName(currentEngine)} 环境未就绪 · 查看状态</button> : mode === "live" ? (selected?.workItemId?"任务按步骤核对":"直接发送 · 涉及私人资料或写入时确认") : "本机演练仅支持 DSH · 不调用使用 AI 模型"}</span><span className="hc-shortcuts"><kbd>Enter</kbd> 发送 · <kbd>Shift + Enter</kbd> 换行</span></div>
      </div>
    </section>
    {dialog && <div className="hc-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !dialogBusy) setDialog(null); }}><section ref={dialogRef} className={"hc-modal hc-dialog-" + dialog.kind} role="dialog" aria-modal="true" aria-labelledby="hc-dialog-title" aria-describedby="hc-dialog-description" onKeyDown={e => {
      if (e.key === "Escape" && !dialogBusy) { e.stopPropagation(); setDialog(null); return; }
      if (e.key !== "Tab") return;
      const controls = [...e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]")];
      if (!controls.length) return;
      if (e.shiftKey && document.activeElement === controls[0]) { e.preventDefault(); controls.at(-1)?.focus(); }
      else if (!e.shiftKey && document.activeElement === controls.at(-1)) { e.preventDefault(); controls[0].focus(); }
    }}>
      <div className="hc-modal-head"><div className="hc-modal-heading"><span className="hc-modal-symbol">{dialog.kind === "settings" ? <SlidersHorizontal size={21}/> : dialog.kind === "project" || dialog.kind === "move" ? <Folder size={21}/> : dialog.kind === "candidate" ? <FileText size={21}/> : <MessageSquare size={21}/>}</span><div><h2 id="hc-dialog-title">{dialog.kind === "assistant" ? "助手委派" : dialog.kind === "settings" ? "运行设置" : dialog.kind === "candidate" ? dialog.candidate.title : dialog.kind === "project" ? dialog.id ? "重命名项目" : "新建项目" : dialog.kind === "conversation" ? "新建对话" : dialog.kind === "rename" ? "重命名对话" : "移动到项目"}</h2><p id="hc-dialog-description">{dialogDescriptions[dialog.kind]}</p></div></div><button className="hc-icon-button" aria-label="关闭" disabled={dialogBusy||creating} onClick={() => setDialog(null)}><X size={18} /></button></div>
      {error && <p className="hc-warning" role="alert">{error}</p>}
      {dialog.kind === "assistant" ? <><div className="hc-dialog-form hc-assistant-form">
        {dialog.recovery?.previewId?<p>上次准备结果尚未确认。重试会核对同一次操作，使用原先的执行设置。</p>:<>
        <label>任务内容<textarea data-dialog-focus rows={5} value={dialog.prompt} onChange={e=>setDialog({...dialog,prompt:e.target.value})}/></label>
        <label>会话<select aria-label="委派会话" value={dialog.conversationId} disabled={Boolean(dialog.recovery)} onChange={e=>{
          const conversation=workspace?.conversations.find(c=>c.id===e.target.value);
          setDialog({...dialog,conversationId:e.target.value,projectId:conversation?.projectId??'',engine:conversation?engineOf(conversation):dialog.engine,providerId:'',acceptUnknownPricing:false,reasoningOff:false});
        }}><option value="">新建会话</option>{workspace?.conversations.filter(c=>!c.archived&&c.mode==='live'&&!c.workItemId).map(c=><option key={c.id} value={c.id}>{c.title} · {workspace.projects.find(p=>p.id===c.projectId)?.name??'个人空间'} · {engineName(engineOf(c))}</option>)}</select></label>
        {!dialog.conversationId&&<><label>项目<select value={dialog.projectId} disabled={Boolean(dialog.recovery)} onChange={e=>setDialog({...dialog,projectId:e.target.value})}><option value="">个人空间</option>{workspace?.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <span>执行器 · DSH</span></>}
        <label>模型<select aria-label="委派模型" value={dialog.providerId} onChange={e=>setDialog({...dialog,providerId:e.target.value,acceptUnknownPricing:false,reasoningOff:false})}><option value="">选择模型</option>
          {groupProviders(allProviders.filter(p=>providerSupportsHarness(p,dialog.engine))).map(group=><optgroup key={group.id} label={group.name}>{group.models.map(p=><option value={p.id} key={p.id}>{p.name===p.model?p.model:p.name+' · '+p.model}</option>)}</optgroup>)}</select></label>
        {dialog.providerId&&allProviders.some(p=>p.id===dialog.providerId&&!p.pricing&&p.authMode!=='chatgpt-plan')&&<label className="hc-check"><input type="checkbox" checked={dialog.acceptUnknownPricing} onChange={e=>setDialog({...dialog,acceptUnknownPricing:e.target.checked})}/>我了解当前模型费用未知。</label>}
        {allProviders.some(p=>p.id===dialog.providerId&&(!usesOpenAiResponsesForTools(p)&&requiresOpenAiResponsesForTools(p)))&&<p className="hc-warning">此模型的工具调用需要 Responses 接口，当前 Harness 暂不支持。请选择其他模型。</p>}
        {allProviders.some(p=>p.id===dialog.providerId&&(!usesOpenAiResponsesForTools(p)&&requiresOpenAiToolReasoningOff(p)))&&<label className="hc-check"><input type="checkbox" checked={dialog.reasoningOff} onChange={e=>setDialog({...dialog,reasoningOff:e.target.checked})}/>本次工具执行关闭模型思考（此模型的工具请求需要关闭思考）</label>}
        <p>工具：{dialog.engine==='dsh'?'独砺原生工具及当前执行器可用工具':'当前执行器可用工具'}。完整工具与准确请求将在准备后显示。</p>
        {dialog.task.references?.length?<div><p>本次资料</p>{dialog.task.references.map((reference,index)=><div className="hc-bound-resource" key={JSON.stringify(reference)}><span>{reference.kind==='file'?'工作区文件 '+reference.path:reference.kind==='asset'?'资产 '+reference.assetId:'工作流 '+reference.id}</span><button className="hc-link" onClick={()=>setDialog({...dialog,task:{...dialog.task,references:dialog.task.references?.filter((_,i)=>i!==index)}})}>移除</button></div>)}</div>:<p>本次没有附加资料。</p>}
        </>}
      </div><div className="hc-dialog-actions"><button disabled={dialogBusy||creating} onClick={()=>setDialog(null)}>取消</button>
        <button className="hc-primary" disabled={dialogBusy||creating||!workspace||Boolean(workspaceError)} onClick={()=>void prepareAssistant()}>{dialogBusy||creating?'正在准备…':dialog.recovery?.previewId?'核对同一次准备':'准备并核对请求'}</button></div></>
      : dialog.kind === "settings" ? <div className="hc-settings">
        {currentEngine === "dsh" && <section className="hc-environment-card"><h3>运行环境</h3><div className="hc-environment-name"><Bot size={24}/><div><strong>{engineName(currentEngine)}</strong><span>{currentComponent?.installed && currentComponent.available ? "组件已准备" : "等待准备组件"}</span></div></div><p>{currentComponentError ? "无法读取状态：" + currentComponentError : currentComponent?.message ?? "正在检查组件和 Docker…"}</p>{currentComponent?.error && <details className="hc-component-detail"><summary>查看诊断信息</summary><code>{currentComponent.error}</code></details>}
          <div className="hc-setting-actions"><button onClick={() => void refreshComponent()}><RotateCw size={14} />刷新状态</button>{currentEngine === "dsh" && currentComponent?.available && !currentComponent.installed && <button disabled={installing || currentComponent.installing || Boolean(currentComponentError)} onClick={() => void install()}>{installing || currentComponent.installing ? "准备中…" : "准备 DSH 组件"}</button>}</div>
          {currentComponent && !currentComponent.available && <p className="hc-muted">请检查 Docker Desktop 与 Linux 容器。其他学习功能仍可使用。</p>}
        </section>}
        <section className="hc-session-settings"><h3>本次对话设置</h3>{(selected?.workItemId || preview?.input.assignmentId) && <p className="hc-muted">这次设置来自任务分工，修改时请返回“任务与助手”。</p>}<p>{selectedId ? "当前对话：" + engineName(currentEngine) + " · " + modeName(mode) + "。执行器和方式在创建对话时确定。" : "创建后，当前对话会一直使用所选的运行方式。"}</p><fieldset className="hc-settings-fields" disabled={createUncertain || creating || preparing || currentOpen || otherOpen || !!selected?.workItemId || !!preview?.input.assignmentId}>
          <label>每次回答的长度限制（选填，token）<input type="number" min={1} max={1000000} step={1} value={maxOutputTokens ?? ""} disabled={createUncertain||(mode==='live'&&(omitOutputLimit||selectedProvider?.authMode==='chatgpt-plan'))} onChange={e => { changed(); setMaxOutputTokens(e.target.value === "" ? null : Number(e.target.value)); }} /></label><p className="hc-muted">{mode==='live'&&selectedProvider?.authMode==='chatgpt-plan'?'ChatGPT 套餐由 OpenAI 决定回答长度。':mode==='live'&&selectedProvider?.maxOutputTokens?'该模型已保存的上限为 '+selectedProvider.maxOutputTokens+' token，思考和正文可能共用额度。':'留空沿用模型设置，模型未设置时由供应商决定。'}</p>
          {mode==='live'&&selectedProvider?.maxOutputTokens!=null&&<label className="hc-check"><input type="checkbox" checked={omitOutputLimit} onChange={e=>{changed();setOmitOutputLimit(e.target.checked);if(e.target.checked)setMaxOutputTokens(null);}}/>仅本轮不设输出上限</label>}
          {mode === "live" ? <><p className="hc-muted">工具由本会话的 Agent 预设决定，可在“工具目录”查看。</p>
            {sharing?.id===providerId&&sharing&&<label className="hc-check"><input type="checkbox" checked={sharing.enabled} onChange={e=>void changeSharing(providerId,sharing.binding,e.target.checked).catch(err=>setError(err.message))}/>允许自动发送相关记忆给当前模型</label>}
            {selectedProvider && !selectedProvider.pricing && selectedProvider.authMode!=='chatgpt-plan' && <p className="hc-muted">当前模型未登记费率，费用以供应商账单为准。</p>}
            {!providers.length && <p className="hc-warning">还没有可用的模型，请先到“AI 模型设置”添加通用接口连接。</p>}
          </> : <><p className="hc-muted">试运行会读取你选择的本机资料，回答使用模拟内容。</p><label>演练查询<input value={query} maxLength={120} onChange={e => { changed(); setQuery(e.target.value); }} /></label><p>资料年度 2026 · 当前目标 {targetYear} · 合计 {totalPages} / 120 页</p>
            {targetYear !== 2026 && <label className="hc-check"><input type="checkbox" checked={allowReferenceYear} onChange={e => { changed(); setAllowReferenceYear(e.target.checked); }} />我了解年份不同，仅作基础参考。</label>}
            {scopes.map((scope, index) => <div className="hc-scope" key={index}><label>书籍<select value={scope.bookId} onChange={e => { changed(); setScopes(old => old.map((s, i) => i === index ? { ...s, bookId: e.target.value as BookId, fromPage: 1, toPage: 1 } : s)); }}>{(Object.keys(books) as BookId[]).map(id => <option key={id} value={id}>{catalog.find(book => book.id === id)?.title ?? books[id]}</option>)}</select></label><label>起始页<input type="number" min={1} max={10000} value={scope.fromPage} onChange={e => { changed(); setScopes(old => old.map((s, i) => i === index ? { ...s, fromPage: Number(e.target.value) } : s)); }} /></label><label>结束页<input type="number" min={1} max={10000} value={scope.toPage} onChange={e => { changed(); setScopes(old => old.map((s, i) => i === index ? { ...s, toPage: Number(e.target.value) } : s)); }} /></label>{scopes.length > 1 && <button onClick={() => { changed(); setScopes(old => old.filter((_, i) => i !== index)); }}>移除</button>}</div>)}
            <button className="hc-link" disabled={scopes.length >= 6} onClick={() => { changed(); setScopes(old => [...old, { bookId: "accounting", fromPage: 1, toPage: 1 }]); }}>＋ 增加范围</button>
          </>}
          {workspace?.extensions?.map(extension => <details className="hc-extension" key={extension.id}><summary>{extension.name} · {extension.version}</summary><p>{extension.source} · {extension.license} · {extension.installed ? "已安装" : "未安装"}</p><p>权限：{extension.permissions.join("、")} · 工具：{extension.tools.join("、")}</p><p className="hc-extension-hash">SHA-256 {extension.sha256}</p></details>)}
        </fieldset></section>
      </div> : dialog.kind === "candidate" ? <div className="hc-candidate"><p>本地待确认文稿 · 尚未写入正式学习资料</p><pre>{dialog.candidate.content}</pre><a className="hc-primary" href={"/api/harness/candidates/" + encodeURIComponent(dialog.candidate.id) + "/download"} download>下载 Markdown</a></div> : <><div className="hc-dialog-form">
        {(dialog.kind === "project" || dialog.kind === "conversation" || dialog.kind === "rename") && <label>名称<input data-dialog-focus autoFocus maxLength={dialog.kind === "project" ? 80 : 100} value={dialog.value} onChange={e => setDialog({ ...dialog, value: e.target.value })} onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void saveDialog(); }} /></label>}
        {dialog.kind === 'project' && !dialog.id && <div className="hc-workspace-choices">
          <div className={"hc-workspace-option " + (dialog.workspaceMode !== 'custom' ? 'is-selected' : '')}><label><input type="radio" name="project-workspace" checked={dialog.workspaceMode !== 'custom'} onChange={() => setDialog({ ...dialog, workspaceMode: 'default' })}/><strong>默认工作区</strong></label>
            <p>{dialog.locationLoading ? '正在读取路径…' : dialog.location?.defaultPath ?? '路径暂时无法读取'}</p>
            {dialog.locationError && <p role="alert">{dialog.locationError} <button type="button" className="hc-link" onClick={() => dialog.operationId && loadProjectLocation(dialog.operationId)}>重试</button></p>}
          </div>
          <div className={"hc-workspace-option " + (dialog.workspaceMode === 'custom' ? 'is-selected' : '')}><label><input type="radio" name="project-workspace" checked={dialog.workspaceMode === 'custom'} onChange={() => setDialog({ ...dialog, workspaceMode: 'custom' })}/><strong>自定义工作区</strong></label>
            <p>选择或填写电脑上的文件夹，项目将在这里查找你选择的文件。</p>
            <div className="hc-custom-location"><input aria-label="自定义工作区路径" placeholder="输入文件夹完整路径" value={dialog.workspacePath ?? ''} onFocus={() => setDialog({ ...dialog, workspaceMode: 'custom' })} onChange={e => setDialog({ ...dialog, workspaceMode: 'custom', workspacePath: e.target.value })}/>
              {dialog.location?.canPickDirectory && <button type="button" disabled={dialog.pickerBusy || dialogBusy} onClick={() => dialog.operationId && void pickProjectFolder(dialog.operationId)}>{dialog.pickerBusy ? '正在选择…' : '选择文件夹'}</button>}</div>
          </div>
        </div>}
        {dialog.kind === "conversation" && <><label>运行方式<select value={dialog.mode} onChange={e => { const next = e.target.value as Mode; setDialog({ ...dialog, mode: next, engine: next === "live" ? dialog.engine : "dsh" }); }}><option value="live">使用 AI 模型</option><option value="local-rehearsal">本机试运行</option></select></label></>}
        {(dialog.kind === "conversation" || dialog.kind === "move") && <label>项目<select value={dialog.projectId} onChange={e => setDialog({ ...dialog, projectId: e.target.value })}><option value="">不放入项目</option>{workspace?.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>}
      </div><div className="hc-dialog-actions"><button onClick={() => setDialog(null)}>取消</button><button className="hc-primary" disabled={dialogBusy || (dialog.kind === 'project' && !!dialog.pickerBusy)} onClick={() => void saveDialog()}>{dialogBusy ? "正在保存…" : dialog.kind === "project" && !dialog.id ? "创建项目" : dialog.kind === "conversation" ? "创建对话" : dialog.kind === "move" ? "移动对话" : "保存修改"}</button></div></>}
    </section></div>}
  </div>;
}
