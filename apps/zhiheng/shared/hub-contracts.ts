import type { SubjectId, Task } from './contracts';
export interface StudyLesson {
  id: string; subject: SubjectId; title: string; chapter: string; minutes: number;
  summary: string; points: string[]; example: string; pitfall: string; formula?: string;
  questionIds: string[]; relatedIds: string[]; syllabusYear: number;
  sourceLabel: string; sourceUrl: string; sourceLocator: string;
}
export interface LessonProgress {
  id: string; lessonId: string; completed: boolean; bookmarked: boolean;
  lastOpenedAt?: string; completedAt?: string; updatedAt: string;
}
export interface SubjectEvidence {
  subject: SubjectId; lessons: number; completed: number; uniqueQuestions: number;
  attempts: number; latestAccuracy: number | null; wrongQuestionIds: string[];
  evidenceLabel: string;
}
export interface StudyRecommendation {
  id: string; lessonId: string; title: string; reason: string;
  kind: 'review' | 'learn' | 'practice'; minutes: number;
}
export interface StudyHubSnapshot {
  lessons: StudyLesson[]; progress: LessonProgress[]; subjects: SubjectEvidence[];
  recommendations: StudyRecommendation[]; lastLessonId: string | null;
  completedLessons: number; totalLessons: number; stageAvailable: boolean;
  sourceNotice: string;
}
export interface PlanPreviewItem {
  key: string; title: string; subject: SubjectId; minutes: number; dueDate: string;
  lessonId: string; reason: string;
}
export interface PlanPreview { startDate: string; days: number; items: PlanPreviewItem[]; algorithmVersion: string; note: string; fingerprint?: string }
export interface HubBackup { version: 1; progress: LessonProgress[] }
