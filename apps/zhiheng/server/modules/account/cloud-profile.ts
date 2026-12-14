import { accountProfileDocumentSchema, accountProfileStateSchema, accountProfileWriteSchema, type AccountProfileDocument } from '../../../../../packages/contracts/src/learning-profile';
import type { createStore } from '../../storage.js';
import type { accountService } from './index.js';
import { cloudDocumentService } from './cloud-exchange.js';
export { CloudDocumentError as CloudProfileError } from './cloud-exchange.js';

export function cloudProfileService(store: ReturnType<typeof createStore>, account: ReturnType<typeof accountService>, ports: {
  snapshot(): { profile: unknown; setup: { revision: number; completed: boolean; updatedAt: string; value?: unknown } };
  adopt(document: AccountProfileDocument): { revision: number };
}) {
  return cloudDocumentService(store, account, {
    domain: 'profile', documentSchema: accountProfileDocumentSchema, stateSchema: accountProfileStateSchema, writeSchema: accountProfileWriteSchema, includeRemote: true,
    invalidLocalMessage: '本机档案与建档配置不一致，请先核对学习档案。',
    invalidOverviewMessage: '本机档案与建档配置不一致，请先核对；仍可预览账号档案。',
  }, {
    ...ports,
    document: snapshot => ({ formatVersion: 1, profile: snapshot.profile, setup: { completed: snapshot.setup.completed,
      ...(snapshot.setup.completed ? { value: snapshot.setup.value } : {}) } }),
  });
}
