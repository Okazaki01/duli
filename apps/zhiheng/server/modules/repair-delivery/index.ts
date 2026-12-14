import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import type { createStore } from '../../storage';
import { seal, unseal } from '../model-gateway/security';
import { fingerprint } from '../harness/protocol';
import { deliveryPreviewSchema, deliveryCommitSchema, type DeliveryPreview, type DeliveryFacts,
  type DeliveryRecord, type DeliveryView, type DeliveryRuntime, type DeliveryState, type DeliveryEvidence, type DeliveryOption } from '../../../shared/repair-delivery';

const uuid = z.string().uuid();
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
type Receipt = { id: string; kind: string; hash: string; recordId: string };
type Envelope = { id: string; encrypted: string };
export const deliveryMessages: Record<string, string> = {
  DELIVERY_INPUT: '交付记录参数无效，请核对版本和说明。',
  DELIVERY_NOT_FOUND: '找不到这条交付记录。',
  DELIVERY_VERIFICATION_REQUIRED: '请先完成准确运行的测试和当前反馈的人工通过验证。',
  DELIVERY_EVIDENCE_CHANGED: '源码、副本、测试或人工验证已变化，请重新核对。',
  DELIVERY_EVIDENCE_UNAVAILABLE: '原始证据暂时无法读取，请在原模块核对。',
  DELIVERY_PREVIEW_EXPIRED: '交付预览已过期，请重新预览。',
  DELIVERY_CHANGED: '交付记录或通知已变化，请刷新后重试。',
  DELIVERY_CONFLICT: '同一操作编号已用于不同请求。',
  DELIVERY_WITHDRAWN: '交付记录已撤回，请查看历史。',
};

export function repairDeliveryService(store: ReturnType<typeof createStore>, key: Buffer, ports: {
  capture: (proposalId: string, evidence: DeliveryEvidence) => DeliveryFacts;
  options: (proposalId: string) => DeliveryOption[];
  observe: (facts: DeliveryFacts) => unknown;
  authorize: () => void;
  runtime: DeliveryRuntime;
  now?: () => number;
}) {
  const rows = store.scope<Envelope>('p65e.private.deliveries');
  const receipts = store.scope<Receipt>('p65e.private.operations');
  const intents = store.scope<{ id: string; recordId: string }>('p65e.private.intents');
  const markers = store.scope<{ id: string; fingerprint: string }>('p65e.private.read');
  const previews = new Map<string, DeliveryPreview>();
  const now = ports.now ?? Date.now;
  const stamp = () => new Date(now()).toISOString();
  const decode = (row: Envelope): DeliveryRecord => JSON.parse(unseal(row.encrypted, key, 'delivery:' + row.id));
  const put = (record: DeliveryRecord) => rows.put(record.id, { id: record.id, encrypted: seal(JSON.stringify(record), key, 'delivery:' + record.id) });
  function get(id: string) {
    const row = rows.get(uuid.parse(id));
    if (!row) throw Error('DELIVERY_NOT_FOUND');
    return decode(row);
  }
  function parse<T>(schema: z.ZodType<T>, raw: unknown) {
    const result = schema.safeParse(raw);
    if (!result.success) throw Error('DELIVERY_INPUT');
    return result.data;
  }
  function prior(id: string, kind: string, value: unknown) {
    const hash = fingerprint(value), old = receipts.get(id);
    if (old && (old.kind !== kind || old.hash !== hash)) throw Error('DELIVERY_CONFLICT');
    return { hash, old };
  }
  function remember(id: string, kind: string, hash: string, recordId: string) {
    receipts.put(id, { id, kind, hash, recordId });
  }
  function view(record: DeliveryRecord): DeliveryView {
    let evidenceStatus: DeliveryView['evidenceStatus'] = 'current', reason: string | undefined;
    try {
      if (fingerprint(ports.capture(record.facts.proposalId, record.facts.evidence)) !== record.factsHash) {
        evidenceStatus = 'changed'; reason = 'DELIVERY_EVIDENCE_CHANGED';
      }
    } catch (error) {
      const code = (error as Error).message;
      evidenceStatus = /CHANGED|VERIFICATION|BUSY|ROLLBACK/.test(code) ? 'changed' : 'unavailable';
      reason = evidenceStatus === 'changed' ? 'DELIVERY_EVIDENCE_CHANGED' : 'DELIVERY_EVIDENCE_UNAVAILABLE';
    }
    let observation: unknown;
    try { observation = ports.observe(record.facts); }
    catch { observation = 'observation-unavailable'; }
    const currentFingerprint = fingerprint({ id: record.id, revision: record.revision, status: record.status,
      adoption: record.adoption, evidenceStatus, reason, observation, runtimeVersion: ports.runtime.version });
    return { record, evidenceStatus, reason, fingerprint: currentFingerprint,
      unread: markers.get(record.id)?.fingerprint !== currentFingerprint, runtime: ports.runtime,
      versionMatches: record.targetVersion === ports.runtime.version };
  }
  function state(proposalId?: string): DeliveryState {
    if (proposalId) uuid.parse(proposalId);
    const deliveries = rows.all().map(decode).filter(record => !proposalId || record.facts.proposalId === proposalId).reverse().map(view);
    return { runtime: ports.runtime, options: proposalId ? ports.options(proposalId) : [], deliveries,
      unread: deliveries.filter(delivery => delivery.unread).length };
  }
  function preview(raw: unknown) {
    const input = parse(deliveryPreviewSchema, raw);
    const facts = ports.capture(input.proposalId, input.evidence);
    const value: DeliveryPreview = { id: randomUUID(), input, facts, runtime: ports.runtime,
      payloadHash: fingerprint({ input, facts }), expiresAt: new Date(now() + 300000).toISOString() };
    for (const [id, previous] of previews) if (Date.parse(previous.expiresAt) <= now()) previews.delete(id);
    if (previews.size >= 30) previews.delete(previews.keys().next().value!);
    previews.set(value.id, value);
    return structuredClone(value);
  }
  function create(raw: unknown) {
    const input = parse(deliveryCommitSchema, raw);
    return store.transaction(() => {
      ports.authorize();
      const { hash, old } = prior(input.operationId, 'create', input);
      if (old) return view(get(old.recordId));
      const prepared = previews.get(input.previewId);
      if (!prepared || Date.parse(prepared.expiresAt) <= now()) throw Error('DELIVERY_PREVIEW_EXPIRED');
      if (prepared.payloadHash !== input.payloadHash || fingerprint(ports.capture(prepared.input.proposalId, prepared.input.evidence)) !== fingerprint(prepared.facts))
        throw Error('DELIVERY_EVIDENCE_CHANGED');
      const intentHash = fingerprint({ input: prepared.input, facts: prepared.facts });
      const existing = intents.get(intentHash);
      if (existing) {
        remember(input.operationId, 'create', hash, existing.recordId);
        return view(get(existing.recordId));
      }
      const at = stamp();
      const record: DeliveryRecord = { id: randomUUID(), revision: 1, status: 'active', title: prepared.input.title,
        summary: prepared.input.summary, targetVersion: prepared.input.targetVersion, createdAt: at,
        facts: prepared.facts, factsHash: fingerprint(prepared.facts),
        history: [{ revision: 1, action: 'created', at, note: '已建立本机交付记录' }] };
      put(record); intents.put(intentHash, { id: intentHash, recordId: record.id });
      remember(input.operationId, 'create', hash, record.id);
      return view(record);
    });
  }
  function ack(id: string, raw: unknown) {
    const input = parse(z.strictObject({ operationId: uuid, fingerprint: hashSchema, acknowledge: z.literal(true) }), raw);
    return store.transaction(() => {
      const { hash, old } = prior(input.operationId, 'ack', { id, input });
      if (old) return view(get(old.recordId));
      const current = view(get(id));
      if (current.fingerprint !== input.fingerprint) throw Error('DELIVERY_CHANGED');
      markers.put(id, { id, fingerprint: current.fingerprint });
      remember(input.operationId, 'ack', hash, id);
      return view(current.record);
    });
  }
  function update(id: string, raw: unknown, kind: 'adoption' | 'withdraw') {
    const common = { operationId: uuid, revision: z.number().int().positive(), note: z.string().trim().max(1500), acknowledge: z.literal(true) };
    const input = parse(z.strictObject({ ...common, status: z.enum(['user-adopted', 'user-rejected']).optional() }), raw);
    if ((kind === 'adoption') !== (input.status !== undefined)) throw Error('DELIVERY_INPUT');
    const adoptionStatus = input.status;
    return store.transaction(() => {
      if (kind === 'adoption') ports.authorize();
      const { hash, old } = prior(input.operationId, kind, { id, input });
      if (old) return view(get(old.recordId));
      const record = get(id);
      if (record.revision !== input.revision) throw Error('DELIVERY_CHANGED');
      if (record.status === 'withdrawn') throw Error('DELIVERY_WITHDRAWN');
      if (adoptionStatus === 'user-adopted' && view(record).evidenceStatus !== 'current')
        throw Error('DELIVERY_EVIDENCE_CHANGED');
      const at = stamp(), revision = record.revision + 1;
      const next: DeliveryRecord = { ...record, revision,
        history: [...record.history, { revision, action: kind === 'adoption' ? 'adoption' : 'withdrawn', at, note: input.note }] };
      if (adoptionStatus) next.adoption = { status: adoptionStatus, note: input.note, at };
      else { next.status = 'withdrawn'; next.withdrawn = { note: input.note, at }; }
      put(next); remember(input.operationId, kind, hash, id);
      return view(next);
    });
  }
  function exportRecord(id: string, format: 'md' | 'json') {
    const current = view(get(id));
    const notice = '本机交付记录包含用户标注版本、固定测试与人工验证。当前程序版本来自运行环境，版本号一致和用户已阅各自记录。';
    const value = { format: 'duli-repair-delivery-v1', exportedAt: stamp(), notice, ...current };
    const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const text = format === 'json' ? JSON.stringify(value, null, 2) : [
      '# 独砺本机修复交付记录', '', escaped(current.record.title), '', escaped(current.record.summary), '',
      '用户标注交付版本 ' + escaped(current.record.targetVersion), '当前程序报告版本 ' + escaped(current.runtime.version),
      '当前证据状态 ' + current.evidenceStatus, '用户采用记录 ' + (current.record.adoption?.status ?? '未记录'), '',
      notice, '', '```json', JSON.stringify(value, null, 2).replace(/`/g, '\\u0060'), '```',
    ].join('\n');
    const bytes = Buffer.from(text, 'utf8');
    return { bytes, filename: 'Duli-delivery-' + id.slice(0, 8) + '.' + format, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  return { state, inspect:(id:string)=>view(get(id)), runtimeInfo:()=>structuredClone(ports.runtime), preview, create, ack, adoption: (id: string, raw: unknown) => update(id, raw, 'adoption'),
    withdraw: (id: string, raw: unknown) => update(id, raw, 'withdraw'), exportRecord };
}
