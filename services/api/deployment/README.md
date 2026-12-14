# 独砺账号服务 · Linux 发行准备

本目录提供账号服务的 Linux 构建入口、独立依赖锁和单实例试点 Compose。当前S5内部部署、恢复代次及实际验收见[0.38.0交付](../../../docs/product/duli-s5-closeout-0.38.0.md)。原Phase2的基础Compose与后续学习范围覆盖配置分别保留。

S6.1的账号角色、短时会话、审计与宿主恢复工具见[0.39.0交付](../../../docs/product/duli-cloud-governance-0.39.0.md)。`governance-admin.py`在Ubuntu宿主通过受控数据库管理身份运行，API运行角色只获得指定治理函数权限。首次真实管理员按明确已有账号初始化。

S6.2文字反馈及36迁移见[0.40.0交付](../../../docs/product/duli-cloud-feedback-0.40.0.md)。API每60秒执行有界到期清理，反馈读取同时校验在线正文期限。正文、历史加密恢复点与处理元数据分别管理。

S6.3设备状态投影见[0.41.0交付](../../../docs/product/duli-cloud-projection-0.41.0.md)。第37迁移增加正文范围版本、投影与来源高水位，第38迁移修复空交付分支，原历史保留。API保存账号本人确认的元数据报告，本机模块负责原始证据核对。

## 能力范围

- 账号、会话及学习数据使用现有 PostgreSQL 角色、RLS 和 API。`account-learning`范围开放账号Web的`/learn/`入口，基础`account-notes`范围继续限定账号与笔记。
- 账号任务、事件/通知、正式归档、受保护资料发钥和公共发布继续由源码中的固定冻结策略裁决。Linux 镜像缺少 Windows 原生执行助手也不会开启这些能力。
- 个人 Agent、Harness、大模型推理、OCR 和源码测试不在该控制服务镜像中。资产服务需要额外配置经过验证的私有 S3 兼容存储。
- `DISABLE_WORKER=1`关闭基础 outbox 消费。资产对账仍在 API 进程运行，需要独立确认数据库及对象操作的预期。依赖 outbox 的功能在启用消费并通过对应验证后才可纳入试点。

## 构建

使用 Node 24 和当前根工作区依赖构建上下文，目标目录必须是`work/tasks`下**尚不存在**的路径。Windows本地先构建`/learn/`静态界面，再按允许列表复制API、可信领域门面实际依赖、迁移及独立锁，生成SHA-256清单。Linux镜像编译API及隔离的学习领域门面，运行时复用已有领域规则。

仓库根`.dockerignore`与API专用忽略文件使用相同的允许列表，生成的`services/api/deployment/learn/`静态产物另有受控目录条目。其余源码采用精确文件条目，新增依赖缺项会停止构建。其他执行组件使用各自独立上下文，教材正文与私人索引由各自资料范围管理。实际发行输入及摘要以对应版本的manifest为准。

```powershell
node services/api/build-release.mjs work/tasks/<任务ID>/tmp/cloud-context
docker build -f work/tasks/<任务ID>/tmp/cloud-context/services/api/Dockerfile -t duli-account:<候选标签> work/tasks/<任务ID>/tmp/cloud-context
```

Dockerfile固定`node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c`，使用本目录`package-lock.json`安装并构建，运行阶段只包含Node运行时、生产依赖、编译结果、迁移、固定Worker文件和账号状态页。发行前以镜像摘要记录实际构建结果及可追溯源版本，再由授权流程决定镜像分发。

## 监听、代理与访问边界

`API_BIND_ADDRESS`默认`127.0.0.1`。容器以显式`0.0.0.0`监听，Compose在宿主上只发布`127.0.0.1:4317`，由实际核验过的HTTPS入口转发。IPv6监听仅在明确选择`::1`或`::`后启用，并需单独核验端口与防火墙。

默认不信任转发头。`API_TRUST_PROXY_ADDRESSES`只接受逗号分隔的具体IP，拒绝通配、CIDR和无效地址。部署在受控反代后，将**实际与API直连的反代IP**配置到`DULI_TRUSTED_PROXY_IPS`，并要求反代规范化`X-Forwarded-For`，例如以实际客户端地址覆盖外来头。反代与API之间的网络也必须受控。

在Docker端口转发中，API实际看到的宿主反代地址可能是桥接网关而非127.0.0.1。应在目标环境确认，再固定代理IP。把某个IP标记可信意味着该地址上的进程能代表客户端传入转发信息。账号登录限流使用请求IP和本实例内存，每个API实例各自计数。

`PUBLIC_ORIGIN`填写完整、准确的HTTPS源，例如`https://example.invalid`，包含非默认端口时也要一致。源校验和CSRF校验仍在服务端执行。需在真实反向代理与浏览器组合上验证Cookie、Origin、CSRF、客户端IP和代理转发链。

## 试点配置

`compose.account.yaml`定义API和它的持久对象卷。`compose.local-postgres.yaml`是可选的本机PostgreSQL 18覆盖文件。若使用已有托管PG，只使用账号服务文件。`compose.migrate.yaml`是独立迁移任务，连接内部数据库和受控出网网络，可用于经过授权的托管PG。三份文件使用同一Compose项目名，确保可访问同一内部网络。

资源初值为API 1.5 CPU/768MiB，PG 1 CPU/768MiB，迁移任务0.5 CPU/256MiB。API在正文解析前最多接纳2个上传分片，完成校验最多1个；超出时返回`503 UPLOAD_CAPACITY_BUSY`和`Retry-After`。连接中断后，如果存储操作仍在执行，对应槽位保持占用直到操作结束。队列和重试仍由客户端依据原操作状态处理。

准备独立的受限文件与参数：

- `DULI_ACCOUNT_IMAGE`填入已核验的账号镜像摘要。使用本机PG时，`DULI_PG_IMAGE`填入已核验的PostgreSQL 18摘要。
- `DULI_API_ENV_FILE`指向主机上的受限环境文件。模板列出三个不同职责的数据库URL与`OBJECT_ENCRYPTION_KEY`，后者是64位十六进制字符串，密钥及恢复材料独立保管。
- 迁移任务单独提供`DULI_MIGRATION_URL_FILE`，文件只包含具有迁移权限的PostgreSQL URL。容器内进程为UID 1000，需确保该任务能读取Compose secret文件。普通API试点配置解析不依赖此文件。
- 使用本机PG时单独提供`DULI_PG_PASSWORD_FILE`。Compose不公开PG端口。使用托管PG时，在TLS、CA、DNS、访问控制和费用核验后指定独立角色的连接URL。
- 配置文件和密钥不提交到仓库、不写入镜像、不复制到诊断日志。Docker管理员可读取容器环境，生产环境应限制其管理权限。

`api.env.example`与`compose.env.example`只含占位符，不能用于实际业务。Compose解析、目标服务器资源、端口和防火墙均需根据部署机器再次验证。

## 数据库引导与迁移

先在新数据库或经过隔离验证的数据库中，由数据库管理员建立`cpa_identity`、`cpa_app`、`cpa_worker`和`cpa_scheduler`四个互不相同的最小权限登录角色。可用数据库客户端的交互式密码设置，避免将明文密码放进终端历史或进程参数。具体授权由现有迁移SQL授予，不能将API角色设为超级用户。

迁移任务读取单独授权的URL文件，按文件名顺序执行现有SQL，在`public.schema_migrations`保存SHA-256，并使用PostgreSQL advisory lock。已应用文件摘要不一致时终止；每个新文件在独立事务内执行。程序启动不会自动迁移。

先准备并审核真实配置，再分别渲染和操作实际环境。例如本机PG试点使用账号Compose加本机PG覆盖文件；迁移任务使用单独的`compose.migrate.yaml`和`migrate` profile。托管PG连接需提供适当的TLS校验与CA，且不得从迁移日志输出完整URL。

## 存储、测试与回退

COS兼容需要真实隔离桶验证endpoint、签名、版本、服务端加密、分片、Range、取消、响应丢失与PG对象对账。`HeadBucket`成功仅验证基础可达。

部署前后记录已核验镜像摘要、Compose渲染结果、数据库版本和备份位置。API更新按维护窗口单实例顺序替换。数据库迁移与镜像回退需分别确认版本兼容，涉及数据恢复时先在隔离副本核对备份、对象版本、密钥和适用安全高水位。

开发机隔离 Linux 测试结果与未完成项见本轮工作区的 `work/tasks/duli-p6-closeout-20261108/evidence/cloud-summary.json`。这份说明不代表目标服务器、COS或生产恢复已经通过。

## S6.4 内部通知与初始管理员

0.42.0的内部发布为`s64-20261110-01`，已部署第39份通知迁移及第40份登录名迁移。通知端点为`GET /api/v1/notifications`和`PUT /api/v1/notifications/:id/read`，需要当前账号会话、账号绑定及恢复代次，写请求沿用CSRF校验。运行角色通过受控函数访问元数据，Nginx仅转发上述已登记路径。

`provision-admin.py`由明确授权的主机管理员使用。`--login-name`指定已批准的固定登录名，`--operation-id`指定可重用UUID，密码从标准输入读取。脚本只接受已识别的内部试点数据库容器，事务内创建账号、登录名映射及首次角色授权。已初始化环境使用既有`governance-admin.py`核对、恢复和撤销，按原操作编号区分重复与冲突。密码和凭据不能放入命令参数、日志或配置样例。

本轮指定管理员已经初始化，正常更新继续保留其账号和权限。镜像回退与数据恢复分别管理，数据库恢复沿用停用入口、校验备份及轮换恢复代次的流程。通知只保存90天事件元数据，阅读状态与批准、交付及本机执行分别记录。

本轮实际部署、加密恢复、运维结果和剩余范围见[0.42.0验收](../../../docs/product/duli-cloud-notifications-0.42.0.md)。
