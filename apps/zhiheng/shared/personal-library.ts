export type PersonalLibrary = {
  id: string;
  name: string;
  documentCount: number;
};

export type PersonalLibraryDocument = {
  id: string;
  name: string;
  bytes: number;
  kind: 'txt' | 'markdown' | 'pdf' | 'docx';
  status: 'searchable' | 'original';
  indexState?: 'pending' | 'text' | 'semantic' | 'no-text' | 'failed';
  createdAt: string;
};

export type PersonalLibraryHit = {
  documentId: string;
  name: string;
  snippet: string;
  locator: string;
};

export const personalLibraryMaxFileBytes = 1024 * 1024 * 1024;
