import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  Activity,
  BookOpen,
  Calculator,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  GitFork,
  Landmark,
  Scale,
  ShieldCheck,
  X,
} from "lucide-react";
import { useMotionEnabled } from "../motion";
import {
  gradeColors,
  gradeFor,
  type MasteryReport,
  type ChapterResult,
  type Grade,
  type SubjectResult,
} from "./mastery-data";
import {
  drawMasteryNetwork,
  measureMastery,
  type MasteryGeometry,
} from "./mastery-wires";

const icons = [BookOpen, ShieldCheck, Calculator, Landmark, Scale, GitFork];
const number = (value: number | null) =>
  value === null ? "未练" : `${Number(value.toFixed(1))}%`;
const color = (grade: SubjectResult["grade"]) =>
  grade ? gradeColors[grade] : "#b7c0ca";
const levels = (["SS", "S", "A", "B", "C", "D"] as const).map((grade) => ({
  grade,
  minimum: Array.from({ length: 101 }, (_, score) => score).find(
    (score) => gradeFor(score) === grade,
  )!,
}));

function GradeRules() {
  return (
    <details className="mastery-grade-rules">
      <summary>
        <CircleHelp size={14} />
        评级规则
        <ChevronDown size={13} />
      </summary>
      <div className="mastery-grade-rules-popover">
        <p>
          科目按已评分章节等权平均，综合按有评分记录的科目等权平均。题目取同版本最近一次已评分作答。主观题采用本人自评分，最新重做待自评时会另行标注。
        </p>
        <div className="mastery-grade-scales">
          {levels.map((level, index) => {
            const upper = index === 0 ? null : levels[index - 1].minimum;
            const range =
              upper === null
                ? `≥ ${level.minimum}%`
                : index === levels.length - 1
                  ? `< ${upper}%`
                  : `≥ ${level.minimum}%，< ${upper}%`;
            return (
              <span
                key={level.grade}
                style={
                  {
                    "--grade": gradeColors[level.grade as Grade],
                  } as CSSProperties
                }
              >
                <strong>{level.grade}</strong>
                <small>{range}</small>
              </span>
            );
          })}
        </div>
        <small>没有作答记录时显示“未练”。</small>
      </div>
    </details>
  );
}

function CountUp({
  value,
  suffix = "",
  decimal = false,
}: {
  value: number | null;
  suffix?: string;
  decimal?: boolean;
}) {
  const motion = useMotionEnabled();
  const [display, setDisplay] = useState(motion && value !== null ? 0 : value);
  useEffect(() => {
    if (!motion || value === null) {
      setDisplay(value);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, (now - start) / 380);
      setDisplay(value * (1 - Math.pow(1 - progress, 3)));
      if (progress < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [motion, value]);
  const text =
    display === null
      ? "未练"
      : decimal
        ? String(Number(display.toFixed(1)))
        : String(Math.round(display));
  return (
    <span
      aria-label={
        value === null
          ? "未练"
          : `${decimal ? Number(value.toFixed(1)) : value}${suffix}`
      }
    >
      <span aria-hidden="true">
        {text}
        {display !== null && suffix}
      </span>
    </span>
  );
}

function Projection({
  subject,
  onClose,
  onPractice,
}: {
  subject: SubjectResult;
  onClose: () => void;
  onPractice: () => void;
}) {
  const [filter, setFilter] = useState("all");
  const ref = useRef<HTMLElement>(null);
  const motion = useMotionEnabled();
  const [metricCount, setMetricCount] = useState(motion ? 0 : 4);
  const [chapterCount, setChapterCount] = useState(
    motion ? 0 : subject.chapters.length,
  );
  const timers = useRef<number[]>([]),
    started = useRef(false);
  function stopStream() {
    timers.current.forEach((timer) => clearTimeout(timer));
    timers.current = [];
  }
  useEffect(() => {
    if (!motion) {
      stopStream();
      started.current = true;
      setMetricCount(4);
      setChapterCount(subject.chapters.length);
      return;
    }
    if (started.current) return;
    started.current = true;
    for (let index = 1; index <= 4; index++)
      timers.current.push(
        window.setTimeout(() => setMetricCount(index), 140 + index * 190),
      );
    for (let index = 1; index <= subject.chapters.length; index++)
      timers.current.push(
        window.setTimeout(() => setChapterCount(index), 990 + index * 165),
      );
    return stopStream;
  }, [motion, subject.id, subject.chapters.length]);
  function selectChapter(id: string) {
    stopStream();
    setMetricCount(4);
    setChapterCount(subject.chapters.length);
    setFilter(id);
  }
  const chapters =
    filter === "all"
      ? subject.chapters
      : subject.chapters.filter((chapter) => chapter.id === filter);
  const answered = subject.chapters.reduce(
    (sum, chapter) => sum + chapter.answered,
    0,
  );
  const correct = subject.chapters.reduce(
    (sum, chapter) => sum + chapter.correct,
    0,
  );
  useEffect(() => {
    const originalScroll = window.scrollY;
    const timer = window.setTimeout(
      () => {
        const rect = ref.current?.getBoundingClientRect();
        if (
          Math.abs(window.scrollY - originalScroll) < 12 &&
          rect &&
          rect.bottom > window.innerHeight - 20
        )
          ref.current?.scrollIntoView({
            block: "nearest",
            behavior: motion ? "smooth" : "auto",
          });
      },
      motion ? 540 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [motion]);
  return (
    <section
      ref={ref}
      className="mastery-projection"
      data-projection={subject.id}
      aria-label={`${subject.name}学习档案`}
    >
      <div className="mastery-projection-binary" aria-hidden="true">
        {Array.from({ length: 8 }, (_, index) => (
          <span key={index} style={{ "--line": index } as CSSProperties}>
            01011010 10100101 11001010 01011100 10110010 01010110 11001010
            01011100 10110010 01010110 11001010 01011100 10110010 01010110
          </span>
        ))}
      </div>
      <div
        className="mastery-projection-content"
        style={{ "--grade": color(subject.grade) } as CSSProperties}
      >
        <header className="mastery-projection-heading">
          <div>
            <span className="mastery-projection-caption">
              <i />
              学习档案
            </span>
            <h3>
              {subject.name}
              <small>章节掌握</small>
            </h3>
          </div>
          <button
            type="button"
            className="mastery-close"
            onClick={onClose}
            aria-label="关闭学习档案"
          >
            <X size={16} />
          </button>
        </header>
        <div
          className="mastery-metrics"
          aria-label="科目数据"
          aria-busy={metricCount < 4}
        >
          <div>
            <span>已练章节平均</span>
            <strong className="mastery-metric-value">
              {metricCount >= 1 ? (
                <CountUp value={subject.average} suffix="%" decimal />
              ) : (
                <span className="mastery-await">—</span>
              )}
            </strong>
          </div>
          <div>
            <span>已练章节</span>
            <strong>
              {metricCount >= 2 ? (
                <>
                  <CountUp value={subject.attemptedChapters} />
                  <small> / {subject.chapters.length}</small>
                </>
              ) : (
                <span className="mastery-await">—</span>
              )}
            </strong>
          </div>
          <div>
            <span>已评分题数</span>
            <strong>
              {metricCount >= 3 ? (
                <>
                  <CountUp value={answered} />
                  <small> 题</small>
                </>
              ) : (
                <span className="mastery-await">—</span>
              )}
            </strong>
          </div>
          <div>
            <span>答对</span>
            <strong>
              {metricCount >= 4 ? (
                <>
                  <CountUp value={correct} />
                  <small> 题</small>
                </>
              ) : (
                <span className="mastery-await">—</span>
              )}
            </strong>
          </div>
        </div>
        <div className="mastery-projection-lower">
          <nav className="mastery-chapters" aria-label="选择章节">
            <div className="mastery-section-caption">
              <span>章节筛选</span>
              <small>{subject.chapters.length} 章</small>
            </div>
            <button
              type="button"
              data-chapter="all"
              aria-pressed={filter === "all"}
              onClick={() => selectChapter("all")}
            >
              <span>全部章节</span>
              <ChevronRight size={14} />
            </button>
            {subject.chapters.map((chapter) => (
              <button
                type="button"
                data-chapter={chapter.id}
                key={chapter.id}
                aria-pressed={filter === chapter.id}
                onClick={() => selectChapter(chapter.id)}
              >
                <span>{chapter.title}</span>
                {chapter.title === subject.currentChapter && (
                  <small>当前</small>
                )}
                {chapter.score === null && (
                  <small>{chapter.pending ? "待自评" : "未练"}</small>
                )}
              </button>
            ))}
          </nav>
          <div
            className="mastery-chapter-detail"
            tabIndex={0}
            role="region"
            aria-label="章节掌握明细"
            style={{ "--chapter-total": chapters.length } as CSSProperties}
          >
            <div className="mastery-section-caption">
              <span>{filter === "all" ? "全部章节" : chapters[0]?.title}</span>
              <small>
                {chapterCount < chapters.length ? "数据读取中" : "最近有效作答"}
              </small>
            </div>
            {chapters.slice(0, chapterCount).map((chapter, index) => (
              <ChapterRow
                key={chapter.id}
                chapter={chapter}
                index={index}
                single={filter !== "all"}
              />
            ))}
            {!chapters.length && (
              <p className="mastery-projection-foot">
                暂无可关联的章节。
                <button className="text-button" onClick={onPractice}>
                  去练习
                </button>
              </p>
            )}
          </div>
        </div>
        <p className="mastery-projection-foot">
          每章按最近一次已评分结果的正确率计算，主观题满分自评计为答对。未练章节不计入平均，待自评的重做单独标注。
          {subject.pending > 0 && ` 本科有 ${subject.pending} 题待自评。`}
        </p>
      </div>
    </section>
  );
}

function ChapterRow({
  chapter,
  index,
  single,
}: {
  chapter: ChapterResult;
  index: number;
  single: boolean;
}) {
  const pct =
    chapter.score === null ? 0 : Math.max(0, Math.min(100, chapter.score));
  return (
    <article
      className={`mastery-chapter-row ${chapter.score === null ? "is-unpractised" : ""}`}
      data-chapter-row={chapter.id}
      style={{ "--reveal-order": index, "--level": `${pct}%` } as CSSProperties}
    >
      <div className="mastery-chapter-top">
        <strong>{chapter.title}</strong>
        <span>
          {chapter.score === null && chapter.pending
            ? "待自评"
            : number(chapter.score)}
        </span>
      </div>
      <div className="mastery-chapter-track" aria-hidden="true">
        <i />
      </div>
      <div className="mastery-chapter-meta">
        {chapter.answered ? (
          <>
            <span>已评分 {chapter.answered} 题</span>
            <span>答对 {chapter.correct} 题</span>
            {single && (
              <span>答错 {chapter.answered - chapter.correct} 题</span>
            )}
          </>
        ) : (
          <span>
            {chapter.pending
              ? `已作答 ${chapter.pending} 题，等待自评`
              : "本章还没有作答记录"}
          </span>
        )}
        {chapter.answered > 0 && chapter.pending > 0 && (
          <span>待自评 {chapter.pending} 题</span>
        )}
      </div>
    </article>
  );
}

export default function MasteryDeck({
  report: masteryReport,
  onPractice,
}: {
  report: MasteryReport;
  onPractice: () => void;
}) {
  const [selection, setSelection] = useState<{
    id: string;
    sequence: number;
  } | null>(null);
  const [visible, setVisible] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "charging" | "flight" | "ready">(
    "idle",
  );
  const stage = useRef<HTMLDivElement>(null),
    core = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null);
  const nodes = useRef(new Map<string, HTMLButtonElement>()),
    geometry = useRef<MasteryGeometry | null>(null);
  const animation = useRef(0),
    serial = useRef(0),
    latestPhase = useRef(phase);
  const motion = useMotionEnabled();
  latestPhase.current = phase;

  const paint = useCallback(
    (selected: string | null, elapsed: number | null) => {
      if (canvas.current && geometry.current)
        drawMasteryNetwork(canvas.current, geometry.current, selected, elapsed);
    },
    [],
  );
  useLayoutEffect(() => {
    if (!stage.current || !core.current || !canvas.current) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (!stage.current || !core.current || !nodes.current.size) return;
      geometry.current = measureMastery(
        stage.current,
        core.current,
        nodes.current,
      );
      if (latestPhase.current === "idle" || latestPhase.current === "ready")
        paint(selection?.id ?? null, null);
    };
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    observer.observe(stage.current);
    observer.observe(core.current);
    nodes.current.forEach((node) => observer.observe(node));
    update();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [paint, selection?.id]);
  useEffect(() => {
    cancelAnimationFrame(animation.current);
    if (!selection) {
      setPhase("idle");
      paint(null, null);
      return;
    }
    if (!motion) {
      setVisible(selection.id);
      setPhase("ready");
      paint(selection.id, null);
      return;
    }
    let sent = false,
      moving = false;
    const start = performance.now();
    setPhase("charging");
    const tick = (now: number) => {
      const elapsed = now - start;
      paint(selection.id, elapsed);
      if (elapsed >= 170 && !moving) {
        moving = true;
        setPhase("flight");
      }
      if (elapsed >= 670 && !sent) {
        sent = true;
        setVisible(selection.id);
        setPhase("ready");
      }
      if (elapsed < 860) animation.current = requestAnimationFrame(tick);
      else {
        animation.current = 0;
        paint(selection.id, null);
      }
    };
    animation.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(animation.current);
      animation.current = 0;
    };
  }, [motion, paint, selection]);
  const subject = masteryReport.subjects.find((item) => item.id === visible);
  function open(id: string) {
    setVisible(null);
    setSelection({ id, sequence: ++serial.current });
  }
  const close = useCallback(() => {
    const trigger = selection ? nodes.current.get(selection.id) : undefined;
    setVisible(null);
    setSelection(null);
    requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
  }, [selection]);
  useEffect(() => {
    if (!visible) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [visible, close]);
  return (
    <section
      className="mastery-deck"
      aria-labelledby="mastery-heading"
      data-energizing={phase === "charging" || phase === "flight"}
    >
      <header className="mastery-heading">
        <div>
          <Activity size={16} />
          <h2 id="mastery-heading">学习表现</h2>
        </div>
        <div className="mastery-heading-tools">
          <span>{masteryReport.contentYear ? `${masteryReport.contentYear} 资料 · ` : ''}仅统计已练章节</span>
          {masteryReport.unassignedLegacy + masteryReport.unassignedCore >
            0 && (
            <details className="mastery-grade-rules mastery-omissions">
              <summary>
                <CircleHelp size={14} />
                {masteryReport.unassignedLegacy +
                  masteryReport.unassignedCore}{" "}
                题未纳入
                <ChevronDown size={13} />
              </summary>
              <div className="mastery-grade-rules-popover">
                {masteryReport.unassignedLegacy > 0 && (
                  <p>
                    {masteryReport.unassignedLegacy}{" "}
                    道早期练习无法唯一关联基础知识卡，暂未计入。
                  </p>
                )}
                {masteryReport.unassignedCore > 0 && (
                  <p>
                    {masteryReport.unassignedCore}{" "}
                    道题的章节或资料年度无法与当前教材目录对应，暂未计入。
                  </p>
                )}
              </div>
            </details>
          )}
          <GradeRules />
        </div>
      </header>
      <div className="mastery-stage" ref={stage}>
        <canvas
          className="mastery-wires"
          ref={canvas}
          aria-hidden="true"
          data-stage={phase}
        />
        <div className="mastery-core-wrap">
          <div className="mastery-core-label">六科综合评级</div>
          <div
            className="mastery-reactor"
            ref={core}
            data-core-phase={phase}
            style={{ "--grade": color(masteryReport.grade) } as CSSProperties}
          >
            <div
              className="mastery-reactor-halo"
              key={selection?.sequence ?? 0}
              aria-hidden="true"
            />
            <div className="mastery-reactor-frame" aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
            </div>
            <div className="mastery-reactor-center" data-grade={masteryReport.grade ?? "none"}>
              <strong>{masteryReport.grade ?? "待评"}</strong>
              <small>
                六科均值 {number(masteryReport.average)}
              </small>
            </div>
          </div>
          <span className="mastery-core-foot">按有评分科目等权计算</span>
        </div>
        <div className="mastery-nodes" aria-label="六科平均掌握程度">
          {masteryReport.subjects.map((item, index) => {
            const Icon = icons[index % icons.length];
            return (
              <button
                key={item.id}
                type="button"
                data-subject={item.id}
                data-index={index}
                data-grade={item.grade ?? "none"}
                data-requested={selection?.id === item.id}
                className="mastery-node"
                aria-expanded={visible === item.id}
                aria-controls={
                  visible === item.id ? "mastery-projection" : undefined
                }
                aria-label={`${item.name}，已评分章节平均 ${item.average === null && item.pending ? "待自评" : number(item.average)}，${item.currentLabel} ${item.currentChapter}`}
                onClick={() => open(item.id)}
                ref={(node) => {
                  if (node) nodes.current.set(item.id, node);
                  else nodes.current.delete(item.id);
                }}
                style={
                  {
                    "--grade": color(item.grade),
                    "--node-delay": `${index * 40}ms`,
                  } as CSSProperties
                }
              >
                <span className="mastery-node-insignia" aria-hidden="true">
                  <span>
                    <Icon size={19} strokeWidth={1.6} />
                  </span>
                </span>
                <span className="mastery-node-copy">
                  <span className="mastery-node-main">
                    <strong>{item.shortName}</strong>
                    <b>
                      {item.average === null && item.pending
                        ? "待自评"
                        : number(item.average)}
                    </b>
                  </span>
                  <span className="mastery-node-track" aria-hidden="true">
                    <i style={{ width: `${item.average ?? 0}%` }} />
                  </span>
                  <small>
                    {item.currentLabel} · {item.currentChapter}
                  </small>
                </span>
                <ChevronRight className="mastery-node-arrow" size={14} />
              </button>
            );
          })}
        </div>
      </div>
      <p className="mastery-a11y-status" aria-live="polite">
        {phase === "charging" || phase === "flight" ? "正在打开学习档案" : ""}
      </p>
      {subject && (
        <div
          id="mastery-projection"
          key={`${subject.id}/${selection?.sequence ?? 0}`}
        >
          <Projection
            subject={subject}
            onClose={close}
            onPractice={onPractice}
          />
        </div>
      )}
    </section>
  );
}
