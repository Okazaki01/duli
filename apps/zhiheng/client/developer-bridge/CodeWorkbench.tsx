import { useEffect, useRef, useState } from 'react';
import type { FeedbackProposal } from '../../shared/feedback';
import type { CodeComponent, CodeContract, CodeFile, CodeRun, CodeState, CodeWorkspace } from '../../shared/code-workspace';
import { api, ApiError } from '../workspace';
import './code-workspace.css';
import SourceCandidatesPanel from './SourceCandidatesPanel';

type Candidate = { file: File; path: string; issue?: string; selected: boolean };
type Editor = { id: string; revision: number; hash: string; before: Record<string, string>; after: Record<string, string>; files: CodeFile[] };
type Attempt = { operationId: string; body: string; label: string; safety: boolean };
type ProposalScope = { pending: Map<string, Attempt>; mainBusy: boolean; reading: boolean; safety: Set<string>; listeners: Set<() => void> };
// Keep uncertain requests while switching feedback cards in this app session.
// Payloads remain in memory and are never sent anywhere except their original endpoint.
const scopesByProposal = new Map<string, ProposalScope>();
function proposalScope(id: string) { let value = scopesByProposal.get(id); if (!value) { value = { pending: new Map(), mainBusy: false, reading: false, safety: new Set(), listeners: new Set() }; scopesByProposal.set(id, value); } return value; }
function publish(scope: ProposalScope) { for (const listener of scope.listeners) listener(); }
const limit = 1024 * 1024;
const testPath = (path: string) => /\.(?:test|spec)\.(?:ts|mts|js|mjs)$/.test(path) && !/\.d\.(?:ts|mts)$/.test(path);
const fold = (text: string) => text.toUpperCase().toLowerCase().normalize('NFC');
const runLabel: Record<CodeRun['status'], string> = { preparing: '准备中', running: '执行中', passed: '固定编译／测试命令完成', failed: '固定命令未完成或失败', cancelled: '已请求停止', unknown: '结果未知' };
const contractLabel: Record<CodeContract['status'], string> = { preview: '待批准', approved: '已批准', revoked: '已撤销', consumed: '已使用' };
const phaseLabel = { load: '加载快照', compile: '固定编译', test: '固定测试' };
const phaseProgress: Record<string, string> = { reconciled:'快照与资源已核对（历史未知保留）', 'rollback-preparing':'准备回退', 'rollback-writing':'回退处理中', 'rollback-complete':"回退已核对", 'snapshot-applied':'快照已采用', interrupted:'已中断', 'application-closed':'应用已结束', finished:'已结束', loading: '加载快照', compiling: '固定编译', testing: '固定测试', cleaning: '清理资源', preparing: '准备中', running: '执行中' };
const short = (hash?: string) => hash ? hash.slice(0, 12) : '—';
const date = (value?: string) => value ? new Date(value).toLocaleString('zh-CN') : '—';
const yesNo = (value: boolean | null | undefined) => value === true ? '是' : value === false ? '否' : '未知';

function pathIssue(path: string): string | undefined {
  if (!path || path.length > 1024 || path !== path.normalize('NFC') || !/^[\p{L}\p{N}._/-]+$/u.test(path)) return '路径含不支持的字符或不是 NFC';
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.endsWith('.') || new TextEncoder().encode(part).length > 255 || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) || /^(?:node_modules|\.git|__proto__|constructor|prototype|package\.json|tsconfig\.json|\.npmrc)$/i.test(part))) return '路径包含保留名称或无效目录';
  if (!/\.(?:ts|mts|js|mjs|json)$/.test(path)) return '不支持此文件类型';
  return undefined;
}
function listCandidates(list: FileList): Candidate[] {
  const rows: Candidate[] = Array.from(list, file => ({ file, path: file.webkitRelativePath || file.name, issue: undefined, selected: true }));
  for (const row of rows) row.issue = pathIssue(row.path) ?? (row.file.size > 256 * 1024 ? '单个文件超过 256 KiB' : undefined);
  const pathEntries = new Map<string, { actual: string; index: number; file: boolean }>();
  const outputEntries = new Map<string, { actual: string; index: number; file: boolean }>();
  const visit = (path: string, index: number, entries: typeof pathEntries, issue: string) => {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const actual = parts.slice(0, i).join('/'), key = fold(actual), previous = entries.get(key), file = i === parts.length;
      if (previous && (previous.actual !== actual || previous.file || file)) { rows[index].issue = issue; rows[previous.index].issue = issue; }
      else if (!previous) entries.set(key, { actual, index, file });
    }
  };
  rows.forEach((row, index) => {
    if (row.issue) return;
    visit(row.path, index, pathEntries, '路径大小写或文件／目录冲突');
    if (!row.issue && !/\.d\.(?:ts|mts)$/.test(row.path)) visit(row.path.replace(/\.mts$/, '.mjs').replace(/\.ts$/, '.js'), index, outputEntries, '编译输出路径冲突');
  });
  for (const row of rows) if (row.issue) row.selected = false;
  return rows;
}
function fromBase64(text: string) { const raw = atob(text); return Uint8Array.from(raw, char => char.charCodeAt(0)); }
function toBase64(bytes: Uint8Array) { let raw = ''; for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(raw); }
async function digest(bytes: Uint8Array) { const copy = new Uint8Array(bytes.length); copy.set(bytes); return [...new Uint8Array(await crypto.subtle.digest('SHA-256', copy.buffer))].map(n => n.toString(16).padStart(2, '0')).join(''); }
async function decodeFile(file: CodeFile) {
  const bytes = fromBase64(file.contentBase64);
  if (bytes.length !== file.bytes || await digest(bytes) !== file.sha256) throw Error('文件 ' + file.path + ' 的长度或摘要不一致。');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export default function CodeWorkbench({ proposal, active }: { proposal: FeedbackProposal; active: boolean }) {
  const scope = proposalScope(proposal.id);
  const [open, setOpen] = useState(false), [state, setState] = useState<CodeState | null>(null), [selected, setSelected] = useState(''), [editor, setEditor] = useState<Editor | null>(null), [editPath, setEditPath] = useState(''), [tests, setTests] = useState<string[]>([]), [contractId, setContractId] = useState('');
  const [candidates, setCandidates] = useState<Candidate[]>([]), [name, setName] = useState('源码工作副本'), [busy, setBusy] = useState(scope.mainBusy), [reading, setReading] = useState(scope.reading), [loadingEditor, setLoadingEditor] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [ack, setAck] = useState(false), [installAck, setInstallAck] = useState(false), [pendingEpoch, setPendingEpoch] = useState(0), [safetyBusy, setSafetyBusy] = useState<string[]>([...scope.safety]);
  const alive = useRef(true), sequence = useRef(0), fileSequence = useRef(0), selectedRef = useRef(''), last = useRef<CodeState | null>(null), polling = useRef(false), readBlocked = useRef(false), pending = useRef(scope.pending);
  const canEdit = active && proposal.decision === 'approved';
  const workspace = state?.workspaces.find(item => item.id === selected);
  const contract = state?.contracts.find(item => item.id === contractId && item.workspaceId === selected);
  const componentReady = !!state?.available && !!state.component.available && !!state.component.installed;
  const stale = !!workspace && (workspace.decisionRevision !== proposal.decisionRevision || workspace.contentHash !== proposal.contentHash);
  const contractCurrent = !!contract && !!workspace && !!state && contract.workspaceRevision === workspace.revision && contract.beforeHash === workspace.currentHash && contract.componentHash === state.component.componentHash && contract.imageId === state.component.imageId && contract.supervisorHash === state.component.supervisorHash && Date.parse(contract.expiresAt) > Date.now();
  const editorCurrent = !!workspace && !!editor && editor.id === workspace.id && editor.revision === workspace.revision && editor.hash === workspace.currentHash;
  const changed = editor ? Object.keys(editor.after).filter(path => editor.after[path] !== editor.before[path]) : [];
  const editSizes = editor ? Object.values(editor.after).map(text => new TextEncoder().encode(text).length) : [];
  const editsFit = editSizes.every(size => size <= 256 * 1024) && editSizes.reduce((sum, size) => sum + size, 0) <= limit;
  const disabledEdit = busy || reading || loadingEditor || pending.current.size > 0 || !canEdit || !!workspace?.blocked || !!workspace?.fileError || stale || !editorCurrent;
  const selectedCandidates = candidates.filter(row => row.selected && !row.issue), selectedBytes = selectedCandidates.reduce((sum, row) => sum + row.file.size, 0);
  const candidateValid = selectedCandidates.length > 0 && selectedCandidates.length <= 40 && selectedBytes <= limit;

  async function refresh() {
    if (polling.current) return; polling.current = true; const n = ++sequence.current;
    try {
      const next = await api<CodeState>('/code-workspaces/state?proposalId=' + encodeURIComponent(proposal.id), 'GET', undefined, AbortSignal.timeout(15000), true);
      if (!alive.current || n !== sequence.current) return;
      last.current = next; setState(next); readBlocked.current = false;
      if (!selectedRef.current && next.workspaces.length) { selectedRef.current = next.workspaces[0].id; setSelected(next.workspaces[0].id); }
    } catch (e) { if (alive.current && n === sequence.current) { readBlocked.current = true; setError('读取状态失败，已显示的数据可能过期：' + (e as Error).message); } }
    finally { polling.current = false; }
  }
  useEffect(() => {
    alive.current = true;
    const update = () => { if (alive.current) { setBusy(scope.mainBusy); setReading(scope.reading); setSafetyBusy([...scope.safety]); setPendingEpoch(value => value + 1); } };
    scope.listeners.add(update); update();
    return () => { alive.current = false; scope.listeners.delete(update); sequence.current++; fileSequence.current++; };
  }, [scope]);
  useEffect(() => {
    if (!open) return;
    readBlocked.current = false; void refresh();
    const managementChanged = () => { readBlocked.current = false; void refresh(); };
    window.addEventListener('duli-management-changed', managementChanged);
    const timer = window.setInterval(() => { if (!document.hidden && !readBlocked.current && (last.current?.component.installing || last.current?.runs.some(run => run.status === 'preparing' || run.status === 'running'))) void refresh(); }, 1500);
    return () => { window.clearInterval(timer); window.removeEventListener('duli-management-changed', managementChanged); };
  }, [open, proposal.id]);
  async function loadEditor(id: string) {
    const n = ++fileSequence.current; setLoadingEditor(true); setError('');
    try {
      const value = await api<{ workspace: CodeWorkspace; files: CodeFile[] }>('/code-workspaces/' + encodeURIComponent(id));
      if (value.workspace.id !== id) throw Error('返回的工作副本与所选副本不一致。');
      const entries = await Promise.all(value.files.map(async file => [file.path, await decodeFile(file)] as const));
      if (!alive.current || n !== fileSequence.current || selectedRef.current !== id) return;
      const before = Object.fromEntries(entries); setEditor({ id, revision: value.workspace.revision, hash: value.workspace.currentHash, before, after: { ...before }, files: value.files });
      setEditPath(entries[0]?.[0] ?? ''); setTests([]); setContractId(''); setAck(false);
    } catch (e) { if (alive.current && n === fileSequence.current && selectedRef.current === id) { setEditor(null); setError('读取工作副本失败：' + (e as Error).message); } }
    finally { if (alive.current && n === fileSequence.current) setLoadingEditor(false); }
  }
  useEffect(() => { if (open && selected && editor?.id !== selected) void loadEditor(selected); }, [open, selected]);
  function chooseWorkspace(id: string) {
    if (busy || reading || loadingEditor || id === selected) return;
    if (changed.length && !window.confirm('当前源码草稿尚未生成合同。切换工作副本将放弃这些未保存的编辑，继续吗？')) return;
    fileSequence.current++; selectedRef.current = id; setSelected(id); setEditor(null); setTests([]); setEditPath(''); setContractId(''); setAck(false);
  }
  function clearPending(path: string) { pending.current.delete(path); publish(scope); }
  async function mutate<T>(path: string, body: object, label: string, options: { operation?: boolean; safety?: boolean } = {}): Promise<T | undefined> {
    const safety = !!options.safety, operation = options.operation !== false;
    if (safety ? scope.safety.has(path) : scope.mainBusy) return;
    if (safety) scope.safety.add(path); else scope.mainBusy = true;
    publish(scope);
    setError(''); setNotice('');
    try {
      let payload = body;
      if (operation) {
        const serialized = JSON.stringify(body), old = pending.current.get(path);
        if (old && old.body !== serialized) throw Error("上次请求结果尚未确认；请重试上次操作或先核对记录。");
        if (!old && !safety && pending.current.size) throw Error("存在待确认操作，请先核对或重试上次操作。");
        const attempt = old ?? { operationId: crypto.randomUUID(), body: serialized, label, safety };
        pending.current.set(path, attempt); publish(scope); payload = { ...body, operationId: attempt.operationId };
      }
      const result = await api<T>(path, 'POST', payload);
      if (operation) clearPending(path);
      await refresh(); return result;
    } catch (e) {
      if (operation && e instanceof ApiError && e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status)) clearPending(path);
      if (alive.current) setError((e as Error).message); throw e;
    } finally {
      if (safety) scope.safety.delete(path); else scope.mainBusy = false;
      publish(scope);
    }
  }
  function resultFromMutation(path: string, result: unknown) {
    if (!alive.current || !result || typeof result !== 'object') return;
    const value = result as { id?: string };
    if (path === '/code-workspaces' && value.id) { selectedRef.current = value.id; setSelected(value.id); setEditor(null); setCandidates([]); setContractId(''); setNotice('工作快照已建立；源文件没有写回。'); }
    else if (path.endsWith('/previews') && value.id) { setContractId(value.id); setAck(false); setNotice('已生成固定命令合同，请核对完整内容后再批准。'); }
    else if (path.endsWith('/execute')) setNotice('执行请求已提交，请核对各阶段事实和资源状态。');
    else if (path.endsWith('/rollback')) { setNotice('已请求回退工作副本，请刷新并核对当前版本。'); if (selectedRef.current) void loadEditor(selectedRef.current); }
    else setNotice('操作已记录，请核对当前状态。');
  }
  async function retry(path: string, attempt: Attempt) {
    try { const result = await mutate(path, JSON.parse(attempt.body), attempt.label, { safety: attempt.safety }); resultFromMutation(path, result); } catch { /* The original request remains visible when its result is unknown. */ }
  }
  async function create() {
    if (!candidateValid || !canEdit || name.trim().length < 2 || name.trim().length > 100 || scope.mainBusy || scope.reading || pending.current.size) return;
    if (changed.length && !window.confirm('建立新副本后会切换工作区，当前未生成合同的草稿将被放弃。继续吗？')) return;
    scope.reading = true; publish(scope); setError('');
    try {
      const files = await Promise.all(selectedCandidates.map(async row => {
        const bytes = new Uint8Array(await row.file.arrayBuffer());
        if (bytes.length !== row.file.size || bytes.length > 256 * 1024) throw Error('文件大小在读取时发生变化：' + row.path);
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { path: row.path, contentBase64: toBase64(bytes) };
      }));
      if (!alive.current) return;
      const path = '/code-workspaces', result = await mutate<CodeWorkspace>(path, { proposalId: proposal.id, decisionRevision: proposal.decisionRevision, contentHash: proposal.contentHash, name: name.trim(), files }, '建立工作快照');
      resultFromMutation(path, result);
    } catch (e) { if (alive.current) setError((e as Error).message); }
    finally { scope.reading = false; publish(scope); }
  }
  async function preview() {
    if (!workspace || !editor || !editorCurrent || !componentReady || !editsFit || !tests.length || tests.length > 10) return;
    const path = '/code-workspaces/' + encodeURIComponent(workspace.id) + '/previews';
    try { const result = await mutate<CodeContract>(path, { revision: editor.revision, changes: changed.map(file => ({ path: file, content: editor.after[file] })), testFiles: [...tests] }, '生成修改合同'); resultFromMutation(path, result); } catch { /* Shown above. */ }
  }
  async function control(current: CodeContract, action: 'approve' | 'execute' | 'revoke') {
    const path = '/code-workspaces/contracts/' + encodeURIComponent(current.id) + '/' + action;
    try { const result = await mutate(path, action === 'revoke' ? {} : { payloadHash: current.payloadHash, acknowledge: true }, action === 'approve' ? '批准合同' : action === 'execute' ? '执行合同' : '撤销合同', { operation: action !== 'revoke' }); resultFromMutation(path, result); } catch { /* Shown above. */ }
  }
  async function install(component: CodeComponent) {
    if (!installAck || !component.componentHash) return;
    try { await mutate('/code-workspaces/component/install', { componentHash: component.componentHash, acknowledge: true }, '准备运行组件', { operation: false }); setInstallAck(false); setNotice('已请求准备组件；进度以组件状态为准。'); } catch { /* Shown above. */ }
  }
  async function stop(run: CodeRun) {
    const key = 'stop:' + run.id; if (scope.safety.has(key)) return;
    scope.safety.add(key); publish(scope); setError('');
    try { await api('/code-workspaces/runs/' + encodeURIComponent(run.id) + '/stop', 'POST', {}, undefined, true); setNotice('已请求停止；是否停止以资源确认结果为准。'); await refresh(); }
    catch (e) { setError((e as Error).message); }
    finally { scope.safety.delete(key); publish(scope); }
  }
  async function cleanup(run: CodeRun) {
    if (!window.confirm('确认核对并清理此运行所属资源？清理只确认停止事实，不会把未知结果改为成功。')) return;
    const path = '/code-workspaces/runs/' + encodeURIComponent(run.id) + '/cleanup';
    try { const result = await mutate(path, { acknowledge: true }, '清理运行资源', { safety: true }); resultFromMutation(path, result); } catch { /* Shown above. */ }
  }
  async function rollback(run: CodeRun, current: CodeWorkspace) {
    if (!window.confirm('确认将当前工作副本回退到这次运行之前？原件不会写回，运行记录会保留。')) return;
    const path = '/code-workspaces/runs/' + encodeURIComponent(run.id) + '/rollback';
    try { const result = await mutate<CodeWorkspace>(path, { currentHash: current.currentHash, acknowledge: true }, '回退工作副本'); resultFromMutation(path, result); } catch { /* Shown above. */ }
  }
  async function download(current: CodeWorkspace, baseline: boolean) {
    try {
      const response = await fetch('/api/code-workspaces/' + encodeURIComponent(current.id) + (baseline ? '/baseline-archive' : '/archive'));
      if (!response.ok) { const value = await response.json().catch(() => null); throw Error(value?.message ?? '下载未通过校验。'); }
      const url = URL.createObjectURL(await response.blob()), anchor = document.createElement('a'); anchor.href = url; anchor.download = (current.name.replace(/[^\p{L}\p{N}._-]+/gu, '-') || 'source') + (baseline ? '-baseline.zip' : '-workspace.zip'); document.body.appendChild(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError((e as Error).message); }
  }

  return <section className="cw-workbench">
    <button type="button" className="cw-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}><span><small>SOURCE / TEST</small><strong>源码工作副本与固定测试</strong><em>选择文件，核对修改，再执行</em></span><b>{open ? '收起 −' : '打开 +'}</b></button>
    {open && <div className="cw-body">
      <p className="cw-intro">只处理你选择的 UTF-8 文件和应用内工作副本；不会写回原件，也不会调用模型。测试可自行退出或跳过，进程返回 0 不代表修复有效，仍需在反馈中记录人工验证。</p>
      {error && <p className="cw-error" role="alert">{error}</p>}{notice && <p className="cw-notice" role="status">{notice}</p>}
      {pending.current.size > 0 && <div className="cw-warning" data-epoch={pendingEpoch}><strong>有结果尚未确认的请求</strong><p>可按原内容和同一操作 ID 重试，或刷新核对记录后明确结束待确认。整页重载后请核对服务端记录，不会自动换 ID 重发。</p>{[...pending.current.entries()].map(([path, attempt]) => <div className="cw-actions" key={path}><span>{attempt.label} · {attempt.operationId}</span><button type="button" disabled={attempt.safety ? safetyBusy.includes(path) : busy || reading} onClick={() => void retry(path, attempt)}>重试上次操作</button><button type="button" disabled={busy || reading || safetyBusy.includes(path)} onClick={() => { if (window.confirm('确认已刷新并核对实际工作副本、合同和运行记录？结束待确认不会撤销已发生的操作。')) { clearPending(path); setError(''); } }}>已核对，结束待确认</button></div>)}</div>}
      {!canEdit && <p className="cw-warning">当前提案不是可执行的已批准版本；仍可查看已有副本和执行记录。</p>}
      <div className="cw-component"><div><h4>固定源码运行组件</h4><p>{state?.component.message ?? '展开后读取运行组件状态。'}</p></div><div className="cw-component-state"><span className={'cw-badge ' + (state?.component.installed ? 'is-ready' : '')}>{state?.component.installing ? '准备中' : state?.component.installed ? '组件已就绪' : '未准备'}</span><small>Node {state?.component.nodeVersion ?? '24.22.2'} · TypeScript {state?.component.typescriptVersion ?? '5.9.3'}</small></div>
        {state && !state.available && <p className="cw-warning cw-wide">当前不能执行：{state.reason || '本机执行环境未就绪'}。已有工作副本仍可查看。</p>}
        {state?.component.available && !state.component.installed && <div className="cw-install cw-wide"><p>将下载公开的固定版本工具并准备本机镜像，不上传所选源码。</p><label className="cw-check"><input type="checkbox" checked={installAck} onChange={e => setInstallAck(e.target.checked)}/>我同意准备此固定运行组件。</label><button type="button" disabled={busy || reading || !installAck || state.component.installing} onClick={() => void install(state.component)}>准备组件</button></div>}
      </div>
      <div className="cw-card cw-import"><div className="cw-section-title"><div><span className="cw-kicker">01 / SNAPSHOT</span><h4>选择源码快照</h4></div><span className="cw-counter">{selectedCandidates.length} / 40 · {(selectedBytes / 1024).toFixed(1)} / 1024 KiB</span></div><p>先查看并勾选清单，再读取文件建立副本。支持 .ts、.mts、.js、.mjs 和 .json fixture；最多 40 个，总计 1 MiB，单个 256 KiB。</p><div className="cw-pickers"><label>选择多个文件<input type="file" multiple accept=".ts,.mts,.js,.mjs,.json" disabled={busy || reading || !canEdit} onChange={e => { if (e.target.files) setCandidates(listCandidates(e.target.files)); e.currentTarget.value = ''; }}/></label><label>选择目录<input type="file" multiple {...({ webkitdirectory: '' } as Record<string, string>)} disabled={busy || reading || !canEdit} onChange={e => { if (e.target.files) setCandidates(listCandidates(e.target.files)); e.currentTarget.value = ''; }}/></label></div><p className="cw-muted">仅处理选择器交付的文件字节；不会扫描其他宿主路径，也不声称核查原文件链接或 inode。</p>
        {!!candidates.length && <div className="cw-candidates" aria-label="待选文件清单">{candidates.map((row, index) => <label className={'cw-file-row' + (row.issue ? ' is-invalid' : '')} key={index}><input type="checkbox" checked={row.selected} disabled={busy || reading || !!row.issue} onChange={e => setCandidates(items => items.map((item, i) => i === index ? { ...item, selected: e.target.checked } : item))}/><span><strong>{row.path}</strong>{row.issue && <small>{row.issue}</small>}</span><small>{(row.file.size / 1024).toFixed(1)} KiB</small></label>)}</div>}
        <div className="cw-actions"><label className="cw-name">副本名称<input minLength={2} maxLength={100} value={name} disabled={busy || reading || !canEdit} onChange={e => setName(e.target.value)}/></label><button type="button" disabled={busy || reading || !canEdit || !candidateValid || name.trim().length < 2 || pending.current.size > 0} onClick={() => void create()}>{reading ? '正在读取所选文件…' : '建立工作快照'}</button></div>{!!candidates.length && !candidateValid && <p className="cw-warning">请选择 1–40 个受支持文件，总大小不超过 1 MiB。</p>}
      </div>
      <div className="cw-card"><div className="cw-section-title"><div><span className="cw-kicker">02 / EDIT</span><h4>修改与测试清单</h4></div><button type="button" disabled={busy || reading} onClick={() => { readBlocked.current = false; void refresh(); }}>刷新状态</button></div><label>工作副本<select aria-label="源码工作副本" value={selected} disabled={busy || reading || loadingEditor} onChange={e => chooseWorkspace(e.target.value)}><option value="">请选择工作副本</option>{state?.workspaces.map(item => <option value={item.id} key={item.id}>{item.name} · v{item.revision}{item.blocked ? ' · 已冻结' : ''}</option>)}</select></label>
        {loadingEditor && <p className="cw-muted">正在读取并核对文件摘要…</p>}
        {workspace && <><p className="cw-hashes">当前版本 v{workspace.revision} · 当前摘要 {workspace.currentHash}<br/>基线摘要 {workspace.sourceHash}</p><div className="cw-actions"><button type="button" onClick={() => void download(workspace, false)}>下载当前 ZIP</button><button type="button" onClick={() => void download(workspace, true)}>下载基线 ZIP</button><button type="button" disabled={busy || reading || loadingEditor} onClick={() => { if (changed.length && !window.confirm('重新读取会放弃当前未保存的源码草稿，继续吗？')) return; void loadEditor(workspace.id); }}>重新读取副本</button></div>
          {workspace.fileError && <p className="cw-error">副本文件校验失败：{workspace.fileError}</p>}{workspace.blocked && <p className="cw-warning">此副本因运行结果或资源状态未确认而冻结。请先核对运行记录。</p>}{stale && <p className="cw-warning">副本关联的是旧提案评审版本。历史记录与下载保留，新操作需使用当前批准版本。</p>}{editor && !editorCurrent && <p className="cw-warning">副本版本或摘要已变化；当前草稿不会提交到新版本。请核对后重新读取。</p>}
          {editor && <div className="cw-editor"><div className="cw-file-list" aria-label="工作副本文件">{editor.files.map(file => <button type="button" key={file.path} className={editPath === file.path ? 'is-current' : ''} disabled={busy || reading || loadingEditor} onClick={() => setEditPath(file.path)}><span>{file.path}</span><small>{editor.after[file.path] !== editor.before[file.path] ? '已修改' : short(file.sha256)}</small></button>)}</div><div className="cw-file-content">{editPath && <><div className="cw-section-title"><strong>{editPath}</strong><span className="cw-counter">{editor.after[editPath] !== editor.before[editPath] ? '将完整替换' : '未修改'}</span></div><div className="cw-source-pair"><label>当前完整内容<pre>{editor.before[editPath] || '（空文件）'}</pre></label><label>拟议完整内容<textarea aria-label={'编辑 ' + editPath} spellCheck={false} maxLength={256 * 1024} value={editor.after[editPath]} disabled={disabledEdit} onChange={e => setEditor(value => value && value.id === selectedRef.current ? { ...value, after: { ...value.after, [editPath]: e.target.value } } : value)}/></label></div><p className="cw-muted">全文替换；编辑器可能调整行尾，请以合同中的完整修改前后内容为准。</p>{!editsFit && <p className="cw-warning">修改后的文件超过大小限制：单个最多 256 KiB，总计最多 1 MiB。</p>}</>}</div></div>}
          {editor && <div className="cw-tests"><h5>明确选择测试文件 <span>{tests.length} / 10</span></h5><p>仅选择 .test 或 .spec 文件；测试文件本身如有修改，也会显示在合同差异中。</p>{editor.files.filter(file => testPath(file.path)).length ? editor.files.filter(file => testPath(file.path)).map(file => <label className="cw-check" key={file.path}><input type="checkbox" checked={tests.includes(file.path)} disabled={disabledEdit || (!tests.includes(file.path) && tests.length >= 10)} onChange={e => setTests(items => e.target.checked ? [...items, file.path] : items.filter(path => path !== file.path))}/>{file.path}{editor.after[file.path] !== editor.before[file.path] && <span className="cw-changed">已修改</span>}</label>) : <p className="cw-warning">没有可选测试文件；请在快照中包含 .test 或 .spec 文件。</p>}<button type="button" disabled={disabledEdit || !editsFit || !componentReady || tests.length < 1 || tests.length > 10 || pending.current.size > 0} onClick={() => void preview()}>预览完整修改合同</button><small>可不修改文件，直接测试当前快照。</small></div>}
        </>}
      </div>
      {workspace && <SourceCandidatesPanel key={workspace.id} workspace={workspace}
        disabled={busy || reading || loadingEditor || pending.current.size > 0}
        canEdit={canEdit && !stale}
        canVerify={canEdit}
        beforeAdopt={() => !changed.length || window.confirm('当前编辑区有未生成合同的草稿。采用候选会另建合同，草稿仍保留。继续采用吗？')}
        onBusyChange={value => { scope.mainBusy = value; publish(scope); }}
        onAdopted={async value => {
          await refresh();
          if (!alive.current || selectedRef.current !== value.workspaceId) return;
          setContractId(value.id); setAck(false);
          setNotice('已打开候选关联合同，请在下方核对并独立批准。');
        }}/ >}
      {workspace && <div className="cw-card"><div className="cw-section-title"><div><span className="cw-kicker">03 / REVIEW</span><h4>核对并执行合同</h4></div><span className="cw-counter">修改前后按全文列示</span></div><label>合同<select aria-label="源码修改合同" value={contractId} disabled={busy || reading} onChange={e => { setContractId(e.target.value); setAck(false); }}><option value="">选择合同</option>{state?.contracts.filter(item => item.workspaceId === workspace.id).map(item => <option value={item.id} key={item.id}>{contractLabel[item.status]} · {date(item.createdAt)} · {short(item.payloadHash)}</option>)}</select></label>
        {contract ? <div className="cw-contract"><div className="cw-contract-head"><span className="cw-badge">{contractLabel[contract.status]}</span><span>副本 v{contract.workspaceRevision} · 有效至 {date(contract.expiresAt)}</span></div><p className="cw-hashes">修改前 {contract.beforeHash}<br/>预期修改后 {contract.afterHash}<br/>合同 {contract.payloadHash}</p>{contract.changes.length ? contract.changes.map(change => <div className="cw-change" key={change.path}><h5>{change.path} {testPath(change.path) && <span className="cw-changed">测试文件已修改</span>}</h5><div className="cw-source-pair"><div><strong>修改前完整内容</strong><pre>{change.beforeText || '（空文件）'}</pre><small>{change.beforeHash}</small></div><div><strong>修改后完整内容</strong><pre>{change.afterText || '（空文件）'}</pre><small>{change.afterHash}</small></div></div></div>) : <p className="cw-muted">此合同不修改文件，仅测试当前工作快照。</p>}
          <div className="cw-contract-facts"><div><strong>明确测试清单</strong><ul>{contract.testFiles.map(path => <li key={path}>{path}</li>)}</ul></div><div><strong>固定执行边界</strong><p>Node {state?.component.nodeVersion ?? '24.22.2'} · TypeScript {state?.component.typescriptVersion ?? '5.9.3'}<br/>禁网 · 无宿主目录挂载 · 不安装用户 npm 依赖或运行用户 scripts<br/>内存 {contract.limits.memoryMiB} MiB · CPU {contract.limits.cpus} · 进程 {contract.limits.pids}<br/>每阶段 {contract.limits.phaseSeconds} 秒 · 总计 {contract.limits.totalSeconds} 秒 · 每阶段日志上限 {Math.round(contract.limits.logBytesPerPhase / 1024)} KiB</p></div></div><details><summary>查看固定编译与测试命令</summary><p className="cw-muted">仅支持 Node 内置模块；不读取用户项目的 npm 配置或依赖。</p><pre>{JSON.stringify(contract.commands, null, 2)}</pre><small>配方 {contract.recipeVersion} · 组件 {contract.componentHash}<br/>监督器 {contract.supervisorHash} · 镜像 {contract.imageId}</small></details>{!contractCurrent && ['preview', 'approved'].includes(contract.status) && <p className="cw-warning">合同已过期，或副本、组件／监督器身份已变化；请重新预览。</p>}<label className="cw-check"><input type="checkbox" checked={ack} disabled={busy || reading} onChange={e => setAck(e.target.checked)}/>我已核对完整修改、测试文件和固定命令；只授权对工作副本执行。</label><div className="cw-actions">{contract.status === 'preview' && <button type="button" disabled={busy || reading || !ack || !canEdit || stale || !!workspace.blocked || !!workspace.fileError || !componentReady || !contractCurrent || pending.current.size > 0} onClick={() => void control(contract, 'approve')}>批准此合同</button>}{contract.status === 'approved' && <button type="button" disabled={busy || reading || !ack || !canEdit || stale || !!workspace.blocked || !!workspace.fileError || !componentReady || !contractCurrent || pending.current.size > 0} onClick={() => void control(contract, 'execute')}>执行修改与测试</button>}{['preview', 'approved'].includes(contract.status) && <button type="button" disabled={busy || reading} onClick={() => void control(contract, 'revoke')}>撤销合同</button>}</div></div> : <p className="cw-empty">预览后在此核对合同；批准建议本身不会执行代码。</p>}
      </div>}
      <div className="cw-card cw-runs"><div className="cw-section-title"><div><span className="cw-kicker">04 / RUNS</span><h4>执行与资源事实</h4></div><span className="cw-counter">固定命令结果 · 非修复验收</span></div>{!state?.runs.filter(run => !selected || run.workspaceId === selected).length ? <p className="cw-empty">暂无执行记录。</p> : state.runs.filter(run => !selected || run.workspaceId === selected).map(run => {
        const current = state.workspaces.find(item => item.id === run.workspaceId), canRollback = run.kind !== 'rollback' && !!current && run.beforeHash !== run.afterHash && run.snapshotApplied === true && run.stopConfirmed && !run.rolledBackAt && current.currentHash === run.afterHash && current.revision === run.workspaceRevision + 1;
        return <article className="cw-run" key={run.id}><div className="cw-run-head"><div><strong>{run.kind === 'rollback' ? (run.status === 'passed' ? "工作副本回退已核对" : '工作副本回退 · ' + runLabel[run.status]) : runLabel[run.status]}</strong><small>{date(run.createdAt)} · {run.id}</small></div><span className={'cw-badge ' + (run.status === 'unknown' ? 'is-unknown' : '')}>{phaseProgress[run.phase] ?? run.phase}</span></div><div className="cw-run-facts"><span>工作副本修改已应用 <b>{yesNo(run.snapshotApplied)}</b></span><span>资源停止已确认 <b>{yesNo(run.stopConfirmed)}</b></span><span>回退时间 <b>{date(run.rolledBackAt)}</b></span><span>清理时间 <b>{date(run.cleanupAt)}</b></span></div><p className="cw-hashes">运行前 v{run.workspaceRevision} · {run.beforeHash}<br/>预期运行后 {run.afterHash}{run.error && <><br/>说明：{run.error}</>}</p>
          {run.result?.phases.length ? <div className="cw-phases">{run.result.phases.map(phase => <div className="cw-phase" key={phase.phase}><strong>{phaseLabel[phase.phase]}</strong><span>退出码 {phase.exitCode === null ? '未知' : phase.exitCode} · 自然退出 {yesNo(phase.naturalExit)} · OOM {yesNo(phase.oomKilled)}</span><small>容器 {short(phase.containerId)} · 命令摘要 {short(phase.commandHash)}</small></div>)}</div> : <p className="cw-muted">尚无可核对的阶段退出事实。</p>}
          {run.result && <details><summary>资源与停止证据</summary><p className="cw-muted">结果原因：{run.result.reason ?? '未记录'} · 资源停止确认：{yesNo(run.result.stopConfirmed)}</p>{run.result.resources.containers.map(resource => <p className="cw-hashes" key={resource.name}>容器 {resource.name} · {short(resource.id)} · 已移除 {yesNo(resource.removed)}</p>)}{run.result.resources.volumes.map(resource => <p className="cw-hashes" key={resource.name}>卷 {resource.name} · 已移除 {yesNo(resource.removed)}</p>)}</details>}
          <details className="cw-logs"><summary>展开不可信输出日志（{run.logs.length} 段）</summary><p className="cw-muted">以下是容器输出的文本，可能被测试代码伪造；不用于判定成功或解析 TAP 计数。</p>{run.logs.length ? run.logs.map((log, index) => <div key={index}><small>{phaseLabel[log.phase]} · {log.stream}</small><pre>{log.text}</pre></div>) : <p className="cw-muted">暂无输出。</p>}</details>
          <div className="cw-actions">{['preparing', 'running'].includes(run.status) && <button type="button" disabled={safetyBusy.includes('stop:' + run.id)} onClick={() => void stop(run)}>请求停止</button>}{(!run.stopConfirmed || run.status === 'unknown') && <button type="button" disabled={safetyBusy.includes('/code-workspaces/runs/' + run.id + '/cleanup')} onClick={() => void cleanup(run)}>核对并清理资源</button>}{canRollback && current && <button type="button" disabled={busy || reading || pending.current.size > 0} onClick={() => void rollback(run, current)}>回退本次工作副本</button>}</div>
        </article>;
      })}<p className="cw-muted">完成固定命令不代表修复有效；请在上方反馈提案中另行记录用户验证。</p></div>
    </div>}
  </section>;
}
