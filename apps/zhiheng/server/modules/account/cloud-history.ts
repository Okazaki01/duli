import { accountHistoryDocumentSchema, accountHistoryStateSchema, accountHistoryWriteSchema } from '../../../../../packages/contracts/src/learning-history';
import type { createStore } from '../../storage';
import type { accountService } from './index';
import type { cpaLearningService } from '../cpa-learning';
import type { questionService } from '../questions';
import type { HistoryPreview } from '../../../shared/history-difference';
import { CloudDocumentError, cloudDocumentService } from './cloud-exchange';
import { syncHash } from './continuous-sync';
export function cloudHistoryService(store: ReturnType<typeof createStore>, account: ReturnType<typeof accountService>, core: ReturnType<typeof cpaLearningService>, legacy?:ReturnType<typeof questionService>) {
  const snapshot=()=>{const current=core.accountHistorySnapshot(),old=legacy?.historySnapshot();return {...current,document:{...current.document,...(old?{legacyAttempts:old.included}:{})},metadata:{...current.metadata,excluded:[...current.metadata.excluded,...(old?.excluded??[])],legacyNotice:'旧演示题未保存原题目版本，按当前演示题映射核对，独立于新题库记录。'}};};
  const exchange = cloudDocumentService(store, account, { domain: 'history', documentSchema: accountHistoryDocumentSchema, stateSchema: accountHistoryStateSchema, writeSchema: accountHistoryWriteSchema,
    invalidLocalMessage: '学习历史超过8MiB或包含无法核对的记录，请先检查。', invalidOverviewMessage: '当前学习历史无法生成有效副本，请检查容量和记录。',
    maxTickets: 2, maxPreviewBytes: 32 * 1024 * 1024, includeRemote: true, adoptRequiresValidLocal: true,
  }, { snapshot, document: snapshot => snapshot.document, describe: snapshot => snapshot.metadata,
    adopt: document => { try { return store.transaction(()=>{const result=core.adoptAccountHistory(document);legacy?.adoptHistory(document.legacyAttempts??[]);return result;}); } catch (error) {
      const code = (error as Error).message;
      if (code.startsWith('CORE_HISTORY_') || code === 'BACKUP_CONFLICT' || code === 'CORE_BACKUP_EXAM_CONFLICT') throw new CloudDocumentError(code, 409, '学习历史来源、记录关系或本机数据存在冲突，整批采用已停止。请保留两端记录并核对。');
      throw error;
    } },
  });
  return { ...exchange, syncSafety:()=>{const value=snapshot();return {signature:syncHash({contentVersion:value.document.contentVersion,gradingVersion:value.document.gradingVersion,questions:value.metadata.questions,excluded:value.metadata.excluded}),facts:[...value.document.attempts.map(item=>'attempt:'+item.id),...value.document.drafts.map(item=>'draft:'+item.id),...value.document.exams.map(item=>'exam:'+item.id),...value.document.operations.map(item=>'operation:'+item.id),...(value.document.legacyAttempts??[]).map(item=>'legacy:'+item.id)].sort()};},overview: async (expected?: string) => ({ ...await exchange.overview(expected), metadata: snapshot().metadata }),
    preview: async (input: unknown, expected?: string) => await exchange.preview(input, expected) as HistoryPreview };
}
