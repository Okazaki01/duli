import { accountReadingDocumentSchema, accountReadingStateSchema, accountReadingWriteSchema } from '../../../../../packages/contracts/src/learning-reading';
import type { createStore } from '../../storage';
import type { accountService } from './index';
import type { cpaLearningService } from '../cpa-learning';
import type { ReadingPreview } from '../../../shared/reading-difference';
import { CloudDocumentError, cloudDocumentService } from './cloud-exchange';
import { syncHash } from './continuous-sync';

export function cloudReadingService(store: ReturnType<typeof createStore>, account: ReturnType<typeof accountService>, core: ReturnType<typeof cpaLearningService>) {
  const exchange = cloudDocumentService(store, account, {
    domain: 'reading', documentSchema: accountReadingDocumentSchema, stateSchema: accountReadingStateSchema, writeSchema: accountReadingWriteSchema,
    invalidLocalMessage: '阅读进度副本超过10000项或256KiB，请先核对本机记录。', invalidOverviewMessage: '当前阅读进度无法生成有界副本，请核对数量与记录格式。',
    maxTickets: 2, maxPreviewBytes: 4 * 1024 * 1024, includeRemote: true, adoptRequiresValidLocal: true,
  }, {
    snapshot: core.accountReadingSnapshot, document: snapshot => snapshot.document, describe: snapshot => snapshot.metadata,
    adopt: document => {
      try { return core.adoptAccountReading(document); }
      catch (error) {
        if ((error as Error).message === 'CORE_READING_SOURCE_MISMATCH') throw new CloudDocumentError('READING_SOURCE_MISMATCH', 409, '账号进度的目录版本、教材哈希或章节与本机不匹配，请核对来源后再采用。');
        if ((error as Error).message === 'CORE_READING_LOCAL_CONFLICT') throw new CloudDocumentError('READING_LOCAL_CONFLICT', 409, '目标位置存在不兼容的本机记录，整批采用已停止，请先核对该记录。');
        throw error;
      }
    },
  });
  return { ...exchange,
    syncSafety:()=>{const value=core.accountReadingSnapshot();return {signature:syncHash(value.metadata),facts:value.document.records.map(record=>record.id).sort()};},
    overview: async (expected?: string) => ({ ...await exchange.overview(expected), metadata: core.accountReadingSnapshot().metadata }),
    preview: async (input: unknown, expected?: string) => await exchange.preview(input, expected) as ReadingPreview,
  };
}
