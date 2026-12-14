import { z } from "zod";
import { createHash } from 'node:crypto';
import { subjects, taskSchema, type Attempt, type Profile, type SubjectId, type Task } from "../../../shared/contracts.js";
import type { HubBackup, LessonProgress, PlanPreview, PlanPreviewItem, StudyHubSnapshot, StudyLesson, StudyRecommendation, SubjectEvidence } from "../../../shared/hub-contracts.js";
import type { createStore } from "../../storage.js";
import { questions } from "../catalog/index.js";
import { lessons } from "./lessons.js";
import type { LearningSetup } from '../../../shared/p2-contracts.js';

type Store = ReturnType<typeof createStore>;
type Ports = {
  profile(): Profile;
  tasks(): Task[];
  attempts(): Attempt[];
  addTask(input: unknown): Task;
  learningSetup?(): LearningSetup;
};
type Kind = StudyRecommendation["kind"];
type OperationReceipt = { startDate: string; days: number; taskIds: string[]; fingerprint?: string };
type ItemReceipt = { taskId: string };

const sourceNotice = "知识卡和配套题均为项目自编基础示例，未经 CPA 专业审核；官方大纲链接仅作科目结构参考，内容并非大纲原文，也不代表完整教材。";
const evidenceLabel = "仅统计已练自编演示题的每题最新一次作答，不代表 CPA 掌握度。";
const lessonById = new Map(lessons.map((lesson) => [lesson.id, lesson]));
const questionById = new Map(questions.map((question) => [question.id, question]));
const progressRecord = z.strictObject({
  id: z.string().min(1).max(80),
  lessonId: z.string().min(1).max(80),
  completed: z.boolean(),
  bookmarked: z.boolean(),
  lastOpenedAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime(),
});
const backupSchema = z.strictObject({ version: z.literal(1), progress: z.array(progressRecord).max(lessons.length) });
const updateSchema = z.strictObject({ completed: z.boolean().optional(), bookmarked: z.boolean().optional() })
  .refine((value) => value.completed !== undefined || value.bookmarked !== undefined, "请提供需要修改的进度。");
const planSchema = z.strictObject({ startDate: taskSchema.shape.dueDate, days: z.number().int().min(1).max(7) })
  .refine(({ startDate, days }) => {
    const date = new Date(startDate + "T00:00:00Z");
    if (Number.isNaN(date.valueOf())) return false;
    date.setUTCDate(date.getUTCDate() + days - 1);
    return /^\d{4}-\d{2}-\d{2}T/.test(date.toISOString());
  }, "计划结束日期超出支持范围。");
const applySchema = z.strictObject({ startDate: taskSchema.shape.dueDate, days: z.number().int().min(1).max(7), operationId: z.string().uuid(), fingerprint:z.string().length(64).optional() });

function addDays(value: string, offset: number): string {
  const date = new Date(value + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function copyLesson(lesson: StudyLesson): StudyLesson {
  return { ...lesson, points: [...lesson.points], questionIds: [...lesson.questionIds], relatedIds: [...lesson.relatedIds] };
}

export function studyHubService(store: Store, ports: Ports) {
  const progress = store.scope<LessonProgress>("study_hub.progress");
  const receipts = store.scope<OperationReceipt | ItemReceipt>("study_hub.plan_receipts");

  function requireStage() {
    if (ports.profile().stage !== "professional") throw new Error("STAGE_CONTENT_UNAVAILABLE");
  }

  function requireLesson(id: string): StudyLesson {
    const lesson = lessonById.get(id);
    if (!lesson) throw new Error("NOT_FOUND");
    return lesson;
  }

  function latestAttempts(): Map<string, Attempt> {
    const latest = new Map<string, Attempt>();
    for (const attempt of ports.attempts()) {
      if (!questionById.has(attempt.questionId)) continue;
      const previous = latest.get(attempt.questionId);
      const time = Date.parse(attempt.createdAt);
      if (!previous || (Number.isFinite(time) && (!Number.isFinite(Date.parse(previous.createdAt)) || time >= Date.parse(previous.createdAt)))) {
        latest.set(attempt.questionId, attempt);
      }
    }
    return latest;
  }

  function evidence(latest: Map<string, Attempt>, saved: LessonProgress[]): SubjectEvidence[] {
    const allAttempts = ports.attempts();
    const completed = new Set(saved.filter((item) => item.completed).map((item) => item.lessonId));
    return subjects.map(({ id }) => {
      const subjectLessons = lessons.filter((item) => item.subject === id);
      const ids = new Set(questions.filter((question) => question.subject === id).map((question) => question.id));
      const recent = [...latest.values()].filter((attempt) => ids.has(attempt.questionId));
      return {
        subject: id,
        lessons: subjectLessons.length,
        completed: subjectLessons.filter((item) => completed.has(item.id)).length,
        uniqueQuestions: recent.length,
        attempts: allAttempts.filter((attempt) => ids.has(attempt.questionId)).length,
        latestAccuracy: recent.length ? Math.round(recent.filter((attempt) => attempt.correct).length * 100 / recent.length) : null,
        wrongQuestionIds: recent.filter((attempt) => !attempt.correct).map((attempt) => attempt.questionId),
        evidenceLabel,
      };
    });
  }

  function recommendations(selected: SubjectId[], saved: LessonProgress[], latest: Map<string, Attempt>): StudyRecommendation[] {
    const selectedSet = new Set(selected);
    const completed = new Set(saved.filter((item) => item.completed).map((item) => item.lessonId));
    return lessons.filter((lesson) => selectedSet.has(lesson.subject)).map((lesson): StudyRecommendation => {
      const wrong = lesson.questionIds.some((id) => latest.get(id)?.correct === false);
      const kind: Kind = wrong ? "review" : completed.has(lesson.id) ? "practice" : "learn";
      return {
        id: `${kind}:${lesson.id}`,
        lessonId: lesson.id,
        title: lesson.title,
        reason: wrong ? "关联演示题最近一次答错，先回顾相关知识。" : kind === "learn" ? "这张基础卡尚未完成。" : "基础卡已完成，可用配套演示题巩固。",
        kind,
        minutes: lesson.minutes,
      };
    }).sort((a, b) => ({ review: 0, learn: 1, practice: 2 })[a.kind] - ({ review: 0, learn: 1, practice: 2 })[b.kind]);
  }

  function snapshot(): StudyHubSnapshot {
    if (ports.profile().stage !== "professional") {
      return {
        lessons: [], progress: [], subjects: subjects.map(({ id }) => ({
          subject: id, lessons: 0, completed: 0, uniqueQuestions: 0, attempts: 0,
          latestAccuracy: null, wrongQuestionIds: [], evidenceLabel,
        })),
        recommendations: [], lastLessonId: null, completedLessons: 0, totalLessons: 0,
        stageAvailable: false, sourceNotice,
      };
    }
    const saved = progress.all().filter((item) => lessonById.has(item.lessonId));
    const latest = latestAttempts();
    const last = saved.filter((item) => item.lastOpenedAt).sort((a, b) => Date.parse(b.lastOpenedAt!) - Date.parse(a.lastOpenedAt!))[0];
    return {
      lessons: lessons.map(copyLesson), progress: saved, subjects: evidence(latest, saved),
      recommendations: recommendations(ports.profile().subjects, saved, latest),
      lastLessonId: last?.lessonId ?? null,
      completedLessons: saved.filter((item) => item.completed).length,
      totalLessons: lessons.length, stageAvailable: true, sourceNotice,
    };
  }

  function makePreview(input: { startDate: string; days: number }): PlanPreview {
    requireStage();
    const { startDate, days } = planSchema.parse(input);
    const profile = ports.profile();
    const savedSetup = ports.learningSetup?.();
    const constraints = savedSetup?.completed ? savedSetup.value : undefined;
    const selected = [...new Set(profile.subjects)];
    const allTasks = ports.tasks();
    const saved = progress.all();
    const ranked = recommendations(selected, saved, latestAttempts());
    const items: PlanPreviewItem[] = [];
    for (let offset = 0; offset < days; offset++) {
      const dueDate = addDays(startDate, offset);
      const weekday = new Date(dueDate+'T00:00:00Z').getUTCDay();
      if(constraints && (constraints.unavailableWeekdays.includes(weekday) || (constraints.examDate && dueDate>constraints.examDate) || Number(dueDate.slice(0,4))>profile.targetYear))continue;
      const subject = selected[offset % selected.length];
      const budget=constraints ? (weekday===0||weekday===6 ? constraints.weekendMinutes : constraints.weekdayMinutes) : profile.dailyMinutes;
      let remaining = Math.max(0, budget - allTasks
        .filter((task) => task.dueDate === dueDate)
        .reduce((sum, task) => sum + (Number.isFinite(task.minutes) && task.minutes > 0 ? task.minutes : 0), 0));
      for (const recommendation of ranked) {
        const lesson = lessonById.get(recommendation.lessonId)!;
        if(constraints && lesson.syllabusYear!==profile.targetYear)continue;
        if (lesson.subject !== subject) continue;
        const key = `${dueDate}:${lesson.id}:${recommendation.kind}`;
        const previousItem=receipts.get(`item:${key}`) as ItemReceipt | undefined;
        if (previousItem && allTasks.some(task=>task.id===previousItem.taskId)) continue;
        const action = recommendation.kind === "review" ? "复习" : recommendation.kind === "learn" ? "学习" : "练习";
        const title = `${action} · ${lesson.title}`;
        // Backups preserve tasks even when the originating local receipt is absent.
        if (allTasks.some((task) => task.dueDate === dueDate && task.subject === subject && task.title === title)) continue;
        if (remaining <= 0) break;
        const minutes = Math.min(lesson.minutes, remaining);
        items.push({ key, title, subject, minutes, dueDate, lessonId: lesson.id, reason: recommendation.reason });
        remaining -= minutes;
      }
    }
    return { startDate, days, items, fingerprint:createHash('sha256').update(JSON.stringify({items,constraints})).digest('hex'), algorithmVersion: "study-hub-v1", note: constraints ? `沿用已确认建档的工作日/周末预算、不可用星期及自定考试日期，扣除当天已有待办；只安排目标${profile.targetYear}年度的旧版知识卡，缺内容时不跨年替代，可在学习档案预览自主复习计划。` : "按已选科目逐日轮转，优先回顾最近答错的演示题；每日预算已扣除当天全部已有任务（含已完成任务），不足整卡时只安排剩余时间。" };
  }

  return {
    snapshot,
    openLesson(id: string): LessonProgress {
      requireStage();
      requireLesson(id);
      const now = new Date().toISOString();
      const old = progress.get(id);
      const value: LessonProgress = { id, lessonId: id, completed: false, bookmarked: false, ...old, lastOpenedAt: now, updatedAt: now };
      progress.put(id, value);
      return value;
    },
    updateProgress(id: string, input: unknown): LessonProgress {
      requireStage();
      requireLesson(id);
      const changes = updateSchema.parse(input);
      const old = progress.get(id);
      const now = new Date().toISOString();
      const value: LessonProgress = {
        id, lessonId: id, completed: false, bookmarked: false, ...old, ...changes,
        completedAt: changes.completed === false ? undefined : changes.completed === true ? old?.completedAt ?? now : old?.completedAt,
        updatedAt: now,
      };
      progress.put(id, value);
      return value;
    },
    previewPlan(input: unknown): PlanPreview {
      requireStage();
      return makePreview(planSchema.parse(input));
    },
    applyPlan(input: unknown): { added: number; reused: boolean; taskIds: string[] } {
      requireStage();
      const { startDate, days, operationId, fingerprint } = applySchema.parse(input);
      planSchema.parse({ startDate, days });
      return store.transaction(() => {
        const existing = receipts.get(`operation:${operationId}`) as OperationReceipt | undefined;
        if (existing) {
          if (existing.startDate !== startDate || existing.days !== days || existing.fingerprint !== fingerprint) throw new Error("IDEMPOTENCY_CONFLICT");
          return { added: existing.taskIds.length, reused: true, taskIds: [...existing.taskIds] };
        }
        const preview = makePreview({ startDate, days });
        if(fingerprint && fingerprint!==preview.fingerprint)throw new Error('PLAN_CHANGED');
        const taskIds: string[] = [];
        for (const item of preview.items) {
          const task = ports.addTask({ title: item.title, subject: item.subject, minutes: item.minutes, dueDate: item.dueDate });
          taskIds.push(task.id);
          receipts.put(`item:${item.key}`, { taskId: task.id });
        }
        receipts.put(`operation:${operationId}`, { startDate, days, taskIds, fingerprint });
        return { added: taskIds.length, reused: false, taskIds };
      });
    },
    exportProgress(): HubBackup {
      return { version: 1, progress: progress.all().filter((item) => lessonById.has(item.lessonId)) };
    },
    validateImport(input: unknown): HubBackup {
      const value = backupSchema.parse(input);
      const seen = new Set<string>();
      for (const item of value.progress) {
        if (!lessonById.has(item.lessonId) || item.id !== item.lessonId) throw new Error("BACKUP_CONFLICT");
        if (seen.has(item.lessonId)) throw new Error("BACKUP_DUPLICATE_RECORD");
        seen.add(item.lessonId);
      }
      return value;
    },
    restoreProgress(valid: HubBackup): void {
      for (const item of valid.progress) if (!progress.get(item.lessonId)) progress.put(item.lessonId, item);
    },
  };
}
