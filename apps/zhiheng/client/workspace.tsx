import { ListChecks, PenLine, RotateCcw, Target } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import type {HarnessPreview} from '../shared/harness';
import type {HarnessEngine} from '../shared/harness';
import type {ComposerReference} from '../shared/composer';
import { accountWebRequest, AccountWebError, confirmProcessedAfterRefresh, isAccountWeb } from './account-web/api';
import { friendlyError } from './friendly-errors';
export type AssistantHarnessTask = { id:string; prompt:string; origin:string; references?:ComposerReference[]; conversationId?:string; sessionId?:string; engine?:HarnessEngine; phase?:string };
export type HarnessEntry = { studyQuestion?:import('../shared/harness').QuestionRef;presetId?:string;prompt?:string;classroomId?:string; conversationId?: string; executionId?: string; legacySessionId?: string; preview?: HarnessPreview; workflow?: { workflowId: string; runId: string }; memoryDraft?:{title:string;text:string}; assistantTask?:AssistantHarnessTask };
import {
  context,
  subjects,
  type Note,
  type ProviderInput,
  type PublicQuestion,
  type State,
} from "../shared/contracts";

export type Page =
  | "kb-personal"
  | "kb-public"
  | "neurons"
  | "navigation"
  | "dashboard"
  | "learn"
  | "annual-content"
  | "study"
  | "wiki"
  | "practice"
  | "review"
  | "plan"
  | "mentor"
  | "case-sim"
  | "friends"
  | "agent-presets"
  | "teacher-config"
  | "local-tools"
  | "harness"
  | "library"
  | "account"
  | "assets"
  | "extensions"
  | "tasks"
  | "diagnostics"
  | "developer-bridge"
  | "workforce"
  | "learning-bridge"
  | "workflows"
  | "governance"
  | "analytics"
  | "models"
  | "release"
  | "roadmap";
export type AccountNote = {
  id: string;
  title: string;
  body: string;
  revision: number;
  updatedAt: string;
};
export const date = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
export const shortDate = (v: string) =>
  new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(v));
export const subjectName = (id: string) =>
  subjects.find((s) => s.id === id)?.name ?? "综合 / 通用";
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(friendlyError(message, code));
    this.name = "ApiError";
  }
}
let expectedAccountId: string | undefined;
const managementClient=crypto.randomUUID();let managementToken:string|undefined;
export function setManagementToken(token?:string){managementToken=token;window.dispatchEvent(new Event('duli-management-changed'));}
export function openManagementUnlock(){window.dispatchEvent(new Event('duli-management-required'));}
export async function api<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
  suppressManagementPrompt=false,
  accountId=expectedAccountId,
): Promise<T> {
  if (isAccountWeb()) {
    try { return await accountWebRequest<T>(path, method, body, signal, accountId); }
    catch (error) {
      if (error instanceof AccountWebError) throw new ApiError(error.message, error.status, error.code);
      throw error;
    }
  }
  const res = await fetch("/api" + path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      'X-Duli-Management-Client':managementClient,
      ...(managementToken?{'X-Duli-Management-Token':managementToken}:{}),
      ...((path.startsWith("/account/") || path.startsWith("/friends") || path.startsWith("/case-sim/online")) && accountId
        ? { "X-Account-Id": accountId }
        : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if(path.startsWith('/account/')&&(res.status===401||data?.error==='ACCOUNT_RECOVERY_REQUIRED'||data?.error==='RECOVERY_GENERATION_CHANGED')){expectedAccountId=undefined;window.dispatchEvent(new Event('duli-account-changed'));}
    if(!suppressManagementPrompt&&data?.error==='FOUNDER_SESSION_REQUIRED'&&!path.startsWith('/founder/'))openManagementUnlock();
    throw new ApiError(data?.message ?? "操作失败", res.status, data?.error);
  }
  if (data === null) throw new Error("服务返回的数据无法读取，请重试。");
  const previousAccount = expectedAccountId;
  if (["/account/status", "/account/login", "/account/register"].includes(path))
    expectedAccountId = data.user?.id;
  if (path === "/account/logout" || (path === '/account/connection' && method === 'PUT')) expectedAccountId = undefined;
  if (
    previousAccount !== expectedAccountId ||
    ["/account/login", "/account/register", "/account/logout"].includes(path) || (path === '/account/connection' && method === 'PUT')
  )
    window.dispatchEvent(new Event("duli-account-changed"));
  return data;
}

export function useWorkspaceState() {
  const mutationLock = useRef(false);
  const navigationGuard = useRef<(() => boolean) | null>(null);
  function setNavigationGuard(guard: (() => boolean) | null) { navigationGuard.current = guard; }
  function confirmNavigation(){return !mutationLock.current&&(!navigationGuard.current||navigationGuard.current());}
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  function beginMutation() {
    if (mutationLock.current) return false;
    mutationLock.current = true;
    setWorkspaceBusy(true);
    return true;
  }
  function endMutation() {
    mutationLock.current = false;
    setWorkspaceBusy(false);
  }
  const [state, setState] = useState<State | null>(null),
    [page, setPage] = useState<Page>("dashboard"),
    [toast, setToast] = useState(""),
    [error, setError] = useState(""),
    [settings, setSettings] = useState(false),
    [mobile, setMobile] = useState(false);
  const [questionId, setQuestionId] = useState("acc-01-v1"),
    [subject, setSubject] = useState("all"),
    [search, setSearch] = useState("");
  const [practiceEntry, setPracticeEntry] = useState<{ kind: "core" | "legacy"; questionId: string; requestId: string } | null>(null);
  function openCoreQuestion(id: string) {
    if (!state?.learningCore?.questions.some(question => question.id === id)) {
      setToast('这道题暂时找不到，请重新搜索。');
      return false;
    }
    if (!confirmNavigation()) return false;
    setPracticeEntry({ kind: "core", questionId: id, requestId: crypto.randomUUID() });
    setPage('practice');
    setMobile(false);
    setSearch('');
    return true;
  }
  function consumePracticeEntry(requestId: string) {
    setPracticeEntry(current => current?.requestId === requestId ? null : current);
  }
  const [activeLessonId, setActiveLessonId] = useState<string | null>(null);
  const [textbookReference,setTextbookReference]=useState<{bookId:string;chapterId?:string|null;page?:number}|null>(null);
  const [neuronFocus,setNeuronFocus]=useState<string|null>(null);
  const [classroomReturn,setClassroomReturn]=useState<{id:string;prompt:string;turnId?:string}|null>(null);
  const [harnessEntry,setHarnessEntry]=useState<HarnessEntry|null>(null);
  const [workforceEntry,setWorkforceEntry]=useState<{itemId:string;revision:number}|null>(null);
  const [feedbackEntry,setFeedbackEntry]=useState<{ticketId:string;nonce:number}|null>(null);
  const [workflowSelection,setWorkflowSelection]=useState<{workflowId:string;runId:string|null}|null>(null);
  const [workflowSection,setWorkflowSection]=useState<'review'|'content'|'sources'|'rules'|null>(null);
  function openWorkflowSection(section:NonNullable<typeof workflowSection>){if(!confirmNavigation())return false;setWorkflowSection(section);setPage('workflows');setMobile(false);setSearch('');return true;}
  function openGovernancePage(target:Page){if(!confirmNavigation())return false;setPage(target);setMobile(false);setSearch('');return true;}
  function openHarnessEntry(entry:HarnessEntry){if(!confirmNavigation())return false;setHarnessEntry(entry);setPage('harness');setMobile(false);setSearch('');return true;}
  function openWorkforceEntry(entry:{itemId:string;revision:number}){if(!confirmNavigation())return false;setWorkforceEntry(entry);setPage('workforce');setMobile(false);setSearch('');return true;}
  function openReviewModels(){if(!confirmNavigation())return false;setPage('models');setMobile(false);setSearch('');return true;}
  function openFeedback(ticketId:string){if(!confirmNavigation())return false;setFeedbackEntry({ticketId,nonce:Date.now()});setPage('developer-bridge');setMobile(false);setSearch('');return true;}
  function openTextbookReference(reference:{bookId:string;chapterId?:string|null;page?:number}){if(!confirmNavigation())return;setTextbookReference(reference);setPage('study');setMobile(false);setSearch('');}
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [page, Boolean(state)]);
  const [choice, setChoice] = useState<number | null>(null),
    [result, setResult] = useState<any>(null),
    [busy, setBusy] = useState(false);
  const attemptKey = useRef(crypto.randomUUID());
  const [noteEdit, setNoteEdit] = useState<Note | null>(null),
    [noteSearch, setNoteSearch] = useState("");
  const [noteDraft, setNoteDraft] = useState({
    title: "",
    content: "",
    subject: "general",
  });
  const noteCreateOperation = useRef<{
    fingerprint: string;
    id: string;
  } | null>(null);
  const [accountNoteEdit, setAccountNoteEdit] = useState<AccountNote | null>(
    null,
  );
  const [accountNoteDraft, setAccountNoteDraft] = useState({
    title: "",
    body: "",
  });
  const accountCreateOperation = useRef<{
    fingerprint: string;
    id: string;
  } | null>(null);
  const [accountDraftOwner, setAccountDraftOwner] = useState<string | null>(
    null,
  );
  const [mentor, setMentor] = useState<"concept" | "socratic" | "reviewer">(
      "concept",
    ),
    [providerId, setProviderId] = useState(""),
    [prompt, setPrompt] = useState(""),
    [messages, setMessages] = useState<
      { role: string; text: string; label?: string }[]
    >([]),
    [thinking, setThinking] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const [providerType, setProviderType] =
    useState<ProviderInput["type"]>("openai-chat");
  const [modelBusy, setModelBusy] = useState("");
  async function refresh() {
    const next = await api<State>("/state");
    if (isAccountWeb()) next.notes = (await api<{ items: Note[] }>("/notes")).items;
    setState(next);
    if (isAccountWeb()) confirmProcessedAfterRefresh();
    return next;
  }
  useEffect(() => {
    refresh().catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    if (!isAccountWeb()) return;
    const reload = () => { void refresh().catch((e) => setToast(e.message)); };
    window.addEventListener('duli-web-refresh', reload);
    return () => window.removeEventListener('duli-web-refresh', reload);
  }, []);
  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => setToast(""), 4500);
      return () => clearTimeout(t);
    }
  }, [toast]);
  function go(p: Page) {
    if (isAccountWeb() && !['navigation', 'dashboard', 'study', 'practice', 'review', 'plan', 'library', 'account', 'analytics'].includes(p)) {
      setToast('此功能暂未在账号学习空间开放。');
      return false;
    }
    if (mutationLock.current) {
      setToast("正在完成当前操作，请稍候再切换页面。");
      return false;
    }
    if (p !== page && navigationGuard.current && !navigationGuard.current()) return false;
    setPage(p);
    setMobile(false);
    setSearch("");
    return true;
  }
  function selectQuestion(q: PublicQuestion) {
    setQuestionId(q.id);
    setChoice(null);
    setResult(null);
    attemptKey.current = crypto.randomUUID();
  }
  function practice(q?: PublicQuestion) {
    if (!q) { go("practice"); return; }
    if (!confirmNavigation()) return;
    setSubject(q.subject);
    selectQuestion(q);
    setPracticeEntry({ kind: 'legacy', questionId: q.id, requestId: crypto.randomUUID() });
    setPage('practice');
    setMobile(false);
    setSearch('');
  }
  async function openLesson(id: string) {
    if (mutationLock.current) return;
    setActiveLessonId(id);
    go("learn");
    try {
      await api(
        "/study/lessons/" + encodeURIComponent(id) + "/open",
        "POST",
        {},
      );
      await refresh();
    } catch (e) {
      setToast((e as Error).message);
    }
  }
  async function action(fn: () => Promise<unknown>, message?: string) {
    try {
      await fn();
      await refresh();
      if (message) setToast(message);
    } catch (e) {
      setToast((e as Error).message);
    }
  }
  const questions =
    state?.profile.stage === "comprehensive" ? [] : (state?.questions ?? []);
  const filtered = questions.filter(
    (q) =>
      (subject === "all" || q.subject === subject) &&
      (!search || `${q.title} ${q.knowledge}`.includes(search)),
  );
  const activeQuestion =
    filtered.find((q) => q.id === questionId) ?? filtered[0];
  useEffect(() => {
    setChoice(null);
    setResult(null);
    attemptKey.current = crypto.randomUUID();
  }, [activeQuestion?.id]);
  const attempts =
    state?.profile.stage === "comprehensive" ? [] : (state?.attempts ?? []);
  const latest = new Map<string, (typeof attempts)[number]>();
  attempts.forEach((a) => latest.set(a.questionId, a));
  const first = new Map<string, (typeof attempts)[number]>();
  attempts.forEach((a) => {
    if (!first.has(a.questionId)) first.set(a.questionId, a);
  });
  const wrong = questions.filter((q) => latest.get(q.id)?.correct === false);
  const firstAccuracy = first.size
    ? Math.round(
        ([...first.values()].filter((a) => a.correct).length / first.size) *
          100,
      )
    : null;
  const todayTasks = state?.tasks.filter((t) => t.dueDate === date()) ?? [];
  const coverage = questions.length
    ? Math.round(
        (questions.filter((q) => first.has(q.id)).length / questions.length) *
          100,
      )
    : 0;
  async function submit() {
    if (!activeQuestion || choice === null || busy) return;
    const submittedKey = attemptKey.current;
    setBusy(true);
    try {
      const response = await api("/attempts", "POST", {
        questionId: activeQuestion.id,
        choice,
        ...{ systemId: context.systemId, packVersion: context.packVersion },
        idempotencyKey: submittedKey,
      });
      if (attemptKey.current === submittedKey) setResult(response);
      await refresh();
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function ask(e: React.FormEvent) {
    e.preventDefault();
    if (!prompt.trim() || thinking) return;
    const text = prompt.trim();
    setMessages((m) => [...m, { role: "user", text }]);
    setPrompt("");
    setThinking(true);
    abort.current = new AbortController();
    try {
      const r = await api(
        "/tutor",
        "POST",
        {
          prompt: text,
          operationId:crypto.randomUUID(),
          providerId: providerId || undefined,
          questionId:
            state?.profile.stage === "professional" && page === "practice"
              ? questionId
              : undefined,
          mentor,
        },
        abort.current.signal,
      );
      setMessages((m) => [
        ...m,
        {
          role: "assistant",
          text: r.text,
          label: r.offline
            ? "离线引导卡 · 非 AI 生成"
            : `${r.provider} · ${r.model} · 待专业核对`,
        },
      ]);
      await refresh();
    } catch (e) {
      const err = e as Error;
      setMessages((m) => [
        ...m,
        {
          role: "error",
          text: err.name === "AbortError" ? "已停止本次请求。" : err.message,
        },
      ]);
    } finally {
      setThinking(false);
      abort.current = null;
    }
  }
  async function exportData() {
    try {
      const data = await api("/export");
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = `独砺-学习数据-${date()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setToast("已导出学习记录、计划和笔记，不包含密钥。");
    } catch (e) {
      setToast((e as Error).message);
    }
  }
  const metrics = [
    {
      label: "今日计划",
      value: `${todayTasks.filter((t) => t.done).length}`,
      suffix: ` / ${todayTasks.length} 项`,
      note: "按照你的节奏完成",
      icon: ListChecks,
    },
    {
      label: "累计练习",
      value: String(attempts.length),
      suffix: " 次",
      note: `已探索 ${first.size} 道不同演示题`,
      icon: PenLine,
    },
    {
      label: "首次正确率",
      value: firstAccuracy === null ? "—" : String(firstAccuracy),
      suffix: firstAccuracy === null ? "" : " %",
      note: "只统计每题第一次作答",
      icon: Target,
    },
    {
      label: "待巩固错题",
      value: String(wrong.length),
      suffix: " 道",
      note: wrong.length ? "再试一次，看看思路的变化" : "每一次复盘都有价值",
      icon: RotateCcw,
    },
  ];

  return {
    practiceEntry, openCoreQuestion, consumePracticeEntry,
    workflowSelection,setWorkflowSelection,
    workflowSection,setWorkflowSection,openWorkflowSection,openGovernancePage,
    neuronFocus,setNeuronFocus,classroomReturn,setClassroomReturn,harnessEntry,setHarnessEntry,openHarnessEntry,workforceEntry,setWorkforceEntry,openWorkforceEntry,openReviewModels,
    feedbackEntry,openFeedback,
    textbookReference,openTextbookReference,
    confirmNavigation,
    workspaceBusy,
    beginMutation,
    endMutation,
    setNavigationGuard,
    activeLessonId,
    setActiveLessonId,
    openLesson,
    state,
    page,
    setPage,
    toast,
    setToast,
    error,
    settings,
    setSettings,
    mobile,
    setMobile,
    questionId,
    setQuestionId,
    subject,
    setSubject,
    search,
    setSearch,
    choice,
    setChoice,
    result,
    setResult,
    busy,
    attemptKey,
    noteEdit,
    setNoteEdit,
    noteSearch,
    setNoteSearch,
    noteDraft,
    setNoteDraft,
    noteCreateOperation,
    accountNoteEdit,
    setAccountNoteEdit,
    accountNoteDraft,
    setAccountNoteDraft,
    accountCreateOperation,
    accountDraftOwner,
    setAccountDraftOwner,
    mentor,
    setMentor,
    providerId,
    setProviderId,
    prompt,
    setPrompt,
    messages,
    thinking,
    abort,
    providerType,
    setProviderType,
    modelBusy,
    setModelBusy,
    refresh,
    go,
    selectQuestion,
    practice,
    action,
    questions,
    filtered,
    activeQuestion,
    attempts,
    latest,
    first,
    wrong,
    firstAccuracy,
    todayTasks,
    coverage,
    submit,
    ask,
    exportData,
    metrics,
  };
}
export const WorkspaceContext = React.createContext<
  (ReturnType<typeof useWorkspaceState> & { state: State }) | null
>(null);
export function useWorkspace() {
  const value = React.useContext(WorkspaceContext);
  if (!value) throw new Error("Workspace is not ready");
  return value;
}
