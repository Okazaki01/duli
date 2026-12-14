import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { noteWriteRequestSchema, noteWriteReceiptSchema, type NoteWriteRequest } from '../../../../../packages/contracts/src/note-write';
import type { createStore } from '../../storage';
import type { knowledgeService } from '../knowledge';
import type { accountService } from './index';
import type { NoteAccess } from './note-transfers';
import { CloudDocumentError } from './cloud-exchange';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const remoteSchema = z.object({ id: z.string().uuid(), title: z.string(), body: z.string(), revision: z.number().int().positive() });
type Remote = z.infer<typeof remoteSchema>;
type Link = {
  id: string; origin: string; accountId: string; localId: string; cloudId: string;
  generation: string; enabled: boolean; revision: number; phase: string; message: string;
  baseHash: string; cloudRevision: number; localRevision: number;
  pending?: { request: NoteWriteRequest; requestHash: string; generation: string };
};
const fields = (note: { title: string; content: string } | undefined) => note ? { title: note.title, body: note.content } : null;
const remoteFields = (note: Remote | null) => note ? { title: note.title, body: note.body } : null;

/** Each link authorizes one existing pair, including deletion. It never discovers or uploads other notes. */
export function noteSync(store: ReturnType<typeof createStore>, account: ReturnType<typeof accountService>, knowledge: ReturnType<typeof knowledgeService>, background = false) {
  const links = store.scope<Link>('account.note_sync');
  const tickets = new Map<string, { link: Link; session: string; fingerprint: string; expiresAt: number; priorRevision: number }>();
  let running: Promise<void> | undefined, closed = false;
  const failure = (code: string, message: string) => new CloudDocumentError(code, 409, message);
  function pauseAll(message = '恢复了本机备份，请重新选择笔记并建立同步关系。') {
    for (const link of links.all()) if (link.enabled) links.put(link.id, { ...link, enabled: false, revision: link.revision + 1, phase: 'RECOVERY_PAUSED', message });
    tickets.clear();
  }
  const unsubscribe = account.observeIdentity(identity => {
    if (links.all().some(link => link.enabled && (link.origin !== identity.origin || link.accountId !== identity.userId))) pauseAll('账号或服务已切换，请重新核对笔记同步关系。');
  });
  function current(context: NoteAccess, id: string) {
    const link = links.get(id);
    if (!link || link.origin !== context.origin || link.accountId !== context.userId) throw failure('NOTE_SYNC_NOT_FOUND', '当前账号没有这条笔记同步关系。');
    return link;
  }
  function guard(context: NoteAccess, original: Link) {
    context.assertActive();
    const link = current(context, original.id);
    if (closed || !link.enabled || link.revision !== original.revision || context.generation !== link.generation) throw failure('NOTE_SYNC_CHANGED', '笔记同步授权已停止或变化。');
  }
  async function remote(context: NoteAccess, cloudId: string) {
    try { return remoteSchema.parse((await context.request('/notes/' + cloudId)).data.item); }
    catch (error) { if ((error as { code?: string }).code === 'NOT_FOUND') return null; throw error; }
  }
  const access = <T>(owner: string | undefined, work: (context: NoteAccess) => Promise<T> | T) => account.serviceAccess('note-write-v1', owner, work);
  async function settle(context: NoteAccess, link: Link, input: unknown) {
    const saved = current(context, link.id), pending = saved.pending;
    if (!pending) return;
    const receipt = noteWriteReceiptSchema.parse(input), request = noteWriteRequestSchema.parse(pending.request);
    if (digest(request) !== pending.requestHash || receipt.operationId !== request.operationId || receipt.requestHash !== pending.requestHash || receipt.kind !== request.kind ||
      (receipt.status === 'APPLIED' && (receipt.noteId !== link.cloudId || receipt.deleted !== (request.kind === 'delete') || receipt.revision !== ('expectedRevision' in request ? request.expectedRevision + 1 : 1)))) throw failure('NOTE_SYNC_RECEIPT_INVALID', '笔记回执与原请求不匹配，请保留原请求。');
    context.assertActive();
    store.transaction(() => {
      const latest = current(context, link.id);
      if (latest.pending?.requestHash !== pending.requestHash) throw failure('NOTE_SYNC_CHANGED', '原笔记请求已变化。');
      store.scope('account.note_sync_receipts').put(link.id + '|' + receipt.operationId, { request, receipt });
      const { pending: _pending, ...rest } = latest;
      links.put(link.id, receipt.status === 'APPLIED' ? { ...rest, baseHash: digest(request.kind === 'delete' ? null : { title: request.title, body: request.body }), cloudRevision: receipt.revision, phase: 'SYNCED', message: '原笔记请求已核对。' }
        : { ...rest, enabled: false, revision: rest.revision + 1, phase: 'CONFLICT', message: '云端笔记已变化，请重新核对两端内容。' });
    });
  }
  async function inspect(context: NoteAccess, original: Link) {
    if (!original.enabled) return;
    if (!context.generation || context.generation !== original.generation) {
      links.put(original.id, { ...original, enabled: false, revision: original.revision + 1, phase: 'RECOVERY_PAUSED', message: '服务恢复代次变化，请重新预览。' }); return;
    }
    try {
      if (original.pending) {
        try { await settle(context, original, (await context.request('/note-writes/' + original.pending.request.operationId)).data); }
        catch (error) { if ((error as { code?: string }).code !== 'OPERATION_NOT_FOUND') throw error; }
        return; // UNKNOWN is observed only. Automatic retries never send it again.
      }
      const local = knowledge.get(original.localId), cloud = await remote(context, original.cloudId);
      guard(context, original);
      if (cloud && cloud.revision < original.cloudRevision) throw failure('NOTE_SYNC_RECOVERY_REQUIRED', '云端笔记版本低于已确认基线。');
      const localHash = digest(fields(local)), cloudHash = digest(remoteFields(cloud));
      if (localHash === cloudHash) {
        links.put(original.id, { ...original, baseHash: localHash, localRevision: local?.revision ?? original.localRevision, cloudRevision: cloud?.revision ?? original.cloudRevision, phase: 'SYNCED', message: local ? '笔记两端一致。' : '两端已删除，此关系不会重新创建笔记。' }); return;
      }
      const localChanged = localHash !== original.baseHash, cloudChanged = cloudHash !== original.baseHash;
      if (localChanged && cloudChanged) throw failure('NOTE_SYNC_CONFLICT', '这条笔记两端均有变化，请保留两端并人工处理后重新建立关系。');
      if (localChanged) {
        if (!cloud) throw failure('NOTE_SYNC_CLOUD_DELETED', '云端笔记已删除，自动重新创建已停止。');
        const request = noteWriteRequestSchema.parse(local ? { kind: 'update', operationId: randomUUID(), noteId: cloud.id, expectedRevision: cloud.revision, title: local.title, body: local.content }
          : { kind: 'delete', operationId: randomUUID(), noteId: cloud.id, expectedRevision: cloud.revision });
        const pending = { request, requestHash: digest(request), generation: original.generation };
        store.transaction(() => { guard(context, original); if (digest(fields(knowledge.get(original.localId))) !== localHash) throw failure('NOTE_SYNC_LOCAL_CHANGED', '本机笔记已变化。'); links.put(original.id, { ...original, pending, phase: 'UNKNOWN', message: '笔记请求已保存，正在核对结果。' }); });
        await settle(context, original, (await context.request('/note-writes', 'POST', request)).data);
      } else {
        store.transaction(() => {
          guard(context, original);
          const latest = knowledge.get(original.localId);
          if (digest(fields(latest)) !== localHash || latest?.revision !== local?.revision) throw failure('NOTE_SYNC_LOCAL_CHANGED', '本机笔记已变化。');
          if (!latest) throw failure('NOTE_SYNC_LOCAL_DELETED', '本机笔记已删除，自动重新创建已停止。');
          if (cloud) knowledge.save({ title: cloud.title, content: cloud.body, subject: latest.subject, revision: latest.revision }, latest.id);
          else knowledge.remove(latest.id, latest.revision);
          links.put(original.id, { ...original, baseHash: cloudHash, cloudRevision: cloud?.revision ?? original.cloudRevision + 1, localRevision: knowledge.get(original.localId)?.revision ?? (latest.revision ?? 1) + 1, phase: 'SYNCED', message: cloud ? '云端修改已采用到所选本机笔记。' : '云端删除已同步到所选本机笔记。' });
        });
      }
    } catch (error) {
      const latest = links.get(original.id);
      if (!latest || latest.revision !== original.revision || !latest.enabled) return;
      const code = (error as { code?: string }).code ?? '';
      const stop = /CONFLICT|CHANGED|RECOVERY|DELETED|INVALID/.test(code);
      links.put(original.id, { ...latest, ...(stop ? { enabled: false, revision: (latest.revision ?? 1) + 1 } : {}), phase: stop ? 'CONFLICT' : latest.pending ? 'UNKNOWN' : 'OFFLINE', message: (error as Error).message });
    }
  }
  function tick() {
    if (closed) return Promise.resolve();
    if (running) return running;
    running = (async () => {
      let identity: ReturnType<typeof account.syncIdentity>;
      try { identity = account.syncIdentity(); } catch { return; }
      for (const link of links.all()) if (!closed && link.enabled && link.origin === identity.origin && link.accountId === identity.userId)
        await access(identity.userId, context => inspect(context, link)).catch(() => {});
    })().finally(() => { running = undefined; });
    return running;
  }
  const timer = background ? setInterval(() => { void tick(); }, 30000) : undefined;
  timer?.unref();
  return {
    tick, pauseForLocalRestore: pauseAll,
    overview(owner?: string) { const identity = account.syncIdentity(owner); return { items: links.all().filter(link => link.origin === identity.origin && link.accountId === identity.userId) }; },
    preview: (input: unknown, owner?: string) => access(owner, async context => {
      const value = z.strictObject({ localId: z.string().uuid(), cloudId: z.string().uuid() }).parse(input);
      if (!context.generation) throw failure('NOTE_SYNC_GENERATION_REQUIRED', '当前服务缺少恢复代次。');
      const local = knowledge.get(value.localId), cloud = await remote(context, value.cloudId);
      if (!local || !cloud || digest(fields(local)) !== digest(remoteFields(cloud))) throw failure('NOTE_SYNC_BASE_REQUIRED', '请先选择内容一致的本机和账号笔记。');
      const old = links.all().find(link => link.origin === context.origin && link.accountId === context.userId && (link.localId === value.localId || link.cloudId === value.cloudId));
      if (old?.pending) throw failure('NOTE_SYNC_PENDING', '原请求尚未核对，请先处理该笔记关系。');
      if (links.all().some(link => link.id !== old?.id && link.origin === context.origin && link.accountId === context.userId && (link.localId === value.localId || link.cloudId === value.cloudId))) throw failure('NOTE_SYNC_PAIR_CONFLICT', '所选笔记已属于另一条关系。');
      const link: Link = { ...value, id: old?.id ?? randomUUID(), origin: context.origin, accountId: context.userId, generation: context.generation, enabled: true, revision: (old?.revision ?? 0) + 1, phase: 'SYNCED', message: '笔记持续同步已启用。', baseHash: digest(fields(local)), cloudRevision: cloud.revision, localRevision: local.revision ?? 1 };
      for (const [id, ticket] of tickets) if (ticket.expiresAt <= Date.now()) tickets.delete(id);
      if (tickets.size >= 8) throw failure('NOTE_SYNC_PREVIEW_LIMIT', '请先处理已有预览。');
      const id = randomUUID(), fingerprint = digest({ id, link, session: context.session }), expiresAt = Date.now() + 300000;
      tickets.set(id, { link, session: context.session, fingerprint, expiresAt, priorRevision: old?.revision ?? 0 });
      return { id, fingerprint, title: local.title, ...value, accountId: context.userId, origin: context.origin, bytes: Buffer.byteLength(JSON.stringify(fields(local))), expiresAt: new Date(expiresAt).toISOString() };
    }),
    enable: (input: unknown, owner?: string) => access(owner, async context => {
      const value = z.strictObject({ id: z.string().uuid(), fingerprint: z.string().length(64), authorizeChangesAndDeletion: z.literal(true) }).parse(input), ticket = tickets.get(value.id);
      if (!ticket || ticket.fingerprint !== value.fingerprint || ticket.session !== context.session || ticket.expiresAt <= Date.now() || ticket.link.generation !== context.generation || ticket.link.origin !== context.origin || ticket.link.accountId !== context.userId) throw failure('NOTE_SYNC_PREVIEW_EXPIRED', '笔记同步预览已失效。');
      const cloud = await remote(context, ticket.link.cloudId);
      return store.transaction(() => {
        context.assertActive();
        if(links.all().some(link=>link.id!==ticket.link.id&&link.origin===context.origin&&link.accountId===context.userId&&(link.localId===ticket.link.localId||link.cloudId===ticket.link.cloudId)))throw failure('NOTE_SYNC_PAIR_CONFLICT','所选笔记已属于另一条关系，请重新预览。');
        if ((links.get(ticket.link.id)?.revision ?? 0) !== ticket.priorRevision || knowledge.get(ticket.link.localId)?.revision !== ticket.link.localRevision || cloud?.revision !== ticket.link.cloudRevision || digest(remoteFields(cloud)) !== ticket.link.baseHash || digest(fields(knowledge.get(ticket.link.localId))) !== ticket.link.baseHash) throw failure('NOTE_SYNC_CHANGED', '笔记或授权已有变化，请重新预览。');
        links.put(ticket.link.id, ticket.link); tickets.delete(value.id); return ticket.link;
      });
    }),
    disable(input: unknown, owner?: string) {
      const { id } = z.strictObject({ id: z.string().uuid() }).parse(input), identity = account.syncIdentity(owner);
      const link = links.get(id);
      if (!link || link.origin !== identity.origin || link.accountId !== identity.userId) throw failure('NOTE_SYNC_NOT_FOUND', '未找到这条笔记关系。');
      links.put(id, { ...link, enabled: false, revision: link.revision + 1, phase: 'PAUSED', message: '已停止后续笔记同步。已发出的请求继续保留供核对。' }); return { stopped: true };
    },
    reconcile: (input: unknown, owner?: string) => access(owner, async context => {
      const { id, retry, requestHash } = z.strictObject({ id: z.string().uuid(), retry: z.boolean(), requestHash: z.string().length(64).optional() }).parse(input), link = current(context, id);
      if (!link.pending) return { status: 'SETTLED' };
      try { await settle(context, link, (await context.request('/note-writes/' + link.pending.request.operationId)).data); return { status: 'SETTLED' }; }
      catch (error) { if ((error as { code?: string }).code !== 'OPERATION_NOT_FOUND') throw error; }
      if (!retry) return { status: 'UNKNOWN' };
      context.assertActive();
      const latest=current(context,id);
      if(closed||latest.revision!==link.revision||latest.pending?.requestHash!==link.pending.requestHash)throw failure('NOTE_SYNC_CHANGED','笔记原请求或本次重试决定已变化。');
      if (link.pending.generation !== context.generation || requestHash !== link.pending.requestHash) throw failure('NOTE_SYNC_RETRY_CONFIRM_REQUIRED', '请核对原请求与当前恢复代次后重试。');
      await settle(context, link, (await context.request('/note-writes', 'POST', link.pending.request)).data); return { status: 'SETTLED' };
    }),
    retire: (input: unknown, owner?: string) => access(owner, context => {
      const { id, confirmUnknown } = z.strictObject({ id: z.string().uuid(), confirmUnknown: z.literal(true) }).parse(input), link = current(context, id);
      if (!link.pending || !context.generation || link.pending.generation === context.generation) throw failure('NOTE_SYNC_RECOVERY_NOT_FENCED', '原笔记请求仍属于当前有效恢复代次。');
      store.transaction(() => { context.assertActive(); store.scope('account.note_sync_recovery_archive').put(id + '|' + link.pending!.request.operationId, { ...link, status: 'UNKNOWN_ARCHIVED', replacementGeneration: context.generation, confirmUnknown }); const { pending: _pending, ...rest } = link; links.put(id, { ...rest, enabled: false, revision: rest.revision + 1, phase: 'RECOVERY_PAUSED', message: '旧请求已隔离保存，请重新核对两端。' }); }); return { status: 'UNKNOWN_ARCHIVED' };
    }),
    async close() { closed = true; if (timer) clearInterval(timer); unsubscribe(); await running; },
  };
}
