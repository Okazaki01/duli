import { useCallback, useState } from "react";
import { useAssistantSurface } from '../assistant/surface';
import { date, useWorkspace } from "../workspace";
import { AttemptPanel, unitLabel } from "./common";

export default function ReviewCore() {
  const w = useWorkspace(),
    core = w.state.learningCore!;
  const [mode, setMode] = useState<"queue" | "history">("queue"),
    [id, setId] = useState<string | null>(null);
  const items =
    mode === "queue"
      ? core.reviewQueue
      : [...core.attempts].sort((a, b) =>
          b.submittedAt.localeCompare(a.submittedAt),
        );
  // Keep the detail open if a saved self-assessment makes it leave the queue.
  const selected = core.attempts.find((a) => a.id === id);
  useAssistantSurface(useCallback(()=>selected?{title:selected.question.title,question:{id:selected.question.id,version:selected.question.version,attempt:selected.id}}:{},[selected]));
  function choose(next: string | null) {
    if (w.confirmNavigation()) setId(next);
  }
  function switchMode(next: "queue" | "history") {
    if (next !== mode && w.confirmNavigation()) {
      setMode(next);
      setId(null);
    }
  }
  return (
    <div className="lc-practice-layout">
      <aside className="panel lc-list">
        <h2>错题复习</h2>
        <div className="lc-segment">
          <button
            className={mode === "queue" ? "selected" : ""}
            onClick={() => switchMode("queue")}
          >
            待复习 {core.reviewQueue.length}
          </button>
          <button
            className={mode === "history" ? "selected" : ""}
            onClick={() => switchMode("history")}
          >
            全部记录 {core.attempts.length}
          </button>
        </div>
        <p className="lc-muted">
          根据每道题各版本的最近作答安排复习，日期可作为参考。
        </p>
        <div className="lc-question-list">
          {items.map((a) => (
            <button
              key={a.id}
              className={id === a.id ? "selected" : ""}
              onClick={() => choose(a.id)}
            >
              <span>
                {unitLabel(a.question.unit)} · {a.question.year} ·{" "}
                {a.question.version}
              </span>
              <strong>{a.question.title}</strong>
              <small>
                {mode === "queue"
                  ? `${a.nextReviewDate <= date() ? "到期" : "下次"} ${a.nextReviewDate}`
                  : new Date(a.submittedAt).toLocaleString("zh-CN")}{" "}
                · 客观 {a.objectiveScore}/{a.objectiveMax}
              </small>
            </button>
          ))}
          {!items.length && (
            <div className="lc-empty">
              {mode === "queue"
                ? "目前没有待复习的题目。"
                : "还没有作答记录。"}
              {!core.attempts.length && <button className="secondary" onClick={() => w.go("practice")}>去做练习</button>}
            </div>
          )}
        </div>
      </aside>
      <section className="panel lc-panel">
        {selected ? (
          <AttemptPanel key={selected.id} attempt={selected} />
        ) : (
          <div className="lc-empty">
            <h2>选择一条记录</h2>
            <p>{items.length ? "在左侧选择题目，查看答案并记录错因。" : "完成练习后，可以在这里查看答案并记录错因。"}</p>
          </div>
        )}
      </section>
    </div>
  );
}
