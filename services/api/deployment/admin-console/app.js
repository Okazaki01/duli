'use strict';
const $ = id => document.getElementById(id);
const login = $('login'), app = $('app');
let csrf = '', page = 'overview', codeTimer = null, snapshotTimer = null, epoch = 0;
let webLogin = false, accountOffset = 0, nextAccountOffset = null, maintenanceMode = false;
let knowledgeStart = null;
const cards = new Map();
const serviceNames = {api:'账号服务', edge:'网络入口', database:'数据库'};
const serviceStates = {created:'待启动', running:'运行中', paused:'已暂停', restarting:'正在重启', removing:'正在移除', exited:'已停止', dead:'异常停止', unavailable:'暂时无法读取'};
const healthStates = {healthy:'正常', unhealthy:'异常', starting:'正在检查', unknown:'待检查', none:'未配置检查'};
const checkStates = {OK:'正常', WARNING:'需要留意', CRITICAL:'需要处理'};
const certificateIssues = {
  CERTIFICATE_EXPIRING:'证书进入续期窗口', CERTIFICATE_EXPIRING_CRITICAL:'证书即将到期，请立即处理',
  DNS_CREDENTIAL_SETUP_REQUIRED:'自动续期授权尚未就绪', CERTIFICATE_RENEWAL_FAILED:'最近一次续期有异常',
  CERTIFICATE_RENEWAL_INTERRUPTED:'最近一次续期检查中断', CERTIFICATE_RENEWAL_TIMER_INACTIVE:'自动续期定时任务未运行',
  DNS_CLEANUP_ATTENTION_REQUIRED:'有证书验证记录需要核对', CERTIFICATE_PUBLICATION_RECOVERY_REQUIRED:'证书启用结果需要恢复核对',
  CERTIFICATE_MAINTENANCE_UNAVAILABLE:'证书维护信息暂时不可读取', CERTIFICATE_METADATA_UNAVAILABLE:'当前证书信息暂时不可读取',
  CERTIFICATE_DEPLOYMENT_OUT_OF_SYNC:'新证书已签发，服务启用结果需要核对', CERTIFICATE_SERVED_PAIR_MISMATCH:'实际服务证书与当前版本不一致'
};

function localDate(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}) : '暂无记录';
}
function showCertificate(target, maintenance) {
  const certificate = maintenance.certificate || {};
  const root = node('section',undefined,'certificate-status');
  root.append(node('h2','证书与自动续期'));
  if (!certificate.domain) {
    root.append(node('p','证书维护信息暂未接入，请稍后刷新。')); target.append(root); return;
  }
  const checked = Date.parse(certificate.checkedAtUtc || '');
  const stale = !Number.isFinite(checked) || Date.now()-checked>15*60*1000 || checked-Date.now()>5*60*1000;
  root.append(node('p',certificate.domain),node('strong',stale?'检查信息已过时，请重新核对':(checkStates[certificate.status] || '等待核对')));
  const remaining = Number.isInteger(certificate.daysRemaining) ? `，剩余 ${certificate.daysRemaining} 天` : '';
  root.append(node('p',`证书到期时间 ${localDate(certificate.expiresAtUtc)}${remaining}`));
  const renewal = certificate.renewal || {};
  if (renewal.manager === 'caddy') {
    root.append(node('p','由 Caddy 自动续期。'));
    for (const issue of certificate.issues || []) root.append(node('p',certificateIssues[issue],'maintenance-warning'));
    target.append(root);
    return;
  }
  const states = {CURRENT:'当前证书有效，尚未进入续期窗口',CHECKING:'正在检查续期条件',ISSUING:'正在申请并验证新证书',VERIFIED:renewal.mode==='dry-run'?'测试续期已通过':'最近一次续期已核验',FAILED:'续期失败，请查看处置提示',PARTIAL:'新证书已启用，仍有步骤需要核对'};
  root.append(node('p',states[renewal.state] || '尚无续期执行记录'));
  if (renewal.updatedAtUtc) root.append(node('small',`最近执行 ${localDate(renewal.updatedAtUtc)}`));
  if (certificate.lastRenewedAtUtc) root.append(node('p',`最近正式续期 ${localDate(certificate.lastRenewedAtUtc)}`));
  root.append(node('p',certificate.timerActive?'自动检查每天执行两次，临近到期时续期。':'自动续期定时任务尚未运行。'));
  const issues = certificate.issues || [];
  for (const issue of issues) root.append(node('p',certificateIssues[issue] || '维护步骤需要核对，请展开技术信息。','maintenance-warning'));
  if (issues.length || stale) root.append(node('p','请在管理员工具中运行“检查服务器证书”。授权或验证记录异常时，按续期说明核对后重试。'));
  if (issues.length) {
    const details = node('details'),summary = node('summary','查看证书技术信息');
    details.append(summary,node('p',issues.join('、')));root.append(details);
  }
  target.append(root);
}


function clearCodes() {
  for (const card of cards.values()) { card.code.textContent = '--------'; card.countdown.textContent = ''; }
}
function endSession(message) {
  feedbackRun++;
  $('feedback-items').replaceChildren();
  epoch++; csrf = ''; clearTimeout(codeTimer); clearTimeout(snapshotTimer); clearCodes();
  app.hidden = true; $('logout').hidden = true; $('knowledge-console').hidden = true; login.hidden = false; $('sign-in').hidden = !webLogin;
  $('login-status').textContent = message;
  $('account-rows').replaceChildren();
  $('log-content').textContent = '选择来源后读取日志。';
}
async function request(path, options = {}) {
  const headers = {'X-Requested-With': 'DuliAdmin'};
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (options.method === 'POST') headers['Content-Type'] = 'application/json';
  const response = await fetch('.'+path, {method: options.method || 'GET', headers,
    body: options.method === 'POST' ? JSON.stringify(options.body || {}) : undefined,
    cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(45000)});
  if (response.status === 401 && !options.signIn) endSession(webLogin ? '会话已失效，请重新登录。' : '会话已失效，请从 Windows 管理入口重新打开。');
  if (!response.ok) throw Object.assign(new Error('request'), {status: response.status});
  return response.json();
}
function node(tag, text, className) { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (className) el.className = className; return el; }
function formatBytes(value) { if (typeof value !== 'number') return '—'; const units = ['B','KiB','MiB','GiB','TiB']; let i=0; while(value>=1024 && i<units.length-1){value/=1024;i++;} return `${value.toFixed(i ? 1 : 0)} ${units[i]}`; }
function showSnapshot(data) {
  const target = $('overview-content'); target.replaceChildren();
  const metrics = node('div', undefined, 'metrics');
  const r = data.resources || {};
  for (const [label, value] of [['处理器使用率', typeof r.cpuPercent === 'number' ? `${r.cpuPercent.toFixed(1)} %` : '—'], ['内存可用 / 总量', `${formatBytes(r.memoryAvailableBytes)} / ${formatBytes(r.memoryTotalBytes)}`], ['磁盘可用 / 总量', `${formatBytes(r.diskAvailableBytes)} / ${formatBytes(r.diskTotalBytes)}`], ['运行时间', typeof r.uptimeSeconds === 'number' ? `${Math.floor(r.uptimeSeconds / 86400)} 天 ${Math.floor(r.uptimeSeconds % 86400 / 3600)} 小时` : '—']]) {
    const box = node('div', undefined, 'metric'); box.append(node('small', label), node('strong', value)); metrics.append(box);
  }
  if (r.dataDiskTotalBytes) {
    const disk = node('div', undefined, 'metric');
    disk.append(node('small', '数据盘可用 / 总量'),
      node('strong', formatBytes(r.dataDiskAvailableBytes) + ' / ' + formatBytes(r.dataDiskTotalBytes)));
    metrics.append(disk);
  }
  target.append(metrics, node('h2', '服务运行情况'));
  const table = node('table'), header = node('tr'); ['服务','运行状态','健康状态','CPU','内存占用'].forEach(x => header.append(node('th',x))); table.append(header);
  for (const item of data.containers || []) {
    const row = node('tr');
    const service = item.name.match(/-(api|edge|database)-1$/)?.[1];
    const values = [serviceNames[service] || item.name, serviceStates[item.status] || item.status,
      healthStates[item.health] || item.health, item.stats?.CPUPerc || '—', item.stats?.MemUsage || '—'];
    for (const value of values) row.append(node('td', String(value ?? '—')));
    row.firstChild.title = item.name;
    table.append(row);
  }
  target.append(table);
  const maintenance = data.maintenance || {};
  const age = Date.now()-Date.parse(maintenance.atUtc || '');
  const currentState = Number.isFinite(age) && age>=-5*60*1000 && age<=15*60*1000 ? checkStates[maintenance.status] : '信息已过时，请核对';
  if (!webLogin || maintenance.atUtc) target.append(node('p', `最近检查 ${currentState || '等待检查'}　${localDate(maintenance.atUtc)}`));
  showCertificate(target,maintenance);
  if (maintenance.recentlyRecovered?.length) {
    const recovered = node('details'), heading = node('summary','查看最近恢复的维护事项');
    recovered.append(heading);
    for (const item of maintenance.recentlyRecovered) recovered.append(node('p',`${certificateIssues[item.code] || '维护异常'}已恢复　${localDate(item.recoveredAtUtc)}`));
    target.append(recovered);
  }
  const detail = node('details'), summary = node('summary', '查看技术信息');
  detail.append(summary, node('p', `系统负载（1 / 5 / 15 分钟）：${Array.isArray(r.load) ? r.load.join(' / ') : '暂无数据'}`));
  if (maintenance.issues?.length) detail.append(node('p', maintenance.issues.join('、')));
  target.append(detail);
}
async function refreshSnapshot() {
  if (!csrf) return;
  const current=epoch;
  try { const data=await request('/api/snapshot'); if (current===epoch) showSnapshot(data); }
  catch (_) { if(current===epoch && csrf) $('overview-content').textContent='资源暂时不可读取，请稍后刷新。'; }
}
function scheduleSnapshot() { clearTimeout(snapshotTimer); snapshotTimer=setTimeout(async()=>{ if(page==='overview') await refreshSnapshot(); if(csrf) scheduleSnapshot(); },15000); }
async function refreshLog() {
  $('log-content').textContent='正在读取……';
  try { const data=await request('/api/logs/'+$('source').value); $('log-content').textContent=(data.text || '暂无日志') + (data.truncated ? '\n[内容已截断]' : '') + (!data.ok ? '\n[日志读取失败]' : ''); }
  catch (_) { if(csrf) $('log-content').textContent='日志暂时不可读取。'; }
}
function showAccounts(data) {
  maintenanceMode = data.maintenance;
  nextAccountOffset = data.nextOffset;
  const badge = $('client-access-state'), rows = $('account-rows');
  badge.textContent = maintenanceMode ? '维护中' : '允许登录';
  badge.classList.toggle('maintenance', maintenanceMode);
  $('toggle-maintenance').textContent = maintenanceMode ? '结束维护' : '开启维护';
  $('disconnect-accounts').disabled = false;
  $('toggle-maintenance').disabled = false;
  $('accounts-previous').disabled = accountOffset === 0;
  $('accounts-next').disabled = nextAccountOffset === null;
  $('account-empty').textContent = data.accounts.length ? '' : '暂无注册账号。';
  rows.replaceChildren();
  for (const account of data.accounts) {
    const row = node('tr');
    for (const value of [account.displayName, account.loginName || account.email, localDate(account.createdAt), String(account.activeSessions)]) {
      row.append(node('td', value));
    }
    rows.append(row);
  }
}
async function refreshAccounts(offset = accountOffset) {
  if (!csrf || !webLogin) return;
  const current = epoch;
  try {
    const result = await request('/api/accounts', {method:'POST',body:{offset}});
    if (current === epoch) {
      accountOffset = offset;
      showAccounts(result);
    }
  } catch (_) {
    if (current === epoch) $('account-action-status').textContent = '暂时无法读取用户，请刷新。';
  }
}
async function changeClientAccess(operation) {
  const controls = [$('disconnect-accounts'), $('toggle-maintenance')];
  const body = operation === 'maintenance' ? {operation, enabled: !maintenanceMode} : {operation};
  controls.forEach(button => { button.disabled = true; });
  const status = $('account-action-status');
  status.textContent = '正在更新……';
  try {
    const result = await request('/api/client-access', {method:'POST',body});
    status.textContent = operation === 'disconnect' ? '已下线 ' + result.disconnected + ' 个会话。'
      : result.maintenance ? '已开启维护，下线 ' + result.disconnected + ' 个会话。' : '维护已结束，用户可以重新登录。';
    await refreshAccounts();
  } catch (_) {
    if (csrf) status.textContent = '暂时无法确认结果，请刷新查看当前状态。';
  }
}
function makeCard(row) {
  const root=node('div',undefined,'panel admin-card'), identity=node('div'), label=node('div',row.displayName || row.loginName,'admin-name');
  identity.append(label,node('p',row.loginName));
  const middle=node('div'), code=node('div','--------','code'), countdown=node('div','','countdown'); middle.append(code,countdown);
  const settings=node('div',undefined,'settings'), input=node('input'), save=node('button','保存间隔');
  input.type='number'; input.min='15'; input.max='300'; input.step='1'; input.value=String(row.intervalSeconds || 60); input.setAttribute('aria-label','验证码间隔（秒）');
  settings.append(node('label','刷新间隔（秒）'), input, save);
  save.addEventListener('click',async()=>{
    const interval=Number(input.value); if(!Number.isInteger(interval) || interval<15 || interval>300){ countdown.textContent='请输入 15 至 300 秒。'; return; }
    save.disabled=true; code.textContent='--------'; countdown.textContent='正在保存……';
    try { await request('/api/settings',{method:'POST',body:{ownerId:row.id,intervalSeconds:interval}}); countdown.textContent='已保存，正在更新验证码。'; scheduleCodes(0); }
    catch (_) { if(csrf) countdown.textContent='设置未确认，请稍后再次保存相同间隔。'; }
    finally { save.disabled=false; }
  });
  root.append(identity,middle,settings); $('admin-list').append(root);
  return {root,code,countdown};
}
async function refreshCodes() {
  if (!csrf || page!=='admins') return;
  const current=epoch;
  try {
    const data=await request('/api/codes',{method:'POST'}); if(current!==epoch || page!=='admins') return;
    $('enforced').textContent=data.enforced ? '管理员登录需要验证码' : '管理员验证码尚未启用';
    $('admin-status').textContent=data.admins.length ? '' : '当前没有超级账号。';
    const seen=new Set();
    for(const row of data.admins){ seen.add(row.id); let card=cards.get(row.id); if(!card){card=makeCard(row); cards.set(row.id,card);}
      card.code.textContent=row.code || '--------'; card.countdown.textContent=row.settingsPending ? '正在确认间隔设置……' : (row.checking ? '正在校验登录……' : (row.locked ? '尝试次数较多，请等新验证码刷新后再登录。' : (row.code ? `剩余 ${Math.ceil(row.remainingMs/1000)} 秒` : (row.pending ? '正在确认签发结果……' : (row.blocked ? '当前状态暂不签发，请等待平台状态更新。' : '等待新的验证码……'))))); }
    for(const [id,card] of cards) if(!seen.has(id)){card.root.remove();cards.delete(id);}
  } catch (_) { if(current===epoch && csrf){clearCodes(); $('admin-status').textContent='平台服务暂时不可用，正在重试。';} }
  if(current===epoch && csrf && page==='admins') scheduleCodes(1000);
}
function scheduleCodes(delay=1000) { clearTimeout(codeTimer); codeTimer=setTimeout(refreshCodes,delay); }
function switchPage(next) {
  page=next; clearTimeout(codeTimer); clearCodes();
  for(const el of document.querySelectorAll('.page')) el.hidden=el.id!==page;
  for(const el of document.querySelectorAll('nav button')) el.classList.toggle('active',el.dataset.page===page);
  if(page==='overview') refreshSnapshot();
  if(page==='admins') scheduleCodes(0);
  if(page==='accounts') refreshAccounts();
  if(page==='feedback') refreshFeedback();
}
let feedbackOffset=0,feedbackNext=null,feedbackRun=0;
async function refreshFeedback(offset=0){
  const run=++feedbackRun, source=$('feedback-source').value;
  $('feedback-prev').disabled=$('feedback-next').disabled=true;
  $('feedback-items').replaceChildren();$('feedback-hint').textContent='正在读取反馈……';
  try{
    const result=await request('/api/feedback-inbox',{method:'POST',body:{source,offset}});
    if(!csrf||run!==feedbackRun||page!=='feedback')return;
    feedbackOffset=offset;feedbackNext=result.nextOffset;
    const labels={usage:'使用问题',idea:'功能建议',subject:'科目建议'};
    for(const item of result.items){
      const card=node('article',undefined,'panel');
      card.append(node('small',(item.origin==='website'?'官网':'独砺软件')+' · '+localDate(item.created_at)));
      card.append(node('h3',item.title||labels[item.category]||'反馈'));
      for(const [name,value] of [['',item.description],['复现步骤',item.steps],['预期结果',item.expected],['实际结果',item.actual],['联系方式',item.contact]]){
        if(value)card.append(node('p',(name?name+'　':'')+value,'feedback-text'));
      }
      $('feedback-items').append(card);
    }
    $('feedback-hint').textContent=result.items.length?'第 '+(Math.floor(offset/15)+1)+' 页':'目前没有此来源的反馈。';
    $('feedback-prev').disabled=!offset;$('feedback-next').disabled=feedbackNext===null;
  }catch{if(csrf&&run===feedbackRun)$('feedback-hint').textContent='反馈读取失败，请点击刷新重试。';}
}
$('feedback-source').addEventListener('change',()=>refreshFeedback());
$('feedback-refresh').addEventListener('click',()=>refreshFeedback());
$('feedback-prev').addEventListener('click',()=>refreshFeedback(Math.max(0,feedbackOffset-15)));
$('feedback-next').addEventListener('click',()=>{if(feedbackNext!==null)refreshFeedback(feedbackNext);});
for(const btn of document.querySelectorAll('nav button')) btn.addEventListener('click',()=>switchPage(btn.dataset.page));
$('refresh-snapshot').addEventListener('click',refreshSnapshot); $('refresh-log').addEventListener('click',refreshLog);
$('refresh-accounts').addEventListener('click', () => refreshAccounts());
$('accounts-previous').addEventListener('click', () => refreshAccounts(Math.max(0, accountOffset - 40)));
$('accounts-next').addEventListener('click', () => refreshAccounts(nextAccountOffset));
$('disconnect-accounts').addEventListener('click', () => changeClientAccess('disconnect'));
$('toggle-maintenance').addEventListener('click', () => changeClientAccess('maintenance'));
$('logout').addEventListener('click',async()=>{try{await request('/api/logout',{method:'POST'});}catch(_){}endSession('已退出面板。');});
function enterPanel(data) {
  csrf = data.csrf;
  if (!csrf) throw new Error('session');
  login.hidden = true; app.hidden = false; $('logout').hidden = false;
  if (knowledgeStart) {
    const link = $('knowledge-console');
    link.href = knowledgeStart;
    link.hidden = false;
    if (new URLSearchParams(location.search).get('continue') === 'knowledge') {
      location.replace(knowledgeStart);
      return;
    }
  }
  accountOffset = 0;
  $('account-action-status').textContent = '';
  switchPage('overview');
  scheduleSnapshot();
}
$('sign-in').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('sign-in-button'), password = $('login-password'), status = $('login-status');
  button.disabled = true; status.textContent = '正在登录……';
  try {
    const data = await request('/api/login', {method:'POST',signIn:true,
      body:{loginName:$('login-name').value,password:password.value}});
    enterPanel(data);
  } catch (error) {
    status.textContent = error.status === 429 ? '尝试次数较多，请稍后再试。' :
      error.status === 400 || error.status === 401 ? '超级账号或密码不正确。' : '暂时无法登录，请稍后再试。';
  } finally {
    password.value = '';
    button.disabled = false;
  }
});
async function start() {
  const params=new URLSearchParams(location.hash.slice(1)); const token=params.get('bootstrap');
  history.replaceState(null,'',location.pathname + location.search);
  try {
    const config = await request('/api/config');
    webLogin = config.webLogin;
    knowledgeStart = config.knowledgeStart;
    document.querySelector('button[data-page="accounts"]').hidden = !webLogin;
    document.querySelector('button[data-page="feedback"]').hidden = !webLogin;
    if (webLogin) {
      for (const option of $('source').querySelectorAll('[value="check"],[value="backup"]')) option.remove();
    }
    enterPanel(token && !webLogin ? await request('/api/bootstrap',{method:'POST',body:{token}}) : await request('/api/session'));
  } catch (_) { if(!csrf) endSession(webLogin ? '' : '请使用 Windows 管理入口打开本页面。'); }
}
start();
