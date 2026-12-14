import { useEffect, useRef, useState } from "react";
import { ArrowRight, Download, FileText, Plus, RefreshCw, X } from "lucide-react";
import { workshopContentSchema, workshopPreviewInputSchema, workshopSourceSelectionSchema, type WorkshopComparison, type WorkshopContent, type WorkshopExport, type WorkshopKind, type WorkshopLayout, type WorkshopPreview, type WorkshopPreviewInput, type WorkshopSection, type WorkshopSource, type WorkshopSourceSelection, type WorkshopState, type WorkshopView, type WorkshopWritingPreview } from "../../shared/content-workshop";
import type { WorkflowDefinition } from "../../shared/workflows";
import { api, ApiError } from "../workspace";
import WorkshopLearningPack from "./WorkshopLearningPack";
import "./ContentWorkshop.css";

type Props = { onClose: () => void; onWorkflow: (workflow: WorkflowDefinition) => boolean; initialDocument?: { id: string; revision: number } };
type SourceDraft = { kind: WorkshopSourceSelection["kind"]; eventId: string; candidateId: string; bookId: string; page: string; start: string; length: string };
type CreateDraft = { title: string; kind: WorkshopKind; goal: string; targetYear: string; scopeNote: string; sources: SourceDraft[]; runId: string; node: string };
type PendingDocument = { previewId: string; payloadHash: string; operationId: string; acceptHistorical: boolean };
type PendingWriting = { previewId: string; payloadHash: string; operationId: string };
type PendingAppend = { documentId: string; revision: number; previewId: string; payloadHash: string; acceptHistorical: boolean };
type Category = "sources" | "correctness" | "layout";
const docPendingKey = "duli.workshop.pending-document.v1", writingPendingKey = "duli.workshop.pending-writing.v1", appendPendingKey = "duli.workshop.pending-append.v1";
const path = "/content-workshop", docPath = (id: string) => `${path}/documents/${encodeURIComponent(id)}`;
const kinds: Record<WorkshopKind, string> = { lecture: "讲义", questions: "题目", course: "课程", slides: "PPT", comparison: "资料对照" };
const supportNames: Record<WorkshopSection["support"], string> = { source: "有来源支持", inference: "推断", unverified: "待核实" };
const sourceStatus: Record<WorkshopSource["status"], string> = { current: "当前来源", historical: "历史版本", snapshot: "已保存快照", unavailable: "原来源不可用" };
const categories: Record<Category, string> = { sources: "来源", correctness: "正确性", layout: "排版" };
const displayTime = (value: string) => Number.isNaN(Date.parse(value)) ? value : new Date(value).toLocaleString("zh-CN");
const initialSource = (): SourceDraft => ({ kind: "event", eventId: "", candidateId: "", bookId: "", page: "1", start: "1", length: "400" });
const initialCreate = (): CreateDraft => ({ title: "", kind: "lecture", goal: "", targetYear: "", scopeNote: "", sources: [], runId: "", node: "" });
const blankSection = (): WorkshopSection => ({ id: crypto.randomUUID(), title: "", body: "", notes: "", answer: "", explanation: "", support: "unverified", citations: [] });
function storageRead<T extends { previewId: string; payloadHash: string; operationId: string }>(key: string): T | null {
  try { const value = JSON.parse(sessionStorage.getItem(key) ?? "null"); return value && typeof value.previewId === "string" && typeof value.payloadHash === "string" && typeof value.operationId === "string" ? value as T : null; } catch { return null; }
}
function readPendingAppend(): PendingAppend | null {
  try { const value = JSON.parse(sessionStorage.getItem(appendPendingKey) ?? "null"); return value && typeof value.documentId === "string" && typeof value.revision === "number" && typeof value.previewId === "string" && typeof value.payloadHash === "string" && typeof value.acceptHistorical === "boolean" ? value as PendingAppend : null; } catch { return null; }
}
function storageWrite(key: string, value: unknown | null) { try { if (value === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } }
function parseSource(draft: SourceDraft): WorkshopSourceSelection | null {
  const raw = draft.kind === "event" ? { kind: draft.kind, eventId: draft.eventId, start: Number(draft.start) - 1, length: Number(draft.length) } : draft.kind === "rule-candidate" ? { kind: draft.kind, candidateId: draft.candidateId } : { kind: draft.kind, bookId: draft.bookId, page: Number(draft.page), start: Number(draft.start) - 1, length: Number(draft.length) };
  const result = workshopSourceSelectionSchema.safeParse(raw); return result.success ? result.data : null;
}
function isUncertain(error: unknown) { return !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429; }

function SourcePicker({ state, value, onChange, label, compare = false }: { state: WorkshopState; value: SourceDraft; onChange: (value: SourceDraft) => void; label: string; compare?: boolean }) {
  const patch = (next: Partial<SourceDraft>) => onChange({ ...value, ...next });
  return <div className="workshop-source-picker"><label>{label}类型<select aria-label={`${label} 类型`} value={value.kind} onChange={e => patch({ kind: e.target.value as SourceDraft["kind"] })}><option value="event">来源观察事件</option>{!compare && <option value="rule-candidate">规则候选</option>}<option value="textbook" disabled={!state.textbooksAvailable}>本机教材页面{!state.textbooksAvailable ? "（未连接）" : ""}</option></select></label>
    {value.kind === "event" && <label>观察事件<select aria-label={`${label} 观察事件`} value={value.eventId} onChange={e => { const event = state.events.find(item => item.id === e.target.value); patch({ eventId: e.target.value, start: "1", length: String(Math.max(1, Math.min(400, event?.chars ?? 400))) }); }}><option value="">请选择事件</option>{state.events.map(event => <option key={event.id} value={event.id}>{event.sourceName} · {event.title} · {event.version} · {event.chars} 字符</option>)}</select>{!state.events.length && <small>暂无观察事件，可先到“来源与观察”登记并检查。</small>}</label>}
    {value.kind === "rule-candidate" && <label>规则候选<select aria-label={`${label} 规则候选`} value={value.candidateId} onChange={e => patch({ candidateId: e.target.value })}><option value="">请选择候选</option>{state.candidates.map(item => <option key={item.id} value={item.id}>{item.ruleName} · {item.sourceTitle} · {item.chars} 字符{item.current ? "" : " · 历史或已处置"}</option>)}</select><small>使用候选已经固定的摘录范围。</small></label>}
    {value.kind === "textbook" && <div className="workshop-grid"><label>教材<select aria-label={`${label} 教材`} value={value.bookId} onChange={e => patch({ bookId: e.target.value, page: "1" })}><option value="">请选择教材</option>{state.books.map(book => <option key={book.id} value={book.id}>{book.title} · {book.year} · {book.pages} 页</option>)}</select></label><label>PDF 页码<input aria-label={`${label} 教材页码`} type="number" min={1} max={state.books.find(book => book.id === value.bookId)?.pages ?? 10000} step={1} value={value.page} onChange={e => patch({ page: e.target.value })} /></label></div>}
    {value.kind !== "rule-candidate" && <div className="workshop-grid"><label>起始位置（从 1 开始）<input aria-label={`${label} 起始位置`} type="number" min={1} max={50001} step={1} value={value.start} onChange={e => patch({ start: e.target.value })} /></label><label>读取长度（最多 4000）<input aria-label={`${label} 读取长度`} type="number" min={1} max={4000} step={1} value={value.length} onChange={e => patch({ length: e.target.value })} /></label></div>}
    {value.kind === "textbook" && <p className="workshop-muted">只在本机读取选定页面；实际取得范围以预览为准，不会因读取而外发。</p>}
  </div>;
}

function Sources({ sources }: { sources: WorkshopSource[] }) {
  if (!sources.length) return <p className="workshop-muted">未选择来源；草稿需自行补充并核实。</p>;
  return <div className="workshop-source-list">{sources.map(source => <article key={source.id}><div className="workshop-source-head"><strong>{source.title}</strong><span>{sourceStatus[source.status]}</span></div><p>{source.locator} · {source.version} · 起始 {source.start + 1}，实际 {source.length} 字符</p>{source.quality && <p>识别质量：{source.quality}</p>}{source.notice && <p>{source.notice}</p>}<details><summary>展开来源摘录（纯文本）</summary><pre>{source.text}</pre><p className="workshop-hash">摘录摘要 {source.excerptHash}</p></details></article>)}</div>;
}

function ContentPreview({ content, sources }: { content: WorkshopContent; sources: WorkshopSource[] }) {
  return <div className="workshop-content-preview"><p><strong>{content.title}</strong> · {kinds[content.kind]}{content.targetYear ? ` · ${content.targetYear}` : ""}</p><p>目标：{content.goal}</p>{content.scopeNote && <p>范围：{content.scopeNote}</p>}{content.sections.map((section, index) => <article key={section.id}><strong>{index + 1}. {section.title} · {supportNames[section.support]}</strong><pre>{section.body}</pre>{section.notes && <><small>讲者备注</small><pre>{section.notes}</pre></>}{section.answer && <><small>参考答案</small><pre>{section.answer}</pre></>}{section.explanation && <><small>解析</small><pre>{section.explanation}</pre></>}{section.citations.map((citation, i) => <div key={i}><small>逐字引文 · {sources.find(item => item.id === citation.sourceId)?.title ?? "来源"}</small><pre>{citation.quote}</pre></div>)}{section.table && <div className="workshop-table-scroll"><table><thead><tr>{section.table.headers.map((cell, i) => <th key={i}>{cell}</th>)}</tr></thead><tbody>{section.table.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody></table></div>}</article>)}</div>;
}

function SlidePreview({ layout, index }: { layout: WorkshopLayout; index: number }) {
  const page = layout.pages[index]; if (!page) return null;
  const cover = page.kind === "cover", titleSize = cover ? 56 : 40, titleTop = cover ? 81.6 : 52.8, titleStep = cover ? 64.32 : 46.08;
  return <svg className="workshop-slide" viewBox="0 0 1280 720" role="img" aria-label={`PPT 第 ${index + 1} 页版式预览`}>
    <rect width="1280" height="720" fill="#101B1F" /><g fontFamily="Microsoft YaHei, sans-serif" dominantBaseline="text-before-edge">
      {page.titleLines.map((line, i) => <text key={`t${i}`} x="67.2" y={titleTop + i * titleStep} fontSize={titleSize} fontWeight="bold" fill="#E8F1EE">{line}</text>)}
      {page.bodyLines.map((line, i) => <text key={`b${i}`} x="67.2" y={page.bodyY * 96 + i * (32 * 4 / 3)} fontSize={22 * 4 / 3} fill="#DFE9E6">{line}</text>)}
      {page.table && [page.table.headers, ...page.table.rows].map((row, rowIndex) => {
        const heights = page.tableRowHeights ?? Array(page.table!.rows.length + 1).fill(.48), top = page.bodyY * 96 + heights.slice(0, rowIndex).reduce((sum, height) => sum + height * 96, 0), height = (heights[rowIndex] ?? .48) * 96, width = 1142.4 / row.length;
        return row.map((cell, col) => { const left = 67.2 + col * width, clip = `workshop-table-${index}-${rowIndex}-${col}`; return <g key={`${rowIndex}-${col}`}><clipPath id={clip}><rect x={left + 2} y={top + 2} width={width - 4} height={height - 4} /></clipPath><rect x={left} y={top} width={width} height={height} fill={rowIndex === 0 ? "#294440" : "#15262A"} stroke="#47605E" strokeWidth={4 / 3} /><text x={left + 16 / 3} y={top + 16 / 3} fontSize="24" fontWeight={rowIndex === 0 ? "bold" : "normal"} fill={rowIndex === 0 ? "#E8F1EE" : "#DFE9E6"} clipPath={`url(#${clip})`}>{cell.split("\n").map((line, i) => <tspan key={i} x={left + 16 / 3} y={top + 16 / 3 + i * .34 * 96}>{line}</tspan>)}</text></g>; });
      })}
      <text x="67.2" y="672" fontSize="14" fill="#9FBAB5">{page.footer}</text>
    </g></svg>;
}

export default function ContentWorkshop({ onClose, onWorkflow, initialDocument }: Props) {
  const [state, setState] = useState<WorkshopState | null>(null), [loading, setLoading] = useState(true);
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState("");
  const [tab, setTab] = useState<"documents" | "compare">("documents");
  const [createForm, setCreateForm] = useState<CreateDraft>(initialCreate), createBaseline = useRef(JSON.stringify(initialCreate()));
  const [preview, setPreview] = useState<WorkshopPreview | null>(null), [createAck, setCreateAck] = useState(false), [acceptHistorical, setAcceptHistorical] = useState(false);
  const [view, setView] = useState<WorkshopView | null>(null), [draft, setDraft] = useState<WorkshopContent | null>(null), [baseline, setBaseline] = useState(""), [draftRevision, setDraftRevision] = useState<number | null>(null), [sectionId, setSectionId] = useState<string | null>(null);
  const [appendSource, setAppendSource] = useState<SourceDraft>(initialSource), [appendPreview, setAppendPreview] = useState<{ value: WorkshopPreview; revision: number } | null>(null), [appendAck, setAppendAck] = useState(false), [appendHistorical, setAppendHistorical] = useState(false);
  const [layout, setLayout] = useState<WorkshopLayout | null>(null), [pageIndex, setPageIndex] = useState(0), [requireReviewed, setRequireReviewed] = useState(false);
  const [reviewCategory, setReviewCategory] = useState<Category>("sources"), [reviewDecision, setReviewDecision] = useState<"pass" | "needs-work">("pass"), [reviewNote, setReviewNote] = useState(""), [reviewAck, setReviewAck] = useState(false), [reviewExportId, setReviewExportId] = useState(""), [viewedPptx, setViewedPptx] = useState(false);
  const [writingPreview, setWritingPreview] = useState<WorkshopWritingPreview | null>(null), [writingOpen, setWritingOpen] = useState(false), [writingAck, setWritingAck] = useState(false), [createdWorkflow, setCreatedWorkflow] = useState<WorkflowDefinition | null>(null);
  const [pendingDoc, setPendingDoc] = useState<PendingDocument | null>(() => storageRead<PendingDocument>(docPendingKey)), [pendingWriting, setPendingWriting] = useState<PendingWriting | null>(() => storageRead<PendingWriting>(writingPendingKey)), [storedDoc, setStoredDoc] = useState(true), [storedWriting, setStoredWriting] = useState(true);
  const [pendingAppend, setPendingAppend] = useState<PendingAppend | null>(readPendingAppend), [storedAppend, setStoredAppend] = useState(true);
  const [older, setOlder] = useState<SourceDraft>(initialSource), [newer, setNewer] = useState<SourceDraft>(initialSource), [comparison, setComparison] = useState<WorkshopComparison | null>(null), [now, setNow] = useState(Date.now());
  const mounted = useRef(false), sequence = useRef(0), stateSequence = useRef(0), busyRef = useRef(false), dialog = useRef<HTMLElement>(null);
  const newDirty = JSON.stringify(createForm) !== createBaseline.current;
  const dirty = !!draft && JSON.stringify(draft) !== baseline;
  const newestRevision = view ? Math.max(view.document.revision, state?.documents.find(item => item.id === view.document.id)?.revision ?? 0, ...view.history.map(item => item.revision)) : 0;
  const historical = !!view && view.document.revision !== newestRevision;
  const conflicted = !!view && draftRevision !== null && draftRevision !== view.document.revision;
  const selectedSection = draft?.sections.find(section => section.id === sectionId);
  const pendingBlocked = (!!pendingDoc && !storedDoc) || (!!pendingWriting && !storedWriting) || (!!pendingAppend && !storedAppend);

  async function refresh(showLoading = false) {
    const seq = ++stateSequence.current; if (showLoading && mounted.current) setLoading(true);
    try { const next = await api<WorkshopState>(`${path}/state`, "GET", undefined, AbortSignal.timeout(15000)); if (mounted.current && seq === stateSequence.current) setState(next); return next; }
    catch (e) { if (mounted.current && seq === stateSequence.current) setError("读取内容工坊失败：" + (e as Error).message); return null; }
    finally { if (mounted.current && seq === stateSequence.current) setLoading(false); }
  }
  function begin(label: string) { if (busyRef.current) return false; busyRef.current = true; setBusy(label); setError(""); setNotice(""); return true; }
  function end() { busyRef.current = false; if (mounted.current) setBusy(""); }
  function mayLeave() { return !(view ? dirty : newDirty) || window.confirm("当前内容有未保存的修改，离开后将丢失。继续吗？"); }
  function close() { if (!busyRef.current && !pendingBlocked && mayLeave()) onClose(); }
  function resetReview() { setReviewNote(""); setReviewAck(false); setReviewExportId(""); setViewedPptx(false); }
  function adopt(next: WorkshopView) {
    setView(next); setDraft(next.document.content); setBaseline(JSON.stringify(next.document.content)); setDraftRevision(next.document.revision);
    setSectionId(old => old && next.document.content.sections.some(section => section.id === old) ? old : null); setPreview(null); setAppendPreview(null); setLayout(null); setPageIndex(0); setWritingPreview(null); setWritingOpen(false); setWritingAck(false); setCreatedWorkflow(null); resetReview();
  }
  async function loadDocument(id: string, revision?: number, preserveDraft = false) {
    const seq = ++sequence.current;
    try {
      const result = await api<WorkshopView>(`${docPath(id)}${revision ? `?revision=${revision}` : ""}`, "GET", undefined, AbortSignal.timeout(15000));
      if (result.document.id !== id || (revision !== undefined && result.document.revision !== revision)) throw Error("请求的草稿版本不存在或返回版本不匹配。");
      if (mounted.current && seq === sequence.current) { if (preserveDraft) setView(result); else adopt(result); }
      return result;
    } catch (e) { if (mounted.current && seq === sequence.current) setError("无法读取草稿版本：" + (e as Error).message); return null; }
  }
  function openDocument(id: string, revision?: number) { if (!busyRef.current && mayLeave()) { setError(""); setNotice(""); void loadDocument(id, revision); } }
  function newDocument() { if (!busyRef.current && mayLeave()) { sequence.current++; const next = initialCreate(); setCreateForm(next); createBaseline.current = JSON.stringify(next); setView(null); setDraft(null); setBaseline(""); setPreview(null); setCreateAck(false); setAcceptHistorical(false); setError(""); setNotice(""); } }
  function changeCreate(patch: Partial<CreateDraft>) { setCreateForm(old => ({ ...old, ...patch })); setPreview(null); setCreateAck(false); setAcceptHistorical(false); }
  function changeDraft(patch: Partial<WorkshopContent>) { setDraft(old => old ? { ...old, ...patch } : old); setLayout(null); setWritingPreview(null); setWritingOpen(false); setWritingAck(false); setAppendPreview(null); }
  function changeSection(id: string, patch: Partial<WorkshopSection>) { if (!draft) return; changeDraft({ sections: draft.sections.map(section => section.id === id ? { ...section, ...patch } : section) }); }

  useEffect(() => {
    mounted.current = true; void (async () => { const current = await refresh(true); if (mounted.current && current && initialDocument) await loadDocument(initialDocument.id, initialDocument.revision); })(); dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => { mounted.current = false; sequence.current++; stateSequence.current++; };
  }, []);
  useEffect(() => { if (!preview && !writingPreview && !appendPreview) return; const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, [preview, writingPreview, appendPreview]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (event.key !== "Tab" || !dialog.current) return;
      const items = Array.from(dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')).filter(item => item.getClientRects().length > 0);
      if (!items.length) return; const index = items.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && index <= 0) { event.preventDefault(); items[items.length - 1].focus(); }
      else if (!event.shiftKey && (index === items.length - 1 || index < 0)) { event.preventDefault(); items[0].focus(); }
    };
    window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  });
  useEffect(() => {
    if (!(view ? dirty : newDirty) && !pendingDoc && !pendingWriting && !pendingAppend) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload); return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [view, dirty, newDirty, pendingDoc, pendingWriting, pendingAppend]);

  function createInput(): WorkshopPreviewInput | null {
    if (!state) return null;
    const sources = createForm.sources.map(parseSource);
    if (sources.some(source => !source)) { setError("请选择每个来源并核对页码、起点与长度（1–4000）。"); return null; }
    if (sources.some(source => source?.kind === "textbook") && !state.textbooksAvailable) { setError("本机教材尚未连接，请先连接教材或移除此来源。"); return null; }
    const run = state.runs.find(item => item.id === createForm.runId), node = run?.nodes.find(item => `${item.id}:${item.channel}` === createForm.node);
    if (createForm.runId && !node) { setError("请选择一条已完成运行的输出节点。"); return null; }
    const result = workshopPreviewInputSchema.safeParse({ title: createForm.title, kind: createForm.kind, goal: createForm.goal, targetYear: createForm.targetYear ? Number(createForm.targetYear) : null, scopeNote: createForm.scopeNote, sources, output: run && node ? { runId: run.id, nodeId: node.id, channel: node.channel } : null });
    if (!result.success) { setError("请填写至少 2 字的标题和目标，核对适用年份（2026–2040）以及来源范围。"); return null; }
    return result.data;
  }
  async function prepareDocument() {
    if (pendingDoc) return; const input = createInput(); if (!input || !begin("preview")) return;
    setPreview(null); setCreateAck(false); setAcceptHistorical(false);
    try { const result = await api<WorkshopPreview>(`${path}/previews`, "POST", input, AbortSignal.timeout(30000)); if (mounted.current) { setPreview(result); setNow(Date.now()); setNotice("预览只读取所选内容，尚未保存草稿，也没有调用模型。"); } }
    catch (e) { if (mounted.current) { await refresh(); setError("无法准备草稿预览，请刷新来源后核对：" + (e as Error).message); } }
    finally { end(); }
  }
  async function createDocument(value: PendingDocument, recovery = false) {
    if (!begin("create")) return; const stored = storageWrite(docPendingKey, value); setStoredDoc(stored); setPendingDoc(value);
    try {
      const result = await api<WorkshopView>(`${path}/documents`, "POST", { ...value, acknowledge: true }, AbortSignal.timeout(30000)); storageWrite(docPendingKey, null);
      if (mounted.current) { setPendingDoc(null); setStoredDoc(true); adopt(result); setNotice("本机草稿已保存；请编辑并逐项核对，导出不会写入正式题库。"); await refresh(); }
    } catch (e) {
      if (!recovery && !isUncertain(e)) { storageWrite(docPendingKey, null); if (mounted.current) { setPendingDoc(null); setStoredDoc(true); } }
      if (mounted.current) { await refresh(); setError((recovery || isUncertain(e) ? "创建结果未确认，请刷新列表或重试同一次创建；不会更换操作编号。" : "无法创建草稿：") + (e as Error).message); }
    } finally { end(); }
  }
  async function save() {
    if (!view || !draft || historical || conflicted) return;
    const parsed = workshopContentSchema.safeParse(draft);
    if (!parsed.success) { setError("请核对标题、目标、年份；每个段落必须有标题和正文，逐字引文需至少 2 字且选择来源。"); return; }
    if (!begin("save")) return;
    try { const result = await api<WorkshopView>(docPath(view.document.id), "PUT", { revision: draftRevision, ...parsed.data }, AbortSignal.timeout(30000)); if (mounted.current) { adopt(result); setNotice("修改已保存；旧版本的核对不再适用于新内容。"); await refresh(); } }
    catch (e) { if (mounted.current) { await loadDocument(view.document.id, undefined, true); await refresh(); setError("保存结果未确认或版本已变化；未保存的输入仍保留，请核对最新状态：" + (e as Error).message); } }
    finally { end(); }
  }
  async function prepareAppend() {
    if (!view || !state || dirty || historical || conflicted || pendingAppend) return;
    const selection = parseSource(appendSource); if (!selection || (selection.kind === "textbook" && !state.textbooksAvailable)) { setError("请选择可用来源并核对范围。"); return; }
    if (!begin("append-preview")) return; setAppendPreview(null); setAppendAck(false); setAppendHistorical(false);
    const content = view.document.content;
    try {
      const result = await api<WorkshopPreview>(`${path}/previews`, "POST", { title: content.title, kind: content.kind, goal: content.goal, targetYear: content.targetYear, scopeNote: content.scopeNote, sources: [selection], output: null }, AbortSignal.timeout(30000));
      if (mounted.current) { setAppendPreview({ value: result, revision: view.document.revision }); setNow(Date.now()); }
    } catch (e) { if (mounted.current) { await refresh(); setError("无法预读来源，请刷新后核对：" + (e as Error).message); } }
    finally { end(); }
  }
  async function append() {
    if (!view || !appendPreview || pendingAppend || dirty || historical || conflicted || !appendAck || appendPreview.revision !== view.document.revision || Date.parse(appendPreview.value.expiresAt) <= Date.now() || (appendPreview.value.sources.some(source => source.status === "historical") && !appendHistorical)) return;
    await submitAppend({ documentId: view.document.id, revision: appendPreview.revision, previewId: appendPreview.value.id, payloadHash: appendPreview.value.payloadHash, acceptHistorical: appendHistorical });
  }
  async function submitAppend(value: PendingAppend, recovery = false) {
    if (!begin("append")) return; const stored = storageWrite(appendPendingKey, value); setStoredAppend(stored); setPendingAppend(value);
    try {
      const result = await api<WorkshopView>(`${docPath(value.documentId)}/sources`, "POST", { revision: value.revision, previewId: value.previewId, payloadHash: value.payloadHash, acknowledge: true, acceptHistorical: value.acceptHistorical }, AbortSignal.timeout(30000));
      storageWrite(appendPendingKey, null);
      if (mounted.current) { setPendingAppend(null); setStoredAppend(true); adopt(result); setNotice("来源已追加为独立快照，没有覆盖原有快照；请重新核对。"); await refresh(); }
    } catch (e) {
      const uncertain = recovery || isUncertain(e);
      if (!uncertain) { storageWrite(appendPendingKey, null); if (mounted.current) { setPendingAppend(null); setStoredAppend(true); setAppendPreview(null); } }
      if (mounted.current) { if (view?.document.id === value.documentId) await loadDocument(value.documentId, undefined, true); await refresh(); setError((uncertain ? "追加结果未确认，请核对同一草稿并重试同一次预览，不会换用新快照。" : "来源状态已变化，未追加；请重新预读：") + (e as Error).message); }
    } finally { end(); }
  }
  async function loadLayout() {
    if (!view || dirty || historical || conflicted || !begin("layout")) return;
    try { const result = await api<WorkshopLayout>(`${docPath(view.document.id)}/layout`, "GET", undefined, AbortSignal.timeout(15000)); if (mounted.current) { setLayout(result); setPageIndex(0); } }
    catch (e) { if (mounted.current) { await loadDocument(view.document.id, undefined, true); setError("无法读取当前版式：" + (e as Error).message); } }
    finally { end(); }
  }
  async function download(receipt: WorkshopExport) {
    const response = await fetch(`${path.startsWith("/api") ? "" : "/api"}${path}/exports/${encodeURIComponent(receipt.id)}/file`, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`下载失败（${response.status}）`);
    const blob = await response.blob(), url = URL.createObjectURL(blob), anchor = document.createElement("a");
    anchor.href = url; anchor.download = receipt.filename; document.body.appendChild(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  async function exportDocument(format: WorkshopExport["format"]) {
    if (!view || dirty || historical || conflicted || (requireReviewed && !view.allReviewed) || !begin("export")) return;
    try {
      const receipt = await api<WorkshopExport>(`${docPath(view.document.id)}/exports`, "POST", { revision: view.document.revision, format, requireReviewed }, AbortSignal.timeout(30000));
      if (!mounted.current) return;
      setView(old => old ? { ...old, exports: [receipt, ...old.exports.filter(item => item.id !== receipt.id)] } : old); setNotice("导出已生成；下载后请在对应软件中查看文件。");
      try { await download(receipt); } catch (e) { if (mounted.current) setError("导出已生成，但下载未完成；可用操作结果再次下载：" + (e as Error).message); }
      if (mounted.current) void loadDocument(view.document.id, undefined, true);
    } catch (e) { if (mounted.current) { await loadDocument(view.document.id, undefined, true); setError("导出结果未确认，请查看同一草稿的导出操作结果后再操作：" + (e as Error).message); } }
    finally { end(); }
  }
  async function downloadReceipt(receipt: WorkshopExport) {
    if (!begin("download")) return;
    try { await download(receipt); } catch (e) { if (mounted.current) setError("无法下载此导出文件：" + (e as Error).message); }
    finally { end(); }
  }
  async function review() {
    if (!view || !draft || dirty || historical || conflicted || !reviewAck || reviewNote.trim().length < 4) return;
    if (reviewCategory === "sources" && reviewDecision === "pass" && draft.sections.some(section => section.support === "unverified" || (section.support === "source" && !section.citations.length))) { setError("通过来源核对前，请处理待核实段落，并为每个“有来源支持”段落添加逐字引文。"); return; }
    if (reviewCategory === "correctness" && reviewDecision === "pass" && draft.kind === "questions" && draft.sections.some(section => !section.answer.trim())) { setError("题目通过正确性核对前，请填写每个段落的参考答案。"); return; }
    const receipt = view.exports.find(item => item.id === reviewExportId && item.format === "pptx" && item.revision === view.document.revision);
    if (reviewCategory === "layout" && reviewDecision === "pass" && (!receipt || !viewedPptx)) { setError("请先导出当前版本的 PPTX、打开文件查看，并选择对应操作结果。"); return; }
    if (!begin("review")) return;
    try {
      const body = { revision: view.document.revision, category: reviewCategory, decision: reviewDecision, note: reviewNote.trim(), acknowledge: true, ...(reviewCategory === "layout" && reviewDecision === "pass" ? { exportId: receipt!.id } : {}) };
      const result = await api<WorkshopView>(`${docPath(view.document.id)}/reviews`, "POST", body, AbortSignal.timeout(15000));
      if (mounted.current) { adopt(result); setNotice("核对已记录；核对仅针对当前版本和来源快照。"); }
    } catch (e) { if (mounted.current) { await loadDocument(view.document.id, undefined, true); setError("核对结果未确认，请查看核对历史和当前状态：" + (e as Error).message); } }
    finally { end(); }
  }
  async function prepareWriting() {
    if (!view || dirty || historical || conflicted || pendingWriting || !begin("writing-preview")) return;
    setWritingPreview(null); setWritingOpen(false); setWritingAck(false); setCreatedWorkflow(null);
    try { const result = await api<WorkshopWritingPreview>(`${path}/writing-previews`, "POST", { documentId: view.document.id, revision: view.document.revision }, AbortSignal.timeout(15000)); if (mounted.current) { setWritingPreview(result); setNow(Date.now()); } }
    catch (e) { if (mounted.current) { await loadDocument(view.document.id, undefined, true); setError("无法准备写作工作流，请核对草稿状态：" + (e as Error).message); } }
    finally { end(); }
  }
  function openWorkflow(workflow: WorkflowDefinition) { if (!pendingBlocked && onWorkflow(workflow)) onClose(); }
  async function confirmWriting(value: PendingWriting, recovery = false) {
    if (!begin("writing-confirm")) return; const stored = storageWrite(writingPendingKey, value); setStoredWriting(stored); setPendingWriting(value);
    try {
      const result = await api<WorkflowDefinition>(`${path}/writing-confirm`, "POST", { ...value, acknowledge: true }, AbortSignal.timeout(30000)); storageWrite(writingPendingKey, null);
      if (mounted.current) { setPendingWriting(null); setStoredWriting(true); setWritingPreview(null); setWritingOpen(false); setWritingAck(false); setCreatedWorkflow(result); setNotice("写作工作流已创建；打开画布后仍需逐次确认模型外发。"); openWorkflow(result); }
    } catch (e) {
      if (!recovery && !isUncertain(e)) { storageWrite(writingPendingKey, null); if (mounted.current) { setPendingWriting(null); setStoredWriting(true); } }
      if (mounted.current) { await refresh(); setError((recovery || isUncertain(e) ? "写作工作流创建结果未确认；请使用同一次操作查询／重试，不会更换编号。" : "无法创建写作工作流：") + (e as Error).message); }
    } finally { end(); }
  }
  async function compareSources() {
    if (!state) return; const first = parseSource(older), second = parseSource(newer);
    if (!first || !second || first.kind === "rule-candidate" || second.kind === "rule-candidate" || ((!state.textbooksAvailable) && (first.kind === "textbook" || second.kind === "textbook"))) { setError("请选择两个可用的观察事件或教材页面，并核对选区。"); return; }
    if (!begin("compare")) return; setComparison(null);
    try { const result = await api<WorkshopComparison>(`${path}/compare`, "POST", { older: first, newer: second }, AbortSignal.timeout(30000)); if (mounted.current) setComparison(result); }
    catch (e) { if (mounted.current) { await refresh(); setError("无法对照所选范围，请确认属于同一来源：" + (e as Error).message); } }
    finally { end(); }
  }

  const previewExpired = !!preview && Date.parse(preview.expiresAt) <= now;
  const writingExpired = !!writingPreview && Date.parse(writingPreview.expiresAt) <= now;
  const appendExpired = !!appendPreview && Date.parse(appendPreview.value.expiresAt) <= now;
  const readonly = !!busy || historical || conflicted;
  const activeRun = state?.runs.find(run => run.id === createForm.runId);
  const currentPptx = view?.exports.filter(item => item.format === "pptx" && item.revision === view.document.revision) ?? [];

  return <div className="workshop-backdrop"><section className="workshop-dialog" role="dialog" aria-modal="true" aria-labelledby="workshop-title" ref={dialog}>
    <header className="workshop-header"><div><h2 id="workshop-title">内容工坊</h2><p>收集选定来源，编辑可核对的讲义、题目、课程、PPT 或资料对照草稿。</p></div><button className="workshop-icon" aria-label="关闭内容工坊" disabled={!!busy || pendingBlocked} onClick={close}><X size={19} /></button></header>
    <div className="workshop-body">
      <div className="workshop-intro"><FileText size={18} /><div><strong>本机草稿由你编辑和核对</strong><p>来源和模型输出需要逐项核实；这不是专业认证，也不会写入正式题库。创建草稿不调用模型，后续工作流仍需逐次确认外发。</p></div></div>
      {error && <div className="workshop-alert" role="alert">{error}</div>}{notice && <div className="workshop-notice" role="status">{notice}</div>}
      {pendingDoc && <div className="workshop-pending"><strong>草稿创建结果尚未确认</strong><p>先刷新列表，再使用相同操作查询／重试。{storedDoc ? "重试信息保留在当前浏览器会话。" : "无法保存重试信息，请保持面板打开。"}</p><button className="workshop-button" disabled={!!busy} onClick={() => void refresh()}>刷新草稿列表</button> <button className="workshop-button" disabled={!!busy} onClick={() => { if (mayLeave()) void createDocument(pendingDoc, true); }}>查询／重试同次草稿创建</button></div>}
      {pendingWriting && <div className="workshop-pending"><strong>写作工作流创建结果尚未确认</strong><p>只重试已确认的同一次操作，不会自动运行或调用模型。{storedWriting ? "重试信息保留在当前浏览器会话。" : "无法保存重试信息，请保持面板打开。"}</p><button className="workshop-button" disabled={!!busy} onClick={() => { if (mayLeave()) void confirmWriting(pendingWriting, true); }}>查询／重试同次写作工作流</button></div>}
      {pendingAppend && <div className="workshop-pending"><strong>追加来源结果尚未确认</strong><p>请先查看草稿，再查询／重试同一预览；不会换用新快照。{storedAppend ? "重试信息保留在当前浏览器会话。" : "无法保存重试信息，请保持面板打开。"}</p><button className="workshop-button" disabled={!!busy} onClick={() => void refresh()}>刷新草稿列表</button> <button className="workshop-button" disabled={!!busy} onClick={() => { if (mayLeave()) void submitAppend(pendingAppend, true); }}>查询／重试同次追加</button></div>}
      {loading && !state ? <p className="workshop-muted" role="status">正在读取内容工坊…</p> : !state ? <button className="workshop-button" onClick={() => void refresh(true)}><RefreshCw size={14} />重试读取</button> : <>
        <div className="workshop-tabs" role="tablist" aria-label="内容工坊功能"><button role="tab" aria-selected={tab === "documents"} className={tab === "documents" ? "selected" : ""} onClick={() => setTab("documents")}>草稿与导出</button><button role="tab" aria-selected={tab === "compare"} className={tab === "compare" ? "selected" : ""} onClick={() => setTab("compare")}>资料对照</button><button className="workshop-refresh" disabled={!!busy} onClick={() => void refresh()}><RefreshCw size={14} />刷新可选资料</button></div>
        {tab === "documents" ? <div className="workshop-columns"><aside className="workshop-library" aria-label="内容草稿列表"><div className="workshop-section-head"><div><h3>我的草稿</h3></div><button className="workshop-icon" aria-label="新建内容草稿" disabled={!!busy || !!pendingDoc} onClick={newDocument}><Plus size={16} /></button></div>{!state.documents.length ? <p className="workshop-empty">暂无内容草稿。新建并核对选区后保存。</p> : <div className="workshop-document-list">{state.documents.map(item => <button key={item.id} aria-label={`打开草稿 ${item.title}`} className={view?.document.id === item.id ? "selected" : ""} disabled={!!busy} onClick={() => openDocument(item.id)}><strong>{item.title}</strong><span>{kinds[item.kind]} · 版本 {item.revision}</span><small>{displayTime(item.updatedAt)}</small></button>)}</div>}<button className="workshop-button" disabled={!!busy || !!pendingDoc} onClick={newDocument}><Plus size={14} />新建草稿</button></aside>
          <section className="workshop-main">{!view ? <>
            <div className="workshop-section-head"><div><span className="workshop-eyebrow">01 / NEW DRAFT</span><h3>准备新草稿</h3><p>可以不选择来源或输出；空白草稿只含初始目标，需要继续编辑。</p></div></div>
            <fieldset className="workshop-form" disabled={!!busy || !!pendingDoc}>
              <div className="workshop-grid"><label>草稿标题<input aria-label="草稿标题" maxLength={100} value={createForm.title} onChange={e => changeCreate({ title: e.target.value })} placeholder="例如：收入确认学习讲义" /></label><label>内容类型<select aria-label="内容类型" value={createForm.kind} onChange={e => changeCreate({ kind: e.target.value as WorkshopKind })}>{Object.entries(kinds).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></label></div>
              <label>目标<textarea aria-label="草稿目标" rows={3} maxLength={600} value={createForm.goal} onChange={e => changeCreate({ goal: e.target.value })} placeholder="你希望这份草稿帮助完成什么？" /></label>
              <div className="workshop-grid"><label>适用年份（选填）<input aria-label="适用年份" type="number" min={2026} max={2040} value={createForm.targetYear} onChange={e => changeCreate({ targetYear: e.target.value })} /></label><label>适用范围说明（选填）<input aria-label="适用范围说明" maxLength={600} value={createForm.scopeNote} onChange={e => changeCreate({ scopeNote: e.target.value })} /></label></div>
              <div className="workshop-subhead"><div><strong>选定来源快照</strong><p>最多 4 项，只读取你选择的范围。</p></div><button className="workshop-button" disabled={createForm.sources.length >= 4} onClick={() => changeCreate({ sources: [...createForm.sources, initialSource()] })}><Plus size={14} />添加来源</button></div>
              {!createForm.sources.length && <p className="workshop-muted">未选择来源；可以先建草稿，之后追加。</p>}{createForm.sources.map((source, index) => <div className="workshop-source-block" key={index}><div className="workshop-subhead"><strong>来源 {index + 1}</strong><button className="workshop-link" onClick={() => changeCreate({ sources: createForm.sources.filter((_, i) => i !== index) })}>移除来源 {index + 1}</button></div><SourcePicker state={state} value={source} label={`来源 ${index + 1}`} onChange={next => changeCreate({ sources: createForm.sources.map((item, i) => i === index ? next : item) })} /></div>)}
              <div className="workshop-subhead"><div><strong>导入已完成工作流输出（选填）</strong><p>输出是待核实的生成内容，不等于原始来源支持。</p></div></div><div className="workshop-grid"><label>已完成运行<select aria-label="导入工作流运行" value={createForm.runId} onChange={e => changeCreate({ runId: e.target.value, node: "" })}><option value="">不导入输出</option>{state.runs.map(run => <option key={run.id} value={run.id}>{run.title} · {run.mode}</option>)}</select></label>{createForm.runId && <label>完成节点与输出<select aria-label="导入工作流节点" value={createForm.node} onChange={e => changeCreate({ node: e.target.value })}><option value="">请选择节点</option>{activeRun?.nodes.map(node => <option key={`${node.id}:${node.channel}`} value={`${node.id}:${node.channel}`}>{node.title} · {node.channel === "response" ? "回复" : "待确认文稿"}</option>)}</select></label>}</div>
              <button className="workshop-primary" onClick={() => void prepareDocument()}>预览草稿与来源</button>
            </fieldset>
            {preview && <section className="workshop-preview" aria-label="新草稿预览"><div className="workshop-section-head"><div><h3>核对预览</h3><p>有效至 {displayTime(preview.expiresAt)}；尚未保存。</p></div></div>{preview.warnings.map((warning, i) => <p className="workshop-warning" key={i}>{warning}</p>)}<h4>实际来源与范围</h4><Sources sources={preview.sources} /><h4>草稿内容</h4><details className="workshop-details"><summary>展开草稿段落（纯文本）</summary><ContentPreview content={preview.content} sources={preview.sources} /></details>{preview.origin && <details className="workshop-details"><summary>展开导入的工作流原文（纯文本）</summary><p>运行 {preview.origin.runId} · 输出 {preview.origin.channel} · 摘要 {preview.origin.digest}</p><pre>{preview.origin.text}</pre></details>}{preview.sources.some(source => source.status === "historical") && <label className="workshop-check"><input type="checkbox" checked={acceptHistorical} onChange={e => setAcceptHistorical(e.target.checked)} />我已看到历史来源，仍接受将这些历史摘录作为快照保存。</label>}<label className="workshop-check"><input type="checkbox" aria-label="确认草稿预览" checked={createAck} onChange={e => setCreateAck(e.target.checked)} />我已核对草稿内容、来源选区与提示，同意保存本机草稿。</label>{previewExpired && <p className="workshop-warning">预览已过期，请重新准备。</p>}<button className="workshop-primary" disabled={!!busy || !!pendingDoc || !createAck || previewExpired || (preview.sources.some(source => source.status === "historical") && !acceptHistorical)} onClick={() => void createDocument({ previewId: preview.id, payloadHash: preview.payloadHash, operationId: crypto.randomUUID(), acceptHistorical })}>确认创建草稿</button></section>}
          </> : draft && <>
            <div className="workshop-section-head"><div><span className="workshop-eyebrow">02 / EDIT AND REVIEW</span><h3>{view.document.content.title}</h3><p>版本 {view.document.revision} · {historical ? "历史版本，只读" : dirty ? "有未保存修改" : "已保存"} · {view.allReviewed ? "三项核对均针对当前版本" : "尚未完成当前版本的全部核对"}</p></div><button className="workshop-primary" disabled={readonly || !dirty} onClick={() => void save()}>保存草稿修改</button></div>
            {historical && <p className="workshop-warning">当前查看历史版本，不可修改、核对或导出。<button className="workshop-link" disabled={!!busy} onClick={() => openDocument(view.document.id)}>返回最新版本</button></p>}{conflicted && <p className="workshop-warning">草稿版本已变化，未保存输入仍保留；请复制需要保留的内容，再重新读取最新版本。<button className="workshop-link" disabled={!!busy} onClick={() => openDocument(view.document.id)}>重新读取最新版本</button></p>}
            {view.issues.length > 0 && <div className="workshop-issues"><strong>待处理事项</strong><ul>{view.issues.map((issue, i) => <li key={i}>{issue}</li>)}</ul></div>}
            <fieldset className="workshop-form" disabled={readonly}>
              <div className="workshop-grid"><label>草稿标题<input aria-label="编辑草稿标题" maxLength={100} value={draft.title} onChange={e => changeDraft({ title: e.target.value })} /></label><label>内容类型<select aria-label="编辑内容类型" value={draft.kind} onChange={e => changeDraft({ kind: e.target.value as WorkshopKind })}>{Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label></div><label>目标<textarea aria-label="编辑草稿目标" rows={2} maxLength={600} value={draft.goal} onChange={e => changeDraft({ goal: e.target.value })} /></label><div className="workshop-grid"><label>适用年份（选填）<input aria-label="编辑适用年份" type="number" min={2026} max={2040} value={draft.targetYear ?? ""} onChange={e => changeDraft({ targetYear: e.target.value ? Number(e.target.value) : null })} /></label><label>适用范围说明<input aria-label="编辑适用范围说明" maxLength={600} value={draft.scopeNote} onChange={e => changeDraft({ scopeNote: e.target.value })} /></label></div>
              <div className="workshop-subhead"><div><strong>段落与幻灯片</strong><p>每段可编辑正文、讲者备注、答案、解析和来源支持。</p></div><button className="workshop-button" disabled={draft.sections.length >= 24} onClick={() => { const section = blankSection(); changeDraft({ sections: [...draft.sections, section] }); setSectionId(section.id); }}><Plus size={14} />添加段落</button></div>
              <div className="workshop-sections"><div className="workshop-section-list" aria-label="段落列表">{draft.sections.map((section, index) => <button type="button" key={section.id} aria-label={`编辑段落 ${index + 1}`} className={section.id === sectionId ? "selected" : ""} onClick={() => setSectionId(section.id)}><strong>{index + 1}. {section.title || "未命名段落"}</strong><small>{supportNames[section.support]}</small></button>)}</div>{selectedSection && <div className="workshop-section-editor"><div className="workshop-subhead"><strong>编辑段落</strong><button className="workshop-link danger" disabled={draft.sections.length <= 1} onClick={() => { const sections = draft.sections.filter(item => item.id !== selectedSection.id); changeDraft({ sections }); setSectionId(sections[0]?.id ?? null); }}>删除段落</button></div><label>段落标题<input aria-label="段落标题" maxLength={80} value={selectedSection.title} onChange={e => changeSection(selectedSection.id, { title: e.target.value })} /></label><label>正文<textarea aria-label="段落正文" rows={7} maxLength={5000} value={selectedSection.body} onChange={e => changeSection(selectedSection.id, { body: e.target.value })} /></label><label>讲者备注<textarea aria-label="讲者备注" rows={3} maxLength={6000} value={selectedSection.notes} onChange={e => changeSection(selectedSection.id, { notes: e.target.value })} /></label><div className="workshop-grid"><label>参考答案<textarea aria-label="参考答案" rows={3} maxLength={5000} value={selectedSection.answer} onChange={e => changeSection(selectedSection.id, { answer: e.target.value })} /></label><label>解析<textarea aria-label="题目解析" rows={3} maxLength={5000} value={selectedSection.explanation} onChange={e => changeSection(selectedSection.id, { explanation: e.target.value })} /></label></div><label>支持类型<select aria-label="段落支持类型" value={selectedSection.support} onChange={e => changeSection(selectedSection.id, { support: e.target.value as WorkshopSection["support"] })}><option value="unverified">待核实</option><option value="source">有来源支持</option><option value="inference">推断</option></select><small>导入的工作流输出不会自动成为原始来源支持。</small></label>
                <div className="workshop-subhead"><div><strong>逐字引文</strong><p>从已保存的来源快照中选择，并填写与原文一致的引句。</p></div><button className="workshop-button" disabled={!view.document.sources.length || selectedSection.citations.length >= 6} onClick={() => changeSection(selectedSection.id, { citations: [...selectedSection.citations, { sourceId: view.document.sources[0].id, quote: "" }] })}>添加引文</button></div>{selectedSection.citations.map((citation, index) => <div className="workshop-citation" key={index}><label>引用来源<select aria-label={`引文 ${index + 1} 来源`} value={citation.sourceId} onChange={e => changeSection(selectedSection.id, { citations: selectedSection.citations.map((item, i) => i === index ? { ...item, sourceId: e.target.value } : item) })}>{view.document.sources.map(source => <option value={source.id} key={source.id}>{source.title} · {sourceStatus[source.status]}</option>)}</select></label><label>原文引句<textarea aria-label={`引文 ${index + 1} 原文`} rows={2} maxLength={1000} value={citation.quote} onChange={e => changeSection(selectedSection.id, { citations: selectedSection.citations.map((item, i) => i === index ? { ...item, quote: e.target.value } : item) })} /></label><button className="workshop-link" onClick={() => changeSection(selectedSection.id, { citations: selectedSection.citations.filter((_, i) => i !== index) })}>删除引文 {index + 1}</button></div>)}
                <div className="workshop-subhead"><div><strong>可编辑表格（选填）</strong><p>2–5 列、1–12 行；第一行为表头。导出 PPTX 时为可编辑表格。</p></div>{!selectedSection.table ? <button className="workshop-button" onClick={() => changeSection(selectedSection.id, { table: { headers: ["列 1", "列 2"], rows: [["", ""]] } })}>添加表格</button> : <button className="workshop-link danger" onClick={() => changeSection(selectedSection.id, { table: undefined })}>移除表格</button>}</div>
                {selectedSection.table && <div className="workshop-table-editor"><div className="workshop-table-scroll"><table><thead><tr>{selectedSection.table.headers.map((header, col) => <th key={col}><input aria-label={`表头 ${col + 1}`} maxLength={60} value={header} onChange={e => { const table = selectedSection.table!; changeSection(selectedSection.id, { table: { ...table, headers: table.headers.map((cell, i) => i === col ? e.target.value : cell) } }); }} /></th>)}</tr></thead><tbody>{selectedSection.table.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, col) => <td key={col}><input aria-label={`表格第 ${rowIndex + 1} 行第 ${col + 1} 列`} maxLength={100} value={cell} onChange={e => { const table = selectedSection.table!; changeSection(selectedSection.id, { table: { ...table, rows: table.rows.map((cells, i) => i === rowIndex ? cells.map((value, j) => j === col ? e.target.value : value) : cells) } }); }} /></td>)}</tr>)}</tbody></table></div><div className="workshop-actions"><button className="workshop-button" disabled={selectedSection.table.headers.length >= 5} onClick={() => { const table = selectedSection.table!; changeSection(selectedSection.id, { table: { headers: [...table.headers, `列 ${table.headers.length + 1}`], rows: table.rows.map(row => [...row, ""]) } }); }}>添加列</button><button className="workshop-button" disabled={selectedSection.table.headers.length <= 2} onClick={() => { const table = selectedSection.table!; changeSection(selectedSection.id, { table: { headers: table.headers.slice(0, -1), rows: table.rows.map(row => row.slice(0, -1)) } }); }}>删除末列</button><button className="workshop-button" disabled={selectedSection.table.rows.length >= 12} onClick={() => { const table = selectedSection.table!; changeSection(selectedSection.id, { table: { ...table, rows: [...table.rows, table.headers.map(() => "")] } }); }}>添加行</button><button className="workshop-button" disabled={selectedSection.table.rows.length <= 1} onClick={() => { const table = selectedSection.table!; changeSection(selectedSection.id, { table: { ...table, rows: table.rows.slice(0, -1) } }); }}>删除末行</button></div></div>}
              </div>}{!selectedSection && <p className="workshop-empty">选择左侧段落后查看并编辑内容。</p>}</div>
            </fieldset>
            {(historical || conflicted) && <details className="workshop-details"><summary>{historical ? "展开历史版本内容（只读）" : "展开保留的未保存内容"}</summary><ContentPreview content={draft} sources={view.document.sources} /></details>}
            {dirty && <p className="workshop-warning">请先保存修改，再预览版式、核对、导出或准备写作工作流。</p>}
            <details className="workshop-details"><summary>查看已保存的来源快照（{view.document.sources.length}）</summary><Sources sources={view.document.sources} /></details>
            {view.document.origin && <details className="workshop-details"><summary>查看导入的工作流原文（纯文本）</summary><p>运行 {view.document.origin.runId} · 输出 {view.document.origin.channel} · 摘要 {view.document.origin.digest}</p><pre>{view.document.origin.text}</pre></details>}
            <details className="workshop-details"><summary>追加来源快照</summary><p>追加不会覆盖原有快照；请选择范围并预读，确认后才保存。</p><fieldset className="workshop-form" disabled={readonly || dirty || !!pendingAppend}><SourcePicker state={state} value={appendSource} label="追加来源" onChange={next => { setAppendSource(next); setAppendPreview(null); setAppendAck(false); setAppendHistorical(false); }} /><button className="workshop-button" onClick={() => void prepareAppend()}>预读追加来源</button></fieldset>{appendPreview && <div className="workshop-append-preview">{appendPreview.value.warnings.map((warning, i) => <p className="workshop-warning" key={i}>{warning}</p>)}<Sources sources={appendPreview.value.sources} />{appendPreview.value.sources.some(source => source.status === "historical") && <label className="workshop-check"><input type="checkbox" checked={appendHistorical} onChange={e => setAppendHistorical(e.target.checked)} />我接受将所示历史来源作为快照追加。</label>}<label className="workshop-check"><input type="checkbox" aria-label="确认追加来源" checked={appendAck} onChange={e => setAppendAck(e.target.checked)} />我已核对来源、实际范围和提示，同意追加快照。</label>{appendExpired && <p className="workshop-warning">预读已过期，请重新预读。</p>}<button className="workshop-primary" disabled={readonly || dirty || !!pendingAppend || !appendAck || appendExpired || (appendPreview.value.sources.some(source => source.status === "historical") && !appendHistorical)} onClick={() => void append()}>确认追加来源</button></div>}</details>
            <section className="workshop-panel" aria-label="PPT 版式预览"><div className="workshop-section-head"><div><h3>PPT 版式预览</h3><p>按当前保存版本的分页显示；文件仍需下载后在演示软件中核对。</p></div><button className="workshop-button" disabled={readonly || dirty} onClick={() => void loadLayout()}>预览当前版式</button></div>{layout && <><div className="workshop-slide-frame"><SlidePreview layout={layout} index={pageIndex} /></div><div className="workshop-actions"><button className="workshop-button" disabled={pageIndex <= 0} onClick={() => setPageIndex(i => Math.max(0, i - 1))}>上一页</button><span>第 {pageIndex + 1} / {layout.pages.length} 页</span><button className="workshop-button" disabled={pageIndex >= layout.pages.length - 1} onClick={() => setPageIndex(i => Math.min(layout.pages.length - 1, i + 1))}>下一页</button></div><p className="workshop-hash">版式摘要 {layout.layoutHash} · 版本 {layout.layoutVersion}</p>{layout.pages[pageIndex] && <details className="workshop-details"><summary>查看本页讲者备注与来源标记</summary><p>来源标记：{layout.pages[pageIndex].sourceLabels.join("、") || "无"}</p><pre>{layout.pages[pageIndex].notes || "（无讲者备注）"}</pre></details>}</>}</section>
            <section className="workshop-panel" aria-label="内容核对"><div className="workshop-section-head"><div><h3>逐项核对</h3><p>核对仅作用于当前版本；修改内容或来源后需重新核对。</p></div></div><div className="workshop-review-status">{(["sources", "correctness", "layout"] as Category[]).map(category => { const review = view.reviews.find(item => item.category === category && item.current); return <button key={category} className={reviewCategory === category ? "selected" : ""} disabled={readonly || dirty} onClick={() => { setReviewCategory(category); resetReview(); }}><strong>{categories[category]}</strong><span>{review ? review.decision === "pass" ? "已通过" : "需修改" : "待核对"}</span></button>; })}</div><fieldset className="workshop-form" disabled={readonly || dirty}><div className="workshop-grid"><label>核对项目<select aria-label="核对项目" value={reviewCategory} onChange={e => { setReviewCategory(e.target.value as Category); resetReview(); }}><option value="sources">来源</option><option value="correctness">正确性</option><option value="layout">排版</option></select></label><label>结论<select aria-label="核对结论" value={reviewDecision} onChange={e => { setReviewDecision(e.target.value as "pass" | "needs-work"); setReviewAck(false); setViewedPptx(false); }}><option value="pass">通过</option><option value="needs-work">需要修改</option></select></label></div>{reviewCategory === "sources" && <p className="workshop-muted">通过前，不能保留待核实段落；有来源支持的段落需要逐字引文。</p>}{reviewCategory === "correctness" && <p className="workshop-muted">请独立核对内容；题目通过前需填写参考答案。</p>}{reviewCategory === "layout" && reviewDecision === "pass" && <><label>当前版本 PPTX 导出操作结果<select aria-label="排版核对导出操作结果" value={reviewExportId} onChange={e => { setReviewExportId(e.target.value); setViewedPptx(false); }}><option value="">请选择已导出的 PPTX</option>{currentPptx.map(item => <option key={item.id} value={item.id}>{item.filename} · {displayTime(item.createdAt)}</option>)}</select>{!currentPptx.length && <small>请先在下方导出当前版本的 PPTX 并打开查看。</small>}</label><label className="workshop-check"><input type="checkbox" aria-label="已查看 PPTX 文件" checked={viewedPptx} onChange={e => setViewedPptx(e.target.checked)} />我已打开并查看所选 PPTX 文件的实际排版。</label></>}<label>核对说明（4–1000 字）<textarea aria-label="核对说明" rows={3} minLength={4} maxLength={1000} value={reviewNote} onChange={e => setReviewNote(e.target.value)} /></label><label className="workshop-check"><input type="checkbox" aria-label="确认内容核对" checked={reviewAck} onChange={e => setReviewAck(e.target.checked)} />我已完成所选项目的检查，同意记录此结论。</label><button className="workshop-primary" disabled={!reviewAck || reviewNote.trim().length < 4 || (reviewCategory === "layout" && reviewDecision === "pass" && (!reviewExportId || !viewedPptx))} onClick={() => void review()}>记录核对</button></fieldset><details className="workshop-details"><summary>查看核对历史</summary>{!view.reviews.length ? <p>暂无核对记录。</p> : <ol>{view.reviews.map(review => <li key={review.id}><strong>{categories[review.category]} · {review.decision === "pass" ? "通过" : "需要修改"} · {review.current ? "当前适用" : "历史记录"}</strong><p>版本 {review.revision} · {displayTime(review.at)} · {review.note}</p>{review.exportId && <p>导出操作结果 {review.exportId}</p>}</li>)}</ol>}</details></section>
            <WorkshopLearningPack key={view.document.id + ":" + view.document.revision + ":" + view.document.contentHash + ":" + view.document.sourcesDigest} view={view} disabled={readonly || dirty} begin={() => begin("learning-pack")} end={end} onNotice={setNotice} />
            <section className="workshop-panel" aria-label="内容导出"><div className="workshop-section-head"><div><h3>下载草稿</h3><p>可先下载再核对；PPTX 为可编辑文件，不是页面截图。</p></div></div><label className="workshop-check"><input type="checkbox" aria-label="只导出已全部核对内容" checked={requireReviewed} disabled={readonly || dirty} onChange={e => setRequireReviewed(e.target.checked)} />只在当前三项核对全部通过时导出</label>{requireReviewed && !view.allReviewed && <p className="workshop-warning">当前版本尚未完成三项核对。</p>}<div className="workshop-actions"><button className="workshop-button" disabled={readonly || dirty || (requireReviewed && !view.allReviewed)} onClick={() => void exportDocument("md")}><Download size={14} />下载 Markdown</button><button className="workshop-button" disabled={readonly || dirty || (requireReviewed && !view.allReviewed)} onClick={() => void exportDocument("json")}><Download size={14} />下载 JSON</button><button className="workshop-primary" disabled={readonly || dirty || (requireReviewed && !view.allReviewed)} onClick={() => void exportDocument("pptx")}><Download size={14} />下载可编辑 PPTX</button></div><details className="workshop-details"><summary>查看导出操作结果与再次下载</summary>{!view.exports.length ? <p>尚无导出操作结果。</p> : <div className="workshop-receipts">{view.exports.map(item => <article key={item.id}><strong>{item.filename}</strong><p>版本 {item.revision} · {item.format.toUpperCase()} · {item.bytes} 字节 · {displayTime(item.createdAt)}</p><p className="workshop-hash">文件摘要 {item.sha256} · 版式摘要 {item.layoutHash}</p><button className="workshop-button" disabled={!!busy} onClick={() => void downloadReceipt(item)}>再次下载 {item.format.toUpperCase()}</button></article>)}</div>}</details></section>
            <section className="workshop-panel" aria-label="写作工作流"><div className="workshop-section-head"><div><h3>让现有工作流协助写作</h3><p>生成结构化段落建议后，可从已完成节点重新导入工坊；输出仍需人工核对。</p></div><button className="workshop-button" disabled={readonly || dirty || !!pendingWriting} onClick={() => void prepareWriting()}>准备写作工作流</button></div>{createdWorkflow && <button className="workshop-button" disabled={!!busy} onClick={() => openWorkflow(createdWorkflow)}>打开已创建的写作工作流 <ArrowRight size={14} /></button>}{writingPreview && <><p className="workshop-muted">{writingPreview.notice} 有效至 {displayTime(writingPreview.expiresAt)}。</p><details className="workshop-details" onToggle={e => { const open = e.currentTarget.open; setWritingOpen(open); if (!open) setWritingAck(false); }}><summary>展开准确工作流输入</summary><p>包含工作流结构及最多 400 字的选定来源文字；创建本身不调用模型。</p><pre>{JSON.stringify(writingPreview.workflow, null, 2)}</pre><p className="workshop-hash">内容摘要 {writingPreview.payloadHash}</p></details><label className="workshop-check"><input type="checkbox" aria-label="确认写作工作流输入" checked={writingAck} disabled={!writingOpen || writingExpired || !!busy} onChange={e => setWritingAck(e.target.checked)} />我已展开并核对准确工作流输入，同意创建工作流定义。</label>{writingExpired && <p className="workshop-warning">预览已过期，请重新准备。</p>}<button className="workshop-primary" disabled={readonly || dirty || !!pendingWriting || !writingOpen || !writingAck || writingExpired} onClick={() => void confirmWriting({ previewId: writingPreview.id, payloadHash: writingPreview.payloadHash, operationId: crypto.randomUUID() })}>创建写作工作流</button></>}</section>
            <details className="workshop-details"><summary>查看历史版本</summary><div className="workshop-history">{view.history.map(item => <button className="workshop-button" key={item.revision} disabled={!!busy || item.revision === view.document.revision} onClick={() => openDocument(view.document.id, item.revision)}>版本 {item.revision} · {displayTime(item.updatedAt)} · {item.title}</button>)}</div></details>
          </>}</section></div> : <section className="workshop-comparison" aria-label="资料逐行对照"><div className="workshop-section-head"><div><h3>资料逐行对照</h3><p>只机械比较所选文字范围；不是全书审校，也不自动判断正确性。</p></div></div><fieldset className="workshop-form" disabled={!!busy}><div className="workshop-compare-inputs"><div><h4>较早版本</h4><SourcePicker state={state} value={older} label="较早版本" compare onChange={next => { setOlder(next); setComparison(null); }} /></div><div><h4>较新版本</h4><SourcePicker state={state} value={newer} label="较新版本" compare onChange={next => { setNewer(next); setComparison(null); }} /></div></div><p className="workshop-muted">请选择同一来源的两个事件，或同一科目教材的两个明确范围；来源关系由服务端核对。</p><button className="workshop-primary" onClick={() => void compareSources()}>对照所选范围</button></fieldset>{comparison && <div className="workshop-comparison-result"><p className="workshop-notice">{comparison.notice}</p><div className="workshop-compare-inputs"><div><h4>较早来源</h4><Sources sources={[comparison.older]} /></div><div><h4>较新来源</h4><Sources sources={[comparison.newer]} /></div></div><h4>逐行差异</h4><div className="workshop-diff">{comparison.rows.map((row, i) => <pre className={row.kind} key={i}><span>{row.kind === "added" ? "+ " : row.kind === "removed" ? "− " : "  "}</span>{row.text}</pre>)}</div><p className="workshop-muted">如需保存整理结果，可新建“资料对照”草稿并自行编辑内容。</p></div>}</section>}
      </>}
    </div>
  </section></div>;
}
