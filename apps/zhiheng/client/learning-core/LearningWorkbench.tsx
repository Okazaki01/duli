import { useEffect, useState } from "react";
import {
  BookOpen,
  ChartNoAxesCombined,
  ClipboardCheck,
  Layers3,
  ListChecks,
  RotateCcw,
} from "lucide-react";
import { useWorkspace } from "../workspace";
import LegacyPractice from "../pages/Practice";
import LegacyReview from "../pages/Review";
import LegacyPlan from "../pages/Plan";
import LegacyAnalytics from "../pages/Analytics";
import TextbookReader from "./TextbookReader";
import PracticeCore from "./PracticeCore";
import ReviewCore from "./ReviewCore";
import PlanCore from "./PlanCore";
import ExamCore from "./ExamCore";
import StatisticsCore from "./StatisticsCore";
import "./core.css";
import "./learning-layout.css";

type View =
  "textbooks" | "practice" | "review" | "plan" | "exams" | "statistics";
const tabs: { id: View; label: string; icon: typeof BookOpen }[] = [
  { id: "textbooks", label: "教材阅读", icon: BookOpen },
  { id: "practice", label: "做题练习", icon: ClipboardCheck },
  { id: "review", label: "错题与复习", icon: RotateCcw },
  { id: "plan", label: "学习计划", icon: ListChecks },
  { id: "exams", label: "综合与模考", icon: Layers3 },
  { id: "statistics", label: "学习统计", icon: ChartNoAxesCombined },
];
export default function LearningWorkbench({
  initialView,
}: {
  initialView: Exclude<View, "exams">;
}) {
  const w = useWorkspace(),
    [view, setView] = useState<View>(initialView),
    [legacy, setLegacy] = useState(false);
  useEffect(() => {
    setView(initialView);
    setLegacy(false);
  }, [initialView]);
  useEffect(() => {
    const entry = w.practiceEntry;
    if (!entry) return;
    setView('practice');
    setLegacy(entry.kind === 'legacy');
    if (entry.kind === 'legacy') w.consumePracticeEntry(entry.requestId);
  }, [w.practiceEntry?.requestId]);
  function switchView(next: View) {
    if (next === view && !legacy) return;
    if (w.confirmNavigation()) {
      setView(next);
      setLegacy(false);
    }
  }
  function legacyMode() {
    if (w.confirmNavigation()) setLegacy(!legacy);
  }
  if (!w.state.learningCore)
    return (
      <section className="panel lc-panel">
        <h2>暂时无法打开学习内容</h2>
        <p>请重新加载。你的学习记录会保留。</p>
        <button className="secondary" onClick={() => void w.refresh()}>
          重新加载
        </button>
      </section>
    );
  const legacyAvailable = ["practice", "review", "plan", "statistics"].includes(
    view,
  );
  const activeTab = tabs.find(tab => tab.id === view)!;
  return (
    <div className="learning-core" data-learning-view={view}>
      <header className="lc-workspace-header">
        <div>
          <span>学习空间</span>
          <h1>{legacy ? `${activeTab.label} · 旧版记录` : activeTab.label}</h1>
        </div>
        <div className="lc-workspace-meta">
          <span>{w.state.profile.targetYear} 年目标</span>
          <span>{w.state.learningCore.year} 年教材</span>
        </div>
      </header>
      {w.state.learningCore.timingWarning && (
        <p role="alert" className="lc-error">
          {w.state.learningCore.timingWarning}
        </p>
      )}
      <div className="lc-nav-row">
        <div role="tablist" aria-label="学习核心功能" className="lc-tabs">
          {tabs.map((t) => (
            <button
              role="tab"
              aria-selected={view === t.id && !legacy}
              key={t.id}
              disabled={w.workspaceBusy}
              onClick={() => switchView(t.id)}
            >
              <t.icon size={15} />
              {t.label}
            </button>
          ))}
        </div>
        {legacyAvailable && (
          <button
            className="text-button lc-legacy"
            disabled={w.workspaceBusy}
            onClick={legacyMode}
          >
            {legacy ? `返回${activeTab.label}` : "查看旧版记录"}
          </button>
        )}
      </div>
      {legacy ? (
        view === "practice" ? (
          <LegacyPractice />
        ) : view === "review" ? (
          <LegacyReview />
        ) : view === "plan" ? (
          <LegacyPlan />
        ) : (
          <LegacyAnalytics />
        )
      ) : (
        <>
          {view === "textbooks" && <TextbookReader />}
          {view === "practice" && <PracticeCore />}
          {view === "review" && <ReviewCore />}
          {view === "plan" && <PlanCore />}
          {view === "exams" && <ExamCore />}
          {view === "statistics" && <StatisticsCore />}
        </>
      )}
    </div>
  );
}
