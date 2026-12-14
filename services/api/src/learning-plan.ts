import { accountPlanStateSchema, accountPlanWriteSchema, type AccountPlanDocument } from '../../../packages/contracts/src/learning-plan';
import { Database } from './database';
import { AccountDocument } from './account-document';
export class AccountLearningPlan extends AccountDocument<AccountPlanDocument> {
  constructor(database: Database) { super(database, 'plan', { state: accountPlanStateSchema, write: accountPlanWriteSchema }); }
}
