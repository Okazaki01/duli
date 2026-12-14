import {readFile, writeFile, cp, stat} from 'node:fs/promises';
import {createHash,createPublicKey,verify} from 'node:crypto';
import {createReadStream,existsSync} from 'node:fs';
import {dirname, resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import YAML from 'yaml';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const metadata = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'));
const config = YAML.parse(await readFile(join(appRoot, 'electron-builder.yml'), 'utf8'));
const releaseRoot = resolve(appRoot, config.directories.output);
const version = metadata.version;
const files = [`Duli-${version}-Setup.exe`, `Duli-${version}-Portable.exe`, '校验安装包.ps1', '校验安装包.cmd', '使用说明.txt', 'THIRD_PARTY_NOTICES.txt', 'program-trust.json'];
await cp(join(appRoot, 'desktop/verify-release.ps1'), join(releaseRoot, '校验安装包.ps1'));
await cp(join(appRoot,'desktop/program-trust.json'),join(releaseRoot,'program-trust.json'));
await cp(join(appRoot, 'THIRD_PARTY_NOTICES.txt'), join(releaseRoot, 'THIRD_PARTY_NOTICES.txt'));
await writeFile(join(releaseRoot, '校验安装包.cmd'), '@echo off\r\nchcp 65001 >nul\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0校验安装包.ps1"\r\nset "DULI_VERIFY_EXIT=%ERRORLEVEL%"\r\npause\r\nexit /b %DULI_VERIFY_EXIT%\r\n', 'utf8');
await writeFile(join(releaseRoot, '使用说明.txt'), '\ufeff' + [
  `独砺 ${version} · 本机内测发行`, '',
  `安装使用 Duli-${version}-Setup.exe，便携使用 Duli-${version}-Portable.exe。`,
  '先退出正在运行的独砺，再安装或打开新版。',
  '双击“校验安装包.cmd”可核对发行目录文件大小及 SHA-256。',
  '程序与清单请从你确认的来源一并取得。此内测包尚待 Windows 发布者签名。', '',
  '进入“帮助与维护 → 版本与支持”查看版本、备份和更新步骤。',
  '程序更新中可选择签名更新清单，再选择对应安装包，核对后退出并安装。',
  '首次安装使用你确认来源的安装程序，后续签名更新由程序内置发行公钥核对。',
  '更新前先导出学习备份，保存编辑，再安装到原位置。',
  '卸载保留当前 Windows 用户的学习资料。',
  '学习备份包含已支持的学习记录、计划和笔记。',
  '模型密钥、私人 AI 对话、插件配置和原文件需要单独保管。',
  '回退前请阅读该版本的兼容范围，并保存当前资料副本。', '',
  '模型连接中的“连接 OpenAI”使用官方地址和 Responses。输入自己的 API 密钥后获取可用模型，选择要添加的 GPT。',
  '知识库系统 → 我的知识库：登录独砺后在本机 WeKnora 导入资料。同一台电脑按独砺账号分开保存。在 WeKnora 内点「新对话」即可使用自己配置的问答模型，资料摘录随提问发给所选模型。私人资料不随普通学习备份导出。',
  '知识库系统 → 平台公共库：平台启用服务并发布资料后，可用独砺账号搜索公开摘录。私人检索与公共检索分别进行。',
  '账号与设置 → AI 模型设置 → 私人订阅：点击 Continue with ChatGPT，在系统浏览器授权自己的套餐，返回后可选模型并测试。API 连接使用独立凭据。',
  '资产与扩展 → 扩展中心 → CLI tool：复制 dli 命令来查询本机状态，授权指定教材页后可供本机 Agent 检索和阅读。此页也可为支持 MCP 的本机客户端生成受限知识服务器连接配置。',
  'DSH 和导师课堂按完成回合在本机记录学习记忆。“神经元”中可查看原题、作答、反馈及来源。Harness 的运行设置可按模型调整相关记忆的外发授权。',
  '「学习 → 教材与知识 → 考点 Wiki」可把指定资料整理成有出处的草稿，每次编译后自动运行本机 Laya。查看优先复核的结论，再记录人工判断。模型及 Python 环境按需在本机准备。',
  '模型连接支持供应商多模型，模型目录可单选、多选、全选。',
  'DSH 运行使用本机已配置的环境和模型连接。',
  '签发档案恢复位于“学习 → 教材与知识 → 考试资料 → 签发工作台 → 备份与换机”。',
  '独立恢复包使用单独口令保护，正常换机交接会停用原档案的新签发能力。',
  'AI 导师按教材、章节与所选原文上课。下次打开“我的课程”可继续上节课。首次使用课堂可按界面提示运行准备脚本。',
  'AI 工作台 → Agent 预设管理个人工作方式，文件在当前用户的 .duli/presets。新建会话可选择，首条消息发送后固定版本。',
  '在导师课堂选择教师后，教学要求会进入发送预览，默认教学方式和模型可继续调整。',
  'Agent Harness 的运行过程旁提供“工具目录”，切换执行器或会话后自动更新清单。',
  'DSH 真实模式支持独砺原生工作流和学习工具，可在运行设置中调整。',
  '首页中央处理器可用鼠标绕行驱动。学习表现区可点六个科目查看已练章节的掌握度和评级规则。',
  '程序图标采用六向对称的并联通道。顶栏的界面动效可跟随系统或切换为静态。',
  '点击“神经元”查看本机记忆星图；可读取 Codex MEMORY.md、导入个人 JSON 或单独导出星图。点击星点即可查看原文、来源与全部连接依据。',
  '左下角“你的助手”或 Ctrl+Alt+J 可在当前页面找功能、查导入问题、带题问导师，或将任务交给前台 Harness。面板底部可为助手单独选模型。',
  '资产中心 → 平台公共资源 → 本机书架按文件夹阅读已登记的本机原书。东奥会计可按册语义检索并跳回 PDF 原页。导师课堂中的旧题对照分别引用原题与新版依据。',
  'Harness 的“日志”位于工具目录右侧，按当前执行器与对话显示准备、模型请求、工具和停止结果；可筛选异常、复制与导出。本机 DSH 支持单步多工具，官方 GPT-6.2 Astra 工具模式经 Responses 保留思考强度。普通提问可点击一次发送，连续读取公共知识卡会自动继续。涉及私人资料或写入会提示授权。回答长度默认跟随供应商，运行设置可手动填写本轮输出上限。',
  '本机域名解析异常时，可在供应商网络选项中启用备用域名解析。', '',
  '学习内容的完整覆盖与专业审核、正式公共服务及云端资产准入继续按路线图验收。',
].join('\r\n') + '\r\n', 'utf8');
const records = [];
for (const path of files) {
  const absolute = join(releaseRoot, path);
  const hash=createHash('sha256');for await(const bytes of createReadStream(absolute))hash.update(bytes);
  records.push({path, bytes: (await stat(absolute)).size, sha256: hash.digest('hex')});
}
const signedName=`Duli-${version}-Update.json`;
if(existsSync(join(releaseRoot,signedName))){
  const bytes=await readFile(join(releaseRoot,signedName));
  if(bytes.length>32768)throw Error('SIGNED_RELEASE_MANIFEST_SIZE');
  const envelope=JSON.parse(bytes.toString('utf8')),payload=Buffer.from(envelope.payloadBase64,'base64url');
  const trusted=JSON.parse(await readFile(join(appRoot,'desktop/program-trust.json'),'utf8'));
  const key=createPublicKey({key:Buffer.from(trusted.publicKeySpki,'base64'),type:'spki',format:'der'});
  const valid=envelope.keyId===trusted.keyId&&verify('sha256',Buffer.concat([Buffer.from('DULI_PROGRAM_RELEASE_V1\0','utf8'),payload]),{key,dsaEncoding:'ieee-p1363'},Buffer.from(envelope.signatureBase64,'base64url'));
  const statement=JSON.parse(payload.toString('utf8')),installer=records.find(file=>file.path===`Duli-${version}-Setup.exe`);
  if(!valid||statement.version!==version||statement.artifact.sha256!==installer.sha256||statement.artifact.bytes!==installer.bytes)throw Error('SIGNED_RELEASE_ARTIFACT_MISMATCH');
  records.push({path:signedName,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
}
await writeFile(join(releaseRoot, 'release-files.json'), JSON.stringify({schemaVersion: 1, version, channel: 'internal-preview', publisherSignature: 'PENDING', generatedAt: new Date().toISOString(), files: records}, null, 2));
console.log(JSON.stringify({version, releaseRoot, manifestFiles: records.length}));
