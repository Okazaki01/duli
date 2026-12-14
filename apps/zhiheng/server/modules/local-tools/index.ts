import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { createStore } from '../../storage';
import { seal, unseal } from '../model-gateway/security';
import {
  localReaderId, localReadTools, readGrantInputSchema, readIssueSchema, readInvokeSchema,
  type ReadGrantInput, type ReadGrantPreview, type ReadGrant, type ReadScope,
  type ReadCall, type ReadCallResult, type ReadInvoke, type ReadToolData, type ToolExcerpt,
  type LocalToolsState,
} from '../../../shared/local-tools';
import { sourceHash, type ReadSourcePort, type ReadSourceSnapshot } from './sources';

type Store = ReturnType<typeof createStore>;
type GrantRecord = {
  id: string; ownerSession: string; revision: number; status: 'active' | 'revoked' | 'closed';
  createdAt: string; expiresAt: string; callsUsed: number; outputCharsUsed: number;
  outputCharsReserved: number; capabilityHash: string; encrypted: string;
};
type GrantContent = ReadGrantPreview & { previewId: string; source: ReadSourceSnapshot };
type CallRecord = ReadCall & { ownerSession: string; encrypted?: string };
type Prepared = { preview: ReadGrantPreview; source: ReadSourceSnapshot; issuedBy?: string };
const codePoints = (value: string) => Array.from(value).length;
const payloadChars = (value: ReadToolData) => codePoints(JSON.stringify(value));
const digest = (value: unknown) => sourceHash(JSON.stringify(value));
const inScope = (scopes: ReadScope[], book: string, page: number) => scopes.some(s => s.bookId === book && page >= s.fromPage && page <= s.toPage);
const publicCall = ({ ownerSession: _owner, encrypted: _cipher, ...value }: CallRecord): ReadCall => value;
const prefix = (text: string, length: number) => Array.from(text).slice(0, length).join('');

export const localToolMessages: Record<string, string> = {
  READ_SCOPE_INVALID: '资料范围无效，请核对书籍、物理页码及合计最多120页的范围。',
  READ_YEAR_UNAVAILABLE: '当前只提供已登记的2026年资料，不会自动替换所请求年度。',
  READ_REFERENCE_YEAR_REQUIRED: '资料年度与目标年度不同，请确认仅作基础参考。',
  READ_PREVIEW_EXPIRED: '授权预览已过期，请重新准备。',
  READ_PREVIEW_NOT_FOUND: '授权预览已失效，请重新准备；重启后不恢复旧预览。',
  READ_PREVIEW_CHANGED: '授权预览与本次确认不一致，请重新核对。',
  READ_PREVIEW_USED: '这份预览已确认过，请使用原操作查询，或重新准备授权。',
  READ_GRANT_NOT_FOUND: '找不到这次工具授权。',
  READ_GRANT_INACTIVE: '这次授权已停止，不能继续读取或取回结果。',
  READ_GRANT_EXPIRED: '这次授权已到期，请重新选择范围并确认。',
  READ_GRANT_SESSION_CHANGED: '这次授权属于其他运行实例，重启或切换实例后需重新确认。',
  READ_CAPABILITY_INVALID: '工具调用凭据无效，未读取资料。',
  READ_TOOL_NOT_ALLOWED: '本次授权没有允许这个工具。',
  READ_OUT_OF_SCOPE: '所请求的书籍、页码或年度不在本次授权范围内。',
  READ_SOURCE_CHANGED: '教材、OCR或知识索引已变化，旧授权不能继续读取，请重新核对来源。',
  READ_SOURCE_UNAVAILABLE: '本机教材或OCR索引暂不可用，请在教材与课程中连接资料。',
  READ_CALL_LIMIT: '本次授权的调用次数已用完；失败和取消的已接纳调用也计入次数。',
  READ_OUTPUT_LIMIT: '本次返回额度不足以容纳完整来源信息，请调整范围或重新准备额度。',
  READ_BUSY: '本机工具已有调用正在处理，请等待或取消后再试。',
  READ_CALL_CANCELLED: '本次调用已取消，未交付新的资料内容。',
  READ_CALL_INTERRUPTED: '调用因应用退出或中断而结束，没有自动重启。',
  READ_TIMEOUT: '本次读取超过时限，结果未交付。',
  READ_OFFSET_INVALID: '阅读位置无效，请从本页开始或使用返回的下一段位置。',
  READ_INVALID_RESULT: '读取结果未通过范围或格式检查，未交付资料。',
  READ_LOCAL_FAILURE: '本机资料工具未完成，请核对来源并查看调用记录。',
};

export function localToolService(store: Store, vaultKey: Buffer, ports: {
  source: ReadSourcePort; sessionId: string; sessionActive(id: string): boolean;
  authorizeGrant?:(target?:string)=>void; targetYear(): number; now?: () => Date; callTimeoutMs?: number;
}) {
  const grants = store.scope<GrantRecord>('p4.private.grants');
  const calls = store.scope<CallRecord>('p4.private.calls');
  const cancelled = store.scope<{ id: string }>('p4.private.cancelled');
  const identities = store.scope<{ id: string; ownerId: string }>('p4.private.owner');
  const ownerId = store.transaction(() => {
    const old = identities.get('local'); if (old) return old.ownerId;
    const value = { id: 'local', ownerId: randomUUID() }; identities.put('local', value); return value.ownerId;
  });
  const now = ports.now ?? (() => new Date());
  const timeoutMs = ports.callTimeoutMs ?? 15000;
  const previews = new Map<string, Prepared>();
  const issued = new Map<string, { hash: string; grantId: string; capability: string }>();
  const issueClaims = new Map<string, string>();
  const active = new Map<string, { grantId: string; controller: AbortController }>();
  const pending = new Set<Promise<ReadCallResult>>();
  let closed = false, previewGeneration = 0;

  // Foreground grants never survive the owning process. Another still-live instance is left alone.
  store.transaction(() => {
    for (const g of grants.all()) if (g.status === 'active' && !ports.sessionActive(g.ownerSession)) grants.put(g.id, { ...g, status: 'closed', revision: g.revision + 1, outputCharsReserved: 0 });
    for (const c of calls.all()) if (c.status === 'running' && !ports.sessionActive(c.ownerSession)) calls.put(c.id, { ...c, status: 'interrupted', finishedAt: now().toISOString(), reservedChars: 0, error: 'READ_CALL_INTERRUPTED' });
  });

  function content(g: GrantRecord): GrantContent { return JSON.parse(unseal(g.encrypted, vaultKey, g.id)); }
  function requireGrant(id: string) { const g = grants.get(id); if (!g) throw Error('READ_GRANT_NOT_FOUND'); return g; }
  function current(g: GrantRecord) {
    if (closed || g.ownerSession !== ports.sessionId) throw Error('READ_GRANT_SESSION_CHANGED');
    if (g.status !== 'active') throw Error('READ_GRANT_INACTIVE');
    if (Date.parse(g.expiresAt) <= now().valueOf()) throw Error('READ_GRANT_EXPIRED');
    return g;
  }
  function authorizeCapability(grantId: string, revision: number, agentId: string, capability: string) {
    const g = current(requireGrant(grantId)), c = content(g);
    if (g.revision !== revision || agentId !== c.input.agentId || !/^duli-read\.[A-Za-z0-9_-]{43}$/.test(capability)) throw Error('READ_CAPABILITY_INVALID');
    const actual = Buffer.from(sourceHash(capability), 'hex'), expected = Buffer.from(g.capabilityHash, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw Error('READ_CAPABILITY_INVALID');
    return { g, c };
  }
  function authorize(input: ReadInvoke, capability: string) {
    const { g, c } = authorizeCapability(input.grantId, input.revision, input.agentId, capability);
    if (!c.input.tools.includes(input.tool)) throw Error('READ_TOOL_NOT_ALLOWED');
    if (input.arguments.year !== c.input.year) throw Error('READ_OUT_OF_SCOPE');
    if (input.tool === 'knowledge.read' && !inScope(c.scopes, input.arguments.bookId, input.arguments.page)) throw Error('READ_OUT_OF_SCOPE');
    if (input.tool === 'knowledge.search' && input.arguments.bookIds?.some(id => !c.scopes.some(s => s.bookId === id))) throw Error('READ_OUT_OF_SCOPE');
    return { g, c };
  }
  function expose(g: GrantRecord): ReadGrant {
    const { source: _source, ...c } = content(g);
    return { ...c, revision: g.revision, status: g.status === 'active' && Date.parse(g.expiresAt) <= now().valueOf() ? 'expired' : g.status,
      createdAt: g.createdAt, expiresAt: g.expiresAt, callsUsed: g.callsUsed, outputCharsUsed: g.outputCharsUsed,
      outputCharsReserved: g.outputCharsReserved, currentSession: !closed && g.ownerSession === ports.sessionId };
  }
  async function sourceCurrent(c: GrantContent | Prepared, signal?: AbortSignal) {
    const scopes = 'preview' in c ? c.preview.scopes : c.scopes;
    let s: ReadSourceSnapshot;
    try { s = await ports.source.capture(scopes, signal); }
    catch (e) {
      if (signal?.aborted) throw e;
      throw Error(/UNAVAILABLE|ENOENT/.test(String((e as Error).message)) ? 'READ_SOURCE_UNAVAILABLE' : 'READ_SOURCE_CHANGED');
    }
    if (s.digest !== c.source.digest) throw Error('READ_SOURCE_CHANGED');
  }
  function stopGrant(id: string, status: 'closed' | 'revoked') {
    const g = requireGrant(id);
    if (g.status === 'active') grants.put(id, { ...g, status, revision: g.revision + 1 });
    for (const a of active.values()) if (a.grantId === id) a.controller.abort(closed ? 'READ_CALL_INTERRUPTED' : 'READ_GRANT_INACTIVE');
  }
  function checkRelease(input: ReadInvoke, capability: string, signal: AbortSignal, deadline: number) {
    if (signal.aborted) throw Error(typeof signal.reason === 'string' ? signal.reason : 'READ_CALL_CANCELLED');
    if (now().valueOf() >= deadline) throw Error('READ_TIMEOUT');
    if (cancelled.get(`${input.grantId}:${input.operationId}`)) throw Error('READ_CALL_CANCELLED');
    return authorize(input, capability);
  }

  function fitOutput(data: ReadToolData, limit: number): ReadToolData {
    // Count the entire result JSON (including citations and notices) as Unicode code points.
    while (payloadChars(data) > limit && data.items.length > 1) { data.items.pop(); data.truncated = true; }
    if (payloadChars(data) > limit && data.items.length === 1) {
      const item = data.items[0], chars = Array.from(item.text);
      let low = 0, high = chars.length;
      item.truncated = true; data.truncated = true;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        item.text = chars.slice(0, mid).join(''); item.endOffset = item.startOffset + item.text.length; item.textSha256 = sourceHash(item.text);
        if (data.kind === 'read') data.nextOffset = item.endOffset;
        if (payloadChars(data) <= limit) low = mid; else high = mid - 1;
      }
      item.text = chars.slice(0, low).join(''); item.endOffset = item.startOffset + item.text.length; item.textSha256 = sourceHash(item.text);
      if (data.kind === 'read') data.nextOffset = item.endOffset;
      if (low === 0 && chars.length) throw Error('READ_OUTPUT_LIMIT');
    }
    if (payloadChars(data) > limit) throw Error('READ_OUTPUT_LIMIT');
    return data;
  }

  async function execute(input: ReadInvoke, c: GrantContent, limit: number, signal: AbortSignal): Promise<ReadToolData> {
    if (input.tool === 'knowledge.search') {
      const args = input.arguments, scopes = c.scopes.filter(s => !args.bookIds || args.bookIds.includes(s.bookId));
      const found = await ports.source.search({ query: args.query, year: args.year, subjects: [...new Set(scopes.map(s => s.bookId))], limit: args.limit, strategy: args.strategy }, scopes, signal);
      const items: ToolExcerpt[] = found.evidence.map(e => {
        if (!inScope(scopes, e.bookId, e.pdfPage) || e.year !== c.input.year || !c.source.books.some(b => b.bookId === e.bookId && b.pdfSha256 === e.sourceSha256) || e.sourceVersion !== c.sourceVersion) throw Error('READ_INVALID_RESULT');
        const text = prefix(e.text, 350);
        return { recordId: e.id, bookId: e.bookId, bookTitle: e.bookTitle, year: e.year, pdfPage: e.pdfPage, chapterId: e.chapterId,
          sourceSha256: e.sourceSha256, textSha256: sourceHash(text), startOffset: e.startOffset, endOffset: e.startOffset + text.length,
          text, quality: e.quality, warnings: e.warnings, truncated: text.length < e.text.length };
      });
      return fitOutput({ kind: 'search', items, mode: found.mode, sourceVersion: c.sourceVersion,
        truncated: items.some(i => i.truncated), notice: '仅检索本次授权的物理页范围；片段可能缩短，可读取对应页。OCR须对照原PDF。' }, limit);
    }
    const args = input.arguments, page = await ports.source.page(args.bookId, args.page, signal);
    const binding = c.source.books.find(b => b.bookId === args.bookId)!;
    if (page.bookId !== args.bookId || page.page !== args.page || page.pagesSha256 !== binding.pagesSha256) throw Error('READ_SOURCE_CHANGED');
    if (args.offset > page.text.length || (args.offset > 0 && /[\uDC00-\uDFFF]/.test(page.text[args.offset] ?? ''))) throw Error('READ_OFFSET_INVALID');
    const book = ports.source.catalog().books.find(b => b.id === args.bookId)!;
    const text = prefix(page.text.slice(args.offset), args.length), endOffset = args.offset + text.length;
    const item: ToolExcerpt = { bookId: book.id, bookTitle: book.title, year: c.input.year, pdfPage: args.page,
      chapterId: book.chapters.find(ch => args.page >= ch.startPage && args.page <= ch.endPage)?.id ?? null,
      sourceSha256: binding.pdfSha256, textSha256: sourceHash(text), startOffset: args.offset, endOffset, text,
      quality: page.quality, warnings: ['OCR、数字、公式和表格未经专业逐字核验；物理页是回看定位。'], truncated: endOffset < page.text.length };
    return fitOutput({ kind: 'read', items: [item], mode: 'local-page-ocr', sourceVersion: c.sourceVersion,
      truncated: item.truncated, nextOffset: item.truncated ? endOffset : null, notice: '返回所选页的OCR片段；未向工具交付整本PDF，也未调用模型。' }, limit);
  }

  async function perform(raw: unknown, capability: string, externalSignal?: AbortSignal): Promise<ReadCallResult> {
    const input = readInvokeSchema.parse(raw), requestHash = digest(input), key = `${input.grantId}:${input.operationId}`;
    const { g, c } = authorize(input, capability);
    const previous = calls.get(key);
    if (previous) {
      if (previous.requestHash !== requestHash) throw Error('IDEMPOTENCY_CONFLICT');
      if (previous.status === 'running') return { call: publicCall(previous), replayed: true };
      const signal = externalSignal ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
      await sourceCurrent(c, signal); authorize(input, capability);
      if (signal.aborted) throw Error('READ_CALL_CANCELLED');
      return { call: publicCall(previous), data: previous.encrypted ? JSON.parse(unseal(previous.encrypted, vaultKey, previous.id)) : undefined, replayed: true };
    }
    if (externalSignal?.aborted || cancelled.get(key)) throw Error('READ_CALL_CANCELLED');
    if (active.size >= 4 || [...active.values()].filter(a => a.grantId === g.id).length >= 2) throw Error('READ_BUSY');
    const controller = new AbortController(), deadline = now().valueOf() + timeoutMs;
    const onAbort = () => controller.abort('READ_CALL_CANCELLED');
    externalSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort('READ_TIMEOUT'), timeoutMs);
    let accepted: CallRecord;
    try {
      accepted = store.transaction(() => {
        const live = authorize(input, capability).g;
        if (calls.get(key)) throw Error('IDEMPOTENCY_CONFLICT');
        if (live.callsUsed >= c.input.maxCalls) throw Error('READ_CALL_LIMIT');
        const available = c.input.maxOutputChars - live.outputCharsUsed - live.outputCharsReserved;
        if (available < 1000) throw Error('READ_OUTPUT_LIMIT');
        const reservation = Math.min(c.input.maxCharsPerCall, available);
        const row: CallRecord = { id: key, grantId: g.id, operationId: input.operationId, tool: input.tool, requestHash,
          ownerSession: ports.sessionId, status: 'running', createdAt: now().toISOString(), outputChars: 0, reservedChars: reservation };
        calls.put(key, row); grants.put(g.id, { ...live, callsUsed: live.callsUsed + 1, outputCharsReserved: live.outputCharsReserved + reservation });
        return row;
      });
    } catch (e) { clearTimeout(timer); externalSignal?.removeEventListener('abort', onAbort); throw e; }
    active.set(key, { grantId: g.id, controller });
    try {
      await sourceCurrent(c, controller.signal);
      checkRelease(input, capability, controller.signal, deadline);
      const data = await execute(input, c, accepted.reservedChars, controller.signal);
      await sourceCurrent(c, controller.signal);
      const amount = payloadChars(data);
      const done = store.transaction(() => {
        const live = checkRelease(input, capability, controller.signal, deadline).g;
        if (amount > accepted.reservedChars || live.outputCharsUsed + amount > c.input.maxOutputChars) throw Error('READ_OUTPUT_LIMIT');
        const row: CallRecord = { ...accepted, status: 'succeeded', finishedAt: now().toISOString(), outputChars: amount, reservedChars: 0, encrypted: seal(JSON.stringify(data), vaultKey, key) };
        calls.put(key, row); grants.put(g.id, { ...live, outputCharsUsed: live.outputCharsUsed + amount, outputCharsReserved: live.outputCharsReserved - accepted.reservedChars });
        return row;
      });
      return { call: publicCall(done), data, replayed: false };
    } catch (e) {
      const rawCode = controller.signal.aborted ? controller.signal.reason : (e as Error).message;
      const code = typeof rawCode === 'string' && rawCode in localToolMessages ? rawCode : 'READ_LOCAL_FAILURE';
      const done = store.transaction(() => {
        const live = requireGrant(g.id);
        const row: CallRecord = { ...accepted, status: closed ? 'interrupted' : ['READ_CALL_CANCELLED', 'READ_GRANT_INACTIVE'].includes(code) ? 'cancelled' : 'failed', error: code, finishedAt: now().toISOString(), reservedChars: 0 };
        calls.put(key, row); grants.put(g.id, { ...live, outputCharsReserved: Math.max(0, live.outputCharsReserved - accepted.reservedChars) });
        return row;
      });
      return { call: publicCall(done), replayed: false };
    } finally { clearTimeout(timer); externalSignal?.removeEventListener('abort', onAbort); active.delete(key); }
  }

  return {
    async checkGrant(grantId: string, revision: number, agentId: string, capability: string, signal?: AbortSignal) {
      const { c } = authorizeCapability(grantId, revision, agentId, capability);
      await sourceCurrent(c, signal ?? AbortSignal.timeout(timeoutMs));
      return expose(authorizeCapability(grantId, revision, agentId, capability).g);
    },
    managementGrants(){return grants.all().map(expose);},
    snapshot(): LocalToolsState {
      return { agent: { id: localReaderId, name: '本机资料助手', kind: 'deterministic', location: 'local', revision: 1, tools: localReadTools },
        grants: grants.all().slice(-60).reverse().map(expose), calls: calls.all().slice(-120).reverse().map(publicCall),
        sourceAvailable: ports.source.available(), sourceVersion: ports.source.catalog().version,
        notice: '前台显式调用本机只读工具，不调用外部模型服务；混合检索可使用本机BGE向量。尚未接入第三方Harness，也不提供进程或网络沙箱。' };
    },
    async preview(raw: unknown): Promise<ReadGrantPreview> {
      if (closed) throw Error('READ_GRANT_SESSION_CHANGED');
      const generation = previewGeneration;
      const input = readGrantInputSchema.parse(raw), catalog = ports.source.catalog();
      if (input.year !== 2026 || input.year !== catalog.year) throw Error('READ_YEAR_UNAVAILABLE');
      if (input.year !== ports.targetYear() && !input.allowReferenceYear) throw Error('READ_REFERENCE_YEAR_REQUIRED');
      if (new Set(input.tools).size !== input.tools.length || input.maxCharsPerCall > input.maxOutputChars) throw Error('READ_SCOPE_INVALID');
      input.scopes.sort((a, b) => a.bookId.localeCompare(b.bookId) || a.fromPage - b.fromPage);
      let total = 0;
      const scopes = input.scopes.map((s, i) => {
        const b = catalog.books.find(b => b.id === s.bookId), previous = input.scopes[i - 1];
        if (!b || s.toPage < s.fromPage || s.toPage > b.pages || (previous?.bookId === s.bookId && previous.toPage >= s.fromPage)) throw Error('READ_SCOPE_INVALID');
        total += s.toPage - s.fromPage + 1;
        return { ...s, bookTitle: b.title, sourceSha256: b.sha256 };
      });
      if (total > 120) throw Error('READ_SCOPE_INVALID');
      let source: ReadSourceSnapshot;
      try { source = await ports.source.capture(scopes, AbortSignal.timeout(30000)); }
      catch (e) { throw Error(/CHANGED|INTEGRITY/.test((e as Error).message) ? 'READ_SOURCE_CHANGED' : 'READ_SOURCE_UNAVAILABLE'); }
      if (closed) throw Error('READ_GRANT_SESSION_CHANGED');
      if (generation !== previewGeneration) throw Error('READ_PREVIEW_CHANGED');
      const createdAt = now().toISOString(), expiresAt = new Date(now().valueOf() + 10 * 60000).toISOString();
      const value: ReadGrantPreview = { id: randomUUID(), input, scopes, ownerId, space: 'local-personal', location: 'local', sourceVersion: source.catalogVersion,
        sourceDigest: source.digest, payloadHash: digest({ input, source: source.digest, ownerId, session: ports.sessionId }), createdAt, expiresAt,
        notices: ['仅限下方物理页范围与所选只读工具；不包含私人笔记、画像或整本PDF交付。', '已接纳的唯一调用均计入次数；返回结果含来源信息的JSON按Unicode字符计量，重放不重复计量，不等于网络流量限额。', '每次调用截止时间15秒；截止后拒绝结果，非操作系统强制中断保证。', '授权绑定当前应用运行实例，退出或重启后需要重新确认；停止无法收回已交付的内容。'] };
      for (const [id, p] of previews) if (Date.parse(p.preview.expiresAt) <= now().valueOf()) previews.delete(id);
      if (previews.size >= 20) previews.delete(previews.keys().next().value!);
      previews.set(value.id, { preview: value, source });
      return value;
    },
    async issue(raw: unknown): Promise<{ grant: ReadGrant; capability: string }> {
      ports.authorizeGrant?.();
      if (closed) throw Error('READ_GRANT_SESSION_CHANGED');
      const input = readIssueSchema.parse(raw), old = issued.get(input.operationId), requestHash = digest(input);
      if (old) {
        if (old.hash !== requestHash) throw Error('IDEMPOTENCY_CONFLICT');
        const g = current(requireGrant(old.grantId)); await sourceCurrent(content(g)); current(requireGrant(g.id));
        ports.authorizeGrant?.(); return { grant: expose(requireGrant(g.id)), capability: old.capability };
      }
      const claimed = issueClaims.get(input.operationId);
      if (claimed && claimed !== requestHash) throw Error('IDEMPOTENCY_CONFLICT');
      const p = previews.get(input.previewId);
      if (!p) throw Error('READ_PREVIEW_NOT_FOUND');
      if (p.preview.payloadHash !== input.payloadHash) throw Error('READ_PREVIEW_CHANGED');
      if (Date.parse(p.preview.expiresAt) <= now().valueOf()) throw Error('READ_PREVIEW_EXPIRED');
      if (p.issuedBy) throw Error('READ_PREVIEW_USED');
      // Claim before await, so concurrent issue attempts cannot mint independent grants.
      p.issuedBy = input.operationId;
      issueClaims.set(input.operationId, requestHash);
      try {
        await sourceCurrent(p, AbortSignal.timeout(30000));
        if (closed || Date.parse(p.preview.expiresAt) <= now().valueOf()) throw Error('READ_PREVIEW_EXPIRED');
        if (previews.get(p.preview.id) !== p) throw Error('READ_PREVIEW_CHANGED');
        const id = randomUUID(), capability = 'duli-read.' + randomBytes(32).toString('base64url');
        const nowText = now().toISOString(), expiry = new Date(now().valueOf() + p.preview.input.ttlMinutes * 60000).toISOString();
        const value: GrantContent = { ...p.preview, id, previewId: p.preview.id, source: p.source, createdAt: nowText, expiresAt: expiry };
        const g: GrantRecord = { id, ownerSession: ports.sessionId, revision: 1, status: 'active', createdAt: nowText, expiresAt: expiry,
          callsUsed: 0, outputCharsUsed: 0, outputCharsReserved: 0, capabilityHash: sourceHash(capability), encrypted: seal(JSON.stringify(value), vaultKey, id) };
        store.transaction(()=>{ports.authorizeGrant?.(id);grants.put(id, g);}); issued.set(input.operationId, { hash: requestHash, grantId: id, capability });
        return { grant: expose(g), capability };
      } catch (e) { p.issuedBy = undefined; throw e; }
    },
    invoke(raw: unknown, capability: string, signal?: AbortSignal) {
      const promise = perform(raw, capability, signal); pending.add(promise);
      void promise.then(() => pending.delete(promise), () => pending.delete(promise)); return promise;
    },
    revoke(id: string, revision: number) {
      store.transaction(() => { const g = requireGrant(id); if (g.status !== 'active') return; if (g.revision !== revision) throw Error('READ_PREVIEW_CHANGED'); stopGrant(id, 'revoked'); });
      return { revoked: true as const };
    },
    revokeAll() { previewGeneration++; previews.clear(); store.transaction(() => { for (const g of grants.all()) if (g.status === 'active') stopGrant(g.id, 'revoked'); }); },
    cancel(grantId: string, operationId: string) {
      current(requireGrant(grantId)); const key = `${grantId}:${operationId}`, call = calls.get(key);
      if (call && call.status !== 'running') return { cancelRequested: true as const, completed: true };
      cancelled.put(key, { id: key }); active.get(key)?.controller.abort('READ_CALL_CANCELLED'); return { cancelRequested: true as const };
    },
    async close() {
      if (closed) return; closed = true;
      store.transaction(() => { for (const g of grants.all()) if (g.ownerSession === ports.sessionId && g.status === 'active') stopGrant(g.id, 'closed'); });
      previews.clear(); issued.clear(); issueClaims.clear(); await Promise.allSettled([...pending]);
    },
  };
}
