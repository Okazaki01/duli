import { z } from 'zod';
import { signedCollectionSchema, type SignedCollectionPreview } from '../../../shared/content-sources';
import type { createStore } from '../../storage';
import { contentHash, type contentSourceService } from './content-sources';
import type { contentCollectionService } from './content-collections';

export function signedCollectionService(store: ReturnType<typeof createStore>,
  sources: ReturnType<typeof contentSourceService>, collections: ReturnType<typeof contentCollectionService>) {
  function preview(raw: unknown): SignedCollectionPreview {
    const file = signedCollectionSchema.parse(raw);
    const verified = sources.verifyPacket(file.statement);
    if (verified.statement.kind !== 'collection') throw Error('SOURCE_STATEMENT_INVALID');
    if (!verified.source.active) throw Error('SOURCE_DISABLED');
    const entries = file.collection.entries.map(entry => ({ packKey: entry.key, digest: entry.sha256 }));
    if (verified.statement.collectionHash !== contentHash(file.collection) ||
        contentHash(verified.statement.entries) !== contentHash(entries)) throw Error('SOURCE_SIGNATURE_INVALID');
    const checked = collections.previewImport(file.collection, file.statement.sourceFingerprint);
    return { file, fingerprint: contentHash(file), sourceName: verified.source.card.name,
      added: checked.added, existing: checked.existing };
  }
  return {
    preview,
    importCollection(raw: unknown) {
      const request = z.strictObject({ file: signedCollectionSchema, fingerprint: z.string().length(64), acknowledge: z.literal(true) }).parse(raw);
      return store.transaction(() => {
        const checked = preview(request.file);
        if (checked.fingerprint !== request.fingerprint) throw Error('SOURCE_PREVIEW_CHANGED');
        const result = collections.importCollection({ collection: checked.file.collection,
          fingerprint: contentHash(checked.file.collection), acknowledge: true }, checked.file.statement.sourceFingerprint);
        sources.recordCollection(checked.file.statement);
        return result;
      });
    },
  };
}
