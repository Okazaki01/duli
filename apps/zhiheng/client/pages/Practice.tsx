import {
  ArrowRight,
  Check,
  CheckCircle2,
  CircleHelp,
  LoaderCircle,
  NotebookPen,
  Search,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { subjects } from "../../shared/contracts";

import { Empty, Heading } from "../components/ui";
import { api, subjectName, useWorkspace } from "../workspace";
export default function Practice() {
  const {
    state,
    setSettings,
    subject,
    setSubject,
    search,
    setSearch,
    choice,
    setChoice,
    result,
    setResult,
    busy,
    attemptKey,
    mentor,
    setPrompt,
    go,
    selectQuestion,
    practice,
    action,
    filtered,
    activeQuestion,
    latest,
    submit,
  } = useWorkspace();
  return (
    <>
      <Heading
        eyebrow="PRACTICE STUDIO"
        title="做题练习"
        description="先做题，再查看答案和解析。错题会加入复习列表。"
      />
      <div className="toolbar">
        <div className="chips">
          <button
            className={subject === "all" ? "selected" : ""}
            onClick={() => setSubject("all")}
          >
            全部科目
          </button>
          {subjects.map((s) => (
            <button
              className={subject === s.id ? "selected" : ""}
              key={s.id}
              onClick={() => setSubject(s.id)}
            >
              {s.short}
            </button>
          ))}
        </div>
        <label className="search-field">
          <Search size={16} />
          <input
            aria-label="搜索题目"
            placeholder="搜索题目或知识点"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </div>
      {activeQuestion ? (
        <div className="practice-layout">
          <aside className="question-list panel">
            <div className="list-caption">
              演示训练 <span>{filtered.length} 题</span>
            </div>
            {filtered.map((q, i) => (
              <button
                className={q.id === activeQuestion.id ? "selected" : ""}
                key={q.id}
                onClick={() => selectQuestion(q)}
              >
                <span className="question-number">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <span>
                  {q.title}
                  <small>{subjectName(q.subject)}</small>
                </span>
                {latest.has(q.id) && (
                  <span
                    className={
                      latest.get(q.id)?.correct
                        ? "result-dot good"
                        : "result-dot"
                    }
                  />
                )}
              </button>
            ))}
          </aside>
          <section className="panel question-panel">
            <div className="question-meta">
              <span className="pill">
                {subjectName(activeQuestion.subject)}
              </span>
              <span>单选题</span>
              <span>{activeQuestion.difficulty}</span>
            </div>
            <h2>{activeQuestion.title}</h2>
            <p className="question-stem">{activeQuestion.stem}</p>
            <div className="answer-options">
              {activeQuestion.options.map((option, i) => (
                <button
                  key={i}
                  disabled={!!result || busy}
                  className={`answer-option ${choice === i ? "chosen" : ""} ${result && result.correctChoice === i ? "correct" : ""} ${result && choice === i && !result.attempt.correct ? "incorrect" : ""}`}
                  onClick={() => setChoice(i)}
                  aria-pressed={choice === i}
                >
                  <span className="option-letter">{"ABCD"[i]}</span>
                  <span>{option}</span>
                  {result && result.correctChoice === i && (
                    <CheckCircle2 size={20} />
                  )}
                </button>
              ))}
            </div>
            <div className="question-actions">
              {!result ? (
                <button
                  className="primary"
                  disabled={choice === null || busy}
                  onClick={submit}
                >
                  {busy ? (
                    <LoaderCircle className="spin" size={16} />
                  ) : (
                    <Check size={17} />
                  )}
                  提交答案
                </button>
              ) : (
                <>
                  <button
                    className="primary"
                    onClick={() => {
                      const index = filtered.indexOf(activeQuestion);
                      selectQuestion(filtered[(index + 1) % filtered.length]);
                    }}
                  >
                    下一道
                    <ArrowRight size={17} />
                  </button>
                  <button
                    className="secondary"
                    onClick={() => {
                      setChoice(null);
                      setResult(null);
                      attemptKey.current = crypto.randomUUID();
                    }}
                  >
                    再练一次
                  </button>
                </>
              )}
              <button
                className="text-button"
                onClick={() => {
                  setPrompt(`请帮我理解这道自编演示题：${activeQuestion.stem}`);
                  go("mentor");
                }}
              >
                <Sparkles size={16} />
                请导师引导
              </button>
            </div>
            {result && (
              <div
                className={`explanation ${result.attempt.correct ? "success" : ""}`}
              >
                <h3>
                  {result.attempt.correct ? (
                    <CheckCircle2 size={20} />
                  ) : (
                    <CircleHelp size={20} />
                  )}{" "}
                  {result.attempt.correct
                    ? "答对了，看看你的思路是否一致。"
                    : "找到原因，就是下一步的进步。"}
                </h3>
                <p>{result.explanation}</p>
                <small>
                  正确选项：{"ABCD"[result.correctChoice]} ·{" "}
                  {result.sourceLabel}
                </small>
                <button
                  className="text-button"
                  onClick={() =>
                    action(
                      () =>
                        api("/notes", "POST", {
                          title: activeQuestion.title + " · 复盘",
                          content: `题目：${activeQuestion.stem}\n\n参考解析：${result.explanation}\n\n我的复盘：`,
                          subject: activeQuestion.subject,
                        }),
                      "已保存到我的知识库。",
                    )
                  }
                >
                  <NotebookPen size={15} />
                  保存为复盘笔记
                </button>
              </div>
            )}
            <div className="source-footnote">
              <ShieldCheck size={14} />
              {activeQuestion.sourceLabel} · {activeQuestion.packVersion}
            </div>
          </section>
        </div>
      ) : (
        <Empty
          title={
            state.profile.stage === "comprehensive"
              ? "综合阶段案例正在规划中"
              : "没有找到匹配的演示题"
          }
          description={
            state.profile.stage === "comprehensive"
              ? "当前题集只覆盖专业阶段基础逻辑。可以在学习档案切回专业阶段体验。"
              : "试着切换科目或清空搜索。"
          }
        >
          <button
            className="secondary"
            onClick={() =>
              state.profile.stage === "comprehensive"
                ? setSettings(true)
                : setSearch("")
            }
          >
            {state.profile.stage === "comprehensive"
              ? "调整学习档案"
              : "清空搜索"}
          </button>
        </Empty>
      )}
    </>
  );
}
