# 独砺 DULI 主应用（`apps/zhiheng`）

本目录为独砺 Windows 桌面客户端与本机 Web 学习界面的主源码（当前版本 `0.71.2`），包含：

- `client/`：React 19 前端界面（学习中心、AI 导师、神经元星图、WeKnora 知识库、DSH 工作台、资产与扩展、设置与维护）
- `server/`：Fastify 5 本机服务与 SQLite/DPAPI 数据层
- `desktop/`：Electron 45 主进程、可信更新、Python 课堂/核验桥接与打包脚本
- `shared/`：前后端共享类型与 Zod 契约
- `native/`：4 个 .NET 10 Windows 原生辅助工具

请从仓库根目录执行构建、启动与测试命令，详见根目录 [README.md](../../README.md) 与 [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)。
