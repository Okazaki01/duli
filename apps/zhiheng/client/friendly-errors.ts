import {describeHarnessCode} from '../shared/harness-log';

const messages: Record<string, string> = {
  ACCOUNT_LOGIN_REQUIRED: '请先登录账号，再使用这项功能。',
  ACCOUNT_CHANGED: '登录账号已变化，请刷新页面后再操作。',
  ACCOUNT_SERVICE_UNAVAILABLE: '暂时连不上账号服务。请检查网络和服务地址，也可以先使用本机学习。',
  ACCOUNT_TLS_INVALID: '账号服务的安全证书未通过检查。请核对服务地址，并联系服务管理员。',
  ACCOUNT_CONNECTION_RESTART_REQUIRED: '地址已保存，请重新打开独砺后再登录。',
  ACCOUNT_RECOVERY_REQUIRED: '账号服务刚完成恢复。请重新登录，再检查未完成的同步。',
  RECOVERY_GENERATION_CHANGED: '账号服务刚完成恢复。请重新登录，再检查未完成的同步。',
  FOUNDER_SESSION_REQUIRED: '这项设置需要本机管理口令，请先解锁。',
  ADMIN_CODE_INVALID: '管理员验证码不正确。请展开“管理员登录”，填写管理网页上的当期验证码。',
  ADMIN_CODE_UNAVAILABLE: '管理员验证码已失效，请从管理网页获取新验证码后重试。',
  INVALID_CREDENTIALS: '账号或密码不正确，请检查后重新输入。',
  REASONING_UNREGISTERED: '还没有设置这个模型的思考档位，请到“AI 模型设置”中选择。',
  REASONING_LEVEL_UNSUPPORTED: '这个模型不支持所选的思考档位，请换一档或使用默认设置。',
  HARNESS_CONTEXT_TOO_LARGE: '会话超过本机单次传输容量 64 MiB。请新开会话或减少引用。',
  OUTPUT_LIMIT_PROTOCOL_REQUIRED: '这个服务商要求填写回答长度，请到“AI 模型设置”的选填设置中填写。',
};
const fields: Record<string, string> = {
  email: '账号', password: '密码', adminCode: '管理员验证码', name: '名称', title: '标题',
  body: '正文', content: '内容', model: '模型名称', baseUrl: '服务地址', apiKey: '密钥',
  goal: '目标', instruction: '具体任务', maxOutputTokens: '回答长度', question: '问题',
};

export function friendlyError(message: string, code?: string): string {
  if (code && messages[code]) return messages[code];
  if (message.trim().startsWith('[')) {
    try {
      const issues: unknown = JSON.parse(message);
      if (Array.isArray(issues) && issues.length && issues.every(issue => issue && Array.isArray(issue.path) && typeof issue.code === 'string')) {
        const names = [...new Set(issues.map(issue => fields[String(issue.path[0])]).filter(Boolean))];
        return names.length ? `请检查${names.join('、')}，按输入框提示填写后再试。` : '填写内容还不完整，请检查标出的输入项后再试。';
      }
    } catch { /* Other messages retain their original explanation. */ }
  }
  return message
    .replaceAll('回执', '操作结果')
    .replaceAll('原请求', '上次操作')
    .replaceAll('未决', '待确认')
    .replaceAll('候选文稿', '待确认文稿')
    .replaceAll('机械核验', '自动检查');
}
export function harnessErrorText(code:string){return describeHarnessCode(code)+'（'+code+'）';}
