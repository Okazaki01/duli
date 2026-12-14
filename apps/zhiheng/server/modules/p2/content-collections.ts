import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contentPackSchema } from '../../../shared/p2-contracts';
import {
  collectionMaxBytes, collectionMaxEntries, contentCollectionSchema,
  type CollectionFile, type CollectionImportResult, type CollectionPreview,
} from '../../../shared/content-collections';
import type { createStore } from '../../storage';
import type { p2Service } from './index';

type Learning = Pick<ReturnType<typeof p2Service>, 'snapshot' | 'previewImport' | 'importPack' | 'assertContentUse'>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const confirmationSchema = z.strictObject({
  collection: contentCollectionSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledge: z.literal(true),
});

export const collectionMessages: Record<string, string> = {
  COLLECTION_TOO_LARGE: '资料集超过 8 MB，请减少所选学习包。',
  COLLECTION_DUPLICATE_ENTRY: '资料集包含重复的学习包版本，请核对文件。',
  COLLECTION_CHECKSUM_MISMATCH: '资料集的清单、内容大小或校验值与实际内容不一致，请重新获取完整文件。',
  COLLECTION_PREVIEW_CHANGED: '资料集内容与预览不一致，请重新预览。',
  COLLECTION_RESULT_MISSING: '已导入资料集的部分版本无法核对，请检查本机资料。',
};

export function contentCollectionService(store: ReturnType<typeof createStore>, learning: Learning) {
  const receipts = store.scope<Omit<CollectionImportResult, 'reused'>>('learning.collection_imports');

  function prepare(raw: unknown, verifiedSourceId?: string): CollectionPreview {
    const collection = contentCollectionSchema.parse(raw);
    if (Buffer.byteLength(JSON.stringify(collection, null, 2), 'utf8') > collectionMaxBytes) {
      throw Error('COLLECTION_TOO_LARGE');
    }
    const keys = collection.entries.map(entry => entry.key);
    if (new Set(keys).size !== keys.length) throw Error('COLLECTION_DUPLICATE_ENTRY');
    const snapshot = learning.snapshot();
    const entries = collection.entries.map(entry => {
      const key = `${entry.pack.id}@${entry.pack.version}`;
      const bytes = Buffer.byteLength(JSON.stringify(entry.pack), 'utf8');
      if (entry.key !== key || entry.sha256 !== hash(entry.pack) || entry.bytes !== bytes) {
        throw Error('COLLECTION_CHECKSUM_MISMATCH');
      }
      const checked = learning.previewImport(entry.pack, verifiedSourceId);
      return { key, existing: checked.existing,
        otherVersionKeys: snapshot.packs.filter(installed => installed.pack.id === entry.pack.id && installed.key !== key)
          .map(installed => installed.key) };
    });
    const added = entries.filter(entry => !entry.existing).length;
    if (snapshot.packs.length + added > 100) throw Error('CONTENT_LIMIT_REACHED');
    return { collection, fingerprint: hash(collection), entries, added, existing: entries.length - added };
  }

  function confirmed(raw: unknown, verifiedSourceId?: string) {
    const request = confirmationSchema.parse(raw);
    const preview = prepare(request.collection, verifiedSourceId);
    if (preview.fingerprint !== request.fingerprint) throw Error('COLLECTION_PREVIEW_CHANGED');
    return preview;
  }

  return {
    previewImport: prepare,
    previewExport(raw: unknown): CollectionPreview {
      const input = z.strictObject({ title: z.string().trim().min(1).max(120),
        preparedBy: z.string().trim().min(1).max(120),
        packKeys: z.array(z.string().min(1).max(161)).min(1).max(collectionMaxEntries) }).parse(raw);
      if (new Set(input.packKeys).size !== input.packKeys.length) throw Error('COLLECTION_DUPLICATE_ENTRY');
      const installed = learning.snapshot().packs;
      const entries = input.packKeys.map(key => {
        const selected = installed.find(pack => pack.key === key);
        if (!selected) throw Error('CONTENT_NOT_FOUND');
        learning.assertContentUse(key);
        const pack = contentPackSchema.parse(selected.pack);
        return { key, pack, sha256: hash(pack), bytes: Buffer.byteLength(JSON.stringify(pack), 'utf8') };
      });
      return prepare({ format: 'DULI_LEARNING_COLLECTION', formatVersion: 1,
        id: randomUUID(), title: input.title, preparedBy: input.preparedBy,
        createdAt: new Date().toISOString(), entries });
    },
    exportCollection(raw: unknown): CollectionFile {
      const preview = confirmed(raw);
      preview.entries.forEach(entry => learning.assertContentUse(entry.key));
      if (preview.added !== 0) throw Error('CONTENT_NOT_FOUND');
      const title = preview.collection.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 70);
      return { filename: `学习资料集-${title}.json`,
        contents: JSON.stringify(preview.collection, null, 2), fingerprint: preview.fingerprint };
    },
    importCollection(raw: unknown, verifiedSourceId?: string): CollectionImportResult {
      return store.transaction(() => {
        const preview = confirmed(raw, verifiedSourceId);
        const previous = receipts.get(preview.fingerprint);
        if (previous) {
          if (preview.added !== 0) throw Error('COLLECTION_RESULT_MISSING');
          return { ...previous, reused: true };
        }
        for (const entry of preview.collection.entries) {
          learning.importPack({ pack: entry.pack, digest: entry.sha256, acknowledge: true }, verifiedSourceId);
        }
        const result = { keys: preview.entries.map(entry => entry.key), added: preview.added, existing: preview.existing };
        receipts.put(preview.fingerprint, result);
        return { ...result, reused: false };
      });
    },
  };
}
