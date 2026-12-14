import type { SubjectId } from './contracts';

export type KnowledgeWorkspaceSettings = {
  name: string;
  home: 'personal' | 'published' | 'agent';
  libraryId: string;
};

export type KnowledgeWorkspace = KnowledgeWorkspaceSettings & { id: string };

export type KnowledgeWorkspaceState = {
  scope: string;
  identity: 'device' | 'account';
  viewerId?: string;
  revision: number;
  currentId: string;
  workspaces: KnowledgeWorkspace[];
};

export type KnowledgeClassroomSource = {
  id: string;
  documentId: string;
  fragmentId: string;
  title: string;
  text: string;
};

export type KnowledgeClassroomContext = {
  ownerScope: string;
  workspaceName: string;
  libraryId: string;
  query: string;
  subject: SubjectId | '';
  sources: KnowledgeClassroomSource[];
};

