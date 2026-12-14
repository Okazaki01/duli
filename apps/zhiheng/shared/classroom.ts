import type {MemoryHit} from './neurons';
import type {RetrievalEvidence} from './ai-contracts';
import type {KnowledgeClassroomContext} from './knowledge-workspaces';

export type ClassroomMessage = {role:'user'|'assistant'; text:string; memoryAt?:string; completedAt?:string; memories?:MemoryHit[]; sentText?:string; citations?:{evidenceIds:string[];unmatched:boolean}; kind?:'lesson'|'answer'|'question'};
export type ClassroomCourse = {bookId:string;bookTitle:string;chapterId:string;chapterTitle:string;subject:string;year:number;startPage:number;endPage:number;goals:string[];phase:'ready'|'explaining'|'awaiting-answer'|'reviewing'|'unknown'};
export type ClassroomLesson = {
  id:string; title:string; createdAt:string; updatedAt:string;
  sessionId:string|null; turnId:string|null; lastSeq:number;
  status:'draft'|'running'|'completed'|'failed'|'unknown';
  course?:ClassroomCourse; instructor?:{id:string;revision:number;name:string};providerId?:string;
  /** Preserved for owner-scoped, read-only access to previously saved courses. */
  knowledge?:KnowledgeClassroomContext;
  messages:ClassroomMessage[]; evidence:RetrievalEvidence[]; error?:string;
};
export type ClassroomPreview = {
  memories?:MemoryHit[];
  id:string; lessonId:string; question:string; prompt:string;
  teacherName:string; providerName:string; providerModel:string;
  evidence:RetrievalEvidence[]; history:ClassroomMessage[];
};
export type ClassroomStatus = {available:boolean; running:boolean; message:string; version:string; setupCommand?:string};
