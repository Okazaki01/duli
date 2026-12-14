import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { accountProfileReceiptSchema } from '../../../../../packages/contracts/src/learning-profile';
import type { createStore } from '../../storage.js';
import type { accountService } from './index.js';
import type { CloudDocumentPreview, CloudState, CloudWrite } from '../../../shared/cloud-document.js';

export class CloudDocumentError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message); }
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const confirmation = z.strictObject({ id: z.string().uuid(), operationId: z.string().uuid(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
type Ticket<Document> = { preview: CloudDocumentPreview<Document>; session: string; localHash: string; cloudHash: string };
type Receipt = { requestHash: string; action: string; cloudRevision: number; localRevision?: number; at: string };
type Access = Parameters<Parameters<ReturnType<typeof accountService>['profileAccess']>[1]>[0];

export type CloudDocumentDefinition<Document> = {
  domain: 'profile' | 'plan' | 'reading' | 'history';
  documentSchema: z.ZodType<Document>;
  stateSchema: z.ZodType<CloudState<Document>>;
  writeSchema: z.ZodType<CloudWrite<Document>>;
  invalidLocalMessage: string;
  invalidOverviewMessage: string;
  maxTickets?: number;
  maxPreviewBytes?: number;
  includeRemote?: boolean;
  adoptRequiresValidLocal?: boolean;
};
export function cloudDocumentService<Document, Snapshot>(store: ReturnType<typeof createStore>, account: ReturnType<typeof accountService>, definition: CloudDocumentDefinition<Document>, ports: {
  snapshot(): Snapshot;
  document(snapshot: Snapshot): unknown;
  adopt(document: Document): { revision: number };
  describe?(snapshot: Snapshot): unknown;
}) {
  const endpoint = '/learning-' + definition.domain;
  const namespace = 'account.' + definition.domain;
  const pendingSchema = z.strictObject({ request: definition.writeSchema, confirmationHash: z.string().regex(/^[a-f0-9]{64}$/), createdAt: z.string().datetime(), generation: z.string().uuid().optional() });
  function failure(code: string, status: number, message: string) {
    const domain = { profile: { code: 'PROFILE', label: '档案' }, plan: { code: 'PLAN', label: '计划' }, reading: { code: 'READING', label: '阅读进度' }, history: { code: 'HISTORY', label: '记录' } }[definition.domain];
    return new CloudDocumentError(code.replaceAll('PROFILE', domain.code), status, message.replaceAll('档案', domain.label));
  }
  const tickets = new Map<string, Ticket<Document>>();
  const receipts = store.scope<Receipt>(namespace + '_receipts');
  const pendingRequests = store.scope<z.infer<typeof pendingSchema>>(namespace + '_pending');
  const failedRequests = store.scope<{ operationId: string; code: string; at: string }>(namespace + '_failures');
  const scope = (context: Access) => context.origin + '|' + context.userId;
  function pending(context: Access) {
    const record = pendingRequests.get(scope(context));
    return record ? pendingSchema.parse(record) : undefined;
  }
  function settle(context: Access, record: z.infer<typeof pendingSchema>, result: unknown, serverHash?: string) {
    const receipt = accountProfileReceiptSchema.parse(result);
    if (receipt.operationId !== record.request.operationId || receipt.revision !== record.request.expectedRevision + 1 ||
      receipt.deleted !== (record.request.kind === 'delete') || (serverHash !== undefined && serverHash !== digest(record.request))) {
      throw failure('PROFILE_RESPONSE_INVALID', 502, '账号档案回执不匹配，请继续保留原请求并核对。');
    }
    const settled = store.transaction(() => {
      context.assertActive();
      const active = pending(context);
      if (!active || active.request.operationId !== record.request.operationId || active.confirmationHash !== record.confirmationHash || digest(active.request) !== digest(record.request)) throw failure('PROFILE_PENDING_CHANGED', 409, '未决请求记录已变化，请重新核对。');
      const saved = { requestHash: record.confirmationHash, action: record.request.kind, cloudRevision: receipt.revision, at: receipt.updatedAt };
      receipts.put(scope(context) + '|' + record.request.operationId, saved);
      pendingRequests.remove(scope(context));
      return saved;
    });
    for (const [id, ticket] of tickets) {
      if (ticket.preview.operationId === record.request.operationId && ticket.preview.origin === context.origin && ticket.preview.accountId === context.userId) tickets.delete(id);
    }
    return settled;
  }
  async function transmit(context: Access, record: z.infer<typeof pendingSchema>) {
    const { kind, ...body } = record.request;
    try {
      return settle(context, record, (await context.request(endpoint, kind === 'save' ? 'PUT' : 'DELETE', body)).data);
    } catch (error) {
      if ((error as { code?: string }).code === 'VERSION_CONFLICT') {
        store.transaction(() => {
          context.assertActive();
          failedRequests.put(scope(context) + '|' + record.request.operationId, { operationId: record.request.operationId, code: 'VERSION_CONFLICT', at: new Date().toISOString() });
          const active = pending(context);
          if (active?.request.operationId === record.request.operationId && active.confirmationHash === record.confirmationHash && digest(active.request) === digest(record.request)) pendingRequests.remove(scope(context));
        });
      }
      throw error;
    }
  }
  function local() {
    const snapshot = ports.snapshot();
    const parsed = definition.documentSchema.safeParse(ports.document(snapshot));
    return { snapshot, rawHash: digest(snapshot), document: parsed.success ? parsed.data : null };
  }
  return {
    localDocument: () => local().document,
    pendingOperation: (origin: string, owner: string) => pendingRequests.get(origin + '|' + owner)?.request.operationId,
    overview: (expected?: string) => account.documentAccess(definition.domain, expected, async context => {
      const state = definition.stateSchema.parse((await context.request(endpoint)).data);
      const current = local();
      return { state, local: current.document, localError: current.document ? undefined : definition.invalidOverviewMessage, origin: context.origin, accountId: context.userId, pending: pending(context)?.request };
    }),
    preview: (input: unknown, expected?: string) => account.documentAccess(definition.domain, expected, async context => {
      const { action } = z.strictObject({ action: z.enum(['save', 'adopt', 'delete']) }).parse(input);
      if (pending(context)) throw failure('PROFILE_RESULT_PENDING', 409, '有一条档案请求尚待核对，请先核对或重试原请求。');
      const state = definition.stateSchema.parse((await context.request(endpoint)).data);
      if (pending(context)) throw failure('PROFILE_RESULT_PENDING', 409, '有一条档案请求尚待核对，请先核对原请求。');
      const current = local();
      if ((action === 'save' || (action === 'adopt' && definition.adoptRequiresValidLocal)) && !current.document) throw failure('LOCAL_PROFILE_INVALID', 409, definition.invalidLocalMessage);
      if ((action === 'adopt' || action === 'delete') && !state.document) throw failure('CLOUD_PROFILE_EMPTY', 409, '账号中目前没有可操作的学习档案。');
      for (const [id, ticket] of tickets) if (Date.parse(ticket.preview.expiresAt) <= Date.now() || ticket.session !== context.session) tickets.delete(id);
      if (tickets.size >= (definition.maxTickets ?? 20)) throw failure('PROFILE_PREVIEW_LIMIT', 429, '待确认的档案预览过多，请稍后重试。');
      const id = randomUUID(), operationId = randomUUID(), expiresAt = new Date(Date.now() + 300_000).toISOString();
      const document = action === 'save' ? current.document : action === 'adopt' ? state.document : null;
      const data = { id, operationId, action, expiresAt, origin: context.origin, accountId: context.userId, cloudRevision: state.revision, document, local: current.document,
        ...(definition.includeRemote ? { remote: state.document } : {}), ...(ports.describe ? { metadata: ports.describe(current.snapshot) } : {}) };
      const preview = { ...data, fingerprint: digest({ ...data, session: context.session, localHash: current.rawHash, cloudHash: digest(state) }) };
      if (definition.maxPreviewBytes !== undefined) {
        const total = [...tickets.values()].reduce((size, ticket) => size + Buffer.byteLength(JSON.stringify(ticket.preview)), 0);
        if (total + Buffer.byteLength(JSON.stringify(preview)) > definition.maxPreviewBytes) throw failure('PROFILE_PREVIEW_LIMIT', 429, '当前预览容量已满，请先取消其他窗口中的预览。');
      }
      tickets.set(id, { preview, session: context.session, localHash: current.rawHash, cloudHash: digest(state) });
      return preview;
    }),
    confirm: (input: unknown, expected?: string, guard?: () => void) => account.documentAccess(definition.domain, expected, async context => {
      guard?.();
      const value = confirmation.parse(input), requestHash = digest(value), key = context.origin + '|' + context.userId + '|' + value.operationId;
      const old = receipts.get(key);
      if (old) {
        if (old.requestHash !== requestHash) throw failure('IDEMPOTENCY_CONFLICT', 409, '同一确认操作的内容已变化。');
        tickets.delete(value.id);
        return { ...old, reused: true };
      }
      const ticket = tickets.get(value.id);
      if (!ticket || ticket.session !== context.session || ticket.preview.accountId !== context.userId || ticket.preview.origin !== context.origin ||
        ticket.preview.operationId !== value.operationId || ticket.preview.fingerprint !== value.fingerprint || Date.parse(ticket.preview.expiresAt) <= Date.now()) {
        throw failure('PROFILE_PREVIEW_EXPIRED', 409, '档案预览已失效，请在当前登录会话重新预览。');
      }
      const { preview } = ticket;
      if (local().rawHash !== ticket.localHash) throw failure('LOCAL_PROFILE_CHANGED', 409, '本机档案已变化，请重新预览以保留最新修改。');
      let result: Receipt;
      if (preview.action === 'adopt') {
        const state = definition.stateSchema.parse((await context.request(endpoint)).data);
        if (digest(state) !== ticket.cloudHash || !state.document) throw failure('CLOUD_PROFILE_CHANGED', 409, '账号档案已变化或删除，请重新预览。');
        result = store.transaction(() => {
          guard?.();
          context.assertActive();
          if (pending(context)) throw failure('PROFILE_RESULT_PENDING', 409, '原档案请求尚待核对，暂不能采用另一份档案。');
          if (local().rawHash !== ticket.localHash) throw failure('LOCAL_PROFILE_CHANGED', 409, '本机档案已变化，请重新预览。');
          const applied = ports.adopt(state.document!);
          const receipt = { requestHash, action: preview.action, cloudRevision: state.revision, localRevision: applied.revision, at: new Date().toISOString() };
          receipts.put(key, receipt);
          return receipt;
        });
      } else {
        const request = definition.writeSchema.parse({ operationId: preview.operationId, expectedRevision: preview.cloudRevision, kind: preview.action,
          ...(preview.action === 'save' ? { document: preview.document } : {}) });
        const record = { request, confirmationHash: requestHash, createdAt: new Date().toISOString(), ...(context.generation ? { generation: context.generation } : {}) };
        store.transaction(() => {
          guard?.();
          context.assertActive();
          if (local().rawHash !== ticket.localHash) throw failure('LOCAL_PROFILE_CHANGED', 409, '本机档案已变化，请重新预览。');
          const existing = pending(context);
          if (existing && (existing.request.operationId !== request.operationId || existing.confirmationHash !== requestHash)) throw failure('PROFILE_RESULT_PENDING', 409, '请先核对原档案请求。');
          pendingRequests.put(scope(context), record);
        });
        result = await transmit(context, record);
      }
      tickets.delete(value.id);
      return { ...result, reused: false };
    }),
    cancel: (input: unknown, expected?: string) => account.documentAccess(definition.domain, expected, async context => {
      const { id } = z.strictObject({ id: z.string().uuid() }).parse(input);
      const ticket = tickets.get(id);
      if (ticket?.session === context.session && ticket.preview.accountId === context.userId && ticket.preview.origin === context.origin) tickets.delete(id);
      return { cancelled: true };
    }),
    reconcile: (input: unknown, expected?: string) => account.documentAccess(definition.domain, expected, async context => {
      const value = z.strictObject({ operationId: z.string().uuid(), retry: z.boolean(), confirmOriginalRequest: z.boolean().optional() }).parse(input);
      const record = pending(context);
      if (!record || record.request.operationId !== value.operationId) throw failure('PROFILE_PENDING_CHANGED', 409, '未决请求已变化，请刷新账号档案。');
      try {
        const response = (await context.request(endpoint + '/operations/' + value.operationId)).data;
        const parsed = z.strictObject({ receipt: accountProfileReceiptSchema, requestHash: z.string().regex(/^[a-f0-9]{64}$/) }).parse(response);
        return { status: 'ACKNOWLEDGED', receipt: settle(context, record, parsed.receipt, parsed.requestHash) };
      } catch (error) {
        if ((error as { code?: string }).code !== 'OPERATION_NOT_FOUND') throw error;
      }
      if (!value.retry) return { status: 'UNKNOWN' };
      if (record.generation !== context.generation) throw failure('PROFILE_RECOVERY_GENERATION_CHANGED', 409, '服务恢复代次已变化，旧原请求不能重发，请核对后隔离归档。');
      if (value.confirmOriginalRequest !== true) throw failure('PROFILE_RETRY_CONFIRM_REQUIRED', 400, '请先核对原档案字段，再确认重试原请求。');
      return { status: 'ACKNOWLEDGED', receipt: await transmit(context, record) };
    }),
    retireRecoveredRequest: (input: unknown, expected?: string) => account.documentAccess(definition.domain, expected, async context => {
      const value = z.strictObject({ operationId: z.string().uuid(), confirmUnknown: z.literal(true) }).parse(input);
      return store.transaction(() => {
        context.assertActive();
        const record = pending(context);
        if (!record || record.request.operationId !== value.operationId) throw failure('PROFILE_PENDING_CHANGED', 409, '待隔离的原请求已变化。');
        if (!context.generation || record.generation === context.generation) throw failure('PROFILE_RECOVERY_NOT_FENCED', 409, '当前请求仍属于有效恢复代次，请继续核对原请求。');
        store.scope(namespace + '_recovery_archive').put(scope(context) + '|' + value.operationId, { ...record, retiredAt: new Date().toISOString(), replacementGeneration: context.generation, status: 'UNKNOWN_ARCHIVED' });
        pendingRequests.remove(scope(context));
        return { status: 'UNKNOWN_ARCHIVED', operationId: value.operationId };
      });
    }),
  };
}
