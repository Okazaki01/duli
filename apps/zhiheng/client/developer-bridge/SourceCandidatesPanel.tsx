import { useEffect, useMemo, useRef, useState } from 'react';
import type { BridgeConnection, BridgeGrant, BridgePreview, BridgeState } from '../../shared/developer-bridge';
import type { CodeContract, CodeWorkspace } from '../../shared/code-workspace';
import type { SourceCandidateState } from '../../shared/source-candidates';
import { api, ApiError } from '../workspace';
import './source-candidates.css';

type Issued = { grant: BridgeGrant; connection: BridgeConnection };
type Pending = {
  kind: 'issue' | 'adopt' | 'verify';
  path: string;
  body: Record<string, unknown>;
  uncertain: boolean;
};
type WorkspaceSession = {
  pending?: Pending;
  issued?: Issued;
  recentContract?: CodeContract;
  busy: boolean;
  listeners: Set<() => void>;
};

// Pending requests and connection tokens stay in page memory and are scoped to one workspace.
const sessions = new Map<string, WorkspaceSession>();
function getSession(workspaceId: string): WorkspaceSession {
  let session = sessions.get(workspaceId);
  if (!session) {
    session = { busy: false, listeners: new Set() };
    sessions.set(workspaceId, session);
  }
  return session;
}
function publish(session: WorkspaceSession) {
  for (const listener of session.listeners) listener();
}

const grantStatus: Record<BridgeGrant['status'], string> = {
  active: '有效', revoked: '已停止', expired: '已到期', closed: '应用会话已结束',
  'source-changed': '源码已变化',
};
const runStatus: Record<string, string> = {
  preparing: '准备中', running: '运行中', passed: '固定命令完成', failed: '固定命令失败',
  cancelled: '已取消', unknown: '结果未知',
};
const contractStatus: Record<CodeContract['status'], string> = {
  preview: '待批准', approved: '已批准', revoked: '已撤销', consumed: '已有运行记录',
};
const invalidReason: Record<string, string> = {
  BRIDGE_GRANT_INACTIVE: '授权已停止、到期或属于旧应用会话。',
  BRIDGE_SOURCE_CHANGED: '授权来源已变化，请重新选择文件并授权。',
  CODE_WORKSPACE_CHANGED: '工作副本或反馈版本已变化，请重新授权。',
  CODE_WORKSPACE_BUSY: '工作副本有未完成的运行或待核对结果。',
  CODE_WORKSPACE_FILE: '当前工作副本未通过校验。',
};
const isTest = (path: string) => /\.(?:test|spec)\.(?:ts|mts|js|mjs)$/.test(path);
const localDate = (value: string) => new Date(value).toLocaleString('zh-CN');
type CandidateView = SourceCandidateState['candidates'][number];
type VerificationInput = { runId: string; result: 'passed' | 'failed' | 'unknown'; version: string; notes: string };

function VerificationForm({ candidate, disabled, onSubmit }: {
  candidate: CandidateView;
  disabled: boolean;
  onSubmit: (input: VerificationInput) => void;
}) {
  const [runId, setRunId] = useState('');
  const [result, setResult] = useState<VerificationInput['result']>('unknown');
  const [version, setVersion] = useState('');
  const [notes, setNotes] = useState('');
  const [acknowledge, setAcknowledge] = useState(false);
  const runs = candidate.runs.filter(run => run.kind !== 'rollback' && !['preparing', 'running'].includes(run.status));
  const run = runs.find(item => item.id === runId);
  const passedAllowed = !!run && run.status === 'passed' && run.snapshotApplied === true && run.stopConfirmed;
  const ready = !!candidate.verificationTarget && !!run && version.trim().length > 0 && notes.trim().length > 0 &&
    acknowledge && (result !== 'passed' || passedAllowed);
  if (!candidate.verificationTarget || !runs.length) return null;
  return <form className="sc-verification" onSubmit={event => {
    event.preventDefault();
    if (ready) onSubmit({ runId, result, version: version.trim(), notes: notes.trim() });
  }}>
    <h5>记录关联运行的人工验证</h5>
    <p>这条记录关联上方反馈。保存后可在反馈处查看，并由用户决定是否解决问题。</p>
    <label>关联运行记录<select aria-label="关联运行记录" value={runId} disabled={disabled} onChange={event => setRunId(event.target.value)}>
      <option value="">请选择已结束的运行</option>{runs.map(item => <option value={item.id} key={item.id}>{runStatus[item.status] ?? item.status} · {localDate(item.createdAt)} · {item.id.slice(0, 8)}</option>)}
    </select></label>
    <label>用户核对结果<select aria-label="用户核对结果" value={result} disabled={disabled} onChange={event => setResult(event.target.value as VerificationInput['result'])}>
      <option value="unknown">结果未知</option><option value="failed">验证失败</option><option value="passed" disabled={!passedAllowed}>验证通过</option>
    </select></label>
    {result === 'passed' && !passedAllowed && <p className="sc-warning">所选运行尚不符合记录通过的条件，请重新选择结果或运行。</p>}
    <label>核对版本<input value={version} maxLength={120} disabled={disabled} onChange={event => setVersion(event.target.value)}/></label>
    <label>验证方法与证据说明<textarea value={notes} maxLength={1000} rows={3} disabled={disabled} onChange={event => setNotes(event.target.value)}/></label>
    <label className="sc-check"><input type="checkbox" checked={acknowledge} disabled={disabled} onChange={event => setAcknowledge(event.target.checked)}/>我已核对运行和人工验证结果。</label>
    <button type="submit" disabled={disabled || !ready}>保存关联验证</button>
  </form>;
}

type Props = {
  workspace: CodeWorkspace;
  disabled: boolean;
  canEdit: boolean;
  canVerify: boolean;
  beforeAdopt: () => boolean;
  onBusyChange: (busy: boolean) => void;
  onAdopted: (contract: CodeContract) => Promise<void>;
};

export default function SourceCandidatesPanel({ workspace, disabled, canEdit, canVerify, beforeAdopt, onBusyChange, onAdopted }: Props) {
  const session = useMemo(() => getSession(workspace.id), [workspace.id]);
  const currentSession = useRef(session);
  currentSession.current = session;
  const mounted = useRef(false);
  const refreshNumber = useRef(0);
  const [revision, setRevision] = useState(0);
  const [open, setOpen] = useState(false);
  const [paths, setPaths] = useState<string[]>([]);
  const [purpose, setPurpose] = useState('分析并提出所选源码的修复候选');
  const [clientName, setClientName] = useState("我的 AI 助手 工具");
  const [ttlMinutes, setTtlMinutes] = useState(10);
  const [maxReads, setMaxReads] = useState(5);
  const [preview, setPreview] = useState<BridgePreview | null>(null);
  const [consent, setConsent] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [checks, setChecks] = useState<string[]>([]);
  const [bridge, setBridge] = useState<BridgeState | null>(null);
  const [candidateState, setCandidateState] = useState<SourceCandidateState | null>(null);
  const [loading, setLoading] = useState(false);
  const [revoking, setRevoking] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now());

  function current(value: WorkspaceSession) {
    return mounted.current && currentSession.current === value;
  }

  async function refresh(value = session) {
    const number = ++refreshNumber.current;
    if (current(value)) setLoading(true);
    const [bridgeResult, candidateResult] = await Promise.allSettled([
      api<BridgeState>('/developer-bridge/state', 'GET', undefined, AbortSignal.timeout(15000), true),
      api<SourceCandidateState>('/source-candidates/state?workspaceId=' + encodeURIComponent(workspace.id), 'GET', undefined, AbortSignal.timeout(15000), true),
    ]);
    if (!current(value) || number !== refreshNumber.current) return;
    if (bridgeResult.status === 'fulfilled') setBridge(bridgeResult.value);
    if (candidateResult.status === 'fulfilled') setCandidateState(candidateResult.value);
    if (bridgeResult.status === 'rejected' || candidateResult.status === 'rejected') {
      setError('读取授权或候选失败，请刷新后核对当前状态。');
    }
    setLoading(false);
  }

  useEffect(() => {
    mounted.current = true;
    const update = () => { if (current(session)) setRevision(value => value + 1); };
    session.listeners.add(update);
    update();
    return () => {
      mounted.current = false;
      refreshNumber.current++;
      session.listeners.delete(update);
      onBusyChange(false);
    };
  }, [session]);

  useEffect(() => {
    setPaths([]);
    setPreview(null);
    setConsent(false);
    setChecks([]);
    setBridge(null);
    setCandidateState(null);
    setError('');
    setNotice('');
    setRevealed(false);
    if (open) void refresh(session);
  }, [workspace.id, workspace.revision, workspace.currentHash]);

  useEffect(() => {
    if (!open) return;
    void refresh(session);
    const refreshOnManagementChange = () => void refresh(session);
    window.addEventListener('duli-management-changed', refreshOnManagementChange);
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (!document.hidden) void refresh(session);
    }, 5000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('duli-management-changed', refreshOnManagementChange);
    };
  }, [open, session, workspace.revision, workspace.currentHash]);

  const validFiles = paths.length > 0 && paths.every(path => workspace.files.some(file => file.path === path));
  const formValid = validFiles && purpose.trim().length >= 2 && purpose.trim().length <= 200 &&
    clientName.trim().length >= 2 && clientName.trim().length <= 80 &&
    Number.isInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= 30 &&
    Number.isInteger(maxReads) && maxReads >= 1 && maxReads <= 30;
  const working = disabled || session.busy;
  const pending = session.pending;
  const currentGrant = session.issued && bridge?.grants.find(grant => grant.id === session.issued?.grant.id);
  const usableGrant = currentGrant && currentGrant.status === 'active' && currentGrant.currentSession && Date.parse(currentGrant.expiresAt) > now;
  const relevantGrants = bridge?.grants.filter(grant => grant.source?.workspaceId === workspace.id) ?? [];

  function editForm() {
    setPreview(null);
    setConsent(false);
    setError('');
  }

  async function prepare() {
    if (working || pending || !canEdit || !formValid || workspace.blocked || workspace.fileError) return;
    session.busy = true; publish(session); onBusyChange(true);
    setError(''); setNotice(''); setPreview(null); setConsent(false);
    try {
      const result = await api<BridgePreview>('/developer-bridge/previews', 'POST', {
        workspaceId: 'local', purpose: purpose.trim(), clientName: clientName.trim(), fields: ['runtime'],
        ttlMinutes, maxReads,
        source: { workspaceId: workspace.id, revision: workspace.revision, currentHash: workspace.currentHash,
          paths: [...paths].sort(), allowCandidate: true },
      });
      if (current(session)) setPreview(result);
    } catch (exception) {
      if (current(session)) setError((exception as Error).message);
    } finally {
      session.busy = false; publish(session);
      if (current(session)) onBusyChange(false);
    }
  }

  async function sendAttempt(attempt: Pending) {
    if (working || session.pending && session.pending !== attempt) return;
    session.pending = attempt; session.busy = true; publish(session); onBusyChange(true);
    setError(''); setNotice('');
    let adopted: CodeContract | undefined;
    try {
      if (attempt.kind === 'issue') {
        const result = await api<Issued>(attempt.path, 'POST', attempt.body);
        session.issued = result;
        if (current(session)) {
          setPreview(null); setConsent(false); setRevealed(false);
          setNotice("授权已创建。请将配置交给你选择的 AI 助手 工具。");
        }
      } else if (attempt.kind === 'adopt') {
        const result = await api<{ contract: CodeContract }>(attempt.path, 'POST', attempt.body);
        adopted = result.contract;
        session.recentContract = adopted;
        if (current(session)) setNotice('候选已采用为待批准合同，请继续核对合同。');
      } else {
        await api(attempt.path, 'POST', attempt.body);
        window.dispatchEvent(new Event('duli-feedback-changed'));
        if (current(session)) setNotice('反馈验证已记录，请在反馈中核对。');
      }
      if (session.pending === attempt) session.pending = undefined;
    } catch (exception) {
      const knownRejection = exception instanceof ApiError && exception.status >= 400 &&
        exception.status < 500 && ![408, 429].includes(exception.status);
      if (knownRejection && !attempt.uncertain) session.pending = undefined;
      else attempt.uncertain = true;
      if (current(session)) {
        setError(attempt.uncertain
          ? "操作结果尚未确认。请重试上次操作，或刷新记录后核对；不会自动换编号重发。"
          : (exception as Error).message);
      }
    } finally {
      session.busy = false; publish(session);
      if (current(session)) {
        onBusyChange(false);
        void refresh(session);
      }
    }
    if (adopted && current(session)) {
      try { await onAdopted(adopted); }
      catch { if (current(session)) setError('合同已创建，请刷新并打开关联合同。'); }
    }
  }

  function issue() {
    if (!preview || !consent || Date.parse(preview.expiresAt) <= Date.now() || pending || working) return;
    void sendAttempt({ kind: 'issue', path: '/developer-bridge/grants', uncertain: false, body: {
      previewId: preview.id, payloadHash: preview.payloadHash, operationId: crypto.randomUUID(), acknowledge: true,
    } });
  }

  function adopt(candidateId: string, contentHash: string) {
    if (working || pending || !canEdit || !checks.includes(candidateId) || !beforeAdopt()) return;
    void sendAttempt({ kind: 'adopt', path: '/source-candidates/' + encodeURIComponent(candidateId) + '/adopt',
      uncertain: false, body: { operationId: crypto.randomUUID(), contentHash, acknowledge: true } });
  }

  function verify(candidate: CandidateView, input: VerificationInput) {
    if (working || pending || !canVerify || !candidate.verificationTarget) return;
    void sendAttempt({
      kind: 'verify', path: '/source-candidates/' + encodeURIComponent(candidate.id) + '/verification', uncertain: false,
      body: { operationId: crypto.randomUUID(), contentHash: candidate.contentHash, runId: input.runId,
        proposalRevision: candidate.verificationTarget.revision, result: input.result, version: input.version,
        notes: input.notes, acknowledge: true },
    });
  }

  async function revoke(grant: BridgeGrant) {
    if (revoking) return;
    setRevoking(grant.id); setError('');
    try {
      await api('/developer-bridge/grants/' + encodeURIComponent(grant.id) + '/revoke', 'POST', { revision: grant.revision }, undefined, true);
      if (current(session)) { setNotice('已停止授权。已采用合同可在合同区单独撤销。'); await refresh(session); }
    } catch (exception) { if (current(session)) setError((exception as Error).message); }
    finally { if (current(session)) setRevoking(''); }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(session.issued?.connection, null, 2));
      if (current(session)) setNotice('连接配置已复制。');
    } catch { if (current(session)) setError('无法复制配置，请展开后手动复制。'); }
  }

  function download() {
    if (!session.issued) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(session.issued.connection, null, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = 'duli-source-mcp.json'; document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function clearPending() {
    if (!pending || session.busy) return;
    if (!window.confirm('确认已刷新并核对授权、候选和合同记录？结束待确认不会撤销已经发生的操作。')) return;
    session.pending = undefined; publish(session); setError('');
  }

  return <section className="sc-panel" data-session-revision={revision}>
    <button type="button" className="sc-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span><small>AGENT / CANDIDATES</small><strong>AI 助手 源码候选</strong><em>选择可提供的文件，核对候选后采用</em></span>
      <b>{open ? '收起 −' : '打开 +'}</b>
    </button>
    {open && <div className="sc-body">
      <p>选择的文件会完整提供给你连接的 AI 助手 工具。候选先在这里核对，采用后仍需单独批准合同。</p>
      {error && <p className="sc-error" role="alert">{error}</p>}
      {notice && <p className="sc-notice" role="status">{notice}</p>}
      {pending && <div className="sc-warning"><strong>有结果尚未确认的操作</strong><p>{{ issue: "确认授权", adopt: '采用候选', verify: '保存关联验证' }[pending.kind]} · 操作编号 {String(pending.body.operationId)}</p><div className="sc-actions"><button type="button" disabled={working} onClick={() => void sendAttempt(pending)}>重试上次操作</button><button type="button" disabled={working} onClick={() => void refresh(session)}>刷新记录</button><button type="button" disabled={working} onClick={clearPending}>已核对，结束待确认</button></div></div>}

      <div className="sc-section">
        <h4>选择要提供的文件</h4>
        <p>当前副本 v{workspace.revision} · 文件清单默认未勾选。建议同时选择需要运行的测试文件。</p>
        <div className="sc-files" aria-label="授权文件清单">{workspace.files.map(file => <label key={file.path}>
          <input type="checkbox" checked={paths.includes(file.path)} disabled={working || !!pending || !canEdit} onChange={event => {
            setPaths(value => event.target.checked ? [...value, file.path] : value.filter(path => path !== file.path)); editForm();
          }}/><span>{file.path}{isTest(file.path) && <small>测试文件</small>}</span><small>{(file.bytes / 1024).toFixed(1)} KiB</small>
        </label>)}</div>
        <div className="sc-form">
          <label>用途<input value={purpose} maxLength={200} disabled={working || !!pending} onChange={event => { setPurpose(event.target.value); editForm(); }}/></label>
          <label>AI 助手 工具名称<input value={clientName} maxLength={80} disabled={working || !!pending} onChange={event => { setClientName(event.target.value); editForm(); }}/></label>
          <label>有效期（分钟）<input type="number" min={1} max={30} value={ttlMinutes} disabled={working || !!pending} onChange={event => { setTtlMinutes(Number(event.target.value)); editForm(); }}/></label>
          <label>读取次数<input type="number" min={1} max={30} value={maxReads} disabled={working || !!pending} onChange={event => { setMaxReads(Number(event.target.value)); editForm(); }}/></label>
        </div>
        {(!canEdit || workspace.blocked || workspace.fileError) && <p className="sc-warning">当前副本不能创建新的源码授权，请先核对反馈版本和副本状态。</p>}
        {bridge && !bridge.connector.available && <p className="sc-warning">{bridge.connector.message}</p>}
        <div className="sc-actions"><button type="button" disabled={working || !!pending || !canEdit || !formValid || !!workspace.blocked || !!workspace.fileError || bridge?.connector.available === false} onClick={() => void prepare()}>预览授权内容</button></div>
      </div>

      {preview && <div className="sc-section sc-preview"><h4>核对将提供的完整内容</h4><p>预览有效至 {localDate(preview.expiresAt)}。内容包括所选文件全文和本机运行信息。</p><pre>{preview.documentJson}</pre><ul>{preview.redactionNotes.map((note, index) => <li key={index}>{note}</li>)}</ul><label className="sc-check"><input type="checkbox" checked={consent} disabled={working || !!pending} onChange={event => setConsent(event.target.checked)}/>我已核对全部源码和授权范围，同意选定工具读取并提交最多 3 份修改候选。</label><button type="button" disabled={working || !!pending || !consent || Date.parse(preview.expiresAt) <= now} onClick={issue}>同意并签发源码授权</button></div>}

      {session.issued && <div className="sc-section"><h4>本机连接配置</h4><p>令牌保存在当前页面内存。复制或下载后交给你选择的工具，并自行保管副本。</p><p>状态 {currentGrant ? grantStatus[currentGrant.status] : '正在核对'}{currentGrant && <> · 到期 {localDate(currentGrant.expiresAt)} · 已读取 {currentGrant.readsUsed} / {currentGrant.maxReads} 次</>}</p><div className="sc-actions"><button type="button" disabled={!usableGrant} onClick={() => void copy()}>复制 MCP 配置</button><button type="button" disabled={!usableGrant} onClick={download}>下载配置</button><button type="button" onClick={() => setRevealed(value => !value)}>{revealed ? '收起配置' : '展开查看配置'}</button><button type="button" onClick={() => { session.issued = undefined; publish(session); setRevealed(false); }}>清除页面中的配置</button></div>{revealed && <pre className="sc-secret">{JSON.stringify(session.issued.connection, null, 2)}</pre>}</div>}

      <div className="sc-section"><div className="sc-heading"><h4>授权记录</h4><button type="button" disabled={loading} onClick={() => void refresh(session)}>{loading ? '刷新中…' : '刷新状态'}</button></div>{!bridge ? <p>正在读取授权状态…</p> : !relevantGrants.length ? <p className="sc-empty">当前副本暂无源码授权。</p> : relevantGrants.map(grant => <article className="sc-record" key={grant.id}><strong>{grant.clientName}</strong><span>{grantStatus[grant.status]} · 版本 v{grant.source?.revision} · {grant.source?.paths.length} 个文件</span><p>{grant.purpose} · 到期 {localDate(grant.expiresAt)} · 已读取 {grant.readsUsed} / {grant.maxReads}</p>{grant.status === 'active' && <button type="button" disabled={!!revoking} onClick={() => void revoke(grant)}>{revoking === grant.id ? '正在停止…' : '停止此授权'}</button>}</article>)}<p className="sc-muted">停止授权后，已采用的合同可在合同区单独撤销。</p></div>

      <div className="sc-section"><div className="sc-heading"><h4>AI 助手 修改候选</h4><button type="button" disabled={loading} onClick={() => void refresh(session)}>{loading ? '刷新中…' : '刷新候选'}</button></div>{!candidateState ? <p>正在读取候选…</p> : !candidateState.candidates.length ? <p className="sc-empty">暂无候选。连接工具后，AI 助手 可以提交所选文件的修改建议。</p> : (candidateState.candidates as CandidateView[]).map(candidate => <article className="sc-record sc-candidate" key={candidate.id}>
        <div className="sc-heading"><strong>{candidate.title}</strong><span>{candidate.contract ? '已采用' : candidate.usable ? '待核对' : '当前不可采用'}</span></div>
        <p>{candidate.explanation}</p><p>风险与待核对项：{candidate.risks || '提交者未补充。'}</p><p>基于副本 v{candidate.binding.scope.revision} · 提交于 {localDate(candidate.createdAt)}</p><p className="sc-hash">候选摘要 {candidate.contentHash}<br/>副本摘要 {candidate.binding.scope.currentHash}</p>
        <details><summary>核对完整修改与测试清单</summary>{candidate.changes.map(change => <div className="sc-change" key={change.path}><h5>{change.path} {isTest(change.path) && <b>测试文件已修改</b>}</h5><div className="sc-compare"><div><strong>修改前</strong><pre>{change.beforeText || '（空文件）'}</pre><small>{change.beforeHash}</small></div><div><strong>修改后</strong><pre>{change.afterText || '（空文件）'}</pre><small>{change.afterHash}</small></div></div></div>)}<p>测试文件</p><ul>{candidate.testFiles.map(path => <li key={path}>{path}</li>)}</ul></details>
        {candidate.contract ? <><p>关联合同 {candidate.contract.id} · {contractStatus[candidate.contract.status]}</p>{candidate.runs.length ? candidate.runs.map(run => <p key={run.id}>运行 {run.id} · {runStatus[run.status] ?? run.status} · 资源停止{run.stopConfirmed ? '已确认' : '待核对'}</p>) : <p>尚无关联运行。</p>}<button type="button" disabled={working} onClick={() => void onAdopted(candidate.contract!)}>打开关联合同</button>{candidate.verifications?.map(item => <div className="sc-verification-record" key={item.operationId}><strong>人工验证 · {{ passed: '通过', failed: '失败', unknown: '未知' }[item.result]}</strong><p>关联运行 {item.runId} · 版本 {item.version} · {localDate(item.at)}</p><p>{item.notes}</p></div>)}<VerificationForm candidate={candidate} disabled={working || !!pending || !canVerify} onSubmit={input => verify(candidate, input)}/></> : <>{candidate.reason && <p className="sc-warning">{invalidReason[candidate.reason] ?? candidate.reason}</p>}<label className="sc-check"><input type="checkbox" checked={checks.includes(candidate.id)} disabled={working || !candidate.usable || !canEdit} onChange={event => setChecks(value => event.target.checked ? [...value, candidate.id] : value.filter(id => id !== candidate.id))}/>我已核对完整修改、测试文件和风险说明。</label><button type="button" disabled={working || !!pending || !canEdit || !candidate.usable || !checks.includes(candidate.id)} onClick={() => adopt(candidate.id, candidate.contentHash)}>采用为待批准合同</button></>}
      </article>)}</div>
    </div>}
  </section>;
}

