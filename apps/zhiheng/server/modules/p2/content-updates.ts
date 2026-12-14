import { z } from 'zod';
import { signedUpdateSchema, updateStatementSchema, type UpdatePreview } from '../../../shared/content-issuer';
import type { createStore } from '../../storage';
import { contentHash, verifySourcePacket, type contentSourceService } from './content-sources';
import type { signedCollectionService } from './signed-collections';
import type { p2Service } from './index';

export const updateMessages: Record<string, string> = {
  CONTENT_UPDATE_INVALID: '更新文件的签名或组成不一致，请重新取得完整文件。',
  CONTENT_UPDATE_CONFLICT: '此更新同时提供并撤回了同一版本，请来源方重新生成更新。',
  CONTENT_UPDATE_PREVIEW_CHANGED: '来源或撤回状态已变化，请重新预览更新。',
};

export function contentUpdateService(store: ReturnType<typeof createStore>, sources: ReturnType<typeof contentSourceService>,
  signed: ReturnType<typeof signedCollectionService>, learning: ReturnType<typeof p2Service>) {
  const receipts = store.scope<{ keys: string[]; added: number; existing: number; withdrawalSequence: number }>('learning.content_updates');

  function preview(raw: unknown): UpdatePreview {
    const file = signedUpdateSchema.parse(raw);
    const source = sources.snapshot().sources.find(item => item.card.fingerprint === file.statement.sourceFingerprint);
    if (!source) throw Error('SOURCE_UNKNOWN');
    const statement = updateStatementSchema.parse(verifySourcePacket(file.statement, source.card).value);
    if (statement.sourceFingerprint !== source.card.fingerprint ||
        statement.collectionHash !== (file.collection ? contentHash(file.collection) : null) ||
        statement.withdrawalHash !== contentHash(file.withdrawal) ||
        file.withdrawal.statement.sourceFingerprint !== source.card.fingerprint ||
        (file.collection && file.collection.statement.sourceFingerprint !== source.card.fingerprint)) throw Error('CONTENT_UPDATE_INVALID');
    const withdrawal = sources.previewWithdrawal(file.withdrawal, learning.snapshot().packs);
    if (withdrawal.statement.sequence !== statement.withdrawalSequence) throw Error('CONTENT_UPDATE_INVALID');
    const checked = file.collection && signed.preview(file.collection);
    if (file.collection?.collection.entries.some(entry => withdrawal.statement.entries.some(item =>
      item.packKey === entry.key && item.digest === entry.sha256))) throw Error('CONTENT_UPDATE_CONFLICT');
    return { file, sourceName: source.card.name, added: checked ? checked.added : 0, existing: checked ? checked.existing : 0,
      withdrawalSequence: withdrawal.statement.sequence, affectedKeys: withdrawal.affectedKeys,
      fingerprint: contentHash({ file, sourceState: sources.stateFingerprint() }) };
  }

  return {
    preview,
    importUpdate(raw: unknown) {
      const request = z.strictObject({ file: signedUpdateSchema, fingerprint: z.string().length(64), acknowledge: z.literal(true) }).parse(raw);
      return store.transaction(() => {
        const checked = preview(request.file), id = contentHash(checked.file);
        const previous = receipts.get(id);
        if (previous) return { ...previous, reused: true };
        if (checked.fingerprint !== request.fingerprint) throw Error('CONTENT_UPDATE_PREVIEW_CHANGED');
        const withdrawal = sources.previewWithdrawal(checked.file.withdrawal, learning.snapshot().packs);
        sources.importWithdrawal({ file: checked.file.withdrawal, fingerprint: withdrawal.fingerprint, acknowledge: true });
        const adopted = checked.file.collection ? signed.importCollection({ file: checked.file.collection,
          fingerprint: contentHash(checked.file.collection), acknowledge: true }) : { keys: [], added: 0, existing: 0 };
        const result = { keys: adopted.keys, added: adopted.added, existing: adopted.existing,
          withdrawalSequence: checked.withdrawalSequence };
        receipts.put(id, result);
        return { ...result, reused: false };
      });
    },
  };
}
