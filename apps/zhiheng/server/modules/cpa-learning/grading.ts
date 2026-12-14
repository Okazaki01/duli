import type {
  AnswerValue,
  CoreAttempt,
  CoreQuestion,
  PartGrade,
  PublicCoreQuestion,
} from "../../../shared/learning-core";

export function publicQuestion(q: CoreQuestion): PublicCoreQuestion {
  return { ...q, parts: q.parts.map(({ answer, reference, ...part }) => part) };
}
export function normalizeAnswers(
  q: CoreQuestion,
  input: Record<string, AnswerValue>,
) {
  if (Object.keys(input).some((id) => !q.parts.some((p) => p.id === id)))
    throw Error("ANSWER_PART_UNKNOWN");
  const result: Record<string, AnswerValue> = {};
  for (const p of q.parts) {
    const a = input[p.id] ?? "";
    if (p.kind === "single") {
      if (
        a !== "" &&
        (typeof a !== "number" ||
          !Number.isInteger(a) ||
          a < 0 ||
          a >= p.options!.length)
      )
        throw Error("ANSWER_TYPE_INVALID");
    }
    if (p.kind === "multiple") {
      if (
        a !== "" &&
        (!Array.isArray(a) ||
          new Set(a).size !== a.length ||
          a.some(
            (x) => !Number.isInteger(x) || x < 0 || x >= p.options!.length,
          ))
      )
        throw Error("ANSWER_TYPE_INVALID");
    }
    if (p.kind === "numeric") {
      if (typeof a !== "number" && typeof a !== "string")
        throw Error("ANSWER_TYPE_INVALID");
      if (typeof a === "number" && !Number.isFinite(a))
        throw Error("ANSWER_TYPE_INVALID");
    }
    if (p.kind === "written" && typeof a !== "string")
      throw Error("ANSWER_TYPE_INVALID");
    result[p.id] = Array.isArray(a) ? [...a].sort((a, b) => a - b) : a;
  }
  return result;
}
export function gradeQuestion(
  q: CoreQuestion,
  input: Record<string, AnswerValue>,
): PartGrade[] {
  const answers = normalizeAnswers(q, input);
  return q.parts.map((p) => {
    const a = answers[p.id];
    let correct: boolean | null = null;
    if (p.kind === "single") correct = a === p.answer;
    if (p.kind === "multiple")
      correct =
        Array.isArray(a) &&
        JSON.stringify(a) ===
          JSON.stringify([...(p.answer as number[])].sort((a, b) => a - b));
    if (p.kind === "numeric") {
      const s = String(a).trim();
      correct =
        /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s) &&
        Number.isFinite(Number(s)) &&
        Math.abs(Number(s) - (p.answer as number)) <= (p.tolerance ?? 0.001);
    }
    return {
      partId: p.id,
      kind: p.kind,
      score: correct === null ? null : correct ? p.maxScore : 0,
      maxScore: p.maxScore,
      correct,
      reference: p.reference,
      rubric: p.rubric,
    };
  });
}
export function objectiveTotals(grades: PartGrade[]) {
  return {
    objectiveScore: grades.reduce((n, g) => n + (g.score ?? 0), 0),
    objectiveMax: grades
      .filter((g) => g.kind !== "written")
      .reduce((n, g) => n + g.maxScore, 0),
  };
}
export function selfTotal(a: CoreAttempt): number | null {
  return a.selfAssessment
    ? Object.values(a.selfAssessment.scores).reduce((n, s) => n + s, 0)
    : null;
}
export function needsReview(a: CoreAttempt) {
  return (
    a.objectiveScore < a.objectiveMax ||
    (a.grades.some((g) => g.kind === "written") &&
      (!a.selfAssessment ||
        selfTotal(a)! <
          a.grades
            .filter((g) => g.kind === "written")
            .reduce((n, g) => n + g.maxScore, 0)))
  );
}
