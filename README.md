<div align="center">

# 独砺 DULI

**面向中国注册会计师（CPA）考生的 Windows 本地优先 AI 学习智能体**

*经年磨一剑，孤锋自成山。让每一次练习，都接得上下一次复习。*

[![Version](https://img.shields.io/badge/version-0.76.0-d9825b?style=flat-square)](https://github.com/Okazaki01/duli/releases/tag/v0.76.0)
[![License](https://img.shields.io/badge/license-Apache--2.0-5b9aa0?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20Desktop%20%7C%20Local%20Web-3b4252?style=flat-square)](#快速开始)
[![Node](https://img.shields.io/badge/node-24.x-4c8c4a?style=flat-square)](#环境要求)
[![Website](https://img.shields.io/badge/website-duli--ai.cn-c8a45d?style=flat-square)](https://duli-ai.cn)

</div>

---

## 一句话看懂独砺

备考中国 CPA（专业阶段六科 + 综合阶段试卷一/二）战线长、资料散、错题容易忘。
**独砺（DULI）** 把 **学习规划、刷题复盘、AI 导师课堂、私人知识库检索、学习记忆与 Agent 工作台** 收进同一个 Windows 桌面软件里——**私人资料与学习记录留在本机，模型和云端同步由你自主掌控。**

```text
看六科进度与原书  ──▶  做题、记错因、排复习  ──▶  向 AI 导师追问或从自己讲义找依据  ──▶  沉淀为可追溯的神经元记忆
```

---

## 核心能力一览

| 模块 | 解决什么问题 | 关键特性 |
| --- | --- | --- |
| **学习中心（六科 + 综合）** | 六门课齐头并进，不知道今天学哪章、上次错在哪 | 覆盖会计、审计、财管、经济法、税法、战略及综合卷一/二；六科进度与评级仪表盘、本地 PDF 原页阅读器、练习评分、错题复习、学习计划与笔记。 |
| **AI 导师与课堂** | 卡在考点没人可问，普通聊天不够系统 | 支持多教师自定义配置，内置受控本机 **DeepTutor 1.7.4** 导师课堂：按章节开课、续课、随堂检查、原文短引逐字核对，并支持旧题原口径/新版双口径对照。 |
| **知识库系统（双轨）** | 网上答案说法不一，想直接查自己的讲义并看到出处 | **我的知识库**：内嵌本机 **WeKnora Lite** + 本地 **BGE-M3** 1024 维向量，原件和索引只存本机，支持原生检索与引用问答。<br>**平台公共库**：独立只读检索入口，不与私人文件混用。 |
| **神经元星图（自动记忆）** | 问过和复盘过的重点过几周就忘了 | 自动记录已完成的问答与课堂回合，按 CPA 科目与章节归类，在沉浸星图中查看正文与关联依据，下次提问可按授权自动带入相关记忆。 |
| **AI 工作台（DSH & 工作流）** | 整理资料、拆分任务与资产加工需要多步协作 | 统一采用 **DeepSeek Harness (DSH)** 受控容器执行器，提供 4 套内置学习预设（**学习问答 / 题目拆解 / 错题复盘 / 资料与资产整理**）、24 项原生工具（含 6 项工作流工具、6 项本机资产与笔记工具及教材/错题/计划工具）、可视化多步工作流、内容工坊（含 PPTX 导出）与完整运行日志。 |
| **CPA 情景模拟 & 好友督学** | 综合案例缺乏实战沉浸感，独自备考缺少同伴节奏 | 内置多幕式 **CPA 实务情景模拟**（角色对话、决策分支、实时评分与复盘）及可选云端 **好友系统**（UID 检索、好友请求、学习动态与互助）。 |
| **考点 Wiki 与本地复核** | AI 整理的考点笔记需要核对是否忠于原文 | 将资料编译为结构化考点草稿，并可选调用离线 **Laya** 多语言模型在本机逐条标记复核提示，方便人工校对。 |
| **灵活的模型与工具接入** | 想用自己的 API，或让外部 Agent 受控读取学习资料 | 统一模型网关支持 OpenAI Chat / Responses 协议及 **ChatGPT 私人订阅授权**；扩展中心支持 Plugin / MCP / Skill 管理，并提供本机 **`dli` CLI**（按页码授权读取教材与生成本地查询向量）。 |

---

## 数据去哪了？（本地优先与隐私边界）

独砺默认**无需登录即可离线学习**。私人资料与云端服务边界清晰：

| 数据类型 | 保存位置 | 说明 |
| --- | --- | --- |
| 学习记录、练习、错题、计划、笔记 | 本机 `%APPDATA%\ZhihengCPA\data\study.db` | 本地 SQLite 存储，支持 v4 备份导出与合并恢复。 |
| 模型密钥、私人订阅凭据、敏感会话 | 本机 DPAPI 加密（`vault.dpapi` / `chatgpt.dpapi`） | 绑定当前 Windows 用户，绝不随学习备份导出，也不上传账号服务器。 |
| 私人教材、讲义、WeKnora 私人库、神经元记忆 | 本机 `%USERPROFILE%\.duli\` | 向量计算由本机 ONNX Runtime 执行；仅当你主动调用外部问答模型时，才会把当前提问与命中摘录发给所选模型供应商。 |
| 可选云端同步 / 平台公共库 | 自托管或官方账号服务（可选） | 仅在用户主动登录并确认同步时发生传输；云端 PostgreSQL 启用三连接池与行级安全（RLS）。 |

---

## 架构总览

```mermaid
flowchart LR
  subgraph Desktop["Windows 桌面端 / 本机 Web (apps/zhiheng)"]
    UI["React 19 深色电路风工作台<br/>34+ 功能页 · 9 个一级入口"]
    LocalAPI["Fastify 5 本机服务<br/>SQLite (study.db / hub.db) + DPAPI"]
    Native["4 个 .NET 10 原生助手<br/>dli / 更新 / 受保护查看 / 原件写回"]
    AI["本地引擎与沙箱<br/>DSH Docker · DeepTutor · Laya · WeKnora Lite · BGE-M3"]
    UI --> LocalAPI
    LocalAPI --> Native
    LocalAPI --> AI
  end

  subgraph Shared["共享纯契约 (packages/)"]
    Contracts["contracts · hub-contracts · hub-core · knowledge-retrieval"]
  end

  subgraph Cloud["可选自托管云端 (services/)"]
    AccountAPI["NestJS 12 账号与同步 API<br/>PostgreSQL 18 (47 份迁移 + RLS)"]
    PublicKB["WeKnora 公共知识库 + BGE-M3 嵌入服务"]
    Admin["管理后台 (admin-web + admin-console)"]
    Site["官网匿名反馈与网关配置 (public-site)"]
  end

  Desktop --> Shared
  Cloud --> Shared
  LocalAPI -. "可选登录 / 同步 / 公共库检索" .-> AccountAPI
  AccountAPI --> PublicKB
```

更详细的模块拆解、目录布局与工程不变量见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

### 仓库目录速览

| 目录 | 说明 |
| --- | --- |
| [`apps/zhiheng`](apps/zhiheng) | **主应用源码**：Electron 桌面壳、React 19 前端、Fastify 本机服务、4 个 .NET 原生工具与 DSH 容器配方 |
| [`services/api`](services/api) | **可选云端后端**：NestJS 12 账号/同步/情景模拟/好友/治理/反馈 API、47 份 PG 迁移，及 `deployment/` 全套部署与管理后台代码 |
| [`services/knowledge`](services/knowledge) | **知识库引擎**：WeKnora 公共库部署脚本、BGE-M3 本地 HTTP 嵌入服务、Windows WeKnora Lite 适配器、RAG MCP |
| [`packages`](packages) | **共享包**：前后端纯 Zod 契约、资产分片核心、BGE-M3 检索实现与安全边界模块 |
| [`data/evals`](data/evals) | **离线评测集**：CPA 防编造基线、证据核验集与考点 Wiki 挑战集 |
| [`scripts`](scripts) / [`tests`](tests) | 边界守卫、本地运行时启动、索引工具及 200+ 单元/集成/冒烟测试 |

---

## 快速开始

### 环境要求

- **必需**：**Node.js 24.x**（`>=24.0.0 <25`）与 `npm`
- **按需扩展**（仅在对应场景需要）：
  - **.NET 10 SDK**：编译 Windows 原生助手与打包 Electron 安装包
  - **Docker Desktop**：运行 DSH 容器工作台、代码校验沙箱或本地 PostgreSQL / WeKnora 公共库
  - **Python 3.10+**：按需安装本机 DeepTutor 导师课堂或 Laya 考点复核环境

### 1. 安装依赖

> 请始终在**仓库根目录**使用 `npm` 安装依赖（依赖锁以根目录 `package-lock.json` 为准）。

```bash
git clone https://github.com/Okazaki01/duli.git
cd duli
npm ci
```

### 2. 启动本机 Web 学习界面（最快体验）

```bash
npm run build:web
npm run start:web
```

启动后在浏览器打开 `http://127.0.0.1:4318` 即可直接使用（数据默认保存在 `%APPDATA%\ZhihengCPA\data`，可通过环境变量 `CPA_DATA_DIR` 指定隔离目录）。

### 3. 构建并运行 Windows 桌面端（Electron）

```bash
# 构建前端、桌面主进程与原生助手（需要 .NET 10 SDK）
npm run build:zhiheng

# 以开发模式启动 Electron 窗口
npm run desktop

# 打包 Windows 安装包（NSIS）与便携版（Portable）
npm run package:zhiheng
```

### 4. 运行测试与边界检查

```bash
# 检查前后端与共享包依赖边界
npm run check:boundaries

# 全仓 TypeScript 类型检查
npm run typecheck

# 运行主应用 100+ 项模块回归测试
npm run test:zhiheng
```

### 5. 可选：启动本地账号服务 / 自托管部署

- 本机开发联调账号服务（默认 `http://127.0.0.1:4317`，内置嵌入式 PostgreSQL）：
  ```bash
  npm run build:api
  npm run start:accounts
  ```
- 生产/自托管部署（Docker Compose、Caddy、PostgreSQL 迁移、WeKnora 公共库与管理后台）：参考 [`services/api/deployment/`](services/api/deployment) 与 [`services/knowledge/weknora/`](services/knowledge/weknora) 中的示例配置，部署前请按 `*.env.example` 准备你自己的域名、密钥与证书。
- 本地检索向量模型（`bge-small-zh-v1.5` / `bge-m3`）不包含在 Git 仓库中，可按需运行 `scripts/prepare-p3-embedding.mjs` 或 `scripts/install-knowledge-model.mjs` 获取。

---

## 技术栈与开源致谢

独砺基于众多优秀开源项目构建，完整组件名录与随包声明见 [`apps/zhiheng/THIRD_PARTY_NOTICES.txt`](apps/zhiheng/THIRD_PARTY_NOTICES.txt) 及官网 [开源说明](https://duli-ai.cn/open-source)：

- **智能体、课堂与检索**：[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (MIT) · [DeepTutor](https://github.com/HKUDS/DeepTutor) (Apache-2.0) · [WeKnora](https://github.com/Tencent/WeKnora) (MIT) · [BAAI BGE](https://huggingface.co/BAAI/bge-m3) (MIT) · [ONNX Runtime](https://github.com/microsoft/onnxruntime) (MIT) · [Laya](https://github.com/NandhaKishorM/laya) (Apache-2.0)
- **桌面、服务端与存储**：[Electron](https://www.electronjs.org/) · [React 19](https://react.dev/) · [Vite](https://vite.dev/) · [Fastify](https://fastify.dev/) · [NestJS](https://nestjs.com/) · [PDF.js](https://github.com/mozilla/pdf.js) · [SQLite](https://sqlite.org/) · [DuckDB](https://duckdb.org/) · [PostgreSQL](https://www.postgresql.org/) · [Caddy](https://caddyserver.com/)

---

## 开源范围说明

- 本仓库仅包含独砺软件源码、配置模板、脚本与离线评测集，**不包含**任何受版权保护的 CPA 官方教材/教辅 PDF、第三方商业题库、模型权重文件、打包产物或服务器真实密钥/数据。
- 项目当前处于持续演进的内测阶段，欢迎提交 Issue、建议或 PR；如发现安全问题请参阅 [SECURITY.md](SECURITY.md)。

## License

本项目采用 [Apache License 2.0](LICENSE) 开源许可证发布。第三方依赖组件适用各自原有的开源许可条款。
