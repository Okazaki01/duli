# Security & Privacy Policy

## 本地优先与数据隔离原则

独砺（DULI）在设计上遵循**本地优先（Local-First）**与最小权限原则：

1. **私人学习资料不出本机**：学习记录（`study.db`）、本机资产（`hub.db`）、神经元记忆库（`~/.duli/memory/`）和 WeKnora 私人知识库（`~/.duli/knowledge/weknora-private/`）默认仅保存在用户设备。
2. **凭据加密存储**：模型 API Key、私人订阅凭据与敏感会话均通过 Windows DPAPI（`vault.dpapi` / `chatgpt.dpapi`）或独立加密主密钥绑定当前系统用户。
3. **显式外发与幂等防重发**：所有调用外部模型或写入云端的操作遵循「预览 → 确认 → 幂等键 → 异常标 `UNKNOWN` 不自动重发」约束，防止静默外发或重复扣费。
4. **沙箱与进程隔离**：Electron 渲染进程禁用 Node 集成并启用 `contextIsolation` 与 `sandbox`；DSH 与源码校验容器默认无网络、只读根文件系统并移除 Linux Capabilities；云端 PostgreSQL 通过三连接池与行级安全（RLS）隔离用户数据。

## 报告安全漏洞

如发现潜在安全漏洞，请勿在公开 Issue 中披露利用细节。请通过 GitHub Security Advisory（Private vulnerability reporting）提交复现步骤、影响范围与建议修复方案。
