import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { noteTransferRequestSchema, noteCreationProofSchema } from '../../../../../packages/contracts/src/note-exchange';
import type { NoteTransferPending, NoteTransferPreview, NoteTransferResult } from '../../../shared/note-transfers';
import type { createStore } from '../../storage';
import type { knowledgeService } from '../knowledge';

export type NoteAccess = {
  origin: string; userId: string; session: string; assertActive(): void;
  generation?: string;
  request(path: string, method?: string, body?: unknown, headers?: Record<string,string>): Promise<{ data: any }>;
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// This is the existing server creation hash, which intentionally excludes the operation ID.
const requestHash = (request: { title: string; body: string }) => hash({ title: request.title, body: request.body });
export function noteTransfers(store: ReturnType<typeof createStore>, knowledge: ReturnType<typeof knowledgeService>,
  error: (status: number, code: string, message: string) => Error) {
  const pending = store.scope<NoteTransferPending & { scope: string }>('account.note_pending');
  const exports = store.scope<{ operationId: string; noteId?: string; retired?: boolean }>('account.note_exports');
  const tickets = new Map<string, { preview: NoteTransferPreview; localHash: string; session: string }>();
  const scope = (context: NoteAccess) => context.origin + '|' + context.userId;
  const key = (context: NoteAccess, localId: string, revision: number) => scope(context) + ':' + localId + ':' + revision;
  const pendingKey = (context: NoteAccess, operationId: string) => scope(context) + '|' + operationId;
  function existing(context: NoteAccess, localId: string, revision: number) {
    const current = exports.get(key(context, localId, revision));
    if (current) return current.retired ? undefined : current;
    const legacy = exports.get(context.userId + ':' + localId + ':' + revision);
    if (legacy && context.origin !== 'http://127.0.0.1:4317') throw error(409, 'ACCOUNT_LEGACY_RECEIPT_REVIEW_REQUIRED', '旧交换记录缺少服务来源，请先核对原账号服务。');
    return legacy;
  }
  function active(context: NoteAccess, operationId: string) {
    const record = pending.get(pendingKey(context, operationId));
    if (!record || record.scope !== scope(context)) throw error(409, 'NOTE_PENDING_CHANGED', '原笔记请求已变化，请刷新未决列表。');
    const parsed = noteTransferRequestSchema.parse(record.request);
    if (parsed.operationId !== record.operationId || requestHash(parsed) !== record.requestHash) throw error(409, 'NOTE_PENDING_INVALID', '保存的原请求校验失败，请保留记录并核对。');
    return record;
  }
  async function observe(context: NoteAccess, record: NoteTransferPending): Promise<NoteTransferResult> {
    let data: unknown;
    try { data = (await context.request('/note-operations/' + record.operationId)).data; }
    catch (e) { if ((e as { code?: string }).code === 'OPERATION_NOT_FOUND') return { status: 'UNKNOWN' }; throw e; }
    const proof = noteCreationProofSchema.parse(data);
    if (proof.operationId !== record.operationId || proof.requestHash !== record.requestHash) throw error(409, 'NOTE_PROOF_MISMATCH', '云端创建记录与保存的请求不符，请保留原请求并人工核对。');
    store.transaction(() => {
      context.assertActive();
      const current = active(context, record.operationId);
      if (hash(current) !== hash(record)) throw error(409, 'NOTE_PENDING_CHANGED', '原请求已变化，请刷新列表。');
      exports.put(key(context, record.localId, record.localRevision), { operationId: record.operationId, noteId: proof.noteId });
      pending.remove(pendingKey(context, record.operationId));
    });
    return { status: 'ACKNOWLEDGED', proof };
  }
  async function send(context: NoteAccess, record: NoteTransferPending): Promise<NoteTransferResult> {
    const previous = await observe(context, record);
    if (previous.status === 'ACKNOWLEDGED') return previous;
    if (record.generation !== context.generation) throw error(409, 'NOTE_RECOVERY_GENERATION_CHANGED', '服务恢复代次已变化，旧副本请求不能重发，请核对后隔离归档。');
    if (record.legacy) throw error(409, 'NOTE_LEGACY_UNKNOWN', '旧操作尚未查到提交，且历史原文未完整保存。请核对旧账号笔记，当前记录继续保留。');
    let failure: unknown;
    try { await context.request('/notes', 'POST', record.request); } catch (e) { failure = e; }
    // Even a duplicate-create conflict can refer to a note that was subsequently deleted.
    const result = await observe(context, record);
    if (result.status === 'UNKNOWN' && failure) throw failure;
    return result;
  }
  return {
    list(context: NoteAccess) {
      return { origin: context.origin, accountId: context.userId, items: pending.all().filter(item => item.scope === scope(context)).map(item => ({ ...item,
        sourceState: !knowledge.get(item.localId) ? 'deleted' : knowledge.get(item.localId)?.revision !== item.localRevision ? 'changed' : 'same' })) };
    },
    preview(context: NoteAccess, input: unknown) {
      const { localId, revision } = z.strictObject({ localId: z.string().uuid(), revision: z.number().int().positive() }).parse(input);
      const local = knowledge.get(localId);
      if (!local || local.revision !== revision) throw error(409, 'VERSION_CONFLICT', '本机笔记已修改或删除，请刷新后重新选择。');
      if (pending.all().some(item => item.scope === scope(context) && item.localId === localId && item.localRevision === revision)) throw error(409, 'NOTE_RESULT_PENDING', '此版本已有未决请求，请到账号页核对或重试原请求。');
      for (const [id, ticket] of tickets) if (ticket.session !== context.session || Date.parse(ticket.preview.expiresAt) <= Date.now()) tickets.delete(id);
      if (tickets.size >= 20) throw error(429, 'NOTE_PREVIEW_LIMIT', '待确认笔记过多，请先取消已有预览。');
      const old = existing(context, localId, revision), operationId = old?.operationId ?? randomUUID();
      const request = noteTransferRequestSchema.parse({ title: local.title, body: local.content, operationId });
      const fields = { id: randomUUID(), operationId, origin: context.origin, accountId: context.userId, localId, localRevision: revision,
        title: request.title, body: request.body, bytes: Buffer.byteLength(JSON.stringify(request)), legacy: Boolean(old), expiresAt: new Date(Date.now() + 300000).toISOString() };
      const preview = { ...fields, fingerprint: hash({ ...fields, session: context.session, localHash: hash(local) }) };
      tickets.set(preview.id, { preview, localHash: hash(local), session: context.session });
      return preview;
    },
    cancel(context: NoteAccess, input: unknown) {
      const { id } = z.strictObject({ id: z.string().uuid() }).parse(input);
      if (tickets.get(id)?.session === context.session) tickets.delete(id);
      return { cancelled: true };
    },
    async confirm(context: NoteAccess, input: unknown) {
      const value = z.strictObject({ id: z.string().uuid(), fingerprint: z.string().length(64) }).parse(input);
      const ticket = tickets.get(value.id);
      if (!ticket || ticket.session !== context.session || ticket.preview.accountId !== context.userId || ticket.preview.origin !== context.origin ||
          ticket.preview.fingerprint !== value.fingerprint || Date.parse(ticket.preview.expiresAt) <= Date.now()) throw error(409, 'NOTE_PREVIEW_EXPIRED', '笔记预览已失效，请重新预览。');
      const p = ticket.preview;
      if (hash(knowledge.get(p.localId) ?? null) !== ticket.localHash) throw error(409, 'VERSION_CONFLICT', '本机笔记已变化，请重新预览。');
      const record = store.transaction(() => {
        context.assertActive();
        const prior = pending.get(pendingKey(context, p.operationId));
        if (prior) return active(context, p.operationId);
        if (pending.all().filter(item => item.scope === scope(context)).length >= 100) throw error(429, 'NOTE_PENDING_LIMIT', '请先核对已有的未决笔记请求。');
        const old = existing(context, p.localId, p.localRevision);
        if (old && old.operationId !== p.operationId) throw error(409, 'NOTE_PREVIEW_EXPIRED', '交换记录已变化，请重新预览。');
        const request = noteTransferRequestSchema.parse({ title: p.title, body: p.body, operationId: p.operationId });
        const saved = { scope: scope(context), operationId: p.operationId, localId: p.localId, localRevision: p.localRevision,
          request, requestHash: requestHash(request), createdAt: new Date().toISOString(), legacy: Boolean(old), ...(context.generation ? { generation: context.generation } : {}) };
        pending.put(pendingKey(context, p.operationId), saved);
        exports.put(key(context, p.localId, p.localRevision), { operationId: p.operationId, noteId: old?.noteId });
        return saved;
      });
      tickets.delete(value.id);
      return send(context, record);
    },
    async reconcile(context: NoteAccess, input: unknown) {
      const value = z.strictObject({ operationId: z.string().uuid(), retry: z.boolean(), requestHash: z.string().length(64).optional() }).parse(input);
      const record = active(context, value.operationId);
      if (value.retry && value.requestHash !== record.requestHash) throw error(400, 'NOTE_RETRY_CONFIRM_REQUIRED', '请展开保存的原文，核对后重试同一请求。');
      return value.retry ? send(context, record) : observe(context, record);
    },
    retireRecoveredRequest(context: NoteAccess, input: unknown) {
      const value = z.strictObject({ operationId: z.string().uuid(), confirmUnknown: z.literal(true) }).parse(input);
      return store.transaction(() => {
        context.assertActive(); const record = active(context, value.operationId);
        if (!context.generation || record.generation === context.generation) throw error(409, 'NOTE_RECOVERY_NOT_FENCED', '当前请求仍属于有效恢复代次。');
        store.scope('account.note_transfer_recovery_archive').put(pendingKey(context, value.operationId), { ...record, retiredAt: new Date().toISOString(), replacementGeneration: context.generation, status: 'UNKNOWN_ARCHIVED' });
        exports.put(key(context, record.localId, record.localRevision), { operationId: value.operationId, retired: true });
        pending.remove(pendingKey(context, value.operationId)); return { status: 'UNKNOWN_ARCHIVED', operationId: value.operationId };
      });
    },
  };
}
