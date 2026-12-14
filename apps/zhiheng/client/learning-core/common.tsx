import { useEffect, useRef, useState } from "react";
import { unitNames, type LearningUnit } from "../../shared/p2-contracts";
import type {
  AnswerValue,
  CoreAttempt,
  PublicCoreQuestion,
} from "../../shared/learning-core";
import { api, ApiError, useWorkspace } from "../workspace";
import { assessmentVersion } from '../../shared/learning-core';

export const unitLabel = (unit: string) =>
  unitNames[unit as LearningUnit] ?? unit;
export const coreApi = "/learning/core";
export const cloneAnswers = (a: Record<string, AnswerValue>) =>
  structuredClone(a);
export function useDirtyGuard(dirty: boolean) {
  const w = useWorkspace();
  useEffect(() => {
    if (!dirty) return;
    const leave = () =>
      window.confirm("当前输入尚未保存，离开会丢失本次修改。确定继续吗？");
    w.setNavigationGuard(leave);
    const before = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", before);
    return () => {
      w.setNavigationGuard(null);
      window.removeEventListener("beforeunload", before);
    };
  }, [dirty]);
}
export function ReferenceYear({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  const w = useWorkspace();
  if (w.state.profile.targetYear === 2026) return null;
  return (
    <label className="lc-check lc-notice">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      我了解这是2026年资料，仅作{w.state.profile.targetYear}年备考的基础参考，法规以目标年为准。
    </label>
  );
}
export function AnswerEditor({
  question,
  answers,
  onChange,
  disabled = false,
  prefix = "question",
}: {
  question: PublicCoreQuestion;
  answers: Record<string, AnswerValue>;
  onChange: (value: Record<string, AnswerValue>) => void;
  disabled?: boolean;
  prefix?: string;
}) {
  return (
    <div className="lc-question">
      <div className="lc-question-heading">
        <span className="eyebrow">
          {unitLabel(question.unit)} · {question.year}
        </span>
        <h2>{question.title}</h2>
        <p>{question.reviewStatus === 'professionally-reviewed' ? '已完成专业审阅' : '原创示例题'}</p>
      </div>
      {question.material && (
        <div className="lc-material">
          <strong>材料</strong>
          <p>{question.material.replaceAll("按量规自评", "参考评分要点自评")}</p>
        </div>
      )}
      {question.parts.map((part, i) => (
        <fieldset className="lc-part" key={part.id} disabled={disabled}>
          <legend>
            第 {i + 1} 问 ·{" "}
            {part.kind === "single"
              ? "单选"
              : part.kind === "multiple"
                ? "多选"
                : part.kind === "numeric"
                  ? "计算"
                  : "分步分析"}{" "}
            · {part.maxScore} 分
          </legend>
          <p>{part.prompt}</p>
          {(part.kind === "single" || part.kind === "multiple") && (
            <div className="lc-options">
              {part.options?.map((option, n) => {
                const value = answers[part.id];
                const checked =
                  part.kind === "single"
                    ? value === n
                    : Array.isArray(value) && value.includes(n);
                return (
                  <label key={n}>
                    <input
                      type={part.kind === "single" ? "radio" : "checkbox"}
                      name={`${prefix}-${question.id}-${part.id}`}
                      checked={checked}
                      onChange={(e) => {
                        let next: AnswerValue;
                        if (part.kind === "single") next = n;
                        else {
                          const previous = Array.isArray(value) ? value : [];
                          next = e.target.checked
                            ? [...previous, n].sort((a, b) => a - b)
                            : previous.filter((x) => x !== n);
                        }
                        onChange({ ...answers, [part.id]: next });
                      }}
                    />
                    <span>
                      {String.fromCharCode(65 + n)}. {option}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          {part.kind === "numeric" && (
            <label>
              计算结果
              <input
                aria-label={`${question.title} 第${i + 1}问计算结果`}
                inputMode="decimal"
                type="text"
                value={
                  typeof answers[part.id] === "string" ||
                  typeof answers[part.id] === "number"
                    ? String(answers[part.id])
                    : ""
                }
                onChange={(e) =>
                  onChange({ ...answers, [part.id]: e.target.value })
                }
                placeholder="请输入数值"
              />
            </label>
          )}
          {part.kind === "written" && (
            <label>
              分析过程
              <textarea
                aria-label={`${question.title} 第${i + 1}问分析过程`}
                maxLength={20000}
                rows={5}
                value={
                  typeof answers[part.id] === "string"
                    ? (answers[part.id] as string)
                    : ""
                }
                onChange={(e) =>
                  onChange({ ...answers, [part.id]: e.target.value })
                }
                placeholder="写出依据、推理步骤和结论…"
              />
            </label>
          )}
        </fieldset>
      ))}
      <details className="lc-muted"><summary>题目来源和版本</summary>
        <p>{question.sourceLabel}</p><p>内容版本 {question.version}</p>
      </details>
    </div>
  );
}

export function questionForHarness(q:PublicCoreQuestion,answers?:Record<string,AnswerValue>){
  const parts=q.parts.map((part,index)=>{
    const value=answers?.[part.id];
    const choice=(n:number)=>part.options?.[n]??String(n);
    const answer=Array.isArray(value)?value.map(choice).join('、'):part.kind==='single'&&typeof value==='number'?choice(value):String(value??'未作答');
    return [`第 ${index+1} 问　${part.prompt}`,...(part.options??[]).map((t,i)=>String.fromCharCode(65+i)+'. '+t),...(answers?['我的作答：'+answer]:[])].join('\n');
  });
  const instruction=answers?'请根据这次作答指出第一个错误，并给出一道原创变式。':'请拆解这道题。涉及变更的规定，分别按原题时点与新版时点说明依据；日期不明确时先问我。';
  return [instruction,q.title+'（'+q.year+'年 · '+q.version+'）',q.sourceLabel,q.material,...parts].filter(Boolean).join('\n\n');
}

export function AttemptPanel({ attempt }: { attempt: CoreAttempt }) {
  const w = useWorkspace(),
    [assessment, setAssessment] = useState<Record<string, string>>(() =>
      Object.fromEntries(
        Object.entries(attempt.selfAssessment?.scores ?? {}).map(([k, v]) => [
          k,
          String(v),
        ]),
      ),
    );
  const [assessmentRev, setAssessmentRev] = useState(
      assessmentVersion(attempt),
    ),
    [reviewRev, setReviewRev] = useState(attempt.reviewRevision ?? 0);
  const [reason, setReason] = useState(attempt.wrongReason ?? ""),
    [rating, setRating] = useState<"again" | "hard" | "good" | "easy">("good");
  const [assessmentDirty, setAssessmentDirty] = useState(false),
    [reviewDirty, setReviewDirty] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false);
  const incomingAssessment=useRef({id:attempt.id,revision:assessmentVersion(attempt)}),incomingReview=useRef({id:attempt.id,revision:attempt.reviewRevision??0});
  useEffect(()=>{
    const revision=assessmentVersion(attempt);
    if(pending||assessmentDirty||incomingAssessment.current.id===attempt.id&&incomingAssessment.current.revision===revision)return;
    incomingAssessment.current={id:attempt.id,revision};setAssessment(Object.fromEntries(Object.entries(attempt.selfAssessment?.scores??{}).map(([key,value])=>[key,String(value)])));setAssessmentRev(revision);
  },[attempt,pending,assessmentDirty]);
  useEffect(()=>{
    const revision=attempt.reviewRevision??0;
    if(pending||reviewDirty||incomingReview.current.id===attempt.id&&incomingReview.current.revision===revision)return;
    incomingReview.current={id:attempt.id,revision};setReason(attempt.wrongReason??'');setReviewRev(revision);
  },[attempt,pending,reviewDirty]);
  useDirtyGuard(assessmentDirty || reviewDirty);
  const criteria = attempt.grades
    .filter((g) => g.kind === "written")
    .flatMap((g) =>
      g.rubric.map((r) => ({
        key: `${g.partId}/${r.id}`,
        partId: g.partId,
        ...r,
      })),
    );
  const selfTotal = attempt.selfAssessment
    ? Object.values(attempt.selfAssessment.scores).reduce((a, b) => a + b, 0)
    : null;
  async function saveAssessment() {
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const scores: Record<string, number> = {};
      for (const criterion of criteria) {
        const value = assessment[criterion.key];
        if (value === undefined || value.trim() === "")
          throw new Error("请按每项评分说明填写参考分数。");
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0 || n > criterion.maxScore)
          throw new Error(`每项分数须在 0 至 ${criterion.maxScore} 之间。`);
        scores[criterion.key] = n;
      }
      const next = await api<CoreAttempt>(
        `${coreApi}/attempts/${encodeURIComponent(attempt.id)}/assessment`,
        "PUT",
        { scores, expectedRevision: assessmentRev },
      );
      setAssessmentRev(assessmentVersion(next));
      setAssessmentDirty(false);
      setConflict(false);
      await w.refresh();
      w.setToast("主观参考自评已保存。");
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.code === "CORE_ASSESSMENT_CHANGED") {
        setConflict(true);
        await w.refresh().catch(() => {});
      }
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function saveReview() {
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const next = await api<CoreAttempt>(
        `${coreApi}/attempts/${encodeURIComponent(attempt.id)}/review`,
        "PUT",
        { reason, rating, expectedRevision: reviewRev },
      );
      setReviewRev(next.reviewRevision ?? reviewRev + 1);
      setReviewDirty(false);
      setConflict(false);
      await w.refresh();
      w.setToast(`复习已记录，下次复习 ${next.nextReviewDate}。`);
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.code === "CORE_REVIEW_CHANGED") {
        setConflict(true);
        await w.refresh().catch(() => {});
      }
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function loadSaved() {
    if (
      (assessmentDirty || reviewDirty) &&
      !window.confirm("加载已保存版本会替换当前自评和错因输入，确定继续吗？")
    )
      return;
    try {
      const next = await w.refresh(),
        a = next.learningCore?.attempts.find((x) => x.id === attempt.id);
      if (!a) throw new Error("作答记录不存在。");
      setAssessment(
        Object.fromEntries(
          Object.entries(a.selfAssessment?.scores ?? {}).map(([k, v]) => [
            k,
            String(v),
          ]),
        ),
      );
      setAssessmentRev(assessmentVersion(a));
      setReviewRev(a.reviewRevision ?? 0);
      setReason(a.wrongReason ?? "");
      setAssessmentDirty(false);
      setReviewDirty(false);
      setConflict(false);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function openQuestion(withAnswers:boolean){
    w.openHarnessEntry({studyQuestion:{id:attempt.question.id,version:attempt.question.version,attemptId:attempt.id},presetId:withAnswers?'mistake-review':'question-analysis', prompt:questionForHarness(attempt.question,withAnswers?attempt.answers:undefined)});
  }
  return (
    <div className="lc-attempt">
      <div className="lc-result-head">
        <div>
          <span className="eyebrow">
            {unitLabel(attempt.question.unit)} · {attempt.question.year} ·{" "}
            {attempt.question.version}
          </span>
          <h2>{attempt.question.title}</h2>
          <p>
            提交于 {new Date(attempt.submittedAt).toLocaleString("zh-CN")} ·
            已保留当时的题目和解析
          </p>
          <button className="text-button" type="button" onClick={()=>openQuestion(false)}>题目拆解 · 对照新旧依据</button>
          <button className="text-button" type="button" onClick={()=>openQuestion(true)}>复盘这次作答</button>
        </div>
        <div className="lc-score">
          <span>客观得分</span>
          <strong>
            {attempt.objectiveScore} / {attempt.objectiveMax}
          </strong>
          <small>
            主观参考自评 {selfTotal === null ? "未完成" : selfTotal + " 分"}
          </small>
        </div>
      </div>
      {error && (
        <p role="alert" className="lc-error">
          {error}
        </p>
      )}
      {conflict && (
        <button
          className="secondary"
          disabled={pending}
          onClick={() => void loadSaved()}
        >
          加载已保存的自评与复习
        </button>
      )}
      <p className="lc-muted">{attempt.question.sourceLabel}</p>
      {attempt.question.material && (
        <div className="lc-material">
          <strong>原题材料</strong>
          <p>{attempt.question.material}</p>
        </div>
      )}
      {attempt.question.parts.map((part, i) => {
        const grade = attempt.grades.find((g) => g.partId === part.id),
          answer = attempt.answers[part.id];
        return (
          <section className="lc-result-part" key={part.id}>
            <h3>
              第 {i + 1} 问 ·{" "}
              {part.kind === "written"
                ? "主观参考自评"
                : `${grade?.score ?? 0} / ${grade?.maxScore ?? part.maxScore}`}
            </h3>
            <p>{part.prompt}</p>
            <p>
              <strong>你的作答：</strong>
              {answer === undefined || answer === ""
                ? "未作答"
                : Array.isArray(answer)
                  ? answer.map((v) => part.options?.[v] ?? String(v)).join("、")
                  : typeof answer === "number" && part.options
                    ? part.options[answer]
                    : String(answer)}
            </p>
            {part.kind !== "written" && (
              <p>
                <strong>参考答案：</strong>
                {Array.isArray(part.answer)
                  ? part.answer
                      .map((v) => part.options?.[v] ?? String(v))
                      .join("、")
                  : typeof part.answer === "number" && part.options
                    ? part.options[part.answer]
                    : String(part.answer)}
              </p>
            )}
            <div className="lc-reference">
              <strong>本次版本参考解析</strong>
              <p>{grade?.reference ?? part.reference}</p>
              {part.kind === "written" && <p>{String(part.answer)}</p>}
            </div>
          </section>
        );
      })}
      {criteria.length > 0 && (
        <section className="lc-assessment">
          <h3>主观题 · 按量规参考自评</h3>
          <p>请逐项填写自评分数。该结果由你填写，不是 AI 或官方评分。</p>
          {criteria.map((c) => (
            <label key={c.key}>
              {c.point}（0–{c.maxScore} 分）
              <input
                aria-label={`自评 ${c.point}`}
                type="number"
                min={0}
                max={c.maxScore}
                step="any"
                value={assessment[c.key] ?? ""}
                disabled={pending}
                onChange={(e) => {
                  setAssessment({ ...assessment, [c.key]: e.target.value });
                  setAssessmentDirty(true);
                }}
              />
            </label>
          ))}
          <button
            className="secondary"
            disabled={pending}
            onClick={() => void saveAssessment()}
          >
            保存主观自评
          </button>
          {assessmentDirty && <span className="lc-unsaved">自评未保存</span>}
        </section>
      )}
      <section className="lc-review-form">
        <h3>记录错因与复习节奏</h3>
        <p>
          当前下次复习：{attempt.nextReviewDate}
          。间隔仅帮助安排，不代表掌握程度。
        </p>
        <label>
          错因或复盘
          <textarea
            aria-label="错因或复盘"
            rows={3}
            maxLength={2000}
            disabled={pending}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setReviewDirty(true);
            }}
          />
        </label>
        <label>
          本次复习感受
          <select
            aria-label="本次复习感受"
            value={rating}
            disabled={pending}
            onChange={(e) => {
              setRating(e.target.value as typeof rating);
              setReviewDirty(true);
            }}
          >
            <option value="again">再练一次</option>
            <option value="hard">有困难</option>
            <option value="good">较顺畅</option>
            <option value="easy">很轻松</option>
          </select>
        </label>
        <button
          className="secondary"
          disabled={pending}
          onClick={() => void saveReview()}
        >
          保存复习记录
        </button>
        {reviewDirty && <span className="lc-unsaved">复习记录未保存</span>}
      </section>
    </div>
  );
}
