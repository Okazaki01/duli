import {
  ArrowUpRight,
  Check,
  Copy,
  FileText,
  PenLine,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { subjects, type Note } from "../../shared/contracts";

import {
  api,
  ApiError,
  shortDate,
  subjectName,
  useWorkspace,
} from "../workspace";
import type {
  NoteTransferPreview,
  NoteTransferResult,
} from "../../shared/note-transfers";
import { transferMessage } from "./NoteTransferPending";
import "./note-transfer.css";
import { readAccountNotes } from "../account-web/api";

type Draft = { title: string; content: string; subject: string };
const emptyDraft = (): Draft => ({
  title: "",
  content: "",
  subject: "general",
});
const draftOf = (note: Note): Draft => ({
  title: note.title,
  content: note.content,
  subject: note.subject,
});

export default function Library() {
  const {
    state,
    noteEdit,
    setNoteEdit,
    noteSearch,
    setNoteSearch,
    refresh,
    go,
    setToast,
    beginMutation,
    endMutation,
    noteDraft: draft,
    setNoteDraft: setDraft,
    noteCreateOperation: createOperation,
  } = useWorkspace();
  const [pending, setPending] = useState("");
  const [problem, setProblem] = useState("");
  const [conflict, setConflict] = useState(false);
  const [accountHint, setAccountHint] = useState(false);
  const [transferPreview, setTransferPreview] =
    useState<NoteTransferPreview | null>(null);
  const [transferAccount, setTransferAccount] = useState("");
  const accountWeb = state.runtime?.mode === "account-web";
  const [webNotes, setWebNotes] = useState<Note[]>(state.notes);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [pageBusy, setPageBusy] = useState(false);
  const pageEpoch = useRef(0);
  const locked = useRef(false);
  const dirty =
    JSON.stringify(draft) !==
    JSON.stringify(noteEdit ? draftOf(noteEdit) : emptyDraft());
  const notes = accountWeb ? webNotes : state.notes;
  const filteredNotes = notes.filter((n) =>
    (n.title + " " + n.content).includes(noteSearch),
  );
  useEffect(() => {
    const changed = () => setTransferPreview(null);
    window.addEventListener("duli-account-changed", changed);
    return () => window.removeEventListener("duli-account-changed", changed);
  }, []);
  useEffect(() => {
    if (!accountWeb) return;
    const epoch = ++pageEpoch.current;
    setWebNotes(state.notes);
    setNextCursor(null);
    setPageBusy(true);
    void readAccountNotes()
      .then((page) => {
        if (epoch !== pageEpoch.current) return;
        setWebNotes(page.items);
        setNextCursor(page.nextCursor);
      })
      .catch((error) => {
        if (epoch === pageEpoch.current) setProblem((error as Error).message);
      })
      .finally(() => {
        if (epoch === pageEpoch.current) setPageBusy(false);
      });
    return () => {
      if (pageEpoch.current === epoch) pageEpoch.current++;
    };
  }, [accountWeb, state.notes]);
  async function loadMore() {
    if (!nextCursor || pageBusy) return;
    const epoch = pageEpoch.current;
    setPageBusy(true);
    try {
      const page = await readAccountNotes(nextCursor);
      if (epoch !== pageEpoch.current) return;
      setWebNotes((current) => {
        const seen = new Set(current.map((note) => note.id));
        return [...current, ...page.items.filter((note) => !seen.has(note.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (error) {
      if (epoch === pageEpoch.current) setProblem((error as Error).message);
    } finally {
      if (epoch === pageEpoch.current) setPageBusy(false);
    }
  }

  async function runExclusive(key: string, task: () => Promise<void>) {
    if (locked.current || !beginMutation()) return;
    locked.current = true;
    setPending(key);
    try {
      await task();
    } finally {
      locked.current = false;
      setPending("");
      endMutation();
    }
  }

  function changeDraft(next: Partial<Draft>) {
    setDraft((current) => ({ ...current, ...next }));
  }

  function selectNote(note: Note | null) {
    if (dirty && !window.confirm("当前笔记草稿尚未保存，确定放弃并切换吗？"))
      return;
    setNoteEdit(note);
    setDraft(note ? draftOf(note) : emptyDraft());
    createOperation.current = null;
    setProblem("");
    setConflict(false);
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    await runExclusive("save", async () => {
      setProblem("");
      setConflict(false);
      const fingerprint = JSON.stringify(draft);
      if (!noteEdit && createOperation.current?.fingerprint !== fingerprint) {
        createOperation.current = { fingerprint, id: crypto.randomUUID() };
      }
      try {
        const saved = await api<Note>(
          "/notes" + (noteEdit ? "/" + encodeURIComponent(noteEdit.id) : ""),
          noteEdit ? "PUT" : "POST",
          noteEdit
            ? { ...draft, revision: noteEdit.revision ?? 1 }
            : { ...draft, operationId: createOperation.current!.id },
        );
        try {
          await refresh();
        } catch {
          // The write succeeded, but a failed read must never discard the draft.
          setNoteEdit(saved);
          setProblem(
            "笔记已保存，但列表暂时无法刷新。内容仍保留在编辑框中，可重试刷新列表。",
          );
          return;
        }
        setNoteEdit(null);
        setDraft(emptyDraft());
        createOperation.current = null;
        setToast("笔记已保存。");
      } catch (e) {
        if (
          e instanceof ApiError &&
          e.status === 409 &&
          (!accountWeb || e.code === "VERSION_CONFLICT")
        ) {
          setConflict(true);
          setProblem(
            "这条笔记已有新版本，当前草稿仍在编辑框中。请刷新列表核对，或将草稿另存为新笔记。",
          );
        } else {
          setProblem((e as Error).message || "保存失败，请重试。");
        }
      }
    });
  }

  async function refreshList() {
    await runExclusive("refresh", async () => {
      try {
        await refresh();
        setProblem("列表已刷新，编辑框中的草稿未改变。");
      } catch (e) {
        setProblem(
          "列表刷新失败，草稿仍保留：" + ((e as Error).message || "请重试。"),
        );
      }
    });
  }

  async function remove(note: Note) {
    if (
      locked.current ||
      !window.confirm(
        `确定删除${accountWeb ? "账号" : "本机"}笔记“${note.title}”吗？`,
      )
    )
      return;
    await runExclusive("delete:" + note.id, async () => {
      try {
        await api("/notes/" + encodeURIComponent(note.id), "DELETE", {
          revision: note.revision ?? 1,
        });
        if (noteEdit?.id === note.id) {
          setNoteEdit(null);
          createOperation.current = null;
        }
        try {
          await refresh();
          setProblem(
            noteEdit?.id === note.id
              ? "笔记已删除，编辑框中的内容仍可另存。"
              : "",
          );
          setToast("笔记已删除。");
        } catch {
          setProblem("笔记已删除，但列表暂时无法刷新。编辑框中的内容未改变。");
        }
      } catch (e) {
        setProblem(
          e instanceof ApiError &&
            e.status === 409 &&
            (!accountWeb || e.code === "VERSION_CONFLICT")
            ? "这条笔记已有新版本，尚未删除。请刷新列表后检查。"
            : (e as Error).message || "删除失败，请重试。",
        );
      }
    });
  }

  async function copyToAccount(note: Note) {
    await runExclusive("copy:" + note.id, async () => {
      setAccountHint(false);
      try {
        const status = await api("/account/status");
        if (!status.authenticated) throw new ApiError("请先登录账号。", 401);
        if (!status.server?.capabilities?.includes("note-exchange-v1")) {
          if (
            !window.confirm(
              `当前服务使用旧版笔记交换。将标题与正文复制到账号“${status.user.displayName}（${status.user.email}）”？重启后无法确认这次复制结果。`,
            )
          )
            return;
          await api(
            "/account/export-note",
            "POST",
            { localId: note.id, revision: note.revision ?? 1 },
            undefined,
            false,
            status.user.id,
          );
          setProblem("已使用旧版服务复制笔记。重启后无法确认这次复制结果。");
          return;
        }
        if (transferPreview)
          await api(
            "/account/note-transfers/cancel",
            "POST",
            { id: transferPreview.id },
            undefined,
            false,
            transferPreview.accountId,
          );
        const preview = await api<NoteTransferPreview>(
          "/account/note-transfers/preview",
          "POST",
          { localId: note.id, revision: note.revision ?? 1 },
          undefined,
          false,
          status.user.id,
        );
        setTransferPreview(preview);
        setTransferAccount(
          `${status.user.displayName}（${status.user.email}）`,
        );
        setProblem("");
      } catch (e) {
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
          setProblem("请先到“账号与设备”登录，再复制这条笔记。");
          setAccountHint(true);
        } else if (e instanceof ApiError && e.code === "ACCOUNT_CHANGED") {
          setProblem(e.message);
          setAccountHint(true);
        } else if (e instanceof ApiError && e.status === 409) {
          setProblem(e.message);
          setAccountHint(true);
        } else {
          setProblem(
            (e as Error).message || "复制失败，请检查账号服务后重试。",
          );
          setAccountHint(true);
        }
      }
    });
  }

  async function confirmTransfer(cancel = false) {
    const preview = transferPreview;
    if (!preview) return;
    await runExclusive("note-transfer", async () => {
      try {
        if (cancel)
          await api(
            "/account/note-transfers/cancel",
            "POST",
            { id: preview.id },
            undefined,
            false,
            preview.accountId,
          );
        else {
          const result = await api<NoteTransferResult>(
            "/account/note-transfers/confirm",
            "POST",
            { id: preview.id, fingerprint: preview.fingerprint },
            undefined,
            false,
            preview.accountId,
          );
          setProblem(transferMessage(result));
          setAccountHint(true);
        }
        setTransferPreview(null);
      } catch (error) {
        setTransferPreview(null);
        setProblem(
          (error as Error).message + "。如果复制结果尚未确认，请到“账号与设备”检查上次操作。",
        );
        setAccountHint(true);
      }
    });
  }

  return (
    <div className="notebook-workspace">
      <header className="notebook-heading">
        <div>
          <h1>我的笔记</h1>
          <span>
            {accountWeb ? "账号笔记" : "本机笔记"} · {notes.length} 篇
          </span>
        </div>
        <details>
          <summary>存储与账号复制</summary>
          <p>
            {accountWeb
              ? "笔记保存在当前账号，科目统一归为综合 / 通用。"
              : "笔记保存在本机。选择一篇已保存笔记后，可预览并主动复制到账号。"}
          </p>
          <button className="text-button" onClick={() => go("account")}>
            账号与设备
            <ArrowUpRight size={14} />
          </button>
        </details>
      </header>
      {problem && (
        <div className="note-feedback" role="status">
          <span>{problem}</span>
          <div className="button-row">
            <button
              className="text-button"
              type="button"
              disabled={!!pending}
              onClick={refreshList}
            >
              刷新列表
            </button>
            {conflict && (
              <button
                className="text-button"
                type="button"
                disabled={!!pending}
                onClick={() => {
                  setNoteEdit(null);
                  createOperation.current = null;
                  setConflict(false);
                  setProblem(
                    accountWeb
                      ? "已保留草稿，可保存为新的账号笔记。"
                      : "已保留草稿，可保存为新的本机笔记。",
                  );
                }}
              >
                另存为新笔记
              </button>
            )}
            {accountHint && (
              <button
                className="text-button"
                type="button"
                onClick={() => go("account")}
              >
                前往账号与设备
              </button>
            )}
          </div>
        </div>
      )}
      {transferPreview && (
        <section
          className="panel note-transfer-preview"
          aria-label="复制笔记预览"
        >
          <h2>预览复制到账号的笔记</h2>
          <p>
            目标服务 <code>{transferPreview.origin}</code>
          </p>
          <p>目标账号 {transferAccount}</p>
          <p>
            本机版本 {transferPreview.localRevision} · 请求{" "}
            {transferPreview.bytes.toLocaleString()} 字节 ·{" "}
            {transferPreview.legacy ? "核对既有交换记录" : "将建立一条账号副本"}
          </p>
          <h3>{transferPreview.title}</h3>
          <pre>{transferPreview.body}</pre>
          <p>本次发送标题和正文。科目保留在本机，其他笔记需分别选择。</p>
          <div className="button-row">
            <button
              className="primary"
              disabled={!!pending}
              onClick={() => confirmTransfer()}
            >
              确认复制此笔记到账号
            </button>
            <button
              className="secondary"
              disabled={!!pending}
              onClick={() => confirmTransfer(true)}
            >
              取消笔记预览
            </button>
          </div>
        </section>
      )}
      <div className="notebook-layout">
        <aside className="note-index">
          <header>
            <h2>全部笔记</h2>
            <button
              className="icon-button"
              aria-label="新建笔记"
              disabled={!!pending}
              onClick={() => selectNote(null)}
            >
              <Plus size={18} />
            </button>
          </header>
          <label className="search-field full">
            <Search size={16} />
            <input
              placeholder="搜索你的笔记"
              value={noteSearch}
              onChange={(e) => setNoteSearch(e.target.value)}
              aria-label="搜索笔记"
            />
          </label>
          {accountWeb && (
            <p className="muted tiny">
              搜索已加载的笔记 · 已加载 {webNotes.length} 条
              {nextCursor ? " · 还有更多笔记" : ""}
            </p>
          )}
          <div className="note-index-list">
            {filteredNotes.map((note) => (
              <button
                className={`note-index-item ${noteEdit?.id === note.id ? "selected" : ""}`}
                key={note.id}
                disabled={!!pending}
                onClick={() => selectNote(note)}
              >
                <span>
                  <FileText size={14} />
                  <small>{subjectName(note.subject)}</small>
                </span>
                <strong>{note.title}</strong>
                <p>
                  {accountWeb
                    ? "选择查看并编辑正文"
                    : note.content.slice(0, 95)}
                </p>
                <time>{shortDate(note.updatedAt)}</time>
              </button>
            ))}
            {!filteredNotes.length && (
              <div className="note-index-empty">
                <FileText size={22} />
                <p>
                  {notes.length
                    ? "没有找到相关笔记"
                    : "在右侧写下第一篇笔记。"}
                </p>
              </div>
            )}
          </div>
          {accountWeb && nextCursor && (
            <button
              className="secondary"
              disabled={pageBusy}
              onClick={() => void loadMore()}
            >
              {pageBusy ? "正在加载…" : "加载更多笔记"}
            </button>
          )}
          <button
            className="note-index-refresh"
            disabled={!!pending}
            onClick={refreshList}
          >
            刷新列表
          </button>
        </aside>
        <section className="manuscript">
          <form onSubmit={save}>
            <header className="manuscript-toolbar">
              <span>
                <PenLine size={14} />
                {noteEdit ? "编辑笔记" : "新建笔记"}
              </span>
              <div>
                {noteEdit && !accountWeb && (
                  <button
                    className="text-button"
                    type="button"
                    disabled={!!pending}
                    onClick={() => copyToAccount(noteEdit)}
                  >
                    <Copy size={14} />
                    复制已保存版本到账号
                  </button>
                )}
                {noteEdit && (
                  <button
                    className="icon-button danger"
                    type="button"
                    aria-label={"删除笔记 " + noteEdit.title}
                    disabled={!!pending}
                    onClick={() => remove(noteEdit)}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
                <button className="primary" type="submit" disabled={!!pending}>
                  <Check size={15} />
                  {pending === "save" ? "正在保存…" : "保存笔记"}
                </button>
              </div>
            </header>
            <div className="manuscript-page">
              <label className="manuscript-title">
                标题
                <input
                  name="title"
                  value={draft.title}
                  onChange={(event) =>
                    changeDraft({ title: event.target.value })
                  }
                  placeholder="写下这篇笔记的标题"
                  maxLength={120}
                  required
                  disabled={!!pending}
                />
              </label>
              <div className="manuscript-meta">
                <label>
                  科目
                  <select
                    name="subject"
                    value={draft.subject}
                    onChange={(event) =>
                      changeDraft({ subject: event.target.value })
                    }
                    disabled={!!pending || accountWeb}
                  >
                    <option value="general">综合 / 通用</option>
                    {!accountWeb &&
                      subjects.map((subject) => (
                        <option value={subject.id} key={subject.id}>
                          {subject.name}
                        </option>
                      ))}
                  </select>
                </label>
                <span>
                  {noteEdit ? shortDate(noteEdit.updatedAt) : "尚未保存"}
                </span>
              </div>
              <label className="manuscript-body">
                正文
                <textarea
                  name="content" aria-label="正文"
                  rows={15}
                  value={draft.content}
                  onChange={(event) =>
                    changeDraft({ content: event.target.value })
                  }
                  placeholder="整理你的理解、疑问和复盘…"
                  maxLength={20000}
                  required
                  disabled={!!pending}
                />
              </label>
            </div>
            <footer className="manuscript-status">
              <span>{draft.content.length.toLocaleString()} 字符</span>
              <span>
                {dirty ? "有未保存修改" : noteEdit ? "已保存" : "新笔记"}
              </span>
              {noteEdit && (
                <button
                  type="button"
                  disabled={!!pending}
                  onClick={() => selectNote(null)}
                >
                  取消编辑
                </button>
              )}
            </footer>
          </form>
        </section>
      </div>
    </div>
  );
}
