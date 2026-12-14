import { useEffect, useState } from "react";
import { ArrowRight, RefreshCw, ShieldCheck } from "lucide-react";
import type { ReviewModule, ReviewState } from "../../shared/review-center";
import { Heading } from "../components/ui";
import { api, useWorkspace, type Page } from "../workspace";
import "./governance.css";
import FounderPanel from "./FounderPanel";
import AiBudgetPanel from "../ai-tutor/AiBudgetPanel";

const moduleNames: Record<ReviewModule, string> = {
  workflows: "工作流", workforce: "任务", executions: "执行记录", sources: "来源观察",
  rules: "规则与候选", content: "内容工坊", planning: "工作流规划", models: "模型调用", budgets: "用量记录",
};
const time = (value?: string) => value && !Number.isNaN(Date.parse(value)) ? new Date(value).toLocaleString("zh-CN") : "—";

export default function GovernanceCenter() {
  const workspace = useWorkspace();
  const [review, setReview] = useState<ReviewState | null>(null);
  const [reviewError, setReviewError] = useState("");
  const [reviewLoading, setReviewLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const refresh = () => setReload(value => value + 1);

  useEffect(() => {
    let stopped = false, timer: number | undefined, controller: AbortController | undefined, polling = false, resume = false, hiddenAbort = false;
    const poll = async () => {
      if (stopped || document.hidden || polling) return;
      polling = true; hiddenAbort = false;
      controller = new AbortController();
      const current = controller;
      const timeout = window.setTimeout(() => current.abort(), 15000);
      try {
        const result = await api<ReviewState>("/review-center/state?attention=false&limit=1", "GET", undefined, current.signal);
        if (!stopped && !document.hidden && !hiddenAbort) { setReview(result); setReviewError(""); }
      } catch (error) {
        if (!stopped && !document.hidden && !hiddenAbort) setReviewError("审查状态读取失败。" + (error as Error).message);
      } finally {
        window.clearTimeout(timeout);
        if (!stopped && !document.hidden && !hiddenAbort) setReviewLoading(false);
      }
      polling = false;
      if (!stopped && !document.hidden) { timer = window.setTimeout(() => void poll(), resume ? 0 : 5000); resume = false; }
    };
    const visibility = () => {
      if (document.hidden) { window.clearTimeout(timer); hiddenAbort = true; controller?.abort(); }
      else if (polling) resume = true;
      else void poll();
    };
    void poll();
    document.addEventListener("visibilitychange", visibility);
    return () => { stopped = true; window.clearTimeout(timer); controller?.abort(); document.removeEventListener("visibilitychange", visibility); };
  }, [reload]);

  const gaps = review?.coverage.filter(value => !value.complete || value.gaps.length) ?? [];
  const workflowLinks = [
    { section: "review" as const, title: "检查与人工处理", description: "核对原对象、风险与操作结果" },
    { section: "content" as const, title: "内容工坊", description: "查看来源、草稿与导出" },
    { section: "rules" as const, title: "规则与候选", description: "管理规则和待核对候选" },
    { section: "sources" as const, title: "来源观察", description: "核对来源及其观察状态" },
  ];
  const pageLinks: { page: Page; title: string; description: string }[] = [
    { page: "plan", title: "学习计划", description: "安排学习与复习" },
    { page: "study", title: "教材与课程", description: "连接并阅读本机教材" },
    { page: "models", title: "AI 模型设置", description: "查看模型配置与用量" },
    { page: "local-tools", title: "本机资料授权", description: "管理短期资料读取授权" },
    { page: "developer-bridge", title: "反馈与修复", description: "管理只读诊断授权" },
  ];
  return <div className="governance-center">
    <Heading eyebrow="GOVERNANCE / LOCAL" title="权限与运行设置" description="先查看需要关注的事项，再进入对应模块核对与处理。" />
    <div className="gc-intro"><div className="gc-intro-icon"><ShieldCheck size={22} /></div><div><strong>你的工作状态，由你掌握</strong><p>此处汇总已有审查状态和常用入口；具体事项、授权与操作仍在各自模块中管理。</p></div><span className="gc-pill">本机工作区</span></div>

    <FounderPanel />
    <AiBudgetPanel />
    <section className="gc-panel" aria-labelledby="gc-overview-title">
      <div className="gc-section-heading"><div><span className="gc-kicker">01 / NEEDS ATTENTION</span><h2 id="gc-overview-title">现在需要关注什么</h2><p>统计来自审查中心的当前采集结果。</p></div><button type="button" className="gc-refresh" onClick={refresh}><RefreshCw size={14} />刷新状态</button></div>
      {reviewError && <div className="gc-error" role="alert">{reviewError} <button type="button" onClick={refresh}>重试</button></div>}
      {reviewLoading && !review ? <div className="gc-empty">正在读取审查状态…</div> : !review ? <div className="gc-empty">暂时无法取得审查状态。<button type="button" onClick={refresh}>重新加载</button></div> : <>
        <div className="gc-stats" aria-label="审查中心统计">{[["待处理", review.needsAction], ["风险", review.risk], ["运行中", review.running], ["未读", review.unread]].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>
        <div className={review.coverageComplete ? "gc-coverage" : "gc-warning"}>
          <strong>{review.coverageComplete ? "本次模块读取范围完整" : "存在读取覆盖缺口"}</strong><p>{review.notice}</p>
          {gaps.map(gap => <p key={gap.module}>{moduleNames[gap.module]}：{gap.gaps.length ? gap.gaps.map(item => item.message).join("；") : "读取不完整"}</p>)}
          <small>采集时间 {time(review.collectedAt)}；读取覆盖完整不代表所有事项已处理。</small>
        </div>
      </>}
      <button type="button" className="gc-link-button" onClick={() => workspace.openWorkflowSection("review")}>进入审查与接管 <ArrowRight size={15} /></button>
    </section>

    <section className="gc-panel" aria-labelledby="gc-entries-title">
      <div className="gc-section-heading"><div><span className="gc-kicker">02 / YOUR WORKSPACE</span><h2 id="gc-entries-title">进入原工作区</h2><p>选择对应入口，继续在原模块中管理。</p></div></div>
      <div className="gc-links">{workflowLinks.map(link => <button type="button" key={link.section} onClick={() => workspace.openWorkflowSection(link.section)}><span><strong>{link.title}</strong><small>{link.description}</small></span><ArrowRight size={16} /></button>)}{pageLinks.map(link => <button type="button" key={link.page} onClick={() => workspace.openGovernancePage(link.page)}><span><strong>{link.title}</strong><small>{link.description}</small></span><ArrowRight size={16} /></button>)}</div>
    </section>

  </div>;
}
