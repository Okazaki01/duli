import { useState } from "react";
import { useWorkspace } from "../workspace";
import { AttemptPanel, unitLabel } from "./common";

export default function StatisticsCore() {
  const w = useWorkspace(),
    core = w.state.learningCore!;
  const [id, setId] = useState<string | null>(null),
    selected = core.attempts.find((a) => a.id === id);
  const allChapters = core.catalog.books.reduce(
      (n, b) => n + b.chapters.length,
      0,
    ),
    completed = core.reading.filter(
      (r) =>
        r.completed &&
        core.catalog.books.some(
          (b) => b.id === r.bookId && b.sha256 === r.sha256,
        ),
    ).length;
  return (
    <div className="lc-statistics">
      <section className="panel lc-panel">
        <div className="lc-title">
          <div>
            <h2>学习统计</h2>
          </div>
          <button className="secondary" onClick={() => void w.exportData()}>
            导出学习备份
          </button>
        </div>
        <p>{core.statistics.notice === "按作答快照的科目、年度和内容版本重建；客观得分与主观参考自评分开。样本数量不代表掌握度或通过率。"
          ? "根据作答时的科目、年份和内容版本统计。客观题得分与主观题自评分开显示，结果仅供参考。"
          : core.statistics.notice}</p>
        <div className="lc-metrics">
          <div>
            <span>教材阅读</span>
            <strong>
              {completed} / {allChapters}
            </strong>
            <small>由你标记完成的章节</small>
          </div>
          <div>
            <span>累计作答</span>
            <strong>{core.attempts.length}</strong>
            <small>包含重复练习与演练</small>
          </div>
          <div>
            <span>到期复习</span>
            <strong>{core.statistics.dueReviews}</strong>
            <small>按每道题各版本的最近作答计算</small>
          </div>
        </div>
        <div className="lc-table-wrap">
          <table>
            <caption>按科目、年度与内容版本</caption>
            <thead>
              <tr>
                <th>科目</th>
                <th>年度 / 版本</th>
                <th>作答 / 不同题目</th>
                <th>客观得分</th>
                <th>主观参考自评</th>
                <th>教材阅读</th>
              </tr>
            </thead>
            <tbody>
              {core.statistics.byUnit.map((row) => (
                <tr key={`${row.unit}-${row.year}-${row.version}`}>
                  <td>{unitLabel(row.unit)}</td>
                  <td>
                    {row.year}
                    <br />
                    <small>{row.version}</small>
                  </td>
                  <td>
                    {row.attempts} / {row.uniqueQuestions}
                  </td>
                  <td>
                    {row.objectiveMax
                      ? `${row.objectiveScore} / ${row.objectiveMax}`
                      : "—"}
                  </td>
                  <td>
                    {row.referenceSelfScore === null
                      ? "—"
                      : row.referenceSelfScore}
                  </td>
                  <td>
                    {row.totalChapters
                      ? `${row.readChapters} / ${row.totalChapters}`
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="lc-muted">
          分数来自已做样本与用户自评，不表示掌握程度或通过率。学习备份不包含教材
          PDF 或全文。
        </p>
      </section>
      <section className="panel lc-panel">
        <h2>回看作答记录</h2>
        <p>选择一次作答，查看当时的题目、答案和解析。</p>
        <div className="lc-history-list">
          {[...core.attempts]
            .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
            .map((a) => (
              <button
                key={a.id}
                className={id === a.id ? "selected" : ""}
                onClick={() => {
                  if (w.confirmNavigation()) setId(a.id);
                }}
              >
                <strong>{a.question.title}</strong>
                <span>
                  {unitLabel(a.question.unit)} · {a.question.year} ·{" "}
                  {a.question.version} ·{" "}
                  {new Date(a.submittedAt).toLocaleString("zh-CN")}
                </span>
              </button>
            ))}
          {!core.attempts.length && <p>还没有作答记录。完成练习后，这里会显示学习情况。</p>}
        </div>
        {selected && <AttemptPanel key={selected.id} attempt={selected} />}
      </section>
    </div>
  );
}
