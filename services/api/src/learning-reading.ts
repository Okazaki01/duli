import { accountReadingStateSchema, accountReadingWriteSchema, type AccountReadingDocument } from '../../../packages/contracts/src/learning-reading';
import { Database } from './database';
import { AccountDocument } from './account-document';
export class AccountLearningReading extends AccountDocument<AccountReadingDocument> {
  constructor(database: Database) { super(database, 'reading', { state: accountReadingStateSchema, write: accountReadingWriteSchema }); }
}
