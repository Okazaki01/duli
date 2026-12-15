# 独砺（DULI）技术架构说明

本文档面向参与开发或自托管部署的开发者，简要说明独砺 `0.76.0` 的模块划分、数据边界与关键运行机制。

## 1. Monorepo 结构

```text
.
├── apps/zhiheng/                # 独砺主应用（Electron 45 + React 19 + Fastify 5）
│   ├── client/                  # 前端工作区（深色石墨电路主题，含情景模拟、好友系统与重构后的 AI 工作台）
│   ├── server/                  # 本机 Fastify 服务（学习核心、AI 网关、DSH、知识库、同步等）
│   ├── desktop/                 # Electron 主进程、迁移、可信更新、Python 引擎与打包脚本
│   ├── shared/                  # 前后端共享类型、Zod 契约与纯规则计算
│   ├── native/                  # 4 个 .NET 10 原生助手（DliCli / ProgramUpdate / ProtectedRuntime / Writeback）
│   ├── harness-component/       # DSH 受控 Docker 容器镜像构建目录
│   ├── code-component/          # 源码安全编译与校验 Docker 容器目录
│   └── tests/                   # 100+ 主应用单元测试与模块回归
├── services/
│   ├── api/                     # 可选云端账号与同步服务（NestJS 12 + PostgreSQL 18）
│   │   ├── src/                 # 账号认证、学习同步、情景模拟、好友系统、治理、反馈、通知、公共库代理、Hub
│   │   ├── migrations/          # 47 份 SQL 迁移（含 RLS 与事务安全函数）
│   │   └── deployment/          # Docker Compose、Caddy/Nginx、admin-web、admin-console、public-site
│   ├── knowledge/               # WeKnora 公共库部署、BGE-M3 HTTP 嵌入服务、本机 Lite 适配器、RAG MCP
│   └── recovery-witness/        # 独立恢复见证者模块
├── packages/
│   ├── contracts/               # 桌面/Web 与云端 API 共享的纯 Zod 契约
│   ├── hub-contracts/           # 资产中心、任务中心与诊断纯类型契约
│   ├── hub-core/                # 本地与云端共享的分片上传/收尾纯逻辑
│   ├── knowledge-retrieval/     # BGE-M3 跨平台一致向量检索实现
│   ├── asset-inspection/        # 资产格式识别与安全检查
│   ├── scheduler/               # 任务调度与安全边界策略
│   ├── revocable/               # 可撤权受保护资料域核心
│   └── recovery-witness/        # 资产发布与恢复见证协议
├── data/evals/                  # 离线评测集（CPA 防编造基线、证据核验、Wiki 挑战集）
├── scripts/                     # 边界检查、本地运行时、索引构建与评测脚本
└── tests/                       # 集成测试、UI 端到端与桌面成品冒烟测试
```

## 2. 本机数据与目录布局

桌面客户端默认将用户数据拆分为两类目录，均不纳入代码仓库：

- **`%APPDATA%\ZhihengCPA\data`**（可通过 `CPA_DATA_DIR` 或 `--data-dir` 覆盖）：
  - `study.db`：Node 24 原生 `node:sqlite`（WAL 模式），存储学习记录、笔记、AI 加密会话等。
  - `vault.dpapi`：Windows DPAPI 保护的 32 字节主密钥。
  - `hub/hub.db` & `hub/objects/`：独立加密资产库（v1–v10 强校验迁移，严禁原地修改已有迁移 SQL）。
- **`%USERPROFILE%\.duli\`**：
  - `memory/`：神经元星图与自动学习记忆。
  - `knowledge/weknora-private/<accountHash>/`：按账号隔离的本机 WeKnora Lite 私人知识库。
  - `presets/`：Agent 工作台预设 JSON（默认含学习问答、题目拆解、错题复盘、资料与资产整理）。
  - `runtimes/` & `models/`：按需安装的本地引擎（WeKnora Lite、DeepTutor 1.7.4、Laya、BGE-M3）。

## 3. 核心工程不变量

1. **依赖边界守卫**：运行 `npm run check:boundaries` 强制校验前端不引入 Node/Electron/Server 能力、`packages/hub-*` 不引入具体框架，且 Hub 模块无循环依赖。
2. **外发与写操作幂等**：所有 AI 问答、课堂、Harness 与云同步写操作均绑定 `operationId`；若进程异常中断，状态标记为 `UNKNOWN` 且永不自动重发。
3. **云端最小权限与 RLS**：`services/api` 使用 `identity`、`app`、`worker` 三个独立 PG 连接池，按请求上下文设置 `app.user_id` 激活 PostgreSQL 行级安全；部分历史受限能力（如账号后台任务与受保护云发布）在代码层保持安全冻结。
4. **桌面与云 Web 同源**：`apps/zhiheng/client` 同时服务桌面端、本机 Web 与云端 `/learn/` 账号学习页；`services/api` 通过编译产物 `learning-domain.cjs` 复用同一套 CPA 学习领域引擎。

## 4. 验证命令

```bash
# 依赖边界与类型检查
npm run check:boundaries
npm run typecheck

# 主应用回归测试（apps/zhiheng/tests/*.test.ts）
npm run test:zhiheng

# 构建桌面主应用与云端 API
npm run build
```
