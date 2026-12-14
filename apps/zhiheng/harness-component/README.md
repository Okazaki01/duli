# P4.2 / P4.3 DSH 受限运行组件

该目录构建独立 Linux 容器。组件使用 `@deepseek-ai/dsh-sdk-client@0.2.1-rc.5` 启动真实 `sdk-minimal` 运行时；主进程以 JSON Lines 与宿主通信，本机 loopback 上的 Messages 与 MCP 接口由组件持有。组件没有模型密钥、教材、宿主目录或 Docker socket。模型、资料工具的执行权和所有授权校验在宿主；组件不能自行访问外部服务或扩大工具权限。

`cordis.patch.yml` 禁用 shell、文件工具、工作目录工具、MCP resources、自动重试、标题和压缩，关闭 SDK 内部 thinking、会话日志上传和插件清单上传。插件只连接本机 MCP，`live` 接受 `session_info` 及宿主本轮授权后可选的 `draft_create`；`local-rehearsal` 接受 `session_info`、`knowledge_search`、`knowledge_read`。每次 Messages 请求的工具名和 schema 必须与启动输入一致；未知顶层字段、SDK 内部启用 thinking 和不一致的输出 token 上限均拒绝。`deepseek-official/deepseek-v4-flash` 只是 SDK 到本机 Messages 桥的路由，虚拟密钥只用于本机占位。宿主可以按用户真实供应商配置启用思考及真实 SSE，完整验证后将正文/工具响应交还 SDK；其思考记录与界面流不由该容器伪造。

## 构建与运行

依赖版本保存在本目录 `package-lock.json`；镜像构建使用 `npm ci --omit=dev --ignore-scripts`，固定基础镜像为 `node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c`。保留 DSH rc.5，MCP server/client 2.4.0、node2.1.2、Zod4.6.7 等安全修复依赖已单独锁定；覆盖版本组合须以当前实测为据。

```powershell
docker build --label cn.duli.component=p42 --tag duli-p42-component:local apps/zhiheng/harness-component
docker run -i --rm --name duli-p42-example --label cn.duli.component=p42 `
  --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges `
  --user=1000:1000 --memory=768m --memory-swap=768m --pids-limit=96 --cpus=1 `
  --tmpfs=/state:rw,noexec,nosuid,nodev,size=32m,mode=1777,uid=1000,gid=1000 `
  --tmpfs=/work:rw,noexec,nosuid,nodev,size=8m,mode=1777,uid=1000,gid=1000 `
  --tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777,uid=1000,gid=1000 `
  duli-p42-component:local
```

启动必须由受控宿主完成。宿主必须固定并核对上述参数，禁止额外挂载、注入密钥和 socket，并在停止或超时后强制终止容器。组件会检查 UID/GID、根挂载、可见挂载点、capabilities、no-new-privileges、网络接口、tmpfs 及 cgroup v2 限额；不满足时返回 `ISOLATION_CHECK_FAILED`。组件内检查不能替代宿主对 Docker 参数与挂载来源的核验。当前检查依赖 cgroup v2 与受支持的 Docker 标准挂载布局；不满足的环境直接拒绝。

## 协议

stdout 只包含 UTF-8 JSON Lines，每帧最多 128 KiB。宿主先发送一次 `start`（`v:1`、UUID `sessionId`、`mode`、最多 24000 字符（包含宿主裁减后的本会话历史）的 `prompt`、64–1200 `maxTokens`、工具的 `name`/`description`/JSON `inputSchema`），其后维持 `heartbeat` 并回复组件发出的 `request`。`ready` 中的 `configuredTools` 是传入的配置；随后每个真实 SDK 模型请求会进一步对照实际工具清单。`model` 请求的 payload 是 SDK 原始 Messages JSON，requestId 是规范化 payload 的 SHA-256；`tool` 请求含原 MCP 工具名及参数，requestId 是 UUID。宿主的 `response` 以相同 ID 匹配：model 成功数据是完整 Messages assistant message；tool 成功数据是只含文本块的 MCP CallToolResult。不能把 requestId 当成授权凭据。

父进程可发送 `stop`；stdin EOF、30 秒未收到 heartbeat 或运行超过 15 分钟均触发关闭。SDK 不提供 turn 内取消，组件使用 SDK 的 `close()` 关闭子进程；宿主还必须持有独立 watchdog，不能把单个请求超时当成总期限。组件不在 stderr 输出输入或凭据；SDK 自身状态仅写入容器临时文件系统，容器结束后不应保留。

## 限定验证

`work/tasks/duli-p42-harness-20261107/component/` 中的脚本使用原创模拟模型与工具响应，可分别验证 live 单工具和 rehearsal 三工具的 SDK→MCP 往返；这不是实际模型、用户教材、桌面集成或生产发布验收。
