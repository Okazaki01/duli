import {
  subjects,
  type State,
  type SubjectId,
} from "../../../shared/contracts";
import type { CoreAttempt } from "../../../shared/learning-core";

export type Grade = "SS" | "S" | "A" | "B" | "C" | "D";
export const gradeColors: Record<Grade, string> = {
  SS: "#dd2946",
  S: "#ffd272",
  A: "#c08bff",
  B: "#80cfff",
  C: "#9aee87",
  D: "#b7c0ca",
};
export function gradeFor(score: number | null): Grade | null {
  if (score === null) return null;
  if (score >= 95) return "SS";
  if (score >= 90) return "S";
  if (score >= 80) return "A";
  if (score >= 70) return "B";
  return score >= 60 ? "C" : "D";
}

export type ChapterResult = {
  id: string;
  title: string;
  score: number | null;
  answered: number;
  correct: number;
  pending: number;
  source: "textbook" | "card";
};
export type SubjectResult = {
  id: SubjectId;
  name: string;
  shortName: string;
  currentChapter: string;
  currentLabel: string;
  average: number | null;
  grade: Grade | null;
  attemptedChapters: number;
  chapters: ChapterResult[];
  pending: number;
};
export type MasteryReport = {
  average: number | null;
  grade: Grade | null;
  subjects: SubjectResult[];
  unassignedLegacy: number;
  unassignedCore: number;
  contentYear?: number;
};

function mean(values: (number | null)[]) {
  const available = values.filter((value): value is number => value !== null);
  return available.length
    ? available.reduce((sum, value) => sum + value, 0) / available.length
    : null;
}
function latest<T>(
  values: T[],
  identity: (value: T) => string,
  time: (value: T) => string,
  id: (value: T) => string,
): T[] {
  const selected = new Map<string, T>();
  for (const value of values) {
    const instant = Date.parse(time(value));
    if (!Number.isFinite(instant)) continue;
    const key = identity(value),
      previous = selected.get(key);
    const previousInstant = previous ? Date.parse(time(previous)) : -Infinity;
    if (
      !previous ||
      instant > previousInstant ||
      (instant === previousInstant && id(value) > id(previous))
    )
      selected.set(key, value);
  }
  return [...selected.values()];
}
// The complete question is only scored after every part has a valid result.
// An objective mistake does not turn an unassessed written part into a grade.
function resultOf(attempt: CoreAttempt): boolean | null {
  const parts = attempt.question.parts;
  if (!parts.length || !Array.isArray(attempt.grades)) return null;
  let pending = false,
    incorrect = false;
  for (const part of parts) {
    const grade = attempt.grades.find((item) => item.partId === part.id);
    if (part.kind !== "written") {
      if (grade?.correct === false) incorrect = true;
      else if (grade?.correct !== true) pending = true;
      continue;
    }
    if (!attempt.selfAssessment || !part.rubric.length) {
      pending = true;
      continue;
    }
    for (const criterion of part.rubric) {
      const value = attempt.selfAssessment.scores[`${part.id}/${criterion.id}`];
      if (!Number.isFinite(value) || value < 0 || value > criterion.maxScore) {
        pending = true;
        continue;
      }
      if (value < criterion.maxScore) incorrect = true;
    }
  }
  return pending ? null : !incorrect;
}
const blank = (
  id: string,
  title: string,
  source: ChapterResult["source"],
): ChapterResult => ({
  id,
  title,
  source,
  score: null,
  answered: 0,
  correct: 0,
  pending: 0,
});

export function reportFromState(state: State): MasteryReport {
  const core = state.learningCore,
    hub = state.studyHub;
  const map = new Map<SubjectId, SubjectResult>();
  const order: SubjectId[] = [
    "accounting",
    "audit",
    "finance",
    "tax",
    "law",
    "strategy",
  ];
  for (const subject of [...subjects].sort(
    (a, b) => order.indexOf(a.id) - order.indexOf(b.id),
  )) {
    const book = core?.catalog.books.find((item) => item.id === subject.id);
    const reading = book
      ? core?.reading
          .filter(
            (item) =>
              Number.isFinite(Date.parse(item.updatedAt)) &&
              item.bookId === book.id &&
              item.sha256 === book.sha256 &&
              book.chapters.some((chapter) => chapter.id === item.chapterId),
          )
          .sort(
            (a, b) =>
              Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
              b.id.localeCompare(a.id),
          )[0]
      : undefined;
    const chapter = book?.chapters.find(
      (item) => item.id === reading?.chapterId,
    );
    const lastCard = hub?.progress
      .filter(
        (item) =>
          item.lastOpenedAt && Number.isFinite(Date.parse(item.lastOpenedAt)),
      )
      .sort(
        (a, b) =>
          Date.parse(b.lastOpenedAt!) - Date.parse(a.lastOpenedAt!) ||
          b.id.localeCompare(a.id),
      )
      .map((progress) =>
        hub.lessons.find(
          (item) =>
            item.id === progress.lessonId && item.subject === subject.id,
        ),
      )
      .find(Boolean);
    map.set(subject.id, {
      id: subject.id,
      name: subject.name,
      shortName: subject.short,
      currentChapter: chapter?.title ?? lastCard?.title ?? "尚无阅读记录",
      currentLabel: chapter ? "最近记录" : lastCard ? "最近知识卡" : "阅读进度",
      average: null,
      grade: null,
      attemptedChapters: 0,
      pending: 0,
      chapters: (book?.chapters ?? []).map((item) =>
        blank(item.id, item.title, "textbook"),
      ),
    });
  }
  let unassignedLegacy = 0;
  const unassignedCore = new Set<string>();
  const coreIdentity = (answer: CoreAttempt) =>
    `${answer.question.version}\0${answer.question.id}`;
  const attempts = core?.attempts ?? [];
  const coreAnswers = latest(
    attempts.filter((answer) => resultOf(answer) !== null),
    coreIdentity,
    (a) => a.submittedAt,
    (a) => a.id,
  );
  const pendingAnswers = latest(
    attempts,
    coreIdentity,
    (a) => a.submittedAt,
    (a) => a.id,
  ).filter((answer) => resultOf(answer) === null);
  function addCore(answer: CoreAttempt, pending: boolean) {
    const q = answer.question,
      subject = map.get(q.unit as SubjectId);
    // Comprehensive papers use cross-subject references; they are not six separate answers.
    if (!subject) return;
    const book = core?.catalog.books.find((item) => item.id === q.unit);
    const chapter = subject.chapters.find(
      (item) => item.source === "textbook" && item.id === q.chapterId,
    );
    if (!book || !chapter || q.year !== core?.catalog.year) {
      unassignedCore.add(coreIdentity(answer));
      return;
    }
    if (pending) chapter.pending++;
    else {
      chapter.answered++;
      if (resultOf(answer)) chapter.correct++;
    }
  }
  coreAnswers.forEach((answer) => addCore(answer, false));
  pendingAnswers.forEach((answer) => addCore(answer, true));
  const questionById = new Map(state.questions.map((q) => [q.id, q]));
  const lessonByQuestion = new Map<
    string,
    { lessonId: string; title: string; subject: SubjectId } | null
  >();
  for (const lesson of hub?.lessons ?? [])
    for (const id of lesson.questionIds) {
      const candidate = {
        lessonId: lesson.id,
        title: lesson.title,
        subject: lesson.subject,
      };
      lessonByQuestion.set(id, lessonByQuestion.has(id) ? null : candidate);
    }
  const oldAnswers = latest(
    state.attempts,
    (a) => a.questionId,
    (a) => a.createdAt,
    (a) => a.id,
  );
  for (const answer of oldAnswers) {
    const question = questionById.get(answer.questionId),
      lesson = lessonByQuestion.get(answer.questionId);
    if (!question || !lesson || question.subject !== lesson.subject) {
      unassignedLegacy++;
      continue;
    }
    const subject = map.get(lesson.subject);
    if (!subject) {
      unassignedLegacy++;
      continue;
    }
    let chapter = subject.chapters.find(
      (item) => item.source === "card" && item.id === lesson.lessonId,
    );
    if (!chapter) {
      chapter = blank(lesson.lessonId, `基础卡 · ${lesson.title}`, "card");
      subject.chapters.push(chapter);
    }
    chapter.answered++;
    if (answer.correct) chapter.correct++;
  }
  for (const subject of map.values()) {
    for (const chapter of subject.chapters)
      if (chapter.answered)
        chapter.score = (chapter.correct / chapter.answered) * 100;
    subject.average = mean(subject.chapters.map((chapter) => chapter.score));
    subject.grade = gradeFor(subject.average);
    subject.attemptedChapters = subject.chapters.filter(
      (chapter) => chapter.answered > 0,
    ).length;
    subject.pending = subject.chapters.reduce(
      (sum, chapter) => sum + chapter.pending,
      0,
    );
  }
  const values = [...map.values()],
    average = mean(values.map((subject) => subject.average));
  return {
    subjects: values,
    average,
    grade: gradeFor(average),
    unassignedCore: unassignedCore.size,
    unassignedLegacy,
    contentYear: core?.catalog.year,
  };
}
