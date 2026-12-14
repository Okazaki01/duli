import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  reportFromState,
  gradeFor,
} from "../client/instrument/home/mastery-data";
import type { State } from "../shared/contracts";
import { createApp } from "../server/app";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

function fixture() {
  const chapters = [
    { id: "accounting-ch-01", title: "会计第一章" },
    { id: "accounting-ch-02", title: "会计第二章" },
  ];
  return {
    runtime: { mode: "desktop" },
    profile: { stage: "professional" },
    questions: [{ id: "legacy-q", subject: "accounting" }],
    attempts: [],
    studyHub: {
      lessons: [
        {
          id: "card-1",
          subject: "accounting",
          title: "基础等式",
          questionIds: ["legacy-q"],
        },
      ],
      progress: [],
    },
    learningCore: {
      catalog: {
        year: 2026,
        books: [{ id: "accounting", sha256: "a".repeat(64), chapters }],
      },
      reading: [],
      attempts: [],
    },
  } as unknown as State;
}
function attempt(
  id: string,
  questionId: string,
  chapterId: string,
  unit: string,
  time: string,
  correct: boolean | null,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    submittedAt: time,
    question: {
      version: "v1",
      id: questionId,
      year: 2026,
      unit,
      chapterId,
      parts: [
        {
          id: "p",
          kind: correct === null ? "written" : "single",
          rubric: correct === null ? [{ id: "r", maxScore: 2 }] : [],
        },
      ],
    },
    grades: [
      { partId: "p", kind: correct === null ? "written" : "single", correct },
    ],
    ...extra,
  } as any;
}

test("grade boundaries and empty data never invent a passing score", () => {
  for (const [score, expected] of [
    [95, "SS"],
    [94.999, "S"],
    [90, "S"],
    [89.999, "A"],
    [80, "A"],
    [79.999, "B"],
    [70, "B"],
    [69.999, "C"],
    [60, "C"],
    [59.999, "D"],
    [0, "D"],
    [null, null],
  ] as const)
    assert.equal(gradeFor(score), expected);
  const result = reportFromState(fixture());
  assert.equal(result.average, null);
  assert.equal(result.grade, null);
  assert.equal(result.subjects.length, 6);
  assert.ok(
    result.subjects.every(
      (subject) => subject.average === null && subject.grade === null,
    ),
  );
});

test("latest scored question version, chapter and subject weights, pending and zero remain distinct", () => {
  const state = fixture(),
    core = state.learningCore!;
  core.attempts = [
    attempt(
      "a",
      "q1",
      "accounting-ch-01",
      "accounting",
      "2026-01-01T00:00:01Z",
      true,
    ),
    attempt(
      "b",
      "q1",
      "accounting-ch-01",
      "accounting",
      "2026-01-02T00:00:01Z",
      false,
    ),
    attempt(
      "c",
      "q2",
      "accounting-ch-02",
      "accounting",
      "2026-01-03T00:00:01Z",
      true,
    ),
    attempt(
      "d",
      "q3",
      "accounting-ch-02",
      "accounting",
      "2026-01-03T00:00:01Z",
      null,
    ),
    attempt("e", "exam", "paper1-case", "paper1", "2026-01-04T00:00:01Z", true),
    attempt(
      "f",
      "lost",
      "no-match",
      "accounting",
      "2026-01-04T00:00:01Z",
      true,
    ),
    attempt(
      "g",
      "year",
      "accounting-ch-01",
      "accounting",
      "2026-01-04T00:00:01Z",
      true,
      {
        question: {
          version: "v1",
          id: "year",
          year: 2025,
          unit: "accounting",
          chapterId: "accounting-ch-01",
          parts: [],
        },
      },
    ),
  ];
  const report = reportFromState(state),
    subject = report.subjects.find((item) => item.id === "accounting")!;
  assert.equal(subject.chapters[0].score, 0);
  assert.equal(subject.chapters[0].answered, 1);
  assert.equal(subject.chapters[1].score, 100);
  assert.equal(subject.chapters[1].pending, 1);
  assert.equal(subject.average, 50);
  assert.equal(report.grade, "D");
  assert.equal(report.unassignedCore, 2);
});

test("written score is self-assessed; legacy questions attach only to an unambiguous card", () => {
  const state = fixture(),
    core = state.learningCore!;
  core.attempts = [
    attempt(
      "a",
      "q",
      "accounting-ch-01",
      "accounting",
      "2026-01-01T00:00:01Z",
      null,
      { selfAssessment: { scores: { "p/r": 2 } } },
    ),
  ];
  state.attempts = [
    {
      id: "b",
      questionId: "legacy-q",
      choice: 1,
      correct: false,
      createdAt: "2026-01-01T00:00:00Z",
      idempotencyKey: randomUUID(),
    },
    {
      id: "c",
      questionId: "legacy-q",
      choice: 0,
      correct: true,
      createdAt: "2026-01-02T00:00:00Z",
      idempotencyKey: randomUUID(),
    },
  ];
  let report = reportFromState(state),
    subject = report.subjects[0];
  assert.equal(subject.chapters[0].score, 100);
  assert.equal(
    subject.chapters.find((item) => item.source === "card")?.score,
    100,
  );
  assert.equal(report.grade, "SS");
  state.studyHub!.lessons.push({ ...state.studyHub!.lessons[0], id: "other" });
  report = reportFromState(state);
  assert.equal(report.unassignedLegacy, 1);
  assert.equal(
    report.subjects[0].chapters.some((item) => item.source === "card"),
    false,
  );
});

test("a later unassessed redo preserves the latest complete score and reports pending even when its objective part is wrong", () => {
  const state = fixture(),
    core = state.learningCore!;
  const parts = [
    { id: "p", kind: "single", rubric: [] },
    { id: "essay", kind: "written", rubric: [{ id: "r", maxScore: 2 }] },
  ];
  const question = {
    version: "v1",
    id: "mixed",
    year: 2026,
    unit: "accounting",
    chapterId: "accounting-ch-01",
    parts,
  };
  const older = attempt(
    "old",
    "mixed",
    "accounting-ch-01",
    "accounting",
    "2026-01-02T00:00:00+08:00",
    true,
    {
      question,
      grades: [
        { partId: "p", kind: "single", correct: true },
        { partId: "essay", kind: "written", correct: null },
      ],
      selfAssessment: { scores: { "essay/r": 2 } },
    },
  );
  const pending = attempt(
    "new",
    "mixed",
    "accounting-ch-01",
    "accounting",
    "2026-01-01T17:00:00Z",
    false,
    {
      question,
      grades: [
        { partId: "p", kind: "single", correct: false },
        { partId: "essay", kind: "written", correct: null },
      ],
    },
  );
  core.attempts = [pending, older];
  let chapter = reportFromState(state).subjects[0].chapters[0];
  assert.equal(chapter.score, 100);
  assert.equal(chapter.answered, 1);
  assert.equal(chapter.pending, 1);
  pending.selfAssessment = { scores: { "essay/r": 2 } };
  chapter = reportFromState(state).subjects[0].chapters[0];
  assert.equal(chapter.score, 0);
  assert.equal(chapter.answered, 1);
  assert.equal(chapter.pending, 0);
});

test("core and legacy newest attempts compare actual instants across timezone offsets", () => {
  const state = fixture(),
    core = state.learningCore!;
  core.attempts = [
    attempt(
      "lexically-later",
      "q",
      "accounting-ch-01",
      "accounting",
      "2026-01-02T00:30:00+08:00",
      false,
    ),
    attempt(
      "actually-later",
      "q",
      "accounting-ch-01",
      "accounting",
      "2026-01-01T17:00:00Z",
      true,
    ),
  ];
  state.attempts = [
    {
      id: "lexically-later",
      questionId: "legacy-q",
      choice: 0,
      correct: false,
      createdAt: "2026-01-02T00:30:00+08:00",
      idempotencyKey: randomUUID(),
    },
    {
      id: "actually-later",
      questionId: "legacy-q",
      choice: 1,
      correct: true,
      createdAt: "2026-01-01T17:00:00Z",
      idempotencyKey: randomUUID(),
    },
  ];
  const subject = reportFromState(state).subjects[0];
  assert.equal(subject.chapters[0].score, 100);
  assert.equal(
    subject.chapters.find((chapter) => chapter.source === "card")?.score,
    100,
  );
  assert.equal(subject.average, 100);
});

test("an unassigned question with both scored and pending attempts is counted once", () => {
  const state = fixture(),
    core = state.learningCore!;
  core.attempts = [
    attempt(
      "old",
      "missing",
      "unknown",
      "accounting",
      "2026-01-01T00:00:00Z",
      true,
    ),
    attempt(
      "new",
      "missing",
      "unknown",
      "accounting",
      "2026-01-02T00:00:00Z",
      null,
    ),
  ];
  assert.equal(reportFromState(state).unassignedCore, 1);
});

test("unassigned chapter and early-practice records receive an expandable explanation", async () => {
  const state = fixture();
  state.learningCore!.attempts = [
    attempt(
      "old",
      "missing",
      "unknown",
      "accounting",
      "2026-01-01T00:00:00Z",
      true,
    ),
  ];
  state.attempts = [
    {
      id: "legacy",
      questionId: "unmatched",
      choice: 1,
      correct: true,
      createdAt: "2026-01-01T00:00:00Z",
      idempotencyKey: randomUUID(),
    },
  ];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousReact = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      matchMedia: () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }),
    },
  });
  Object.defineProperty(globalThis, "React", {
    configurable: true,
    value: React,
  });
  try {
    const { default: MasteryDeck } =
      await import("../client/instrument/home/MasteryDeck");
    const markup = renderToStaticMarkup(
      React.createElement(MasteryDeck, {
        report: reportFromState(state),
        onPractice: () => {},
      }),
    );
    assert.match(
      markup,
      /<details class="mastery-grade-rules mastery-omissions"/,
    );
    assert.match(markup, /2 题未纳入/);
    assert.match(markup, /1 道早期练习/);
    assert.match(markup, /1 道题的章节或资料年度/);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousReact)
      Object.defineProperty(globalThis, "React", previousReact);
    else Reflect.deleteProperty(globalThis, "React");
  }
});

test("current chapter only follows a matching book hash and recent real reading record", () => {
  const state = fixture(),
    core = state.learningCore!;
  core.reading = [
    {
      id: "bad",
      bookId: "accounting",
      chapterId: "accounting-ch-02",
      sha256: "b".repeat(64),
      completed: true,
      note: "",
      revision: 1,
      updatedAt: "2026-01-02T00:00:00Z",
    },
    {
      id: "good",
      bookId: "accounting",
      chapterId: "accounting-ch-01",
      sha256: "a".repeat(64),
      completed: false,
      note: "",
      revision: 1,
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ];
  const account = reportFromState(state).subjects[0];
  assert.equal(account.currentChapter, "会计第一章");
  assert.equal(account.average, null);
});

test("real app API submissions update the same chapter on newest attempts", async () => {
  const app = await createApp({
    dataPath: ":memory:",
    vaultKey: randomBytes(32),
    port: 54681,
    textbookRoot: "work/tasks/duli-rank-integration-20261120/tmp/no-books",
    corpusRoot: "work/tasks/duli-rank-integration-20261120/tmp/no-corpus",
  });
  const headers = { host: "127.0.0.1:54681", origin: "http://127.0.0.1:54681" },
    q = {
      questionId: "accounting-single-01",
      version: "DULI-CPA-CORE-2026-v1",
      allowReferenceYear: true,
    };
  try {
    const submit = async (value: number) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/learning/core/attempts",
        headers,
        payload: { ...q, answers: { p1: value }, operationId: randomUUID() },
      });
      assert.equal(response.statusCode, 200, response.body);
    };
    const report = async () => {
      const response = await app.inject({ url: "/api/state", headers });
      assert.equal(response.statusCode, 200);
      return reportFromState(response.json());
    };
    await submit(1);
    let value = await report();
    assert.equal(value.subjects[0].chapters[0].score, 100);
    assert.equal(value.grade, "SS");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await submit(0);
    value = await report();
    assert.equal(value.subjects[0].chapters[0].answered, 1);
    assert.equal(value.subjects[0].chapters[0].score, 0);
    assert.equal(value.grade, "D");
  } finally {
    await app.close();
  }
});
