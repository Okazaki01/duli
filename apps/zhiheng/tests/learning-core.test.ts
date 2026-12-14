import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createStore } from "../server/storage";
import { learningService } from "../server/modules/learning";
import { p2Service } from "../server/modules/p2";
import { cpaLearningService } from "../server/modules/cpa-learning";
import { coreQuestions } from "../server/modules/cpa-learning/question-bank";
import { gradeQuestion } from "../server/modules/cpa-learning/grading";
import { coreVersion } from "../shared/learning-core";
function fixture() {
  const store = createStore(":memory:"),
    learning = learningService(
      store.scope("learning.profiles"),
      store.scope("learning.tasks"),
    ),
    p2 = p2Service(store, learning);
  let clock = new Date("2026-11-06T00:00:00Z");
  const core = cpaLearningService(
    store,
    { ...learning, setup: () => p2.snapshot().setup },
    {
      now: () => clock,
      textbookRoot: "Z:/not-connected",
      corpusRoot: "Z:/not-connected",
    },
  );
  return {
    store,
    learning,
    p2,
    core,
    now: () => clock,
    advance: (ms: number) => {
      clock = new Date(clock.valueOf() + ms);
    },
  };
}
const submit = (
  questionId: string,
  answers: any = { p1: "" },
  operationId = randomUUID(),
) => ({
  questionId,
  version: coreVersion,
  answers,
  operationId,
  allowReferenceYear: true,
});
test("All registered core question types validate and objective grading is reproducible without evaluating input", () => {
  assert.equal(coreQuestions.length, 26);
  assert.deepEqual(
    new Set(coreQuestions.flatMap((q) => q.parts.map((p) => p.kind))),
    new Set(["single", "multiple", "numeric", "written"]),
  );
  for (const q of coreQuestions) {
    const answers = Object.fromEntries(q.parts.map((p) => [p.id, p.answer]));
    const grades = gradeQuestion(q, answers);
    for (const g of grades)
      assert.equal(g.score, g.kind === "written" ? null : g.maxScore);
  }
  const zero = coreQuestions.find((q) => q.id === "finance-numeric-01")!;
  for (const invalid of ["", " ", "0x0", "1-1", "NaN", "Infinity"])
    assert.equal(gradeQuestion(zero, { p1: invalid })[0].correct, false);
  assert.equal(gradeQuestion(zero, { p1: "0.0005" })[0].correct, true);
  assert.equal(gradeQuestion(zero, { p1: "0.1" })[0].correct, false);
  const multi = coreQuestions.find((q) => q.id === "audit-multiple-01")!;
  assert.equal(gradeQuestion(multi, { p1: [3, 1, 0] })[0].correct, true);
  assert.equal(gradeQuestion(multi, { p1: [0] })[0].correct, false);
  assert.throws(
    () => gradeQuestion(multi, { p1: [0, 0, 1, 3] }),
    /ANSWER_TYPE/,
  );
});
test("Core starts with real zero statistics and keeps original and new learning namespaces separate", () => {
  const f = fixture();
  try {
    const s = f.core.snapshot();
    assert.equal(s.attempts.length, 0);
    assert.equal(s.baseline.foundation, "new");
    assert.equal(s.catalog.books.length, 6);
    assert.equal(
      s.catalog.books.reduce((n, b) => n + b.chapters.length, 0),
      108,
    );
    assert.equal(s.questions.length, 26);
    assert.ok(
      s.questions.every((q) =>
        q.parts.every((p) => !("answer" in p) && !("reference" in p)),
      ),
    );
    assert.ok(
      s.statistics.byUnit.every(
        (s) => s.attempts === 0 && s.referenceSelfScore === null,
      ),
    );
    assert.equal(f.store.scope("questions.attempts").all().length, 0);
  } finally {
    f.store.close();
  }
});
test("Practice submission is atomic/idempotent and stores the exact content version with immutable objective results", () => {
  const f = fixture();
  try {
    const request = submit("accounting-single-01", { p1: 1 });
    const first = f.core.submit(request),
      again = f.core.submit(request);
    assert.equal(again.reused, true);
    assert.equal(first.attempt.id, again.attempt.id);
    assert.equal(f.core.snapshot().attempts.length, 1);
    assert.equal(first.attempt.objectiveScore, 2);
    assert.throws(
      () => f.core.submit({ ...request, answers: { p1: 0 } }),
      /IDEMPOTENCY_CONFLICT/,
    );
    assert.throws(
      () =>
        f.core.submit({
          ...request,
          operationId: randomUUID(),
          allowReferenceYear: false,
        }),
      /CORE_REFERENCE_YEAR_ACK_REQUIRED/,
    );
    assert.throws(
      () =>
        f.core.submit({
          ...request,
          operationId: randomUUID(),
          version: "new-missing-version",
        }),
      /NOT_FOUND/,
    );
  } finally {
    f.store.close();
  }
});
test("Practice drafts require current revision and preserve input on competing writes", () => {
  const f = fixture();
  try {
    const input = {
      questionId: "tax-written-01",
      version: coreVersion,
      answers: { p1: "先区分年度" },
      expectedRevision: 0,
    };
    assert.equal(f.core.saveDraft(input).revision, 1);
    assert.throws(
      () => f.core.saveDraft({ ...input, answers: { p1: "old" } }),
      /CORE_DRAFT_CHANGED/,
    );
    assert.throws(
      () =>
        f.core.submit({
          ...submit(input.questionId, input.answers),
          expectedDraftRevision: 0,
        }),
      /CORE_DRAFT_CHANGED/,
    );
    assert.equal(f.core.snapshot().drafts[0].answers.p1, input.answers.p1);
  } finally {
    f.store.close();
  }
});
test("Subjective assessment requires every rubric item and never rewrites objective grades", () => {
  const f = fixture();
  try {
    const { attempt } = f.core.submit(
      submit("paper1-case-01", {
        difference: "10",
        evidence: "核对权属和凭证",
        tax: "50",
      }),
    );
    assert.equal(attempt.objectiveScore, 20);
    assert.equal(attempt.grades.find((g) => g.kind === "written")?.score, null);
    assert.throws(
      () =>
        f.core.assess(attempt.id, {
          scores: { "evidence/r1": 10 },
          expectedRevision: 0,
        }),
      /SELF_ASSESSMENT_INVALID/,
    );
    const scores = { "evidence/r1": 10, "evidence/r2": 8, "evidence/r3": 9 };
    f.core.assess(attempt.id, { scores, expectedRevision: 0 });
    assert.throws(
      () => f.core.assess(attempt.id, { scores, expectedRevision: 0 }),
      /CORE_ASSESSMENT_CHANGED/,
    );
    assert.equal(f.core.snapshot().attempts[0].objectiveScore, 20);
    assert.equal(
      f.core.snapshot().attempts[0].selfAssessment?.scores["evidence/r2"],
      8,
    );
  } finally {
    f.store.close();
  }
});
test("Review schedules preserve attempts and use explicit feedback, reasons and independent revision", () => {
  const f = fixture();
  try {
    const { attempt } = f.core.submit(
      submit("accounting-single-01", { p1: 0 }),
    );
    assert.equal(f.core.snapshot().statistics.dueReviews, 1);
    const reviewed = f.core.review(attempt.id, {
      reason: "把股东投入当收入",
      rating: "again",
      expectedRevision: 0,
    });
    assert.equal(reviewed.nextReviewDate, "2026-11-07");
    assert.equal(f.core.snapshot().statistics.dueReviews, 0);
    assert.throws(
      () =>
        f.core.review(attempt.id, {
          reason: "stale",
          rating: "easy",
          expectedRevision: 0,
        }),
      /CORE_REVIEW_CHANGED/,
    );
    assert.equal(f.core.snapshot().attempts[0].answers.p1, 0);
    f.advance(86400000);
    assert.equal(f.core.snapshot().statistics.dueReviews, 1);
  } finally {
    f.store.close();
  }
});
test("Reading notes are tied to source hash and cannot overwrite a newer local revision", () => {
  const f = fixture();
  try {
    const b = f.core.snapshot().catalog.books[0],
      c = b.chapters[0],
      input = {
        bookId: b.id,
        chapterId: c.id,
        completed: true,
        note: "先建立会计要素关系",
        expectedRevision: 0,
        allowReferenceYear: true,
      };
    const saved = f.core.saveReading(input);
    assert.equal(saved.sha256, b.sha256);
    assert.equal(saved.revision, 1);
    assert.throws(
      () => f.core.saveReading({ ...input, note: "older" }),
      /CORE_READING_CHANGED/,
    );
    assert.equal(
      f.core.snapshot().statistics.byUnit.find((s) => s.unit === b.id)
        ?.readChapters,
      1,
    );
  } finally {
    f.store.close();
  }
});
test("Stage plans respect actual weekday/weekend constraints and old tasks; stale confirmation writes nothing", () => {
  const f = fixture();
  try {
    const input = {
      profile: {
        ...f.learning.profile(),
        targetYear: 2026,
        subjects: ["accounting"],
      },
      setup: {
        foundation: "new",
        occupation: "working",
        studiedSubjects: [],
        passedSubjects: [],
        yearsToComplete: 3,
        weekdayMinutes: 0,
        weekendMinutes: 50,
        unavailableWeekdays: [0],
        annualSubjects: ["accounting"],
        annualPapers: [],
      },
      revision: 0,
      startDate: "2026-11-06",
      days: 7,
    };
    const p = f.p2.previewEnrollment(input);
    f.p2.confirmEnrollment({
      input,
      fingerprint: p.fingerprint,
      operationId: randomUUID(),
    });
    for (const t of f.learning.tasks()) f.learning.deleteTask(t.id);
    f.learning.addTask({
      title: "保留原计划",
      subject: "accounting",
      minutes: 20,
      dueDate: "2026-11-07",
    });
    const request = {
      startDate: "2026-11-06",
      days: 14,
      contentYear: 2026,
      units: ["accounting"],
      allowReferenceYear: false,
    };
    const plan = f.core.previewPlan(request);
    assert.ok(plan.items.length);
    assert.ok(
      plan.items.every(
        (i) => new Date(i.dueDate + "T00:00:00Z").getUTCDay() === 6,
      ),
    );
    assert.ok(
      plan.items
        .filter((i) => i.dueDate === "2026-11-07")
        .reduce((n, i) => n + i.minutes, 0) <= 30,
    );
    const apply = {
      input: request,
      fingerprint: plan.fingerprint,
      operationId: randomUUID(),
    };
    f.learning.addTask({
      title: "预览后预算变化",
      subject: "accounting",
      minutes: 5,
      dueDate: "2026-11-07",
    });
    assert.throws(() => f.core.applyPlan(apply), /PLAN_CHANGED/);
    const fresh = f.core.previewPlan(request);
    const confirmed = f.core.applyPlan({
      ...apply,
      fingerprint: fresh.fingerprint,
    });
    assert.equal(confirmed.added, fresh.items.length);
    assert.equal(
      f.core.applyPlan({ ...apply, fingerprint: fresh.fingerprint }).reused,
      true,
    );
    assert.equal(
      f.learning.tasks().filter((t) => t.title === "保留原计划").length,
      1,
    );
  } finally {
    f.store.close();
  }
});
test("Mock exams retain drafts across service recreation, reject stale writes and separate submission from self grading", () => {
  const f = fixture();
  try {
    const start = {
      unit: "paper1",
      year: 2026,
      durationMinutes: 10,
      operationId: randomUUID(),
      allowReferenceYear: true,
    };
    const e = f.core.startExam(start).exam;
    assert.equal(f.core.startExam(start).exam.id, e.id);
    const answers = {
      "paper1-case-01": { difference: "10", evidence: "先核实资料", tax: "50" },
    };
    const saved = f.core.saveExam(e.id, { answers, expectedRevision: 1 }).exam;
    assert.equal(saved.revision, 2);
    assert.throws(
      () => f.core.saveExam(e.id, { answers, expectedRevision: 1 }),
      /CORE_EXAM_CHANGED/,
    );
    const submitted = f.core.submitExam(e.id, { expectedRevision: 2 }).exam;
    assert.equal(submitted.status, "submitted");
    assert.equal(f.core.submitExam(e.id, { expectedRevision: 2 }).reused, true);
    assert.equal(f.core.snapshot().attempts.length, 1);
    assert.throws(() => f.core.gradeExam(e.id), /ASSESSMENT_REQUIRED/);
    const attempt = f.core.snapshot().attempts[0];
    f.core.assess(attempt.id, {
      scores: { "evidence/r1": 10, "evidence/r2": 10, "evidence/r3": 10 },
      expectedRevision: 0,
    });
    assert.equal(f.core.gradeExam(e.id).status, "graded");
    assert.throws(
      () => f.core.saveExam(e.id, { answers, expectedRevision: 3 }),
      /SUBMITTED/,
    );
  } finally {
    f.store.close();
  }
});
test("Expired exams seal the last saved draft and refuse late answer replacement", () => {
  const f = fixture();
  try {
    const e = f.core.startExam({
      unit: "paper2",
      year: 2026,
      durationMinutes: 1,
      operationId: randomUUID(),
      allowReferenceYear: true,
    }).exam;
    f.core.saveExam(e.id, {
      answers: {
        "paper2-case-01": {
          npv: "0",
          risk: "原保存内容",
          contract: "尚缺审批",
        },
      },
      expectedRevision: 1,
    });
    f.advance(61000);
    const result = f.core.saveExam(e.id, {
      answers: { "paper2-case-01": { npv: "999", risk: "迟到内容" } },
      expectedRevision: 2,
    });
    assert.equal(result.expired, true);
    assert.equal(result.exam.status, "submitted");
    assert.equal(f.core.snapshot().attempts[0].answers.npv, "0");
    assert.equal(f.core.snapshot().attempts[0].answers.risk, "原保存内容");
  } finally {
    f.store.close();
  }
});
test("Core backup validates scoring and exam linkage, imports atomically and preserves newer local values", () => {
  const a = fixture(),
    b = fixture();
  try {
    a.core.submit(submit("finance-numeric-01", { p1: "0" }));
    const e = a.core.startExam({
      unit: "paper2",
      year: 2026,
      durationMinutes: 10,
      operationId: randomUUID(),
      allowReferenceYear: true,
    }).exam;
    a.core.saveExam(e.id, {
      answers: { "paper2-case-01": { npv: "0" } },
      expectedRevision: 1,
    });
    a.core.submitExam(e.id, { expectedRevision: 2 });
    const data = a.core.exportData();
    const valid = b.core.validateImport(data);
    b.store.transaction(() => b.core.restoreData(valid));
    assert.equal(b.core.snapshot().attempts.length, 2);
    assert.equal(b.core.snapshot().exams[0].status, "submitted");
    const bad = structuredClone(data);
    bad.attempts[0].objectiveScore = 999;
    assert.throws(() => b.core.validateImport(bad), /BACKUP_CONFLICT/);
    const link = structuredClone(data);
    link.exams[0].attemptIds = [link.attempts[0].id];
    assert.throws(() => b.core.validateImport(link), /BACKUP_CONFLICT/);
    b.store.transaction(() => b.core.restoreData(valid));
    assert.equal(b.core.snapshot().attempts.length, 2);
  } finally {
    a.store.close();
    b.store.close();
  }
});
test("P3 context exposes versioned evidence and references without private textbook text or model calls", () => {
  const f = fixture();
  try {
    const context = f.core.agentContext();
    assert.equal(context.privateTextIncluded, false);
    assert.equal(context.modelCalled, false);
    assert.equal(context.content.references.length, 6);
    assert.equal("text" in context.content.references[0], false);
    assert.ok(
      context.content.references.every((b) =>
        b.chapters.every((c) => c.startPage <= c.endPage),
      ),
    );
  } finally {
    f.store.close();
  }
});
test("Restoring core receipts preserves practice and exam idempotency with matching and changed payloads", () => {
  const a = fixture(),
    b = fixture();
  try {
    const request = submit("finance-numeric-01", { p1: "0" }),
      first = a.core.submit(request),
      examRequest = {
        unit: "paper1",
        year: 2026,
        durationMinutes: 10,
        operationId: randomUUID(),
        allowReferenceYear: true,
      },
      started = a.core.startExam(examRequest);
    b.store.transaction(() =>
      b.core.restoreData(b.core.validateImport(a.core.exportData())),
    );
    assert.equal(b.core.submit(request).attempt.id, first.attempt.id);
    assert.equal(b.core.startExam(examRequest).exam.id, started.exam.id);
    assert.equal(b.core.snapshot().attempts.length, 1);
    assert.equal(b.core.snapshot().exams.length, 1);
    assert.throws(
      () => b.core.submit({ ...request, answers: { p1: "100" } }),
      /IDEMPOTENCY_CONFLICT/,
    );
    const duplicate = a.core.exportData();
    duplicate.attempts.push({ ...duplicate.attempts[0], id: randomUUID() });
    assert.throws(() => b.core.validateImport(duplicate), /BACKUP_DUPLICATE/);
  } finally {
    a.store.close();
    b.store.close();
  }
});
test("Exam branch merges reject draft-versus-submitted and different submitted branches before importing grades", () => {
  const a = fixture(),
    b = fixture(),
    c = fixture();
  try {
    const start = {
      unit: "paper1",
      year: 2026,
      durationMinutes: 10,
      operationId: randomUUID(),
      allowReferenceYear: true,
    };
    const exam = a.core.startExam(start).exam,
      draft = a.core.exportData();
    b.core.restoreData(b.core.validateImport(draft));
    c.core.restoreData(c.core.validateImport(draft));
    assert.throws(()=>b.core.submitExam(exam.id,{expectedRevision:1}),/CORE_EXAM_ACCOUNT_MANAGED/);
    // Keep the legacy fork regression while current restores remain paused.
    b.store.scope('learning.core.exam-authorities').remove(exam.id);
    b.core.submitExam(exam.id, { expectedRevision: 1 });
    assert.throws(
      () => a.core.validateImport(b.core.exportData()),
      /CORE_BACKUP_EXAM_CONFLICT/,
    );
    assert.equal(a.core.snapshot().attempts.length, 0);
    a.core.submitExam(exam.id, { expectedRevision: 1 });
    assert.throws(
      () => a.core.validateImport(b.core.exportData()),
      /CORE_BACKUP_EXAM_CONFLICT/,
    );
    c.core.restoreData(c.core.validateImport(draft));
    assert.equal(c.core.snapshot().attempts.length, 0);
  } finally {
    a.store.close();
    b.store.close();
    c.store.close();
  }
});
test("Realistic changing clock still creates a round-trippable exact exam interval", () => {
  const store = createStore(":memory:"),
    learning = learningService(
      store.scope("learning.profiles"),
      store.scope("learning.tasks"),
    );
  let tick = Date.parse("2026-11-06T00:00:00Z");
  const core = cpaLearningService(
    store,
    {
      ...learning,
      setup: () => ({
        revision: 0,
        completed: false,
        updatedAt: new Date(tick).toISOString(),
      }),
    },
    { now: () => new Date(tick++) },
  );
  try {
    const exam = core.startExam({
      unit: "paper2",
      year: 2026,
      durationMinutes: 1,
      operationId: randomUUID(),
      allowReferenceYear: true,
    }).exam;
    assert.equal(Date.parse(exam.deadline) - Date.parse(exam.startedAt), 60000);
    assert.doesNotThrow(() => core.validateImport(core.exportData()));
  } finally {
    store.close();
  }
});
test("Expired saved exams are reconciled on reopening or reading even without an active exam page", () => {
  const f = fixture();
  try {
    const exam = f.core.startExam({
      unit: "paper1",
      year: 2026,
      durationMinutes: 1,
      operationId: randomUUID(),
      allowReferenceYear: true,
    }).exam;
    f.core.saveExam(exam.id, {
      answers: {
        "paper1-case-01": {
          difference: "10",
          evidence: "关闭前保存",
          tax: "50",
        },
      },
      expectedRevision: 1,
    });
    f.advance(61000);
    const reopened = cpaLearningService(
      f.store,
      { ...f.learning, setup: () => f.p2.snapshot().setup },
      { now: f.now },
    );
    assert.equal(reopened.snapshot().exams[0].status, "submitted");
    assert.equal(reopened.snapshot().attempts.length, 1);
    assert.equal(
      reopened.snapshot().attempts[0].answers.evidence,
      "关闭前保存",
    );
    reopened.snapshot();
    assert.equal(reopened.snapshot().attempts.length, 1);
    reopened.close();
  } finally {
    f.store.close();
  }
});
test("Running local service seals saved answers in the background without a renderer read", async () => {
  const f = fixture();
  const running = cpaLearningService(
    f.store,
    { ...f.learning, setup: () => f.p2.snapshot().setup },
    { now: f.now, backgroundExpiry: true },
  );
  try {
    const exam = running.startExam({
      unit: "paper2",
      year: 2026,
      durationMinutes: 1,
      operationId: randomUUID(),
      allowReferenceYear: true,
    }).exam;
    running.saveExam(exam.id, {
      answers: {
        "paper2-case-01": {
          npv: "0",
          risk: "后台封卷样本",
          contract: "缺少审批",
        },
      },
      expectedRevision: 1,
    });
    f.advance(61000);
    await new Promise((r) => setTimeout(r, 1150));
    const stored = f.store.scope<any>("learning.core.exams").get(exam.id);
    assert.equal(stored.status, "submitted");
    assert.equal(stored.attemptIds.length, 1);
  } finally {
    running.close();
    f.store.close();
  }
});
