import { ArrowRight } from "lucide-react";

import { Empty, Heading } from "../components/ui";
import { shortDate, subjectName, useWorkspace } from "../workspace";
export default function Review() {
  const { subject, practice, action, questions, latest, wrong } =
    useWorkspace();
  return (
    <>
      <Heading
        eyebrow="REVIEW & REFLECT"
        title="错题复习"
        description="这里显示最近一次答错的示例题。再次答对后，题目会移出待复习列表，历史记录仍会保留。"
        action={<span className="pill">{wrong.length} 道待巩固</span>}
      />
      {wrong.length ? (
        <div className="review-grid">
          {wrong.map((q) => (
            <section className="panel review-card" key={q.id}>
              <span className="pill warm">{subjectName(q.subject)}</span>
              <h2>{q.title}</h2>
              <p>{q.stem}</p>
              <div className="card-bottom">
                <span>{shortDate(latest.get(q.id)!.createdAt)}</span>
                <button className="primary" onClick={() => practice(q)}>
                  重新练习
                  <ArrowRight size={16} />
                </button>
              </div>
            </section>
          ))}
        </div>
      ) : (
        <Empty
          title="暂时没有待巩固的错题"
          description="先完成几道独立练习。这里会帮助你看见需要再次理解的地方。"
        >
          <button className="primary" onClick={() => practice(questions[0])}>
            开始练习
            <ArrowRight size={16} />
          </button>
        </Empty>
      )}
    </>
  );
}
