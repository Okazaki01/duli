# 独砺官网与统一反馈

本目录保存官网静态托管、匿名反馈提交服务、PostgreSQL 视图及 Caddy 网关配置（前端静态站点单独构建后发布到 `www/current`）。

## 用户看到的流程

- 官网首页和导航的「反馈」进入 `/feedback`。访客选择类别，填写正文，可选填联系方式，无需独砺账号。成功写入服务器后才显示回执编号。同一份草稿重试使用同一个 UUID。
- Windows 版「账号与设备」的「云端文字反馈」在本人预览、确认后向既有账号服务提交。本机「反馈与修复」里的草稿不自动外发。用户撤回后，后台不再显示正文；原有软件反馈的 90 天在线正文期限不变。
- 独砺后台登录后点「用户反馈」，用「全部来源」「官网」「独砺软件」筛选，按时间倒序分页。唯一网页登录入口是 [独砺后台](https://admin.duli-ai.cn/)。旧书签 `https://api.duli-ai.cn/admin/` 自动跳到新域名。旧域名仅保留 WeKnora 已配置的令牌交换和用户信息接口，不再提供后台页面或接收后台登录。

## 实际结构

香港 `/home/data/duli/deploy/website` 是载有 Compose、脚本及静态资源的独立项目。公网流量由现有 Caddy 接入。静态服务在 `127.0.0.1:18430`，反馈提交服务在 `127.0.0.1:18431`。官网只开放 `POST /api/website-feedback` 这一个业务接口。前端路由 `/feedback`、`/open-source` 可直接访问。

官网投稿持久化到香港既有 PostgreSQL 数据库 `cpa_platform` 的 `website_feedback.messages` 表。只有录入角色可以调用单条提交函数，不能读取表。后台只读视图 `website_feedback.inbox` 合并官网留言和软件已提交、未撤回、未到期的 `feedback.tickets` 文字。读取服务只监听本机 Unix socket，后台核对超级账号会话和 CSRF 后才读取；公网不存在反馈列表 API。管理员设置、用户会话和反馈正文不可作为网站静态资源发布。

## 运维

日常查看或启动官网服务：

```sh
cd /home/data/duli/deploy/website
sudo docker compose ps
sudo docker compose up -d --pull never
curl -fsS http://127.0.0.1:18430/feedback -o /dev/null
```

官网发布新版本时在网站仓库构建 `src/frontend/dist`，上传完整目录到 `www/<版本号或提交号>/`，然后原子替换 `www/current` 符号链接。带哈希的 JS 和 CSS 必须与同一版 index.html 一同发布。仅更新静态文件不必重启账号或知识库服务。回退只需将链接指回上一版。

首次部署用本目录 `provision.sh` 在目标机生成服务凭据并运行 `schema.sql`。此过程不读取网站仓库中的私人密钥。公网路由文件在 `/home/data/duli/deploy/account/routes/website.site`，变更后用账号 Compose 的 `edge` 验证并平滑重载 Caddy。恢复整库时要包含 `website_feedback` schema，以及原本保存软件反馈的 `feedback` schema。

## 本轮验证

测试用了合成投稿和临时普通账号，已清理。官网浏览器测试使用经 SSH 转发的香港源站，实测提交回执及重复请求。软件测试使用实际桌面账号和云反馈客户端模块，验证提交、后台读取到同一编号，以及撤回后不可见。管理员浏览器在现有公网入口登录，实际点击两个来源筛选并退出。这些检查与新域名的公网 DNS、TLS 验收分开记录。

2026 年 12 月 11 日公网验收：从 [官网反馈页](https://duli-ai.cn/feedback) 实际提交合成留言并收到编号，同一请求重试仍返回原编号；在新域名登录后台后，通过「官网」筛选按编号核对到原文。「独砺软件」来源也可读取。验收后仅删除这一条测试留言并退出登录。
两台 DNSPod 权威服务器都已返回 www 的新地址。Windows 公网实测 www 返回 308，并向主站保留原路径和查询参数。切换初期曾观察到递归 DNS 暂时缓存旧地址；状态记录见本次任务的 windows-public-routes.txt 和 admin-final-http.txt。
