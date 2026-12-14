import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  PenLine,
  Send,
  Sparkles,
  Square,
} from "lucide-react";
import { useState } from "react";
import { subjects } from "../../shared/contracts";
import { api, date, subjectName, useWorkspace } from "../workspace";
import LearningPortrait from "../components/LearningPortrait";
import PlanBuilder from "../components/PlanBuilder";
import wuxiaMountain from "../assets/home-wuxia/wuxia-hero-mountain.png";
import wuxiaSword from "../assets/home-wuxia/wuxia-sword-blade.png";
import "./dashboard-wuxia.css";

function offsetDay(day: string, offset: number) {
  const value = new Date(day + "T12:00:00Z");
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function WuxiaSwordSVG() {
  return (
    <svg
      className="wuxia-sword-svg"
      viewBox="0 0 200 500"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="bladeg" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#e8e0d5" stopOpacity={0.2} />
          <stop offset="35%" stopColor="#f5f0e8" stopOpacity={0.7} />
          <stop offset="65%" stopColor="#f5f0e8" stopOpacity={0.7} />
          <stop offset="100%" stopColor="#d4c5b0" stopOpacity={0.3} />
        </linearGradient>
        <linearGradient id="guardg" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#9b7a57" stopOpacity={1} />
          <stop offset="50%" stopColor="#6d5239" stopOpacity={1} />
          <stop offset="100%" stopColor="#4a3527" stopOpacity={1} />
        </linearGradient>
        <filter id="swordglow">
          <feGaussianBlur stdDeviation="1.5" result="coloredBlur" />
          <feMerge>
            <feMergeNode in="coloredBlur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <ellipse cx="100" cy="150" rx="50" ry="140" fill="url(#bladeg)" opacity="0.35" />
      <path
        d="M 90 40 Q 92 120 95 280 Q 97 380 95 420 L 105 420 Q 107 380 105 280 Q 108 120 110 40 Z"
        fill="url(#bladeg)"
        filter="url(#swordglow)"
        className="duli-wuxia-blade-body"
      />
      <path
        d="M 95 45 Q 95 150 97 300 Q 97.5 400 95 415 L 96 415 Q 98.5 400 98 300 Q 100 150 100 45 Z"
        stroke="#f5f0e8"
        strokeWidth="0.6"
        fill="none"
        opacity="0.5"
        className="duli-wuxia-blade-edge"
      />
      <g className="wuxia-sword-guard">
        <ellipse
          cx="100"
          cy="425"
          rx="45"
          ry="16"
          fill="url(#guardg)"
          stroke="#3a2817"
          strokeWidth="1"
        />
        <path
          d="M 60 420 Q 55 425 60 432 Q 65 433 68 429"
          fill="#9b7a57"
          opacity="0.8"
        />
        <path
          d="M 140 420 Q 145 425 140 432 Q 135 433 132 429"
          fill="#9b7a57"
          opacity="0.8"
        />
        <circle cx="100" cy="425" r="4" fill="#c9a378" opacity="0.9" />
      </g>
      <g className="wuxia-sword-grip">
        <rect
          x="91"
          y="437"
          width="18"
          height="50"
          fill="#4a3527"
          stroke="#2a1810"
          strokeWidth="0.5"
        />
        {[442, 450, 458, 466, 474].map((y) => (
          <line
            key={y}
            x1="89"
            y1={y}
            x2="111"
            y2={y}
            stroke="#c9a378"
            strokeWidth="1"
            opacity="0.6"
          />
        ))}
      </g>
      <circle
        cx="100"
        cy="492"
        r="7"
        fill="#8b6f47"
        stroke="#3a2817"
        strokeWidth="1"
        className="wuxia-sword-pommel"
      />
    </svg>
  );
}

export default function Dashboard() {
  const workspace = useWorkspace();
  const { state } = workspace;
  const accountWeb = state.runtime?.mode === 'account-web';
  const core = state.learningCore;
  const hub = state.studyHub;
  const today = date();
  const [week, setWeek] = useState(today);
  const [selectedDay, setSelectedDay] = useState(today);
  const [railView, setRailView] = useState<"schedule" | "mentor" | "progress">(
    "schedule",
  );
  const days = Array.from({ length: 7 }, (_, index) => offsetDay(week, index));
  const tasks = state.tasks.filter((task) => task.dueDate === selectedDay);
  const selectedBook = state.profile.stage === 'professional'
    ? core?.catalog.books.find((book) =>
      state.profile.subjects.some((subject) => subject === book.id),
    ) ?? core?.catalog.books[0]
    : undefined;
  const nextChapter =
    selectedBook?.chapters.find(
      (chapter) =>
        !core?.reading.some(
          (record) =>
            record.chapterId === chapter.id &&
            record.sha256 === selectedBook.sha256 &&
            record.completed,
        ),
    ) ?? selectedBook?.chapters[0];
  const nextLesson =
    hub?.lessons.find((lesson) => lesson.id === hub.lastLessonId) ??
    hub?.lessons[0];
  const readChapters =
    core?.reading.filter(
      (record) =>
        record.completed &&
        core.catalog.books.some((book) => book.sha256 === record.sha256),
    ).length ?? 0;
  const totalChapters =
    core?.catalog.books.reduce(
      (total, book) => total + book.chapters.length,
      0,
    ) ?? 0;
  const lastAnswer = workspace.messages
    .filter(
      (message) => message.role === "assistant" || message.role === "error",
    )
    .at(-1);
  const enabledProviders = state.providers.filter(
    (provider) => provider.enabled,
  );

  function openCurrentReading() {
    if (selectedBook && nextChapter) {
      workspace.openTextbookReference({
        bookId: selectedBook.id,
        chapterId: nextChapter.id,
        page: nextChapter.startPage,
      });
    } else if (nextLesson) {
      void workspace.openLesson(nextLesson.id);
    }
  }

  return (
    <div className="study-desk">
      <header className="desk-heading">
        <div>
          <p>{state.profile.displayName}的个人学习空间</p>
          <h1>学习首页</h1>
        </div>
        <div className="desk-heading-actions">
          <span>
            {new Intl.DateTimeFormat("zh-CN", {
              month: "long",
              day: "numeric",
              weekday: "long",
              timeZone: "Asia/Shanghai",
            }).format(new Date())}
          </span>
          <button onClick={() => workspace.setSettings(true)}>
            <PenLine size={14} />
            调整学习目标
          </button>
        </div>
      </header>

      <div className="desk-layout">
        <div className="desk-main">
          <section className="reading-focus" aria-label="继续阅读">
            <img src={wuxiaMountain} alt="水墨山河画卷" className="reading-focus-mountain" />
            <div className="reading-focus-sword-layer">
              <img 
                src={wuxiaSword} 
                alt="悬空利剑" 
                className="reading-focus-sword-img"
              />
              <WuxiaSwordSVG />
            </div>
            <div className="reading-focus-mist" />
            <div className="reading-focus-copy">
              <span className="reading-focus-label">
                <BookOpen size={14} />
                {selectedBook?.title ?? "知识探索"}
                {core ? ` · ${core.year}教材` : ""}
              </span>
              <h2>
                {nextChapter?.title ?? nextLesson?.title ?? "准备你的学习内容"}
              </h2>
              <p>
                {nextChapter?.goals[0] ??
                  nextLesson?.summary ??
                  "打开科目书架，选择今天的学习起点。"}
              </p>
              <div className="reading-focus-meta">
                <Clock3 size={13} />
                {nextChapter
                  ? `约 ${nextChapter.estimatedMinutes} 分钟 · PDF ${nextChapter.startPage}–${nextChapter.endPage} 页`
                  : nextLesson
                    ? `约 ${nextLesson.minutes} 分钟`
                    : "选择一门科目开始"}
              </div>
              <button
                className="focus-start"
                disabled={!nextChapter && !nextLesson}
                onClick={openCurrentReading}
              >
                进入阅读
                <ArrowRight size={17} />
              </button>
            </div>
            <div className="focus-caption">
              <span>
                {state.profile.stage === "professional"
                  ? "专业阶段"
                  : "综合阶段"}
              </span>
              <span>目标 {state.profile.targetYear}</span>
            </div>
          </section>

          <div className="desk-ledger" aria-label="学习概况">
            <button onClick={() => workspace.go("study")}>
              <strong>
                {readChapters}
                <small>/ {totalChapters}</small>
              </strong>
              <span>已阅读章节</span>
              <ArrowUpRight size={14} />
            </button>
            <button onClick={() => workspace.go("review")}>
              <strong>{core?.statistics.dueReviews ?? 0}</strong>
              <span>到期复习</span>
              <ArrowUpRight size={14} />
            </button>
            <button onClick={() => workspace.go("library")}>
              <strong>{state.notes.length}</strong>
              <span>个人笔记</span>
              <ArrowUpRight size={14} />
            </button>
            <button onClick={() => workspace.practice()}>
              <PenLine size={17} />
              <span>开始今日练习</span>
              <ArrowRight size={15} />
            </button>
          </div>

          {state.runtime?.mode !== "account-web" &&
            state.p2 &&
            !state.p2.setup.completed && (
              <button
                className="desk-enrollment"
                onClick={() => workspace.setSettings(true)}
              >
                <span>完善备考档案，生成适合自己的阶段计划</span>
                <span>
                  开始建档
                  <ArrowRight size={14} />
                </span>
              </button>
            )}

          <section className="subject-shelf">
            <header>
              <div>
                <h2>科目书架</h2>
                <p>选择教材，回到你的章节路径</p>
              </div>
              <button onClick={() => workspace.go("study")}>
                全部教材
                <ArrowUpRight size={14} />
              </button>
            </header>
            <div className="subject-volumes">
              {subjects.map((subject) => {
                const book = core?.catalog.books.find(
                  (item) => item.id === subject.id,
                );
                const completed =
                  core?.reading.filter(
                    (record) =>
                      record.completed && record.sha256 === book?.sha256,
                  ).length ?? 0;
                return (
                  <button
                    className={`subject-volume volume-${subject.id}`}
                    key={subject.id}
                    aria-label={`打开${subject.name}教材`}
                    onClick={() => {
                      if (book)
                        workspace.openTextbookReference({ bookId: book.id });
                      else {
                        workspace.setSubject(subject.id);
                        workspace.go(accountWeb ? 'study' : 'learn');
                      }
                    }}
                  >
                    <span className="volume-binding" aria-hidden="true" />
                    <span className="volume-edition">
                      {core?.year ?? state.profile.targetYear} · CPA
                    </span>
                    <strong>{subject.name}</strong>
                    <span className="volume-progress">
                      {completed} / {book?.chapters.length ?? 0} 章
                      <ArrowUpRight size={13} />
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {!accountWeb && <section className="desk-next">
            <header>
              <h2>知识卡与复盘</h2>
              <button onClick={() => workspace.go("learn")}>
                打开知识地图
                <ArrowUpRight size={14} />
              </button>
            </header>
            <div>
              {hub?.recommendations.slice(0, 3).map((recommendation) => (
                <button
                  key={recommendation.id}
                  onClick={() =>
                    void workspace.openLesson(recommendation.lessonId)
                  }
                >
                  <span className="next-step-dot" />
                  <span>
                    <small>
                      {recommendation.kind === "review"
                        ? "优先复习"
                        : recommendation.kind === "practice"
                          ? "巩固练习"
                          : "基础知识卡"}
                    </small>
                    <strong>{recommendation.title}</strong>
                    <p>{recommendation.reason}</p>
                  </span>
                  <ArrowRight size={16} />
                </button>
              ))}
              {!hub?.recommendations.length && <p>当前阶段暂无知识卡推荐。</p>}
            </div>
          </section>}
        </div>

        <aside className="desk-rail" aria-label="学习辅助面板">
          <div
            className="desk-rail-tabs"
            role="tablist"
            aria-label="工作台侧栏"
          >
            {(
              [
                { id: "schedule", label: "日程" },
                { id: "mentor", label: "导师" },
                { id: "progress", label: "概况" },
              ] as const
            ).filter(tab => !accountWeb || tab.id !== 'mentor').map((tab) => (
              <button
                key={tab.id}
                id={`desk-tab-${tab.id}`}
                role="tab"
                aria-selected={railView === tab.id}
                aria-controls={`desk-panel-${tab.id}`}
                onClick={() => setRailView(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <section
            id="desk-panel-schedule"
            role="tabpanel"
            aria-labelledby="desk-tab-schedule"
            hidden={railView !== "schedule"}
          >
            <div className="desk-schedule-heading">
              <div>
                <small>学习日程</small>
                <h2>{selectedDay.slice(5).replace("-", "月")}日</h2>
              </div>
              <div>
                <button
                  aria-label="上一周"
                  onClick={() => setWeek(offsetDay(week, -7))}
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  aria-label="下一周"
                  onClick={() => setWeek(offsetDay(week, 7))}
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            </div>
            <div className="desk-week">
              {days.map((day) => (
                <button
                  key={day}
                  className={day === selectedDay ? "selected" : ""}
                  aria-label={`查看 ${day} 计划`}
                  onClick={() => setSelectedDay(day)}
                >
                  <small>
                    {new Intl.DateTimeFormat("zh-CN", {
                      weekday: "short",
                      timeZone: "Asia/Shanghai",
                    })
                      .format(new Date(day + "T12:00:00Z"))
                      .replace("周", "")}
                  </small>
                  <strong>{day.slice(-2)}</strong>
                  <i
                    className={
                      state.tasks.some((task) => task.dueDate === day)
                        ? "has-tasks"
                        : ""
                    }
                  />
                </button>
              ))}
            </div>
            <div className="desk-time-summary">
              <span>计划投入</span>
              <strong>
                {tasks.reduce((minutes, task) => minutes + task.minutes, 0)}
                <small> / {state.profile.dailyMinutes} 分钟</small>
              </strong>
            </div>
            <div className="desk-agenda">
              {tasks.length ? (
                tasks.map((task) => (
                  <article key={task.id} className={task.done ? "done" : ""}>
                    <button
                      className="agenda-check"
                      aria-label={`${task.done ? "取消完成" : "完成"} ${task.title}`}
                      onClick={() =>
                        void workspace.action(() =>
                          api("/tasks/" + task.id, "PATCH", {
                            done: !task.done,
                          }),
                        )
                      }
                    >
                      {task.done && <Check size={12} />}
                    </button>
                    <div>
                      <small>
                        {subjectName(task.subject)} · {task.minutes} 分钟
                      </small>
                      <strong>{task.title}</strong>
                    </div>
                  </article>
                ))
              ) : (
                <div className="agenda-empty">
                  <span />
                  <h3>今天还留有空白</h3>
                  <p>
                    给一个章节、一组练习
                    <br />
                    安排一段专注时间。
                  </p>
                  <button onClick={() => workspace.go("plan")}>
                    添加学习计划
                    <ArrowRight size={14} />
                  </button>
                </div>
              )}
            </div>
            <div className="desk-planner">
              <PlanBuilder compact />
              <button
                aria-label="查看全部学习计划"
                onClick={() => workspace.go("plan")}
              >
                <ArrowUpRight size={16} />
              </button>
            </div>
          </section>
          <section
            id="desk-panel-mentor"
            role="tabpanel"
            aria-labelledby="desk-tab-mentor"
            hidden={railView !== "mentor" || accountWeb}
          >
            <div className="desk-mentor-heading">
              <Sparkles size={23} />
              <h2>学习导师</h2>
              <button
                aria-label="打开完整导师工作台"
                onClick={() => workspace.go("mentor")}
              >
                <ArrowUpRight size={16} />
              </button>
            </div>
            <label className="desk-model-select">
              本次使用
              <select
                aria-label="首页导师模型"
                value={workspace.providerId}
                onChange={(event) =>
                  workspace.setProviderId(event.target.value)
                }
              >
                <option value="">离线引导卡</option>
                {enabledProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.name} · {provider.model}
                  </option>
                ))}
              </select>
            </label>
            <p className="desk-model-status">
              {workspace.providerId
                ? "发送后调用所选模型"
                : "离线引导 · 非 AI 生成"}
            </p>
            {lastAnswer ? (
              <div className="desk-mentor-answer" role="status">
                <small>{lastAnswer.label ?? "请求提示"}</small>
                <p>
                  {lastAnswer.text.slice(0, 400)}
                  {lastAnswer.text.length > 400 ? "…" : ""}
                </p>
                <button onClick={() => workspace.go("mentor")}>
                  查看完整对话
                  <ArrowRight size={13} />
                </button>
              </div>
            ) : (
              <div className="desk-mentor-prompts">
                {["帮我梳理今天的学习顺序", "怎样复盘一道错题？"].map(
                  (prompt) => (
                    <button
                      key={prompt}
                      onClick={() => workspace.setPrompt(prompt)}
                    >
                      {prompt}
                      <ArrowUpRight size={13} />
                    </button>
                  ),
                )}
              </div>
            )}
            <form onSubmit={workspace.ask} className="desk-mentor-compose">
              <textarea
                aria-label="首页学习问题"
                placeholder="写下你的问题…"
                value={workspace.prompt}
                onChange={(event) => workspace.setPrompt(event.target.value)}
                rows={5}
                maxLength={6000}
              />
              {workspace.thinking ? (
                <button
                  type="button"
                  aria-label="停止首页导师"
                  onClick={() => workspace.abort.current?.abort()}
                >
                  <Square size={15} />
                </button>
              ) : (
                <button
                  type="submit"
                  aria-label="发送首页学习问题"
                  disabled={!workspace.prompt.trim()}
                >
                  <Send size={16} />
                </button>
              )}
            </form>
          </section>
          <section
            id="desk-panel-progress"
            role="tabpanel"
            aria-labelledby="desk-tab-progress"
            hidden={railView !== "progress"}
          >
            <LearningPortrait />
            <div className="desk-progress-summary">
              <div>
                <span>基础卡完成</span>
                <strong>
                  {hub?.completedLessons ?? 0} / {hub?.totalLessons ?? 0}
                </strong>
              </div>
              <div>
                <span>累计作答</span>
                <strong>{workspace.attempts.length}</strong>
              </div>
              <button onClick={() => workspace.go("analytics")}>
                查看学习分析
                <ArrowUpRight size={14} />
              </button>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
