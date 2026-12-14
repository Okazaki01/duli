# 独砺本机 WeKnora Lite 适配

`launch.mjs` 只供独砺的受信任服务进程在确认账号和角色后调用。不要把本模块的返回对象、上游访问令牌或模型桥密钥交给网页；网页代理必须覆盖浏览器提交的 `Authorization` 头。

```js
import { launchPrivateRuntime } from './launch.mjs';

const runtime = await launchPrivateRuntime({
  directory: accountSpecificAbsoluteDirectory,
  runtimeDirectory: packagedRuntimeDirectory,
  userId: accountIdentityIncludingOrigin,
  displayName: accountDisplayName,
  role: isPlatformOwner ? 'owner' : 'contributor',
  modelBridge: {
    baseUrl: 'http://127.0.0.1:12345/v1',
    apiKey: temporaryBridgeToken,
    embeddingModel: 'duli-bge-m3',
    // chatModel: 'duli-private-chat', // 仅在用户选择了可用对话模型时提供
  },
});

// runtime.origin 是 http://127.0.0.1:<动态端口>。
// 使用时读取 runtime.accessToken；它不是给 renderer 的数据。
// 令牌有效期 24 小时，长会话可 await runtime.refreshAccessToken()。
await runtime.close();
```

`directory` 必须根据账号服务来源和账号唯一标识分开，不能共用或指向旧个人资料库。适配器在目录内记录身份摘要；不匹配时拒绝打开。SQLite、原件及密钥资料分别位于 `weknora.db`、`files/`、`runtime-keys.dpapi`；Windows DPAPI 将加密密钥绑定到当前 Windows 用户。移动或恢复到其他 Windows 用户时，需要专门的密钥恢复方案，不应丢弃该文件后重建同名数据库。

服务只能由启动器通过 stdin 引导，并强制监听 `127.0.0.1`。HTTP 注册和邀请注册固定关闭；本机私有服务账号保有独立 owner 成员资格，已验证的独砺账号按传入角色成为 contributor 或 owner，不获得全局 SystemAdmin 权限。JWT 存储为摘要，同一秒内签发的令牌也各不相同。父进程退出时子进程从 stdin 读到 EOF 并关闭。

运行目录需要包含 `WeKnora-lite.exe`、`duckdb.dll`、分词字典 `jieba/`、官方前端 `web/`、`config/`、`migrations/sqlite/`、`LICENSE`、`THIRD_PARTY_NOTICES.md` 和 `licenses/`。默认目录是 `%USERPROFILE%\.duli\runtimes\weknora-lite-0.9.0`；打包应用应显式传入其资源目录。Redis、PostgreSQL 和网络访问不是启动前置。此构建没有内置独立 docreader 或 OCR 组件，具体文档解析能力需要另行验证。

模型桥只接受明确端口的 `http://127.0.0.1` 地址。创建的嵌入和聊天模型拥有稳定 ID；重启时更新桥端口与临时密钥，未提供的模型会停用并清除其旧桥地址。嵌入维度为 1024。仅允许本机文件存储和本机简单格式解析，服务端拒绝把原文件发送给云解析器；调用用户选择的模型时，发送内容由独砺模型桥的授权与路由控制。

本机智能体未指定重排模型时沿用实际检索顺序；指定了重排模型则仍由引擎验证并使用。内置智能推理未绑定聊天模型时，仅使用工作区明确设置的默认聊天模型；用户显式为智能体指定的模型仍受原有有效性校验。

构建以 Tencent/WeKnora `f17ee8a8da901bd658a4cb25f40b5fd41adbfdd7` 为基线，`prepare-source.mjs` 将本目录的私有引导和受限回环桥接改动应用到该固定源码。`Dockerfile.build` 使用 Go 1.26、MinGW、sqlite_fts5 和动态链接的 DuckDB 1.5.2 构建 Windows 版本；构建目录所需 `duckdb.lib` 来自官方 `libduckdb-windows-amd64.zip`，该压缩包 SHA-256 为 `c60bd7deb0ef6c2d5c12a9765b93ed930c34b984d4db79104a8c2955bc57017d`。打包时保留官方 `licenses/` 和 `licenses/sources/modules.tsv` 中校验值匹配的源码包。
