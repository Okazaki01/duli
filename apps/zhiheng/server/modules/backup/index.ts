import { z } from "zod";
import { createHash } from 'node:crypto';
import {
  profileSchema,
  taskSchema,
  noteSchema,
  type Attempt,
  type Task,
  type Note,
  type Profile,
} from "../../../shared/contracts.js";
import { getQuestion } from "../catalog/index.js";
import type { HubBackup } from '../../../shared/hub-contracts.js';
import type { P2Backup } from '../p2/index.js';
import type { CoreBackup } from '../cpa-learning/index';
const attemptRecord = z.object({
  id: z.string().uuid(),
  questionId: z.string().max(80),
  choice: z.number().int().min(0).max(3),
  correct: z.boolean(),
  createdAt: z.string().datetime(),
  idempotencyKey: z.string().uuid(),
});
const backupSchema = z.object({
  coreData: z.unknown().optional(),
  p2Data: z.unknown().optional(),
  studyProgress: z.unknown().optional(),
  formatVersion: z.union([z.literal(1),z.literal(2),z.literal(3),z.literal(4)]),
  profile: profileSchema,
  attempts: z.array(attemptRecord).max(100000),
  tasks: z
    .array(taskSchema.extend({ id: z.string().uuid(), done: z.boolean() }))
    .max(10000),
  notes: z
    .array(
      noteSchema.extend({
        id: z.string().uuid(),
        updatedAt: z.string().datetime(),
        revision: z.number().int().positive().optional(),
      }),
    )
    .max(10000),
}).superRefine((value,ctx)=>{if(value.formatVersion>=2 && value.p2Data===undefined)ctx.addIssue({code:'custom',message:'学习备份缺少P2数据区'});if(value.formatVersion>=3&&value.coreData===undefined)ctx.addIssue({code:'custom',message:'v3学习备份缺少领域记录'});});
type Ports = {
  questions: { all(): Attempt[]; restore(items: Attempt[]): void };
  learning: {
    profile?(): Profile;
    tasks(): Task[];
    saveProfile(input: Profile): unknown;
    restoreTasks(items: Task[]): void;
  };
  knowledge: { all(): Note[]; restore(items: Note[]): void; has?(id: string): boolean };
  studyHub?: { validateImport(input:unknown):HubBackup; restoreProgress(input:HubBackup):void };
  p2?: { validateImport(input:unknown):P2Backup; restoreData(input:P2Backup):void; keepCurrentProfileOnRestore():boolean; exportData():P2Backup };
  core?: {validateImport(input:unknown):CoreBackup;restoreData(input:CoreBackup):void;exportData():CoreBackup};
  transaction<T>(operation: () => T): T;
};
export function backupService(ports: Ports) {
  function prepare(input: unknown) {
    const value = backupSchema.parse(input);
    const coreData=value.coreData===undefined?undefined:ports.core?.validateImport(value.coreData);
    const p2Data=value.p2Data===undefined?undefined:ports.p2?.validateImport(value.p2Data);
    const keepProfile=ports.p2?.keepCurrentProfileOnRestore()??false;
    const studyProgress=value.studyProgress===undefined?undefined:ports.studyHub?.validateImport(value.studyProgress);
    for (const [list, key] of [
      [value.attempts, "id"],
      [value.attempts, "idempotencyKey"],
      [value.tasks, "id"],
      [value.notes, "id"],
    ] as const) {
      const ids = list.map(
        (item) => (item as unknown as Record<string, string>)[key],
      );
      if (new Set(ids).size !== ids.length)
        throw new Error("BACKUP_DUPLICATE_RECORD");
    }
    const existing = ports.questions.all();
    for (const item of value.attempts) {
      getQuestion(item.questionId);
      const sameKey = existing.find(
        (a) => a.idempotencyKey === item.idempotencyKey,
      );
      if (
        sameKey &&
        (sameKey.questionId !== item.questionId ||
          sameKey.choice !== item.choice)
      )
        throw new Error("BACKUP_CONFLICT");
      const sameId = existing.find((a) => a.id === item.id);
      if (sameId && sameId.idempotencyKey !== item.idempotencyKey)
        throw new Error("BACKUP_CONFLICT");
    }
    const attemptKeys = new Set(existing.map((a) => a.idempotencyKey));
    const taskIds = new Set(ports.learning.tasks().map((t) => t.id));
    const noteIds = new Set(ports.knowledge.all().map((n) => n.id));
    const added = {
      attempts: value.attempts.filter((a) => !attemptKeys.has(a.idempotencyKey))
        .length,
      tasks: value.tasks.filter((t) => !taskIds.has(t.id)).length,
      notes: value.notes.filter((n) => !(ports.knowledge.has?.(n.id) ?? noteIds.has(n.id))).length,
    };
    const existingCore=ports.core?.exportData();
    const coreAdded=coreData?Object.fromEntries((['drafts','attempts','reading','exams'] as const).map(kind=>{const oldIds=new Set(existingCore?.[kind].map(i=>i.id)??[]);return [kind,coreData[kind].filter(i=>!oldIds.has(i.id)).length];})):undefined;
    const fingerprint=createHash('sha256').update(JSON.stringify({input:value,attempts:existing,tasks:ports.learning.tasks(),notes:ports.knowledge.all(),profile:ports.learning.profile?.(),p2:ports.p2?.exportData(),core:ports.core?.exportData()})).digest('hex');
    return {
      value,
      studyProgress,
      p2Data,
      coreData,
      keepProfile,
      summary: {
        fingerprint,
        added,
        existingKept:
          value.attempts.length +
          value.tasks.length +
          value.notes.length -
          added.attempts -
          added.tasks -
          added.notes,
        displayName: value.profile.displayName,
        providersImported: 0,
        p2Included: !!p2Data,
        coreIncluded: !!coreData,
        coreAdded,
        coreNotice: coreData?`新增领域作答${coreAdded?.attempts??0}条、练习草稿${coreAdded?.drafts??0}份、教材阅读笔记${coreAdded?.reading??0}条、模考答卷${coreAdded?.exams??0}份；已有同标识记录保留当前值。不包含教材PDF或OCR全文，跨机须重新连接私人教材。`:'旧版备份不清除当前领域记录。',
        profileKept: keepProfile,
        p2Notice: p2Data ? '新增内容版本、草稿和常用版本选择将合并，已有记录优先保留。已登记来源的签名及撤回事实会核对合并，本机较新撤回继续生效。新电脑需先重新登记来源。请使用当前独砺版本恢复。' : '旧版学习备份兼容导入，不清除当前内容包和学习建档。',
      },
    };
  }
  return {
    preview(input: unknown) {
      return prepare(input).summary;
    },
    restore(input: unknown, expectedFingerprint?: string) {
      const { value, summary, studyProgress, p2Data, coreData, keepProfile } = prepare(input);
      if(expectedFingerprint && expectedFingerprint!==summary.fingerprint)throw new Error('BACKUP_PREVIEW_CHANGED');
      ports.transaction(() => {
        ports.questions.restore(value.attempts);
        ports.learning.restoreTasks(value.tasks);
        ports.knowledge.restore(value.notes);
        if(studyProgress)ports.studyHub?.restoreProgress(studyProgress);
        if(p2Data)ports.p2?.restoreData(p2Data);
        if(coreData)ports.core?.restoreData(coreData);
        if(!keepProfile)ports.learning.saveProfile(value.profile);
      });
      return summary;
    },
  };
}
