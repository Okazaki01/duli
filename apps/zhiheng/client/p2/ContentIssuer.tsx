import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { contentCollectionSchema, type CollectionPreview } from '../../shared/content-collections';
import { contentPackSchema, type InstalledPack } from '../../shared/p2-contracts';
import { withdrawalStatementSchema, type WithdrawalStatement } from '../../shared/content-sources';
import {
  issuerCreateInputSchema,
  type IssuerCollectionPreview, type IssuerCreatePreview, type IssuerFile, type IssuerSnapshot,
  type IssuerUpdatePreview, type IssuerView, type IssuerWithdrawalPreview,
} from '../../shared/content-issuer';
import { api, ApiError, useWorkspace } from '../workspace';
import { CollectionContents } from './ContentCollections';
import IssuerRecovery from './IssuerRecovery';

type Prepared<T> = { value: T; operationId: string };

function errorMessage(error: unknown, fallback: string) {
  return error instanceof ApiError && error.status < 500 && error.status !== 408 && error.status !== 429
    ? error.message
    : fallback;
}

export function downloadIssuerFile(file: IssuerFile) {
  const blob = new Blob([file.contents], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  const filename = file.filename.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 175);
  anchor.href = url;
  anchor.download = filename.toLowerCase().endsWith('.json') ? filename : `${filename || '独砺签发文件'}.json`;
  document.body.appendChild(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 30000); }
}

export function readWithdrawal(payloadBase64: string): WithdrawalStatement | null {
  try {
    const text = payloadBase64.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = atob(text.padEnd(Math.ceil(text.length / 4) * 4, '='));
    const bytes = Uint8Array.from(decoded, character => character.charCodeAt(0));
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const parsed = withdrawalStatementSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function WithdrawalEntries({ statement }: { statement: WithdrawalStatement | null }) {
  if (!statement) return <p className="p2-error" role="alert">撤回通知无法读取，请重新预览。</p>;
  if (!statement.entries.length) return <p>当前通知没有撤回条目。</p>;
  return <ul className="p2-source-withdrawals">{statement.entries.map(entry =>
    <li key={`${entry.packKey}/${entry.digest}`}><strong>{entry.packKey}</strong><br/>{entry.reason}<br/>
      <span>内容摘要 {entry.digest}</span></li>)}</ul>;
}

function PreviewContents({ preview }: { preview: IssuerCollectionPreview }) {
  const value: CollectionPreview = { collection: preview.collection, fingerprint: preview.fingerprint,
    added: preview.added, existing: preview.existing, entries: [] };
  return <>
    <p>签发身份 {preview.sourceName}。签发后会在本机新增 {preview.added} 个版本，保留已有 {preview.existing} 个版本。</p>
    <p>文件包含所选正文、练习、参考复盘和明确引用，请核对来源及私人内容。</p>
    <CollectionContents preview={value} mode="export"/>
  </>;
}

export function IssuerSigningModal({ prepared, onClose, onApplied }: {
  prepared: Prepared<IssuerCollectionPreview>; onClose: () => void; onApplied: () => void;
}) {
  const workspace = useWorkspace();
  const [acknowledge, setAcknowledge] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const busy = pending || workspace.workspaceBusy;

  async function signCollection() {
    if (!acknowledge || busy || !workspace.beginMutation()) return;
    setPending(true); setError(''); setNotice('');
    try {
      const file = await api<IssuerFile>('/learning/issuers/collections/sign', 'POST', {
        issuerId: prepared.value.issuerId, collection: prepared.value.collection,
        fingerprint: prepared.value.fingerprint, workshopBinding: prepared.value.workshopBinding,
        operationId: prepared.operationId, acknowledge: true,
      }, AbortSignal.timeout(30000));
      downloadIssuerFile(file);
      try {
        await workspace.refresh();
        workspace.setToast(file.reused ? '已找回原签发文件。' : '已签发并下载资料，在本机采用所选版本。');
        onApplied();
      } catch { setNotice('文件已准备下载，本机资料已采用。请刷新页面查看。'); }
    } catch (failure) {
      setError(errorMessage(failure, '签发结果暂时没有确认，请保留预览并再次确认。'));
    } finally { setPending(false); workspace.endMutation(); }
  }

  return <div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-issuer-sign-title">
    <h2 id="p2-issuer-sign-title">预览签发资料</h2>
    <PreviewContents preview={prepared.value}/>
    {error && <p className="p2-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <label className="p2-check"><input type="checkbox" checked={acknowledge} disabled={busy} onChange={event => setAcknowledge(event.target.checked)}/>我已核对内容，拥有签发所选资料的权利，并确认在本机采用。</label>
    <div className="p2-actions"><button type="button" className="secondary" disabled={busy} onClick={onClose}>返回修改</button>
      <button type="button" className="primary" disabled={!acknowledge || busy} onClick={() => void signCollection()}><Download size={16}/>{pending ? '正在签发…' : '签发并下载资料'}</button></div>
  </section></div>;
}

function CreateIssuer({ snapshot, packs, onApplied }: { snapshot: IssuerSnapshot; packs: InstalledPack[]; onApplied: () => void }) {
  const workspace = useWorkspace();
  const [name, setName] = useState('');
  const [rightsStatement, setRightsStatement] = useState('');
  const [packIds, setPackIds] = useState<string[]>([]);
  const [prepared, setPrepared] = useState<Prepared<IssuerCreatePreview> | null>(null);
  const [acknowledge, setAcknowledge] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<IssuerView | null>(null);
  const busy = pending || workspace.workspaceBusy;
  const choices = new Map<string, string>();
  packs.forEach(item => { if (!choices.has(item.pack.id)) choices.set(item.pack.id, item.pack.title); });
  snapshot.workshops.forEach(item => { if (!choices.has(item.packId)) choices.set(item.packId, `工坊草稿 · ${item.title}`); });

  function clearPreview() { setPrepared(null); setAcknowledge(false); setError(''); setCreated(null); }
  function changePack(id: string, checked: boolean) {
    clearPreview();
    setPackIds(current => checked ? [...current, id] : current.filter(item => item !== id));
  }
  async function previewCreate() {
    if (busy) return;
    const parsed = issuerCreateInputSchema.safeParse({ name, packIds, rightsStatement });
    if (!parsed.success) { setError('请填写身份名称和至少四个字的权利说明，并选择对应资料。'); return; }
    if (!workspace.beginMutation()) return;
    setPending(true); setError(''); setPrepared(null); setAcknowledge(false);
    try {
      const value = await api<IssuerCreatePreview>('/learning/issuers/create/preview', 'POST', parsed.data, AbortSignal.timeout(30000));
      setPrepared({ value, operationId: crypto.randomUUID() });
    } catch (failure) { setError(failure instanceof Error ? failure.message : '无法预览身份，请重试。'); }
    finally { setPending(false); workspace.endMutation(); }
  }
  async function create() {
    if (!prepared || !acknowledge || busy || !workspace.beginMutation()) return;
    setPending(true); setError('');
    try {
      const result = await api<IssuerView & { reused: boolean }>('/learning/issuers/create', 'POST', {
        input: prepared.value.input, fingerprint: prepared.value.fingerprint,
        operationId: prepared.operationId, acknowledge: true,
      }, AbortSignal.timeout(30000));
      try {
        await workspace.refresh();
        workspace.setToast(result.reused ? '已找回原签发身份。' : '签发身份已建立并登记为本机来源。');
        setPrepared(null); setAcknowledge(false); setName(''); setPackIds([]); setRightsStatement(''); setCreated(result); onApplied();
      } catch { setError('身份已建立，请刷新页面查看。再次确认会找回原结果。'); }
    } catch (failure) { setError(errorMessage(failure, '建立结果暂时没有确认，请保留预览并再次确认。')); }
    finally { setPending(false); workspace.endMutation(); }
  }

  return <details className="p2-issuer-section"><summary>建立签发身份</summary>
    <p>签发身份加密保存在这台电脑。请在“备份与换机”保存独立恢复包，普通学习备份只保存公开内容和学习记录。</p>
    <fieldset className="p2-fieldset p2-collection-form" disabled={busy}>
      <label>身份名称<input aria-label="签发身份名称" maxLength={120} value={name} onChange={event => { clearPreview(); setName(event.target.value); }}/></label>
      <label>签发权利说明<textarea aria-label="签发权利说明" maxLength={4000} rows={3} value={rightsStatement} onChange={event => { clearPreview(); setRightsStatement(event.target.value); }} placeholder="说明你拥有的原创权利或授权"/></label>
      <strong>选择此身份对应的资料</strong>
      <div className="p2-collection-options">{[...choices.entries()].map(([id, title]) => <label className="p2-check" key={id}>
        <input type="checkbox" checked={packIds.includes(id)} onChange={event => changePack(id, event.target.checked)}/>
        <span>{title}<small className="p2-issuer-id">{id}</small></span>
      </label>)}{!choices.size && <p>请先准备学习资料或工坊草稿。</p>}</div>
      <button type="button" className="secondary" onClick={() => void previewCreate()}>{pending ? '正在准备…' : '预览签发身份'}</button>
    </fieldset>
    {error && !prepared && <p className="p2-error" role="alert">{error}</p>}
    {created && <article className="p2-source-card" role="status">
      <strong>{created.card.name}</strong><p>来源指纹</p><code className="p2-source-fingerprint">{created.card.fingerprint}</code>
      <p>请将公开来源说明和指纹通过合适渠道交给接收方。</p>
      <button type="button" className="secondary" onClick={() => downloadIssuerFile({ filename: `资料来源-${created.card.fingerprint.slice(0, 16)}.json`, contents: JSON.stringify(created.card, null, 2), recordId: created.id, reused: false })}><Download size={15}/>下载公开来源说明</button>
    </article>}
    {prepared && <div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-issuer-create-title">
      <h2 id="p2-issuer-create-title">确认签发身份</h2>
      <p>身份名称 {prepared.value.input.name}</p><p>权利说明 {prepared.value.input.rightsStatement}</p>
      <p>对应资料</p><ul>{prepared.value.input.packIds.map(id => <li key={id}>{choices.get(id) ?? id} · {id}</li>)}</ul>
      <p>{prepared.value.affectedKeys.length ? `本机已有 ${prepared.value.affectedKeys.length} 个相关版本，将在签发后完成来源核对。` : '本机暂无此范围内的已安装版本。'}</p>
      <p>确认后生成身份，并在本机登记对应来源。身份保存在当前电脑，普通学习备份不包含签发私钥。</p>
      {error && <p className="p2-error" role="alert">{error}</p>}
      <label className="p2-check"><input type="checkbox" checked={acknowledge} disabled={busy} onChange={event => setAcknowledge(event.target.checked)}/>我拥有这些资料的签发权利，并确认登记此来源。</label>
      <div className="p2-actions"><button type="button" className="secondary" disabled={busy} onClick={clearPreview}>返回修改</button>
        <button type="button" className="primary" disabled={!acknowledge || busy} onClick={() => void create()}>{pending ? '正在建立…' : '建立签发身份'}</button></div>
    </section></div>}
  </details>;
}

function ChooseIssuer({ issuers, value, onChange, label = '签发身份' }: { issuers: IssuerView[]; value: string; onChange: (value: string) => void; label?: string }) {
  useEffect(()=>{if(value&&issuers.some(item=>item.id===value&&item.issuanceState==='transferred'))onChange('');},[issuers,value,onChange]);
  return <label>{label}<select aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
    <option value="">请选择</option>{issuers.map(item => <option key={item.id} value={item.id} disabled={item.issuanceState==='transferred'}>{item.card.name}{item.issuanceState==='transferred'?' · 已交接':item.active?'':' · 来源已停用'}</option>)}
  </select></label>;
}

function IssueCollection({ snapshot, packs, onApplied }: { snapshot: IssuerSnapshot; packs: InstalledPack[]; onApplied: () => void }) {
  const workspace = useWorkspace();
  const [issuerId, setIssuerId] = useState('');
  const [mode, setMode] = useState<'library' | 'file'>('library');
  const [title, setTitle] = useState('我的签名学习资料');
  const [packKeys, setPackKeys] = useState<string[]>([]);
  const [draft, setDraft] = useState<unknown>();
  const [draftName, setDraftName] = useState('');
  const [fileLoading, setFileLoading] = useState(false);
  const [prepared, setPrepared] = useState<Prepared<IssuerCollectionPreview> | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const fileRequest = useRef(0);
  const issuer = snapshot.issuers.find(item => item.id === issuerId);
  const busy = pending || workspace.workspaceBusy || fileLoading;
  const eligible = packs.filter(item => issuer?.card.packIds.includes(item.pack.id) &&
    !workspace.state.p2?.sourceStatuses?.some(status => status.key === item.key && status.digest === item.digest && status.status === 'withdrawn'));
  const eligibleSignature = eligible.map(item => item.key).join('|');

  useEffect(() => () => { fileRequest.current++; }, []);
  useEffect(() => { setPackKeys(current => current.filter(key => eligible.some(item => item.key === key))); }, [eligibleSignature]);

  function clearPreview() { setPrepared(null); setError(''); }
  function chooseIssuer(value: string) { clearPreview(); setIssuerId(value); setPackKeys([]); setDraft(undefined); setDraftName(''); fileRequest.current++; setFileLoading(false); }
  async function chooseDraft(file?: File) {
    const request = ++fileRequest.current;
    clearPreview(); setDraft(undefined); setDraftName('');
    if (!file) { setFileLoading(false); return; }
    setFileLoading(true);
    try {
      if (file.size > 8 * 1024 * 1024) throw Error('文件不能超过 8 MB。');
      const input: unknown = JSON.parse(await file.text());
      const collection = contentCollectionSchema.safeParse(input);
      const pack = contentPackSchema.safeParse(input);
      if (!collection.success && !pack.success) throw Error('请选择有效的学习包或资料集 JSON。');
      if (request === fileRequest.current) { setDraft(collection.success ? collection.data : pack.data); setDraftName(file.name); }
    } catch (failure) {
      if (request === fileRequest.current) setError(failure instanceof SyntaxError ? '文件不是有效的 JSON。' : failure instanceof Error ? failure.message : '无法读取文件。');
    } finally { if (request === fileRequest.current) setFileLoading(false); }
  }
  async function previewSign() {
    if (busy) return;
    if (!issuer) { setError('请选择签发身份。'); return; }
    if (!issuer.active) { setError('该来源已停用，请先在“资料来源”中重新启用。'); return; }
    if (mode === 'library' && (!title.trim() || !packKeys.length || packKeys.length > 20)) { setError('请填写资料集名称并选择 1 至 20 个版本。'); return; }
    if (mode === 'file' && !draft) { setError('请选择待签发的学习包或资料集。'); return; }
    if (!workspace.beginMutation()) return;
    setPending(true); setError(''); setPrepared(null);
    try {
      const input = mode === 'library' ? { mode, issuerId, title: title.trim(), packKeys } : { mode, issuerId, draft };
      const value = await api<IssuerCollectionPreview>('/learning/issuers/collections/preview', 'POST', input, AbortSignal.timeout(30000));
      setPrepared({ value, operationId: crypto.randomUUID() });
    } catch (failure) { setError(failure instanceof Error ? failure.message : '无法预览签发资料，请重试。'); }
    finally { setPending(false); workspace.endMutation(); }
  }
  return <details className="p2-issuer-section"><summary>签发学习资料</summary>
    <fieldset className="p2-fieldset p2-collection-form" disabled={busy}>
      <ChooseIssuer issuers={snapshot.issuers} value={issuerId} label="资料签发身份" onChange={chooseIssuer}/>
      <label>资料来源<select aria-label="签发资料来源" value={mode} onChange={event => { clearPreview(); setMode(event.target.value as typeof mode); setPackKeys([]); setDraft(undefined); setDraftName(''); fileRequest.current++; setFileLoading(false); }}>
        <option value="library">从本机学习资料选择</option><option value="file">选择学习包或资料集文件</option>
      </select></label>
      {mode === 'library' ? <>
        <label>资料集名称<input aria-label="签发资料集名称" maxLength={120} value={title} onChange={event => { clearPreview(); setTitle(event.target.value); }}/></label>
        <div className="p2-collection-options">{eligible.map(item => <label className="p2-check" key={item.key}>
          <input type="checkbox" checked={packKeys.includes(item.key)} onChange={event => { const checked = event.target.checked; clearPreview(); setPackKeys(current => checked ? [...current, item.key] : current.filter(key => key !== item.key)); }}/>
          <span>{item.pack.title} · {item.pack.year} 年 · {item.pack.version}</span>
        </label>)}{issuer && !eligible.length && <p>此身份范围内暂无可签发的已安装资料。可选择文件或在内容工坊签发草稿。</p>}</div>
        <p className="p2-note">已选择 {packKeys.length} / 20 个版本。</p>
      </> : <label>待签发文件<input type="file" aria-label="选择待签发学习资料 JSON" accept=".json,application/json" onChange={event => { void chooseDraft(event.target.files?.[0]); event.currentTarget.value = ''; }}/>{draftName && <small>{draftName}</small>}</label>}
      {fileLoading && <p role="status">正在读取待签发资料…</p>}
      <button type="button" className="secondary" onClick={() => void previewSign()}>{pending ? '正在准备…' : '预览签发资料'}</button>
    </fieldset>
    {error && <p className="p2-error" role="alert">{error}</p>}
    {prepared && <IssuerSigningModal key={prepared.operationId} prepared={prepared} onClose={() => setPrepared(null)} onApplied={() => { setPrepared(null); setPackKeys([]); setDraft(undefined); setDraftName(''); onApplied(); }}/>} 
  </details>;
}

function IssueWithdrawal({ snapshot, onApplied }: { snapshot: IssuerSnapshot; onApplied: () => void }) {
  const workspace = useWorkspace();
  const [issuerId, setIssuerId] = useState('');
  const [packKeys, setPackKeys] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [prepared, setPrepared] = useState<Prepared<IssuerWithdrawalPreview> | null>(null);
  const [acknowledge, setAcknowledge] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const issuer = snapshot.issuers.find(item => item.id === issuerId);
  const busy = pending || workspace.workspaceBusy;
  const available = issuer?.issued.filter(item => !workspace.state.p2?.sourceStatuses?.some(status =>
    status.key === item.packKey && status.digest === item.digest && status.status === 'withdrawn')) ?? [];
  const availableSignature = available.map(item => item.packKey).join('|');
  useEffect(() => { setPackKeys(current => current.filter(key => available.some(item => item.packKey === key))); }, [issuerId, availableSignature]);
  function clearPreview() { setPrepared(null); setAcknowledge(false); setError(''); setNotice(''); }
  async function previewWithdrawal() {
    if (busy) return;
    if (!issuer || !packKeys.length || !reason.trim()) { setError('请选择签发身份、已签版本并填写撤回原因。'); return; }
    if (!workspace.beginMutation()) return;
    setPending(true); setError(''); setNotice(''); setPrepared(null); setAcknowledge(false);
    try {
      const value = await api<IssuerWithdrawalPreview>('/learning/issuers/withdrawals/preview', 'POST', { issuerId, packKeys, reason: reason.trim() }, AbortSignal.timeout(30000));
      setPrepared({ value, operationId: crypto.randomUUID() });
    } catch (failure) { setError(failure instanceof Error ? failure.message : '无法预览撤回通知，请重试。'); }
    finally { setPending(false); workspace.endMutation(); }
  }
  async function signWithdrawal() {
    if (!prepared || !acknowledge || busy || !workspace.beginMutation()) return;
    setPending(true); setError('');
    try {
      const file = await api<IssuerFile>('/learning/issuers/withdrawals/sign', 'POST', {
        input: prepared.value.input, fingerprint: prepared.value.fingerprint, operationId: prepared.operationId, acknowledge: true,
      }, AbortSignal.timeout(30000));
      downloadIssuerFile(file);
      try {
        await workspace.refresh();
        const message = file.historical ? `这是原签发文件，当前撤回通知${file.currentWithdrawalSequence === undefined ? '已更新' : `已至 ${file.currentWithdrawalSequence}`}；交接更新请生成当前更新文件。`
          : file.reused ? '已找回原撤回通知。' : `已签发并接收撤回通知 ${prepared.value.sequence}。`;
        setNotice(message);
        workspace.setToast(message);
        setPrepared(null); setPackKeys([]); setReason(''); onApplied();
      } catch { setError('通知已签发，请刷新页面查看。再次确认会找回原结果。'); }
    } catch (failure) { setError(errorMessage(failure, '签发结果暂时没有确认，请保留预览并再次确认。')); }
    finally { setPending(false); workspace.endMutation(); }
  }
  return <details className="p2-issuer-section"><summary>签发撤回通知</summary>
    <fieldset className="p2-fieldset p2-collection-form" disabled={busy}>
      <ChooseIssuer issuers={snapshot.issuers} value={issuerId} label="撤回签发身份" onChange={value => { clearPreview(); setIssuerId(value); setPackKeys([]); }}/>
      <div className="p2-collection-options">{issuer?.issued.map(item => {
        const withdrawn = workspace.state.p2?.sourceStatuses?.some(status => status.key === item.packKey && status.digest === item.digest && status.status === 'withdrawn');
        return <label className="p2-check" key={item.packKey}><input type="checkbox" disabled={withdrawn} checked={packKeys.includes(item.packKey)} onChange={event => { const checked = event.target.checked; clearPreview(); setPackKeys(current => checked ? [...current, item.packKey] : current.filter(key => key !== item.packKey)); }}/>
          <span>{item.title} · {item.year} 年 · {item.packKey}{withdrawn ? ' · 已撤回' : ''}</span></label>;
      })}{issuer && !issuer.issued.length && <p>此身份暂无已签发的版本。</p>}</div>
      <label>撤回原因<textarea aria-label="撤回原因" rows={3} maxLength={1000} value={reason} onChange={event => { clearPreview(); setReason(event.target.value); }}/></label>
      <button type="button" className="secondary" onClick={() => void previewWithdrawal()}>{pending ? '正在准备…' : '预览撤回通知'}</button>
    </fieldset>
    {error && !prepared && <p className="p2-error" role="alert">{error}</p>}
    {notice && !prepared && <p role="status">{notice}</p>}
    {prepared && <div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-issuer-withdraw-title">
      <h2 id="p2-issuer-withdraw-title">确认撤回通知</h2>
      <p>签发身份 {prepared.value.sourceName} · 通知序号 {prepared.value.sequence}</p>
      <p>通知包含以下累计撤回版本。签发后，本机也会接收该通知，受影响版本的历史记录可只读回看。</p>
      <ul className="p2-source-withdrawals">{prepared.value.entries.map(entry => <li key={`${entry.packKey}/${entry.digest}`}><strong>{entry.packKey}</strong><br/>{entry.reason}<br/><span>内容摘要 {entry.digest}</span></li>)}</ul>
      {error && <p className="p2-error" role="alert">{error}</p>}
      <label className="p2-check"><input type="checkbox" checked={acknowledge} disabled={busy} onChange={event => setAcknowledge(event.target.checked)}/>我已核对撤回版本和原因。</label>
      <div className="p2-actions"><button type="button" className="secondary" disabled={busy} onClick={clearPreview}>返回修改</button>
        <button type="button" className="primary" disabled={!acknowledge || busy} onClick={() => void signWithdrawal()}><Download size={16}/>{pending ? '正在签发…' : '签发并下载通知'}</button></div>
    </section></div>}
  </details>;
}

function IssueUpdate({ snapshot, onApplied }: { snapshot: IssuerSnapshot; onApplied: () => void }) {
  const workspace = useWorkspace();
  const [issuerId, setIssuerId] = useState('');
  const [collectionRecordId, setCollectionRecordId] = useState('');
  const [prepared, setPrepared] = useState<Prepared<IssuerUpdatePreview> | null>(null);
  const [acknowledge, setAcknowledge] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const issuer = snapshot.issuers.find(item => item.id === issuerId);
  const records = snapshot.collections.filter(item => item.issuerId === issuerId);
  const statement = prepared && readWithdrawal(prepared.value.withdrawal.statement.payloadBase64);
  const busy = pending || workspace.workspaceBusy;
  function clearPreview() { setPrepared(null); setAcknowledge(false); setError(''); }
  async function previewUpdate() {
    if (busy) return;
    if (!issuer) { setError('请选择签发身份。'); return; }
    if (!workspace.beginMutation()) return;
    setPending(true); setError(''); setPrepared(null); setAcknowledge(false);
    try {
      const value = await api<IssuerUpdatePreview>('/learning/issuers/updates/preview', 'POST', {
        issuerId, collectionRecordId: collectionRecordId || null,
      }, AbortSignal.timeout(30000));
      setPrepared({ value, operationId: crypto.randomUUID() });
    } catch (failure) { setError(failure instanceof Error ? failure.message : '无法预览更新文件，请重试。'); }
    finally { setPending(false); workspace.endMutation(); }
  }
  async function signUpdate() {
    if (!prepared || !statement || !acknowledge || busy || !workspace.beginMutation()) return;
    setPending(true); setError('');
    try {
      const value = prepared.value;
      const file = await api<IssuerFile>('/learning/issuers/updates/sign', 'POST', {
        input: value.input, updateId: value.updateId, createdAt: value.createdAt,
        fingerprint: value.fingerprint, operationId: prepared.operationId, acknowledge: true,
      }, AbortSignal.timeout(30000));
      downloadIssuerFile(file);
      try {
        await workspace.refresh();
        workspace.setToast(file.reused ? '已找回原更新文件。' : '已签发并下载更新文件。');
        setPrepared(null); onApplied();
      } catch { setError('更新文件已签发，请刷新页面查看。再次确认会找回原结果。'); }
    } catch (failure) { setError(errorMessage(failure, '签发结果暂时没有确认，请保留预览并再次确认。')); }
    finally { setPending(false); workspace.endMutation(); }
  }
  return <details className="p2-issuer-section"><summary>生成完整更新文件</summary>
    <p>更新文件包含当前撤回通知，也可附上已签发的资料集。</p>
    <fieldset className="p2-fieldset p2-collection-form" disabled={busy}>
      <ChooseIssuer issuers={snapshot.issuers} value={issuerId} label="更新签发身份" onChange={value => { clearPreview(); setIssuerId(value); setCollectionRecordId(''); }}/>
      <label>附带资料<select aria-label="更新附带资料" value={collectionRecordId} onChange={event => { clearPreview(); setCollectionRecordId(event.target.value); }}>
        <option value="">仅发送当前撤回通知</option>{records.map(record => <option key={record.id} value={record.id}>{record.title} · {new Date(record.createdAt).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })} · {record.packKeys.length} 个版本</option>)}
      </select></label>
      <button type="button" className="secondary" onClick={() => void previewUpdate()}>{pending ? '正在准备…' : '预览更新文件'}</button>
    </fieldset>
    {error && !prepared && <p className="p2-error" role="alert">{error}</p>}
    {prepared && <div className="modal-backdrop"><section className="modal panel p2-modal" role="dialog" aria-modal="true" aria-labelledby="p2-issuer-update-title">
      <h2 id="p2-issuer-update-title">确认更新文件</h2>
      <p>签发身份 {prepared.value.sourceName} · 撤回通知序号 {prepared.value.withdrawalSequence}</p>
      <WithdrawalEntries statement={statement}/>
      {prepared.value.collection ? <CollectionContents mode="export" preview={{ collection: prepared.value.collection.collection,
        fingerprint: prepared.value.fingerprint, added: 0, existing: 0, entries: [] }}/>
        : <p>本次更新仅包含撤回通知。</p>}
      {error && <p className="p2-error" role="alert">{error}</p>}
      <label className="p2-check"><input type="checkbox" checked={acknowledge} disabled={busy} onChange={event => setAcknowledge(event.target.checked)}/>我已核对本次更新内容与撤回通知。</label>
      <div className="p2-actions"><button type="button" className="secondary" disabled={busy} onClick={clearPreview}>返回修改</button>
        <button type="button" className="primary" disabled={!statement || !acknowledge || busy} onClick={() => void signUpdate()}><Download size={16}/>{pending ? '正在签发…' : '签发并下载更新'}</button></div>
    </section></div>}
  </details>;
}

export default function ContentIssuer({ packs, refreshKey, onChanged }: { packs: InstalledPack[]; refreshKey: number; onChanged: () => void }) {
  const [snapshot, setSnapshot] = useState<IssuerSnapshot | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const mounted = useRef(true);
  async function load() {
    const id = ++request.current;
    setLoading(true); setError('');
    try { const value = await api<IssuerSnapshot>('/learning/issuers'); if (mounted.current && request.current === id) setSnapshot(value); }
    catch (failure) { if (mounted.current && request.current === id) setError(failure instanceof Error ? failure.message : '无法读取签发身份。'); }
    finally { if (mounted.current && request.current === id) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true;
    if (open) void load();
    else setLoading(false);
    return () => { mounted.current = false; request.current++; };
  }, [open, refreshKey]);
  const sections: ReactNode = snapshot && <>
    <CreateIssuer snapshot={snapshot} packs={packs} onApplied={onChanged}/>
    <IssuerRecovery issuers={snapshot.issuers} onChanged={onChanged} downloadFile={downloadIssuerFile}/>
    {snapshot.issuers.length === 0 ? <p>建立签发身份后可签发资料、撤回通知和更新文件。</p> : <>
      <IssueCollection snapshot={snapshot} packs={packs} onApplied={onChanged}/>
      <IssueWithdrawal snapshot={snapshot} onApplied={onChanged}/>
      <IssueUpdate snapshot={snapshot} onApplied={onChanged}/>
      <details className="p2-issuer-section"><summary>查看签发身份</summary>{snapshot.issuers.map(issuer => <article className="p2-source-card" key={issuer.id}>
        <strong>{issuer.card.name}</strong><p>{issuer.issuanceState==='transferred'?'已交接停用签发':issuer.active?'已启用':'来源已停用'} · 已签发 {issuer.issued.length} 个版本 · 撤回通知 {issuer.withdrawalSequence}</p>
        <p>来源指纹</p><code className="p2-source-fingerprint">{issuer.card.fingerprint}</code>
        <p>对应资料 {issuer.card.packIds.join('、')}</p>
        {issuer.issued.length > 0 && <details><summary>查看已签发版本</summary><ul>{issuer.issued.map(item =>
          <li key={item.packKey}>{item.title} · {item.year} 年 · {item.packKey}</li>)}</ul></details>}
        {snapshot.collections.some(record => record.issuerId === issuer.id) && <details><summary>查看已签发资料集</summary><ul>{snapshot.collections.filter(record => record.issuerId === issuer.id).map(record =>
          <li key={record.id}>{record.title} · {record.packKeys.length} 个版本</li>)}</ul></details>}
        <button type="button" className="secondary" onClick={() => downloadIssuerFile({ filename: `资料来源-${issuer.card.fingerprint.slice(0, 16)}.json`, contents: JSON.stringify(issuer.card, null, 2), recordId: issuer.id, reused: false })}><Download size={15}/>下载公开来源说明</button>
      </article>)}</details>
    </>}
  </>;
  return <section className="p2-import p2-issuer" aria-label="签发工作台"><details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>签发工作台</summary>
    <p>管理自己有权签发的学习资料，并生成可交接的签名文件。</p>
    {loading && <p role="status">正在读取签发身份…</p>}
    {error && <div><p className="p2-error" role="alert">{error}</p><button type="button" className="secondary" disabled={loading} onClick={() => void load()}>重新读取</button></div>}
    {sections}
  </details></section>;
}
