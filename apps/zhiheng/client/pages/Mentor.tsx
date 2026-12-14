import {
  ArrowUpRight,
  CheckCircle2,
  LoaderCircle,
  NotebookPen,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
} from "lucide-react";

import { Heading } from "../components/ui";
import { api, useWorkspace } from "../workspace";
export default function Mentor() {
  const {
    state,
    subject,
    mentor,
    setMentor,
    providerId,
    setProviderId,
    prompt,
    setPrompt,
    messages,
    thinking,
    abort,
    action,
    submit,
    ask,
  } = useWorkspace();
  return (
    <>
      <Heading
        eyebrow="AI STUDY COMPANION"
        title="自由问答"
        description="选择提问方式，输入问题并开始对话。回答请结合教材和法规核对。"
      />
      <div className="mentor-choices">
        {[
          {
            id: "concept",
            title: "概念导师",
            desc: "讲清原理，用例子连接知识",
          },
          {
            id: "socratic",
            title: "启发式导师",
            desc: "一步步提问，自己找到答案",
          },
          { id: "reviewer", title: "复盘导师", desc: "检查条件、方法与结论" },
        ].map((m) => (
          <button
            key={m.id}
            className={mentor === m.id ? "selected" : ""}
            onClick={() => setMentor(m.id as typeof mentor)}
          >
            <Sparkles size={19} />
            <div>
              <strong>{m.title}</strong>
              <small>{m.desc}</small>
            </div>
            {mentor === m.id && <CheckCircle2 size={17} />}
          </button>
        ))}
      </div>
      <section className="panel chat-panel">
        <div className="chat-top">
          <span>
            <span className="status-dot" />
            {providerId ? "外部模型连接" : "离线引导模式"}
          </span>
          <select
            aria-label="选择导师模型"
            value={providerId}
            onChange={(e) => setProviderId(e.target.value)}
          >
            <option value="">离线引导卡（非 AI 生成）</option>
            {state.providers
              .filter((p) => p.enabled)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} / {p.model}
                </option>
              ))}
          </select>
        </div>
        <div className="chat-messages">
          {!messages.length && (
            <div className="chat-welcome">
              <span className="mentor-icon">
                <Sparkles size={28} />
              </span>
              <h2>今天，哪个问题让你停住了？</h2>
              <p>
                {state.providers.length
                  ? "选好模型后，自由描述你的问题与思路。"
                  : "先体验引导卡，也可以到“AI 模型设置”添加自己的模型。"}
              </p>
              <div className="prompt-suggestions">
                {[
                  "如何拆解题干中的已知条件？",
                  "这道题应该从哪一步开始？",
                  "怎样做一次有效的错题复盘？",
                ].map((s) => (
                  <button key={s} onClick={() => setPrompt(s)}>
                    {s}
                    <ArrowUpRight size={14} />
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m, i) => (
            <div className={`message ${m.role}`} key={i}>
              {m.label && <span className="message-label">{m.label}</span>}
              <p>{m.text}</p>
              {m.role === "assistant" && (
                <button
                  className="text-button"
                  onClick={() =>
                    action(
                      () =>
                        api("/notes", "POST", {
                          title: "导师学习笔记",
                          content: m.text,
                          subject: "general",
                        }),
                      "已保存到个人笔记。",
                    )
                  }
                >
                  <NotebookPen size={14} />
                  保存为笔记
                </button>
              )}
            </div>
          ))}
          {thinking && (
            <div className="thinking">
              <LoaderCircle className="spin" size={17} />
              正在等待模型响应，最长约 45 秒…
            </div>
          )}
        </div>
        <form className="chat-compose" onSubmit={ask}>
          <textarea
            aria-label="你的学习问题"
            placeholder={
              providerId
                ? "输入问题；只发送本条内容，不自动附带私人笔记…"
                : "输入一个练习问题，体验离线引导卡…"
            }
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          {thinking ? (
            <button
              type="button"
              className="secondary"
              onClick={() => abort.current?.abort()}
            >
              <Square size={15} />
              停止
            </button>
          ) : (
            <button
              type="submit"
              className="primary"
              disabled={!prompt.trim()}
              aria-label="发送问题"
            >
              <Send size={18} />
            </button>
          )}
        </form>
        <div className="chat-footnote">
          <ShieldCheck size={13} />
          本页对话刷新后清空，可主动保存为笔记。外部调用仅发送当前问题及导师指令。
        </div>
      </section>
    </>
  );
}
