import { CheckCircle2, ExternalLink } from "lucide-react";

import { Heading } from "../components/ui";
import { useWorkspace } from "../workspace";
export default function Roadmap() {
  const {} = useWorkspace();
  return (
    <>
      <Heading
        eyebrow="PRODUCT BLUEPRINT"
        title="从稳定基础，走向完整学习平台。"
        description="所有模块已进入产品蓝图；功能以真实交付状态展示。入口存在不等于功能完成。"
      />
      <div className="roadmap-grid">
        {[
          {
            n: "00",
            title: "本地学习闭环",
            status: "本轮已实现",
            desc: "学习首页、六科自编演示题、独立作答与解析、错题复习、手动计划、私人文本笔记、真实记录统计、四类模型协议适配。",
            active: true,
          },
          {
            n: "01",
            title: "账号与可信内容",
            status: "账号基础已合并",
            desc: "可选账号、设备会话、账号笔记和逐条副本交换已接入；官方大纲结构化、版权凭证、专业审核、正式题库、生产密钥管理和预算账本继续建设。",
          },
          {
            n: "02",
            title: "完整教学与考试",
            status: "已规划",
            desc: "六科正式内容、文档解析与带引用检索、自适应复习、全长模考、综合阶段案例、评分 rubric 与人工复核。",
          },
          {
            n: "03",
            title: "体验与长期扩展",
            status: "已规划",
            desc: "游戏化、语音、PWA、深度统计、内容后台、恢复和性能验收。当前固定范围为中国 CPA；其他考试体系须另行确定，不混用内容。",
          },
        ].map((r) => (
          <section
            className={`panel roadmap-card ${r.active ? "active" : ""}`}
            key={r.n}
          >
            <span className="roadmap-number">{r.n}</span>
            <span className="pill">{r.status}</span>
            <h2>{r.title}</h2>
            <p>{r.desc}</p>
          </section>
        ))}
      </div>
      <div className="two-column">
        <section className="panel">
          <h2>内容与考试依据</h2>
          <p className="muted">
            本轮只引用官方大纲作为结构设计依据，自编演示题并非官方真题或授权教材。
          </p>
          <a
            className="source-link"
            href="https://www.cicpa.org.cn/xxfb/tzgg/202603/t20260304_65840.html"
            target="_blank"
            rel="noreferrer"
          >
            中注协 2026 年考试大纲发布通知
            <ExternalLink size={16} />
          </a>
          <a
            className="source-link"
            href="https://www.cicpa.org.cn/xxfb/tzgg/202603/W020260304555799388364.pdf"
            target="_blank"
            rel="noreferrer"
          >
            综合阶段官方大纲
            <ExternalLink size={16} />
          </a>
          <p className="muted tiny">
            2027 年中国 CPA 大纲与考试日期未在本轮确认，界面不提供推测倒计时。
          </p>
        </section>
        <section className="panel">
          <h2>为扩展保留清晰边界</h2>
          <div className="boundary-list">
            {[
              "中国和美国内容包严格隔离",
              "题目版本与历史作答相互关联",
              "模型 Provider 与教学流程分开",
              "私人笔记不自动进入公共内容",
              "生产发布需完成独立验收",
            ].map((t) => (
              <p key={t}>
                <CheckCircle2 size={16} />
                {t}
              </p>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}
