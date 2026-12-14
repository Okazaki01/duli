import { Check, Download, RotateCcw } from "lucide-react";
import { subjects } from "../../shared/contracts";

import { Empty, Heading } from "../components/ui";
import { shortDate, useWorkspace } from "../workspace";
import LearningPortrait from '../components/LearningPortrait';
export default function Analytics() {
  const {
    state,
    questionId,
    subject,
    action,
    questions,
    attempts,
    first,
    exportData,
    metrics,
  } = useWorkspace();
  return (
    <>
      <Heading
        eyebrow="LEARNING INSIGHTS"
        title="学习统计"
        description="查看本机练习记录。示例题成绩仅供参考。"
        action={
          <button className="secondary" onClick={exportData}>
            <Download size={16} />
            导出记录
          </button>
        }
      />
      <LearningPortrait full/>
      <div className="metric-grid">
        {metrics.map((m) => (
          <div className="metric-card" key={m.label}>
            <div className="metric-label">
              {m.label}
              <m.icon size={17} />
            </div>
            <strong>
              {m.value}
              <small>{m.suffix}</small>
            </strong>
            <p>{m.note}</p>
          </div>
        ))}
      </div>
      <div className="two-column">
        <section className="panel">
          <div className="section-title">
            <h2>各科首次作答表现</h2>
            <span className="muted tiny">正确题数 / 首次作答题数</span>
          </div>
          {subjects.map((s) => {
            const values = [...first.values()].filter(
                (a) =>
                  state.questions.find((q) => q.id === a.questionId)
                    ?.subject === s.id,
              ),
              correct = values.filter((a) => a.correct).length;
            return (
              <div className="analytics-bar" key={s.id}>
                <div>
                  <span>{s.name}</span>
                  <strong>
                    {values.length
                      ? `${correct} / ${values.length}`
                      : "尚无记录"}
                  </strong>
                </div>
                <div className="progress-line">
                  <span
                    style={{
                      width: `${values.length ? (correct / values.length) * 100 : 0}%`,
                    }}
                  />
                </div>
              </div>
            );
          })}
          <p className="muted tiny">
            重复作答不改变首次正确率。掌握度需要不同题目和延迟测验支持。
          </p>
        </section>
        <section className="panel">
          <div className="section-title">
            <h2>最近练习</h2>
            <span className="muted tiny">最多显示 8 条</span>
          </div>
          {attempts.length ? (
            [...attempts]
              .reverse()
              .slice(0, 8)
              .map((a) => (
                <div className="history-row" key={a.id}>
                  <span
                    className={a.correct ? "history-icon good" : "history-icon"}
                  >
                    {a.correct ? <Check size={16} /> : <RotateCcw size={16} />}
                  </span>
                  <div>
                    <strong>
                      {
                        state.questions.find((q) => q.id === a.questionId)
                          ?.title
                      }
                    </strong>
                    <small>{shortDate(a.createdAt)}</small>
                  </div>
                  <span className="muted tiny">
                    {a.correct ? "答对" : "待复盘"}
                  </span>
                </div>
              ))
          ) : (
            <Empty
              title="记录会随着练习逐渐积累"
              description="完成第一道题后，这里会展示你的真实练习历史。"
            />
          )}
        </section>
      </div>
    </>
  );
}
