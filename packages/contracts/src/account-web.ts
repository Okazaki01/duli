import type { AccountProfileDocument } from './learning-profile';
import type { AccountPlanDocument } from './learning-plan';
import type { AccountReadingDocument } from './learning-reading';
import type { AccountHistoryDocument } from './learning-history';
import type{AccountExamPublication,AccountExamState}from './account-exams';

export type AccountWebDocumentState<T> = { revision: number; deleted: boolean; document: T | null; updatedAt: string | null };
export type AccountWebDocuments = {
  profile: AccountWebDocumentState<AccountProfileDocument>;
  plan: AccountWebDocumentState<AccountPlanDocument>;
  reading: AccountWebDocumentState<AccountReadingDocument>;
  history: AccountWebDocumentState<AccountHistoryDocument>;
  entityVersions?:{history:Record<string,number>;reading:Record<string,number>};
};
export type AccountWebDomain = 'profile'|'plan'|'reading'|'history';
export type AccountWebDomainRequest = { path: string; method: string; body: unknown };
export type AccountWebMutation = { domain: AccountWebDomain; document: AccountProfileDocument | AccountPlanDocument | AccountReadingDocument | AccountHistoryDocument; result: unknown; relatedPlan?: AccountPlanDocument };
export type AccountWebLearningSnapshot = {
  runtime: { mode: 'account-web'; appVersion: string };
  accountWeb: { versions: Record<AccountWebDomain, number>; deleted: Record<AccountWebDomain, boolean> };
  profile: unknown; tasks: unknown[]; questions: unknown[]; attempts: unknown[];
  learningCore: unknown; p2: unknown; notes: unknown[]; providers: unknown[]; modelRuns: unknown[];
};
export type AccountWebBusinessError = Error & { code: string };
/** Exports of the separately built, trusted learning-domain.cjs artifact. */
export type AccountWebDomainModule = {
  accountWebSnapshot(documents: AccountWebDocuments): AccountWebLearningSnapshot;
  accountWebDomainFor(path: string, method: string): AccountWebDomain;
  accountWebMutate(documents: AccountWebDocuments, request: AccountWebDomainRequest): AccountWebMutation;
  accountWebPreview(documents: AccountWebDocuments, request: AccountWebDomainRequest): unknown;
  accountWebNormalizeExamAnswers(publication:AccountExamPublication,answers:AccountExamState['document']['answers']):AccountExamState['document']['answers'];
  accountWebMaterializeExam(history:AccountWebDocumentState<AccountHistoryDocument>,state:AccountExamState):AccountHistoryDocument;
  isAccountWebDomainError(error: unknown): error is AccountWebBusinessError;
};
export type AccountWebDomainFactory = () => AccountWebDomainModule;
