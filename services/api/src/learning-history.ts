import { accountHistoryStateSchema, accountHistoryWriteSchema, type AccountHistoryDocument } from '../../../packages/contracts/src/learning-history';
import { Database } from './database';
import { AccountDocument } from './account-document';
export class AccountLearningHistory extends AccountDocument<AccountHistoryDocument> {
  constructor(database: Database) { super(database, 'history', { state: accountHistoryStateSchema, write: accountHistoryWriteSchema }); }
}
