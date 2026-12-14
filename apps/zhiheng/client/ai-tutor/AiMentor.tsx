import { useEffect, useRef, useState } from "react";
import type {
  AiPreview,
  AiPreviewInput,
  AiTutorResult,
  RetrievalEvidence,
  RetrievalResult,
  RetrievalStatus,
} from "../../shared/ai-contracts";
import { subjects } from "../../shared/contracts";
import { unitNames } from "../../shared/p2-contracts";
import LegacyMentor from "../pages/Mentor";
import { api, useWorkspace } from "../workspace";
import AiResult from "./AiResult";
import {ComparisonEditor,RuleColumns} from './RuleComparison';
import {comparisonSchema,newComparison,requestsComparison,resolveRulePair} from '../../shared/rule-comparison';
import type { AiState } from "./types";
import { usd } from "./types";
import type {TeacherProfile} from '../../shared/teachers';
import "./ai.css";

const modes: {
  id: AiPreviewInput["mode"];
  title: string;
  description: string;
}[] = [
  { id: "concept", title: "概念讲解", description: "从定义和适用条件开始" },
  { id: "socratic", title: "启发提问", description: "循序提问，自己推理" },
  { id: "reviewer", title: "思路复盘", description: "检查条件、依据和结论" },
  { id: "planner", title: "学习规划", description: "根据你的情况提出建议" },
];
const profiles: {
  id: AiPreviewInput["profileFields"][number];
  label: string;
}[] = [
  { id: "foundation", label: "基础情况" },
  { id: "stage", label: "考试阶段" },
  { id: "targetYear", label: "目标年度" },
  { id: "subjects", label: "报考科目与试卷" },
  { id: "availableTime", label: "可用学习时间" },
  { id: "learningEvidence", label: "近期学习记录" },
];
const profileLabels: Record<string, string> = {
  foundation: "基础情况", stage: "考试阶段", targetYear: "目标年份",
  subjects: "报考科目与试卷", availableTime: "可用学习时间", learningEvidence: "近期学习记录",
  weekdayMinutes: "工作日每天分钟数", weekendMinutes: "周末每天分钟数", dailyMinutes: "每天分钟数",
  unavailableWeekdays: "不学习的星期", examDate: "考试日期", attemptId: "记录编号", unit: "科目",
  year: "年份", version: "内容版本", objectiveScore: "客观题得分", objectiveMax: "客观题满分",
  hasSelfAssessment: "已填写主观题自评", nextReviewDate: "下次复习日期",
};
const profileValues: Record<string, string> = {
  new: "零基础", some: "有一些基础", experienced: "有较多学习经验", unspecified: "未填写",
  professional: "专业阶段", comprehensive: "综合阶段",
  ...unitNames,
};
const previewWarningText: Record<string, string> = {
  '只发送下方预览的请求体；密钥仅在服务器认证头中使用，不显示、不发送给其他域名。': '本次发送下方列出的内容。密钥只用于连接所选模型服务商。',
  'OCR与公式/表格尚未经专业校对；引用通过不等于语义或法规已核验。': '识别文字、公式和表格可能有误，请结合教材原页核对讲解与法规。',
  '备用供应商仅在主请求明确尚未发送时使用，未知结果不自动重发。': '主模型的请求确认尚未发出时，才会使用你同意的备用模型。结果未确认时系统不会自动重发。',
};
function readableProfile(value: unknown, field = ""): string {
  if (value === null || value === undefined) return "未填写";
  if (Array.isArray(value)) {
    if (!value.length) return "无";
    if (field === "unavailableWeekdays") {
      const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
      return value.map((day) => weekdays[Number(day)] ?? String(day)).join("、");
    }
    return value.map((item) => readableProfile(item)).join("\n");
  }
  if (typeof value === "object")
    return Object.entries(value).map(([key, item]) => `${profileLabels[key] ?? key}：${readableProfile(item, key)}`).join("，");
  if (typeof value === "boolean") return value ? "是" : "否";
  return profileValues[String(value)] ?? String(value);
}
const toggle = <T,>(list: T[], v: T) =>
  list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
const requestOutputLimit = (body?: string) => {
  try {
    if (!body) return "查看完整请求详情";
    const data = JSON.parse(body),
      value =
        data.max_completion_tokens ??
        data.max_tokens ??
        data.max_output_tokens ??
        data.options?.num_predict;
    return typeof value === "number"
      ? `${value} token`
      : "未设置（由服务商处理）";
  } catch {
    return "查看完整请求详情";
  }
};
type PendingRequest = {
  previewId: string;
  operationId: string;
  cancelRequested: boolean;
};
const pendingKey = "duli-ai-pending-v1";

export default function AiMentor({comparisonOnly=false}:{comparisonOnly?:boolean}) {
  const w = useWorkspace(),
    providers = w.state.providers.filter((p) => p.enabled);
  const [teachers,setTeachers]=useState<TeacherProfile[]>([]),[teacherError,setTeacherError]=useState('');
  async function loadTeachers(){try{setTeachers(await api<TeacherProfile[]>('/ai/teachers'));setTeacherError('');}catch(reason){setTeacherError((reason as Error).message);}}
  useEffect(()=>{let active=true;api<TeacherProfile[]>('/ai/teachers').then(value=>{if(active)setTeachers(value);}).catch(reason=>{if(active)setTeacherError(reason.message);});return()=>{active=false;};},[]);
  const [input, setInput] = useState<AiPreviewInput>({
    question: w.prompt ?? "",
    ...(comparisonOnly||requestsComparison(w.prompt??'')?{comparison:newComparison()}:{}),
    year: 2026,
    mode: comparisonOnly?"reviewer":"concept",
    providerId: providers[0]?.id ?? "",
    fallbackProviderIds: [],
    evidenceIds: [],
    profileFields: [],
    maxOutputTokens: null,
    allowReferenceYear: false,
    acceptUnknownPricing: false,
  });
  const [stage, setStage] = useState<
    "question" | "evidence" | "preview" | "history"
  >("question");
  const [query, setQuery] = useState(""),
    [selectedSubjects, setSubjects] = useState<
      ("accounting" | "audit" | "finance" | "strategy" | "law" | "tax")[]
    >(w.state.profile.subjects),
    [strategy, setStrategy] = useState<"hybrid" | "lexical" | "vector">(
      "hybrid",
    );
  const [searchResult, setSearchResult] = useState<RetrievalResult | null>(
      null,
    ),
    [candidates, setCandidates] = useState<RetrievalEvidence[]>([]),
    [state, setState] = useState<AiState | null>(null),
    [preview, setPreview] = useState<AiPreview | null>(null),
    [result, setResult] = useState<AiTutorResult | null>(null);
  const [dirty, setDirty] = useState(!!w.prompt),
    [pending, setPending] = useState(false),
    [generating, setGenerating] = useState(false),
    [consent, setConsent] = useState(false),
    [resolved, setResolved] = useState(false),
    [attempted, setAttempted] = useState(false),
    [cancelRequested, setCancelRequested] = useState(false),
    [error, setError] = useState(""),
    [legacy, setLegacy] = useState(false),
    [pollStopped, setPollStopped] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [pendingRequest, setPendingRequest] = useState<PendingRequest | null>(
    () => {
      try {
        return JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
      } catch {
        return null;
      }
    },
  );
  const operation = useRef<string>(crypto.randomUUID()),
    abort = useRef<AbortController | null>(null),
    polling = useRef(false),
    pollCount = useRef(0),
    previewRef = useRef<AiPreview | null>(null);
  const chosen = candidates.filter((e) => input.evidenceIds.includes(e.id)),
    chars = chosen.reduce((n, e) => n + e.text.length, 0);
  useEffect(() => {
    if (!dirty || legacy) return;
    w.setNavigationGuard(() =>
      window.confirm(
        "导师问题或资料选择尚未完成，离开将丢失当前草稿。确定继续吗？",
      ),
    );
    const before = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", before);
    return () => {
      w.setNavigationGuard(null);
      window.removeEventListener("beforeunload", before);
    };
  }, [dirty, legacy]);
  async function refreshAi() {
    if (polling.current) return;
    polling.current = true;
    try {
      setState(await api<AiState>("/ai/state"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      polling.current = false;
    }
  }
  useEffect(() => {
    void refreshAi();
  }, []);
  useEffect(() => {
    if (!state?.retrieval.building) return;
    const timer = window.setInterval(() => {
      if (++pollCount.current > 200) {
        setPollStopped(true);
        window.clearInterval(timer);
        return;
      }
      void refreshAi();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [!!state?.retrieval.building]);
  function savePending(value: PendingRequest | null) {
    setPendingRequest(value);
    try {
      if (value) sessionStorage.setItem(pendingKey, JSON.stringify(value));
      else sessionStorage.removeItem(pendingKey);
    } catch {
      /* no credential or body is stored */
    }
  }
  function clearPreview() {
    const old = previewRef.current;
    previewRef.current = null;
    setPreview(null);
    setConsent(false);
    setResolved(false);
    setAttempted(false);
    setCancelRequested(false);
    if (old) {
      savePending(null);
      void api(`/ai/previews/${old.id}/revoke`, "POST", {
        revision: old.revision,
      }).catch(() =>
        w.setToast("旧预览撤回未确认，可使用“撤回全部预览”重试。"),
      );
    }
  }
  function change(patch: Partial<AiPreviewInput>) {
    clearPreview();
    setInput((v) => ({ ...v, ...patch, ...(patch.mode==='planner'?{comparison:undefined}:{}) }));
    setDirty(true);
    setError("");
  }
  useEffect(()=>{
    const receive=(event:Event)=>{const text=(event as CustomEvent).detail;
      if(typeof text!=='string'||pending||generating)return;
      change({question:text,...(requestsComparison(text)?{comparison:newComparison(),mode:'reviewer',evidenceIds:[],profileFields:[]}:{})});setStage('question');
    };
    window.addEventListener('duli:assistant-mentor',receive);
    return()=>window.removeEventListener('duli:assistant-mentor',receive);
  });
  function chooseTeacher(id:string){
    const teacher=teachers.find(item=>item.id===id);
    if(!teacher){change({teacherId:undefined,teacherRevision:undefined});return;}
    const providerId=teacher.providerId?(providers.some(provider=>provider.id===teacher.providerId)?teacher.providerId:''):input.providerId;
    change({teacherId:teacher.id,teacherRevision:teacher.revision,mode:teacher.mode,providerId,fallbackProviderIds:input.fallbackProviderIds.filter(value=>value!==providerId)});
  }
  function changeSearch() {
    clearPreview();
    setSearchResult(null);
    setCandidates([]);
    setInput((v) => ({ ...v, evidenceIds: [] }));
    setDirty(true);
    setError("");
  }
  async function build() {
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const retrieval = await api<RetrievalStatus>(
        "/ai/retrieval/build",
        "POST",
        {},
      );
      setState((v) => (v ? { ...v, retrieval } : v));
      pollCount.current = 0;
      setPollStopped(false);
      await refreshAi();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function search() {
    if (!query.trim() || query.trim().length < 2) {
      setError("请输入至少两个字，方便查找教材。");
      return;
    }
    if (!selectedSubjects.length) {
      setError("请至少选择一门要搜索的科目。");
      return;
    }
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const r = await api<RetrievalResult>("/ai/retrieval/search", "POST", {
        query: query.trim(),
        year: input.year,
        subjects: selectedSubjects,
        limit: 12,
        strategy,
      });
      clearPreview();
      setSearchResult(r);
      setCandidates(r.evidence);
      setInput((v) => ({ ...v, evidenceIds: [] }));
      setDirty(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function prepare() {
    if (!input.question.trim()) {
      setStage("question");
      setError("请先写下你想问的问题。");
      return;
    }
    if (!input.providerId) {
      setStage("question");
      setError("请先到“AI 模型设置”添加并启用模型。");
      return;
    }
    if(input.comparison){
      const checked=comparisonSchema.safeParse(input.comparison);
      if(!checked.success){setStage('question');setError('请核对两边的日期，填写完整的条文信息，或移除缺少依据的一侧。');return;}
      const sides=resolveRulePair(checked.data);
      if(!sides.original.source&&!sides.revised.source){setStage('question');setError('两个时点均缺少适用依据。请补充原题或新版条文后再生成。');return;}
    }
    if (!input.comparison&&input.mode !== "planner" && !input.evidenceIds.length) {
      setStage("evidence");
      setError("请先搜索教材并勾选至少一条资料。学习规划可跳过这一步。");
      return;
    }
    if (
      input.mode === "planner" &&
      (!input.profileFields.includes("subjects") ||
        !input.profileFields.includes("availableTime"))
    ) {
      setStage("question");
      setError("学习规划需要勾选“报考科目与试卷”和“可用学习时间”。");
      return;
    }
    if (chars > 6500) {
      setStage("evidence");
      setError("所选教材内容超过 6500 字，请减少所选资料。");
      return;
    }
    if (
      input.maxOutputTokens !== null &&
      (!Number.isInteger(input.maxOutputTokens) ||
        input.maxOutputTokens < 1 ||
        input.maxOutputTokens > 1000000)
    ) {
      setStage("question");
      setShowAdvanced(true);
      setError("回答长度上限可留空，或填写 1 至 1000000。");
      return;
    }
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      clearPreview();
      const p = await api<AiPreview>("/ai/previews", "POST", input);
      previewRef.current = p;
      setPreview(p);
      setConsent(false);
      setResolved(false);
      setAttempted(false);
      setCancelRequested(false);
      operation.current = crypto.randomUUID();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function generate() {
    if (
      !preview ||
      !consent ||
      pending ||
      resolved ||
      cancelRequested ||
      !w.beginMutation()
    )
      return;
    setPending(true);
    setGenerating(true);
    setAttempted(true);
    setError("");
    savePending({
      previewId: preview.id,
      operationId: operation.current,
      cancelRequested: false,
    });
    abort.current = new AbortController();
    try {
      const r = await api<AiTutorResult>(
        "/ai/generate",
        "POST",
        {
          previewId: preview.id,
          revision: preview.revision,
          payloadHash: preview.payloadHash,
          operationId: operation.current,
        },
        abort.current.signal,
      );
      setResult(r);
      setResolved(true);
      setDirty(false);
      savePending(null);
      await refreshAi();
      await w.refresh().catch(() => {});
    } catch (e) {
      const err = e as Error;
      setError(
        err.name === "AbortError"
          ? "已请求停止。请求可能已经发出，请刷新历史查看结果；未知结果保留待核对状态，不自动重发。"
          : `${err.message}。请先查询这次请求的结果。重试会沿用同一操作记录，系统不会自动发起新请求。`,
      );
      await refreshAi();
    } finally {
      abort.current = null;
      setGenerating(false);
      setPending(false);
      w.endMutation();
    }
  }
  async function cancel() {
    setCancelRequested(true);
    if (preview)
      savePending({
        previewId: preview.id,
        operationId: operation.current,
        cancelRequested: true,
      });
    abort.current?.abort();
    try {
      await api(`/ai/requests/${operation.current}/cancel`, "POST", {});
      w.setToast("已请求停止；已经发出的内容不能追回，未知用量保持待核对。");
    } catch (e) {
      setError((e as Error).message);
    }
    await refreshAi();
  }
  async function revoke(all: boolean) {
    try {
      if (all) await api("/ai/revoke-all", "POST", {});
      else if (preview)
        await api(`/ai/previews/${preview.id}/revoke`, "POST", {
          revision: preview.revision,
        });
      else return;
      previewRef.current = null;
      setPreview(null);
      setConsent(false);
      savePending(null);
      if (generating) {
        setCancelRequested(true);
        abort.current?.abort();
      }
      w.setToast("已撤回后续发送；供应商已经接收的内容无法追回。");
      await refreshAi();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function openResult(id: string) {
    try {
      setError("");
      setResult(await api<AiTutorResult>(`/ai/results/${id}`));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function restorePending() {
    if (!pendingRequest) return;
    if (
      dirty &&
      !window.confirm("恢复上次预览会替换当前导师草稿，确定继续吗？")
    )
      return;
    try {
      const p = await api<AiPreview>(
        `/ai/previews/${pendingRequest.previewId}`,
      );
      previewRef.current = p;
      setPreview(p);
      setInput(p.input);
      setSearchResult(null);
      setCandidates(p.evidence);
      operation.current = pendingRequest.operationId;
      setConsent(true);
      setAttempted(true);
      setResolved(false);
      setCancelRequested(pendingRequest.cancelRequested);
      setDirty(true);
      setError("已恢复上次发送前的内容，可以查询这次请求。系统不会自动发送。");
    } catch (e) {
      setError((e as Error).message + " 请查看导师历史或撤回全部预览。");
    }
  }
  function legacyToggle() {
    if (w.confirmNavigation()) {
      setLegacy(!legacy);
    }
  }
  if (legacy)
    return (
      <>
        <div className="at-legacy-bar">
          <p>发送前请检查你的问题和选择的模型。</p>
          <button className="secondary" onClick={legacyToggle}>
            返回教材问答
          </button>
        </div>
        <LegacyMentor />
      </>
    );
  return (
    <div className={"at-workspace tutor-studio tutor-stage-" + stage}>
      <header className="tutor-heading">
        <div>
          <h1>AI 学习导师</h1>
          <p>提出问题，选择教材，再检查要发送的内容。</p>
        </div>
        {!comparisonOnly&&<button className="secondary" disabled={pending} onClick={legacyToggle}>
          自由问答（旧版）
        </button>}
      </header>
      <nav className="tutor-stage-nav" aria-label="导师工作步骤">
        {(
          [
            { id: "question", label: "提出问题" },
            { id: "evidence", label: "选择教材" },
            { id: "preview", label: "发送与回答" },
            { id: "history", label: "历史记录" },
          ] as const
        ).filter(item=>!input.comparison||item.id!=='evidence').map((item) => (
          <button
            key={item.id}
            aria-pressed={stage === item.id}
            onClick={() => setStage(item.id)}
          >
            {item.label}
            {item.id === "evidence" && input.evidenceIds.length > 0 && (
              <span>{input.evidenceIds.length}</span>
            )}
          </button>
        ))}
      </nav>
      {stage === "evidence" && <details className="at-search-settings">
        <summary>教材搜索状态与高级设置</summary>
        <div className="at-banner">
          <div>
            <strong>本机教材搜索</strong>
            <p>{state?.retrieval.notice ?? "正在读取搜索状态…"}</p>
            <small>语义搜索不保证优于关键词搜索。30 处章节起始页为估计位置，请以教材原页为准。</small>
          </div>
          <div>
            <span className="at-chip">{state?.retrieval.vectorReady ? "语义搜索可用" : "语义搜索未准备"}</span>
            <button className="text-button" onClick={() => void refreshAi()}>刷新状态</button>
          </div>
        </div>
        {state?.retrieval.degradedReason && <p className="at-note">{state.retrieval.degradedReason}</p>}
        {state?.retrieval.available && !state.retrieval.vectorReady && (
          <button className="secondary" disabled={pending || state.retrieval.building} onClick={() => void build()}>
            准备语义搜索
          </button>
        )}
      </details>}
      {stage === "evidence" && state?.retrieval.building && (
        <p role="status" className="at-note">
          正在准备语义搜索 {state.retrieval.progress.completed} /{" "}
          {state.retrieval.progress.total}。
          {pollStopped
            ? "已停止自动刷新，可手动查看。"
            : "进度会自动刷新。"}
        </p>
      )}
      {error && (
        <p role="alert" className="at-error">
          {error}
        </p>
      )}
      {pendingRequest && !preview && (
        <div className="at-note">
          上次请求的结果尚未确认，请恢复后查询。
          <button
            className="text-button"
            disabled={pending}
            onClick={() => void restorePending()}
          >
            恢复上次请求预览
          </button>
          也可以查看历史记录。系统不会自动重复发送。
        </div>
      )}
      <div className="at-grid">
        <section className="panel at-panel">
          <h2>你想学什么？</h2>
          <div className="teacher-picker" style={comparisonOnly?{display:'none'}:undefined}><label>教师<select aria-label="选择教师" disabled={pending} value={input.teacherId??''} onChange={event=>chooseTeacher(event.target.value)}>
            <option value="">通用导师</option>{input.teacherId&&!teachers.some(teacher=>teacher.id===input.teacherId)&&<option value={input.teacherId}>原教师已停用或删除</option>}
            {teachers.map(teacher=><option key={teacher.id} value={teacher.id} disabled={!teacher.enabled}>{teacher.name}{teacher.enabled?'':' · 已停用'}</option>)}</select></label>
            <button type="button" className="secondary" disabled={pending} onClick={()=>w.go('teacher-config')}>智能体配置</button>
            {input.teacherId&&teachers.find(teacher=>teacher.id===input.teacherId)?.description&&<p className="teacher-picker-note">{teachers.find(teacher=>teacher.id===input.teacherId)?.description}</p>}
            {input.teacherId&&teachers.some(teacher=>teacher.id===input.teacherId&&teacher.providerId&&!providers.some(provider=>provider.id===teacher.providerId))&&<p className="teacher-picker-note">这位教师的默认模型暂不可用，请在下方选择模型。</p>}
            {input.teacherId&&teachers.some(teacher=>teacher.id===input.teacherId&&teacher.enabled&&teacher.revision!==input.teacherRevision)&&<p className="teacher-picker-note">教师配置已有更新。<button type="button" className="text-button" onClick={()=>chooseTeacher(input.teacherId!)}>采用最新配置</button></p>}
            {teacherError&&<p className="teacher-picker-note">{teacherError}<button type="button" className="text-button" onClick={()=>void loadTeachers()}>重新读取教师</button></p>}
          </div>
          <label>
            你的问题
            <textarea
              aria-label="你的问题"
              rows={5}
              disabled={pending}
              value={input.question}
              onChange={(e) => {const question=e.target.value;change({question,...(!input.comparison&&!requestsComparison(input.question)&&requestsComparison(question)?{comparison:newComparison(),mode:'reviewer',evidenceIds:[],profileFields:[]}:{})});}}
              placeholder="例如：审计证据的充分性和适当性有什么区别？"
            />
          </label>
          {!comparisonOnly&&<label className="at-check"><input type="checkbox" disabled={pending} checked={!!input.comparison} onChange={e=>change(e.target.checked?{comparison:newComparison(),mode:'reviewer',evidenceIds:[],profileFields:[]}:{comparison:undefined})}/>旧题对照 · 分别按旧版和新版回答</label>}
          {input.comparison&&<ComparisonEditor value={input.comparison} disabled={pending} change={comparison=>change({comparison})}/>}
          <div className="at-modes" style={comparisonOnly?{display:'none'}:undefined}>
            {modes.map((m) => (
              <button
                type="button"
                key={m.id}
                disabled={pending}
                className={input.mode === m.id ? "selected" : ""}
                onClick={() => change({ mode: m.id })}
              >
                <strong>{m.title}</strong>
                <small>{m.description}</small>
              </button>
            ))}
          </div>
          <div className="at-form-grid">
            <label>
              选择模型
              <select
                aria-label="选择模型"
                value={input.providerId}
                disabled={pending}
                onChange={(e) =>
                  change({
                    providerId: e.target.value,
                    fallbackProviderIds: input.fallbackProviderIds.filter(
                      (x) => x !== e.target.value,
                    ),
                  })
                }
              >
                <option value="">请选择</option>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {p.model}
                  </option>
                ))}
              </select>
            </label>
            <label hidden={!!input.comparison}>
              资料年度
              <input
                aria-label="资料年度"
                type="number"
                min={2026}
                max={2040}
                value={input.year}
                disabled={pending}
                onChange={(e) => {
                  change({ year: Number(e.target.value), evidenceIds: [] });
                  setSearchResult(null);
                  setCandidates([]);
                }}
              />
            </label>
          </div>
          {!providers.length && <p className="at-note">还没有可用模型。请先到“AI 模型设置”添加并启用。
            <button className="text-button" type="button" onClick={() => w.go("models")}>前往 AI 模型设置</button>
          </p>}
          <details className="at-advanced" open={showAdvanced} onToggle={(event) => setShowAdvanced(event.currentTarget.open)}>
            <summary>更多设置（可选）</summary>
            <div className="at-form-grid">
              <label>备用模型（可不选）
                <select aria-label="备用模型" value={input.fallbackProviderIds[0] ?? ""} disabled={pending}
                  onChange={(e) => change({ fallbackProviderIds: e.target.value ? [e.target.value] : [] })}>
                  <option value="">不使用备用</option>
                  {providers.filter((p) => p.id !== input.providerId).map((p) => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}
                </select>
              </label>
              <label>回答长度上限（可留空）
                <input aria-label="回答长度上限" type="number" min={1} max={1000000} step={1}
                  value={input.maxOutputTokens ?? ""} disabled={pending}
                  onChange={(e) => change({ maxOutputTokens: e.target.value === "" ? null : Number(e.target.value) })} />
              </label>
            </div>
            <p className="at-muted">token 是模型计算文字长度的单位。留空时沿用模型设置，模型也未设上限时由服务商处理。备用模型仅在主请求确定未发送且本次预览已授权时使用。结果未确认时不会自动重发。</p>
          </details>
          <fieldset className="at-fieldset" disabled={pending||!!input.comparison} hidden={!!input.comparison}>
            <legend>发送哪些学习信息（可选）</legend>
            {profiles.map((p) => (
              <label className="at-check" key={p.id}>
                <input
                  type="checkbox"
                  checked={input.profileFields.includes(p.id)}
                  onChange={() =>
                    change({ profileFields: toggle(input.profileFields, p.id) })
                  }
                />
                {p.label}
              </label>
            ))}
            <p>选择“学习规划”时，请勾选报考科目和可用学习时间。</p>
          </fieldset>
          {!input.comparison&&input.year !== w.state.profile.targetYear && (
            <label className="at-check at-note">
              <input
                type="checkbox"
                disabled={pending}
                checked={input.allowReferenceYear}
                onChange={(e) =>
                  change({ allowReferenceYear: e.target.checked })
                }
              />
              目标年度为 {w.state.profile.targetYear}，我确认本次使用{" "}
              {input.year} 年资料作基础参考。
            </label>
          )}
          <label className="at-check">
            <input
              type="checkbox"
              disabled={pending}
              checked={input.acceptUnknownPricing}
              onChange={(e) =>
                change({ acceptUnknownPricing: e.target.checked })
              }
            />
            如果服务商没有登记价格，我接受本次费用暂时无法估算。
          </label>
        </section>
        <section className="panel at-panel">
          <h2>查找相关教材</h2>
          <p>搜索在本机进行。最多勾选 6 条资料，发送前还可以检查内容。</p>
          {state && !state.retrieval.available && <p className="at-note">教材搜索暂不可用，请先检查教材是否已连接。
            <button className="text-button" type="button" onClick={() => w.go("study")}>打开教材阅读</button>
          </p>}
          <label>
            搜索内容（最多 200 字）
            <textarea
              aria-label="搜索内容"
              rows={3}
              maxLength={200}
              disabled={pending}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                changeSearch();
              }}
            />
          </label>
          <button
            className="text-button"
            disabled={pending}
            onClick={() => {
              setQuery(input.question.slice(0, 200));
              changeSearch();
            }}
          >
            用我的问题填写
          </button>
          <fieldset className="at-fieldset" disabled={pending}>
            <legend>搜索哪些科目</legend>
            {subjects.map((s) => (
              <label className="at-check" key={s.id}>
                <input
                  type="checkbox"
                  checked={selectedSubjects.includes(s.id)}
                  onChange={() => {
                    setSubjects(toggle(selectedSubjects, s.id));
                    changeSearch();
                  }}
                />
                {s.name}
              </label>
            ))}
          </fieldset>
          <details className="at-advanced">
            <summary>搜索方式（可选）</summary>
            <p>默认同时匹配关键词和相近意思。使用语义搜索前，需要先准备本机资料。</p>
            <label>
              选择搜索方式
              <select aria-label="选择搜索方式" value={strategy} disabled={pending} onChange={(e) => {
                setStrategy(e.target.value as typeof strategy);
                changeSearch();
              }}>
                <option value="hybrid">关键词和语义搜索</option>
                <option value="lexical">只搜索关键词</option>
                <option value="vector">只使用语义搜索</option>
              </select>
            </label>
          </details>
          <button
            className="secondary"
            disabled={pending}
            onClick={() => void search()}
          >
            搜索教材
          </button>
          {(searchResult || candidates.length > 0) && (
            <>
              <p className="at-note">{searchResult
                ? `找到 ${candidates.length} 条资料，请勾选需要使用的内容。`
                : "已恢复上次选择的资料，可以继续查看或取消选择。"}</p>
              {searchResult && <details className="at-advanced"><summary>查看搜索详情</summary>
                <p>{searchResult.notice}</p><small>搜索方式 {searchResult.mode} · 耗时 {searchResult.elapsedMs} 毫秒</small>
              </details>}
              <p>
                已选 {input.evidenceIds.length} / 6 条 · {chars} / 6500 字
              </p>
              <div className="at-evidence-list">
                {candidates.map((e) => (
                  <article key={e.id}>
                    <label className="at-check">
                      <input
                        type="checkbox"
                        disabled={
                          pending ||
                          (!input.evidenceIds.includes(e.id) &&
                            input.evidenceIds.length >= 6)
                        }
                        checked={input.evidenceIds.includes(e.id)}
                        onChange={() =>
                          change({
                            evidenceIds: toggle(input.evidenceIds, e.id),
                          })
                        }
                      />
                      <span>
                        <strong>
                          {e.bookTitle} · PDF {e.pdfPage} 页
                        </strong>
                        <small>
                          {e.chapterTitle ?? "未标注章节"}
                        </small>
                      </span>
                    </label>
                    <details>
                      <summary>查看原文与资料说明</summary>
                      <p className="at-prewrap">{e.text}</p>
                      <small>内容类型 {e.kind} · 识别质量 {e.quality}</small><br />
                      <small>原件 SHA-256 {e.sourceSha256}</small>
                      <button
                        className="text-button"
                        onClick={() =>
                          w.openTextbookReference({
                            bookId: e.bookId,
                            chapterId: e.chapterId,
                            page: e.pdfPage,
                          })
                        }
                      >
                        查看原页
                      </button>
                      {e.warnings.map((s) => (
                        <p key={s}>{s}</p>
                      ))}
                    </details>
                  </article>
                ))}
                {!candidates.length && (
                  <p>没有找到相关内容。试试其他关键词或科目。</p>
                )}
              </div>
            </>
          )}
        </section>
      </div>
      <section className="panel at-panel at-preview-section">
        <div className="at-title">
          <div>
            <h2>检查要发送的内容</h2>
          </div>
          <div className="at-actions">
            <details className="at-advanced"><summary>更多操作</summary>
              <button className="secondary" disabled={pending && !generating} onClick={() => void revoke(true)}>
                撤回全部待发送内容
              </button>
            </details>
            <button
              className="primary"
              disabled={pending}
              onClick={() => void prepare()}
            >
              查看本次发送内容
            </button>
          </div>
        </div>
        <p>
          先查看本次选择的问题、教材和模型。确认后才会发送给模型服务商。
        </p>
        {preview && (
          <>
            <div className="at-preview-meta">
              {preview.comparison&&<RuleColumns pair={preview.comparison}/>}
              {preview.teacher&&<p>授课教师 {preview.teacher.name} · 配置版本 {preview.teacher.revision}</p>}
              <p>
                有效期至 {new Date(preview.expiresAt).toLocaleString("zh-CN")} ·
                预计输入上限 {preview.estimatedInputTokens} token（模型计量单位） · 预计费用{" "}
                {usd(preview.estimatedCostMicros)}
              </p>
              {preview.providers.map((p, i) => (
                <p key={p.id}>
                  {i === 0 ? "主供应商" : "备用供应商"}：{p.name} · {p.model} ·{" "}
                  {p.protocol} · {p.pricingLabel} · 输出上限{" "}
                  {requestOutputLimit(
                    preview.outboundBodies.find(
                      (body) => body.providerId === p.id,
                    )?.bodyJson,
                  )}
                </p>
              ))}
              {preview.warnings.map((warning, i) => (
                <p key={i} className="at-note">
                  {previewWarningText[warning] ?? warning}
                </p>
              ))}
              <h3>你的问题</h3>
              <p className="at-prewrap">{preview.input.question}</p>
              <h3>将发送的学习信息</h3>
              {Object.keys(preview.profile).length ? Object.entries(preview.profile).map(([field, value]) => (
                <div key={field}><strong>{profileLabels[field] ?? field}</strong><pre>{readableProfile(value, field)}</pre></div>
              )) : <p>本次没有选择发送学习信息。</p>}
              <h3>
                选中的教材资料 ·{" "}
                {preview.evidence.reduce((n, e) => n + e.text.length, 0)} 字
              </h3>
              {preview.evidence.map((e) => (
                <details key={e.id}>
                  <summary>
                    {e.bookTitle} · {e.year} · PDF {e.pdfPage} 页 · {e.kind} ·{" "}
                    {e.quality} · {e.text.length} 字
                  </summary>
                  <p className="at-prewrap">{e.text}</p>
                  <small>原件 SHA-256 {e.sourceSha256}</small>
                  <button
                    className="text-button"
                    onClick={() =>
                      w.openTextbookReference({
                        bookId: e.bookId,
                        chapterId: e.chapterId,
                        page: e.pdfPage,
                      })
                    }
                  >
                    查看原页
                  </button>
                  {e.warnings.map((x) => (
                    <p key={x}>{x}</p>
                  ))}
                </details>
              ))}
              {!preview.evidence.length && !preview.comparison && (
                <p>本次没有选择教材资料，将使用你选中的学习信息和问题。</p>
              )}
              <details>
                <summary>查看完整请求详情</summary>
                {preview.outboundBodies.map((body) => (
                  <article key={body.providerId}>
                    <h4>
                      {preview.providers.find((p) => p.id === body.providerId)
                        ?.name ?? body.providerId}
                    </h4>
                    <pre>{body.bodyJson}</pre>
                    <small>请求摘要 {body.requestHash}</small>
                  </article>
                ))}
              </details>
            </div>
            <label className="at-check at-consent">
              <input
                type="checkbox"
                disabled={pending || resolved}
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
              />
              我已查看模型、费用和要发送的内容，同意本次发送。
            </label>
            <div className="at-actions">
              <button className="secondary" onClick={() => void revoke(false)}>
                撤回本次待发送内容
              </button>
              {generating ? (
                <button className="secondary" onClick={() => void cancel()}>
                  停止本次请求
                </button>
              ) : (
                <button
                  className="primary"
                  disabled={!consent || pending || resolved || cancelRequested}
                  onClick={() => void generate()}
                >
                  {resolved
                    ? "本次请求已结束"
                    : attempted
                      ? "查询或重试同次请求"
                      : "同意发送并开始讲解"}
                </button>
              )}
            </div>
            {cancelRequested && (
              <p className="at-note">
                已请求停止。请在历史记录中查看结果，未确认的请求不会自动重发。
              </p>
            )}
          </>
        )}
      </section>
      {result && (
        <div className="tutor-result">
          <AiResult key={result.id} result={result} />
        </div>
      )}
      <section className="panel at-history">
        <div className="at-title">
          <div>
            <h2>导师记录</h2>
          </div>
          <button
            className="secondary"
            disabled={pending}
            onClick={() => void refreshAi()}
          >
            刷新导师记录
          </button>
        </div>
        <p>私人问题、证据与结果保存在本机加密存储，不进入普通学习备份。</p>
        <div className="at-history-list">
          {[...(state?.results ?? [])]
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, 30)
            .map((r) => (
              <button
                key={r.id}
                onClick={() => {
                  setStage("preview");
                  void openResult(r.id);
                }}
              >
                <strong>{({ succeeded: "已完成", blocked: "回答未通过检查", cancelled: "已停止", unknown: "结果待确认", failed: "未完成", offline: "本机建议" } as Record<string, string>)[r.status] ?? "查看记录"}</strong>
                <span>
                  {new Date(r.createdAt).toLocaleString("zh-CN")}
                </span>
              </button>
            ))}
          {state && !state.results.length && <p>暂无导师记录。</p>}
        </div>
      </section>
      <div className="tutor-stage-footer">
        {stage === "question" && (
          <button className="primary" onClick={() => {
            if (input.mode === "planner"||input.comparison) { setStage("preview"); return; }
            if (!query.trim()) setQuery(input.question.slice(0, 200));
            setStage("evidence");
          }}>
            {input.mode === "planner"||input.comparison ? "下一步，检查发送内容" : "下一步，选择教材"}
          </button>
        )}
        {stage === "evidence" && (
          <>
            <button className="secondary" onClick={() => setStage("question")}>
              返回问题
            </button>
            <button className="primary" onClick={() => setStage("preview")}>
              下一步，检查发送内容
            </button>
          </>
        )}
        {stage === "preview" && (
          <button className="secondary" onClick={() => setStage(input.mode === "planner"||input.comparison ? "question" : "evidence")}>
            {input.mode === "planner"||input.comparison ? "返回问题" : "返回选择教材"}
          </button>
        )}
      </div>
    </div>
  );
}
