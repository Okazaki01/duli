import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDownToLine, ChevronDown, CircleHelp, KeyRound, Layers3,
  Plus, RefreshCw, Search, Settings2, Trash2, X,
} from 'lucide-react';
import type { Provider } from '../../shared/contracts';
import {
  supplierInputSchema,
  type DiscoveredModels,
  type ModelSupplier,
  type SupplierInput,
  type SupplierPreset,
  type SupplierSnapshot,
} from '../../shared/model-suppliers';
import type { HarnessEngine } from '../../shared/harness';
import { isOfficialOpenAi, supportsTextConversation } from '../../shared/reasoning';
import { api, ApiError, useWorkspace } from '../workspace';
import AiBudgetPanel from '../ai-tutor/AiBudgetPanel';
import ProviderModelForm from './ProviderModelForm';
import PrivatePlan from './PrivatePlan';
import './model-suppliers.css';

type SupplierDraft = Omit<SupplierInput, 'apiKey'> & { apiKey: string };
type Editor = { kind: 'supplier'; supplier: ModelSupplier | null; preset?: SupplierPreset }
  | { kind: 'model'; supplier: ModelSupplier; model: Provider | null };
type Confirmation = { kind: 'discard'; navigation?: boolean }
  | { kind: 'supplier'; supplier: ModelSupplier }
  | { kind: 'model'; supplier: ModelSupplier; model: Provider };
type TestOperation = { id: string; status: 'pending' | 'done' | 'unknown' };
type Discovery = {
  supplierId: string;
  revision: number;
  models: string[];
  selected: string[];
  query: string;
  shown: number;
  loading: boolean;
  error: string;
  notice: string;
};

const harnessNames: Record<HarnessEngine, string> = { dsh: 'DSH', openhands: '已移除的执行器' };
const protocolNames: Record<SupplierInput['type'], string> = {
  'openai-chat': '通用接口',
  'openai-responses': 'OpenAI Responses',
  anthropic: 'Claude 专用接口',
  ollama: '本机 Ollama',
};
const defaultUrls: Record<SupplierInput['type'], string> = {
  'openai-chat': 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://127.0.0.1:11434/api',
};
const supplierUrl = (id: string) => '/model-suppliers/' + encodeURIComponent(id);
const modelUrl = (supplierId: string, modelId: string) =>
  supplierUrl(supplierId) + '/models/' + encodeURIComponent(modelId);
const displayMark = (name: string) => Array.from(name.trim())[0]?.toUpperCase() ?? 'M';
function connectionProblem(problem: unknown): string {
  const code = problem instanceof ApiError ? problem.code : undefined;
  if (code === 'PRIVATE_ADDRESS_BLOCKED') return '服务域名解析到了内网或保留地址。请检查网络，或在“编辑连接 → 网络选项”尝试备用域名解析。';
  if (code === 'PROVIDER_HTTP_401') return '服务商未接受密钥，请检查 OpenAI API Key 是否有效。';
  if (code === 'PROVIDER_HTTP_403') return '服务商拒绝访问，请检查账号和模型使用权限。';
  if (code === 'PROVIDER_HTTP_429') return '服务商报告限流或额度不足，请检查 API 额度、账单及速率限制。';
  if (code === 'PROVIDER_HTTP_404') return '服务商未找到该模型或接口，请检查模型 ID 和使用权限。';
  if (code === 'PROVIDER_TIMEOUT' || code === 'PROVIDER_CONNECTION_FAILED') return '无法连接模型服务，请检查当前网络、代理和域名解析。';
  return problem instanceof Error ? problem.message : '连接未完成，请检查网络和模型设置。';
}

function Modal({ title, description, onClose, busy = false, children, layer = false }: {
  title: string;
  description?: string;
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
  layer?: boolean;
}) {
  const frame = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const timer = requestAnimationFrame(() => {
      const target = frame.current?.querySelector<HTMLElement>('[data-mc-autofocus]') ??
        frame.current?.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), button:not(:disabled)');
      target?.focus();
    });
    return () => {
      cancelAnimationFrame(timer);
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  return <div className={'mc-overlay' + (layer ? ' mc-overlay-layer' : '')}
    onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section className={'mc-dialog' + (layer ? ' mc-confirm-dialog' : '')} ref={frame}
      role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => {
        if (event.key === 'Escape' && !busy) { event.stopPropagation(); onClose(); return; }
        if (event.key !== 'Tab') return;
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]',
        )].filter(element => element.offsetParent !== null);
        if (!controls.length) return;
        if (event.shiftKey && document.activeElement === controls[0]) {
          event.preventDefault(); controls.at(-1)?.focus();
        } else if (!event.shiftKey && document.activeElement === controls.at(-1)) {
          event.preventDefault(); controls[0].focus();
        }
      }}>
      <header className="mc-dialog-header">
        <span className="mc-dialog-symbol">{layer ? <CircleHelp size={18}/> : <Settings2 size={18}/>}</span>
        <div><h2>{title}</h2>{description && <p>{description}</p>}</div>
        <button type="button" className="mc-icon-button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={16}/></button>
      </header>
      {children}
    </section>
  </div>;
}

function SupplierForm({ supplier, preset, harnesses, onDirty, onCancel, onSaved }: {
  supplier: ModelSupplier | null;
  preset?: SupplierPreset;
  harnesses: SupplierSnapshot['harnesses'];
  onDirty: () => void;
  onCancel: () => void;
  onSaved: (supplier: ModelSupplier) => void;
}) {
  const w = useWorkspace();
  const [draft, setDraft] = useState<SupplierDraft>(() => ({
    name: supplier?.name ?? preset?.name ?? '',
    identifier: supplier?.identifier ?? preset?.identifier ?? 'custom-' + crypto.randomUUID().slice(0, 8),
    presetId: supplier?.presetId ?? preset?.id,
    type: supplier?.type ?? preset?.type ?? 'openai-chat',
    baseUrl: supplier?.baseUrl ?? preset?.baseUrl ?? '',
    apiKey: '',
    enabled: supplier?.enabled ?? true,
    publicDns: supplier?.publicDns ?? false,
    harnesses: supplier ? [...supplier.harnesses] : preset?.id === 'openai' ? ['dsh'] : harnesses.map(item => item.id),
  }));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const operation = useRef<string | null>(null);

  function patch(values: Partial<SupplierDraft>) {
    operation.current = null;
    setDraft(current => ({ ...current, ...values }));
    setError('');
    onDirty();
  }
  function changeType(type: SupplierInput['type']) {
    const useDefault = !draft.baseUrl || draft.baseUrl === defaultUrls[draft.type];
    patch({ type, ...(useDefault ? { baseUrl: defaultUrls[type] } : {}),
      ...(type === 'ollama' ? { publicDns: false } : {}) });
  }
  function toggleHarness(id: SupplierDraft['harnesses'][number]) {
    patch({ harnesses: draft.harnesses.includes(id)
      ? draft.harnesses.filter(value => value !== id)
      : [...draft.harnesses, id] });
  }
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !w.beginMutation()) return;
    setPending(true);
    setError('');
    try {
      const candidate = { ...draft, apiKey: draft.type === 'ollama' || !draft.apiKey.trim() ? undefined : draft.apiKey };
      const parsed = supplierInputSchema.safeParse(candidate);
      if (!parsed.success) throw Error('请检查名称、标识、连接方式和服务地址。标识可使用字母、数字、点、下划线和短横线。');
      if (parsed.data.type !== 'ollama' && !parsed.data.apiKey && !supplier?.hasKey)
        throw Error('请填写供应商提供的密钥。');
      operation.current ??= crypto.randomUUID();
      const payload = { ...parsed.data, operationId: operation.current,
        ...(supplier ? { revision: supplier.revision } : {}) };
      const saved = await api<ModelSupplier>(supplier ? supplierUrl(supplier.id) : '/model-suppliers',
        supplier ? 'PUT' : 'POST', payload, AbortSignal.timeout(20000));
      operation.current = null;
      onSaved(saved);
    } catch (problem) {
      setError((problem as Error).message + ' 请核对后重试；表单内容会保留。');
    } finally {
      setPending(false);
      w.endMutation();
    }
  }

  const quickOpenAi = !supplier && preset?.id === 'openai';
  const connectionFields = <div className="mc-form-grid">
        <label>供应商名称
          <input data-mc-autofocus required maxLength={50} value={draft.name}
            placeholder="例如 DeepSeek 或我的中转服务" onChange={event => patch({ name: event.target.value })}/>
        </label>
        <label>供应商标识
          <input required maxLength={64} value={draft.identifier}
            placeholder="例如 deepseek" onChange={event => patch({ identifier: event.target.value })}/>
          <small>用于区分连接，可填写字母、数字、点、下划线或短横线。</small>
        </label>
        <label>连接方式
          <select value={draft.type} onChange={event => changeType(event.target.value as SupplierInput['type'])}>
            <option value="openai-chat">通用接口（OpenAI Chat）</option>
            <option value="openai-responses">OpenAI Responses</option>
            <option value="anthropic">Claude 专用接口</option>
            <option value="ollama">本机 Ollama</option>
          </select>
        </label>
        <label>服务地址
          <input type="url" required maxLength={500} value={draft.baseUrl}
            placeholder={defaultUrls[draft.type]} onChange={event => patch({ baseUrl: event.target.value })}/>
        </label>
      </div>;
  const connectionOptions = <>
      <fieldset className="mc-harness-field">
        <legend>用于哪些 Harness</legend>
        <div className="mc-harness-options">
          {harnesses.map(item => <label className={draft.harnesses.includes(item.id) ? 'is-selected' : ''} key={item.id}>
            <input type="checkbox" checked={draft.harnesses.includes(item.id)} onChange={() => toggleHarness(item.id)}/>
            <span>{item.name}</span>
          </label>)}
          <button type="button" className="mc-text-button" disabled={draft.harnesses.length === harnesses.length}
            onClick={() => patch({ harnesses: harnesses.map(item => item.id) })}>全选</button>
          <button type="button" className="mc-text-button" disabled={!draft.harnesses.length}
            onClick={() => patch({ harnesses: [] })}>清空</button>
        </div>
        <p>{draft.harnesses.length ? '所选执行器可以使用此连接下的兼容模型。' : '当前没有选择执行器。'}</p>
        {draft.type === 'openai-responses' && <p>官方 OpenAI Responses 连接可用于 DSH。</p>}
        {draft.type !== 'openai-chat' && draft.type !== 'openai-responses' && <p>其他供应商接入 DSH 时使用通用 Chat 接口。</p>}
      </fieldset>
      <label className="mc-switch"><input type="checkbox" checked={draft.enabled}
        onChange={event => patch({ enabled: event.target.checked })}/>启用此供应商</label>
      {draft.type !== 'ollama' && <details className="mc-network">
        <summary>网络选项</summary>
        <label className="mc-switch"><input type="checkbox" checked={draft.publicDns}
          onChange={event => patch({ publicDns: event.target.checked })}/>连接故障时尝试备用域名解析</label>
        <p>启用后会向 Cloudflare 查询服务商域名。</p>
      </details>}
  </>;
  return <form className="mc-supplier-form" onSubmit={event => void save(event)}>
    <div className="mc-form-body">
      {error && <p className="mc-alert" role="alert">{error}</p>}
      {quickOpenAi && <p>连接 OpenAI 后，可获取模型清单或手动输入模型 ID。默认使用官方地址和 Responses，启用 DSH。</p>}
      {!quickOpenAi && connectionFields}
      {draft.type !== 'ollama' && <div className="mc-form-grid"><label className="mc-form-wide">密钥（API Key）
        <input data-mc-autofocus={quickOpenAi || undefined} type="password" autoComplete="new-password" maxLength={2000} value={draft.apiKey}
          placeholder={supplier?.hasKey ? '留空保留当前密钥' : '粘贴供应商提供的密钥'}
          onChange={event => patch({ apiKey: event.target.value })}/>
        {supplier?.hasKey && <small>更新密钥时填写新值。更换服务主机时需要填写对应密钥。</small>}
      </label></div>}
      {quickOpenAi ? <details className="mc-network"><summary>更多连接设置</summary>{connectionFields}{connectionOptions}</details> : connectionOptions}
    </div>
    <footer className="mc-dialog-actions">
      <button type="button" className="mc-button" disabled={pending} onClick={onCancel}>取消</button>
      <button type="submit" className="mc-button mc-button-primary" disabled={pending || w.workspaceBusy}>
        {pending ? '正在保存…' : '保存连接'}
      </button>
    </footer>
  </form>;
}

function DiscoveredList({ data, supplier, busy, onQuery, onToggle, onAll, onClear, onMore, onAdd, onRetry }: {
  data: Discovery;
  supplier: ModelSupplier;
  busy: boolean;
  onQuery: (value: string) => void;
  onToggle: (id: string) => void;
  onAll: () => void;
  onClear: () => void;
  onMore: () => void;
  onAdd: () => void;
  onRetry: () => void;
}) {
  const existing = new Set(supplier.models.map(model => model.model));
  const selected = new Set(data.selected);
  const filtered = data.models.filter(name => name.toLocaleLowerCase().includes(data.query.trim().toLocaleLowerCase()));
  const availableCount = data.models.filter(name => !existing.has(name)).length;
  const stale = data.revision !== supplier.revision;
  return <section className="mc-discovery" aria-label="供应商模型清单">
    <div className="mc-discovery-head">
      <div><strong>可添加的模型</strong><small>{data.loading ? '正在获取…' : '共 ' + data.models.length + ' 个 · 已选 ' + data.selected.length + ' 个'}</small></div>
      <button type="button" className="mc-icon-button" title="重新获取" aria-label="重新获取模型清单"
        disabled={data.loading || busy} onClick={onRetry}><RefreshCw size={14}/></button>
    </div>
    {data.error && <p className="mc-alert" role="alert">{data.error}</p>}
    {stale && <p className="mc-inline-note">连接设置已变化，请重新获取模型清单。</p>}
    {data.notice && !data.loading && <p className="mc-inline-note">{data.notice}</p>}
    {!data.loading && !!data.models.length && <>
      <div className="mc-discovery-tools">
        <label className="mc-search"><Search size={14}/><input aria-label="搜索可添加模型" value={data.query}
          placeholder="搜索模型 ID" onChange={event => onQuery(event.target.value)}/></label>
        <button type="button" className="mc-text-button" disabled={busy || !availableCount || data.selected.length === availableCount}
          onClick={onAll}>全选未添加</button>
        <button type="button" className="mc-text-button" disabled={busy || !data.selected.length} onClick={onClear}>清空</button>
      </div>
      <div className="mc-discovery-list">
        {filtered.slice(0, data.shown).map(id => <label className={'mc-discovery-model' + (existing.has(id) ? ' is-existing' : '')} key={id}>
          <input type="checkbox" checked={selected.has(id)} disabled={busy || existing.has(id)} onChange={() => onToggle(id)}/>
          <span title={id}>{id}</span>{existing.has(id) && <small>已添加</small>}
        </label>)}
        {!filtered.length && <p className="mc-empty-inline">没有找到匹配的模型。</p>}
        {filtered.length > data.shown && <button type="button" className="mc-more" onClick={onMore}>显示更多</button>}
      </div>
      <div className="mc-discovery-footer">
        <span>选中一个或多个模型后添加。</span>
        <button type="button" className="mc-button mc-button-primary" disabled={busy || stale || !data.selected.length} onClick={onAdd}>
          添加已选 {data.selected.length ? '(' + data.selected.length + ')' : ''}
        </button>
      </div>
    </>}
    {!data.loading && !data.error && !data.models.length && <p className="mc-empty-inline">没有获取到模型，可手动添加模型 ID。</p>}
  </section>;
}

export default function Models() {
  const w = useWorkspace();
  const [section,setSection] = useState<'api'|'plan'>('api');
  const [snapshot, setSnapshot] = useState<SupplierSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [openId, setOpenId] = useState('');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [dirty, setDirty] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [confirmationError, setConfirmationError] = useState('');
  const [discovery, setDiscovery] = useState<Discovery | null>(null);
  const [mutation, setMutation] = useState('');
  const [testing, setTesting] = useState('');
  const [, setTestRevision] = useState(0);
  const [modelsShown, setModelsShown] = useState<Record<string, number>>({});
  const mounted = useRef(false);
  const loadSequence = useRef(0);
  const discoverySequence = useRef(0);
  const operations = useRef<Record<string, { signature: string; id: string }>>({});
  const testOperations = useRef<Record<string, TestOperation>>((() => {
    try { return JSON.parse(sessionStorage.getItem('duli-connection-tests') ?? '{}'); }
    catch { return {}; }
  })());

  async function refresh(quiet = false) {
    const sequence = ++loadSequence.current;
    if (!quiet) setLoading(true);
    try {
      const value = await api<SupplierSnapshot>('/model-suppliers', 'GET', undefined, AbortSignal.timeout(15000));
      if (mounted.current && sequence === loadSequence.current) {
        setSnapshot(value);
        setError('');
      }
      return true;
    } catch (problem) {
      if (mounted.current && sequence === loadSequence.current) setError('读取供应商失败：' + (problem as Error).message);
      return false;
    } finally {
      if (mounted.current && sequence === loadSequence.current) setLoading(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; loadSequence.current++; discoverySequence.current++; };
  }, []);
  useEffect(() => {
    if (!dirty) return;
    w.setNavigationGuard(() => { setConfirmation({ kind: 'discard', navigation: true }); return false; });
    return () => w.setNavigationGuard(null);
  }, [dirty]);

  function operationFor(key: string, payload: unknown) {
    const signature = JSON.stringify(payload);
    const current = operations.current[key];
    if (current?.signature === signature) return current.id;
    const id = crypto.randomUUID();
    operations.current[key] = { signature, id };
    return id;
  }
  function storeTestOperation(id: string, value?: TestOperation) {
    if (value) testOperations.current[id] = value; else delete testOperations.current[id];
    try { sessionStorage.setItem('duli-connection-tests', JSON.stringify(testOperations.current)); } catch { /* In-memory recovery remains available. */ }
    setTestRevision(current => current + 1);
  }
  function clearTestOperations(ids: string[]) {
    let changed = false;
    for (const id of ids) {
      if (testOperations.current[id]) { delete testOperations.current[id]; changed = true; }
    }
    if (!changed) return;
    try { sessionStorage.setItem('duli-connection-tests', JSON.stringify(testOperations.current)); } catch { /* In-memory recovery remains available. */ }
    setTestRevision(current => current + 1);
  }
  function applySupplier(value: ModelSupplier) {
    setSnapshot(current => current ? { ...current, suppliers: current.suppliers.some(item => item.id === value.id)
      ? current.suppliers.map(item => item.id === value.id ? value : item)
      : [...current.suppliers, value] } : current);
  }
  async function refreshAfterSave() {
    const [list, workspace] = await Promise.all([refresh(true), w.refresh().then(() => true, () => false)]);
    if (mounted.current && (!list || !workspace)) setNotice('设置已保存，部分页面数据尚未刷新。可点击刷新核对。');
  }
  function closeEditor() {
    if (w.workspaceBusy) return;
    if (dirty) { setConfirmation({ kind: 'discard' }); return; }
    setEditor(null);
  }
  function openSupplier(supplier: ModelSupplier | null, preset?: SupplierPreset) {
    setDirty(false); setError(''); setEditor({ kind: 'supplier', supplier, preset });
  }
  function openModel(supplier: ModelSupplier, model: Provider | null) {
    setDirty(false); setError(''); setEditor({ kind: 'model', supplier, model });
  }
  function toggleSupplier(id: string) {
    if (discovery?.loading) {
      discoverySequence.current++;
      setDiscovery(null);
    }
    setOpenId(current => current === id ? '' : id);
  }

  async function discover(supplier: ModelSupplier) {
    const sequence = ++discoverySequence.current;
    setDiscovery({ supplierId: supplier.id, revision: supplier.revision, models: [], selected: [],
      query: '', shown: 150, loading: true, error: '', notice: '' });
    try {
      const result = await api<DiscoveredModels>(supplierUrl(supplier.id) + '/discover', 'POST',
        { revision: supplier.revision }, AbortSignal.timeout(30000));
      if (result.supplierId !== supplier.id || result.revision !== supplier.revision) throw Error('连接设置已变化，请重新获取。');
      const models=[...new Set(result.models)].filter(model=>supportsTextConversation({baseUrl:supplier.baseUrl,model}));
      if (mounted.current && sequence === discoverySequence.current) setDiscovery({
        supplierId: supplier.id, revision: supplier.revision, models, selected: [],
        query: '', shown: 150, loading: false, error: '', notice: result.notice + (isOfficialOpenAi(supplier) ? ' 已隐藏图像、音频等非文本对话专用模型。' : ''),
      });
    } catch (problem) {
      const message = connectionProblem(problem) + ' 也可以手动添加模型 ID。';
      if (mounted.current && sequence === discoverySequence.current) setDiscovery({
        supplierId: supplier.id, revision: supplier.revision, models: [], selected: [], query: '', shown: 150,
        loading: false, error: message, notice: '',
      });
    }
  }
  async function addDiscovered(supplier: ModelSupplier) {
    if (!discovery || discovery.supplierId !== supplier.id || !discovery.selected.length || !w.beginMutation()) return;
    const input = { revision: discovery.revision, models: discovery.selected };
    const key = 'models:' + supplier.id;
    const operationId = operationFor(key, input);
    setMutation(key); setError('');
    try {
      const saved = await api<ModelSupplier>(supplierUrl(supplier.id) + '/models', 'POST',
        { ...input, operationId }, AbortSignal.timeout(30000));
      delete operations.current[key];
      applySupplier(saved);
      setDiscovery(null);
      setNotice('已添加所选模型。');
      await refreshAfterSave();
    } catch (problem) {
      setDiscovery(current => current && current.supplierId === supplier.id
        ? { ...current, error: (problem as Error).message + ' 可保留选择并重试同一次添加。' } : current);
    } finally { setMutation(''); w.endMutation(); }
  }
  async function testModel(model: Provider) {
    if (testing || !w.beginMutation()) return;
    const previous = testOperations.current[model.id];
    const operationId = previous && previous.status !== 'done' ? previous.id : crypto.randomUUID();
    setTesting(model.id); setError('');
    storeTestOperation(model.id, { id: operationId, status: 'pending' });
    try {
      const result = await api<{ text: string; budgetStatus: string }>('/providers/' + encodeURIComponent(model.id) + '/test',
        'POST', { operationId });
      const unknown = result.budgetStatus === 'unknown-reserved';
      storeTestOperation(model.id, { id: operationId, status: unknown ? 'unknown' : 'done' });
      w.setToast('连接测试已返回' + (unknown ? '，用量待确认' : '') + '：' + result.text.slice(0, 60));
    } catch (problem) {
      storeTestOperation(model.id, { id: operationId, status: 'unknown' });
      setError(connectionProblem(problem) + ' 测试结果未确认时不会自动重发；可重试同一次测试。');
    } finally {
      setTesting('');
      await w.refresh().catch(() => {});
      w.endMutation();
    }
  }
  async function confirmRemove() {
    if (!confirmation || confirmation.kind === 'discard' || !w.beginMutation()) return;
    const selected = confirmation;
    const supplier = selected.supplier;
    const key = selected.kind === 'model' ? 'remove-model:' + selected.model.id : 'remove-supplier:' + supplier.id;
    const input = { revision: supplier.revision, acknowledge: true as const };
    const operationId = operationFor(key, input);
    setMutation(key); setConfirmationError('');
    try {
      if (selected.kind === 'model') {
        const saved = await api<ModelSupplier>(modelUrl(supplier.id, selected.model.id), 'DELETE',
          { ...input, operationId }, AbortSignal.timeout(20000));
        applySupplier(saved);
        storeTestOperation(selected.model.id);
        if (w.providerId === selected.model.id) w.setProviderId('');
        setNotice('模型已删除。');
      } else {
        await api(supplierUrl(supplier.id), 'DELETE', { ...input, operationId }, AbortSignal.timeout(20000));
        setSnapshot(current => current ? { ...current, suppliers: current.suppliers.filter(item => item.id !== supplier.id) } : current);
        clearTestOperations(supplier.models.map(model => model.id));
        if (supplier.models.some(model => model.id === w.providerId)) w.setProviderId('');
        setOpenId(''); setDiscovery(null); setNotice('供应商已删除。');
      }
      delete operations.current[key];
      setConfirmation(null);
      await refreshAfterSave();
    } catch (problem) {
      setConfirmationError((problem as Error).message + ' 请核对后重试。');
    } finally { setMutation(''); w.endMutation(); }
  }

  const rows = useMemo(() => {
    if (!snapshot) return [];
    const used = new Set<string>();
    const ordered: { key: string; preset?: SupplierPreset; supplier?: ModelSupplier }[] = [];
    for (const preset of snapshot.presets) {
      const connected = snapshot.suppliers.filter(supplier => supplier.presetId === preset.id ||
        (!supplier.presetId && supplier.name.toLocaleLowerCase() === preset.name.toLocaleLowerCase()));
      if (!connected.length) ordered.push({ key: 'preset:' + preset.id, preset });
      for (const supplier of connected) {
        used.add(supplier.id);
        ordered.push({ key: supplier.id, supplier, preset });
      }
    }
    for (const supplier of snapshot.suppliers) if (!used.has(supplier.id)) ordered.push({ key: supplier.id, supplier });
    return ordered;
  }, [snapshot]);
  const modelCount = snapshot?.suppliers.reduce((sum, supplier) => sum + supplier.models.length, 0) ?? 0;

  return <div className="mc-page">
    <header className="mc-page-heading">
      <div><h1>模型连接</h1></div>
      <div className="mc-methods" role="group" aria-label="连接方式">
        <button type="button" aria-pressed={section==='api'} onClick={()=>setSection('api')}>API 连接</button>
        <button type="button" aria-pressed={section==='plan'} onClick={()=>setSection('plan')}>私人订阅</button>
      </div>
    </header>
    {section==='plan' ? <PrivatePlan/> : <>
    {error && <div className="mc-alert" role="alert"><span>{error}</span><button type="button" aria-label="关闭提示" onClick={() => setError('')}><X size={14}/></button></div>}
    {notice && <div className="mc-notice" role="status"><span>{notice}</span><button type="button" aria-label="关闭提示" onClick={() => setNotice('')}><X size={14}/></button></div>}
    <section className="mc-directory" aria-label="供应商列表">
      <div className="mc-directory-heading">
        <div><h2>API 供应商</h2>{snapshot && <span>{snapshot.suppliers.length} 个连接 · {modelCount} 个模型</span>}</div>
        <div className="mc-compact-actions"><button type="button" className="mc-button mc-button-primary" disabled={w.workspaceBusy || !snapshot}
          onClick={() => openSupplier(null)}><Plus size={14}/>自定义供应商</button>
        <button type="button" className="mc-button mc-button-quiet" disabled={loading || w.workspaceBusy}
          onClick={() => void refresh()}><RefreshCw size={13}/>刷新</button></div>
      </div>
      {loading && !snapshot ? <p className="mc-empty" role="status">正在读取连接…</p>
        : !snapshot ? <div className="mc-empty"><p>暂时无法读取连接。</p><button type="button" className="mc-button" onClick={() => void refresh()}>重试</button></div>
        : <div className="mc-supplier-list">{rows.map(({ key, supplier, preset }) => {
          const expanded = !!supplier && openId === supplier.id;
          const harnessLabel = supplier?.harnesses.length ? supplier.harnesses.map(id => harnessNames[id]).join(' / ') : '未选择 Harness';
          return <article className={'mc-supplier ' + (expanded ? 'is-open' : '')} key={key}>
            <button type="button" className="mc-supplier-row" aria-expanded={supplier ? expanded : undefined}
              disabled={w.workspaceBusy} onClick={() => supplier ? toggleSupplier(supplier.id) : openSupplier(null, preset)}>
              <span className="mc-supplier-mark" aria-hidden="true">{preset?.mark ?? displayMark(supplier?.name ?? '')}</span>
              <span className="mc-supplier-identity"><strong>{supplier?.name ?? preset?.name}</strong>
                <small>{supplier?.identifier ?? preset?.identifier}</small></span>
              <span className="mc-row-models">{supplier ? supplier.models.length + ' 个模型' : '添加连接'}</span>
              <span className="mc-row-harness">{supplier ? harnessLabel : '配置后可选择模型'}</span>
              <span className={'mc-row-status ' + (supplier?.enabled ? 'is-ready' : '')}>
                {supplier ? supplier.enabled ? '已启用' : '已停用' : '待配置'}
              </span>
              <ChevronDown className="mc-row-chevron" size={15}/>
            </button>
            {expanded && supplier && <div className="mc-supplier-detail">
              <div className="mc-connection-line">
                <div><span>连接信息</span><strong>{protocolNames[supplier.type]}</strong>
                  <small title={supplier.baseUrl}>{supplier.baseUrl}</small>
                  <span className="mc-key-status"><KeyRound size={12}/>{supplier.type === 'ollama' ? '本机服务' : supplier.hasKey ? '密钥已保存' : '未保存密钥'}</span></div>
                <div className="mc-compact-actions">
                  <button type="button" className="mc-button" disabled={w.workspaceBusy} onClick={() => openSupplier(supplier)}><Settings2 size={13}/>编辑连接</button>
                  <button type="button" className="mc-icon-button mc-danger" aria-label={'删除供应商 ' + supplier.name} title="删除供应商"
                    disabled={w.workspaceBusy} onClick={() => { setConfirmationError(''); setConfirmation({ kind: 'supplier', supplier }); }}><Trash2 size={14}/></button>
                </div>
              </div>
              {supplier.type === 'openai-responses' && supplier.harnesses.length > 0 &&
                <p className="mc-inline-note">官方 OpenAI Responses 连接可用于 DSH 和导师课堂。</p>}
              {supplier.type !== 'openai-chat' && supplier.type !== 'openai-responses' && supplier.harnesses.length > 0 &&
                <p className="mc-inline-note">其他供应商接入 DSH 时使用通用 Chat 接口。</p>}
              <div className="mc-model-heading">
                <div><h3>模型</h3><span>{supplier.models.length} 个</span></div>
                <div className="mc-compact-actions">
                  <button type="button" className="mc-button" disabled={w.workspaceBusy || discovery?.loading}
                    onClick={() => void discover(supplier)}><ArrowDownToLine size={13}/>获取模型清单</button>
                  <button type="button" className="mc-button mc-button-accent" disabled={w.workspaceBusy}
                    onClick={() => openModel(supplier, null)}><Plus size={13}/>手动添加</button>
                </div>
              </div>
              {discovery?.supplierId === supplier.id && <DiscoveredList data={discovery} supplier={supplier} busy={w.workspaceBusy}
                onQuery={query => setDiscovery(current => current ? { ...current, query, shown: 150 } : current)}
                onToggle={id => setDiscovery(current => current ? { ...current, selected: current.selected.includes(id)
                  ? current.selected.filter(value => value !== id) : [...current.selected, id] } : current)}
                onAll={() => setDiscovery(current => current ? { ...current, selected: current.models.filter(id => !supplier.models.some(model => model.model === id)) } : current)}
                onClear={() => setDiscovery(current => current ? { ...current, selected: [] } : current)}
                onMore={() => setDiscovery(current => current ? { ...current, shown: current.shown + 150 } : current)}
                onAdd={() => void addDiscovered(supplier)} onRetry={() => void discover(supplier)}/>}
              <div className="mc-model-list">
                {supplier.models.slice(0, modelsShown[supplier.id] ?? 60).map(model => {
                  const operation = testOperations.current[model.id];
                  return <article className="mc-model-row" key={model.id}>
                    <span className={'mc-model-dot ' + (model.enabled ? 'is-enabled' : '')}/>
                    <div className="mc-model-identity"><strong title={model.name}>{model.name}</strong>
                      {model.name !== model.model && <small title={model.model}>{model.model}</small>}
                      {operation?.status === 'unknown' && <small className="mc-pending">上次测试结果待确认，重试沿用同一次操作。</small>}
                    </div>
                    <span className="mc-model-state">{model.modelEnabled === false ? '模型已停用' : model.enabled ? '可使用' : '供应商已停用'}</span>
                    <div className="mc-compact-actions">
                      <button type="button" className="mc-button mc-model-action" disabled={w.workspaceBusy}
                        onClick={() => openModel(supplier, model)}>参数</button>
                      <button type="button" className="mc-button mc-model-action" disabled={w.workspaceBusy || !model.enabled}
                        title="测试连接会调用模型，可能产生费用" onClick={() => void testModel(model)}>
                        {testing === model.id ? '测试中…' : operation?.status === 'unknown' || operation?.status === 'pending' ? '重试测试' : '测试'}
                      </button>
                      <button type="button" className="mc-icon-button mc-danger" disabled={w.workspaceBusy}
                        aria-label={'删除模型 ' + model.name} title="删除模型"
                        onClick={() => { setConfirmationError(''); setConfirmation({ kind: 'model', supplier, model }); }}><Trash2 size={14}/></button>
                    </div>
                  </article>;
                })}
                {supplier.models.length > (modelsShown[supplier.id] ?? 60) && <button type="button" className="mc-more"
                  onClick={() => setModelsShown(current => ({ ...current, [supplier.id]: (current[supplier.id] ?? 60) + 60 }))}>
                  显示更多模型 · 还剩 {supplier.models.length - (modelsShown[supplier.id] ?? 60)} 个
                </button>}
                {!supplier.models.length && <div className="mc-no-models"><Layers3 size={18}/><div><strong>还没有添加模型</strong><span>获取供应商清单，或填写模型 ID。</span></div></div>}
              </div>
              {!!supplier.models.length && <p className="mc-test-note">“测试”会调用模型，可能产生费用。</p>}
            </div>}
          </article>;
        })}</div>}
    </section>
    <details className="mc-usage"><summary>查看调用和费用记录</summary><AiBudgetPanel/></details></>}

    {editor && <Modal title={editor.kind === 'supplier' ? editor.supplier ? '编辑供应商' : '添加供应商' : editor.model ? '模型设置' : '添加模型'}
      description={editor.kind === 'supplier' ? '填写连接信息，并选择可使用的执行器。' : editor.supplier.name + ' · 模型参数'}
      busy={w.workspaceBusy} onClose={closeEditor}>
      {editor.kind === 'supplier' ? <SupplierForm key={editor.supplier?.id ?? editor.preset?.id ?? 'custom'}
        supplier={editor.supplier} preset={editor.preset} harnesses={snapshot?.harnesses ?? []} onDirty={() => setDirty(true)}
        onCancel={closeEditor} onSaved={saved => {
          if (editor.supplier) clearTestOperations(saved.models.map(model => model.id));
          applySupplier(saved); setOpenId(saved.id); setEditor(null); setDirty(false); setNotice('供应商连接已保存。');
          void refreshAfterSave();
          if(!editor.supplier&&editor.preset?.id==='openai')void discover(saved);
        }}/> : <div className="mc-model-form-wrap"><ProviderModelForm
          key={editor.supplier.id + ':' + (editor.model?.id ?? 'new')}
          supplier={editor.supplier} selected={editor.model} onDirty={() => setDirty(true)} onDone={saved => {
            applySupplier(saved);
            if (editor.model) clearTestOperations([editor.model.id]);
            setEditor(null); setDirty(false); void refresh(true);
          }}/></div>}
    </Modal>}

    {confirmation && <Modal layer title={confirmation.kind === 'discard' ? '放弃未保存的修改？' :
      confirmation.kind === 'supplier' ? '删除供应商？' : '删除模型？'} busy={!!mutation}
      onClose={() => { if (!mutation) { setConfirmation(null); setConfirmationError(''); } }}>
      <div className="mc-confirm-body">
        {confirmation.kind === 'discard'
          ? <p>当前表单有未保存的修改。{confirmation.navigation ? '放弃后可继续切换页面。' : '放弃后会关闭编辑。'}</p>
          : confirmation.kind === 'supplier'
            ? <p>删除“{confirmation.supplier.name}”会同时移除其 {confirmation.supplier.models.length} 个模型配置。使用这些模型的对话或助手需要重新选择。</p>
            : <p>删除“{confirmation.model.name}”后，使用此模型的对话或助手需要重新选择。</p>}
        {confirmationError && <p className="mc-alert" role="alert">{confirmationError}</p>}
      </div>
      <footer className="mc-dialog-actions">
        <button type="button" className="mc-button" data-mc-autofocus disabled={!!mutation}
          onClick={() => { setConfirmation(null); setConfirmationError(''); }}>
          {confirmation.kind === 'discard' ? '继续编辑' : '取消'}
        </button>
        {confirmation.kind === 'discard'
          ? <button type="button" className="mc-button mc-button-primary" onClick={() => {
            setEditor(null); setDirty(false); setConfirmation(null); w.setNavigationGuard(null); void refresh(true);
          }}>放弃修改</button>
          : <button type="button" className="mc-button mc-button-danger" disabled={!!mutation}
            onClick={() => void confirmRemove()}>{mutation ? '正在删除…' : '确认删除'}</button>}
      </footer>
    </Modal>}
  </div>;
}
