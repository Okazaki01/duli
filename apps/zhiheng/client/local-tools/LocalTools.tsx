import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, FileSearch, LockKeyhole, ShieldCheck } from "lucide-react";
import type { Chapter, Textbook } from "../../shared/learning-core";
import {
  localReaderId,
  type LocalReadTool,
  type LocalToolsState,
  type ReadCallResult,
  type ReadGrant,
  type ReadGrantInput,
  type ReadGrantPreview,
  type ReadInvoke,
  type ReadScope,
  type ToolExcerpt,
} from "../../shared/local-tools";
import { Heading } from "../components/ui";
import { api, ApiError, shortDate, useWorkspace } from "../workspace";
import "./local-tools.css";

type BookId = ReadScope["bookId"];
type OwnedGrant = { grant: ReadGrant; capability: string };
type RequestAttempt = { payload: ReadInvoke };
type Tool = ReadInvoke["tool"];

const bookLabels: Record<BookId, string> = {
  accounting: "会计",
  audit: "审计",
  finance: "财务成本管理",
  strategy: "公司战略与风险管理",
  law: "经济法",
  tax: "税法",
};
const bookIds = Object.keys(bookLabels) as BookId[];
const toolLabels: Record<LocalReadTool, string> = {
  "knowledge.search": "查找资料",
  "knowledge.read": "读取指定页",
};
const grantStatus: Record<ReadGrant["status"], string> = {
  active: "有效",
  revoked: "已停止",
  closed: "已关闭",
  expired: "已过期",
};
const callStatus = {
  running: "进行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

function timeLabel(value?: string) {
  if (!value) return "—";
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? "—" : shortDate(value);
}

function describeBook(id: string, books: Textbook[]) {
  return books.find((book) => book.id === id)?.title ?? bookLabels[id as BookId] ?? id;
}

function validateInput(input: ReadGrantInput, books: Textbook[]) {
  if (input.purpose.trim().length < 2 || input.purpose.trim().length > 160)
    return "请填写 2 至 160 字的用途。";
  if (!Number.isInteger(input.year) || input.year < 2026 || input.year > 2040)
    return "资料年份应为 2026 至 2040。";
  if (!input.scopes.length || input.scopes.length > 6)
    return "请选择 1 至 6 个页码范围。";
  let pages = 0;
  for (const scope of input.scopes) {
    const book = books.find((item) => item.id === scope.bookId);
    if (!Number.isInteger(scope.fromPage) || !Number.isInteger(scope.toPage) ||
      scope.fromPage < 1 || scope.toPage < scope.fromPage || scope.toPage > 10000 ||
      (book && scope.toPage > book.pages))
      return "请检查每个范围的PDF页码，起始页不能大于结束页，也不能超过书籍总页数。";
    pages += scope.toPage - scope.fromPage + 1;
  }
  if (pages > 120) return "所选范围合计不能超过 120 页；请缩小页码范围。";
  const sortedScopes = [...input.scopes].sort((a, b) => a.bookId.localeCompare(b.bookId) || a.fromPage - b.fromPage);
  if (sortedScopes.some((scope, index) => index > 0 && scope.bookId === sortedScopes[index - 1].bookId && scope.fromPage <= sortedScopes[index - 1].toPage))
    return "同一本书的页码范围不能重叠，请调整范围。";
  if (!input.tools.length) return "请至少选择一个工具。";
  const limits = [
    [input.ttlMinutes, 1, 60], [input.maxCalls, 1, 60],
    [input.maxOutputChars, 1000, 100000], [input.maxCharsPerCall, 1000, 8000],
  ];
  if (limits.some(([value, min, max]) => !Number.isInteger(value) || value < min || value > max))
    return "请检查期限、调用次数和字符上限是否在标注范围内。";
  if (input.maxCharsPerCall > input.maxOutputChars)
    return "单次返回字符上限不能超过累计上限。";
  return "";
}

async function invokeWithCapability(payload: ReadInvoke, capability: string): Promise<ReadCallResult> {
  const response = await fetch("/api/local-tools/invoke", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Duli-Read-Capability": capability },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(data?.message ?? "操作失败", response.status, data?.error);
  if (data === null) throw new Error("服务返回的数据无法读取，请重试本次操作。");
  return data as ReadCallResult;
}

// The capability and result are deliberately held only in this component's memory.
export default function LocalTools() {
  const w = useWorkspace();
  const books = w.state.learningCore?.catalog.books ?? [];
  const targetYear = w.state.profile.targetYear;
  const [input, setInput] = useState<ReadGrantInput>({
    agentId: localReaderId,
    purpose: "",
    year: 2026,
    scopes: [{ bookId: "accounting", fromPage: 1, toPage: 1 }],
    tools: ["knowledge.search", "knowledge.read"],
    maxCalls: 20,
    maxOutputChars: 30000,
    maxCharsPerCall: 5000,
    ttlMinutes: 15,
    allowReferenceYear: false,
  });
  const [dirty, setDirty] = useState(false);
  const [snapshot, setSnapshot] = useState<LocalToolsState | null>(null);
  const [loading, setLoading] = useState(true);
  const [stateError, setStateError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<ReadGrantPreview | null>(null);
  const [consent, setConsent] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issueUncertain, setIssueUncertain] = useState(false);
  const issueAttempt = useRef<{ previewId: string; operationId: string } | null>(null);
  const [owned, setOwned] = useState<OwnedGrant | null>(null);
  const ownedRef = useRef<OwnedGrant | null>(null);
  const [invalidatedGrant, setInvalidatedGrant] = useState("");
  const [result, setResult] = useState<ReadCallResult | null>(null);
  const [lastSuccess, setLastSuccess] = useState<ReadInvoke | null>(null);
  const [running, setRunning] = useState<RequestAttempt | null>(null);
  const runningRef = useRef<RequestAttempt | null>(null);
  const [retry, setRetry] = useState<RequestAttempt | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [revoking, setRevoking] = useState("");
  const revokingRef = useRef("");
  const [now, setNow] = useState(Date.now());
  const [tool, setTool] = useState<Tool>("knowledge.search");
  const [query, setQuery] = useState("");
  const [searchBooks, setSearchBooks] = useState<BookId[]>([]);
  const [limit, setLimit] = useState(4);
  const [strategy, setStrategy] = useState<"lexical" | "hybrid" | "vector">("hybrid");
  const [readBook, setReadBook] = useState<BookId>("accounting");
  const [readPage, setReadPage] = useState(1);
  const [offset, setOffset] = useState(0);
  const [length, setLength] = useState(1800);
  const mounted = useRef(false);
  const refreshSequence = useRef(0);

  function keepOwned(next: OwnedGrant | null) {
    ownedRef.current = next;
    setOwned(next);
  }
  async function refreshState(showLoading = false) {
    const sequence = ++refreshSequence.current;
    if (showLoading && mounted.current) setLoading(true);
    try {
      const next = await api<LocalToolsState>("/local-tools/state");
      if (mounted.current && sequence === refreshSequence.current) {
        const freshGrant = ownedRef.current && next.grants.find((grant) => grant.id === ownedRef.current?.grant.id);
        if (ownedRef.current && freshGrant) ownedRef.current = { ...ownedRef.current, grant: freshGrant };
        setSnapshot(next);
        setStateError("");
      }
    } catch (e) {
      if (mounted.current && sequence === refreshSequence.current)
        setStateError((e as Error).message);
    } finally {
      if (showLoading && mounted.current && sequence === refreshSequence.current) setLoading(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    void refreshState(true);
    const clock = window.setInterval(() => { if (ownedRef.current) setNow(Date.now()); }, 1000);
    const timer = window.setInterval(() => {
      if (ownedRef.current || runningRef.current) void refreshState();
    }, 5000);
    return () => {
      mounted.current = false;
      window.clearInterval(clock);
      window.clearInterval(timer);
      const leaving = ownedRef.current;
      ownedRef.current = null;
      if (leaving) {
        // A best-effort request; closing the page does not prove that it completed.
        void fetch(`/api/local-tools/grants/${encodeURIComponent(leaving.grant.id)}/revoke`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revision: leaving.grant.revision }), keepalive: true,
        }).catch(() => {});
      }
    };
  }, []);

  const currentGrant = owned ? snapshot?.grants.find((grant) => grant.id === owned.grant.id) : undefined;
  const usable = Boolean(owned && currentGrant && currentGrant.status === "active" && currentGrant.currentSession &&
    Date.parse(currentGrant.expiresAt) > now && snapshot?.sourceAvailable &&
    currentGrant.sourceVersion === snapshot.sourceVersion && !stateError && revoking !== currentGrant.id && invalidatedGrant !== currentGrant.id);
  useEffect(() => {
    if (owned && !usable) {
      setResult(null);
      setLastSuccess(null);
    }
  }, [owned, usable]);
  useEffect(() => {
    const needsWarning = dirty || Boolean(preview) || Boolean(owned) || Boolean(running) || issueUncertain;
    if (!needsWarning) return;
    w.setNavigationGuard(() => window.confirm(
      owned || running
        ? `${dirty || preview ? "未完成的授权草稿将丢失；" : ""}离开将清除当前结果，并尝试停止本次授权。若停止请求未完成，授权仍可能有效。确定离开吗？`
        : issueUncertain
          ? "授权创建结果尚未确认。离开后需查看授权历史并按需停止。确定离开吗？"
          : "授权草稿尚未完成，离开将丢失当前内容。确定离开吗？",
    ));
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => { w.setNavigationGuard(null); window.removeEventListener("beforeunload", beforeUnload); };
  }, [dirty, preview, owned, running, issueUncertain]);

  const validation = validateInput(input, books);
  const totalPages = input.scopes.reduce((sum, scope) => sum + Math.max(0, scope.toPage - scope.fromPage + 1), 0);
  const allowedBooks = useMemo(() => [...new Set(currentGrant?.input.scopes.map((scope) => scope.bookId) ?? [])], [currentGrant]);
  const activeAttempt = running ?? retry;
  const existingActive = Boolean(owned && (currentGrant ?? owned.grant).status === "active");
  const quotaExhausted = Boolean(currentGrant && (currentGrant.callsUsed >= currentGrant.input.maxCalls ||
    currentGrant.input.maxOutputChars - currentGrant.outputCharsUsed - currentGrant.outputCharsReserved < 1000));

  function editInput(next: ReadGrantInput) {
    if (issueUncertain) return;
    setInput(next);
    setPreview(null);
    setConsent(false);
    setError("");
    setDirty(true);
    issueAttempt.current = null;
  }
  function editScope(index: number, patch: Partial<ReadScope>) {
    editInput({ ...input, scopes: input.scopes.map((scope, i) => i === index ? { ...scope, ...patch } : scope) });
  }
  function selectChapter(index: number, chapterId: string) {
    const book = books.find((item) => item.id === input.scopes[index].bookId);
    const chapter = book?.chapters.find((item) => item.id === chapterId);
    if (chapter) editScope(index, { fromPage: chapter.startPage, toPage: chapter.endPage });
  }
  async function prepare() {
    if (validation) { setError(validation); return; }
    if (input.year !== targetYear && !input.allowReferenceYear) {
      setError("资料年份与目标年份不同，请先确认作为基础参考使用。"); return;
    }
    if (preparing || issuing || issueUncertain || !w.beginMutation()) return;
    setPreparing(true); setError(""); setNotice(""); setPreview(null); setConsent(false);
    try {
      const next = await api<ReadGrantPreview>("/local-tools/previews", "POST", { ...input, purpose: input.purpose.trim() });
      setPreview(next);
      issueAttempt.current = { previewId: next.id, operationId: crypto.randomUUID() };
    } catch (e) { setError((e as Error).message); }
    finally { setPreparing(false); w.endMutation(); }
  }
  async function issue() {
    if (!preview || !consent || issuing || existingActive || Boolean(running) || !w.beginMutation()) return;
    const attempt = issueAttempt.current?.previewId === preview.id
      ? issueAttempt.current : { previewId: preview.id, operationId: crypto.randomUUID() };
    issueAttempt.current = attempt;
    setIssuing(true); setError(""); setNotice("");
    try {
      const created = await api<{ grant: ReadGrant; capability: string }>("/local-tools/grants", "POST", {
        previewId: preview.id, payloadHash: preview.payloadHash,
        operationId: attempt.operationId, acknowledgeLocal: true,
      });
      if (!mounted.current) {
        void api(`/local-tools/grants/${encodeURIComponent(created.grant.id)}/revoke`, "POST", { revision: created.grant.revision }).catch(() => {});
        return;
      }
      keepOwned(created);
      setNow(Date.now());
      setInvalidatedGrant("");
      setSnapshot((old) => old ? { ...old, grants: [created.grant, ...old.grants.filter((grant) => grant.id !== created.grant.id)] } : old);
      const selected = [...new Set(created.grant.input.scopes.map((scope) => scope.bookId))];
      setSearchBooks(selected);
      setReadBook(selected[0]);
      setReadPage(created.grant.input.scopes[0].fromPage);
      setOffset(0);
      setTool(created.grant.input.tools.includes("knowledge.search") ? "knowledge.search" : "knowledge.read");
      setResult(null); setLastSuccess(null); setRetry(null);
      setPreview(null); setConsent(false); setDirty(false); setIssueUncertain(false);
      issueAttempt.current = null;
      setNotice("短期授权已创建，仅在当前页面内可用于调用。离开时会尝试停止授权。");
      void refreshState();
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof ApiError) {
        setError(issueUncertain ? `${e.message} 上一次创建仍需确认，可再次重试或刷新历史检查。` : e.message);
      } else {
        setIssueUncertain(true);
        setError(`${(e as Error).message} 创建结果尚不确定；请手动重试同一次创建，或刷新后检查授权历史。`);
        void refreshState();
      }
    } finally { if (mounted.current) setIssuing(false); w.endMutation(); }
  }
  async function revoke(grant: ReadGrant) {
    if (revokingRef.current) return;
    revokingRef.current = grant.id; setRevoking(grant.id); setError(""); setNotice("");
    try {
      await api(`/local-tools/grants/${encodeURIComponent(grant.id)}/revoke`, "POST", { revision: grant.revision });
      if (ownedRef.current?.grant.id === grant.id) {
        keepOwned(null); setInvalidatedGrant(""); setResult(null); setLastSuccess(null); setRetry(null);
      }
      if (issueUncertain && preview?.id === grant.previewId) {
        setIssueUncertain(false); setPreview(null); setConsent(false); issueAttempt.current = null;
      }
      setNotice("已停止授权，后续调用不可继续；正在进行的调用请查看最终状态。");
      await refreshState();
    } catch (e) { setError((e as Error).message); await refreshState(); }
    finally { revokingRef.current = ""; if (mounted.current) setRevoking(""); }
  }
  async function cancelCall() {
    if (!activeAttempt || cancelling) return;
    const { grantId, operationId } = activeAttempt.payload;
    setCancelling(true); setError("");
    try {
      const response = await api<{ cancelRequested: true; completed?: true }>(
        `/local-tools/grants/${encodeURIComponent(grantId)}/calls/${encodeURIComponent(operationId)}/cancel`, "POST", {},
      );
      setNotice(response.completed ? "这次调用已结束；请查看历史状态。授权本身没有停止。" : "已请求取消本次调用；最终状态以历史为准，授权本身没有停止。");
      await refreshState();
    } catch (e) { setError((e as Error).message); await refreshState(); }
    finally { if (mounted.current) setCancelling(false); }
  }
  async function run(attempt: RequestAttempt) {
    const auth = ownedRef.current;
    if (!auth || !usable || !currentGrant || Date.parse(currentGrant.expiresAt) <= Date.now() || runningRef.current || revokingRef.current || attempt.payload.grantId !== auth.grant.id) {
      setNow(Date.now()); return;
    }
    runningRef.current = attempt; setRunning(attempt); setRetry(null); setError(""); setNotice("");
    try {
      const response = await invokeWithCapability(attempt.payload, auth.capability);
      if (!mounted.current) return;
      if (ownedRef.current?.grant.id === attempt.payload.grantId && !revokingRef.current) {
        setResult(response); setLastSuccess(response.data ? attempt.payload : null);
        if (response.call.status === "running") {
          setRetry(attempt);
          setNotice("该次调用仍在进行；可稍后重试同一次调用或请求取消。");
        } else if (response.call.status !== "succeeded") {
          setError(`本次调用${callStatus[response.call.status]}${response.call.error ? `：${response.call.error}` : ""}。详情见调用记录。`);
        }
        if (["READ_SOURCE_CHANGED", "READ_SOURCE_UNAVAILABLE", "READ_GRANT_EXPIRED", "READ_GRANT_SESSION_CHANGED", "READ_GRANT_INACTIVE", "READ_CAPABILITY_INVALID"].includes(response.call.error ?? ""))
          setInvalidatedGrant(attempt.payload.grantId);
        if (attempt.payload.tool === "knowledge.read" && response.data?.nextOffset != null)
          setOffset(response.data.nextOffset);
      }
      await refreshState();
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof ApiError) {
        setError(e.message);
        if (["READ_SOURCE_CHANGED", "READ_SOURCE_UNAVAILABLE", "READ_GRANT_EXPIRED", "READ_GRANT_SESSION_CHANGED", "READ_GRANT_INACTIVE", "READ_CAPABILITY_INVALID"].includes(e.code ?? ""))
          setInvalidatedGrant(attempt.payload.grantId);
      }
      else {
        setRetry(attempt);
        setError(`${(e as Error).message} 本次结果尚不确定；可手动重试同一次调用，不会自动重发。`);
      }
      await refreshState();
    } finally { runningRef.current = null; if (mounted.current) setRunning(null); }
  }
  function call() {
    if (!currentGrant || !usable || quotaExhausted || running || retry) return;
    const envelope = { grantId: currentGrant.id, revision: currentGrant.revision, agentId: localReaderId, operationId: crypto.randomUUID() };
    let payload: ReadInvoke;
    if (tool === "knowledge.search") {
      if (query.trim().length < 2 || query.trim().length > 200 || !searchBooks.length || !Number.isInteger(limit) || limit < 1 || limit > 6) {
        setError("请输入 2 至 200 字的查询，选择书籍，并将结果条数设为 1 至 6。"); return;
      }
      payload = { ...envelope, tool, arguments: { query: query.trim(), year: currentGrant.input.year, bookIds: searchBooks, limit, strategy } };
    } else {
      if (!Number.isInteger(readPage) || readPage < 1 || readPage > 10000 || !Number.isInteger(offset) || offset < 0 || offset > 200000 || !Number.isInteger(length) || length < 1 || length > 6000) {
        setError("请检查页码、起始位置和读取长度。" ); return;
      }
      if (!currentGrant.input.scopes.some((scope) => scope.bookId === readBook && readPage >= scope.fromPage && readPage <= scope.toPage)) {
        setError("该页不在授权范围内，请选择已授权的书籍和页码。" ); return;
      }
      payload = { ...envelope, tool, arguments: { bookId: readBook, year: currentGrant.input.year, page: readPage, offset, length } };
    }
    void run({ payload });
  }
  function nextPart() {
    if (!currentGrant || quotaExhausted || !lastSuccess || lastSuccess.tool !== "knowledge.read" || result?.data?.nextOffset == null || running || retry) return;
    void run({ payload: { ...lastSuccess, revision: currentGrant.revision, operationId: crypto.randomUUID(), arguments: { ...lastSuccess.arguments, offset: result.data.nextOffset } } });
  }

  return (
    <div className="local-tools">
      <Heading eyebrow="LOCAL · READ ONLY" title="本机资料助手" description="限定范围查找或读取个人教材，先预览并确认，再建立短期授权。" />
      <div className="lt-intro">
        <div className="lt-intro-icon"><ShieldCheck size={23} /></div>
        <div><strong>由你指定资料范围和使用额度</strong><p>这是确定性的本地工具，不调用外部模型服务、不外发资料，尚未接入第三方 Harness。混合或向量检索可使用本机 BGE 向量模型。教材 OCR 可能有误，公式、数字和表格请核对原页。</p></div>
      </div>
      {stateError && <div className="lt-error" role="alert">状态读取失败：{stateError} <button type="button" onClick={() => void refreshState(true)}>重试</button></div>}
      {error && <div className="lt-error" role="alert">{error}</div>}
      {notice && <div className="lt-notice" role="status">{notice}</div>}
      {loading && !snapshot ? <section className="lt-panel"><p>正在读取本机资料与授权状态…</p></section> : !snapshot ? <section className="lt-panel"><p>本机资料与授权状态暂不可用，请重试。</p><button type="button" className="secondary" onClick={() => void refreshState(true)}>重新加载</button></section> : <>
        {snapshot && !snapshot.sourceAvailable && <div className="lt-notice">当前本机资料或索引不可用。请先在“教材阅读”中连接资料，然后刷新状态。 <button type="button" onClick={() => void refreshState(true)}>刷新</button></div>}
        {snapshot?.notice && <p className="lt-muted">{snapshot.notice}</p>}

        <section className="lt-panel" aria-labelledby="lt-setup-title">
          <div className="lt-section-head"><div><span className="lt-step">01 / 授权范围</span><h2 id="lt-setup-title">准备短期授权</h2></div><LockKeyhole size={20} /></div>
          <p className="lt-muted">页码是 PDF 阅读器中的PDF页码，不是书页印刷页码。最多 6 个范围，合计 120 页。</p>
          {issueUncertain && <p className="lt-notice">上一次创建结果尚未确认，草稿已暂时锁定。请重试同一次创建，或刷新后在下方历史中检查并停止旧授权。</p>}
          <fieldset className="lt-fields" disabled={preparing || issuing || issueUncertain}>
            <label>使用目的 <span>（2–160 字）</span><input value={input.purpose} maxLength={160} onChange={(e) => editInput({ ...input, purpose: e.target.value })} placeholder="例如：查找本周复习的会计概念" /></label>
            <div className="lt-grid-two">
              <label>资料年份<input type="number" min={2026} max={2040} value={input.year} onChange={(e) => editInput({ ...input, year: Number(e.target.value) })} /></label>
              <div className="lt-year-hint">当前目标年份：{targetYear}。{input.year !== targetYear ? "资料年份与目标年份不同。" : ""}</div>
            </div>
            {input.year !== targetYear && <label className="lt-check"><input type="checkbox" checked={input.allowReferenceYear} onChange={(e) => editInput({ ...input, allowReferenceYear: e.target.checked })} />我了解该资料年份不同，同意仅作为基础参考。</label>}
            <div className="lt-scope-list">{input.scopes.map((scope, index) => {
              const book = books.find((item) => item.id === scope.bookId);
              const matched = book?.chapters.find((chapter) => chapter.startPage === scope.fromPage && chapter.endPage === scope.toPage);
              return <div className="lt-scope" key={index}>
                <div className="lt-scope-title"><strong>范围 {index + 1}</strong>{input.scopes.length > 1 && <button type="button" className="lt-text-button" onClick={() => editInput({ ...input, scopes: input.scopes.filter((_, i) => i !== index) })}>移除</button>}</div>
                <div className="lt-scope-grid">
                  <label>书籍<select value={scope.bookId} onChange={(e) => editScope(index, { bookId: e.target.value as BookId, fromPage: 1, toPage: 1 })}>{bookIds.map((id) => <option key={id} value={id}>{describeBook(id, books)}</option>)}</select></label>
                  <label>章节快捷填页<select value={matched?.id ?? ""} onChange={(e) => selectChapter(index, e.target.value)}><option value="">手动输入页码</option>{book?.chapters.map((chapter: Chapter) => <option key={chapter.id} value={chapter.id}>{chapter.title} · {chapter.startPage}–{chapter.endPage}</option>)}</select></label>
                  <label>起始页<input type="number" min={1} max={book?.pages ?? 10000} value={scope.fromPage} onChange={(e) => editScope(index, { fromPage: Number(e.target.value) })} /></label>
                  <label>结束页<input type="number" min={1} max={book?.pages ?? 10000} value={scope.toPage} onChange={(e) => editScope(index, { toPage: Number(e.target.value) })} /></label>
                </div>
                {book && <small>全书 {book.pages} 个物理页。</small>}
                {matched && matched.verification !== "toc-and-page-checked" && <p className="lt-inline-warning">此章节的首页定位为估计值，请核对原页后调整范围。</p>}
                {!book && <p className="lt-inline-warning">教材目录暂不可用，连接本机资料后可使用章节快捷填页。</p>}
              </div>;
            })}</div>
            <div className="lt-row"><button type="button" className="secondary" disabled={input.scopes.length >= 6} onClick={() => editInput({ ...input, scopes: [...input.scopes, { bookId: "accounting", fromPage: 1, toPage: 1 }] })}>＋ 增加范围</button><span className={totalPages > 120 ? "lt-invalid" : "lt-muted"}>合计 {totalPages} / 120 页</span></div>
            <div><strong className="lt-label-title">允许的工具</strong><div className="lt-check-row">{(["knowledge.search", "knowledge.read"] as LocalReadTool[]).map((item) => <label className="lt-check" key={item}><input type="checkbox" checked={input.tools.includes(item)} onChange={(e) => editInput({ ...input, tools: e.target.checked ? [...input.tools, item] : input.tools.filter((value) => value !== item) })} />{toolLabels[item]}</label>)}</div></div>
            <details className="lt-details"><summary>期限与使用上限</summary><div className="lt-limits">
              <label>期限（分钟，1–60）<input type="number" min={1} max={60} value={input.ttlMinutes} onChange={(e) => editInput({ ...input, ttlMinutes: Number(e.target.value) })} /></label>
              <label>最多调用次数（1–60）<input type="number" min={1} max={60} value={input.maxCalls} onChange={(e) => editInput({ ...input, maxCalls: Number(e.target.value) })} /></label>
              <label>累计返回字符上限（1000–100000）<input type="number" min={1000} max={100000} value={input.maxOutputChars} onChange={(e) => editInput({ ...input, maxOutputChars: Number(e.target.value) })} /></label>
              <label>单次返回字符上限（1000–8000）<input type="number" min={1000} max={8000} value={input.maxCharsPerCall} onChange={(e) => editInput({ ...input, maxCharsPerCall: Number(e.target.value) })} /></label>
            </div></details>
          </fieldset>
          <div className="lt-actions"><button type="button" className="primary" onClick={() => void prepare()} disabled={preparing || issuing || issueUncertain || !snapshot?.sourceAvailable || Boolean(stateError)}>{preparing ? "正在准备…" : "准备授权预览"}</button>{validation && dirty && <span className="lt-muted">{validation}</span>}</div>
        </section>

        {preview && <section className="lt-panel lt-preview" aria-labelledby="lt-preview-title">
          <div className="lt-section-head"><div><span className="lt-step">02 / 检查并同意</span><h2 id="lt-preview-title">确认本次授权</h2></div><ShieldCheck size={20} /></div>
          <p><strong>本机资料助手</strong> · 本机个人空间 · {preview.input.year} 年资料</p>
          <p>用途：{preview.input.purpose}</p>
          <ul>{preview.scopes.map((scope, index) => <li key={index}>{scope.bookTitle} · PDF 第 {scope.fromPage}–{scope.toPage} 页</li>)}</ul>
          <p>工具：{preview.input.tools.map((item) => toolLabels[item]).join("、")}；期限 {preview.input.ttlMinutes} 分钟；最多 {preview.input.maxCalls} 次；累计 {preview.input.maxOutputChars} 字，单次 {preview.input.maxCharsPerCall} 字。</p>
          {preview.notices.map((item, index) => <p className="lt-inline-warning" key={index}>{item}</p>)}
          <details className="lt-details"><summary>来源信息</summary><p>资料版本：{preview.sourceVersion}</p>{preview.scopes.map((scope, index) => <p key={index}>{scope.bookTitle} · 文件摘要：{scope.sourceSha256}</p>)}</details>
          <p className="lt-muted">预览有效至 {timeLabel(preview.expiresAt)}。来源改变或授权过期后需重新准备。</p>
          <label className="lt-check lt-consent"><input type="checkbox" checked={consent} disabled={issuing} onChange={(e) => setConsent(e.target.checked)} />我已核对书籍、PDF页码、用途和上限，同意在本机建立此短期读取权限。</label>
          <button className="primary" type="button" onClick={() => void issue()} disabled={!consent || issuing || !snapshot?.sourceAvailable || Boolean(stateError) || existingActive || Boolean(running)}>{issuing ? "正在创建…" : issueUncertain ? "重试同一次创建" : "同意并创建授权"}</button>
          {existingActive && <p className="lt-muted">请先停止当前授权，再创建新的授权。</p>}
        </section>}

        {owned && <section className="lt-panel" aria-labelledby="lt-use-title">
          <div className="lt-section-head"><div><span className="lt-step">03 / 使用工具</span><h2 id="lt-use-title">当前页面的授权</h2></div><FileSearch size={20} /></div>
          {currentGrant ? <>
            <p className="lt-muted">{grantStatus[currentGrant.status]} · 到期 {timeLabel(currentGrant.expiresAt)} · 已调用 {currentGrant.callsUsed} / {currentGrant.input.maxCalls} 次 · 已返回 {currentGrant.outputCharsUsed} / {currentGrant.input.maxOutputChars} 字</p>
            <p className="lt-muted">{currentGrant.scopes.map((scope) => `${scope.bookTitle} ${scope.fromPage}–${scope.toPage} 页`).join("；")}</p>
            {!usable && <p className="lt-inline-warning">当前授权不可继续使用。可能已过期、来源发生变化、会话变化或状态暂不可用；请检查历史并重新创建。</p>}
            {usable && quotaExhausted && <p className="lt-inline-warning">本次授权的调用次数或剩余字符额度已用尽；如需继续，请停止后重新准备授权。</p>}
            <div className="lt-actions"><button type="button" className="secondary" onClick={() => void revoke(currentGrant)} disabled={currentGrant.status !== "active" || Boolean(revoking)}>{revoking === currentGrant.id ? "正在停止…" : "停止授权"}</button>
              {activeAttempt && <button type="button" className="secondary" onClick={() => void cancelCall()} disabled={cancelling}>{cancelling ? "正在请求取消…" : "取消本次调用"}</button>}
              <span className="lt-muted">停止授权阻止后续调用；取消本次调用不会停止授权。</span></div>
            {usable && <>
              <div className="lt-tabs" role="tablist" aria-label="本机只读工具">{currentGrant.input.tools.map((item) => <button key={item} type="button" role="tab" aria-selected={tool === item} onClick={() => setTool(item)}>{toolLabels[item]}</button>)}</div>
              {tool === "knowledge.search" ? <div className="lt-fields">
                <label>查找内容<input value={query} maxLength={200} onChange={(e) => setQuery(e.target.value)} placeholder="输入至少两个字的关键词" /></label>
                <div><strong className="lt-label-title">查找书籍</strong><div className="lt-check-row">{allowedBooks.map((id) => <label className="lt-check" key={id}><input type="checkbox" checked={searchBooks.includes(id)} onChange={(e) => setSearchBooks((old) => e.target.checked ? [...old, id] : old.filter((v) => v !== id))} />{describeBook(id, books)}</label>)}</div></div>
                <details className="lt-details"><summary>查找选项</summary><div className="lt-limits"><label>资料年份<input value={currentGrant.input.year} readOnly /></label><label>最多条数<input type="number" min={1} max={6} value={limit} onChange={(e) => setLimit(Number(e.target.value))} /></label><label>检索方式<select value={strategy} onChange={(e) => setStrategy(e.target.value as typeof strategy)}><option value="hybrid">混合</option><option value="lexical">关键词</option><option value="vector">向量</option></select></label></div><p className="lt-muted">混合和向量方式在本机向量可用时使用 BGE；不可用时按服务返回说明处理。</p></details>
              </div> : <div className="lt-fields"><div className="lt-limits">
                <label>书籍<select value={readBook} onChange={(e) => { const id = e.target.value as BookId; setReadBook(id); setReadPage(currentGrant.input.scopes.find((scope) => scope.bookId === id)?.fromPage ?? 1); setOffset(0); }}>{allowedBooks.map((id) => <option key={id} value={id}>{describeBook(id, books)}</option>)}</select></label>
                <label>资料年份<input value={currentGrant.input.year} readOnly /></label>
                <label>PDF PDF页码<input type="number" min={1} max={10000} value={readPage} onChange={(e) => { setReadPage(Number(e.target.value)); setOffset(0); }} /></label>
                <label>起始字符位置<input type="number" min={0} max={200000} value={offset} onChange={(e) => setOffset(Number(e.target.value))} /></label>
                <label>读取长度（最多 6000 字符）<input type="number" min={1} max={6000} value={length} onChange={(e) => setLength(Number(e.target.value))} /></label>
              </div></div>}
              <div className="lt-actions"><button type="button" className="primary" disabled={Boolean(quotaExhausted || running || retry)} onClick={call}>{running ? "调用中…" : toolLabels[tool]}</button>
                {retry && !running && <button type="button" className="secondary" onClick={() => void run(retry)}>重试上一次调用</button>}
              </div>
              {retry && <p className="lt-inline-warning">上一次请求的结果尚不确定。重试会使用相同内容和操作 ID；也可取消该次调用或停止授权。</p>}
              {result?.data && <div className="lt-result" aria-live="polite"><div className="lt-section-head"><h3>本次返回</h3><span>{result.replayed ? "重试结果" : "已完成"} · {result.call.outputChars} 字符</span></div>
                <p className="lt-muted">{result.data.notice}</p>{result.data.truncated && <p className="lt-inline-warning">结果已截断，请缩小范围或继续读取下一段。</p>}
                {result.data.items.length ? result.data.items.map((item, index) => <Excerpt key={`${item.bookId}-${item.pdfPage}-${item.startOffset}-${index}`} item={item} onOpen={() => w.openTextbookReference({ bookId: item.bookId, chapterId: item.chapterId, page: item.pdfPage })} />) : <p className="lt-empty">没有找到符合范围的内容。可调整查询或阅读原页。</p>}
                {lastSuccess?.tool === "knowledge.read" && result.data.nextOffset != null && <button type="button" className="secondary" disabled={Boolean(quotaExhausted || running || retry)} onClick={nextPart}>读取下一段</button>}
              </div>}
            </>}
          </> : <><p className="lt-inline-warning">当前授权状态不可用。请刷新历史；未确认有效前无法继续调用。</p><div className="lt-actions"><button type="button" className="secondary" disabled={Boolean(revoking)} onClick={() => void revoke(owned.grant)}>{revoking === owned.grant.id ? "正在停止…" : "尝试停止授权"}</button>{activeAttempt && <button type="button" className="secondary" onClick={() => void cancelCall()} disabled={cancelling}>{cancelling ? "正在请求取消…" : "取消本次调用"}</button>}</div></>}
        </section>}

        <section className="lt-panel" aria-labelledby="lt-history-title">
          <div className="lt-section-head"><div><span className="lt-step">记录 / 摘要</span><h2 id="lt-history-title">授权与调用历史</h2></div><button type="button" className="secondary" onClick={() => void refreshState(true)}>刷新状态</button></div>
          <p className="lt-muted">历史只显示授权和近期调用摘要，不显示教材正文。刷新页面后，需要新建授权才能继续调用；旧授权仍可在此停止。</p>
          {!snapshot?.grants.length ? <p className="lt-empty">还没有授权记录。准备好用途和页码范围后，即可创建短期授权。</p> : <div className="lt-history">{snapshot.grants.map((grant) => {
            const calls = snapshot.calls.filter((call) => call.grantId === grant.id);
            return <article className="lt-history-item" key={grant.id}><div className="lt-history-title"><strong>{grant.input.purpose}</strong><span>{grantStatus[grant.status]}</span></div>
              <p>{grant.input.year} 年 · {grant.scopes.map((scope) => `${scope.bookTitle} ${scope.fromPage}–${scope.toPage} 页`).join("；")}</p>
              <p>已调用 {grant.callsUsed} / {grant.input.maxCalls} 次 · 已返回 {grant.outputCharsUsed} / {grant.input.maxOutputChars} 字 · 创建 {timeLabel(grant.createdAt)} · 到期 {timeLabel(grant.expiresAt)}</p>
              {grant.status === "active" && <button type="button" className="secondary" disabled={Boolean(revoking)} onClick={() => void revoke(grant)}>{revoking === grant.id ? "正在停止…" : "停止此授权"}</button>}
              <details className="lt-details"><summary>近期调用记录（{calls.length}）</summary>{calls.length ? calls.map((call) => <div className="lt-call" key={call.id}><span>{toolLabels[call.tool]} · {callStatus[call.status]} · 返回 {call.outputChars} 字</span><span>{timeLabel(call.createdAt)}{call.finishedAt ? ` → ${timeLabel(call.finishedAt)}` : ""}</span>{call.error && <span className="lt-inline-warning">{call.error}</span>}</div>) : <p className="lt-muted">暂无近期调用记录。</p>}</details>
            </article>;
          })}</div>}
        </section>
      </>}
    </div>
  );
}

function Excerpt({ item, onOpen }: { item: ToolExcerpt; onOpen: () => void }) {
  return <article className="lt-excerpt"><div className="lt-excerpt-head"><div><BookOpen size={15} /><strong>{item.bookTitle} · PDF 第 {item.pdfPage} 页</strong></div><button type="button" className="lt-text-button" onClick={onOpen}>查看原页</button></div>
    <p className="lt-muted">{item.year} 年 · 字符 {item.startOffset}–{item.endOffset} · {item.quality}{item.truncated ? " · 已截断" : ""}</p>
    <p className="lt-excerpt-text">{item.text || "本段没有可提取的文字。"}</p>
    {item.warnings.map((warning, index) => <p className="lt-inline-warning" key={index}>{warning}</p>)}
    <details className="lt-details"><summary>来源信息</summary><p>资料摘要：{item.sourceSha256}</p><p>文本摘要：{item.textSha256}</p></details>
  </article>;
}
