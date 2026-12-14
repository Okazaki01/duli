import { useEffect, useRef, useState } from 'react';
import { Copy, RefreshCw, Terminal } from 'lucide-react';
import { localReaderId, type ReadGrantPreview, type ReadScope } from '../../shared/local-tools';
import type { DliState } from '../../shared/dli';
import { api, useWorkspace } from '../workspace';

type BookId = ReadScope['bookId'];
const labels: Record<BookId, string> = {
  accounting: '会计', audit: '审计', finance: '财务成本管理', strategy: '公司战略与风险管理', law: '经济法', tax: '税法',
};

export default function CliPanel() {
  const workspace = useWorkspace();
  const [state, setState] = useState<DliState | null>(null);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false), [book, setBook] = useState<BookId>('accounting');
  const [fromPage, setFromPage] = useState(1), [toPage, setToPage] = useState(1);
  const [ragHost, setRagHost] = useState(''), [ragUser, setRagUser] = useState('duli-rag-reader'), [ragPort, setRagPort] = useState('22');
  const [ragIdentity, setRagIdentity] = useState(''), [ragKeywordOnly, setRagKeywordOnly] = useState(false);
  const [allowReferenceYear, setAllowReferenceYear] = useState(false), [consent, setConsent] = useState(false);
  const [preview, setPreview] = useState<ReadGrantPreview | null>(null);
  const operation = useRef(''), alive = useRef(false);
  const selectedBook = workspace.state.learningCore?.catalog.books.find(item => item.id === book);
  const targetYear = workspace.state.profile.targetYear;

  async function refresh() {
    try {
      const result = await api<DliState>('/dli/state', 'GET', undefined, AbortSignal.timeout(10000));
      if (alive.current) setState(result);
    } catch (e) { if (alive.current) setError('无法读取 CLI 状态：' + (e as Error).message); }
  }
  useEffect(() => {
    alive.current = true; void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => { alive.current = false; window.clearInterval(timer); };
  }, []);
  function edit() { setPreview(null); setConsent(false); operation.current = ''; setError(''); }
  async function prepare() {
    if (!state?.available || busy || !workspace.beginMutation()) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const value = await api<ReadGrantPreview>('/dli/previews', 'POST', {
        agentId: localReaderId, purpose: 'CLI 本机教材查询', year: 2026,
        scopes: [{ bookId: book, fromPage, toPage }], tools: ['knowledge.search', 'knowledge.read'],
        maxCalls: 20, maxOutputChars: 30000, maxCharsPerCall: 5000, ttlMinutes: 15, allowReferenceYear,
      }, AbortSignal.timeout(40000));
      if (alive.current) { setPreview(value); operation.current = crypto.randomUUID(); }
    } catch (e) { if (alive.current) setError((e as Error).message); }
    finally { if (alive.current) setBusy(false); workspace.endMutation(); }
  }
  async function activate() {
    if (!preview || !consent || busy || !operation.current || !workspace.beginMutation()) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const value = await api<DliState>('/dli/activate', 'POST', {
        previewId: preview.id, payloadHash: preview.payloadHash, operationId: operation.current, acknowledgeLocal: true,
      }, AbortSignal.timeout(40000));
      if (alive.current) { setState(value); setPreview(null); setConsent(false); setNotice('授权已生效，可运行下方命令。'); }
    } catch (e) {
      if (alive.current) { setError((e as Error).message + '；可重试同一次确认，或刷新状态核对。'); void refresh(); }
    } finally { if (alive.current) setBusy(false); workspace.endMutation(); }
  }
  async function stop() {
    if (busy || !workspace.beginMutation()) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const value = await api<DliState>('/dli/stop', 'POST', {}, AbortSignal.timeout(10000));
      if (alive.current) { setState(value); setNotice('CLI 教材授权已停止。'); }
    } catch (e) { if (alive.current) setError((e as Error).message); }
    finally { if (alive.current) setBusy(false); workspace.endMutation(); }
  }
  async function copy(command: string) {
    const oldFocus=document.activeElement, selection=document.createElement('textarea');
    selection.value=command; selection.readOnly=true; selection.className='ext-cli-copy-source';
    document.body.append(selection);
    try {
      selection.focus({preventScroll:true}); selection.select();
      // Chromium supports the user's Copy action even when desktop Clipboard API access is disabled.
      if (!document.execCommand('copy')) await navigator.clipboard.writeText(command);
      setError(''); setNotice('命令已复制。');
    } catch { setError('无法复制，请手动选择并复制命令。'); }
    finally {selection.remove(); if(oldFocus instanceof HTMLElement)oldFocus.focus({preventScroll:true});}
  }
  const powershellPath = state?.executablePath ? "& '" + state.executablePath.replace(/'/g, "''") + "' --pipe " + state.pipeName : '';
  const activeScope = state?.grant?.scopes[0];
  const commandBook = activeScope?.bookId ?? book, commandPage = activeScope?.fromPage ?? fromPage;
  const commands = powershellPath ? [
    ['查看帮助', `${powershellPath} --help`],
    ['查看状态', `${powershellPath} status --json`],
    ['检索教材', `${powershellPath} textbook search --book ${commandBook} --year 2026 --query '收入确认' --json`],
    ['读取一页', `${powershellPath} textbook read --book ${commandBook} --year 2026 --page ${commandPage} --json`],
  ] : [];
  const invalidPages = !Number.isInteger(fromPage) || !Number.isInteger(toPage) || fromPage < 1 || toPage < fromPage || toPage - fromPage + 1 > 120 || (!!selectedBook && toPage > selectedBook.pages);
  const validRag = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/.test(ragHost) && /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(ragUser) && /^\d+$/.test(ragPort) && Number(ragPort) > 0 && Number(ragPort) <= 65535;
  const ragArgs = state ? ['--pipe', state.pipeName, 'rag-mcp', '--host', ragHost, '--user', ragUser, '--port', ragPort,
    ...(ragIdentity.trim() ? ['--identity', ragIdentity.trim()] : []), ...(ragKeywordOnly ? ['--keyword-only'] : [])] : [];
  const ragConfig = state?.executablePath && validRag ? JSON.stringify({mcpServers: {duliRag: {command: state.executablePath, args: ragArgs}}}, null, 2) : '';

  return <section className="ext-cli">
    <div className="ext-cli-heading"><div className="ext-cli-icon"><Terminal size={20}/></div><div><span className="ext-eyebrow">BUILT IN / CLI TOOL</span><h2>独砺命令行</h2><p>让本机 Agent 按授权的教材页码检索或阅读。</p></div><span className={'ext-state ' + (state?.available ? 'is-enabled' : '')}>{state ? state.message : '正在检查…'}</span><button type="button" onClick={() => void refresh()} aria-label="刷新 CLI 状态"><RefreshCw size={15}/></button></div>
    {error && <div className="ext-alert" role="alert">{error}</div>}{notice && <div className="ext-notice" role="status">{notice}</div>}
    <p className="ext-cli-boundary">仅本机当前 Windows 用户可调用。返回内容包含所选教材 OCR 片段；不读取笔记、画像、模型密钥或整本 PDF，不提供 shell。已交给 Agent 的内容无法撤回。</p>
    {state?.grant ? <div className="ext-cli-grant"><div><strong>当前授权</strong><p>{state.grant.scopes.map(scope => `${scope.bookTitle} · PDF ${scope.fromPage}–${scope.toPage} 页`).join('；')} · 截止 {new Date(state.grant.expiresAt).toLocaleString('zh-CN')}</p><small>已调用 {state.grant.callsUsed} / {state.grant.input.maxCalls} 次 · 已返回 {state.grant.outputCharsUsed} / {state.grant.input.maxOutputChars} 字符</small></div><button type="button" disabled={busy} onClick={() => void stop()}>停止授权</button></div> : <div className="ext-cli-form"><div><strong>创建短期授权</strong><p>选择一个 2026 年教材范围，最多 120 页。授权持续 15 分钟，最多 20 次，累计返回不超过 30,000 字符。</p></div><div className="ext-cli-fields"><label>教材<select value={book} onChange={e => { setBook(e.target.value as BookId); setFromPage(1); setToPage(1); edit(); }}>{(Object.keys(labels) as BookId[]).map(id => <option key={id} value={id}>{labels[id]}</option>)}</select></label><label>PDF 起始页<input type="number" min={1} max={selectedBook?.pages ?? 10000} value={fromPage} onChange={e => { setFromPage(Number(e.target.value)); edit(); }}/></label><label>PDF 结束页<input type="number" min={1} max={selectedBook?.pages ?? 10000} value={toPage} onChange={e => { setToPage(Number(e.target.value)); edit(); }}/></label></div>{selectedBook && <small>该教材共 {selectedBook.pages} 页。</small>}{invalidPages && <p className="ext-cli-error">请填写有效页码，范围最多 120 页。</p>}{targetYear !== 2026 && <label className="ext-confirm"><input type="checkbox" checked={allowReferenceYear} onChange={e => { setAllowReferenceYear(e.target.checked); edit(); }}/>我的目标年度为 {targetYear}，同意将 2026 年教材作为基础参考。</label>}{!preview && <button type="button" disabled={!state?.available || busy || invalidPages || (targetYear !== 2026 && !allowReferenceYear)} onClick={() => void prepare()}>核对授权范围</button>}
      {preview && <div className="ext-cli-preview"><strong>请核对本次授权</strong><p>{preview.scopes.map(scope => `${scope.bookTitle} · PDF ${scope.fromPage}–${scope.toPage} 页`).join('；')} · {preview.input.ttlMinutes} 分钟 · 最多 {preview.input.maxCalls} 次</p><p>同一 Windows 用户下能运行命令的进程均可使用本次授权。独砺关闭或在此停止后失效。</p><label className="ext-confirm"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)}/>我确认以上范围，并允许本机命令读取这些教材片段。</label><div className="ext-actions"><button type="button" className="ext-primary" disabled={!consent || busy} onClick={() => void activate()}>确认授权</button><button type="button" disabled={busy} onClick={edit}>返回修改</button></div></div>}</div>}
    {commands.length > 0 && <div className="ext-cli-commands"><h3>PowerShell 命令</h3><p>保留独砺运行。复制后可修改关键词或页码，结果会显示在终端；<code>--json</code> 便于 Agent 处理。</p>{commands.map(([title, command]) => <div className="ext-cli-command" key={title}><span>{title}</span><code>{command}</code><button type="button" onClick={() => void copy(command)} aria-label={'复制' + title}><Copy size={14}/>复制</button></div>)}</div>}
    <div className="ext-cli-remote"><h3>连接受限知识 MCP</h3><p>将以下配置交给支持 MCP stdio 的本机客户端。先在 SSH 中核对服务器身份并授权专用受限账号；不需要复制服务器的私钥。</p><div className="ext-cli-fields"><label>服务器主机<input value={ragHost} placeholder="域名或 IP" onChange={e => setRagHost(e.target.value.trim())}/></label><label>受限账号<input value={ragUser} onChange={e => setRagUser(e.target.value.trim())}/></label><label>SSH 端口<input type="number" min={1} max={65535} value={ragPort} onChange={e => setRagPort(e.target.value)}/></label><label>客户端私钥路径（可选）<input value={ragIdentity} placeholder="留空使用默认身份或 SSH agent" onChange={e => setRagIdentity(e.target.value)}/></label></div><label className="ext-confirm"><input type="checkbox" checked={ragKeywordOnly} onChange={e => setRagKeywordOnly(e.target.checked)}/>仅关键词检索，不生成查询向量</label><p>默认在本机生成 BGE 查询向量，查询文字与向量经 SSH 发给所填服务器。请确认发送内容；混合模式需要独砺运行。服务器资料范围以其返回的来源与有效期为准。</p>{ragConfig ? <><pre>{ragConfig}</pre><button type="button" onClick={() => void copy(ragConfig)}><Copy size={14}/>复制 MCP 配置</button></> : <small>填写有效的主机、账号与端口后生成配置。</small>}</div>
    <p className="ext-cli-note">独砺内的 DSH 已提供原生教材检索工具；隔离容器不能直接运行宿主机 CLI。外部 Agent 需在 Windows 宿主机运行这些命令。</p>
  </section>;
}
