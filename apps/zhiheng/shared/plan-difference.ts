import type { PlanTask } from '../../../packages/contracts/src/learning-plan';
import { subjects } from './contracts';

export type PlanChange = { before: PlanTask; after: PlanTask };
export type PlanDifference = {
  added: PlanTask[];
  changed: PlanChange[];
  removed: PlanTask[];
  completedRemoved: PlanTask[];
  completionChanged: PlanChange[];
  completedReopened: PlanChange[];
};

export function planSubjectLabel(subject: string): string {
  const known = subjects.find(item => item.id === subject);
  if (known) return known.name;
  if (subject === 'paper1') return '综合试卷一';
  if (subject === 'paper2') return '综合试卷二';
  if (subject === 'general') return '综合 / 通用';
  return subject || '未填写';
}

/** Compare stable task identities while preserving each side's visible fields. */
export function planDifference(before: readonly PlanTask[], after: readonly PlanTask[]): PlanDifference {
  const previous = new Map(before.map(task => [task.id, task]));
  const next = new Map(after.map(task => [task.id, task]));
  const added: PlanTask[] = [];
  const changed: PlanChange[] = [];
  const removed: PlanTask[] = [];

  for (const task of after) {
    const old = previous.get(task.id);
    if (!old) {
      added.push(task);
    } else if (old.title !== task.title || old.subject !== task.subject || old.minutes !== task.minutes ||
      old.dueDate !== task.dueDate || old.done !== task.done) {
      changed.push({ before: old, after: task });
    }
  }
  for (const task of before) {
    if (!next.has(task.id)) removed.push(task);
  }
  return {
    added, changed, removed,
    completedRemoved: removed.filter(task => task.done),
    completionChanged: changed.filter(item => item.before.done !== item.after.done),
    completedReopened: changed.filter(item => item.before.done && !item.after.done),
  };
}
