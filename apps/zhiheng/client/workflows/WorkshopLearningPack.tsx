import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import type { WorkshopView } from "../../shared/content-workshop";
import { learningUnits, unitNames, type LearningUnit } from "../../shared/p2-contracts";
import {
  workshopLearningPackInputSchema,
  type WorkshopLearningPackInput,
  type WorkshopLearningPackPreview,
  type WorkshopLearningPackResult,
  type WorkshopLearningPackFile,
} from "../../shared/workshop-learning-pack";
import { api, ApiError, useWorkspace } from "../workspace";
import type { IssuerCollectionPreview, IssuerSnapshot, IssuerView } from "../../shared/content-issuer";
import { IssuerSigningModal } from "../p2/ContentIssuer";

type Props = {
  view: WorkshopView;
  disabled: boolean;
  begin: () => boolean;
  end: () => void;
  onNotice: (message: string) => void;
};

type Form = {
  sectionIds: string[];
  unit: LearningUnit | "";
  year: string;
  version: string;
  author: string;
  regulationAsOf: string;
  rights: "original" | "licensed" | "";
  rightsStatement: string;
  gaps: string;
  minutesPerLesson: string;
};

type Prepared = { input: WorkshopLearningPackInput; value: WorkshopLearningPackPreview };

const fieldNames: Record<string, string> = {
  sectionIds: "至少选择一个章节",
  unit: "选择科目或综合试卷",
  year: "填写2026至2040之间的适用年度",
  version: "填写包版本，使用字母、数字、点、下划线或短横线",
  author: "填写内容作者",
  regulationAsOf: "选择法规适用日期",
  rights: "选择内容权利情况",
  rightsStatement: "填写至少4个字的权利说明",
  gaps: "填写本包尚未包含的内容，每行一项，每项最多120字",
  minutesPerLesson: "填写每节1至120分钟的预计学习时间",
};

function downloadPack(file: WorkshopLearningPackFile) {
  const blob = new Blob([JSON.stringify(file.pack, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  const name = file.filename.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 175);
  anchor.download = name.toLowerCase().endsWith(".json") ? name : `${name || "独砺学习包"}.json`;
  document.body.appendChild(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 30000); }
}

export default function WorkshopLearningPack({ view, disabled, begin, end, onNotice }: Props) {
  const document = view.document;
  const workspace = useWorkspace();
  const [form, setForm] = useState<Form>(() => ({
    sectionIds: document.content.sections.map(section => section.id),
    unit: "",
    year: document.content.targetYear ? String(document.content.targetYear) : "",
    version: `r${document.revision}`,
    author: "",
    regulationAsOf: "",
    rights: "",
    rightsStatement: "",
    gaps: "",
    minutesPerLesson: "20",
  }));
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [acknowledge, setAcknowledge] = useState(false);
  const [localError, setLocalError] = useState("");
  const [success, setSuccess] = useState("");
  const [issuers, setIssuers] = useState<IssuerView[]>([]);
  const [issuerId, setIssuerId] = useState("");
  const [issuerLoading, setIssuerLoading] = useState(false);
  const [issuerPanelOpen, setIssuerPanelOpen] = useState(false);
  const [issuerError, setIssuerError] = useState("");
  const [signingPreview, setSigningPreview] = useState<{ value: IssuerCollectionPreview; operationId: string } | null>(null);
  const requestVersion = useRef(0);
  const issuerRequest = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; requestVersion.current++; issuerRequest.current++; };
  }, []);

  async function loadIssuers() {
    const request = ++issuerRequest.current;
    setIssuerLoading(true); setIssuerError("");
    try {
      const state = await api<IssuerSnapshot>("/learning/issuers");
      if (mounted.current && request === issuerRequest.current) {
        const available = state.issuers.filter(item => item.active && item.card.packIds.includes(`workshop-${document.id}`));
        setIssuers(available);
        setIssuerId(current => available.some(item => item.id === current) ? current : "");
      }
    } catch (failure) {
      if (mounted.current && request === issuerRequest.current) setIssuerError(failure instanceof Error ? failure.message : "无法读取签发身份。");
    } finally { if (mounted.current && request === issuerRequest.current) setIssuerLoading(false); }
  }

  useEffect(() => { if (issuerPanelOpen) void loadIssuers(); }, [document.id, issuerPanelOpen]);

  function change(next: Partial<Form>) {
    requestVersion.current++;
    setForm(current => ({ ...current, ...next }));
    setPrepared(null);
    setAcknowledge(false);
    setLocalError("");
    setSuccess("");
    setSigningPreview(null);
  }

  function selectSection(id: string, checked: boolean) {
    const selected = new Set(form.sectionIds);
    if (checked) selected.add(id);
    else selected.delete(id);
    change({ sectionIds: document.content.sections.filter(section => selected.has(section.id)).map(section => section.id) });
  }

  function input(): WorkshopLearningPackInput | null {
    const result = workshopLearningPackInputSchema.safeParse({
      revision: document.revision,
      sectionIds: form.sectionIds,
      unit: form.unit,
      year: Number(form.year),
      version: form.version,
      author: form.author,
      regulationAsOf: form.regulationAsOf,
      rights: form.rights,
      rightsStatement: form.rightsStatement,
      gaps: form.gaps.split(/\r?\n/).map(value => value.trim()).filter(Boolean),
      minutesPerLesson: Number(form.minutesPerLesson),
    });
    if (!result.success) {
      const field = String(result.error.issues[0]?.path[0] ?? "");
      setLocalError(fieldNames[field] ?? "请核对学习包信息后重试。");
      return null;
    }
    const chosen = document.content.sections.filter(section => result.data.sectionIds.includes(section.id));
    const incomplete = chosen.filter(section => !section.notes.trim() || !section.answer.trim());
    if (incomplete.length) {
      setLocalError(`请为“${incomplete.map(section => section.title).join("、")}”填写讲解稿和参考答案，或取消选择这些章节。`);
      return null;
    }
    return result.data;
  }

  async function previewPack() {
    if (disabled) return;
    const value = input();
    if (!value || !begin()) return;
    const version = ++requestVersion.current;
    setLocalError("");
    setSuccess("");
    setPrepared(null);
    setAcknowledge(false);
    try {
      const result = await api<WorkshopLearningPackPreview>(
        `/content-workshop/documents/${encodeURIComponent(document.id)}/learning-pack/preview`,
        "POST", value, AbortSignal.timeout(30000),
      );
      if (mounted.current && version === requestVersion.current) setPrepared({ input: value, value: result });
    } catch (error) {
      if (mounted.current && version === requestVersion.current) {
        setLocalError(error instanceof ApiError ? error.message : "无法连接服务，请检查后重试。");
      }
    } finally {
      end();
    }
  }

  async function previewSigning() {
    if (disabled || !issuerId) return;
    const value = input();
    if (!value || !begin()) return;
    if (!workspace.beginMutation()) { end(); return; }
    const version = ++requestVersion.current;
    setLocalError(""); setSuccess(""); setSigningPreview(null);
    try {
      const result = await api<IssuerCollectionPreview>("/learning/issuers/collections/preview", "POST", {
        mode: "workshop", issuerId, documentId: document.id, input: value,
      }, AbortSignal.timeout(30000));
      if (mounted.current && version === requestVersion.current) setSigningPreview({ value: result, operationId: crypto.randomUUID() });
    } catch (failure) {
      if (mounted.current && version === requestVersion.current) setLocalError(failure instanceof Error ? failure.message : "无法预览签发内容，请重试。");
    } finally { workspace.endMutation(); end(); }
  }

  async function confirmPack(action: "import" | "export") {
    if (!prepared || !acknowledge || disabled || !begin()) return;
    const version = requestVersion.current;
    setLocalError("");
    setSuccess("");
    const payload = { input: prepared.input, fingerprint: prepared.value.fingerprint, acknowledge: true as const };
    const endpoint = `/content-workshop/documents/${encodeURIComponent(document.id)}/learning-pack/${action}`;
    try {
      if (action === "import") {
        const result = await api<WorkshopLearningPackResult>(endpoint, "POST", payload, AbortSignal.timeout(30000));
        let refreshed = true;
        try { await workspace.refresh(); } catch { refreshed = false; }
        if (mounted.current && version === requestVersion.current) {
          const resultMessage = result.reused ? "这个学习包版本已在本机。" : "已加入本机学习资料。";
          const message = `${resultMessage}${refreshed ? "" : "请刷新页面后"}到“学习资料”选择 ${prepared.value.pack.year} 年查看。`;
          setSuccess(message);
          onNotice(message);
        }
      } else {
        const file = await api<WorkshopLearningPackFile>(endpoint, "POST", payload, AbortSignal.timeout(30000));
        if (mounted.current && version === requestVersion.current) {
          downloadPack(file);
          const message = "学习包文件已准备下载，可在另一台电脑的“学习资料”中导入。";
          setSuccess(message);
          onNotice(message);
        }
      }
    } catch (error) {
      if (mounted.current && version === requestVersion.current) {
        const message = error instanceof ApiError && error.status < 500 && error.status !== 408 && error.status !== 429
          ? error.message
          : "结果暂时没有确认。请保留当前预览，再点击相同操作核对。";
        setLocalError(message);
      }
    } finally {
      end();
    }
  }

  const pack = prepared?.value.pack;
  return <section className="workshop-panel" aria-label="生成学习包">
    <details className="workshop-details" open={issuerPanelOpen} onToggle={event => setIssuerPanelOpen(event.currentTarget.open)}>
      <summary>生成学习包，加入学习资料</summary>
      <div className="workshop-form">
        <p>选择草稿章节并补充必要信息。每节的讲解稿将作为学习材料与练习，参考答案和解析将作为参考复盘。</p>
        <p className="workshop-muted">所选章节需要填写讲解稿和参考答案。加入后，课程会保存在本机学习资料中，并随学习备份导出。</p>
        <fieldset className="workshop-form" disabled={disabled}>
          <div>
            <strong>选择章节</strong>
            {document.content.sections.map(section => <label className="workshop-check" key={section.id}>
              <input type="checkbox" checked={form.sectionIds.includes(section.id)} onChange={event => selectSection(section.id, event.target.checked)} />
              {section.title}{!section.notes.trim() || !section.answer.trim() ? " · 需补充讲解稿或参考答案" : ""}
            </label>)}
          </div>
          <div className="workshop-grid">
            <label>科目或综合试卷<select aria-label="学习包科目或试卷" value={form.unit} onChange={event => change({ unit: event.target.value as Form["unit"] })}>
              <option value="">请选择</option>{learningUnits.map(unit => <option key={unit} value={unit}>{unitNames[unit]}</option>)}
            </select></label>
            <label>适用年度<input aria-label="学习包适用年度" type="number" min={2026} max={2040} value={form.year} onChange={event => change({ year: event.target.value })} /></label>
            <label>学习包版本<input aria-label="学习包版本" value={form.version} maxLength={80} onChange={event => change({ version: event.target.value })} /></label>
            <label>每节预计分钟数<input aria-label="每节预计分钟数" type="number" min={1} max={120} value={form.minutesPerLesson} onChange={event => change({ minutesPerLesson: event.target.value })} /></label>
            <label>内容作者<input aria-label="学习包内容作者" value={form.author} maxLength={120} onChange={event => change({ author: event.target.value })} /></label>
            <label>法规适用日期<input aria-label="学习包法规适用日期" type="date" value={form.regulationAsOf} onChange={event => change({ regulationAsOf: event.target.value })} /></label>
          </div>
          <label>内容权利<select aria-label="学习包内容权利" value={form.rights} onChange={event => change({ rights: event.target.value as Form["rights"] })}>
            <option value="">请选择</option><option value="original">我拥有原创权利</option><option value="licensed">我已获得相应授权</option>
          </select></label>
          <label>权利说明<textarea aria-label="学习包权利说明" rows={3} maxLength={4000} value={form.rightsStatement} onChange={event => change({ rightsStatement: event.target.value })} placeholder="说明内容的来源和使用授权" /></label>
          <label>尚未包含的内容<textarea aria-label="学习包未覆盖内容" rows={3} maxLength={12099} value={form.gaps} onChange={event => change({ gaps: event.target.value })} placeholder="每行填写一项尚未包含的内容" /></label>
          <button type="button" className="workshop-button" onClick={() => void previewPack()}>预览学习包</button>
          <label>签发身份<select aria-label="工坊签发身份" value={issuerId} disabled={issuerLoading || !issuers.length}
            onChange={event => { setIssuerId(event.target.value); setSigningPreview(null); setLocalError(""); }}>
            <option value="">请选择</option>{issuers.map(issuer => <option key={issuer.id} value={issuer.id}>{issuer.card.name}</option>)}
          </select></label>
          {!issuerLoading && !issuers.length && <p className="workshop-muted">暂无适用于此文稿的签发身份。可在学习资料的“签发工作台”建立身份，再返回这里刷新，已填写的内容会保留。</p>}
          {issuerError && <p className="workshop-warning" role="alert">{issuerError}</p>}
          <div className="workshop-actions"><button type="button" className="workshop-button" disabled={issuerLoading} onClick={() => void loadIssuers()}>{issuerLoading ? "正在读取…" : "刷新签发身份"}</button>
            <button type="button" className="workshop-button" disabled={!issuerId || issuerLoading} onClick={() => void previewSigning()}>预览签发学习包</button></div>
        </fieldset>
        {localError && <p className="workshop-warning" role="alert">{localError}</p>}
        {success && <p className="workshop-notice" role="status">{success}</p>}
        {prepared && pack && <div className="workshop-content-preview" aria-label="学习包预览">
          <p><strong>{pack.title}</strong> · {pack.year} 年 · 版本 {pack.version}</p>
          {prepared.value.existing && <p>这个学习包版本已在本机，确认加入时会沿用已有版本。</p>}
          {prepared.value.notices.map((notice, index) => <p key={index}>{notice}</p>)}
          <p>作者 {pack.source.author} · {pack.source.rights === "original" ? "作者声明原创" : "作者声明已获授权"}</p>
          <p>法规适用日期 {pack.regulationAsOf} · 大纲 {pack.syllabus.status === "verified" ? "已核验" : "未核验"} · 内容 {pack.review.status === "reviewed" ? "已审核" : "未经专业审核"}</p>
          <p>来源 {pack.source.title} · {pack.source.locator}</p>
          <p>权利说明 {pack.source.rightsStatement}</p>
          {pack.coverage.map(coverage => <p key={coverage.unit}>{unitNames[coverage.unit]} · 包含 {coverage.covered.join("、")} · 尚未包含 {coverage.gaps.join("、")}</p>)}
          <details className="workshop-details"><summary>展开每节正文、练习与参考复盘</summary>
            {pack.lessons.map(lesson => <article key={lesson.id}>
              <strong>{lesson.title} · {lesson.minutes}分钟</strong>
              <p>章节 {lesson.chapter} · 知识点 {lesson.knowledgePoint}</p>
              <small>正文</small><pre>{lesson.body}</pre>
              <small>材料与练习</small><pre>{lesson.example}</pre>
              <small>参考复盘</small><pre>{lesson.referenceAnswer}</pre>
            </article>)}
          </details>
          <details className="workshop-details"><summary>查看完整学习包信息</summary><pre>{JSON.stringify(pack, null, 2)}</pre></details>
          <p className="workshop-hash">内容摘要 {prepared.value.digest}</p>
          <label className="workshop-check"><input type="checkbox" checked={acknowledge} disabled={disabled} onChange={event => setAcknowledge(event.target.checked)} />我已核对包内正文和授权，了解加入本机后课程会随学习备份保存。</label>
          <div className="workshop-actions">
            <button type="button" className="workshop-primary" disabled={disabled || !acknowledge} onClick={() => void confirmPack("import")}>加入学习资料</button>
            <button type="button" className="workshop-button" disabled={disabled || !acknowledge} onClick={() => void confirmPack("export")}><Download size={14} />下载学习包 JSON</button>
          </div>
        </div>}
      </div>
    </details>
    {signingPreview && <IssuerSigningModal key={signingPreview.operationId} prepared={signingPreview} onClose={() => setSigningPreview(null)} onApplied={() => {
      setSigningPreview(null);
      const message = "已签发学习包并在本机采用，可在学习资料中查看。";
      setSuccess(message); onNotice(message);
    }}/>} 
  </section>;
}
