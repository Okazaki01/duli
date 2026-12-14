import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FEEDBACK_POLICY, feedbackCommandSchema, feedbackContentSchema, feedbackReceiptSchema,
  type CloudFeedbackEvent, type CloudFeedbackTicket, type FeedbackCommand, type FeedbackContent,
  type FeedbackOverview, type FeedbackPending, type FeedbackPreview, type FeedbackReceipt } from '../../../../packages/contracts/src/cloud-feedback';
import { PROJECTION_POLICY, type ProjectionState } from '../../../../packages/contracts/src/feedback-projection';
import type { SecurityState } from '../../../../packages/contracts/src/governance';
import { api, ApiError } from '../workspace';
import { friendlyError } from '../friendly-errors';
import FeedbackProjectionPanel, { ProjectionMetadata } from './FeedbackProjectionPanel';
import './CloudFeedbackPanel.css';

type Source = { ticketId: string; revision: number };
type LocalSource = { id: string; revision: number; title: string };
type Detail = { ticket: CloudFeedbackTicket; events: CloudFeedbackEvent[]; nextCursor: string | null };
type Draft = { kind: 'create' | 'reopen'; content: FeedbackContent; source?: Source; ticketId?: string; expectedRevision?: number };
type ProjectionPreview = FeedbackPreview & { policy: typeof PROJECTION_POLICY };
type Attempt = { command: FeedbackCommand; requestHash: string; generation: string; createdAt: string; path: 'confirm' | 'command'; body: unknown; receipt?: FeedbackReceipt };
type Recovery = { command: FeedbackCommand; generation: string; createdAt: string; requestHash?: string; receipt?: FeedbackReceipt; attempt?: Attempt };

// The transport persists its original before sending. Keep the exact attempt in memory as
// well until the transport has exposed it, including when navigation interrupts a reply.
const attempts = new Map<string, Attempt>();
const emptyContent = (): FeedbackContent => ({ title: '', description: '', steps: '', expected: '', actual: '' });
const fields = [ ['title', '问题标题', 120], ['description', '问题描述', 4000], ['steps', '出现问题前做了什么（选填）', 3000],
  ['expected', '你希望发生什么（选填）', 2000], ['actual', '实际发生了什么（选填）', 2000] ] as const;
const statusNames: Record<CloudFeedbackTicket['status'], string> = { open: '待处理', processing: '处理中', resolved: '已解决', withdrawn: '已撤回', expired: '已过期' };
const commandNames: Record<FeedbackCommand['kind'], string> = { create: '提交反馈', reopen: '重开反馈', withdraw: '撤回反馈', acknowledge: '标记处理状态已阅', process: '处理反馈',
  'publish-projection': '上报设备快照', 'withdraw-projection': "撤回进度记录", 'acknowledge-projection': "标记进度记录已阅" };
const phaseNames: Record<NonNullable<FeedbackReceipt['phase']>, string> = { ...statusNames, reported: '已有上报快照', 'projection-withdrawn': "进度记录已撤回", 'scope-changed': '反馈范围已变化' };
const eventNames: Record<string, string> = { CREATED: '提交', REOPENED: '重开', WITHDRAWN: '撤回', ACKNOWLEDGED: '已阅', PROCESSING: '处理中', RESOLVED: '已解决', TEXT_EXPIRED: '正文到期' };
const messageOf = (error: unknown) => (error as Error)?.message || '请求未完成，请稍后重试。';
const dateText = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
async function commandHash(command: FeedbackCommand) {
  const bytes = new TextEncoder().encode(JSON.stringify(feedbackCommandSchema.parse(command)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function validReceipt(receipt: unknown, command: FeedbackCommand, hash?: string): receipt is FeedbackReceipt {
  const parsed = feedbackReceiptSchema.safeParse(receipt);
  return parsed.success && parsed.data.operationId === command.operationId && parsed.data.ticketId === command.ticketId &&
    (!hash || parsed.data.requestHash === hash);
}
function validOverview(value: FeedbackOverview, accountId: string, origin: string) {
  const pending = value?.pending;
  return value?.accountId === accountId && value.origin === origin && typeof value.generation === 'string' && !!value.generation &&
    Array.isArray(value.items) && value.items.every(item => typeof item.id === 'string' && Object.hasOwn(statusNames, item.status) &&
      Number.isSafeInteger(item.revision) && item.revision > 0 && (item.title === null || typeof item.title === 'string')) &&
    (value.nextCursor === null || typeof value.nextCursor === 'string') &&
    value.policy?.version === FEEDBACK_POLICY.version && value.policy.retentionDays === FEEDBACK_POLICY.retentionDays &&
    (!pending || (feedbackCommandSchema.safeParse(pending.command).success && /^[a-f0-9]{64}$/.test(pending.requestHash) &&
      typeof pending.generation === 'string' && typeof pending.createdAt === 'string' &&
      (!pending.receipt || validReceipt(pending.receipt, pending.command, pending.requestHash))));
}
function validDetail(value: Detail, id: string) {
  const ticket = value?.ticket;
  return ticket?.id === id && Number.isSafeInteger(ticket.revision) && ticket.revision > 0 && Object.hasOwn(statusNames, ticket.status) &&
    (ticket.content === null || feedbackContentSchema.safeParse(ticket.content).success) &&
    (!['withdrawn', 'expired'].includes(ticket.status) || ticket.content === null) &&
    (ticket.reply === null || typeof ticket.reply === 'string') && Array.isArray(value.events) &&
    (value.nextCursor === null || typeof value.nextCursor === 'string');
}

function ContentRows({ content }: { content: FeedbackContent }) {
  return <dl className="cloud-feedback-content">{fields.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{content[key] || '（未填写）'}</dd></div>)}</dl>;
}
function RequestRows({ command }: { command: FeedbackCommand }) {
  return <><dl><div><dt>操作</dt><dd>{commandNames[command.kind]}</dd></div><div><dt>操作编号</dt><dd><code>{command.operationId}</code></dd></div>
    <div><dt>反馈编号</dt><dd><code>{command.ticketId}</code></dd></div>
    {'expectedRevision' in command && <div><dt>{command.kind.includes('projection') ? "原进度记录版本" : '原反馈版本'}</dt><dd>{command.expectedRevision}</dd></div>}
    {command.kind === 'publish-projection' && <><div><dt>原反馈正文版本</dt><dd>{command.expectedContentRevision}</dd></div>
      <div><dt>上报规则版本</dt><dd>{command.policyVersion}</dd></div><div><dt>确认元数据</dt><dd>已确认</dd></div></>}
    {command.kind === 'process' && <><div><dt>处理状态</dt><dd>{statusNames[command.status]}</dd></div><div><dt>回复全文</dt><dd className="cloud-feedback-text">{command.reply}</dd></div></>}
    {'source' in command && command.source && <div><dt>所选本机反馈</dt><dd><code>{command.source.ticketId}</code> · 版本 {command.source.revision}</dd></div>}</dl>
    {'content' in command && <ContentRows content={command.content} />}
    {command.kind === 'publish-projection' && <ProjectionMetadata snapshot={command.snapshot} />}</>;
}

export default function CloudFeedbackPanel({ accountId, origin, enabled, initialTicketEntry, onTicketEntryConsumed }: {
  accountId: string; origin: string; enabled: boolean; initialTicketEntry?: { ticketId: string; nonce: string };
  onTicketEntryConsumed?: (nonce: string) => void;
}) {
  const [clientId] = useState(() => crypto.randomUUID());
  const [overview, setOverview] = useState<FeedbackOverview | null>(null), [detail, setDetail] = useState<Detail | null>(null);
  const [security, setSecurity] = useState<SecurityState | null>(null), [securityError, setSecurityError] = useState('');
  const [sources, setSources] = useState<LocalSource[]>([]), [sourceId, setSourceId] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null), [preview, setPreview] = useState<FeedbackPreview | null>(null);
  const [consent, setConsent] = useState(false), [retryConsent, setRetryConsent] = useState(false), [retireConsent, setRetireConsent] = useState(false);
  const [all, setAll] = useState(false), [loading, setLoading] = useState(false), [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [password, setPassword] = useState(''), [reply, setReply] = useState(''), [processStatus, setProcessStatus] = useState<'processing' | 'resolved'>('processing');
  const [now, setNow] = useState(Date.now()), [scopeValid, setScopeValid] = useState(false), [, setAttemptVersion] = useState(0);
  const [projectionRefresh, setProjectionRefresh] = useState(0), [projectionEditing, setProjectionEditing] = useState(false);
  const alive = useRef(false), epoch = useRef(0), listSequence = useRef(0), detailSequence = useRef(0), securitySequence = useRef(0), lock = useRef(false);
  const selected = useRef(''), allRef = useRef(false), validRef = useRef(false), currentOverview = useRef<FeedbackOverview | null>(null);
  const detailElement = useRef<HTMLDivElement | null>(null), lastTicketEntry = useRef('');
  const scopeKey = JSON.stringify([origin, accountId]);
  const request = <T,>(path: string, method = 'GET', body?: unknown, query: Record<string, string> = {}) =>
    api<T>('/account/feedback/' + path + '?' + new URLSearchParams({ clientId, ...query }).toString(), method, body, undefined, false, accountId);
  const governance = <T,>(path: string, method = 'GET', body?: unknown) =>
    api<T>('/account/governance/' + path + '?' + new URLSearchParams({ clientId }).toString(), method, body, undefined, false, accountId);
  const current = (value: number) => alive.current && epoch.current === value;
  const grant = security?.controlSession;
  const admin = security?.accountId === accountId && security.role?.active === true && grant?.scope === 'platform-admin' && Date.parse(grant.expiresAt) > now;
  const tentative = attempts.get(scopeKey);
  const pending = overview?.pending;
  const recoveries: Recovery[] = [];
  if (pending) recoveries.push(pending);
  if (tentative && tentative.command.operationId !== pending?.command.operationId) recoveries.push({ ...tentative, attempt: tentative });
  const baseBlocked = !enabled || !scopeValid || loading || !!busy || recoveries.length > 0;
  const blocked = baseBlocked || projectionEditing;
  const previewExpired = !!preview && (!Number.isFinite(Date.parse(preview.expiresAt)) || Date.parse(preview.expiresAt) <= now);

  function clearPreview() { setPreview(null); setConsent(false); }
  function clearSelection() { detailSequence.current++; selected.current = ''; setDetail(null); setDetailLoading(false); setReply(''); setProjectionEditing(false); }
  function handleControlError(problem: unknown) {
    if (problem instanceof ApiError && ['CONTROL_SESSION_REQUIRED', 'PLATFORM_ADMIN_REQUIRED'].includes(problem.code || '')) {
      setSecurity(previous => previous ? { ...previous, controlSession: null } : null);
      if (allRef.current) { allRef.current = false; setAll(false); currentOverview.current = null; setOverview(null); clearSelection(); }
    }
  }
  async function loadOverview(nextAll = allRef.current, before?: string) {
    const ticket = epoch.current, sequence = ++listSequence.current;
    validRef.current = false; if (current(ticket)) { setScopeValid(false); setLoading(true); }
    try {
      const next = await request<FeedbackOverview>('state', 'GET', undefined, { all: nextAll ? '1' : '0', ...(before ? { before } : {}) });
      if (!validOverview(next, accountId, origin)) throw new Error('反馈状态与当前账号或服务来源不匹配，请重新连接。');
      if (next.pending && await commandHash(next.pending.command) !== next.pending.requestHash) throw new Error("上次操作摘要无法核对，请保留记录并重新连接。");
      if (!current(ticket) || sequence !== listSequence.current) return false;
      const old = currentOverview.current;
      const combined = before && old ? { ...next, items: [...old.items, ...next.items] } : next;
      const waiting = attempts.get(scopeKey);
      if (waiting && next.pending?.command.operationId === waiting.command.operationId) {
        if (!same(feedbackCommandSchema.parse(next.pending.command), feedbackCommandSchema.parse(waiting.command))) throw new Error("待核对上次操作与本页请求不一致，已阻止新操作。");
        attempts.delete(scopeKey); setAttemptVersion(value => value + 1);
      }
      currentOverview.current = combined; setOverview(combined); validRef.current = true; setScopeValid(true); setError('');
      if (next.pending) clearPreview();
      return true;
    } catch (problem) {
      if (current(ticket) && sequence === listSequence.current) { validRef.current = false; setScopeValid(false); handleControlError(problem); setError('读取反馈状态失败，已显示的信息可能过期。' + messageOf(problem)); }
      return false;
    } finally { if (current(ticket) && sequence === listSequence.current) setLoading(false); }
  }
  async function loadDetail(id: string, before?: string) {
    const ticket = epoch.current, sequence = ++detailSequence.current; setDetailLoading(true);
    try {
      const next = await request<Detail>('tickets/' + encodeURIComponent(id), 'GET', undefined, before ? { before } : {});
      if (!validDetail(next, id)) throw new Error('反馈详情无法核对，请刷新后重试。');
      if (!current(ticket) || sequence !== detailSequence.current || selected.current !== id) return;
      setDetail(previous => before && previous?.ticket.id === id ? { ...next, events: [...previous.events, ...next.events] } : next);
      setProjectionRefresh(value => value + 1);
    } catch (problem) { if (current(ticket) && sequence === detailSequence.current) { handleControlError(problem); setError('读取反馈详情失败。' + messageOf(problem)); } }
    finally { if (current(ticket) && sequence === detailSequence.current) setDetailLoading(false); }
  }
  async function loadSecurity() {
    const ticket = epoch.current, sequence = ++securitySequence.current;
    try {
      const next = await governance<SecurityState>('state');
      if (next?.accountId !== accountId || next.role?.name !== 'platform_admin' || typeof next.role.active !== 'boolean' ||
        (next.controlSession !== null && (!next.controlSession || !Number.isFinite(Date.parse(next.controlSession.expiresAt))))) throw new Error('管理角色状态无法核对。');
      if (current(ticket) && sequence === securitySequence.current) { setSecurity(next); setSecurityError(''); setNow(Date.now()); }
    } catch (problem) { if (current(ticket) && sequence === securitySequence.current) { setSecurity(null); setSecurityError('无法读取平台管理角色：' + messageOf(problem)); } }
  }
  async function loadSources() {
    const ticket = epoch.current;
    try {
      const result = await request<{ items: LocalSource[] }>('local-sources');
      if (!Array.isArray(result?.items) || result.items.some(item => !uuid.test(item.id) || !Number.isSafeInteger(item.revision) || item.revision < 1 || typeof item.title !== 'string')) throw new Error('本机反馈列表无法核对。');
      if (current(ticket)) setSources(result.items);
    } catch (problem) { if (current(ticket)) { setSources([]); setError('读取本机反馈列表失败。' + messageOf(problem)); } }
  }
  useEffect(() => {
    alive.current = true; epoch.current++; validRef.current = false; setScopeValid(false);
    if (enabled) { void loadOverview(false); void loadSecurity(); void loadSources(); }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const invalidate = () => {
      epoch.current++; listSequence.current++; detailSequence.current++; securitySequence.current++; validRef.current = false; currentOverview.current = null;
      setScopeValid(false); setOverview(null); clearSelection(); setDraft(null); clearPreview(); setSecurity(null); setPassword(''); setSources([]); setSourceId('');
      allRef.current = false; setAll(false); setLoading(false); setBusy(''); setNotice(''); setError('账号会话已变化，请重新连接后刷新反馈。');
    };
    window.addEventListener('duli-account-changed', invalidate); window.addEventListener('duli-web-auth-changed', invalidate);
    return () => {
      alive.current = false; epoch.current++; listSequence.current++; detailSequence.current++; securitySequence.current++; validRef.current = false;
      window.clearInterval(timer); window.removeEventListener('duli-account-changed', invalidate); window.removeEventListener('duli-web-auth-changed', invalidate);
      if (enabled) void governance('close', 'POST', {}).catch(() => {});
    };
  }, [accountId, origin, enabled]);
  useEffect(() => {
    if (!admin && allRef.current) {
      allRef.current = false; setAll(false); currentOverview.current = null; setOverview(null); clearSelection(); setDraft(null); clearPreview();
      if (enabled && alive.current) { setNotice('平台管理会话已失效，已返回我的反馈。'); void loadOverview(false); }
    }
  }, [admin]);
  useEffect(() => { setRetryConsent(false); setRetireConsent(false); }, [pending?.command.operationId, tentative?.command.operationId]);
  useEffect(() => {
    if (!initialTicketEntry || !enabled || !scopeValid || loading || busy || lastTicketEntry.current === initialTicketEntry.nonce) return;
    if (projectionEditing) {
      setNotice("请先完成或取消当前进度记录预览，随后将打开通知对应的反馈。");
      detailElement.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    lastTicketEntry.current = initialTicketEntry.nonce;
    onTicketEntryConsumed?.(initialTicketEntry.nonce);
    if (!uuid.test(initialTicketEntry.ticketId)) { setError('通知中的反馈编号无效，请刷新通知后重试。'); return; }
    if (selected.current !== initialTicketEntry.ticketId && reply.trim() &&
        !window.confirm('当前处理回复尚未提交，切换反馈将清除回复。确定继续吗？')) return;
    selected.current = initialTicketEntry.ticketId; setDetail(null); setReply(''); setError(''); setNotice('');
    void loadDetail(initialTicketEntry.ticketId);
    detailElement.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    detailElement.current?.focus({ preventScroll: true });
  }, [initialTicketEntry?.ticketId, initialTicketEntry?.nonce, enabled, scopeValid, loading, busy, projectionEditing]);

  async function exclusive(name: string, work: (ticket: number) => Promise<void>) {
    if (lock.current || !enabled) return;
    lock.current = true; setBusy(name); setError(''); setNotice(''); const ticket = epoch.current;
    try { await work(ticket); }
    catch (problem) { if (current(ticket)) { handleControlError(problem); setError(messageOf(problem)); } }
    finally { lock.current = false; if (current(ticket)) setBusy(''); }
  }
  async function refresh() {
    await exclusive('refresh', async () => { await loadOverview(allRef.current); if (selected.current) await loadDetail(selected.current); void loadSecurity(); if (!allRef.current) void loadSources(); });
  }
  async function reauthenticate(event: FormEvent) {
    event.preventDefault(); if (!security?.role.active || password.length < 1 || password.length > 128) return;
    const input = password; setPassword('');
    await exclusive('reauth', async ticket => {
      securitySequence.current++;
      const result = await governance<{ scope: string; expiresAt: string }>('reauth', 'POST', { password: input, scope: 'platform-admin' });
      if (!current(ticket)) { void governance('close', 'POST', {}).catch(() => {}); return; }
      if (result.scope !== 'platform-admin' || !Number.isFinite(Date.parse(result.expiresAt)) || Date.parse(result.expiresAt) <= Date.now()) {
        void governance('close', 'POST', {}).catch(() => {}); throw new Error('管理会话无法核对，请重新验证。');
      }
      setSecurity(previous => previous ? { ...previous, controlSession: { scope: 'platform-admin', expiresAt: result.expiresAt } } : null);
      setNow(Date.now()); setNotice('平台管理会话已开启，到期后需要重新验证。');
    });
  }
  async function switchView(nextAll: boolean) {
    if (nextAll && !admin) return;
    if (draft && !window.confirm('切换视图会放弃当前未提交的反馈草稿。确定切换吗？')) return;
    await exclusive('view', async () => { allRef.current = nextAll; setAll(nextAll); clearSelection(); setDraft(null); clearPreview(); await loadOverview(nextAll); if (!nextAll) void loadSources(); });
  }
  async function chooseSource() {
    const source = sources.find(item => item.id === sourceId); if (!draft || !source || blocked) return;
    await exclusive('source', async ticket => {
      const value = await request<{ content: FeedbackContent; source: Source }>('local-draft', 'POST', { ticketId: source.id, revision: source.revision });
      if (!feedbackContentSchema.safeParse(value?.content).success || value.source?.ticketId !== source.id || value.source.revision !== source.revision) throw new Error('所选本机反馈已变化，请刷新列表后重新选择。');
      if (current(ticket)) { setDraft(previous => previous ? { ...previous, content: value.content, source: value.source } : null); clearPreview(); setNotice('已载入所选本机文字；请逐项检查，预览确认前不会提交。'); }
    });
  }
  async function prepare(event: FormEvent) {
    event.preventDefault(); if (!draft || blocked || !currentOverview.current) return;
    const parsed = feedbackContentSchema.safeParse(draft.content);
    if (!parsed.success) { setError('请填写至少 2 字标题、至少 10 字问题描述，并检查各项长度和字符。'); return; }
    await exclusive('preview', async ticket => {
      const body = { kind: draft.kind, content: parsed.data, ...(draft.source ? { source: draft.source } : {}),
        ...(draft.kind === 'reopen' ? { ticketId: draft.ticketId, expectedRevision: draft.expectedRevision } : {}) };
      const value = await request<FeedbackPreview>('preview', 'POST', body);
      const command = feedbackCommandSchema.safeParse(value?.command);
      if (!command.success || command.data.kind !== draft.kind || !('content' in command.data) || !same(command.data.content, parsed.data) ||
        !same(command.data.source, draft.source) || (draft.kind === 'reopen' && (command.data.ticketId !== draft.ticketId || !('expectedRevision' in command.data) || command.data.expectedRevision !== draft.expectedRevision)) ||
        value.origin !== origin || value.accountId !== accountId || value.generation !== currentOverview.current?.generation ||
        !uuid.test(value.id) || typeof value.fingerprint !== 'string' || !value.fingerprint || !Number.isFinite(Date.parse(value.expiresAt)))
        throw new Error('预览内容、版本或账号无法核对，请重新预览。');
      if (current(ticket)) { setPreview(value); setConsent(false); setNow(Date.now()); }
    });
  }
  async function sendAttempt(attempt: Attempt, ticket: number) {
    attempts.set(scopeKey, attempt); setAttemptVersion(value => value + 1); validRef.current = false; setScopeValid(false);
    let failure = '';
    try {
      const result = await request<{ status: 'SETTLED'; receipt: FeedbackReceipt }>(attempt.path, 'POST', attempt.body);
      if (result?.status !== 'SETTLED' || !validReceipt(result.receipt, attempt.command, attempt.requestHash)) throw new Error("操作结果无法核对。");
      attempt.receipt = result.receipt; attempts.set(scopeKey, attempt);
      if (current(ticket)) { clearPreview(); if (result.receipt.status === 'APPLIED') { setDraft(null); if (attempt.command.kind === 'process') setReply(''); } setNotice("提交结果已收到，请查看后点击“我已看到结果”。"); }
    } catch (problem) {
      const unsent = problem instanceof ApiError && ['FEEDBACK_PREVIEW_EXPIRED', 'FEEDBACK_SOURCE_CHANGED', 'PROJECTION_SOURCE_CHANGED', 'FEEDBACK_RESULT_PENDING', 'FEEDBACK_PREVIEW_REQUIRED', 'FEEDBACK_STORAGE_UNAVAILABLE'].includes(problem.code || '');
      if (unsent && attempts.get(scopeKey)?.command.operationId === attempt.command.operationId) {
        attempts.delete(scopeKey); setAttemptVersion(value => value + 1);
      }
      if (unsent && current(ticket)) clearPreview();
      failure = unsent ? '本次请求未发送，请重新核对。' + messageOf(problem) : "本次请求尚未确认；已保留上次操作，请先查询或按同一编号重试。" + messageOf(problem);
      if (current(ticket)) setError(failure);
    }
    if (current(ticket)) { const loaded = await loadOverview(allRef.current); if (current(ticket) && loaded && failure) setError(failure); if (selected.current) await loadDetail(selected.current); }
  }
  async function confirmPreview() {
    if (!preview || !consent || previewExpired || blocked) return;
    await exclusive('confirm', async ticket => {
      if (!validRef.current || attempts.has(scopeKey) || currentOverview.current?.pending) return;
      const requestHash = await commandHash(preview.command); if (!current(ticket) || !validRef.current) return;
      const attempt: Attempt = { command: preview.command, requestHash, generation: preview.generation, createdAt: new Date().toISOString(), path: 'confirm',
        body: { id: preview.id, fingerprint: preview.fingerprint, confirmSelectedText: true } };
      await sendAttempt(attempt, ticket);
    });
  }
  async function previewProjection(state: ProjectionState, proposalId: string, deliveryId?: string): Promise<ProjectionPreview | null> {
    if (blocked || !detail || detail.ticket.ownerId !== accountId || detail.ticket.id !== state.ticketId || state.ownerId !== accountId ||
      !state.canPublish || !state.source || !uuid.test(proposalId) || (deliveryId && !uuid.test(deliveryId))) return null;
    let previewResult: ProjectionPreview | null = null;
    await exclusive('projection-preview', async ticket => {
      const value = await request<ProjectionPreview>('projection-preview', 'POST', { ticketId: state.ticketId, proposalId, ...(deliveryId ? { deliveryId } : {}) });
      const parsed = feedbackCommandSchema.safeParse(value?.command);
      if (!parsed.success || parsed.data.kind !== 'publish-projection' || parsed.data.ticketId !== state.ticketId ||
        parsed.data.expectedRevision !== state.revision || parsed.data.expectedContentRevision !== state.contentRevision ||
        !state.source || parsed.data.snapshot.source.ticketId !== state.source.ticketId || parsed.data.snapshot.source.revision !== state.source.revision || parsed.data.snapshot.approval.id !== proposalId ||
        (deliveryId ? parsed.data.snapshot.delivery?.id !== deliveryId : parsed.data.snapshot.delivery !== null) ||
        value.origin !== origin || value.accountId !== accountId || value.generation !== currentOverview.current?.generation ||
        value.policy?.version !== PROJECTION_POLICY.version || value.policy.notice !== PROJECTION_POLICY.notice ||
        !uuid.test(value.id) || typeof value.fingerprint !== 'string' || !value.fingerprint || !Number.isFinite(Date.parse(value.expiresAt)))
        throw new Error("进度记录预览内容、版本或账号无法核对，请刷新后重新预览。");
      if (current(ticket) && selected.current === state.ticketId && validRef.current) previewResult = value;
    });
    return previewResult;
  }
  async function confirmProjection(value: ProjectionPreview) {
    const parsed = feedbackCommandSchema.safeParse(value?.command);
    if (baseBlocked || !parsed.success || parsed.data.kind !== 'publish-projection' || !detail || detail.ticket.ownerId !== accountId ||
      detail.ticket.id !== parsed.data.ticketId || selected.current !== parsed.data.ticketId || value.origin !== origin || value.accountId !== accountId ||
      value.generation !== currentOverview.current?.generation || Date.parse(value.expiresAt) <= Date.now()) return;
    await exclusive('projection-confirm', async ticket => {
      if (!validRef.current || attempts.has(scopeKey) || currentOverview.current?.pending) return;
      const requestHash = await commandHash(parsed.data);
      if (!current(ticket) || !validRef.current || selected.current !== parsed.data.ticketId) return;
      await sendAttempt({ command: parsed.data, requestHash, generation: value.generation, createdAt: new Date().toISOString(), path: 'confirm',
        body: { id: value.id, fingerprint: value.fingerprint, confirmSelectedText: true } }, ticket);
    });
  }
  async function projectionCommand(command: FeedbackCommand) {
    const parsed = feedbackCommandSchema.safeParse(command);
    if (blocked || !parsed.success || !['withdraw-projection', 'acknowledge-projection'].includes(parsed.data.kind) ||
      !detail || detail.ticket.ownerId !== accountId || detail.ticket.id !== parsed.data.ticketId || selected.current !== parsed.data.ticketId) return;
    await exclusive(parsed.data.kind, async ticket => {
      if (!validRef.current || attempts.has(scopeKey) || currentOverview.current?.pending) return;
      const requestHash = await commandHash(parsed.data);
      if (!current(ticket) || !validRef.current || selected.current !== parsed.data.ticketId) return;
      await sendAttempt({ command: parsed.data, requestHash, generation: currentOverview.current!.generation, createdAt: new Date().toISOString(), path: 'command', body: parsed.data }, ticket);
    });
  }
  async function command(kind: 'withdraw' | 'acknowledge' | 'process') {
    const target = detail?.ticket; if (!target || blocked || (kind === 'process' && (!admin || !all))) return;
    if (kind === 'withdraw' && !window.confirm('撤回会清除当前在线正文，已生成的加密备份仍按既有周期处理。确定撤回吗？')) return;
    let next: FeedbackCommand;
    if (kind === 'process') next = { kind, operationId: crypto.randomUUID(), ticketId: target.id, expectedRevision: target.revision, status: processStatus, reply: reply.trim() };
    else next = { kind, operationId: crypto.randomUUID(), ticketId: target.id, expectedRevision: target.revision };
    const parsed = feedbackCommandSchema.safeParse(next);
    if (!parsed.success) { setError('请填写处理回复，长度不超过 4000 字，并检查内容。'); return; }
    await exclusive(kind, async ticket => {
      if (!validRef.current || attempts.has(scopeKey) || currentOverview.current?.pending) return;
      const requestHash = await commandHash(parsed.data); if (!current(ticket) || !validRef.current) return;
      await sendAttempt({ command: parsed.data, requestHash, generation: currentOverview.current!.generation, createdAt: new Date().toISOString(), path: 'command', body: parsed.data }, ticket);
    });
  }
  async function reconcile(item: Recovery, retry: boolean) {
    if (retry && (!retryConsent || item.receipt || item.generation !== overview?.generation)) return;
    await exclusive(retry ? 'retry' : 'reconcile', async ticket => {
      if (retry && item.attempt) { await sendAttempt(item.attempt, ticket); return; }
      const result = await request<{ status: 'UNKNOWN' | 'SETTLED'; receipt?: FeedbackReceipt }>('reconcile', 'POST',
        { operationId: item.command.operationId, retry, ...(item.requestHash ? { requestHash: item.requestHash } : {}) });
      if (result.status !== 'UNKNOWN' && result.status !== 'SETTLED') throw new Error("核对结果无法识别，上次操作继续保留。");
      if (result.status === 'SETTLED' && !validReceipt(result.receipt, item.command, item.requestHash)) throw new Error("操作结果与上次操作不匹配，上次操作继续保留。");
      if (current(ticket)) {
        if (result.status === 'SETTLED' && result.receipt?.status === 'APPLIED') { setDraft(null); clearPreview(); if (item.command.kind === 'process') setReply(''); }
        setNotice(result.status === 'SETTLED' ? "已取得操作结果，请核对后确认已收到。" : "尚未查到最终结果，上次操作继续保留。"); await loadOverview(allRef.current); if (selected.current) await loadDetail(selected.current);
      }
    });
  }
  async function received(item: Recovery) {
    if (!item.receipt || !validReceipt(item.receipt, item.command, item.requestHash)) return;
    await exclusive('received', async ticket => {
      await request('received', 'POST', { operationId: item.command.operationId });
      if (!current(ticket)) return;
      if (attempts.get(scopeKey)?.command.operationId === item.command.operationId) { attempts.delete(scopeKey); setAttemptVersion(value => value + 1); }
      setNotice("操作结果已确认；处理状态的“已阅”需在反馈详情中另行选择。"); await loadOverview(allRef.current); if (selected.current) await loadDetail(selected.current);
    });
  }
  async function retire(item: Recovery) {
    if (!retireConsent || !overview || item.generation === overview.generation) return;
    await exclusive('retire', async ticket => {
      await request('retire', 'POST', { operationId: item.command.operationId, confirmUnknown: true });
      if (!current(ticket)) return;
      if (attempts.get(scopeKey)?.command.operationId === item.command.operationId) { attempts.delete(scopeKey); setAttemptVersion(value => value + 1); }
      setNotice('旧代次请求已隔离，结果仍为未知。'); await loadOverview(allRef.current);
    });
  }

  return <section className="panel cloud-feedback" aria-labelledby="cloud-feedback-heading">
    <div className="section-title"><div><h2 id="cloud-feedback-heading">云端文字反馈</h2></div>
      <button className="text-button" type="button" disabled={!enabled || !!busy || loading} onClick={() => void refresh()}>刷新</button></div>
    <p>填写问题并预览全文，确认后发送。当前支持文字反馈。</p>
    <p>{FEEDBACK_POLICY.notice}</p>
    {!enabled ? <p>当前账号服务尚未开放文字反馈。</p> : <>
      {loading && <p role="status">正在读取反馈状态…</p>}
      {error && <p className="cloud-feedback-error" role="alert">{error}</p>}
      {notice && <p className="cloud-feedback-notice" role="status">{notice}</p>}
      {securityError && <p className="cloud-feedback-error" role="alert">{securityError}</p>}
      {security?.role.active && <div className="cloud-feedback-admin">
        <div><h3>平台反馈处理</h3><p>平台管理员可在短时授权内查看全平台反馈并记录处理状态与文字回复。此处不会执行本机修复。</p></div>
        {admin ? <p>管理授权至 {dateText(grant!.expiresAt)}。请选择是否查看全平台反馈。</p> :
          <form className="cloud-feedback-auth" onSubmit={event => void reauthenticate(event)}>
            <label>账号密码<input type="password" minLength={1} maxLength={128} autoComplete="current-password" value={password} disabled={!!busy}
              onChange={event => setPassword(event.target.value)} /></label>
            <button type="submit" className="secondary" disabled={!!busy || password.length < 1}>开启 10 分钟处理授权</button>
          </form>}
        <div className="cloud-feedback-actions"><button type="button" className={all ? 'secondary' : 'primary'} disabled={!!busy || loading || !scopeValid || !all}
          onClick={() => void switchView(false)}>我的反馈</button>
          <button type="button" className={all ? 'primary' : 'secondary'} disabled={!!busy || loading || !scopeValid || !admin || all}
            onClick={() => void switchView(true)}>查看全平台反馈</button></div>
      </div>}
      {recoveries.map(item => <div className="cloud-feedback-recovery" key={item.command.operationId}>
        <h3>{item.receipt ? "本次提交的结果" : "提交结果还在确认中"}</h3>
        <p>{item.receipt ? "查看结果后，点击“我已看到结果”继续。" : '请先查询上次提交的结果，确认后再进行新操作。'}</p>
        <details><summary>查看提交信息（排查时使用）</summary><dl><div><dt>服务来源</dt><dd>{origin}</dd></div><div><dt>当前账号</dt><dd><code>{accountId}</code></dd></div>
          <div><dt>请求代次</dt><dd><code>{item.generation}</code></dd></div><div><dt>创建时间</dt><dd>{dateText(item.createdAt)}</dd></div>
          {item.requestHash && <div><dt>请求摘要</dt><dd><code>{item.requestHash}</code></dd></div>}</dl></details>
        <details><summary>查看上次提交的完整内容</summary><RequestRows command={item.command} /></details>
        {item.receipt && <div className="cloud-feedback-receipt"><strong>{item.receipt.status === 'APPLIED' ? '提交成功' : '这次提交未完成'}</strong>{item.receipt.phase && <p>当前进度 {phaseNames[item.receipt.phase]}</p>}
          {item.receipt.status === 'REJECTED' && <p>{friendlyError('这次提交未完成。确认结果后，请刷新记录，核对内容再试。', item.receipt.code)}</p>}
          <details><summary>查看结果记录（排查时使用）</summary><dl><div><dt>操作编号</dt><dd><code>{item.receipt.operationId}</code></dd></div><div><dt>请求摘要</dt><dd><code>{item.receipt.requestHash}</code></dd></div>
            {item.receipt.revision !== undefined && <div><dt>{item.command.kind.includes('projection') ? "进度记录版本" : '反馈版本'}</dt><dd>{item.receipt.revision}</dd></div>}
            {item.receipt.phase && <div><dt>操作结果状态</dt><dd>{phaseNames[item.receipt.phase]}</dd></div>}
            {item.receipt.code && <div><dt>结果说明</dt><dd>{item.receipt.code}</dd></div>}</dl></details></div>}
        <div className="cloud-feedback-actions">
          <button className="secondary" type="button" disabled={!!busy || loading || !scopeValid} onClick={() => void reconcile(item, false)}>查询上次操作结果</button>
          {item.receipt && <button className="primary" type="button" disabled={!!busy || loading || !scopeValid} onClick={() => void received(item)}>我已看到结果</button>}
        </div>
        {!item.receipt && item.generation === overview?.generation && <>
          <label className="cloud-feedback-check"><input type="checkbox" checked={retryConsent} disabled={!!busy || loading} onChange={event => setRetryConsent(event.target.checked)} />我已核对原账号与上次操作，确认使用同一操作编号重试。</label>
          <button className="secondary" type="button" disabled={!!busy || loading || !scopeValid || !retryConsent}
            onClick={() => void reconcile(item, true)}>确认重试上次操作</button></>}
        {!item.receipt && overview && item.generation !== overview.generation && <div className="cloud-feedback-warning">
          <p>这条操作在服务恢复前发出，当前无法重试。移入历史记录后，实际结果仍需核对。</p>
          <label className="cloud-feedback-check"><input type="checkbox" checked={retireConsent} disabled={!!busy || loading} onChange={event => setRetireConsent(event.target.checked)} />我已核对上次内容，同意保留未知结果并移入历史记录。</label>
          <button type="button" className="secondary" disabled={!!busy || loading || !scopeValid || !retireConsent} onClick={() => void retire(item)}>移入历史记录</button>
        </div>}
      </div>)}

      <div className="cloud-feedback-actions cloud-feedback-toolbar">
        <h3>{all ? '全平台反馈' : '我的反馈'}</h3>
        <button type="button" className="primary" disabled={blocked || all || !!draft} onClick={() => { clearPreview(); setDraft({ kind: 'create', content: emptyContent() }); setSourceId(''); }}>新建文字反馈</button>
      </div>
      {draft && !preview && <form className="cloud-feedback-form" onSubmit={event => void prepare(event)}>
        <h3>{draft.kind === 'create' ? '填写反馈文字' : '重开反馈 · 重新核对文字'}</h3>
        {draft.kind === 'reopen' && <p>目标反馈 <code>{draft.ticketId}</code> · 当前版本 {draft.expectedRevision}</p>}
        <p>仅以下五项文字会进入预览。请自行移除不希望发送的隐私、凭据及其他敏感内容。</p>
        {sources.length > 0 && <div className="cloud-feedback-source"><label>选择一条本机反馈
          <select value={sourceId} disabled={blocked} onChange={event => setSourceId(event.target.value)}><option value="">不选择</option>
            {sources.map(item => <option value={item.id} key={item.id}>{item.title} · 版本 {item.revision}</option>)}</select></label>
          <button type="button" className="secondary" disabled={blocked || !sourceId} onClick={() => void chooseSource()}>载入所选文字</button>
        </div>}
        {draft.source && <p>已选择本机反馈 <code>{draft.source.ticketId}</code> · 版本 {draft.source.revision}。可继续编辑本次提交文字。</p>}
        {fields.map(([key, label, maximum]) => <label key={key}>{label}{key === 'title' ?
          <input value={draft.content[key]} required minLength={2} maxLength={maximum} disabled={blocked} onChange={event => setDraft({ ...draft, content: { ...draft.content, [key]: event.target.value } })} /> :
          <textarea value={draft.content[key]} required={key === 'description'} minLength={key === 'description' ? 10 : undefined} maxLength={maximum} rows={key === 'description' || key === 'steps' ? 4 : 2} disabled={blocked}
            onChange={event => setDraft({ ...draft, content: { ...draft.content, [key]: event.target.value } })} />}</label>)}
        <div className="cloud-feedback-actions"><button type="submit" className="primary" disabled={blocked}>预览完整文字</button>
          <button type="button" className="text-button" disabled={!!busy} onClick={() => { setDraft(null); clearPreview(); }}>取消</button></div>
      </form>}
      {preview && 'content' in preview.command && <div className="cloud-feedback-preview">
        <h3>请核对本次提交的完整文字</h3><p>服务来源 {preview.origin} · 账号 <code>{preview.accountId}</code></p>
        {preview.command.source && <p>来源为所选本机反馈 <code>{preview.command.source.ticketId}</code> · 版本 {preview.command.source.revision}。</p>}
        <ContentRows content={preview.command.content} />
        <p>{FEEDBACK_POLICY.notice} 用途：{FEEDBACK_POLICY.purpose}。</p>
        <label className="cloud-feedback-check"><input type="checkbox" checked={consent} disabled={blocked || previewExpired} onChange={event => setConsent(event.target.checked)} />我已核对以上全部文字，同意按上述用途和保留规则提交。</label>
        {previewExpired && <p className="cloud-feedback-error" role="alert">预览已失效，请返回重新预览。</p>}
        <div className="cloud-feedback-actions"><button className="primary" type="button" disabled={blocked || !consent || previewExpired} onClick={() => void confirmPreview()}>确认提交文字</button>
          <button className="text-button" type="button" disabled={!!busy} onClick={clearPreview}>返回修改</button></div>
      </div>}

      <div className="cloud-feedback-layout"><div className="cloud-feedback-list" aria-label={all ? '全平台反馈列表' : '我的反馈列表'}>
        {!overview && !loading && <p>反馈状态尚未加载，请刷新。</p>}
        {overview && !overview.items.length && !loading && <p>{all ? '当前没有平台反馈。' : '还没有云端反馈。'}</p>}
        {overview?.items.map(item => <button type="button" key={item.id} className={detail?.ticket.id === item.id ? 'selected' : ''} disabled={!!busy || loading}
          onClick={() => { selected.current = item.id; setDetail(null); setReply(''); void loadDetail(item.id); }}>
          <strong>{item.title || (item.status === 'withdrawn' ? '已撤回的反馈' : item.status === 'expired' ? '已过期的反馈' : '文字不可用')}</strong>
          <span>{statusNames[item.status]} · 版本 {item.revision} · {dateText(item.updatedAt)}</span></button>)}
        {overview?.nextCursor && <button className="text-button cloud-feedback-more" type="button" disabled={!!busy || loading} onClick={() => void loadOverview(allRef.current, overview.nextCursor!)}>加载更多反馈</button>}
      </div><div className="cloud-feedback-detail" ref={detailElement} role="region" aria-label="反馈详情" tabIndex={-1}>
        {detailLoading && <p role="status">正在读取反馈详情…</p>}
        {!detail && !detailLoading && <p>选择反馈查看正文、处理回复与事件记录。</p>}
        {detail && <>
          <div className="cloud-feedback-detail-heading"><div><span className="eyebrow">{statusNames[detail.ticket.status]} · 版本 {detail.ticket.revision}</span>
            <h3>{detail.ticket.content?.title || (detail.ticket.status === 'withdrawn' ? '已撤回的反馈' : detail.ticket.status === 'expired' ? '已过期的反馈' : '反馈正文不可用')}</h3></div></div>
          <dl><div><dt>反馈编号</dt><dd><code>{detail.ticket.id}</code></dd></div>
            {all && <div><dt>提交账号</dt><dd><code>{detail.ticket.ownerId}</code></dd></div>}
            <div><dt>创建时间</dt><dd>{dateText(detail.ticket.createdAt)}</dd></div><div><dt>在线保留至</dt><dd>{dateText(detail.ticket.expiresAt)}</dd></div></dl>
          {detail.ticket.content ? <ContentRows content={detail.ticket.content} /> : <p>当前在线正文已清除或已过期。</p>}
          <div className="cloud-feedback-reply"><h4>处理回复</h4><p className="cloud-feedback-text">{detail.ticket.reply || '尚无处理回复。'}</p></div>
          <FeedbackProjectionPanel key={[origin, accountId, detail.ticket.id].join(':')} accountId={accountId} origin={origin} ticket={detail.ticket}
            request={request} refreshToken={projectionRefresh} blocked={baseBlocked || !!draft || !!preview} pending={recoveries.length > 0} now={now}
            onPreview={previewProjection} onConfirm={confirmProjection} onCommand={projectionCommand} onPreviewChange={setProjectionEditing} />
          {detail.ticket.ownerId === accountId && <div className="cloud-feedback-actions">
            {['open', 'processing', 'resolved'].includes(detail.ticket.status) && <button className="secondary" type="button" disabled={blocked} onClick={() => void command('withdraw')}>撤回并清除在线正文</button>}
            {detail.ticket.reply && <button className="secondary" type="button" disabled={blocked || detail.ticket.seenRevision >= detail.ticket.revision} onClick={() => void command('acknowledge')}>标记处理状态已阅</button>}
            {['resolved', 'withdrawn', 'expired'].includes(detail.ticket.status) && <button className="secondary" type="button" disabled={blocked || all} onClick={() => {
              if (draft && !window.confirm('重开此反馈会替换当前未提交的草稿。确定继续吗？')) return;
              clearPreview(); setSourceId(''); setDraft({ kind: 'reopen', ticketId: detail.ticket.id, expectedRevision: detail.ticket.revision, content: detail.ticket.content ? { ...detail.ticket.content } : emptyContent() });
            }}>重开并重新预览文字</button>}
          </div>}
          {all && admin && ['open', 'processing'].includes(detail.ticket.status) && <form className="cloud-feedback-process" onSubmit={event => { event.preventDefault(); void command('process'); }}>
            <h4>记录处理结果</h4><label>状态<select value={processStatus} disabled={blocked} onChange={event => setProcessStatus(event.target.value as 'processing' | 'resolved')}>
              <option value="processing">处理中</option><option value="resolved">已解决</option></select></label>
            <label>文字回复<textarea rows={3} required maxLength={4000} value={reply} disabled={blocked} onChange={event => setReply(event.target.value)} /></label>
            <button className="secondary" type="submit" disabled={blocked || !reply.trim()}>提交处理状态与回复</button></form>}
          <div className="cloud-feedback-events"><h4>处理事件</h4>{!detail.events.length && <p>暂无事件记录。</p>}
            {detail.events.map(event => <article key={event.id}><strong>{eventNames[event.kind] || event.kind} · {statusNames[event.status as CloudFeedbackTicket['status']] || event.status} · 版本 {event.revision}</strong><span>{dateText(event.at)}</span></article>)}
            {detail.nextCursor && <button className="text-button" type="button" disabled={detailLoading || !!busy} onClick={() => void loadDetail(detail.ticket.id, detail.nextCursor!)}>加载更多事件</button>}</div>
        </>}
      </div></div>
    </>}
  </section>;
}
