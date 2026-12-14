import { useMemo, useRef, useState } from "react";
import {
  learningUnits,
  unitNames,
  type LearningUnit,
} from "../../shared/p2-contracts";
import type { CorePlanPreview } from "../../shared/learning-core";
import { api, date, useWorkspace } from "../workspace";
import { ReferenceYear, coreApi, unitLabel } from "./common";
import { planSubjectLabel } from '../../shared/plan-difference';
import '../pages/cloud-plan.css';

function planNotice(message: string) {
  const known: Record<string, string> = {
    '零基础默认基线，结合已确认时间约束与真实学习记录调整；不调用模型、不推断通过率。': '计划从基础开始，根据学习时间和已有记录按本机规则生成。通过结果以实际考试为准。',
    '本计划最多90天，只新增待办，不删除或改写原计划；后续Agent提案仍须预览确认。': '每次最多安排 90 天，已有计划会保留。新增计划和 AI 助手建议都需要你确认。',
    '当前时间预算不能覆盖全部教材；保留后续章节，完成本阶段后再预览，不伪造全科完成日期。': '当前时间不足以安排全部教材。完成这一阶段后，可以继续制定后续计划。',
  };
  const year = /^目标(\d{4})与内容(\d{4})分开；本次明确以2026资料作基础参考，未来年度规则待核验。$/.exec(message);
  return year ? `目标考试为 ${year[1]} 年，本次使用 ${year[2]} 年资料作参考。请核对目标年份的考试要求。` : known[message] ?? message;
}

export default function PlanCore() {
  const w = useWorkspace(),
    setup = w.state.p2?.setup.value;
  const initial: LearningUnit[] =
    w.state.profile.stage === "comprehensive"
      ? setup?.annualPapers?.length
        ? setup.annualPapers
        : ["paper1", "paper2"]
      : w.state.profile.subjects;
  const [start, setStart] = useState(date()),
    [days, setDays] = useState(14),
    [units, setUnits] = useState<LearningUnit[]>(initial),
    [allow, setAllow] = useState(false),
    [preview, setPreview] = useState<CorePlanPreview | null>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const operation = useRef(crypto.randomUUID());
  const [taskPage, setTaskPage] = useState(1);
  const orderedTasks = useMemo(() => [...w.state.tasks].sort((left, right) => left.dueDate.localeCompare(right.dueDate)), [w.state.tasks]);
  const pageCount = Math.max(1, Math.ceil(orderedTasks.length / 100));
  const currentPage = Math.min(taskPage, pageCount);
  const visibleTasks = orderedTasks.slice((currentPage - 1) * 100, currentPage * 100);
  function invalidate() {
    setPreview(null);
    setError("");
    operation.current = crypto.randomUUID();
  }
  async function makePreview(e: React.FormEvent) {
    e.preventDefault();
    if (!units.length) {
      setError("至少选择一个科目或试卷。");
      return;
    }
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const p = await api<CorePlanPreview>(`${coreApi}/plan/preview`, "POST", {
        startDate: start,
        days,
        contentYear: 2026,
        units,
        allowReferenceYear: allow,
      });
      setPreview(p);
      operation.current = crypto.randomUUID();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function apply() {
    if (!preview || pending || !w.beginMutation()) return;
    setPending(true);
    setError("");
    try {
      const r = await api<{ added: number; reused: boolean }>(
        `${coreApi}/plan/apply`,
        "POST",
        {
          input: preview.input,
          fingerprint: preview.fingerprint,
          operationId: operation.current,
        },
      );
      await w.refresh();
      setPreview(null);
      operation.current = crypto.randomUUID();
      w.setToast(
        `${r.reused ? "上次操作已完成，" : "计划已加入，"}共 ${r.added} 项。`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
      w.endMutation();
    }
  }
  async function toggle(id: string, done: boolean) {
    if (!w.beginMutation()) return;
    try {
      await api("/tasks/" + encodeURIComponent(id), "PATCH", { done });
      await w.refresh();
      invalidate();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      w.endMutation();
    }
  }
  async function remove(id: string) {
    if (!window.confirm("确定删除这条学习待办吗？") || !w.beginMutation())
      return;
    try {
      await api("/tasks/" + encodeURIComponent(id), "DELETE");
      await w.refresh();
      invalidate();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      w.endMutation();
    }
  }
  return (
    <div className="lc-plan-layout">
      <section className="panel lc-panel">
        <h2>制定学习计划</h2>
        <p>
          根据档案中的学习时间和已有待办安排，最多可制定 90 天。先预览，再决定是否加入。
        </p>
        {error && (
          <p className="lc-error" role="alert">
            {error}
          </p>
        )}
        <form onSubmit={(e) => void makePreview(e)}>
          <div className="lc-form-row">
            <label>
              计划起始日
              <input
                aria-label="计划起始日"
                type="date"
                required
                value={start}
                disabled={pending}
                onChange={(e) => {
                  setStart(e.target.value);
                  invalidate();
                }}
              />
            </label>
            <label>
              计划天数
              <input
                aria-label="计划天数"
                type="number"
                min={1}
                max={90}
                required
                value={days}
                disabled={pending}
                onChange={(e) => {
                  setDays(Number(e.target.value));
                  invalidate();
                }}
              />
            </label>
          </div>
          <fieldset className="lc-unit-options" disabled={pending}>
            <legend>参与计划的科目与试卷</legend>
            {learningUnits.map((u) => (
              <label key={u}>
                <input
                  type="checkbox"
                  checked={units.includes(u)}
                  onChange={(e) => {
                    setUnits(
                      e.target.checked
                        ? [...units, u]
                        : units.filter((x) => x !== u),
                    );
                    invalidate();
                  }}
                />
                {unitNames[u]}
              </label>
            ))}
          </fieldset>
          <ReferenceYear
            checked={allow}
            onChange={(v) => {
              setAllow(v);
              invalidate();
            }}
          />
          <button
            className="primary"
            type="submit"
            disabled={
              pending || (!allow && w.state.profile.targetYear !== 2026)
            }
          >
            预览阶段计划
          </button>
        </form>
        {preview && (
          <div className="lc-plan-preview">
            <h3>
              预览：{preview.input.startDate} 起 {preview.input.days} 天
            </h3>
            {preview.notices.map((n) => (
              <p className="lc-notice" key={n}>
                {planNotice(n)}
              </p>
            ))}
            <div className="lc-plan-items">
              {preview.items.map((item) => (
                <article key={item.key}>
                  <strong>
                    {item.dueDate} · {item.title}
                  </strong>
                  <span>{item.minutes} 分钟</span>
                  <p>{item.reason}</p>
                </article>
              ))}
              {!preview.items.length && (
                <p>当前没有可添加的计划，可以调整条件后重新预览。</p>
              )}
            </div>
            <button
              className="primary"
              disabled={pending || !preview.items.length}
              onClick={() => void apply()}
            >
              确认加入学习计划
            </button>
          </div>
        )}
      </section>
      <section className="panel lc-panel">
        <div className="lc-title">
          <h2>已有学习待办</h2>
          <span>
            {w.state.tasks.filter((t) => t.done).length} /{" "}
            {w.state.tasks.length} 已完成
          </span>
        </div>
        <p>完成或删除待办后，可以重新预览计划。</p>
        <div className="lc-task-list">
          {visibleTasks.map((t) => (
              <article key={t.id}>
                <label className="lc-check">
                  <input
                    type="checkbox"
                    checked={t.done}
                    disabled={w.workspaceBusy}
                    aria-label={(t.done ? "取消完成 " : "完成 ") + t.title}
                    onChange={(e) => void toggle(t.id, e.target.checked)}
                  />
                  <span>
                    <strong>{t.title}</strong>
                    <small>
                      {t.dueDate} · {planSubjectLabel(t.subject)} · {t.minutes} 分钟
                    </small>
                  </span>
                </label>
                <button
                  className="text-button"
                  disabled={w.workspaceBusy}
                  onClick={() => void remove(t.id)}
                >
                  删除
                </button>
              </article>
            ))}
          {!w.state.tasks.length && <p>还没有学习待办。先在左侧预览并添加计划吧。</p>}
        </div>
        {pageCount > 1 && <div className="cloud-plan-pager" aria-label="阶段计划分页">
          <button className="text-button" type="button" disabled={currentPage === 1} onClick={() => setTaskPage(currentPage - 1)}>上一页</button>
          <label>第 <input key={currentPage} type="number" aria-label="阶段计划页码" min={1} max={pageCount} defaultValue={currentPage}
            onBlur={event => {
              const requested = Number(event.currentTarget.value);
              if (!Number.isInteger(requested)) { event.currentTarget.value = String(currentPage); return; }
              const target = Math.max(1, Math.min(pageCount, requested));
              event.currentTarget.value = String(target); setTaskPage(target);
            }}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} /> 页 / 共 {pageCount} 页</label>
          <button className="text-button" type="button" disabled={currentPage === pageCount} onClick={() => setTaskPage(currentPage + 1)}>下一页</button>
        </div>}
      </section>
    </div>
  );
}
