import { useEffect, useRef, useState } from "react";
import {
  learningUnits,
  unitNames,
  type LearningUnit,
} from "../../shared/p2-contracts";
import type { AnswerValue, PublicCoreExam } from "../../shared/learning-core";
import { api, ApiError, useWorkspace } from "../workspace";
import AccountExamsPanel from './AccountExamsPanel';
import {
  AnswerEditor,
  AttemptPanel,
  ReferenceYear,
  coreApi,
  unitLabel,
  useDirtyGuard,
} from "./common";

type ExamAnswers = Record<string, Record<string, AnswerValue>>;
export default function ExamCore() {
  const w = useWorkspace(),
    core = w.state.learningCore!;
  const [unit, setUnit] = useState<LearningUnit>("paper1"),
    [minutes, setMinutes] = useState(30),
    [allow, setAllow] = useState(false);
  const [active, setActive] = useState<PublicCoreExam | null>(null),
    [answers, setAnswers] = useState<ExamAnswers>({}),
    [revision, setRevision] = useState(0),
    [dirty, setDirty] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false),
    [attemptId, setAttemptId] = useState<string | null>(null),
    [lateDraft, setLateDraft] = useState<ExamAnswers | null>(null),
    [now, setNow] = useState(Date.now());
  const operation = useRef(crypto.randomUUID()),
    nextExpireAttempt = useRef(0), restartOperation = useRef(crypto.randomUUID());
  useDirtyGuard(dirty);
  const authority = core.exams.find(exam => exam.id === active?.id)?.authority ?? active?.authority;
  const managed = !!authority;
  const remaining = active
    ? Math.max(0, Math.ceil((Date.parse(active.deadline) - now) / 1000))
    : 0;
  useEffect(() => {
    if (!active || active.status !== "draft" || managed) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active?.id, active?.status, managed]);
  useEffect(() => {
    if (
      active?.status === "draft" &&
      !managed &&
      remaining === 0 &&
      !pending &&
      Date.now() >= nextExpireAttempt.current
    ) {
      nextExpireAttempt.current = Date.now() + 10000;
      void expire();
    }
  }, [active?.id, active?.status, remaining, pending, now, managed]);
  function open(exam: PublicCoreExam) {
    if (pending || !w.confirmNavigation()) return;
    setActive(exam);
    setAnswers(structuredClone(exam.answers));
    setRevision(exam.revision);
    setDirty(false);
    setLateDraft(null);
    setError("");
    setConflict(false);
    setAttemptId(null);
    setNow(Date.now());
    nextExpireAttempt.current = 0;
  }
  function close() {
    if (!w.confirmNavigation()) return;
    setActive(null);
    setDirty(false);
    setAttemptId(null);
    setLateDraft(null);
    setError("");
  }
  async function start() {
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const r = await api<{ exam: PublicCoreExam; reused: boolean }>(
        `${coreApi}/exams`,
        "POST",
        {
          unit,
          year: 2026,
          durationMinutes: minutes,
          operationId: operation.current,
          allowReferenceYear: allow,
        },
      );
      setActive(r.exam);
      setAnswers(structuredClone(r.exam.answers));
      setRevision(r.exam.revision);
      setDirty(false);
      setLateDraft(null);
      setNow(Date.now());
      await w.refresh();
      operation.current = crypto.randomUUID();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function syncConflict(e: unknown) {
    setError((e as Error).message);
    if (
      e instanceof ApiError &&
      ["CORE_EXAM_CHANGED", "CORE_EXAM_SUBMITTED"].includes(e.code ?? "")
    ) {
      const next = await w.refresh().catch(() => null),
        saved = next?.learningCore?.exams.find((x) => x.id === active?.id);
      if (
        e.code === "CORE_EXAM_SUBMITTED" &&
        saved &&
        saved.status !== "draft"
      ) {
        if (dirty) setLateDraft(structuredClone(answers));
        setActive(saved);
        setRevision(saved.revision);
        setDirty(false);
        setConflict(false);
        setError("答卷已按服务器最后保存版本交卷；截止时未保存的输入未计分。");
      } else setConflict(true);
    }
  }
  async function loadSaved() {
    if (
      dirty &&
      !window.confirm("加载已保存答卷会替换本次未保存的输入，确定继续吗？")
    )
      return;
    try {
      const next = await w.refresh(),
        exam = next.learningCore?.exams.find((e) => e.id === active?.id);
      if (!exam) throw new Error("答卷不存在。");
      setActive(exam);
      setAnswers(structuredClone(exam.answers));
      setRevision(exam.revision);
      setDirty(false);
      setConflict(false);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function expire() {
    if (!active || managed || active.status !== "draft" || pending || !w.beginMutation())
      return;
    setPending(true);
    try {
      const r = await api<{ exam: PublicCoreExam; expired: boolean }>(
        `${coreApi}/exams/${encodeURIComponent(active.id)}`,
        "PUT",
        { answers: active.answers, expectedRevision: revision },
      );
      if (r.expired) {
        if (dirty) setLateDraft(structuredClone(answers));
        setActive(r.exam);
        setRevision(r.exam.revision);
        setDirty(false);
        setConflict(false);
        setError(
          "时间已到，已按最后保存版本交卷。未保存的输入没有计入评分，可在下方查看。",
        );
        await w.refresh();
      }
    } catch (e) {
      await syncConflict(e);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function save() {
    if (!active || managed || pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const r = await api<{ exam: PublicCoreExam; expired: boolean }>(
        `${coreApi}/exams/${encodeURIComponent(active.id)}`,
        "PUT",
        { answers, expectedRevision: revision },
      );
      if (r.expired && dirty) setLateDraft(structuredClone(answers));
      setActive(r.exam);
      setRevision(r.exam.revision);
      setDirty(false);
      setConflict(false);
      if (r.expired)
        setError(
          "时间已到，已按最后保存版本交卷。未保存的输入没有计入评分，可在下方查看。",
        );
      else {
        setAnswers(structuredClone(r.exam.answers));
        w.setToast("答卷草稿已保存。");
      }
      await w.refresh();
    } catch (e) {
      await syncConflict(e);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function submit() {
    if (!active || managed || pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const r = await api<{ exam: PublicCoreExam; expired: boolean }>(
        `${coreApi}/exams/${encodeURIComponent(active.id)}`,
        "PUT",
        { answers, expectedRevision: revision },
      );
      setActive(r.exam);
      setRevision(r.exam.revision);
      if (r.expired) {
        if (dirty) setLateDraft(structuredClone(answers));
        setDirty(false);
        setError(
          "时间已到，已按最后保存版本交卷；本次未保存输入没有计入评分。",
        );
        await w.refresh();
        return;
      }
      setAnswers(structuredClone(r.exam.answers));
      setDirty(false);
      const submitted = await api<{ exam: PublicCoreExam; reused: boolean }>(
        `${coreApi}/exams/${encodeURIComponent(active.id)}/submit`,
        "POST",
        { expectedRevision: r.exam.revision },
      );
      setActive(submitted.exam);
      setRevision(submitted.exam.revision);
      setConflict(false);
      await w.refresh();
      w.setToast("答卷已交卷，请逐项复盘。");
    } catch (e) {
      await syncConflict(e);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function grade() {
    if (!active || pending || !w.confirmNavigation() || !w.beginMutation())
      return;
    setPending(true);
    setError("");
    try {
      const next = await api<PublicCoreExam>(
        `${coreApi}/exams/${encodeURIComponent(active.id)}/grade`,
        "POST",
        {},
      );
      setActive(next);
      setRevision(next.revision);
      await w.refresh();
      w.setToast("本次范围演练已完成分项复盘。");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      w.endMutation();
      setPending(false);
    }
  }
  async function restartRestored() {
    if (!active || authority?.phase !== 'RESTORED_PAUSED' || pending || !w.beginMutation()) return;
    if (!window.confirm('将保留原场次并复制答案到一个重新计时的新本机场次。确定开始吗？')) { w.endMutation(); return; }
    setPending(true); setError('');
    try {
      const result = await api<{ exam: PublicCoreExam }>(`${coreApi}/exams/${encodeURIComponent(active.id)}/restart`, 'POST', { operationId: restartOperation.current, allowReferenceYear: allow, confirmNewTimer: true });
      await w.refresh(); setActive(result.exam); setAnswers(structuredClone(result.exam.answers)); setRevision(result.exam.revision); setDirty(false); setNow(Date.now());
      restartOperation.current = crypto.randomUUID(); w.setToast('已建立重新计时的新本机场次。');
    } catch (problem) { setError((problem as Error).message + ' 请刷新模考列表核对新场次。'); }
    finally { setPending(false); w.endMutation(); }
  }
  const related =
    active?.attemptIds
      .map((id) => core.attempts.find((a) => a.id === id))
      .filter((a) => a !== undefined) ?? [];
  const selected = related.find((a) => a.id === attemptId);
  const missing = related.filter(
    (a) => a.grades.some((g) => g.kind === "written") && !a.selfAssessment,
  ).length;
  const clock = `${String(Math.floor(remaining / 3600)).padStart(2, "0")}:${String(Math.floor((remaining % 3600) / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
  if (active && managed && active.status === 'draft') return <div>
    <section className="panel lc-panel"><button className="text-button" disabled={pending} onClick={close}>← 返回模考列表</button><h2>{active.title}</h2>
      <p className="lc-notice">{authority?.phase === 'RESTORED_PAUSED' ? '恢复的活动场次处于暂停状态，原计时不会自动继续。可以连接账号原场次，或保留原场次并重新开场。' : '此场次由账号服务管理，请在账号模考中核对状态和接续答卷。'}</p>
      {error && <p className="lc-error" role="alert">{error}</p>}
      {authority?.phase === 'RESTORED_PAUSED' && <><ReferenceYear checked={allow} onChange={setAllow} /><button className="secondary" disabled={pending || !allow && w.state.profile.targetYear !== 2026} onClick={() => void restartRestored()}>复制答案并重新开场</button></>}
    </section><AccountExamsPanel initialExamId={active.id} />
  </div>;
  if (active)
    return (
      <section className="panel lc-panel">
        <div className="lc-title">
          <button className="text-button" disabled={pending} onClick={close}>
            ← 返回模考列表
          </button>
          <strong>
            {active.status === "draft"
              ? `剩余 ${clock}`
              : active.status === "graded"
                ? "已完成复盘"
                : "已交卷"}
          </strong>
        </div>
        <h2>{active.title}</h2>
        <p className="lc-muted">
          开始 {new Date(active.startedAt).toLocaleString("zh-CN")} · 截止{" "}
          {new Date(active.deadline).toLocaleString("zh-CN")} · 本次{" "}
          {active.questions.length} 题 · 版本 {active.version}
        </p>
        <p className="lc-notice">
          原创范围演练，题量和分布不等同正式卷；综合双卷各 50
          分结构仅用于本次样例。主观评分是用户参考自评，不预测考试通过率。
        </p>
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
            加载已保存答卷
          </button>
        )}
        {active.status === "draft" ? (
          <>
            <p>
              到时自动提交最后一次保存的答卷。请定期保存；截止后新输入不会计分。
            </p>
            {active.questions.map((q) => (
              <AnswerEditor
                key={q.id}
                prefix="exam"
                question={q}
                answers={answers[q.id] ?? {}}
                disabled={pending || remaining === 0}
                onChange={(value) => {
                  setAnswers({ ...answers, [q.id]: value });
                  setDirty(true);
                }}
              />
            ))}
            <div className="lc-actions">
              <button
                className="secondary"
                disabled={pending || remaining === 0}
                onClick={() => void save()}
              >
                保存答卷草稿
              </button>
              <button
                className="primary"
                disabled={pending || remaining === 0}
                onClick={() => void submit()}
              >
                保存并交卷
              </button>
              {dirty && <span className="lc-unsaved">答卷有未保存修改</span>}
            </div>
          </>
        ) : (
          <>
            <h3>分项复盘</h3>
            <p>
              客观分数依据交卷时的题目计算。主观题请按每项评分说明自评，完成后再结束复盘。
            </p>
            <div className="lc-exam-results">
              {related.map((a) => (
                <button
                  className={attemptId === a.id ? "selected" : ""}
                  key={a.id}
                  onClick={() => {
                    if (w.confirmNavigation()) setAttemptId(a.id);
                  }}
                >
                  <strong>{a.question.title}</strong>
                  <span>
                    客观 {a.objectiveScore}/{a.objectiveMax} ·{" "}
                    {a.grades.some((g) => g.kind === "written")
                      ? a.selfAssessment
                        ? "已自评"
                        : "待自评"
                      : "无主观题"}
                  </span>
                </button>
              ))}
            </div>
            {related.length !== active.attemptIds.length && (
              <p className="lc-error">作答记录尚未加载，请刷新页面重试。</p>
            )}
            {selected && <AttemptPanel key={selected.id} attempt={selected} />}
            <button
              className="primary"
              disabled={
                pending ||
                active.status === "graded" ||
                missing > 0 ||
                related.length !== active.attemptIds.length
              }
              onClick={() => void grade()}
            >
              {active.status === "graded"
                ? "已完成分项复盘"
                : missing
                  ? `还有 ${missing} 题待主观自评`
                  : "完成分项复盘"}
            </button>
            {lateDraft && (
              <details className="lc-late">
                <summary>查看截止时未保存的输入（未计分）</summary>
                {active.questions.map((q) => (
                  <AnswerEditor
                    key={q.id}
                    prefix="late"
                    question={q}
                    answers={lateDraft[q.id] ?? {}}
                    disabled
                    onChange={() => {}}
                  />
                ))}
              </details>
            )}
          </>
        )}
      </section>
    );
  if (w.state.runtime?.mode === 'account-web') return <AccountExamsPanel />;
  return (
    <><div className="lc-plan-layout">
      <section className="panel lc-panel">
        
        <h2>综合材料与限时演练</h2>
        <p>
          {core.examRules.notice === "时长和双卷范围依据2026官方大纲；内置为原创范围演练，题量与分值分布不等同官方整卷。主观分数为用户参考自评，非AI自动评阅。"
            ? "时长按 2026 年大纲设置，题目为原创示例。题量和分值分布与正式考试不同，主观题由你自己评分。"
            : core.examRules.notice} 综合试卷一、二各为 50
          分，本机只含各一份原创范围材料，不能代表整卷覆盖。
        </p>
        {error && (
          <p role="alert" className="lc-error">
            {error}
          </p>
        )}
        <label>
          选择科目或综合试卷
          <select
            aria-label="模考科目或试卷"
            value={unit}
            disabled={pending}
            onChange={(e) => {
              const v = e.target.value as LearningUnit;
              setUnit(v);
              setMinutes(Math.min(minutes, core.examRules.durations[v]));
              operation.current = crypto.randomUUID();
            }}
          >
            {learningUnits.map((u) => (
              <option key={u} value={u}>
                {unitNames[u]}
              </option>
            ))}
          </select>
        </label>
        <label>
          演练时长（分钟）
          <input
            aria-label="演练时长"
            type="number"
            min={1}
            max={core.examRules.durations[unit]}
            value={minutes}
            disabled={pending}
            onChange={(e) => {
              setMinutes(Number(e.target.value));
              operation.current = crypto.randomUUID();
            }}
          />
        </label>
        <p className="lc-muted">
          2026 年该科目标准时长 {core.examRules.durations[unit]}{" "}
          分钟；可设更短的练习时间。计时从创建答卷时开始。
        </p>
        <ReferenceYear
          checked={allow}
          onChange={(v) => {
            setAllow(v);
            operation.current = crypto.randomUUID();
          }}
        />
        <button
          className="primary"
          disabled={
            pending ||
            minutes < 1 ||
            minutes > core.examRules.durations[unit] ||
            (!allow && w.state.profile.targetYear !== 2026)
          }
          onClick={() => void start()}
        >
          开始限时演练
        </button>
      </section>
      <section className="panel lc-panel">
        <h2>我的答卷</h2>
        <p>已保存的答卷可重启后继续；截止后按最后一次保存的答案交卷。</p>
        <div className="lc-question-list">
          {[...core.exams]
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .map((e) => (
              <button key={e.id} onClick={() => open(e)}>
                <span>
                  {unitLabel(e.unit)} · {e.year}
                </span>
                <strong>{e.title}</strong>
                <small>
                  {e.status === "draft"
                    ? e.authority?.phase === 'RESTORED_PAUSED' ? '恢复暂停 · 可接续或重新开场' : e.authority ? '账号管理 · 接续场次' : "继续答卷"
                    : e.status === "submitted"
                      ? "已交卷 · 待复盘"
                      : "已完成复盘"}{" "}
                  · {new Date(e.startedAt).toLocaleString("zh-CN")}
                </small>
              </button>
            ))}
          {!core.exams.length && <p>尚无答卷。</p>}
        </div>
      </section>
    </div>
    <details className="lc-account-exams-option">
      <summary>账号模考与跨设备继续</summary>
      <p>登录账号后，可以把选择的模考保存到账号，或继续其他设备上的答卷。</p>
      <AccountExamsPanel />
    </details></>
  );
}
