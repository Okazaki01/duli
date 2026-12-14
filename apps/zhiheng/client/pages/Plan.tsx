import { Check, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { subjects } from "../../shared/contracts";
import { planSubjectLabel } from "../../shared/plan-difference";

import { Empty, Heading } from "../components/ui";
import { api, date, useWorkspace } from "../workspace";
import PlanBuilder from '../components/PlanBuilder';
import './cloud-plan.css';
export default function Plan() {
  const { state, subject, action, todayTasks, submit } = useWorkspace();
  const [page, setPage] = useState(1);
  const orderedTasks = useMemo(() => [...state.tasks].sort((a, b) => a.dueDate.localeCompare(b.dueDate)), [state.tasks]);
  const pageCount = Math.max(1, Math.ceil(orderedTasks.length / 100));
  const currentPage = Math.min(page, pageCount);
  const visibleTasks = orderedTasks.slice((currentPage - 1) * 100, currentPage * 100);
  return (
    <>
      <Heading
        eyebrow="LEARNING PLAN"
        title="学习计划"
        description="根据自己的时间添加待办，也可以预览下一周的建议。"
      />
      <section className="plan-suggestion-banner"><div><h2>从薄弱点出发，安排下一周</h2><p>参考最新作答与已选科目，先预览，再加入；保留你的既有计划。</p></div><PlanBuilder/></section>
      <div className="two-column">
        <section className="panel form-panel">
          <h2>添加学习任务</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const fd = new FormData(form);
              action(async () => {
                await api("/tasks", "POST", {
                  title: fd.get("title"),
                  subject: fd.get("subject"),
                  minutes: Number(fd.get("minutes")),
                  dueDate: fd.get("dueDate"),
                });
                form.reset();
              }, "学习任务已保存。");
            }}
          >
            <label>
              想完成什么
              <input
                name="title"
                placeholder="例如：理解会计等式并做两道练习"
                required
                maxLength={120}
              />
            </label>
            <label>
              科目
              <select name="subject">
                {subjects.map((s) => (
                  <option value={s.id} key={s.id}>
                    {s.name}
                  </option>
                ))}
                <option value="general">综合 / 通用</option>
              </select>
            </label>
            <div className="form-row">
              <label>
                计划日期
                <input
                  type="date"
                  name="dueDate"
                  defaultValue={date()}
                  required
                />
              </label>
              <label>
                预计分钟
                <input
                  type="number"
                  name="minutes"
                  defaultValue={25}
                  min={1}
                  max={480}
                  required
                />
              </label>
            </div>
            <button className="primary" type="submit">
              <Plus size={16} />
              添加任务
            </button>
          </form>
          <p className="muted tiny">
            当前每日预算 {state.profile.dailyMinutes} 分钟。今日已安排{" "}
            {todayTasks.reduce((a, t) => a + t.minutes, 0)} 分钟。
          </p>
          {todayTasks.reduce((a, t) => a + t.minutes, 0) >
            state.profile.dailyMinutes && (
            <p className="warning-text">
              今日安排超出你的时间预算，可以适当拆分或顺延。
            </p>
          )}
        </section>
        <section className="panel">
          <div className="section-title">
            <h2>全部任务</h2>
            <span className="muted tiny">
              {state.tasks.filter((t) => t.done).length} / {state.tasks.length}{" "}
              已完成
            </span>
          </div>
          {state.tasks.length ? (
            visibleTasks.map((t) => (
                <div className="task-row" key={t.id}>
                  <button
                    className={`check-button ${t.done ? "checked" : ""}`}
                    aria-label={t.done ? "标为未完成" : "完成任务"}
                    onClick={() =>
                      action(() =>
                        api("/tasks/" + t.id, "PATCH", { done: !t.done }),
                      )
                    }
                  >
                    {t.done && <Check size={14} />}
                  </button>
                  <div>
                    <strong className={t.done ? "struck" : ""}>
                      {t.title}
                    </strong>
                    <small>
                      {t.dueDate} · {planSubjectLabel(t.subject)} · {t.minutes} 分钟
                    </small>
                  </div>
                  <button
                    className="icon-button danger"
                    aria-label={"删除任务 " + t.title}
                    onClick={() =>
                      action(
                        () => api("/tasks/" + t.id, "DELETE"),
                        "任务已删除。",
                      )
                    }
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))
          ) : (
            <Empty
              title="计划从一项小任务开始"
              description="把模糊的学习目标写成今天可以完成的一步。"
            />
          )}
          {pageCount > 1 && <div className="cloud-plan-pager" aria-label="学习任务分页">
            <button className="text-button" type="button" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>上一页</button>
            <label>第 <input key={currentPage} type="number" aria-label="学习任务页码" min={1} max={pageCount} defaultValue={currentPage}
              onBlur={(event) => {
                const target = Number(event.currentTarget.value);
                if (!Number.isInteger(target)) { event.currentTarget.value = String(currentPage); return; }
                const nextPage = Math.max(1, Math.min(pageCount, target));
                event.currentTarget.value = String(nextPage);
                setPage(nextPage);
              }}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} /> 页 / 共 {pageCount} 页</label>
            <button className="text-button" type="button" disabled={currentPage === pageCount} onClick={() => setPage(currentPage + 1)}>下一页</button>
          </div>}
        </section>
      </div>
    </>
  );
}
