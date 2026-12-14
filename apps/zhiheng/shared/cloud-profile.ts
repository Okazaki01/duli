import type { AccountProfileDocument } from '../../../packages/contracts/src/learning-profile';
import type { CloudDocumentAction, CloudDocumentOverview, CloudDocumentPreview } from './cloud-document';
export type CloudProfileAction = CloudDocumentAction;
export type CloudProfileOverview = CloudDocumentOverview<AccountProfileDocument>;
export type CloudProfilePreview = CloudDocumentPreview<AccountProfileDocument>;
