# 独砺服务器管理面板

轻量宿主管理页面，仅监听 Ubuntu `127.0.0.1:19090`。Windows 通过已有 `duli` SSH 别名建立本机端口转发。页面提供宿主 CPU、内存、磁盘、负载，固定容器运行/健康状态与资源，以及五种固定日志和维护检查状态。超级账号验证码由面板临时生成，经内部 API 确认后才展示；平台账号密码不参与面板会话。

2026-11-14已完成SH-CORE-01内部部署和强制验证激活，现场结果见[0.44.0报告](../../../../docs/product/duli-admin-console-0.44.0.md)。本目录保存可复现部署素材，页面提供固定状态、日志和动态码配置。

## 服务器前置条件

- Python 3、sudo、systemd、Docker CLI，既有三个固定容器由 Compose 项目 `duli-control-nonprod` 管理。
- API监听 `/run/duli-admin-api/control.sock`，内部密钥位于 `/etc/duli-control-admin/api.key`。现场使用专用 `duli-control-ops` 组，socket目录为root拥有的2770，socket为0660，密钥为root拥有的0440，密钥父目录为0750。API通过Compose管理覆盖取得补充组与精确挂载，systemd面板通过SupplementaryGroups取得该组。密钥在服务器生成并受限保存。
- 管理连接使用 Windows 上现有的 `duli` SSH 别名；服务器的 SSH 登录用户需要已有非交互 sudo 权限，以运行一次性的 root `--bootstrap` 调用。`duli-admin` 自身的 sudo 权限只使用本目录六条固定采集命令。
- API 按约定提供 `/v1/status`、`/v1/issue` 和 `/v1/settings`。启用强制远程验证是部署方单独调用 `/v1/activate` 的操作，页面仅显示状态。

## 安装示例

以下示例假设当前目录为此目录，且已核对服务账户和 API socket/key 的权限。不要将 API 密钥填入命令或复制到此目录。

```sh
getent group duli-control-ops >/dev/null || sudo groupadd --system duli-control-ops
sudo useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin duli-admin
sudo usermod -a -G duli-control-ops duli-admin
sudo install -d -o root -g root -m 0755 /opt/duli-control-admin /usr/local/libexec
sudo install -o root -g root -m 0644 admin_console.py knowledge_signin.py index.html app.js style.css /opt/duli-control-admin/
sudo install -o root -g root -m 0755 duli-admin-helper /usr/local/libexec/duli-control-admin-helper
sudo visudo -c -f duli-control-admin.sudoers
sudo install -o root -g root -m 0440 duli-control-admin.sudoers /etc/sudoers.d/duli-control-admin
sudo install -o root -g root -m 0644 duli-control-admin.tmpfiles /etc/tmpfiles.d/duli-control-admin.conf
sudo install -o root -g root -m 0644 duli-control-admin.service /etc/systemd/system/duli-control-admin.service
sudo systemd-analyze verify /etc/systemd/system/duli-control-admin.service
sudo systemctl daemon-reload
sudo systemctl enable --now duli-control-admin.service
```

账户已存在时核实其身份、组和登录设置后跳过 `useradd`，不要覆盖既有账户。systemd 的 `RuntimeDirectory` 创建 `/run/duli-control-admin`，权限为 `0700`；tmpfiles 是同一目录的备选开机配置。root 启动 CLI 通过该目录中的专用 Unix socket 交给服务签发 60 秒一次性令牌。服务限制为 `MemoryMax=128M`、`CPUQuota=25%`；sudo 采集器也处于该服务的资源控制组。`NoNewPrivileges=no` 是为了让唯一受限的 sudo 采集器能够提权，源码和 helper 须保持 root 所有且不可由 `duli-admin` 写入。

采集器使用固定参数调用 Docker CLI、journalctl 和 `/proc`，核对容器名称与 Compose 项目/服务标签，不读取 Docker 环境变量、`.env` 或私钥。日志采集最多 150 行、64 KiB，进行常见密钥字段脱敏并作为文本显示；日志中其他非标准敏感内容仍应避免产生。

## Windows 使用

双击 `Open-DuliAdmin.cmd` 可打开面板，`Close-DuliAdmin.cmd` 关闭本入口记录的SSH连接。成品目录另提供中文名称的打开和关闭入口。两个PowerShell文件采用UTF-8 BOM，已使用Windows PowerShell 5.1核对解析。

在 Windows 上运行 `Open-DuliAdmin.ps1`；它使用系统 OpenSSH、随机本机端口和现有 `duli` 别名，后台建立 `127.0.0.1` 转发，再经 SSH 申请一次性令牌并打开本机浏览器。启动器解析 SSH 输出中最后一条 READY JSON，因此云厂商登录提示不会被当作令牌。令牌只经过内存及浏览器 URL 片段，页面立即清除片段并兑换 `HttpOnly; SameSite=Strict` 会话 cookie；会话绝对有效期 1 小时，退出后失效。

`Close-DuliAdmin.ps1` 仅停止本入口已记录且 PID、进程开始时间、程序路径及端口转发均匹配的 SSH 进程；无法核实归属的记录保留，进程不会被停止。`%LOCALAPPDATA%\DuliControlAdmin` 仅保存 PID、开始时间及端口，不保存令牌或验证码。关闭隧道并不等同于在网页退出：需要主动退出时先点击“退出面板”。

需要 PowerShell 启动示例时，可在脚本所在目录执行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Open-DuliAdmin.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Close-DuliAdmin.ps1
```

## 验证与限制

在本目录运行 `python -B -m unittest -v test_admin_console` 可执行纯合成用例；`node test_ui.mjs` 使用仓库 Playwright 与本机 Chrome，对合成数据实际操作浏览器。二者均不会访问真实服务器或凭据。系统部署后还必须由部署方核验 systemd 运行身份、真实 socket/key 权限、sudo 六条允许/其他拒绝、SSH 隧道与浏览器全流程，并单独核验平台登录；本地合成通过不代表真实部署已经通过。

验证码只存在服务内存及当前浏览器内存，服务重启会重新签发。平台回复不确定时，面板先查询原请求标识，必要时只重试完全相同的请求，未确认前不显示；间隔设置未确认时，使用相同间隔再次保存可重试原操作。账号登录处于 `RESERVED` 时显示“正在校验登录”，保留原码但不展示或重发；`LOCKED` 等待原码过期，未知状态暂停签发。平台 boot ID 或 generation 改变时清除内存并使所有面板会话失效。
