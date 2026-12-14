import { createHash } from 'node:crypto';
import { z } from 'zod';
import { noteWriteRequestSchema, noteWriteReceiptSchema, type NoteWriteRequest, type NoteWriteReceipt } from '../../../../../packages/contracts/src/note-write';
import type { NoteWriteResult, PendingNoteWrite, NoteWriteOverview } from '../../../shared/note-writes';
import type { createStore } from '../../storage';
import type { NoteAccess } from './note-transfers';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const recordSchema = z.strictObject({
  request: noteWriteRequestSchema, requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().datetime(), targetTitle: z.string().max(120), receipt: noteWriteReceiptSchema.optional(),
  generation: z.string().uuid().optional(),
});
export function noteWrites(store: ReturnType<typeof createStore>, error: (status: number, code: string, message: string) => Error) {
  const activeRequests = store.scope<z.infer<typeof recordSchema>>('account.note_write_pending');
  const receipts = store.scope<NoteWriteReceipt>('account.note_write_receipts');
  const rejectedDrafts = store.scope<PendingNoteWrite & { receipt: NoteWriteReceipt; scope: string }>('account.note_write_rejected');
  const scope = (context: NoteAccess) => context.origin + '|' + context.userId;
  const receiptKey = (context: NoteAccess, operationId: string) => scope(context) + '|' + operationId;
  function validateReceipt(request: NoteWriteRequest, input: unknown) {
    const receipt = noteWriteReceiptSchema.parse(input);
    if (receipt.operationId !== request.operationId || receipt.requestHash !== digest(request) || receipt.kind !== request.kind)
      throw error(502, 'NOTE_WRITE_RECEIPT_INVALID', '笔记回执与原请求不匹配，请继续保留原请求。');
    if (receipt.status === 'APPLIED' && (receipt.deleted !== (request.kind === 'delete') ||
        receipt.revision !== (request.kind === 'create' ? 1 : request.expectedRevision + 1) ||
        (request.kind !== 'create' && receipt.noteId !== request.noteId)))
      throw error(502, 'NOTE_WRITE_RECEIPT_INVALID', '笔记回执的目标或修订不匹配，请核对原请求。');
    if (receipt.status === 'REJECTED' && ((request.kind === 'create') !== (receipt.code === 'OPERATION_ID_RESERVED')))
      throw error(502, 'NOTE_WRITE_RECEIPT_INVALID', '笔记拒绝记录与原动作不匹配，请保留原请求。');
    return receipt;
  }
  function active(context: NoteAccess) {
    const value = activeRequests.get(scope(context));
    if (!value) return undefined;
    const record = recordSchema.parse(value);
    if (digest(record.request) !== record.requestHash) throw error(409, 'NOTE_WRITE_RECORD_INVALID', '保存的笔记请求校验失败，请保留记录并核对。');
    if (record.receipt) validateReceipt(record.request, record.receipt);
    return record;
  }
  function settle(context: NoteAccess, record: PendingNoteWrite, input: unknown): NoteWriteResult {
    const receipt = validateReceipt(record.request, input);
    store.transaction(() => {
      context.assertActive();
      const current = active(context);
      if (!current || current.request.operationId !== record.request.operationId || current.requestHash !== record.requestHash)
        throw error(409, 'NOTE_WRITE_PENDING_CHANGED', '待处理笔记请求已变化，请刷新核对。');
      const old = receipts.get(receiptKey(context, record.request.operationId));
      if (old && digest(old) !== digest(receipt)) throw error(502, 'NOTE_WRITE_RECEIPT_INVALID', '同一笔记操作出现矛盾结果，请保留记录。');
      receipts.put(receiptKey(context, receipt.operationId), receipt);
      activeRequests.put(scope(context), { ...current, receipt });
      if (receipt.status === 'REJECTED' && record.request.kind !== 'delete')
        rejectedDrafts.put(receiptKey(context, receipt.operationId), { ...current, receipt, scope: scope(context) });
    });
    return { status: 'SETTLED', receipt };
  }
  async function observe(context: NoteAccess, record: PendingNoteWrite): Promise<NoteWriteResult> {
    try { return settle(context, record, (await context.request('/note-writes/' + record.request.operationId)).data); }
    catch (e) { if ((e as { code?: string }).code === 'OPERATION_NOT_FOUND') return { status: 'UNKNOWN' }; throw e; }
  }
  return {
    assertNoActive(origin: string, userId: string) {
      if (activeRequests.get(origin + '|' + userId)) throw error(409, 'NOTE_WRITE_PENDING', '请先核对原笔记操作，或确认已收到其结果。');
    },
    overview(context: NoteAccess): NoteWriteOverview {
      const record = active(context);
      return { origin: context.origin, accountId: context.userId,
        pending: record && !record.receipt ? record : null,
        delivery: record?.receipt ? { ...record, receipt: record.receipt } : null,
        rejectedDrafts: rejectedDrafts.all().filter(item => item.scope === scope(context))
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt)).map(({ scope: _scope, ...item }) => item) };
    },
    async write(context: NoteAccess, input: unknown): Promise<NoteWriteResult> {
      const value = z.strictObject({ request: noteWriteRequestSchema, targetTitle: z.string().max(120).optional() }).parse(input);
      const request = value.request, requestHash = digest(request);
      const previous = receipts.get(receiptKey(context, request.operationId));
      if (previous) return { status: 'SETTLED', receipt: validateReceipt(request, previous) };
      const record = store.transaction(() => {
        context.assertActive();
        if (active(context)) throw error(409, 'NOTE_WRITE_PENDING', '请先核对原笔记操作，或确认已收到其结果。');
        const record = { request, requestHash, targetTitle: request.kind === 'delete' ? value.targetTitle ?? request.noteId : request.title, createdAt: new Date().toISOString(), ...(context.generation ? { generation: context.generation } : {}) };
        activeRequests.put(scope(context), record);
        return record;
      });
      return settle(context, record, (await context.request('/note-writes', 'POST', request)).data);
    },
    async reconcile(context: NoteAccess, input: unknown): Promise<NoteWriteResult> {
      const value = z.strictObject({ operationId: z.string().uuid(), retry: z.boolean(), requestHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).parse(input);
      const record = active(context);
      if (!record || record.request.operationId !== value.operationId) throw error(409, 'NOTE_WRITE_PENDING_CHANGED', '原笔记操作已变化，请刷新核对。');
      if (record.receipt) return { status: 'SETTLED', receipt: record.receipt };
      const observed = await observe(context, record);
      if (observed.status === 'SETTLED' || !value.retry) return observed;
      if (record.generation !== context.generation) throw error(409, 'NOTE_WRITE_RECOVERY_GENERATION_CHANGED', '服务恢复代次已变化，旧笔记请求不能重发，请核对后隔离归档。');
      if (value.requestHash !== record.requestHash) throw error(400, 'NOTE_WRITE_RETRY_CONFIRM_REQUIRED', '请先展开保存的原请求，核对后重试。');
      return settle(context, record, (await context.request('/note-writes', 'POST', record.request)).data);
    },
    retireRecoveredRequest(context: NoteAccess, input: unknown) {
      const value = z.strictObject({ operationId: z.string().uuid(), confirmUnknown: z.literal(true) }).parse(input);
      return store.transaction(() => {
        context.assertActive(); const record = active(context);
        if (!record || record.request.operationId !== value.operationId || record.receipt) throw error(409, 'NOTE_WRITE_PENDING_CHANGED', '原请求已有结果或已变化，请刷新核对。');
        if (!context.generation || record.generation === context.generation) throw error(409, 'NOTE_WRITE_RECOVERY_NOT_FENCED', '当前请求仍属于有效恢复代次。');
        store.scope('account.note_write_recovery_archive').put(receiptKey(context, value.operationId), { ...record, retiredAt: new Date().toISOString(), replacementGeneration: context.generation, status: 'UNKNOWN_ARCHIVED' });
        activeRequests.remove(scope(context)); return { status: 'UNKNOWN_ARCHIVED', operationId: value.operationId };
      });
    },
    acknowledge(context: NoteAccess, input: unknown) {
      const value = z.strictObject({ operationId: z.string().uuid(), requestHash: z.string().regex(/^[a-f0-9]{64}$/) }).parse(input);
      return store.transaction(() => {
        context.assertActive();
        const receipt = receipts.get(receiptKey(context, value.operationId));
        if (!receipt || receipt.requestHash !== value.requestHash) throw error(409, 'NOTE_WRITE_RECEIPT_CHANGED', '笔记操作结果尚未确认，请先核对。');
        const current = active(context);
        if (current?.request.operationId === value.operationId) {
          if (!current.receipt || current.requestHash !== value.requestHash) throw error(409, 'NOTE_WRITE_PENDING_CHANGED', '笔记结果尚待核对。');
          if (current.receipt.status === 'REJECTED' && current.request.kind !== 'delete')
            rejectedDrafts.put(receiptKey(context, value.operationId), { ...current, receipt: current.receipt, scope: scope(context) });
          activeRequests.remove(scope(context));
        }
        return { acknowledged: true };
      });
    },
  };
}
