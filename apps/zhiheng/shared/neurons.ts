export type LearningMemoryEvent = {
  kind: 'harness' | 'classroom';
  ownerId: string;
  turnId: string;
  title: string;
  at: string;
  user: string;
  assistant: string;
  subject?: string;
  chapter?: string;
  project?: string;
  activity?: 'question' | 'answer' | 'lesson';
  question?: string;
};
export type LearningMemoryEvidence = {
  turnId: string;
  at: string;
  user: string;
  assistant: string;
  question?: string;
  activity?: LearningMemoryEvent['activity'];
  subject?: string;
  chapter?: string;
  highlights?: string[];
};
export type MemoryHit = {
  id: string;
  title: string;
  excerpt: string;
  subject: string;
  source: string;
  kind: 'harness' | 'classroom' | 'import';
  ownerId?: string;
  turnId?: string;
  chapter?: string;
  time?: string;
  // Present only when a particular source is read, not during search.
  question?: string;
  user?: string;
  assistant?: string;
  activity?: LearningMemoryEvent['activity'];
  highlights?: string[];
};
export type MemoryRecord = {
  id: string;
  title: string;
  body: string;
  library: string;
  project: string;
  subject: string;
  keywords: string[];
  time: string;
  source: string;
  conversationId?: string;
  classroomId?: string;
  chapter?: string;
  evidence?: LearningMemoryEvidence[];
};
export type NeuronNode = MemoryRecord & { kind: 'memory' | 'project' };
export type EdgeKind = 'reference' | 'shared' | 'project' | 'adjacent';
export type NeuronEdge = { source: string; target: string; kind: EdgeKind; why: string; weight: number };
export type NeuronGraph = {
  version: 1;
  nodes: NeuronNode[];
  edges: NeuronEdge[];
  stats: { memories: number; projects: number; isolated: number; isolatedRatio: number };
};
export const edgeNames: Record<EdgeKind,string> = {
  reference: '正文引用', shared: '共同关键词', project: '项目归属', adjacent: '时间相邻'
};
