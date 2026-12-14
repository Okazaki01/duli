export type ReleaseInformation = ReturnType<typeof releaseInformation>;

export function releaseInformation(version: string, mode: 'desktop' | 'local-personal') {
  return {
    version,
    mode,
    channel: 'internal-preview' as const,
    channelName: '本机内测版',
    distribution: 'unsigned' as const,
    data: {
      location: 'Windows 用户资料中的 ZhihengCPA/data 文件夹',
      backupIncludes: '作答、计划、笔记、学习建档和已支持的教材学习进度',
      backupExcludes: '模型密钥、私人 AI 对话、神经元记忆库、插件配置、教材原文件和二进制资产',
    },
    features: [
      { name: '本机学习', detail: '阅读、练习、错题、计划、笔记与统计可直接使用。' },
      { name: '个人 AI', detail: '神经元可查看真实记忆、追溯关联并单独导出 JSON。模型对话及 DSH 执行需配置对应运行环境。' },
      { name: '资产与扩展', detail: '管理本机资料和已支持的 Plugin、MCP、Skill 格式。' },
      { name: '账号服务', detail: '按服务器当前开放范围使用账号、学习交换与反馈功能。' },
    ],
    updateSteps: [
      '先导出学习备份，保存正在编辑的内容。',
      '退出独砺，再运行新版安装包，选择原安装位置。',
      '打开新版，核对版本、笔记与学习记录。',
    ],
    rollbackSteps: [
      '先查阅目标版本的兼容说明，并保存当前数据副本。',
      '退出独砺，使用该版本的安装包或便携版。',
      '需要恢复学习备份时，通过原恢复入口预览，再确认合并。',
    ],
    pending: [
      'Windows 发布者签名与正式可信分发',
      '正式内容的完整覆盖、来源权利和专业审核',
      '正式公共服务及云端资产准入',
    ],
  };
}
