import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import type { createStore } from '../../storage';
import { seal, unseal } from '../model-gateway/security';
import { contentPackSchema, type ContentPack } from '../../../shared/p2-contracts';
import { contentCollectionSchema, type ContentCollection } from '../../../shared/content-collections';
import { contentSourceCardSchema, signedCollectionSchema, withdrawalFileSchema, type ContentSourceCard, type SignedContentPacket } from '../../../shared/content-sources';
import {
  issuerCreateInputSchema, issuerCollectionInputSchema, issuerWithdrawalInputSchema, issuerUpdateInputSchema,
  signedUpdateSchema, type IssuedVersion, type IssuerView, type IssuerSnapshot, type IssuerCreatePreview,
  type IssuerCollectionPreview, type IssuerWithdrawalPreview, type IssuerUpdatePreview, type IssuerFile,
} from '../../../shared/content-issuer';
import { contentHash, contentSignatureDomain, type contentSourceService } from './content-sources';
import type { contentCollectionService } from './content-collections';
import type { signedCollectionService } from './signed-collections';
import type { contentUpdateService } from './content-updates';
import type { p2Service } from './index';
import type { contentWorkshopService } from '../content-workshop';
import { workshopContentPack } from '../content-workshop/learning-pack';

export type IssuerRecord = { id: string; card: ContentSourceCard; encryptedPrivateKey: string; createdAt: string; rightsStatement: string; issued: IssuedVersion[];
  issuanceState?:'active'|'transferred';handover?:{bundleId:string;createdAt:string;digest:string} };
export type CollectionRecord = { id: string; issuerId: string; header: Omit<ContentCollection, 'entries'>;
  versions: { key: string; digest: string }[]; statement: SignedContentPacket; createdAt: string };
export type Receipt = { kind: 'create' | 'collection' | 'withdrawal' | 'update'; requestHash: string; issuerId: string;
  recordId: string; file?: object; update?: { statement: SignedContentPacket; withdrawal: z.infer<typeof withdrawalFileSchema> } };
type Ports = {
  sources: ReturnType<typeof contentSourceService>;
  learning: ReturnType<typeof p2Service>;
  collections: ReturnType<typeof contentCollectionService>;
  signed: ReturnType<typeof signedCollectionService>;
  updates: ReturnType<typeof contentUpdateService>;
  workshop: Pick<ReturnType<typeof contentWorkshopService>, 'view' | 'state'>;
  authorize(): void;
};
const confirmation = { fingerprint: z.string().regex(/^[a-f0-9]{64}$/), operationId: z.string().uuid(), acknowledge: z.literal(true) };
const workshopBindingSchema = z.strictObject({ documentId: z.string().uuid(), revision: z.number().int().positive(),
  contentHash: z.string().length(64), sourcesDigest: z.string().length(64) });

export const issuerMessages: Record<string, string> = {
  ISSUER_NOT_FOUND: '未找到这个签发身份，请重新选择。',
  ISSUER_SCOPE_OCCUPIED: '所选资料已由其他来源管理，请选择本人制作或获准签发的资料。',
  ISSUER_SCOPE_DENIED: '所选资料不在这个签发身份的范围内。',
  ISSUER_SELECTION_DUPLICATE: '重复选择了同一资料，请重新选择。',
  ISSUER_PREVIEW_CHANGED: '资料、来源或签发记录已变化，请重新预览。',
  ISSUER_KEY_UNAVAILABLE: '无法解封本机签发密钥，请使用创建身份的原数据环境。',
  ISSUER_VERSION_CONFLICT: '这个版本已有不同内容的签发记录，请使用新版本号。',
  ISSUER_STATE_INVALID: '签发记录或撤回状态无法完整核对，请保留本机数据并检查。',
  ISSUER_ALREADY_WITHDRAWN: '所选版本已在累计撤回通知中，可以生成当前更新文件。',
  ISSUER_SEQUENCE_LIMIT: '撤回序号已达到可核对范围，请保留签发记录。',
  ISSUER_NOTICE_TOO_LARGE: '累计通知超过格式限制，请精简本次撤回原因。',
  ISSUER_LIMIT_REACHED: '本机已有100个签发身份，请核对现有身份。',
  ISSUER_TRANSFERRED:'此签发档案已交接停用。可重取原交接包和历史文件，请在恢复后的档案继续签发。',
};

export function contentIssuerService(store: ReturnType<typeof createStore>, vaultKey: Buffer, ports: Ports) {
  const issuers = store.scope<IssuerRecord>('learning.issuer_private');
  const records = store.scope<CollectionRecord>('learning.issuer_collections');
  const operations = store.scope<Receipt>('learning.issuer_operations');

  function requireIssuer(id: string) {
    const record = issuers.get(id);
    if (!record) throw Error('ISSUER_NOT_FOUND');
    return record;
  }
  function sourceFor(record: IssuerRecord) {
    const source = ports.sources.snapshot().sources.find(item => item.card.fingerprint === record.card.fingerprint);
    if (!source || contentHash(source.card) !== contentHash(record.card)) throw Error('ISSUER_STATE_INVALID');
    return source;
  }
  function noticeFor(record: IssuerRecord) {
    const file = ports.sources.currentWithdrawal(record.card.fingerprint);
    if (!file) throw Error('ISSUER_STATE_INVALID');
    const checked = ports.sources.verifyPacket(file.statement);
    if (checked.statement.kind !== 'withdrawals') throw Error('ISSUER_STATE_INVALID');
    return { file, statement: checked.statement };
  }
  function view(record: IssuerRecord): IssuerView {
    return { id: record.id, card: record.card, rightsStatement: record.rightsStatement, createdAt: record.createdAt,
      active: sourceFor(record).active, issued: record.issued, withdrawalSequence: noticeFor(record).statement.sequence,
      issuanceState:record.issuanceState??'active',handover:record.handover };
  }
  function duplicate(operationId: string, kind: Receipt['kind'], requestHash: string) {
    const previous = operations.get(operationId);
    if (previous && (previous.kind !== kind || previous.requestHash !== requestHash)) throw Error('IDEMPOTENCY_CONFLICT');
    return previous;
  }
  function privateKey(record: IssuerRecord) {
    if(record.issuanceState==='transferred')throw Error('ISSUER_TRANSFERRED');
    let der: Buffer | undefined;
    try {
      der = Buffer.from(unseal(record.encryptedPrivateKey, vaultKey, `DULI_ISSUER_V1/${record.id}`), 'base64');
      const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
      const publicDer = Buffer.from(createPublicKey(key).export({ format: 'der', type: 'spki' }));
      if (key.asymmetricKeyType !== 'ed25519' || publicDer.toString('base64url') !== record.card.publicKey) throw Error();
      return key;
    } catch { throw Error('ISSUER_KEY_UNAVAILABLE'); }
    finally { der?.fill(0); }
  }
  function packet(record: IssuerRecord, key: KeyObject, value: object): SignedContentPacket {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > 200000) throw Error('ISSUER_NOTICE_TOO_LARGE');
    return { sourceFingerprint: record.card.fingerprint, payloadBase64: bytes.toString('base64url'),
      signatureBase64: sign(null, Buffer.concat([Buffer.from(contentSignatureDomain), bytes]), key).toString('base64url') };
  }
  function file(value: object, filename: string, recordId: string, reused: boolean): IssuerFile {
    const contents = JSON.stringify(value, null, 2);
    if (Buffer.byteLength(contents) > 10 * 1024 * 1024) throw Error('COLLECTION_TOO_LARGE');
    return { filename, contents, recordId, reused };
  }
  function name(value: string) { return value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 70); }
  function makeCollection(title: string, preparedBy: string, values: ContentPack[]) {
    return contentCollectionSchema.parse({ format: 'DULI_LEARNING_COLLECTION', formatVersion: 1,
      id: randomUUID(), title, preparedBy, createdAt: new Date().toISOString(), entries: values.map(value => {
        const pack = contentPackSchema.parse(value);
        return { key: `${pack.id}@${pack.version}`, sha256: contentHash(pack), bytes: Buffer.byteLength(JSON.stringify(pack)), pack };
      }) });
  }
  function checkedCollection(issuerId: string, collection: ContentCollection, workshopBinding?: z.infer<typeof workshopBindingSchema>) {
    const issuer = requireIssuer(issuerId);
    if (!sourceFor(issuer).active) throw Error('SOURCE_DISABLED');
    if (collection.entries.some(entry => !issuer.card.packIds.includes(entry.pack.id))) throw Error('ISSUER_SCOPE_DENIED');
    for (const entry of collection.entries) {
      const previous = issuer.issued.find(item => item.packKey === entry.key);
      if (previous && previous.digest !== entry.sha256) throw Error('ISSUER_VERSION_CONFLICT');
    }
    const preview = ports.collections.previewImport(collection, issuer.card.fingerprint);
    return { issuer, preview, fingerprint: contentHash({ issuerId, collection, workshopBinding,
      sourceState: ports.sources.stateFingerprint(), issued: issuer.issued }) };
  }
  function reconstruct(record: CollectionRecord) {
    const installed = ports.learning.snapshot().packs;
    const collection = contentCollectionSchema.parse({ ...record.header, entries: record.versions.map(version => {
      const found = installed.find(item => item.key === version.key && item.digest === version.digest);
      if (!found) throw Error('ISSUER_STATE_INVALID');
      return { key: found.key, sha256: found.digest, bytes: Buffer.byteLength(JSON.stringify(found.pack)), pack: found.pack };
    }) });
    return signedCollectionSchema.parse({ format: 'DULI_SIGNED_COLLECTION', formatVersion: 1,
      statement: record.statement, collection });
  }
  function createPreview(raw: unknown): IssuerCreatePreview {
    const input = issuerCreateInputSchema.parse(raw);
    if (new Set(input.packIds).size !== input.packIds.length) throw Error('ISSUER_SELECTION_DUPLICATE');
    if (ports.sources.snapshot().sources.some(source => source.card.packIds.some(id => input.packIds.includes(id)))) throw Error('ISSUER_SCOPE_OCCUPIED');
    const affected = ports.learning.snapshot().packs.filter(item => input.packIds.includes(item.pack.id));
    return { input, affectedKeys: affected.map(item => item.key),
      fingerprint: contentHash({ input, sourceState: ports.sources.stateFingerprint(), affected: affected.map(item => [item.key, item.digest]) }) };
  }
  function withdrawalPreview(raw: unknown): IssuerWithdrawalPreview {
    const input = issuerWithdrawalInputSchema.parse(raw), issuer = requireIssuer(input.issuerId);
    if (new Set(input.packKeys).size !== input.packKeys.length) throw Error('ISSUER_SELECTION_DUPLICATE');
    const current = noticeFor(issuer);
    const additions = input.packKeys.map(key => {
      const issued = issuer.issued.find(item => item.packKey === key);
      if (!issued) throw Error('ISSUER_SCOPE_DENIED');
      return { packKey: issued.packKey, digest: issued.digest, reason: input.reason };
    }).filter(entry => !current.statement.entries.some(old => old.packKey === entry.packKey && old.digest === entry.digest));
    if (!additions.length) throw Error('ISSUER_ALREADY_WITHDRAWN');
    const sequence = current.statement.sequence + 1;
    if (!Number.isSafeInteger(sequence)) throw Error('ISSUER_SEQUENCE_LIMIT');
    return { input, sourceName: issuer.card.name, sequence, entries: [...current.statement.entries, ...additions],
      fingerprint: contentHash({ input, current: current.file, issued: issuer.issued }) };
  }
  function updatePreview(raw: unknown, updateId: string = randomUUID(), createdAt = new Date().toISOString()): IssuerUpdatePreview {
    const input = issuerUpdateInputSchema.parse(raw), issuer = requireIssuer(input.issuerId);
    const record = input.collectionRecordId ? records.get(input.collectionRecordId) : undefined;
    if (input.collectionRecordId && (!record || record.issuerId !== issuer.id)) throw Error('ISSUER_SCOPE_DENIED');
    const collection = record ? reconstruct(record) : null;
    if (collection) ports.signed.preview(collection);
    const withdrawal = noticeFor(issuer);
    return { input, updateId, createdAt, sourceName: issuer.card.name, collection,
      withdrawal: withdrawal.file, withdrawalSequence: withdrawal.statement.sequence,
      fingerprint: contentHash({ input, updateId, createdAt, collection, withdrawal: withdrawal.file, sourceState: ports.sources.stateFingerprint() }) };
  }

  return {
    createPreview, withdrawalPreview, updatePreview,
    recoveryKey(id:string){return privateKey(requireIssuer(id));},
    snapshot(): IssuerSnapshot {
      return { issuers: issuers.all().map(view), collections: records.all().map(record => ({
        id: record.id, issuerId: record.issuerId, title: record.header.title, createdAt: record.createdAt,
        packKeys: record.versions.map(item => item.key) })),
        workshops: ports.workshop.state().documents.map(document => ({ id: document.id,
          title: document.title, revision: document.revision, packId: 'workshop-' + document.id })) };
    },
    create(raw: unknown) {
      const request = z.strictObject({ input: issuerCreateInputSchema, ...confirmation }).parse(raw);
      return store.transaction(() => {
        ports.authorize();
        const requestHash = contentHash(request), previous = duplicate(request.operationId, 'create', requestHash);
        if (previous) return { ...view(requireIssuer(previous.issuerId)), reused: true };
        const preview = createPreview(request.input);
        if (preview.fingerprint !== request.fingerprint) throw Error('ISSUER_PREVIEW_CHANGED');
        if (issuers.all().length >= 100) throw Error('ISSUER_LIMIT_REACHED');
        const pair = generateKeyPairSync('ed25519'), id = randomUUID();
        const publicDer = Buffer.from(pair.publicKey.export({ type: 'spki', format: 'der' }));
        const privateDer = Buffer.from(pair.privateKey.export({ type: 'pkcs8', format: 'der' }));
        const card = contentSourceCardSchema.parse({ format: 'DULI_CONTENT_SOURCE', formatVersion: 1,
          name: request.input.name, publicKey: publicDer.toString('base64url'),
          fingerprint: createHash('sha256').update(publicDer).digest('hex'), packIds: request.input.packIds });
        let encryptedPrivateKey: string;
        try { encryptedPrivateKey = seal(privateDer.toString('base64'), vaultKey, `DULI_ISSUER_V1/${id}`); }
        finally { privateDer.fill(0); }
        const sourcePreview = ports.sources.previewCard(card, ports.learning.snapshot().packs);
        ports.sources.register({ card, fingerprint: sourcePreview.fingerprint, expectedFingerprint: card.fingerprint,
          acknowledge: true }, () => ports.learning.snapshot().packs);
        const record: IssuerRecord = { id, card, encryptedPrivateKey, rightsStatement: request.input.rightsStatement,
          createdAt: new Date().toISOString(), issued: [] };
        const initial = withdrawalFileSchema.parse({ format: 'DULI_CONTENT_WITHDRAWALS', formatVersion: 1,
          statement: packet(record, pair.privateKey, { kind: 'withdrawals', formatVersion: 1,
            sourceFingerprint: card.fingerprint, sequence: 1, issuedAt: record.createdAt, entries: [] }) });
        const checked = ports.sources.previewWithdrawal(initial, ports.learning.snapshot().packs);
        ports.sources.importWithdrawal({ file: initial, fingerprint: checked.fingerprint, acknowledge: true });
        issuers.put(id, record);
        operations.put(request.operationId, { kind: 'create', requestHash, issuerId: id, recordId: id });
        return { ...view(record), reused: false };
      });
    },
    collectionPreview(raw: unknown): IssuerCollectionPreview {
      const input = issuerCollectionInputSchema.parse(raw), issuer = requireIssuer(input.issuerId);
      let collection: ContentCollection;
      let workshopBinding: z.infer<typeof workshopBindingSchema> | undefined;
      if (input.mode === 'library') {
        const installed = ports.learning.snapshot().packs;
        const packs = input.packKeys.map(key => {
          const selected = installed.find(item => item.key === key);
          if (!selected) throw Error('CONTENT_NOT_FOUND');
          return selected.pack;
        });
        collection = makeCollection(input.title, issuer.card.name, packs);
      } else if (input.mode === 'workshop') {
        const document = ports.workshop.view(input.documentId).document;
        workshopBinding = { documentId: document.id, revision: document.revision,
          contentHash: document.contentHash, sourcesDigest: document.sourcesDigest };
        collection = makeCollection(document.content.title, issuer.card.name, [workshopContentPack(document, input.input)]);
      } else if ('format' in input.draft) collection = input.draft;
      else collection = makeCollection(input.draft.title, issuer.card.name, [input.draft]);
      const checked = checkedCollection(issuer.id, collection, workshopBinding);
      return { issuerId: issuer.id, collection: checked.preview.collection, sourceName: issuer.card.name,
        added: checked.preview.added, existing: checked.preview.existing, fingerprint: checked.fingerprint, workshopBinding };
    },
    signCollection(raw: unknown): IssuerFile {
      const request = z.strictObject({ issuerId: z.string().uuid(), collection: contentCollectionSchema,
        workshopBinding: workshopBindingSchema.optional(), ...confirmation }).parse(raw);
      return store.transaction(() => {
        ports.authorize();
        const checked = checkedCollection(request.issuerId, request.collection, request.workshopBinding);
        const requestHash = contentHash(request), previous = duplicate(request.operationId, 'collection', requestHash);
        if (previous) {
          const record = records.get(previous.recordId);
          if (!record) throw Error('ISSUER_STATE_INVALID');
          return file(reconstruct(record), `签名资料-${name(record.header.title)}.json`, record.id, true);
        }
        if (request.workshopBinding) {
          const document = ports.workshop.view(request.workshopBinding.documentId).document;
          if (document.revision !== request.workshopBinding.revision || document.contentHash !== request.workshopBinding.contentHash ||
              document.sourcesDigest !== request.workshopBinding.sourcesDigest) throw Error('WORKSHOP_CHANGED');
        }
        if (checked.fingerprint !== request.fingerprint) throw Error('ISSUER_PREVIEW_CHANGED');
        const issuedAt = new Date().toISOString(), issuer = checked.issuer;
        const statement = packet(issuer, privateKey(issuer), { kind: 'collection', formatVersion: 1,
          sourceFingerprint: issuer.card.fingerprint, issuedAt, collectionHash: contentHash(request.collection),
          entries: request.collection.entries.map(entry => ({ packKey: entry.key, digest: entry.sha256 })) });
        const signed = signedCollectionSchema.parse({ format: 'DULI_SIGNED_COLLECTION', formatVersion: 1,
          statement, collection: request.collection });
        ports.signed.importCollection({ file: signed, fingerprint: contentHash(signed), acknowledge: true });
        const { entries, ...header } = request.collection;
        const record: CollectionRecord = { id: randomUUID(), issuerId: issuer.id, header, statement, createdAt: issuedAt,
          versions: entries.map(entry => ({ key: entry.key, digest: entry.sha256 })) };
        const newVersions = entries.filter(entry => !issuer.issued.some(old => old.packKey === entry.key)).map(entry => ({
          packKey: entry.key, digest: entry.sha256, title: entry.pack.title, year: entry.pack.year, issuedAt }));
        issuers.put(issuer.id, { ...issuer, issued: [...issuer.issued, ...newVersions] });
        records.put(record.id, record);
        operations.put(request.operationId, { kind: 'collection', requestHash, issuerId: issuer.id, recordId: record.id });
        return file(signed, `签名资料-${name(header.title)}.json`, record.id, false);
      });
    },
    signWithdrawal(raw: unknown): IssuerFile {
      const request = z.strictObject({ input: issuerWithdrawalInputSchema, ...confirmation }).parse(raw);
      return store.transaction(() => {
        ports.authorize();
        const issuer = requireIssuer(request.input.issuerId), requestHash = contentHash(request);
        const previous = duplicate(request.operationId, 'withdrawal', requestHash);
        if (previous?.file) {
          const original = withdrawalFileSchema.parse(previous.file);
          const checked = ports.sources.verifyPacket(original.statement);
          if (checked.statement.kind !== 'withdrawals') throw Error('ISSUER_STATE_INVALID');
          const currentWithdrawalSequence = noticeFor(issuer).statement.sequence;
          return { ...file(original, `撤回通知-${issuer.card.fingerprint.slice(0, 12)}.json`, previous.recordId, true),
            currentWithdrawalSequence, historical: checked.statement.sequence < currentWithdrawalSequence };
        }
        const preview = withdrawalPreview(request.input);
        if (preview.fingerprint !== request.fingerprint) throw Error('ISSUER_PREVIEW_CHANGED');
        const notice = withdrawalFileSchema.parse({ format: 'DULI_CONTENT_WITHDRAWALS', formatVersion: 1,
          statement: packet(issuer, privateKey(issuer), { kind: 'withdrawals', formatVersion: 1,
            sourceFingerprint: issuer.card.fingerprint, sequence: preview.sequence,
            issuedAt: new Date().toISOString(), entries: preview.entries }) });
        const checked = ports.sources.previewWithdrawal(notice, ports.learning.snapshot().packs);
        ports.sources.importWithdrawal({ file: notice, fingerprint: checked.fingerprint, acknowledge: true });
        operations.put(request.operationId, { kind: 'withdrawal', requestHash, issuerId: issuer.id, recordId: request.operationId, file: notice });
        return file(notice, `撤回通知-${issuer.card.fingerprint.slice(0, 12)}.json`, request.operationId, false);
      });
    },
    signUpdate(raw: unknown): IssuerFile {
      const request = z.strictObject({ input: issuerUpdateInputSchema, updateId: z.string().uuid(), createdAt: z.string().datetime(), ...confirmation }).parse(raw);
      return store.transaction(() => {
        ports.authorize();
        const preview = updatePreview(request.input, request.updateId, request.createdAt);
        const issuer = requireIssuer(request.input.issuerId), requestHash = contentHash(request);
        const previous = duplicate(request.operationId, 'update', requestHash);
        if (previous?.update) {
          if (contentHash(previous.update.withdrawal) !== contentHash(preview.withdrawal)) throw Error('ISSUER_PREVIEW_CHANGED');
          const value = signedUpdateSchema.parse({ format: 'DULI_SIGNED_UPDATE', formatVersion: 1,
            collection: preview.collection, withdrawal: previous.update.withdrawal, statement: previous.update.statement });
          ports.updates.preview(value);
          return file(value, `签名更新-${name(issuer.card.name)}.json`, previous.recordId, true);
        }
        if (preview.fingerprint !== request.fingerprint) throw Error('ISSUER_PREVIEW_CHANGED');
        const value = signedUpdateSchema.parse({ format: 'DULI_SIGNED_UPDATE', formatVersion: 1,
          collection: preview.collection, withdrawal: preview.withdrawal,
          statement: packet(issuer, privateKey(issuer), { kind: 'update', formatVersion: 1,
            sourceFingerprint: issuer.card.fingerprint, updateId: preview.updateId, createdAt: preview.createdAt,
            collectionHash: preview.collection ? contentHash(preview.collection) : null,
            withdrawalHash: contentHash(preview.withdrawal), withdrawalSequence: preview.withdrawalSequence }) });
        ports.updates.preview(value);
        operations.put(request.operationId, { kind: 'update', requestHash, issuerId: issuer.id,
          recordId: preview.updateId, update: { statement: value.statement, withdrawal: value.withdrawal } });
        return file(value, `签名更新-${name(issuer.card.name)}.json`, preview.updateId, false);
      });
    },
  };
}
