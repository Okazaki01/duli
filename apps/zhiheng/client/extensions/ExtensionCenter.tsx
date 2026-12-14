import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Box, Cable, FileText, PackagePlus, RefreshCw, Search } from 'lucide-react';
import type { ExtensionDetail, ExtensionPreview, ExtensionSnapshot, ExtensionSummary, McpProbe } from '../../shared/extensions';
import { api, useWorkspace } from '../workspace';
import CliPanel from './CliPanel';
import './extensions.css';

type Kind = 'plugin' | 'mcp' | 'skill' | 'cli';
type EngineFilter = 'all' | 'dsh';
const kinds: { id: Kind; title: string; subtitle: string }[] = [
  { id: 'plugin', title: 'Plugin', subtitle: '技能与连接的组合包' },
  { id: 'mcp', title: 'MCP', subtitle: '连接外部服务' },
  { id: 'skill', title: 'Skill', subtitle: '为本轮对话添加技能' },
  { id: 'cli', title: 'CLI tool', subtitle: '本机命令行工具' },
];
const engineName = (engine: string) => engine === 'dsh' ? 'DSH' : '已移除的执行器';
const kindName = (kind: Kind) => kind === 'plugin' ? 'Plugin' : kind === 'mcp' ? 'MCP' : 'Skill';
const statusName = (item: ExtensionSummary) => item.removed ? '已卸载' : item.enabled ? '已启用' : '已停用';
const displayDate = (value: string) => Number.isNaN(Date.parse(value)) ? '—' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));

// The API returns a redacted address; do not expose query strings even if a
// service accidentally returns one. No MCP credential values are displayed.
function safeAddress(address: string) {
  if (!address) return '未提供地址';
  try {
    const parsed = new URL(address);
    parsed.username = ''; parsed.password = ''; parsed.search = ''; parsed.hash = '';
    return parsed.origin + (parsed.pathname === '/' ? '' : ' / 路径已隐藏');
  } catch { return address.split(/[?#]/, 1)[0]; }
}

function ExtensionContents({ item, skills, onProbe, probeBusy, probeAck, setProbeAck }: {
  item: ExtensionSummary; skills: { id: string; name: string; instructions: string }[];
  onProbe?: (serverId: string) => void; probeBusy?: boolean; probeAck?: string; setProbeAck?: (value: string) => void;
}) {
  return <div className="ext-contents">
    <div className="ext-facts"><span>作者 <strong>{item.author}</strong></span><span>适用环境 <strong>{item.engines.map(engineName).join(' / ')}</strong></span><span>版本 <strong>{item.version}</strong></span></div>
    <p className="ext-hash">内容摘要 SHA-256：{item.hash}</p>
    {skills.length > 0 && <section><h3>技能内容</h3><p>技能是提供给 AI 的文字指引，不会自动获得工具权限。</p>{skills.map(skill => <details className="ext-disclosure" key={skill.id}><summary>{skill.name} <small>查看完整正文</small></summary><pre>{skill.instructions}</pre></details>)}</section>}
    {item.mcpServers.length > 0 && <section><h3>MCP 连接</h3><p>仅显示地址和凭据字段名，不显示凭据值。连接检查只进行初始化和工具发现，不执行工具。</p>{item.mcpServers.map(server => <article className="ext-server" key={server.id}>
      <div className="ext-server-heading"><strong>{server.name}</strong><span>{server.transport === 'http' ? 'HTTP Streamable' : server.transport === 'stdio' ? 'STDIO · 仅登记' : '旧 SSE · 仅登记'}</span></div>
      <p>{server.transport === 'stdio' ? '本地命令已登记，暂不执行。' : '地址：' + safeAddress(server.address)}</p><p>凭据字段：{server.credentialNames.length ? server.credentialNames.join('、') : '无'}</p>
      {server.probe && <ProbeResult result={server.probe} />}
      {onProbe && !item.removed && server.transport === 'http' && <div className="ext-probe"><label><input type="checkbox" checked={probeAck === server.id} disabled={probeBusy || !item.enabled} onChange={e => setProbeAck?.(e.target.checked ? server.id : '')} />允许连接此服务并读取工具清单</label><button type="button" disabled={!item.enabled || probeBusy || probeAck !== server.id} onClick={() => onProbe(server.id)}>检查连接</button>{!item.enabled && <small>请先启用扩展，再检查连接。</small>}</div>}
      {server.transport !== 'http' && <p className="ext-subtle">此类型目前仅保存配置，暂不执行或连接。</p>}
    </article>)}</section>}
  </div>;
}

function ProbeResult({ result }: { result: McpProbe }) {
  return <details className="ext-disclosure"><summary>最近检查：{result.status === 'passed' ? '已连接' : '未通过'} · {displayDate(result.at)}</summary><p>{result.message}</p>{result.serverName && <p>服务：{result.serverName}{result.protocolVersion ? ' · 协议 ' + result.protocolVersion : ''}</p>}{result.status === 'passed' && <><p>发现 {result.tools.length} 个工具；这里仅展示清单，尚未接入通用调用。</p>{result.tools.map((tool, index) => <details className="ext-tool" key={index}><summary>{tool.name}</summary><p>{tool.description || '没有说明'}</p><pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre></details>)}</>}</details>;
}

export default function ExtensionCenter() {
  const workspace = useWorkspace();
  const [snapshot, setSnapshot] = useState<ExtensionSnapshot | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [kind, setKind] = useState<Kind>('plugin'), [engine, setEngine] = useState<EngineFilter>('all');
  const [search, setSearch] = useState(''), [showRemoved, setShowRemoved] = useState(false);
  const [selected, setSelected] = useState(''), [detail, setDetail] = useState<ExtensionDetail | null>(null), [detailLoading, setDetailLoading] = useState(false), [detailError, setDetailError] = useState('');
  const [preview, setPreview] = useState<ExtensionPreview | null>(null), [previewName, setPreviewName] = useState('');
  const [previewAck, setPreviewAck] = useState(false), [actionAck, setActionAck] = useState(false), [probeAck, setProbeAck] = useState(''), [busy, setBusy] = useState('');
  const [action, setAction] = useState<'enable' | 'disable' | 'remove' | 'restore' | null>(null);
  const operation = useRef(''), mounted = useRef(false), detailSequence = useRef(0), input = useRef<HTMLInputElement>(null);

  async function refresh() {
    setLoading(true);
    try { const value = await api<ExtensionSnapshot>('/extensions', 'GET', undefined, AbortSignal.timeout(10000)); if (mounted.current) { setSnapshot(value); setError(''); } }
    catch (e) { if (mounted.current) setError('读取扩展失败：' + (e as Error).message); }
    finally { if (mounted.current) setLoading(false); }
  }
  async function openDetail(key: string) {
    const sequence = ++detailSequence.current; setSelected(key); setDetail(null); setDetailError(''); setDetailLoading(true); setAction(null); setActionAck(false); setProbeAck('');
    try { const value = await api<ExtensionDetail>('/extensions/' + encodeURIComponent(key), 'GET', undefined, AbortSignal.timeout(10000)); if (mounted.current && sequence === detailSequence.current) setDetail(value); }
    catch (e) { if (mounted.current && sequence === detailSequence.current) setDetailError('读取详情失败：' + (e as Error).message); }
    finally { if (mounted.current && sequence === detailSequence.current) setDetailLoading(false); }
  }
  useEffect(() => { mounted.current = true; void refresh(); return () => { mounted.current = false; detailSequence.current++; }; }, []);
  const items = useMemo(() => (snapshot?.items ?? []).filter(item => item.kind === kind && item.removed === showRemoved && (engine === 'all' || item.engines.includes(engine)) && [item.name, item.description, item.author, item.id].join(' ').toLowerCase().includes(search.trim().toLowerCase())), [snapshot, kind, showRemoved, engine, search]);
  const builtins = useMemo(() => (snapshot?.builtins ?? []).filter(item => !showRemoved && item.kind === kind && engine === 'all' && [item.name, item.description, item.id].join(' ').toLowerCase().includes(search.trim().toLowerCase())), [snapshot, kind, showRemoved, engine, search]);
  const path = (key: string) => '/extensions/' + encodeURIComponent(key);

  async function chooseFile(file?: File) {
    if (!file || busy) return;
    if (file.size > 1024 * 1024) { setError('文件不能超过 1 MiB，请选择较小的文件。'); return; }
    if (!workspace.beginMutation()) return;
    setBusy('preview'); setError(''); setNotice(''); setPreview(null); setPreviewName(file.name); setSelected(''); setDetail(null); setPreviewAck(false); operation.current = '';
    try {
      const contents = await file.text();
      const value = await api<ExtensionPreview>('/extensions/preview', 'POST', { filename: file.name, contents }, AbortSignal.timeout(15000));
      if (mounted.current) { setPreview(value); operation.current = crypto.randomUUID(); }
    } catch (e) { if (mounted.current) setError('无法预览此文件：' + (e as Error).message); }
    finally { if (mounted.current) setBusy(''); workspace.endMutation(); if (input.current) input.current.value = ''; }
  }
  async function install() {
    if (!preview || !previewAck || busy || !operation.current || !workspace.beginMutation()) return;
    setBusy('import'); setError(''); setNotice('');
    try {
      const result = await api<{ key: string; reused: boolean }>('/extensions/import', 'POST', { previewId: preview.previewId, fingerprint: preview.fingerprint, operationId: operation.current, acknowledge: true }, AbortSignal.timeout(15000));
      if (mounted.current) { setPreview(null); setPreviewAck(false); operation.current = ''; setShowRemoved(false); setKind(preview.item.kind); setEngine('all'); setSearch(''); setNotice(result.reused ? '已确认上次导入结果，当前状态请查看详情。' : '导入完成，扩展默认停用。请核对后再启用。'); await refresh(); await openDetail(result.key); }
    } catch (e) { if (mounted.current) setError('导入未确认：' + (e as Error).message + '。可保留当前预览重试同一次操作。'); }
    finally { if (mounted.current) setBusy(''); workspace.endMutation(); }
  }
  async function applyAction() {
    if (!detail || !action || !actionAck || busy || !workspace.beginMutation()) return;
    const current = detail, selectedAction = action;
    setBusy('action'); setError(''); setNotice('');
    try {
      if (selectedAction === 'remove') await api(path(current.key), 'DELETE', { revision: current.revision, acknowledge: true }, AbortSignal.timeout(15000));
      else if (selectedAction === 'restore') await api(path(current.key) + '/restore', 'POST', { revision: current.revision, acknowledge: true }, AbortSignal.timeout(15000));
      else await api(path(current.key) + '/enabled', 'PUT', { revision: current.revision, enabled: selectedAction === 'enable', acknowledge: true }, AbortSignal.timeout(15000));
      if (mounted.current) { setShowRemoved(selectedAction === 'remove'); setNotice(selectedAction === 'remove' ? '已卸载，可在“已卸载”中恢复。' : selectedAction === 'restore' ? '已恢复，扩展保持停用。' : selectedAction === 'enable' ? '已启用。相同标识的旧版本会停用。' : '已停用。'); await refresh(); await openDetail(current.key); }
    } catch (e) { if (mounted.current) { setError('操作未确认：' + (e as Error).message + '。请刷新并核对当前状态。'); await refresh(); await openDetail(current.key); } }
    finally { if (mounted.current) setBusy(''); workspace.endMutation(); }
  }
  async function probe(serverId: string) {
    if (!detail || !detail.enabled || detail.removed || probeAck !== serverId || busy || !workspace.beginMutation()) return;
    const current = detail;
    setBusy('probe'); setError(''); setNotice('');
    try {
      const result = await api<McpProbe>(path(current.key) + '/mcp/' + encodeURIComponent(serverId) + '/probe', 'POST', { revision: current.revision, hash: current.hash, acknowledge: true }, AbortSignal.timeout(30000));
      if (mounted.current) { setNotice(result.status === 'passed' ? '连接检查完成，已读取工具清单。' : '连接检查未通过，请查看详情。'); await refresh(); await openDetail(current.key); }
    } catch (e) { if (mounted.current) setError('连接检查未完成：' + (e as Error).message); }
    finally { if (mounted.current) setBusy(''); workspace.endMutation(); }
  }

  return <div className="ext-center">
    <header className="ext-hero"><div><span className="ext-eyebrow">DULI / EXTENSIONS</span><h1>扩展中心</h1><p>把需要的技能和连接带进独砺。导入后先查看内容，再由你决定是否启用。</p></div><div className="ext-hero-actions"><button type="button" disabled={!!busy} onClick={() => void refresh()}><RefreshCw size={15} />刷新</button><button type="button" className="ext-primary" disabled={!!busy} onClick={() => input.current?.click()}><PackagePlus size={16} />导入扩展</button><input ref={input} type="file" accept=".md,.json,application/json,text/markdown" hidden onChange={e => void chooseFile(e.target.files?.[0])} /></div></header>
    <div className="ext-types" role="tablist" aria-label="扩展类型">{kinds.map(item => <button type="button" role="tab" aria-selected={kind === item.id} key={item.id} disabled={!!busy} onClick={() => { setKind(item.id); setSelected(''); setDetail(null); setAction(null); }}><span>{item.title}</span><small>{item.subtitle}</small></button>)}</div>
    {error && <div className="ext-alert" role="alert">{error}<button type="button" aria-label="关闭提示" onClick={() => setError('')}>×</button></div>}{notice && <div className="ext-notice" role="status">{notice}<button type="button" aria-label="关闭提示" onClick={() => setNotice('')}>×</button></div>}
    {preview && <section className="ext-preview"><div className="ext-section-heading"><div><span className="ext-eyebrow">REVIEW / IMPORT</span><h2>导入前核对</h2><p>{previewName} · {kindName(preview.item.kind)} · {preview.existing ? '此版本已有记录' : '新扩展'} · 预览有效至 {displayDate(preview.expiresAt)}</p></div><button type="button" disabled={!!busy} onClick={() => { setPreview(null); setPreviewAck(false); operation.current = ''; }}>关闭预览</button></div><h3>{preview.item.name} · {preview.item.version}</h3><p>{preview.item.description}</p>{preview.notices.map((note, index) => <p className="ext-note" key={index}>{note}</p>)}<ExtensionContents item={preview.item} skills={preview.skillContents}/><label className="ext-confirm"><input type="checkbox" checked={previewAck} disabled={!!busy} onChange={e => setPreviewAck(e.target.checked)} />我已核对来源、技能正文与连接信息，同意导入到本机。</label><div className="ext-actions"><button type="button" className="ext-primary" disabled={!previewAck || !!busy} onClick={() => void install()}>{busy === 'import' ? '正在导入…' : '确认导入'}</button><span>导入后默认停用；不会自动运行外部服务。</span></div></section>}
    {kind === 'cli' ? <CliPanel/> : <div className="ext-layout"><aside className="ext-sidebar"><span className="ext-eyebrow">FILTER / 筛选</span><label>适用环境<select value={engine} onChange={e => setEngine(e.target.value as EngineFilter)}><option value="all">全部环境</option><option value="dsh">DSH</option></select></label><div className="ext-side-rule" /><button type="button" className={!showRemoved ? 'is-active' : ''} disabled={!!busy} onClick={() => { setShowRemoved(false); setSelected(''); setDetail(null); }}>已导入与内置</button><button type="button" className={showRemoved ? 'is-active' : ''} disabled={!!busy} onClick={() => { setShowRemoved(true); setSelected(''); setDetail(null); }}>已卸载</button><p>支持导入 SKILL.md、标准 MCP 配置 JSON 和独砺扩展包 JSON，单个文件不超过 1 MiB。</p></aside>
      <section className="ext-main"><div className="ext-main-head"><div><span className="ext-eyebrow">MY EXTENSIONS / {kind.toUpperCase()}</span><h2>{showRemoved ? '已卸载的扩展' : '你的 ' + kindName(kind)}</h2><p>{kind === 'plugin' ? 'Plugin 将技能与 MCP 连接组合在一起。' : kind === 'skill' ? '启用后，可在 DSH 对话中按需选择。' : '目前支持 HTTP 连接检查；通用 MCP 工具调用尚未接入。'}</p></div><label className="ext-search"><Search size={16}/><input aria-label="搜索扩展" placeholder="搜索名称、用途或作者" value={search} onChange={e => setSearch(e.target.value)}/></label></div>
        {loading && !snapshot ? <p className="ext-empty">正在读取扩展…</p> : !snapshot ? <div className="ext-empty">暂时无法读取扩展。<button type="button" onClick={() => void refresh()}>重试</button></div> : !items.length && !builtins.length ? <div className="ext-empty"><Box size={26}/><strong>{showRemoved ? '没有已卸载的扩展' : '这里还没有符合条件的扩展'}</strong><span>{showRemoved ? '卸载的版本会保留在这里，方便恢复。' : '可调整筛选，或导入自己的扩展文件。'}</span></div> : <div className="ext-grid">{builtins.map(item => <article className="ext-card ext-builtin" key={'builtin:' + item.id}><div className="ext-card-top"><span className="ext-card-icon"><Box size={18}/></span><span className="ext-state">内置 · {item.state}</span></div><h3>{item.name}</h3><p>{item.description}</p><button type="button" onClick={() => workspace.go(item.page)}>打开对应功能 <ArrowRight size={14}/></button></article>)}{items.map(item => <button type="button" className={'ext-card ext-card-button ' + (selected === item.key ? 'is-selected' : '')} key={item.key} disabled={!!busy} onClick={() => void openDetail(item.key)}><div className="ext-card-top"><span className="ext-card-icon">{item.kind === 'mcp' ? <Cable size={18}/> : item.kind === 'skill' ? <FileText size={18}/> : <Box size={18}/>}</span><span className={'ext-state ' + (item.enabled ? 'is-enabled' : '')}>{statusName(item)}</span></div><h3>{item.name}</h3><p>{item.description}</p><div className="ext-card-footer"><span>版本 {item.version} · {item.author}</span><span>查看详情 →</span></div></button>)}</div>}
        {selected && <section className="ext-detail"><div className="ext-section-heading"><div><span className="ext-eyebrow">DETAIL / 扩展详情</span><h2>{detail?.name ?? '扩展详情'}</h2></div><button type="button" disabled={!!busy} onClick={() => { detailSequence.current++; setSelected(''); setDetail(null); setAction(null); }}>关闭详情</button></div>{detailLoading ? <p>正在读取详情…</p> : detailError ? <p className="ext-alert">{detailError} <button type="button" onClick={() => void openDetail(selected)}>重试</button></p> : detail && <><p>{detail.description}</p><p className="ext-subtle">{statusName(detail)} · 标识 {detail.id} · 导入于 {displayDate(detail.installedAt)}</p><ExtensionContents item={detail} skills={detail.skillContents} onProbe={server => void probe(server)} probeBusy={!!busy} probeAck={probeAck} setProbeAck={setProbeAck}/><div className="ext-actions">{detail.removed ? <button type="button" disabled={!!busy} onClick={() => { setAction('restore'); setActionAck(false); }}>恢复扩展</button> : <><button type="button" disabled={!!busy} onClick={() => { setAction(detail.enabled ? 'disable' : 'enable'); setActionAck(false); }}>{detail.enabled ? '停用' : '启用'}</button><button type="button" disabled={!!busy} onClick={() => { setAction('remove'); setActionAck(false); }}>卸载</button></>}</div>{action && <div className="ext-action-confirm"><p>{action === 'enable' ? '启用后可在适用的对话中选择技能。相同标识的旧版本将停用。' : action === 'disable' ? '停用后，该技能将停止用于后续请求；正在使用它的会话需要重新选择。' : action === 'remove' ? '卸载后将停用此版本，之后可从“已卸载”恢复。' : '恢复后扩展仍处于停用状态，可核对后自行启用。'}</p><label className="ext-confirm"><input type="checkbox" checked={actionAck} disabled={!!busy} onChange={e => setActionAck(e.target.checked)}/>我已了解并确认此操作。</label><div className="ext-actions"><button type="button" className="ext-primary" disabled={!actionAck || !!busy} onClick={() => void applyAction()}>{busy === 'action' ? '正在处理…' : '确认' + (action === 'enable' ? '启用' : action === 'disable' ? '停用' : action === 'remove' ? '卸载' : '恢复')}</button><button type="button" disabled={!!busy} onClick={() => { setAction(null); setActionAck(false); }}>取消</button></div></div>}</>}</section>}
      </section></div>}
  </div>;
}
