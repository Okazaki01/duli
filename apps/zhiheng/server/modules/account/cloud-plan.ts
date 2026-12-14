import { accountPlanDocumentSchema, accountPlanStateSchema, accountPlanWriteSchema, type AccountPlanDocument } from '../../../../../packages/contracts/src/learning-plan';
import type { createStore } from '../../storage';
import type { accountService } from './index';
import type { learningService } from '../learning';
import { cloudDocumentService } from './cloud-exchange';

export function cloudPlanService(store: ReturnType<typeof createStore>, account: ReturnType<typeof accountService>, learning: ReturnType<typeof learningService>) {
  return cloudDocumentService(store, account, {
    domain: 'plan', documentSchema: accountPlanDocumentSchema, stateSchema: accountPlanStateSchema, writeSchema: accountPlanWriteSchema,
    invalidLocalMessage: '本机计划超过一万项、8MiB或包含无效项目，请先整理后预览。',
    invalidOverviewMessage: '本机计划暂时无法生成完整副本，请核对数量、容量和项目格式。',
    maxTickets: 2, maxPreviewBytes: 32 * 1024 * 1024, includeRemote: true, adoptRequiresValidLocal: true,
  }, {
    snapshot: learning.accountPlanSnapshot,
    document: snapshot => ({ formatVersion: 1, systemId: 'CN_CPA', tasks: snapshot.tasks }),
    adopt: (document: AccountPlanDocument) => learning.adoptAccountPlan(document),
  });
}
