import { accountProfileStateSchema, accountProfileWriteSchema, type AccountProfileDocument } from '../../../packages/contracts/src/learning-profile';
import { Database } from './database';
import { AccountDocument } from './account-document';
export class AccountLearningProfile extends AccountDocument<AccountProfileDocument> {
  constructor(database: Database) { super(database, 'profile', { state: accountProfileStateSchema, write: accountProfileWriteSchema }); }
}
