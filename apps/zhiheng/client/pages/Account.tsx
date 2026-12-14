import { Check, Copy, Laptop, LogOut, RefreshCw, Server, Trash2, UserRound } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Note } from "../../shared/contracts";
import { noteWriteRequestSchema } from "../../../../packages/contracts/src/note-write";
import type { NoteWriteReceipt, NoteWriteRequest, NoteWriteResult } from "../../shared/note-writes";
import { accountOriginSchema, type AccountConnection, type AccountStatus } from "../../shared/account-connection";
import { Empty, Heading } from "../components/ui";
import { api, ApiError, shortDate, useWorkspace, type AccountNote } from "../workspace";
import "./account-connection.css";
import CloudProfilePanel from './CloudProfilePanel';
import CloudPlanPanel from './CloudPlanPanel';
import CloudReadingPanel from './CloudReadingPanel';
import CloudHistoryPanel from './CloudHistoryPanel';
import ContinuousSyncPanel from './ContinuousSyncPanel';
import CloudSecurityPanel from './CloudSecurityPanel';
import CloudFeedbackPanel from './CloudFeedbackPanel';
import CloudNotificationsPanel from './CloudNotificationsPanel';
import NoteSyncPanel from './NoteSyncPanel';
import NoteTransferPendingPanel from './NoteTransferPending';
import NoteWriteRecovery, { noteWriteReceiptMessage, type UncertainNoteWrite } from './NoteWriteRecovery';

type Session = { id: string; deviceLabel: string; createdAt: string; lastSeenAt: string; current: boolean };
type Draft = { title: string; body: string };
const emptyDraft = (): Draft => ({ title: "", body: "" });
const draftOf = (note: AccountNote): Draft => ({ title: note.title, body: note.body });
const errorText = (error: unknown, fallback: string) => (error as Error)?.message || fallback;
const connectionSource = { runtime: "启动参数", environment: "环境配置", saved: "已保存设置", default: "默认设置" } as const;
// Preserve the exact request across page navigation if the local HTTP reply is lost before it can be read.
const uncertainNoteWrites = new Map<string, UncertainNoteWrite>();

export default function Account() {
  const { refresh, setToast, beginMutation, endMutation, go, accountNoteEdit: editing, setAccountNoteEdit: setEditing,
    accountNoteDraft: draft, setAccountNoteDraft: setDraft, accountCreateOperation: createOperation,
    accountDraftOwner, setAccountDraftOwner } = useWorkspace();
  const [status, setStatus] = useState<AccountStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState("");
  const [connection, setConnection] = useState<AccountConnection | null>(null);
  const [connectionInput, setConnectionInput] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [connectionConflict, setConnectionConflict] = useState(false);
  const [mode, setMode] = useState<"login" | "register">("login");
  const [authError, setAuthError] = useState("");
  const [ticketEntry, setTicketEntry] = useState<{ ticketId: string; nonce: string; accountId: string; origin: string }>();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState("");
  const [notes, setNotes] = useState<AccountNote[]>([]);
  const [notePage, setNotePage] = useState(1), [nextCursor, setNextCursor] = useState<string | null>(null);
  const noteCursors = useRef<(string | undefined)[]>([undefined]);
  const noteReads = useRef(0);
  const [notesLoading, setNotesLoading] = useState(false);
  const [notesError, setNotesError] = useState("");
  const [noteMessage, setNoteMessage] = useState("");
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState("");
  const [noteWriteGate, setNoteWriteGate] = useState<{ scope: string; refreshKey: number; state: 'checking' | 'pending' | 'clear' }>({ scope: '', refreshKey: -1, state: 'checking' });
  const [noteWriteRefresh, setNoteWriteRefresh] = useState(0);
  const [, setUncertainVersion] = useState(0);
  const locked = useRef(false);
  const generation = useRef(0);
  const connectionEdited = useRef(false);
  const connectionRevision = useRef(0);
  const currentDraft = useRef({ draft, editing });
  currentDraft.current = { draft, editing };
  const dirty = JSON.stringify(draft) !== JSON.stringify(editing ? draftOf(editing) : emptyDraft());
  const directWrite = status?.server?.capabilities?.includes('note-write-v1') === true;
  const accountId = status?.user?.id ?? '';
  const writeScope = status?.authenticated && accountId ? status.connection.activeOrigin + '|' + accountId : '';
  const uncertainWrite = writeScope ? uncertainNoteWrites.get(writeScope) ?? null : null;
  const writeBlocked = !!uncertainWrite || !writeScope || noteWriteGate.scope !== writeScope || noteWriteGate.refreshKey !== noteWriteRefresh || noteWriteGate.state !== 'clear';

  function rememberUncertain(scope: string, item: UncertainNoteWrite) {
    uncertainNoteWrites.set(scope, item);
    setUncertainVersion(value => value + 1);
  }
  function forgetUncertain(scope: string, operationId: string) {
    if (uncertainNoteWrites.get(scope)?.request.operationId === operationId) {
      uncertainNoteWrites.delete(scope);
      setUncertainVersion(value => value + 1);
    }
  }

  useEffect(() => {
    const onRecoveryRetired = (event: Event) => {
      const detail = (event as CustomEvent<{ domain?: string; operationId?: string; origin?: string; accountId?: string }>).detail;
      if (!writeScope || detail?.domain !== 'note-write' || !detail.operationId ||
        !detail.origin || !detail.accountId || detail.origin + '|' + detail.accountId !== writeScope) return;
      if (uncertainNoteWrites.get(writeScope)?.request.operationId === detail.operationId) forgetUncertain(writeScope, detail.operationId);
      setNoteWriteRefresh(value => value + 1);
    };
    window.addEventListener('duli-recovery-retired', onRecoveryRetired);
    return () => window.removeEventListener('duli-recovery-retired', onRecoveryRetired);
  }, [writeScope]);

  function receiveConnection(next: AccountConnection) {
    setConnection(next);
    if (!connectionEdited.current) {
      setConnectionInput(next.configuredOrigin);
      connectionRevision.current = next.revision;
    }
  }

  async function loadSessions(ticket = generation.current) {
    setSessionsLoading(true);
    setSessionsError("");
    try {
      const response = await api<{ items: Session[] }>("/account/sessions");
      if (ticket === generation.current) setSessions(response.items);
    } catch (e) {
      if (ticket === generation.current) setSessionsError(errorText(e, "设备列表加载失败。"));
    } finally {
      if (ticket === generation.current) setSessionsLoading(false);
    }
  }

  async function loadNotes(ticket = generation.current, cursor?: string, page = 1, paged = status?.server?.capabilities?.includes('note-exchange-v1') === true, fixedAccountId = status?.user?.id) {
    const read = ++noteReads.current;
    setNotesLoading(true);
    setNotesError("");
    try {
      const response = await api<{ items: AccountNote[]; nextCursor?: string | null }>(paged ? '/account/notes-page' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : '') : '/account/notes', 'GET', undefined, undefined, false, fixedAccountId);
      if (ticket === generation.current && read === noteReads.current) {
        setNotes(response.items); setNotePage(page); setNextCursor(response.nextCursor ?? null);
        noteCursors.current = [...noteCursors.current.slice(0, page - 1), cursor];
      }
    } catch (e) {
      if (ticket === generation.current && read === noteReads.current) setNotesError(errorText(e, "账号笔记加载失败。"));
    } finally {
      if (ticket === generation.current && read === noteReads.current) setNotesLoading(false);
    }
  }

  async function refreshStatus() {
    const ticket = ++generation.current;
    setStatusLoading(true);
    setStatusError("");
    try {
      const next = await api<AccountStatus>("/account/status");
      if (ticket !== generation.current) return;
      setStatus(next);
      setNoteWriteRefresh(value => value + 1);
      receiveConnection(next.connection);
      if (next.available && next.authenticated) {
        if(accountDraftOwner && accountDraftOwner !== next.user?.id) clearAccountData();
        setAccountDraftOwner(next.user?.id ?? null);
        void loadSessions(ticket);
        void loadNotes(ticket, undefined, 1, next.server?.capabilities?.includes('note-exchange-v1') === true, next.user?.id);
      } else {
        setSessions([]);
        setNotes([]);
        setSessionsLoading(false);
        setNotesLoading(false);
      }
    } catch (e) {
      if (ticket !== generation.current) return;
      setStatus(null);
      setStatusError(errorText(e, "账号服务暂时无法连接。"));
      try {
        const next = await api<AccountConnection>("/account/connection");
        if (ticket === generation.current) receiveConnection(next);
      } catch (connectionFailure) {
        if (ticket === generation.current) setConnectionError(errorText(connectionFailure, "连接设置暂时无法读取。"));
      }
    } finally {
      if (ticket === generation.current) setStatusLoading(false);
    }
  }

  useEffect(() => {
    void refreshStatus();
    const changed=()=>{setTicketEntry(undefined); void refreshStatus();};
    window.addEventListener('duli-account-changed',changed);
    return () => { generation.current += 1;window.removeEventListener('duli-account-changed',changed); };
  }, []);

  async function runExclusive(key: string, task: () => Promise<void>) {
    if (locked.current || !beginMutation()) return;
    locked.current = true;
    setPending(key);
    try { await task(); } finally { locked.current = false; setPending(""); endMutation(); }
  }

  function clearAccountData() {
    setAccountDraftOwner(null);
    setSessions([]);
    setNotes([]);
    noteReads.current++; setNotePage(1); setNextCursor(null); noteCursors.current = [undefined];
    setEditing(null);
    setDraft(emptyDraft());
    setNotesError("");
    setSessionsError("");
    setNoteMessage("");
    setConflict(false);
    createOperation.current = null;
  }

  function editConnection(value: string) {
    connectionEdited.current = true;
    setConnectionInput(value);
    setConnectionError("");
  }

  async function reloadConnection() {
    try {
      const next = await api<AccountConnection>("/account/connection");
      setConnection(next);
      connectionRevision.current = next.revision;
      if (!connectionEdited.current) setConnectionInput(next.configuredOrigin);
      setConnectionConflict(false);
      setConnectionError("");
    } catch (error) {
      setConnectionError(errorText(error, "连接设置暂时无法读取。"));
    }
  }

  async function saveConnection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!connection || !connection.editable || locked.current) return;
    const parsed = accountOriginSchema.safeParse(connectionInput);
    if (!parsed.success) {
      setConnectionError("请输入完整的 HTTPS 服务地址，本机服务可使用 127.0.0.1 的 HTTP 地址。");
      return;
    }
    if (!connection.configurationError && parsed.data === connection.configuredOrigin && connectionRevision.current === connection.revision) {
      connectionEdited.current = false;
      setConnectionInput(parsed.data);
      setConnectionError("");
      return;
    }
    const confirmation = dirty
      ? "草稿还没有保存。切换连接会退出账号并清除这份草稿，继续吗？"
      : "切换服务将退出当前账号并清除账号授权，重启独砺后生效。确定继续吗？";
    if (!window.confirm(confirmation)) return;
    await runExclusive("connection", async () => {
      setConnectionError("");
      try {
        const next = await api<AccountConnection>("/account/connection", "PUT", {
          origin: parsed.data, expectedRevision: connectionRevision.current, confirmSignOut: true,
        });
        generation.current += 1;
        connectionEdited.current = false;
        connectionRevision.current = next.revision;
        setConnection(next);
        setConnectionInput(next.configuredOrigin);
        setConnectionConflict(false);
        clearAccountData();
        setStatus(current => current ? { ...current, available: false, authenticated: false, user: undefined, connection: next } : null);
        setToast(next.restartRequired ? "服务地址已保存，请重启独砺。" : "服务地址已恢复，正在检查连接。");
        await refreshStatus();
      } catch (error) {
        if (error instanceof ApiError && error.code === "ACCOUNT_CONNECTION_CHANGED") {
          setConnectionConflict(true);
          setConnectionError("服务设置已在其他窗口更改。请重新核对当前设置，你输入的地址会保留。");
        } else {
          setConnectionError(errorText(error, "服务地址保存失败，请重试。"));
        }
      }
    });
  }

  async function authenticate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fields = new FormData(form);
    await runExclusive("auth", async () => {
      setAuthError("");
      try {
        await api("/account/" + mode, "POST", {
          email: fields.get("email"),
          password: fields.get("password"),
          ...(mode === "login" && String(fields.get("adminCode") ?? "").trim()
            ? { adminCode: String(fields.get("adminCode")).trim() }
            : {}),
          ...(mode === "register" ? { displayName: fields.get("displayName") } : {}),
        });
        form.reset();
        await refreshStatus();
        setToast(mode === "register" ? "账号已创建并登录。" : "已登录账号。");
      } catch (e) {
        setAuthError(errorText(e, "操作失败，请重试。"));
      }
    });
  }

  async function logout() {
    if (dirty && !window.confirm("账号笔记草稿尚未保存。退出将清除该草稿，确定继续吗？")) return;
    await runExclusive("logout", async () => {
      try {
        await api("/account/logout", "POST", {});
        generation.current += 1;
        clearAccountData();
        await refreshStatus();
        setToast("已退出账号，本机学习数据仍在。");
      } catch (e) {
        setAuthError(errorText(e, "退出失败，请重试。"));
      }
    });
  }

  async function revoke(session: Session) {
    if (locked.current || !window.confirm(session.current
      ? dirty ? "账号笔记草稿尚未保存。撤销当前设备将退出账号并清除草稿，确定继续吗？" : "确定撤销当前设备？这将退出当前账号。"
      : `确定撤销设备“${session.deviceLabel}”吗？`)) return;
    await runExclusive("session:" + session.id, async () => {
      try {
        await api("/account/sessions/" + encodeURIComponent(session.id), "DELETE");
        if (session.current) {
          generation.current += 1;
          clearAccountData();
          await refreshStatus();
          setToast("当前设备已退出账号。");
        } else {
          setSessions((current) => current.filter((item) => item.id !== session.id));
          setToast("设备已撤销。");
        }
      } catch (e) {
        setSessionsError(errorText(e, "撤销设备失败，请重试。"));
      }
    });
  }

  function selectNote(note: AccountNote | null) {
    if (dirty && !window.confirm("当前账号笔记草稿尚未保存，确定放弃并切换吗？")) return;
    setEditing(note);
    setDraft(note ? draftOf(note) : emptyDraft());
    createOperation.current = null;
    setNoteMessage("");
    setConflict(false);
  }

  async function writeDirect(request: NoteWriteRequest, targetTitle: string, submitted?: { draft: Draft; editing: AccountNote | null }) {
    const scope = writeScope, fixedAccountId = accountId, ticket = generation.current;
    if (!scope || writeBlocked || uncertainNoteWrites.has(scope)) return;
    const parsed = noteWriteRequestSchema.safeParse(request);
    if (!parsed.success) {
      setNoteMessage('标题不能为空，且笔记不能包含无法存储的字符。请检查后再保存。');
      return;
    }
    const original: UncertainNoteWrite = { request: parsed.data, targetTitle };
    rememberUncertain(scope, original);
    setNoteWriteGate({ scope, refreshKey: noteWriteRefresh, state: 'checking' });
    try {
      const result = await api<NoteWriteResult>('/account/note-writes', 'POST', original, undefined, false, fixedAccountId);
      if (result.status === 'UNKNOWN') {
        if (ticket === generation.current) setNoteMessage("写入结果尚未确认。上次操作已保留，请在写入恢复区核对；不会自动重试。");
        return;
      }
      const receipt = result.receipt;
      if (receipt.operationId !== parsed.data.operationId || receipt.kind !== parsed.data.kind) throw new Error("返回的操作结果与上次操作不一致，上次操作继续保留。");
      // A delivered receipt remains available in the local service until it is acknowledged.
      if (ticket !== generation.current) return;
      forgetUncertain(scope, receipt.operationId);
      setNoteMessage(noteWriteReceiptMessage(receipt));
      setConflict(receipt.status === 'REJECTED' && (receipt.code === 'VERSION_CONFLICT' || receipt.code === 'NOT_FOUND') && parsed.data.kind === 'update');
      if (receipt.status === 'APPLIED') {
        await loadNotes(ticket, undefined, 1, status?.server?.capabilities?.includes('note-exchange-v1') === true, fixedAccountId);
        if (ticket !== generation.current) return;
        const current = currentDraft.current;
        if (submitted && JSON.stringify(current.draft) === JSON.stringify(submitted.draft) &&
          current.editing?.id === submitted.editing?.id && current.editing?.revision === submitted.editing?.revision) {
          setEditing(null);
          setDraft(emptyDraft());
          createOperation.current = null;
        } else if (parsed.data.kind === 'delete' && current.editing?.id === parsed.data.noteId && current.editing.revision === parsed.data.expectedRevision) {
          setEditing(null);
          createOperation.current = null;
          setNoteMessage('账号笔记已删除，编辑框中的内容仍可另存。');
        }
        setToast(parsed.data.kind === 'delete' ? '账号笔记已删除。' : '账号笔记已保存。');
      }
      try {
        await api('/account/note-writes/acknowledge', 'POST', {
          operationId: receipt.operationId, requestHash: receipt.requestHash,
        }, undefined, false, fixedAccountId);
      } catch {
        if (ticket === generation.current) setNoteMessage(noteWriteReceiptMessage(receipt) + ' 已收到结果，但确认状态暂不可用；请在恢复区核对。');
      }
    } catch (error) {
      if (ticket === generation.current) setNoteMessage(errorText(error, '未收到写入结果。') + " 上次操作会保留，请在写入恢复区核对。");
    } finally {
      if (ticket === generation.current) setNoteWriteRefresh(value => value + 1);
    }
  }

  async function recoveredNoteWrite(receipt: NoteWriteReceipt, request: NoteWriteRequest) {
    const ticket = generation.current;
    setNoteMessage(noteWriteReceiptMessage(receipt));
    setConflict(receipt.status === 'REJECTED' && (receipt.code === 'VERSION_CONFLICT' || receipt.code === 'NOT_FOUND') && request.kind === 'update' &&
      currentDraft.current.editing?.id === request.noteId && currentDraft.current.editing.revision === request.expectedRevision);
    if (receipt.status === 'APPLIED') {
      // A receipt describes a historical action, not the latest cloud contents.
      await loadNotes(ticket, undefined, 1, status?.server?.capabilities?.includes('note-exchange-v1') === true, accountId);
      if (ticket !== generation.current) return;
      const current = currentDraft.current;
      const sameTarget = request.kind === 'create' ? !current.editing : request.kind === 'update' &&
        current.editing?.id === request.noteId && current.editing.revision === request.expectedRevision;
      if (request.kind !== 'delete' && sameTarget && current.draft.title.trim() === request.title && current.draft.body === request.body) {
        setEditing(null); setDraft(emptyDraft()); createOperation.current = null;
      }
      if (ticket === generation.current && request.kind === 'delete' && currentDraft.current.editing?.id === request.noteId &&
        currentDraft.current.editing.revision === request.expectedRevision) {
        setEditing(null);
        createOperation.current = null;
        setNoteMessage('原删除请求已确认成功，编辑框中的内容仍可另存。');
      }
    }
  }

  function restoreRejectedDraft(request: NoteWriteRequest) {
    if (request.kind === 'delete') return;
    const current = currentDraft.current.draft;
    if ((current.title || current.body) && !window.confirm('编辑框已有内容。是否用这份保存的原稿替换编辑框？原稿仍会保留在恢复区。')) return;
    setEditing(null); setDraft({ title: request.title, body: request.body }); createOperation.current = null;
    setNoteMessage('原稿已载入编辑框，可核对后另存为新的账号笔记。'); setConflict(false);
  }

  async function saveNote(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (writeBlocked) return;
    await runExclusive("save-note", async () => {
      setNoteMessage("");
      setConflict(false);
      if (directWrite) {
        const snapshot = { draft: { ...draft }, editing };
        const operationId = crypto.randomUUID();
        const request: NoteWriteRequest = editing
          ? { kind: 'update', operationId, noteId: editing.id, expectedRevision: editing.revision, ...draft }
          : { kind: 'create', operationId, ...draft };
        await writeDirect(request, editing?.title || draft.title, snapshot);
        return;
      }
      const fingerprint = JSON.stringify(draft);
      if (!editing && createOperation.current?.fingerprint !== fingerprint) {
        createOperation.current = { fingerprint, id: crypto.randomUUID() };
      }
      try {
        const response = await api<{ item: AccountNote }>(
          "/account/notes" + (editing ? "/" + encodeURIComponent(editing.id) : ""),
          editing ? "PUT" : "POST",
          editing ? { ...draft, revision: editing.revision } : { ...draft, operationId: createOperation.current!.id },
        );
        await loadNotes();
        setEditing(null);
        setDraft(emptyDraft());
        createOperation.current = null;
        setToast("账号笔记已保存。");
      } catch (e) {
        if (e instanceof ApiError && e.code === 'ACCOUNT_CHANGED') {
          setNoteMessage(e.message);
        } else if (e instanceof ApiError && e.code === "VERSION_CONFLICT") {
          setConflict(true);
          setNoteMessage("这条账号笔记已有新版本，草稿仍在编辑框中。请刷新列表核对，或另存为新笔记。");
        } else {
          setNoteMessage(errorText(e, "保存失败，请重试。"));
        }
      }
    });
  }

  async function deleteNote(note: AccountNote) {
    if (locked.current || writeBlocked || !window.confirm(`确定删除账号笔记“${note.title}”吗？`)) return;
    await runExclusive("delete:" + note.id, async () => {
      if (directWrite) {
        await writeDirect({ kind: 'delete', operationId: crypto.randomUUID(), noteId: note.id, expectedRevision: note.revision }, note.title);
        return;
      }
      try {
        await api("/account/notes/" + encodeURIComponent(note.id), "DELETE", { revision: note.revision });
        setNotes((current) => current.filter((item) => item.id !== note.id));
        if (editing?.id === note.id) {
          setEditing(null);
          createOperation.current = null;
          setNoteMessage("账号笔记已删除，编辑框中的内容仍可另存。");
        }
        setToast("账号笔记已删除。");
      } catch (e) {
        setNoteMessage(e instanceof ApiError && e.code === "VERSION_CONFLICT"
          ? "这条账号笔记已有新版本，尚未删除。请刷新列表后检查。"
          : errorText(e, "删除失败，请重试。"));
      }
    });
  }

  async function copyToLocal(note: AccountNote) {
    await runExclusive("copy:" + note.id, async () => {
      try {
        const response = await api<{ note: Note; created: boolean }>("/account/import-note", "POST", {
          cloudId: note.id, expectedRevision: note.revision,
        });
        try {
          await refresh();
          setNoteMessage("");
          setToast(response.created ? "已复制到本机笔记。" : "该版本已复制过，本机未重复新增。");
        } catch {
          setNoteMessage("复制请求已完成，但本机列表暂时无法刷新。请稍后前往笔记刷新列表。");
        }
      } catch (e) {
        setNoteMessage(e instanceof ApiError && e.code === "VERSION_CONFLICT"
          ? "这条账号笔记已有新版本。请刷新列表后再复制。"
          : errorText(e, "复制失败，请重试。"));
      }
    });
  }

  const available = status?.available;
  return (
    <>
      <Heading eyebrow="ACCOUNT & DEVICES" title="账号与设备" description="登录后可同步学习资料、管理设备。你也可以直接开始本机学习。" />
      <div className="notice">
        你选择哪些内容，就同步哪些内容。自动同步可在登录后单独开启。
      </div>
      <section className="panel account-connection" aria-labelledby="account-connection-title">
        <div className="account-connection__heading">
          <div><h2 id="account-connection-title"><Server size={17} />账号服务连接</h2>
            <p>连接账号服务，使用多设备同步。</p></div>
          {connection && <span className="pill">{connection.configurationError ? "设置异常" : connection.restartRequired ? "等待重启" : status?.available ? "已连接" : "未连接"}</span>}
        </div>
        {connection ? <>
          <details className="ux-advanced"><summary>更改服务地址与查看连接详情</summary>
          <div className="account-connection__details">
            {connection.configurationError ? <p><span>连接状态</span><strong>服务地址配置有误</strong></p>
              : <p><span>当前使用</span><strong>{connection.activeOrigin}</strong></p>}
            {connection.restartRequired && <p><span>重启后使用</span><strong>{connection.configuredOrigin}</strong></p>}
            <p><span>设置来源</span><strong>{connectionSource[connection.source]}</strong></p>
            {status?.available && <p><span>服务版本</span><strong>{status.server?.releaseId || "当前服务未提供"}</strong></p>}
            {status?.server?.apiProtocol && <p><span>接口版本</span><strong>{status.server.apiProtocol}</strong></p>}
          </div>
          {connection.editable ? <form onSubmit={saveConnection} className="account-connection__form">
            <label htmlFor="account-origin">服务地址
              <input id="account-origin" type="url" value={connectionInput} onChange={event => editConnection(event.target.value)}
                placeholder="https://api.duli-ai.cn" maxLength={2048} required disabled={!!pending} spellCheck={false} autoComplete="url" />
            </label>
            <div className="account-connection__actions">
              <button className="secondary" type="button" disabled={!!pending} onClick={() => editConnection("https://api.duli-ai.cn")}>使用独砺云端</button>
              <button className="secondary" type="button" disabled={!!pending} onClick={() => editConnection("http://127.0.0.1:4317")}>使用本机服务</button>
              <button className="primary" type="submit" disabled={!!pending}>{pending === "connection" ? "正在保存…" : "保存服务地址"}</button>
            </div>
            <small>保存新的地址后，请重启独砺以完成切换。</small>
          </form> : <p className="account-connection__managed">服务地址由{connectionSource[connection.source]}管理，可联系配置人员协助更改。</p>}
          </details>
        </> : <p className="account-connection__managed">{statusLoading ? "正在读取连接设置…" : "连接设置暂时无法读取。"}</p>}
        {connectionError && <div className="account-error" role="alert">{connectionError}
          {connectionConflict && <button className="text-button" type="button" disabled={!!pending} onClick={reloadConnection}>重新核对当前设置</button>}
        </div>}
      </section>
      {connection?.restartRequired ? <section className="panel account-status" role="status">
        <div className="account-status-icon"><RefreshCw size={23} /></div>
        <div><h2>重启后连接新服务</h2><p>服务地址已保存。请重启独砺，再登录账号。</p></div>
      </section>
        : statusLoading ? <section className="panel account-status" role="status">正在连接账号服务…</section>
        : !available ? <section className="panel account-status">
          <div className="account-status-icon"><UserRound size={23} /></div>
          <div><h2>账号服务暂未连接</h2>
            <p>{status?.message || statusError || "请确认账号服务已启动后重试。"}</p>
            <p>可展开上方连接详情检查服务地址，或先使用本机学习。</p>
            <button className="secondary" type="button" onClick={refreshStatus}><RefreshCw size={15} />重试连接</button>
            <button className="primary" type="button" onClick={() => go('dashboard')}>先开始学习</button>
          </div>
        </section>
        : !status?.authenticated ? <div className="two-column">
          <section className="panel form-panel">
            <div className="account-tabs" aria-label="账号操作">
              <button type="button" className={mode === "login" ? "selected" : ""} onClick={() => { setMode("login"); setAuthError(""); }}>登录</button>
              <button type="button" className={mode === "register" ? "selected" : ""} onClick={() => { setMode("register"); setAuthError(""); }}>注册</button>
            </div>
            <h2>{mode === "login" ? "登录你的账号" : "创建账号"}</h2>
            <form onSubmit={authenticate}>
              {mode === "register" && <label>称呼<input name="displayName" maxLength={40} required disabled={!!pending} autoComplete="nickname" /></label>}
              <label>{mode === "register" ? "邮箱" : "邮箱或登录名"}<input name="email" type={mode === "register" ? "email" : "text"} required maxLength={254} disabled={!!pending} autoComplete={mode === "register" ? "email" : "username"} /></label>
              <label>密码<input name="password" type="password" required minLength={mode === "register" ? 12 : undefined} maxLength={128}
                disabled={!!pending} autoComplete={mode === "register" ? "new-password" : "current-password"} />
                {mode === "register" && <small>请使用 12–128 个字符。</small>}
              </label>
              {mode === "login" && <details className="ux-advanced" open={authError.includes("验证码") || undefined}><summary>管理员登录</summary><label>管理员验证码
                <input name="adminCode" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" minLength={8} maxLength={8}
                  disabled={!!pending} placeholder="普通账号可留空" />
                <small>管理员请填写服务器管理网页显示的当期8位验证码。</small>
              </label></details>}
              {authError && <p className="account-error" role="alert">{authError}</p>}
              <button className="primary" type="submit" disabled={!!pending}><Check size={16} />{pending === "auth" ? "正在处理…" : mode === "login" ? "登录" : "注册并登录"}</button>
            </form>
          </section>
          <section className="panel account-intro">
            <span className="pill">可选账号服务</span>
            <h2>先学习，随时再登录</h2>
            <p>登录用于多设备同步。本机教材、练习和笔记可以直接使用。</p>
            <p>当前服务：{status.serviceLabel}。退出账号不会删除本机数据。</p>
            {status.message && <p>{status.message}</p>}
          </section>
        </div> : <>
          <section className="panel account-summary">
            <div className="account-identity"><span className="account-status-icon"><UserRound size={21} /></span>
              <div><h2>{status.user?.displayName || "已登录账号"}</h2><p>{status.user?.email}</p><small>{status.serviceLabel}</small></div>
            </div>
            <button className="secondary" type="button" disabled={!!pending} onClick={logout}><LogOut size={15} />退出登录</button>
          </section>
          {authError && <p className="account-error" role="alert">{authError}</p>}
          <details className="ux-section"><summary>学习资料备份与同步</summary>
            <p>选择要上传或下载的内容，先预览，再确认。自动同步可以单独开启。</p>
          {status.user && <CloudProfilePanel key={status.user.id + status.connection.activeOrigin} accountId={status.user.id} enabled={status.server?.capabilities?.includes('learning-profile-v1') === true} />}
          {status.user && <CloudPlanPanel key={'plan-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} enabled={status.server?.capabilities?.includes('learning-plan-v1') === true} />}
          {status.user && <CloudReadingPanel key={'reading-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} enabled={status.server?.capabilities?.includes('learning-reading-v1') === true} />}
          {status.user && <CloudHistoryPanel key={'history-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} origin={status.connection.activeOrigin} enabled={status.server?.capabilities?.includes('learning-history-v1') === true} />}
          {status.user && <ContinuousSyncPanel key={'sync-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} origin={status.connection.activeOrigin} enabled={status.server?.capabilities?.includes('learning-sync-v1') === true} />}
          {status.user && <NoteSyncPanel key={'note-sync-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} origin={status.connection.activeOrigin} enabled={status.server?.capabilities?.includes('learning-sync-v1') === true} />}
          </details>
          <details className="ux-section"><summary>密码与账号安全</summary>
          {status.user && <CloudSecurityPanel key={'security-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} origin={status.connection.activeOrigin} enabled={status.server?.capabilities?.includes('account-governance-v1') === true} />}
          </details>
          <details className="ux-section"><summary>通知与反馈</summary>
          {status.user && <CloudNotificationsPanel key={'notifications-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} origin={status.connection.activeOrigin}
            enabled={status.server?.capabilities?.includes('account-notifications-v1') === true} canOpenTicket={status.server?.capabilities?.includes('account-feedback-v1') === true}
            onOpenTicket={ticketId => setTicketEntry({ ticketId, nonce: crypto.randomUUID(), accountId: status.user!.id, origin: status.connection.activeOrigin })} />}
          {status.user && <CloudFeedbackPanel key={'feedback-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} origin={status.connection.activeOrigin} enabled={status.server?.capabilities?.includes('account-feedback-v1') === true}
            initialTicketEntry={ticketEntry?.accountId === status.user.id && ticketEntry.origin === status.connection.activeOrigin ? ticketEntry : undefined}
            onTicketEntryConsumed={nonce => setTicketEntry(previous => previous?.nonce === nonce ? undefined : previous)} />}
          </details>
          {status.user && <NoteTransferPendingPanel key={'notes-' + status.user.id + status.connection.activeOrigin} accountId={status.user.id} enabled={status.server?.capabilities?.includes('note-exchange-v1') === true} />}
          {status.user && <NoteWriteRecovery key={'note-write-' + status.user.id + status.connection.activeOrigin}
            accountId={status.user.id} origin={status.connection.activeOrigin} enabled={directWrite} refreshKey={noteWriteRefresh}
            disabled={!!pending} uncertain={uncertainWrite}
            onPendingChange={(value, refreshKey) => setNoteWriteGate({ scope: writeScope, refreshKey, state: value === null ? 'checking' : value ? 'pending' : 'clear' })}
            onUncertainResolved={operationId => forgetUncertain(writeScope, operationId)} onResolved={recoveredNoteWrite} onRestoreDraft={restoreRejectedDraft} />}
          <div className="two-column account-columns">
            <div className="account-stack">
              <section className="panel form-panel">
                <h2>{editing ? "编辑账号笔记" : "写一条账号笔记"}</h2>
                <form onSubmit={saveNote}>
                  <label>标题<input value={draft.title} onChange={(e) => setDraft((current) => ({ ...current, title: e.target.value }))}
                    maxLength={120} required disabled={!!pending || notesLoading} placeholder="用一句话概括你的理解" /></label>
                  <label>正文<textarea rows={8} value={draft.body} onChange={(e) => setDraft((current) => ({ ...current, body: e.target.value }))}
                    maxLength={20000} required disabled={!!pending || notesLoading} placeholder="记录你的学习思路与心得…" /></label>
                  <div className="button-row">
                    <button className="primary" type="submit" disabled={!!pending || notesLoading || writeBlocked}><Check size={16} />{pending === "save-note" ? "正在保存…" : "保存账号笔记"}</button>
                    {editing && <button className="secondary" type="button" disabled={!!pending} onClick={() => selectNote(null)}>取消编辑</button>}
                  </div>
                  {writeBlocked && <p>上面还有待确认的笔记操作。处理完成后再保存新笔记，草稿可继续编辑。</p>}
                </form>
              </section>
              <section className="panel">
                <div className="section-title"><h2><Laptop size={17} />登录设备</h2>
                  <button type="button" disabled={sessionsLoading || !!pending} onClick={() => loadSessions()}>刷新</button>
                </div>
                {sessionsLoading ? <p className="account-list-message">正在加载设备…</p>
                  : sessionsError ? <div className="account-list-message" role="alert">{sessionsError} <button className="text-button" onClick={() => loadSessions()}>重试</button></div>
                  : !sessions.length ? <p className="account-list-message">暂无设备记录。</p>
                  : sessions.map((session) => <div className="account-session" key={session.id}>
                    <div><strong>{session.deviceLabel}</strong>{session.current && <span className="pill">当前设备</span>}
                      <small>创建于 {shortDate(session.createdAt)} · 最近使用 {shortDate(session.lastSeenAt)}</small>
                    </div>
                    <button className="text-button danger" type="button" disabled={!!pending} onClick={() => revoke(session)}>退出此设备</button>
                  </div>)}
              </section>
            </div>
            <section>
              <div className="account-list-heading"><h2>账号笔记</h2>
                <button className="text-button" type="button" disabled={notesLoading || !!pending} onClick={() => loadNotes()}><RefreshCw size={14} />刷新列表</button>
              </div>
              {status.server?.capabilities?.includes('note-exchange-v1') ? <div className="account-note-pager" aria-label="账号笔记分页">
                <button className="secondary" disabled={notesLoading || !!pending || notePage === 1} onClick={() => loadNotes(generation.current, noteCursors.current[notePage - 2], notePage - 1)}>上一页笔记</button>
                <span>第 {notePage} 页 · 每页最多20条</span>
                <button className="secondary" disabled={notesLoading || !!pending || !nextCursor} onClick={() => loadNotes(generation.current, nextCursor!, notePage + 1)}>下一页笔记</button>
              </div> : <p>当前显示最近100条笔记。更多记录需要更新账号服务。</p>}
              {noteMessage && <div className="note-feedback" role="status"><span>{noteMessage}</span>
                <div className="button-row">
                  <button className="text-button" type="button" disabled={notesLoading || !!pending} onClick={() => loadNotes()}>刷新列表</button>
                  {conflict && <button className="text-button" type="button" disabled={!!pending} onClick={() => {
                    setEditing(null); createOperation.current = null; setConflict(false);
                    setNoteMessage("已保留草稿，可保存为新的账号笔记。");
                  }}>另存为新笔记</button>}
                </div>
              </div>}
              {notesLoading ? <section className="panel account-list-message" role="status">正在加载账号笔记…</section>
                : notesError ? <section className="panel account-list-message" role="alert">{notesError} <button className="text-button" onClick={() => loadNotes()}>重试</button></section>
                : !notes.length ? <section className="panel"><Empty title="还没有账号笔记" description="在这里写一条，或从本机笔记主动复制。" /></section>
                : <div className="note-list">{notes.map((note) => <article className="panel note-card" key={note.id}>
                  <div className="section-title"><span className="pill">账号笔记 · 版本 {note.revision}</span>
                    <button className="icon-button danger" type="button" aria-label={"删除账号笔记 " + note.title} disabled={!!pending || writeBlocked} onClick={() => deleteNote(note)}><Trash2 size={15} /></button>
                  </div>
                  <h3>{note.title}</h3><p>{note.body}</p>
                  <div className="card-bottom"><span>{shortDate(note.updatedAt)}</span>
                    <div className="note-card-actions">
                      <button className="text-button" type="button" disabled={!!pending} onClick={() => copyToLocal(note)}><Copy size={14} />复制到本机</button>
                      <button className="text-button" type="button" disabled={!!pending} onClick={() => selectNote(note)}>编辑</button>
                    </div>
                  </div>
                </article>)}</div>}
            </section>
          </div>
        </>}
    </>
  );
}
