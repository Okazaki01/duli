# DULI控制平面维护工具

本目录供DULI-SH-CORE-01的账号、笔记非生产控制平面使用。Python helper检查三个Compose容器的健康和项目标签，验证服务器回环HTTPS的真实CA链、主机名、API健康与证书到期时间，读取内存、磁盘及最近一次已验证备份状态。

`--backup`经Docker将PostgreSQL自定义格式转储直接送入OpenSSL加密。临时文件、最终备份及元数据均保存在`/srv/duli/control/nonprod/backups/maintenance/`，由root管理。加密使用已有的服务器受限口令文件，口令值不进入命令参数、日志或应用。验证阶段解密流并运行`pg_restore --list`，通过后计算SHA-256、登记独立清单，再原子更新`latest.json`。有失败时保留加密的未完成文件和失败记录，最近成功备份仍可读取。

每日03:20使用上海时区开始备份，最多随机延后5分钟；服务因失败最多尝试3次，间隔10分钟。健康检查从启动后2分钟开始，每5分钟执行。两项任务使用共享文件锁，检查遇到运行中的备份会跳过本次执行，保留上一次状态时间；备份等待锁最多30秒。状态文件为`/var/lib/duli-maintenance/status.json`，失败记录保存在同目录的`failures/`和`last-backup-failure.json`。systemd journal记录脱敏结果，备份任务异常退出也会通过systemd状态参与下一次检查。

健康状态为`OK`、`WARNING`或`CRITICAL`。关键异常时检查服务退出码为1；告警状态仍返回0。证书不足30天、磁盘少于20GiB、可用内存少于512MiB或成功备份超过48小时触发告警。证书不足7天、磁盘少于10GiB、可用内存少于256MiB、备份超过72小时或关键组件不健康触发严重状态。备份生成时重新校验归档并计算SHA-256。5分钟检查根据已验证清单中的UTC时间、独立清单、文件类型和大小判断当前状态，以控制大备份的重复读取开销。完整哈希复验需要另行执行。

## 安装前提

- 使用Ubuntu的Python3标准库、OpenSSL、systemd和已安装的Docker CLI。数据库容器必须提供`pg_dump`与`pg_restore`。
- 系统已有root拥有且仅root可访问的`/srv/duli/control/nonprod/private/backup-passphrase`。工具使用现有口令进行加密和校验。
- 备份和状态目录必须为root拥有、权限0700的真实目录。程序拒绝符号链接目录、不安全口令文件及不安全锁文件。
- 将本目录文件上传到受控暂存目录后，由服务器管理员安装。如下命令中的`<暂存目录>`由实际部署记录指定。

```bash
sudo install -d -o root -g root -m 0755 /usr/local/lib/duli
sudo install -d -o root -g root -m 0700 /var/lib/duli-maintenance /srv/duli/control/nonprod/backups/maintenance
sudo install -o root -g root -m 0755 <暂存目录>/duli_control_maintenance.py /usr/local/lib/duli/duli_control_maintenance.py
sudo install -o root -g root -m 0644 <暂存目录>/duli-control-check.service /etc/systemd/system/duli-control-check.service
sudo install -o root -g root -m 0644 <暂存目录>/duli-control-check.timer /etc/systemd/system/duli-control-check.timer
sudo install -o root -g root -m 0644 <暂存目录>/duli-control-backup.service /etc/systemd/system/duli-control-backup.service
sudo install -o root -g root -m 0644 <暂存目录>/duli-control-backup.timer /etc/systemd/system/duli-control-backup.timer
sudo systemd-analyze verify /etc/systemd/system/duli-control-check.service /etc/systemd/system/duli-control-check.timer /etc/systemd/system/duli-control-backup.service /etc/systemd/system/duli-control-backup.timer
sudo systemctl daemon-reload
sudo systemctl start duli-control-backup.service
sudo systemctl start duli-control-check.service
sudo systemctl enable --now duli-control-check.timer duli-control-backup.timer
```

首次备份通过后再启动检查与定时器。安装和服务变更记录、镜像及受控网络验收由实际实施任务管理。

## 查看和处置

```bash
sudo cat /var/lib/duli-maintenance/status.json
sudo systemctl list-timers duli-control-check.timer duli-control-backup.timer
sudo systemctl status duli-control-check.service duli-control-backup.service
sudo journalctl -u duli-control-check.service -u duli-control-backup.service --since '24 hours ago'
```

按错误码核对容器、证书、空间、备份口令文件或归档目录；排除原因后可手动运行`sudo systemctl start duli-control-backup.service`并重查状态。失败期间产生的加密部分文件和失败记录由管理员核对后管理。当前未设置自动删除历史备份。

停止定时任务时使用`sudo systemctl disable --now duli-control-check.timer duli-control-backup.timer`，已保存备份和状态保留。必要时管理员使用独立恢复流程验证备份、数据库角色、应用数据与安全事实。

## 实际保证范围

`pg_restore --list`验证加密副本可解密并可读取归档目录。独立数据库恢复演练、主机丢失后的口令托管、异地副本和长期保留策略仍需单独验收。AES-256-CBC加密配合独立SHA-256记录用于兼容既有试点备份流程，SHA-256并不提供带密钥的完整性认证。

systemd限制作用于维护工具、Docker CLI与OpenSSL。`pg_dump`运行在现有数据库容器中，遵守该容器自己的资源限额。S8.4已接入证书自动续期、完整证书对发布、管理页面与Windows提醒，见[证书验收](../../../../docs/architecture/duli-sh-core-01/s84/README.md)。S8.5已增加腾讯云侧主机资源邮件和短信通知，见[容量与告警验收](../../../../docs/architecture/duli-sh-core-01/s85/README.md)。S8.6服务级采集器及云资源已准备，用户暂缓云联网，实际外部送达待接通，见[本轮记录](../../../../docs/architecture/duli-sh-core-01/s86/README.md)。
