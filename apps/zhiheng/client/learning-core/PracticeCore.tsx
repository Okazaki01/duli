import { useCallback, useEffect, useRef, useState } from "react";
import {useAssistantSurface} from '../assistant/surface';
import {
  learningUnits,
  unitNames,
  type LearningUnit,
} from "../../shared/p2-contracts";
import type {
  AnswerValue,
  CoreAttempt,
  CoreDraft,
} from "../../shared/learning-core";
import { api, ApiError, useWorkspace } from "../workspace";
import {
  AnswerEditor,
  AttemptPanel,questionForHarness,
  ReferenceYear,
  cloneAnswers,
  coreApi,
  unitLabel,
  useDirtyGuard,
} from "./common";

export default function PracticeCore() {
  const w = useWorkspace(),
    core = w.state.learningCore!;
  const [unit, setUnit] = useState<LearningUnit | "all">(
    w.state.profile.stage === "comprehensive"
      ? "paper1"
      : (w.state.profile.subjects[0] ?? "all"),
  );
  const [questionId, setQuestionId] = useState(
    core.questions.find(
      (q) =>
        q.unit ===
        (w.state.profile.stage === "comprehensive"
          ? "paper1"
          : w.state.profile.subjects[0]),
    )?.id ?? (w.state.profile.stage === "professional" && !w.state.profile.subjects.length
      ? core.questions[0]?.id ?? ""
      : ""),
  );
  const q = core.questions.find((q) => q.id === questionId),
    saved = core.drafts.find(
      (d) => d.questionId === questionId && d.version === q?.version,
    );
  const [answers, setAnswers] = useState<Record<string, AnswerValue>>(() =>
    cloneAnswers(saved?.answers ?? {}),
  );
  const [revision, setRevision] = useState(saved?.revision ?? 0),
    [dirty, setDirty] = useState(false),
    [pending, setPending] = useState(false),
    [allow, setAllow] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false),
    [result, setResult] = useState<CoreAttempt | null>(null);
  const operation = useRef(crypto.randomUUID());
  const latestAttempt=core.attempts.findLast(a=>a.question.id===q?.id&&a.question.version===q?.version);
  useAssistantSurface(useCallback(()=>q?{title:q.title,question:{id:q.id,version:q.version,attempt:latestAttempt?.id}}:{},[q,latestAttempt?.id]));
  const incomingDraft=useRef({key:(q?.version??'')+'/'+questionId,revision:saved?.revision??0});
  useEffect(()=>{
    const key=(q?.version??'')+'/'+questionId,nextRevision=saved?.revision??0;
    if(pending||dirty||incomingDraft.current.key===key&&incomingDraft.current.revision===nextRevision)return;
    incomingDraft.current={key,revision:nextRevision};
    const next=saved?.answers??{};
    if(JSON.stringify(answers)!==JSON.stringify(next))operation.current=crypto.randomUUID();
    setAnswers(cloneAnswers(next));setRevision(nextRevision);
  },[q?.version,questionId,saved?.revision,pending,dirty]);
  useDirtyGuard(dirty);
  useEffect(() => {
    const entry = w.practiceEntry;
    if (!entry || entry.kind !== 'core') return;
    const question = core.questions.find(item => item.id === entry.questionId);
    if (question) {
      const draft = core.drafts.find(item => item.questionId === question.id && item.version === question.version);
      setUnit(question.unit);
      setQuestionId(question.id);
      setAnswers(cloneAnswers(draft?.answers ?? {}));
      setRevision(draft?.revision ?? 0);
      setDirty(false);
      setConflict(false);
      setResult(null);
      setError('');
      operation.current = crypto.randomUUID();
    }
    w.consumePracticeEntry(entry.requestId);
  }, [w.practiceEntry?.requestId]);
  const visible = core.questions.filter(
    (x) => unit === "all" || x.unit === unit,
  );
  const recentAttempts = core.attempts
    .filter((attempt) => attempt.question.id === q?.id)
    .sort((left, right) => right.submittedAt.localeCompare(left.submittedAt))
    .slice(0, 3);
  const answeredParts = q?.parts.filter((part) => {
    const answer = answers[part.id];
    if (Array.isArray(answer)) return answer.length > 0;
    return answer !== undefined && String(answer).trim() !== "";
  }).length ?? 0;
  function select(id: string) {
    if (pending) return false;
    if (id === questionId) return true;
    if (
      dirty &&
      !window.confirm("当前答题草稿尚未保存，切换题目会丢失输入。确定继续吗？")
    )
      return false;
    const next = core.questions.find((x) => x.id === id);
    const d = core.drafts.find(
      (x) => x.questionId === id && x.version === next?.version,
    );
    setQuestionId(id);
    setAnswers(cloneAnswers(d?.answers ?? {}));
    setRevision(d?.revision ?? 0);
    setDirty(false);
    setError("");
    setConflict(false);
    operation.current = crypto.randomUUID();
    return true;
  }
  function change(value: Record<string, AnswerValue>) {
    setAnswers(value);
    setDirty(true);
    operation.current = crypto.randomUUID();
  }
  async function loadSaved() {
    if (dirty && !window.confirm("加载已保存草稿会替换当前输入，确定继续吗？"))
      return;
    try {
      const state = await w.refresh(),
        d = state.learningCore?.drafts.find(
          (x) => x.questionId === q?.id && x.version === q?.version,
        );
      setAnswers(cloneAnswers(d?.answers ?? {}));
      setRevision(d?.revision ?? 0);
      setDirty(false);
      setConflict(false);
      setError("");
      operation.current = crypto.randomUUID();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function save() {
    if (!q || pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const d = await api<CoreDraft>(`${coreApi}/draft`, "PUT", {
        questionId: q.id,
        version: q.version,
        answers,
        expectedRevision: revision,
      });
      setRevision(d.revision);
      setAnswers(cloneAnswers(d.answers));
      setDirty(false);
      setConflict(false);
      await w.refresh();
      w.setToast("答题草稿已保存。");
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.code === "CORE_DRAFT_CHANGED") {
        setConflict(true);
        await w.refresh().catch(() => {});
      }
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function submit() {
    if (!q || pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const r = await api<{ attempt: CoreAttempt; reused: boolean }>(
        `${coreApi}/attempts`,
        "POST",
        {
          questionId: q.id,
          version: q.version,
          answers,
          expectedDraftRevision: revision,
          operationId: operation.current,
          allowReferenceYear: allow,
        },
      );
      setDirty(false);
      setResult(r.attempt);
      await w.refresh();
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.code === "CORE_DRAFT_CHANGED") {
        setConflict(true);
        await w.refresh().catch(() => {});
      }
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  if (result) {
    const live = core.attempts.find((a) => a.id === result.id) ?? result;
    return (
      <section className="panel lc-panel">
        <button
          className="text-button"
          onClick={() => {
            if (w.confirmNavigation()) {
              setResult(null);
              operation.current = crypto.randomUUID();
            }
          }}
        >
          ← 返回做题练习
        </button>
        <AttemptPanel key={live.id} attempt={live} />
      </section>
    );
  }
  return (
    <div className="lc-practice-layout">
      <aside className="lc-list lc-practice-index" aria-label="练习题目列表">
        <div className="lc-title">
          <div>
            <h2>题目列表</h2>
          </div>
          <span>{visible.length} 题</span>
        </div>
        <label>
          选择科目
          <select
            aria-label="练习科目"
            value={unit}
            disabled={pending}
            onChange={(e) => {
              const nextUnit = e.target.value as LearningUnit | "all";
              const nextQuestion = q && (nextUnit === "all" || q.unit === nextUnit)
                ? q
                : core.questions.find((question) => nextUnit === "all" || question.unit === nextUnit);
              if (select(nextQuestion?.id ?? "")) setUnit(nextUnit);
              else e.currentTarget.value = unit;
            }}
          >
            <option value="all">全部</option>
            {learningUnits.map((u) => (
              <option key={u} value={u}>
                {unitNames[u]}
              </option>
            ))}
          </select>
        </label>
        <p className="lc-muted">
          目前有 {core.questions.length} 道原创示例题，题目覆盖仍在补充。
        </p>
        <div className="lc-question-list">
          {visible.map((item) => (
            <button
              type="button"
              key={item.id}
              className={q?.id === item.id ? "selected" : ""}
              disabled={pending}
              onClick={() => select(item.id)}
            >
              <span>
                {unitLabel(item.unit)} ·{" "}
                {item.parts
                  .map(
                    (p) =>
                      ({
                        single: "单选",
                        multiple: "多选",
                        numeric: "计算",
                        written: "分析",
                      })[p.kind],
                  )
                  .join(" / ")}
              </span>
              <strong>{item.title}</strong>
              <small>
                {core.drafts.some(
                  (d) => d.questionId === item.id && d.version === item.version,
                )
                  ? "有已保存草稿"
                  : "可开始练习"}
              </small>
            </button>
          ))}
          {!visible.length && <p>这个科目暂时没有练习题，请选择其他科目。</p>}
        </div>
      </aside>
      <section className="lc-panel lc-answer-workspace" aria-label="当前练习">
        {q ? (
          <>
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
                加载已保存草稿
              </button>
            )}
            <AnswerEditor
              question={q}
              answers={answers}
              onChange={change}
              disabled={pending}
            />
            <div className="lc-actions">
              <button type="button" className="secondary" disabled={pending} onClick={()=>w.openHarnessEntry({presetId:"question-analysis",studyQuestion:{id:q.id,version:q.version},prompt:questionForHarness(q)})}>在 Harness 拆解这道题</button>
              <button
                className="secondary"
                disabled={pending}
                onClick={() => void save()}
              >
                保存答题草稿
              </button>
              <button
                className="primary"
                disabled={
                  pending || (!allow && w.state.profile.targetYear !== q.year)
                }
                onClick={() => void submit()}
              >
                提交并查看解析
              </button>
              {dirty && <span className="lc-unsaved">草稿未保存</span>}
            </div>
          </>
        ) : (
          <div className="lc-empty">请选择左侧题目开始练习。</div>
        )}
      </section>
      <aside className="lc-practice-context" aria-label="作答状态与记录">
        {q && (
          <>
            <h2>本题作答</h2>
            <div className="lc-answer-progress">
              <strong>{answeredParts} <span>/ {q.parts.length}</span></strong>
              <span>小题已填写</span>
            </div>
            <div className="lc-progress-bar" role="progressbar" aria-label="已填写小题" aria-valuemin={0} aria-valuemax={q.parts.length} aria-valuenow={answeredParts}>
              <span style={{ width: `${q.parts.length ? answeredParts / q.parts.length * 100 : 0}%` }} />
            </div>
            <p className="lc-answer-state">{dirty ? "草稿有未保存修改" : revision > 0 ? "草稿已保存" : "尚未保存草稿"}</p>
            <ReferenceYear
              checked={allow}
              onChange={(value) => {
                setAllow(value);
                operation.current = crypto.randomUUID();
              }}
            />
            <div className="lc-recent-attempts">
              <h3>最近作答</h3>
              {recentAttempts.length > 0 ? recentAttempts.map((attempt) => (
                <div key={attempt.id}>
                  <strong>{attempt.objectiveScore} / {attempt.objectiveMax} 分</strong>
                  <span>{new Date(attempt.submittedAt).toLocaleString("zh-CN")}</span>
                </div>
              )) : <p>这道题还没有作答记录。</p>}
              {recentAttempts.length > 0 && <button className="text-button" onClick={() => w.go("review")}>查看复习记录 →</button>}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
