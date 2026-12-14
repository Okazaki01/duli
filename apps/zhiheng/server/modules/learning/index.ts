import { randomUUID } from "node:crypto";
import {
  profileSchema,
  taskSchema,
  type Profile,
  type Task,
} from "../../../shared/contracts.js";
import type { Repository } from "../../storage.js";
import { accountPlanDocumentSchema } from '../../../../../packages/contracts/src/learning-plan';
export function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}
export function learningService(
  profiles: Repository<Profile>,
  tasks: Repository<Task>,
  options?: { state: Repository<{ revision: number }>; transaction: <T>(work: () => T) => T },
) {
  if (!profiles.get("local"))
    profiles.put("local", {
      displayName: "学习者",
      systemId: "CN_CPA",
      targetYear: 2027,
      dailyMinutes: 60,
      stage: "professional",
      subjects: ["accounting", "finance"],
    });
  function revision() {
    const value = options?.state.get('local')?.revision ?? 0;
    if (!Number.isSafeInteger(value) || value < 0) throw Error('PLAN_REVISION_INVALID');
    return value;
  }
  function changed() {
    const value = revision() + 1;
    if (!Number.isSafeInteger(value)) throw Error('PLAN_REVISION_INVALID');
    options?.state.put('local', { revision: value });
    return value;
  }
  function transaction<T>(work: () => T): T { return options ? options.transaction(work) : work(); }
  return {
    profile: () => profiles.get("local")!,
    saveProfile(input: unknown) {
      const p = profileSchema.parse(input);
      profiles.put("local", p);
      return p;
    },
    tasks: () => tasks.all(),
    restoreTasks(items: Task[]) {
      transaction(() => {
        let added = false;
        for (const task of items) {
          if (!tasks.get(task.id)) { tasks.put(task.id, task); added = true; }
        }
        if (added) changed();
      });
    },
    addTask(input: unknown) {
      const data = taskSchema.parse(input);
      const task = { ...data, id: randomUUID(), done: false };
      transaction(() => {
        tasks.put(task.id, task);
        changed();
      });
      return task;
    },
    toggleTask(id: string, done: boolean) {
      transaction(() => {
        const task = tasks.get(id);
        if (!task) throw new Error('NOT_FOUND');
        if (task.done !== done) {
          tasks.put(id, { ...task, done });
          changed();
        }
      });
    },
    deleteTask(id: string) {
      transaction(() => {
        if (!tasks.get(id)) throw new Error('NOT_FOUND');
        tasks.remove(id);
        changed();
      });
    },
    accountPlanSnapshot: () => ({ profile: profiles.get('local')!, revision: revision(),
      tasks: tasks.all().sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0) }),
    adoptAccountPlan(input: unknown) {
      const document = accountPlanDocumentSchema.parse(input);
      return transaction(() => {
        for (const task of tasks.all()) tasks.remove(task.id);
        for (const task of document.tasks) tasks.put(task.id, task);
        return { revision: changed() };
      });
    },
  };
}
