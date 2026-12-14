import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import type { createStore } from '../../storage';
import type { ContentPack, InstalledPack } from '../../../shared/p2-contracts';
import {
  contentSourceCardSchema, signedContentPacketSchema, collectionStatementSchema,
  withdrawalStatementSchema, withdrawalFileSchema, contentSourceFactsSchema,
  type ContentSourceCard, type ContentSourceRecord, type SignedContentPacket,
  type WithdrawalStatement, type PackSourceStatus, type SourceCardPreview,
  type ContentSourceSnapshot, type WithdrawalPreview,
} from '../../../shared/content-sources';

export const contentSignatureDomain = 'DULI_CONTENT_SOURCE_V1\0';
export const contentHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type WithdrawalRecord = { packet: SignedContentPacket; statement: WithdrawalStatement; receivedAt: string };
type Statement = z.infer<typeof collectionStatementSchema> | WithdrawalStatement;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const entryId = (entry: { packKey: string; digest: string }) => `${entry.packKey}/${entry.digest}`;

export function verifySourcePacket(raw: unknown, card: ContentSourceCard) {
  const packet = signedContentPacketSchema.parse(raw);
  const payload = Buffer.from(packet.payloadBase64, 'base64url');
  const signature = Buffer.from(packet.signatureBase64, 'base64url');
  const der = Buffer.from(card.publicKey, 'base64url');
  if (packet.sourceFingerprint !== card.fingerprint || createHash('sha256').update(der).digest('hex') !== card.fingerprint ||
      payload.length > 200000 || payload.toString('base64url') !== packet.payloadBase64 || signature.length !== 64 ||
      signature.toString('base64url') !== packet.signatureBase64 ||
      !verify(null, Buffer.concat([Buffer.from(contentSignatureDomain), payload]),
        createPublicKey({ key: der, format: 'der', type: 'spki' }), signature)) throw Error('SOURCE_SIGNATURE_INVALID');
  try { return { packet, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as unknown }; }
  catch { throw Error('SOURCE_STATEMENT_INVALID'); }
}

export const contentSourceMessages: Record<string, string> = {
  SOURCE_KEY_INVALID: '来源公钥格式或指纹不匹配。请重新取得完整来源说明。',
  SOURCE_FINGERPRINT_MISMATCH: '填写的指纹与来源说明不一致，请向来源方重新核对。',
  SOURCE_PREVIEW_CHANGED: '来源或相关资料已变化，请重新预览。',
  SOURCE_CARD_CONFLICT: '该公钥已登记其他名称或资料范围，请核对来源说明。',
  SOURCE_SCOPE_CONFLICT: '部分资料已由另一登记来源管理，请核对资料编号与来源。',
  SOURCE_SCOPE_DENIED: '文件包含超出该来源已登记范围的资料。',
  SOURCE_UNKNOWN: '请先导入来源说明并核对公钥指纹，再导入签名资料。',
  SOURCE_DISABLED: '该来源已停用。可以查看历史记录，接受新资料前请核对来源状态。',
  SOURCE_STATE_CHANGED: '来源状态已在另一窗口变化，请刷新后重试。',
  SOURCE_SIGNATURE_INVALID: '文件签名验证失败，请重新获取完整文件。',
  SOURCE_STATEMENT_INVALID: '来源通知格式不受支持，请取得完整的签名文件。',
  SOURCE_SIGNATURE_REQUIRED: '此资料由已登记来源管理，请使用来源签名的文件完成核对。',
  SOURCE_CONTENT_WITHDRAWN: '已收到该版本的撤回通知，请查看撤回原因并选择其他版本。',
  SOURCE_WITHDRAWAL_OLD: '这是较早的撤回通知，本机已保存更新的通知。',
  SOURCE_WITHDRAWAL_CONFLICT: '同一撤回序号对应不同内容，请向来源方核对。',
  SOURCE_WITHDRAWAL_INCOMPLETE: '新通知缺少此前已撤回的版本，请取得完整累计通知。',
  SOURCE_LIMIT_REACHED: '本机已登记100个来源，请核对现有来源。',
};

export function contentSourceService(store: ReturnType<typeof createStore>, authorizeTrust: () => void = () => {}) {
  const sources = store.scope<ContentSourceRecord>('learning.content_sources');
  const proofs = store.scope<{ packet: SignedContentPacket }>('learning.content_source_proofs');
  const withdrawals = store.scope<WithdrawalRecord>('learning.content_withdrawals');

  function validateCard(raw: unknown): ContentSourceCard {
    const card = contentSourceCardSchema.parse(raw);
    try {
      const der = Buffer.from(card.publicKey, 'base64url');
      const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== 'ed25519' || der.toString('base64url') !== card.publicKey ||
          !Buffer.from(key.export({ format: 'der', type: 'spki' })).equals(der) ||
          createHash('sha256').update(der).digest('hex') !== card.fingerprint ||
          new Set(card.packIds).size !== card.packIds.length) throw Error();
    } catch { throw Error('SOURCE_KEY_INVALID'); }
    return card;
  }

  function owner(packId: string) { return sources.all().find(source => source.card.packIds.includes(packId)); }
  function requireSource(fingerprint: string) {
    const source = sources.get(fingerprint);
    if (!source) throw Error('SOURCE_UNKNOWN');
    return source;
  }
  function assertScope(source: ContentSourceRecord, entries: { packKey: string; digest: string }[]) {
    const keys = new Set<string>();
    for (const entry of entries) {
      const parts = entry.packKey.split('@');
      if (parts.length !== 2 || !parts.every(part => identifier.test(part)) ||
          !source.card.packIds.includes(parts[0]) || keys.has(entryId(entry))) throw Error('SOURCE_SCOPE_DENIED');
      keys.add(entryId(entry));
    }
  }

  function verifyPacket(raw: unknown): { packet: SignedContentPacket; statement: Statement; source: ContentSourceRecord } {
    const packet = signedContentPacketSchema.parse(raw);
    const source = requireSource(packet.sourceFingerprint);
    const checked = verifySourcePacket(packet, source.card);
    let statement: Statement;
    try {
      statement = z.discriminatedUnion('kind', [collectionStatementSchema, withdrawalStatementSchema]).parse(checked.value);
    } catch { throw Error('SOURCE_STATEMENT_INVALID'); }
    if (statement.sourceFingerprint !== packet.sourceFingerprint) throw Error('SOURCE_SIGNATURE_INVALID');
    assertScope(source, statement.entries);
    return { packet, statement, source };
  }

  function checkWithdrawal(packet: SignedContentPacket, statement: WithdrawalStatement, previous?: WithdrawalRecord, restoring = false) {
    if (!previous) return true;
    if (statement.sequence < previous.statement.sequence) {
      if (restoring) return false;
      throw Error('SOURCE_WITHDRAWAL_OLD');
    }
    if (statement.sequence === previous.statement.sequence) {
      if (packet.payloadBase64 !== previous.packet.payloadBase64) throw Error('SOURCE_WITHDRAWAL_CONFLICT');
      return false;
    }
    const entries = new Set(statement.entries.map(entryId));
    if (previous.statement.entries.some(entry => !entries.has(entryId(entry)))) throw Error('SOURCE_WITHDRAWAL_INCOMPLETE');
    return true;
  }

  function status(pack: ContentPack): PackSourceStatus {
    const key = `${pack.id}@${pack.version}`, digest = contentHash(pack), source = owner(pack.id);
    const result: PackSourceStatus = { key, digest, status: 'unverified' };
    if (!source) return result;
    result.sourceName = source.card.name;
    result.fingerprint = source.card.fingerprint;
    const withdrawn = withdrawals.get(source.card.fingerprint);
    const entry = withdrawn?.statement.entries.find(item => item.packKey === key && item.digest === digest);
    if (entry && withdrawn) return { ...result, status: 'withdrawn', reason: entry.reason,
      sequence: withdrawn.statement.sequence, receivedAt: withdrawn.receivedAt };
    if (!source.active) return { ...result, status: 'source_disabled' };
    return { ...result, status: proofs.get(`${key}/${digest}`) ? 'verified' : 'signature_missing' };
  }

  function assertUsable(pack: ContentPack) {
    const state = status(pack);
    if (state.status === 'withdrawn') throw Error('SOURCE_CONTENT_WITHDRAWN');
    if (state.status === 'source_disabled') throw Error('SOURCE_DISABLED');
    if (state.status === 'signature_missing') throw Error('SOURCE_SIGNATURE_REQUIRED');
  }

  function stateFingerprint() {
    return contentHash({ sources: sources.all(), withdrawals: withdrawals.all(), proofs: proofs.all() });
  }
  function previewCard(raw: unknown, installed: InstalledPack[]): SourceCardPreview {
    const card = validateCard(raw), previous = sources.get(card.fingerprint);
    if (previous && contentHash(previous.card) !== contentHash(card)) throw Error('SOURCE_CARD_CONFLICT');
    if (sources.all().some(source => source.card.fingerprint !== card.fingerprint &&
        source.card.packIds.some(id => card.packIds.includes(id)))) throw Error('SOURCE_SCOPE_CONFLICT');
    const affected = installed.filter(item => card.packIds.includes(item.pack.id));
    return { card, existing: !!previous, affectedKeys: affected.map(item => item.key),
      fingerprint: contentHash({ card, state: stateFingerprint(), affected: affected.map(item => [item.key, item.digest]) }) };
  }

  function restorePlan(raw: unknown) {
    const facts = contentSourceFactsSchema.parse(raw);
    const planned = new Map(withdrawals.all().map(record => [record.packet.sourceFingerprint, record]));
    const accepted: ReturnType<typeof verifyPacket>[] = [];
    for (const packet of facts) {
      if (!sources.get(packet.sourceFingerprint)) continue;
      const verified = verifyPacket(packet);
      if (verified.statement.kind === 'withdrawals') {
        if (!checkWithdrawal(packet, verified.statement, planned.get(packet.sourceFingerprint), true)) continue;
        planned.set(packet.sourceFingerprint, { packet, statement: verified.statement, receivedAt: new Date().toISOString() });
      }
      accepted.push(verified);
    }
    return accepted;
  }

  function recordProof(packet: SignedContentPacket, entries: { packKey: string; digest: string }[]) {
    for (const entry of entries) {
      const id = entryId(entry);
      if (!proofs.get(id)) proofs.put(id, { packet });
    }
  }

  return {
    validateCard, verifyPacket, status, assertUsable, stateFingerprint, previewCard,
    currentWithdrawal(fingerprint: string) {
      requireSource(fingerprint);
      const current = withdrawals.get(fingerprint);
      return current ? { format: 'DULI_CONTENT_WITHDRAWALS' as const, formatVersion: 1 as const, statement: current.packet } : null;
    },
    assertImport(pack: ContentPack, verifiedSourceId?: string) {
      const source = owner(pack.id);
      if (verifiedSourceId && verifiedSourceId !== source?.card.fingerprint) throw Error('SOURCE_SCOPE_DENIED');
      if (!source) return;
      const state = status(pack);
      if (state.status === 'withdrawn') throw Error('SOURCE_CONTENT_WITHDRAWN');
      if (!source.active) throw Error('SOURCE_DISABLED');
      if (!verifiedSourceId && state.status !== 'verified') throw Error('SOURCE_SIGNATURE_REQUIRED');
    },
    register(raw: unknown, installed: () => InstalledPack[]) {
      const request = z.strictObject({ card: contentSourceCardSchema, fingerprint: z.string().length(64),
        expectedFingerprint: z.string().trim().toLowerCase().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) }).parse(raw);
      return store.transaction(() => {
        authorizeTrust();
        const card = validateCard(request.card);
        if (request.expectedFingerprint !== card.fingerprint) throw Error('SOURCE_FINGERPRINT_MISMATCH');
        const preview = previewCard(card, installed()), previous = sources.get(card.fingerprint);
        if (previous) return previous;
        if (preview.fingerprint !== request.fingerprint) throw Error('SOURCE_PREVIEW_CHANGED');
        if (sources.all().length >= 100) throw Error('SOURCE_LIMIT_REACHED');
        const record = { card, active: true, revision: 1, registeredAt: new Date().toISOString() };
        sources.put(card.fingerprint, record);
        return record;
      });
    },
    setActive(fingerprint: string, raw: unknown) {
      const request = z.strictObject({ active: z.boolean(), revision: z.number().int().positive(), acknowledge: z.literal(true) }).parse(raw);
      return store.transaction(() => {
        if (request.active) authorizeTrust();
        const source = requireSource(fingerprint);
        if (source.active === request.active) return source;
        if (source.revision !== request.revision) throw Error('SOURCE_STATE_CHANGED');
        const next = { ...source, active: request.active, revision: source.revision + 1 };
        sources.put(fingerprint, next);
        return next;
      });
    },
    snapshot(): ContentSourceSnapshot {
      return { sources: sources.all(), withdrawals: withdrawals.all().map(record => ({
        fingerprint: record.packet.sourceFingerprint, sourceName: requireSource(record.packet.sourceFingerprint).card.name,
        sequence: record.statement.sequence, receivedAt: record.receivedAt, entries: record.statement.entries,
      })) };
    },
    previewWithdrawal(raw: unknown, installed: InstalledPack[]): WithdrawalPreview {
      const file = withdrawalFileSchema.parse(raw), verified = verifyPacket(file.statement);
      if (verified.statement.kind !== 'withdrawals') throw Error('SOURCE_STATEMENT_INVALID');
      const changed = checkWithdrawal(verified.packet, verified.statement, withdrawals.get(verified.packet.sourceFingerprint));
      return { file, fingerprint: contentHash(file), sourceName: verified.source.card.name,
        statement: verified.statement, alreadyReceived: !changed,
        affectedKeys: installed.filter(item => verified.statement.entries.some(entry =>
          entry.packKey === item.key && entry.digest === item.digest)).map(item => item.key) };
    },
    importWithdrawal(raw: unknown) {
      const request = z.strictObject({ file: withdrawalFileSchema, fingerprint: z.string().length(64), acknowledge: z.literal(true) }).parse(raw);
      return store.transaction(() => {
        const verified = verifyPacket(request.file.statement);
        if (verified.statement.kind !== 'withdrawals') throw Error('SOURCE_STATEMENT_INVALID');
        if (contentHash(request.file) !== request.fingerprint) throw Error('SOURCE_PREVIEW_CHANGED');
        const changed = checkWithdrawal(verified.packet, verified.statement, withdrawals.get(verified.packet.sourceFingerprint));
        if (changed) withdrawals.put(verified.packet.sourceFingerprint, { packet: verified.packet,
          statement: verified.statement, receivedAt: new Date().toISOString() });
        return { sequence: verified.statement.sequence, reused: !changed };
      });
    },
    recordCollection(packet: SignedContentPacket) {
      const verified = verifyPacket(packet);
      if (verified.statement.kind !== 'collection' || !verified.source.active) throw Error('SOURCE_DISABLED');
      recordProof(packet, verified.statement.entries);
    },
    exportFacts() {
      const packets = [...proofs.all().map(item => item.packet), ...withdrawals.all().map(item => item.packet)];
      return [...new Map(packets.map(packet => [contentHash(packet), packet])).values()];
    },
    validateRestoreFacts(raw: unknown) { restorePlan(raw); },
    restoreFacts(raw: unknown, allowedVersions: { key: string; digest: string }[]) {
      const allowed = new Set(allowedVersions.map(item => `${item.key}/${item.digest}`));
      for (const verified of restorePlan(raw)) {
        if (verified.statement.kind === 'collection') {
          recordProof(verified.packet, verified.statement.entries.filter(entry => allowed.has(entryId(entry))));
        }
        else withdrawals.put(verified.packet.sourceFingerprint, { packet: verified.packet,
          statement: verified.statement, receivedAt: new Date().toISOString() });
      }
    },
  };
}
