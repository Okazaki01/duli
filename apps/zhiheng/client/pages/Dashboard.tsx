import { useMemo } from "react";
import { subjects, type SubjectId } from "../../shared/contracts";
import { useWorkspace } from "../workspace";
import { Overview } from "../instrument/home/overview";
import { reportFromState } from "../instrument/home/mastery-data";
import "../instrument/home/home.css";
import "../instrument/home/mastery.css";

const order: SubjectId[] = [
  "accounting",
  "audit",
  "finance",
  "tax",
  "law",
  "strategy",
];

export default function Dashboard() {
  const workspace = useWorkspace(),
    state = workspace.state,
    core = state.learningCore;
  const books = useMemo(
    () =>
      [...subjects]
        .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
        .map((subject) => {
          const book = core?.catalog.books.find(
            (item) => item.id === subject.id,
          );
          const completed = book
            ? core!.reading.filter(
                (record) =>
                  record.bookId === book.id &&
                  record.sha256 === book.sha256 &&
                  record.completed &&
                  book.chapters.some(
                    (chapter) => chapter.id === record.chapterId,
                  ),
              ).length
            : 0;
          const total = book?.chapters.length ?? 0;
          return {
            id: subject.id,
            name: subject.name,
            completed,
            total,
            percent: total ? Math.round((completed * 100) / total) : 0,
          };
        }),
    [core],
  );
  const report = useMemo(() => reportFromState(state), [state]);

  const matchingReads =
    core?.reading
      .filter((record) => {
        const book = core.catalog.books.find(
          (item) => item.id === record.bookId && item.sha256 === record.sha256,
        );
        return (
          Number.isFinite(Date.parse(record.updatedAt)) &&
          book?.chapters.some((chapter) => chapter.id === record.chapterId)
        );
      })
      .sort(
        (a, b) =>
          Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
          b.id.localeCompare(a.id),
      ) ?? [];
  const lastRead =
    state.profile.stage === "professional" ? matchingReads[0] : undefined;
  const lastBook = core?.catalog.books.find(
    (book) => book.id === lastRead?.bookId,
  );
  const selectedBook =
    state.profile.stage === "professional"
      ? (lastBook ??
        core?.catalog.books.find((book) =>
          state.profile.subjects.some((subject) => subject === book.id),
        ) ??
        core?.catalog.books[0])
      : undefined;
  const nextChapter =
    selectedBook?.chapters.find(
      (chapter) => chapter.id === lastRead?.chapterId,
    ) ??
    selectedBook?.chapters.find(
      (chapter) =>
        !core?.reading.some(
          (record) =>
            record.bookId === selectedBook.id &&
            record.chapterId === chapter.id &&
            record.sha256 === selectedBook.sha256 &&
            record.completed,
        ),
    ) ??
    selectedBook?.chapters[0];
  const nextLesson =
    state.studyHub?.lessons.find(
      (lesson) => lesson.id === state.studyHub?.lastLessonId,
    ) ?? state.studyHub?.lessons[0];
  const selectedProgress = books.find((item) => item.id === selectedBook?.id);
  function read(id: string) {
    const book = core?.catalog.books.find((item) => item.id === id);
    if (book) workspace.openTextbookReference({ bookId: book.id });
    else {
      workspace.setSubject(id as SubjectId);
      workspace.go(state.runtime?.mode === "account-web" ? "study" : "learn");
    }
  }
  function openResume() {
    if (selectedBook && nextChapter) {
      workspace.openTextbookReference({
        bookId: selectedBook.id,
        chapterId: nextChapter.id,
        page: nextChapter.startPage,
      });
      return;
    }
    if (nextLesson && state.runtime?.mode !== "account-web") {
      void workspace.openLesson(nextLesson.id);
      return;
    }
    workspace.go(
      state.profile.stage === "comprehensive" ? "practice" : "study",
    );
  }
  const resume =
    selectedBook && nextChapter
      ? {
          name:
            subjects.find((subject) => subject.id === selectedBook.id)?.name ??
            selectedBook.title,
          chapter: nextChapter.title,
          detail: `${core?.catalog.year ?? state.profile.targetYear} 年教材 · 第 ${nextChapter.number} 章 · 约 ${nextChapter.estimatedMinutes} 分钟`,
          progress: `${selectedProgress?.completed ?? 0} / ${selectedProgress?.total ?? 0} 章`,
          fraction: selectedProgress?.total
            ? selectedProgress.completed / selectedProgress.total
            : 0,
          action: lastRead ? "继续阅读" : "开始阅读",
        }
      : nextLesson
        ? {
            name: "基础知识卡",
            chapter: nextLesson.title,
            detail: nextLesson.summary,
            progress: `${state.studyHub?.completedLessons ?? 0} / ${state.studyHub?.totalLessons ?? 0} 张`,
            fraction: state.studyHub?.totalLessons
              ? state.studyHub.completedLessons / state.studyHub.totalLessons
              : 0,
            action: "打开知识卡",
          }
        : {
            name:
              state.profile.stage === "comprehensive" ? "综合阶段" : "学习内容",
            chapter: "选择学习起点",
            detail: "选择资料和练习，建立自己的学习记录。",
            progress: "暂无记录",
            fraction: 0,
            action:
              state.profile.stage === "comprehensive" ? "进入练习" : "打开教材",
          };
  return (
    <Overview
      books={books}
      report={report}
      read={read}
      openResume={openResume}
      resume={resume}
    />
  );
}
