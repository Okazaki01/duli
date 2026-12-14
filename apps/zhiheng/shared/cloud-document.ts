export type CloudDocumentAction = 'save' | 'adopt' | 'delete';
export type CloudWrite<Document> = { operationId: string; expectedRevision: number } &
  ({ kind: 'save'; document: Document } | { kind: 'delete' });
export type CloudState<Document> = { revision: number; deleted: boolean; updatedAt: string | null; document: Document | null };
export type CloudDocumentOverview<Document> = {
  state: CloudState<Document>; local: Document | null; localError?: string; origin: string; accountId: string; pending?: CloudWrite<Document>;
};
export type CloudDocumentPreview<Document> = {
  id: string; operationId: string; fingerprint: string; action: CloudDocumentAction; expiresAt: string;
  origin: string; accountId: string; cloudRevision: number; document: Document | null; local: Document | null; remote?: Document | null;
  metadata?: unknown;
};
