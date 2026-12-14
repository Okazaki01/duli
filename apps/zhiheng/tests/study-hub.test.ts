import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Attempt, Profile } from "../shared/contracts.js";
import { createStore } from "../server/storage.js";
import { questions } from "../server/modules/catalog/index.js";
import { learningService } from "../server/modules/learning/index.js";
import { studyHubService } from "../server/modules/study-hub/index.js";

function setup() {
  const store = createStore(":memory:");
  const learning = learningService(store.scope("learning.profiles"), store.scope("learning.tasks"));
  const attempts = store.scope<Attempt>("questions.attempts");
  const ports = { profile: learning.profile, tasks: learning.tasks, attempts: () => attempts.all(), addTask: learning.addTask };
  const hub = studyHubService(store, ports);
  return { store, learning, attempts, ports, hub };
}

function addAttempt(repo: ReturnType<typeof setup>["attempts"], questionId: string, correct: boolean, createdAt: string) {
  const item: Attempt = { id: randomUUID(), questionId, choice: 0, correct, createdAt, idempotencyKey: randomUUID() };
  repo.put(item.idempotencyKey, item);
}

test("empty state has twelve original cards and real zero evidence for all six subjects", () => {
  const { store, hub } = setup();
  try {
    const state = hub.snapshot();
    assert.equal(state.stageAvailable, true);
    assert.equal(state.lessons.length, 12);
    assert.equal(state.totalLessons, 12);
    assert.equal(state.completedLessons, 0);
    assert.equal(state.lastLessonId, null);
    assert.deepEqual(state.progress, []);
    assert.equal(state.subjects.length, 6);
    for (const subject of state.subjects) {
      assert.equal(subject.lessons, 2);
      assert.equal(subject.attempts, 0);
      assert.equal(subject.uniqueQuestions, 0);
      assert.equal(subject.latestAccuracy, null);
      assert.match(subject.evidenceLabel, /不代表 CPA 掌握度/);
    }
    assert.deepEqual(state.lessons.flatMap((item) => item.questionIds).sort(), questions.map((item) => item.id).sort());
    assert.ok(state.lessons.every((item) => item.sourceLabel.includes("未经 CPA 专业审核") && item.sourceLocator.includes("并非大纲原文")));
    assert.ok(state.recommendations.every((item) => ["accounting", "finance"].includes(state.lessons.find((lesson) => lesson.id === item.lessonId)!.subject)));
  } finally { store.close(); }
});

test("latest answer per question determines evidence and wrong answers lead selected recommendations", () => {
  const { store, attempts, hub, learning } = setup();
  try {
    learning.saveProfile({ ...learning.profile(), subjects: ["accounting"] });
    addAttempt(attempts, "acc-01-v1", false, "2026-11-02T01:00:00Z");
    addAttempt(attempts, "acc-01-v1", true, "2026-11-02T01:00:00.500Z");
    addAttempt(attempts, "acc-02-v1", false, "2026-11-02T02:00:00.000Z");
    addAttempt(attempts, "aud-01-v1", false, "2026-11-02T02:00:00.000Z");
    const state = hub.snapshot();
    const accounting = state.subjects.find((item) => item.subject === "accounting")!;
    assert.equal(accounting.attempts, 3);
    assert.equal(accounting.uniqueQuestions, 2);
    assert.equal(accounting.latestAccuracy, 50);
    assert.deepEqual(accounting.wrongQuestionIds, ["acc-02-v1"]);
    assert.equal(state.recommendations[0].kind, "review");
    assert.equal(state.recommendations[0].lessonId, "lesson-acc-02");
    assert.ok(state.recommendations.every((item) => item.lessonId.startsWith("lesson-acc-")));
  } finally { store.close(); }
});

test("old records remain intact; progress persists and comprehensive stage hides professional data", () => {
  const { store, hub, learning, ports } = setup();
  try {
    const oldTask = learning.addTask({ title: "旧任务", subject: "accounting", minutes: 12, dueDate: "2026-11-02" });
    const oldNote = { id: "old-note", content: "保留的本机笔记" };
    store.scope<typeof oldNote>("knowledge.notes").put(oldNote.id, oldNote);
    hub.openLesson("lesson-acc-01");
    hub.updateProgress("lesson-acc-01", { completed: true, bookmarked: true });
    const second = studyHubService(store, ports);
    assert.equal(second.snapshot().lastLessonId, "lesson-acc-01");
    assert.equal(second.snapshot().progress[0].completed, true);
    learning.saveProfile({ ...learning.profile(), stage: "comprehensive" });
    const isolated = second.snapshot();
    assert.equal(isolated.stageAvailable, false);
    assert.deepEqual(isolated.lessons, []);
    assert.deepEqual(isolated.progress, []);
    assert.deepEqual(isolated.recommendations, []);
    assert.ok(isolated.subjects.every((item) => item.latestAccuracy === null && item.attempts === 0 && item.lessons === 0));
    assert.throws(() => second.openLesson("lesson-acc-01"), /STAGE_CONTENT_UNAVAILABLE/);
    assert.throws(() => second.updateProgress("lesson-acc-01", { completed: true }), /STAGE_CONTENT_UNAVAILABLE/);
    assert.throws(() => second.previewPlan({ startDate: "2026-11-02", days: 1 }), /STAGE_CONTENT_UNAVAILABLE/);
    assert.throws(() => second.applyPlan({ startDate: "2026-11-02", days: 1, operationId: randomUUID() }), /STAGE_CONTENT_UNAVAILABLE/);
    learning.saveProfile({ ...learning.profile(), stage: "professional" });
    assert.equal(second.snapshot().progress[0].bookmarked, true);
    assert.deepEqual(learning.tasks(), [oldTask]);
    assert.deepEqual(store.scope<typeof oldNote>("knowledge.notes").get(oldNote.id), oldNote);
  } finally { store.close(); }
});

test("backup validation is read-only and incremental restore keeps existing progress", () => {
  const { store, hub } = setup();
  try {
    const existing = hub.updateProgress("lesson-acc-01", { completed: true });
    const incoming = { version: 1, progress: [
      { id: "lesson-acc-01", lessonId: "lesson-acc-01", completed: false, bookmarked: true, updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "lesson-acc-02", lessonId: "lesson-acc-02", completed: true, bookmarked: false, updatedAt: "2026-01-01T00:00:00.000Z" },
    ] };
    const valid = hub.validateImport(incoming);
    assert.equal(hub.exportProgress().progress.length, 1);
    hub.restoreProgress(valid);
    assert.deepEqual(hub.exportProgress().progress[0], existing);
    assert.equal(hub.exportProgress().progress.length, 2);
    assert.throws(() => hub.validateImport({ version: 1, progress: [incoming.progress[0], incoming.progress[0]] }), /BACKUP_DUPLICATE_RECORD/);
    assert.throws(() => hub.validateImport({ version: 1, progress: [{ ...incoming.progress[0], lessonId: "unknown" }] }), /BACKUP_CONFLICT/);
    assert.throws(() => hub.validateImport({ version: 2, progress: [] }));
    assert.equal(hub.exportProgress().progress.length, 2);
  } finally { store.close(); }
});

test("plan rotates subjects, respects completed-task budget and deduplicates operations and item keys", () => {
  const { store, hub, learning, attempts } = setup();
  try {
    learning.saveProfile({ ...learning.profile(), dailyMinutes: 20, subjects: ["accounting", "audit"] });
    const done = learning.addTask({ title: "已经完成的任务", subject: "accounting", minutes: 17, dueDate: "2026-11-02" });
    learning.toggleTask(done.id, true);
    addAttempt(attempts, "acc-02-v1", false, "2026-11-01T01:00:00.000Z");
    const params = { startDate: "2026-11-02", days: 2 };
    const preview = hub.previewPlan(params);
    assert.equal(preview.items[0].lessonId, "lesson-acc-02");
    assert.equal(preview.items[0].minutes, 3);
    assert.ok(preview.items.filter((item) => item.dueDate === "2026-11-02").every((item) => item.subject === "accounting"));
    assert.ok(preview.items.filter((item) => item.dueDate === "2026-11-03").every((item) => item.subject === "audit"));
    for (const date of ["2026-11-02", "2026-11-03"]) {
      const total = learning.tasks().filter((task) => task.dueDate === date).reduce((sum, task) => sum + task.minutes, 0)
        + preview.items.filter((item) => item.dueDate === date).reduce((sum, item) => sum + item.minutes, 0);
      assert.ok(total <= 20);
    }
    const operationId = randomUUID();
    const applied = hub.applyPlan({ ...params, operationId });
    assert.equal(applied.added, preview.items.length);
    assert.equal(applied.reused, false);
    assert.deepEqual(hub.applyPlan({ ...params, operationId }), { ...applied, reused: true });
    assert.throws(() => hub.applyPlan({ ...params, days: 1, operationId }), /IDEMPOTENCY_CONFLICT/);
    assert.equal(hub.applyPlan({ ...params, operationId: randomUUID() }).added, 0);
    learning.saveProfile({ ...learning.profile(), dailyMinutes: 50 });
    const later = hub.previewPlan(params);
    assert.ok(later.items.every((item) => !preview.items.some((earlier) => earlier.key === item.key)));
    hub.applyPlan({ ...params, operationId: randomUUID() });
    assert.equal(learning.tasks().filter((task) => task.title === preview.items[0].title && task.dueDate === "2026-11-02").length, 1);
    assert.throws(() => hub.previewPlan({ startDate: "2026-02-30", days: 1 }));
    assert.throws(() => hub.previewPlan({ startDate: "9999-12-31", days: 2 }));
  } finally { store.close(); }
});

test("apply uses current profile and rolls back both tasks and receipts on failure", () => {
  const { store, learning, attempts } = setup();
  try {
    const ports = {
      profile: learning.profile, tasks: learning.tasks, attempts: () => attempts.all(),
      addTask: learning.addTask,
    };
    const hub = studyHubService(store, ports);
    const params = { startDate: "2026-12-01", days: 1 };
    hub.previewPlan(params);
    learning.saveProfile({ ...learning.profile(), dailyMinutes: 30, subjects: ["audit"] } satisfies Profile);
    let calls = 0;
    const failing = studyHubService(store, { ...ports, addTask(input) {
      const task = learning.addTask(input);
      if (++calls === 2) throw new Error("SIMULATED_WRITE_FAILURE");
      return task;
    } });
    const operationId = randomUUID();
    assert.throws(() => failing.applyPlan({ ...params, operationId }), /SIMULATED_WRITE_FAILURE/);
    assert.deepEqual(learning.tasks(), []);
    assert.deepEqual(store.scope("study_hub.plan_receipts").all(), []);
    const applied = hub.applyPlan({ ...params, operationId });
    assert.equal(applied.reused, false);
    assert.equal(applied.added, 2);
    assert.ok(learning.tasks().every((task) => task.subject === "audit"));
    assert.equal(learning.tasks().reduce((sum, task) => sum + task.minutes, 0), 30);
  } finally { store.close(); }
});

test("a restored task is recognized even when its local plan receipt was not backed up", () => {
  const { store, hub, learning } = setup();
  try {
    learning.saveProfile({ ...learning.profile(), dailyMinutes: 60, subjects: ["accounting"] });
    const params = { startDate: "2026-12-02", days: 1 };
    const restored = hub.previewPlan(params).items[0];
    learning.addTask({ title: restored.title, subject: restored.subject, minutes: restored.minutes, dueDate: restored.dueDate });
    assert.ok(hub.previewPlan(params).items.every((item) => item.key !== restored.key));
    hub.applyPlan({ ...params, operationId: randomUUID() });
    assert.equal(learning.tasks().filter((task) => task.title === restored.title && task.dueDate === restored.dueDate).length, 1);
  } finally { store.close(); }
});
