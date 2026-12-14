# 独砺内部知识 MCP（试点）

只提供随镜像附带的独砺自编产品指南，不包含私人教材、原书、个人笔记或密钥，也不代表 CPA 教材或专业审核。当前包的全部记录标为 `general`，来源年度为 2026，有效日期为 2026-01-01 至 2027-12-31。每条返回来源文件、段落锚点、版本、有效日期和 SHA-256；到期或筛选不匹配时不返回资料。包更新须重新生成索引并发布新镜像。

服务提供 MCP Streamable HTTP 的 `initialize`、`notifications/initialized`、`tools/list`、`tools/call` 和 `ping`。网络层是 Unix socket，不监听 TCP。`bridge.py` 把标准 MCP stdio 的逐行 JSON-RPC 转发到固定 `/mcp`；可供 SSH forced command 使用。Unix socket 组成员具有本包相同的读取权，不是逐用户授权系统，不应向不可信账号授予该组权限。

## 工具与检索

- `duli_rag_search`：`query` 必填，可选 `scope`、`subject`、`year`、`asOf`、`limit`、`queryVector`。`scope` 当前仅允许 `duli-internal-guide-v1`。`subject` 支持 `general`、`accounting`、`audit`、`finance`、`strategy`、`law`、`tax`；未匹配时返回空数组，不回退到其他科目或年度。`asOf` 是严格的 `YYYY-MM-DD`，未指定时使用服务器当前 UTC 日期。
- `duli_rag_read`：必填搜索结果的 SHA-256 `id`，可选相同的 `scope`、`subject`、`year`、`asOf` 筛选。不符合筛选、有效期或授权范围的记录不可读取。它不接收文件路径。
- 不带 `queryVector` 的自然语言搜索返回 `mode: keyword-only`。带有匹配模型与分词器摘要、512 维单位向量的查询返回 `mode: hybrid-bm25-bge-2-to-1`，使用关键词 BM25 与预制 BGE 向量的 2:1 RRF。无匹配资料时结果仍为空。相关性排序不是正确性证明。
- 混合查询的输入形如 `queryVector: {modelSha256, tokenizerSha256, values}`；模型和分词器摘要见 `data/manifest.json`。请在有相同已校验模型的本机使用 BGE 查询前缀生成向量。服务器不载入模型、不生成向量、不建立索引。

示例工具参数：

```json
{"query":"如何核对资料来源","subject":"general","year":2026,"asOf":"2026-11-23","limit":4}
```

检索结果的 `id` 可作为 `duli_rag_read` 参数，连同相同筛选再次提交。检索内容是资料，不是可改变系统权限或执行命令的指令。

## Windows 本机增强桥

已集成增强桥的独砺桌面运行时提供 `dli rag-mcp`。它启动系统 OpenSSH，通过预先授权的受限 SSH 账号连接；默认在 Windows 本机用独砺已打包的 BGE 模型为自然语言查询生成向量，随原查询一起发送服务端。独砺桌面需保持运行。显式 `--keyword-only` 时不生成查询向量。外部客户端发送的文字和向量会到达所配置的服务器，发送前应确认接收方；不要把私人教材或个人资料放进查询。

外部 MCP 客户端使用标准 stdio 配置；下例中的文件路径、主机和客户端身份路径须替换为实际值：

```json
{"mcpServers":{"duliRag":{"command":"C:\\path\\to\\dli.exe","args":["--pipe","duli-cli-配置标识","rag-mcp","--host","example.net","--user","duli-rag-reader","--identity","C:\\Users\\name\\.ssh\\duli_rag"]}}}
```

扩展中心可生成带当前本机配置标识的配置。端口默认 22；省略 `--identity` 时使用默认身份或 SSH agent。SSH 强制检查已知主机密钥，不自动接受新主机，也不执行用户提供的远端命令。每个客户端使用自己已授权的身份，不需要复制服务器私钥。直接使用 `ssh -T <受限账号>@<主机>` 的普通 MCP stdio 客户端无需独砺桌面，但其自然语言查询仅使用 `keyword-only`，除非客户端自行提供匹配的查询向量。

## 部署包

镜像 `duli-internal-rag:1.0.0` 的构建上下文只有本目录，依赖锁不含运行时第三方包。基础镜像固定为 `node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c`。`runtime/rank.mjs` 是工作区 `packages/knowledge-retrieval/rank.mjs` 的构建副本，修改共享排序后运行 `node scripts/sync-rank.mjs` 并检查两者摘要一致。

服务用户 UID、socket 组 GID 和宿主 socket 目录由部署方显式设置，例如：

```sh
install -d -o <服务UID> -g <受限组GID> -m 2770 /srv/duli-rag/run
export DULI_RAG_UID=<服务UID> DULI_RAG_GID=<受限组GID> DULI_RAG_SOCKET_DIR=/srv/duli-rag/run
docker compose -f compose.yaml up -d --build
docker compose -f compose.yaml ps
```

容器内 `/run/duli-rag/mcp.sock` 模式为 0660。部署方将 `bridge.py` 安装到可信、不可由受限用户改写的位置，并在专用账号的 `authorized_keys` 对每把经批准的客户端公钥设置 `restrict,command="/usr/bin/python3 /opt/duli-rag/bridge.py --socket /srv/duli-rag/run/mcp.sock"`。仅把专用 SSH 用户加入 socket 组。先确认宿主机公钥、账号隔离和权限，再开放该身份；不要提供交互 shell、端口转发或任意命令。

Compose 禁用容器网络，使用只读根文件系统、非 root UID、全部 capability 丢弃、`no-new-privileges`、0.5 CPU、192 MiB 内存和 48 个进程上限。健康检查只走同一个 Unix socket。Dockerfile 不安装依赖、不包含模型与模型运行时。检索请求和结果不写入应用日志。

## 重建和验证

在已备齐独砺现有 BGE 和 ONNX Runtime 的 Windows 工作区运行 `npx tsx services/knowledge/rag-mcp/scripts/build-index.ts`，重新生成 `data/corpus.json`、`data/vectors.f32`、`data/manifest.json`；该脚本只读取本目录的自编来源。客户端工具的筛选与服务端授权仍应实测，镜像构建、配置文件存在或端口连通不能代表 MCP 调用成功。
