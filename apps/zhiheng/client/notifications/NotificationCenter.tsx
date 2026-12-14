import { useEffect, useRef, useState } from "react";
import { Bell, CheckCheck, ChevronRight, RefreshCw, X } from "lucide-react";
import "./notifications.css";
import {useWorkspace} from "../workspace";
type EventRecord = {
  eventId: string;
  kind: string;
  version: number;
  sequence: number;
  taskId: string | null;
  assetId: string | null;
  createdAt: number;
  data: Record<string, string | number>;
};
type Notice = {
  id: string;
  title: string;
  category: string;
  readAt: number | null;
  event: EventRecord;
};
type Snapshot = {
  items: Notice[];
  unreadCount: number;
  next: number | null;
  cursor: string;
  authority: string;
  mode: string;
};
class NoticeError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
const categories = [
  ["", "全部"],
  ["task", "任务"],
  ["approval", "审批"],
  ["asset", "资产"],
  ["security", "安全"],
  ["system", "系统"],
];
export default function NotificationCenter() {
  const desktop=useWorkspace().state.runtime?.mode==="desktop";
  const [open, setOpen] = useState(false),
    [scope, setScope] = useState<"local" | "account">(desktop?"local":"account"),
    [category, setCategory] = useState(""),
    [items, setItems] = useState<Notice[]>([]),
    [unread, setUnread] = useState(0),
    [next, setNext] = useState<number | null>(null),
    [selected, setSelected] = useState<Notice | null>(null),
    [error, setError] = useState(""),
    [code, setCode] = useState(""),
    [loading, setLoading] = useState(false),
    [connection, setConnection] = useState("连接中"),
    [accountTick, setAccountTick] = useState(0),
    [scopeMessage, setScopeMessage] = useState("");
  const accountGeneration = useRef(0),
    scopeRef = useRef(scope);
  const epoch = useRef(0),
    source = useRef<EventSource | null>(null),
    account = useRef<string | undefined>(undefined),
    cursor = useRef<string | undefined>(undefined),
    refresh = useRef<() => void>(() => {}),
    selectedRef = useRef<Notice | null>(null);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  function resetAccount() {
    epoch.current++;
    accountGeneration.current++;
    source.current?.close();
    account.current = undefined;
    cursor.current = undefined;
    setItems([]);
    setSelected(null);
    setUnread(0);
    setScopeMessage("账号已变化，请核对当前通知后再操作。");
    setAccountTick(accountGeneration.current);
  }
  useEffect(() => {
    window.addEventListener("duli-account-changed", resetAccount);
    return () =>
      window.removeEventListener("duli-account-changed", resetAccount);
  }, []);
  function chooseScope(value: "local" | "account") {
    if (value === scope) return;
    epoch.current++;
    scopeRef.current = value;
    setScopeMessage("");
    setScope(value);
  }
  const base = scope === "local" ? "/api/v2/hub/local" : "/api/v2/hub";
  async function request<T>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    const boundAccount = account.current;
    if (accountTick !== accountGeneration.current || scopeRef.current !== scope)
      throw new NoticeError(409, "ACCOUNT_CHANGED", "空间已变化，请重试。");
    let requestedAccount = boundAccount;
    if (scope === "local") {
      const handshake = await fetch("/api/v2/hub/local/session", {
        method: "POST",
        headers: {
          "X-Duli-Client": "AssetCenter",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      if (!handshake.ok)
        throw new NoticeError(
          handshake.status,
          "LOCAL_AUTH",
          "本机身份握手失败。",
        );
    } else {
      const state = await fetch("/api/v2/hub/session-info").then(async (r) => {
        if (!r.ok)
          throw new NoticeError(
            r.status,
            "LOGIN_REQUIRED",
            "请先在账号与设备中登录。",
          );
        return r.json() as Promise<{ accountId: string }>;
      });
      if (
        accountTick !== accountGeneration.current ||
        scopeRef.current !== scope
      )
        throw new NoticeError(409, "ACCOUNT_CHANGED", "空间已变化，请重试。");
      if (boundAccount && boundAccount !== state.accountId) {
        resetAccount();
        throw new NoticeError(
          409,
          "ACCOUNT_CHANGED",
          "账号已切换，刚才的操作未发送。",
        );
      }
      account.current = state.accountId;
      requestedAccount = state.accountId;
    }

    if (accountTick !== accountGeneration.current || scopeRef.current !== scope)
      throw new NoticeError(409, "ACCOUNT_CHANGED", "空间已变化，请重试。");
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(scope === "account" && requestedAccount
          ? { "X-Duli-Account": requestedAccount }
          : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new NoticeError(
        response.status,
        data.code ?? "EVENTS_UNAVAILABLE",
        data.message ?? "通知暂不可用，请稍后重试。",
      );
    if (accountTick !== accountGeneration.current || scopeRef.current !== scope)
      throw new NoticeError(409, "ACCOUNT_CHANGED", "空间已变化，请重试。");
    return data;
  }
  useEffect(() => {
    const current = ++epoch.current;
    let stopped = false,
      reconnect: ReturnType<typeof setTimeout> | undefined,
      debounce: ReturnType<typeof setTimeout> | undefined,
      inFlight = false,
      again = false,
      reconnectNeeded = false,
      retryAttempt = 0;
    account.current = undefined;
    cursor.current = undefined;
    setSelected(null);
    setItems([]);
    setUnread(0);
    setError("");
    setCode("");
    source.current?.close();
    const fail = (e: unknown) => {
      if (stopped || current !== epoch.current) return;
      setConnection("等待重连");
      setError(e instanceof Error ? e.message : "通知暂不可用");
      setCode(e instanceof NoticeError ? e.code : "");
      if (e instanceof NoticeError && [401, 403, 409].includes(e.status)) {
        setItems([]);
        setUnread(0);
        setSelected(null);
      }
    };
    const connect = () => {
      if (stopped || source.current?.readyState === EventSource.OPEN) return;
      source.current?.close();
      const query = new URLSearchParams();
      if (cursor.current) query.set("cursor", cursor.current);
      if (scope === "account" && account.current)
        query.set("account", account.current);
      const stream = new EventSource(
        base + "/events/stream?" + query.toString(),
      );
      source.current = stream;
      stream.onopen = () => {
        if (!stopped) setConnection("实时已连接");
      };
      stream.addEventListener("update", (event) => {
        if (stopped || current !== epoch.current) return;
        cursor.current = (event as MessageEvent).lastEventId;
        clearTimeout(debounce);
        debounce = setTimeout(() => void load(false), 100);
      });
      stream.addEventListener("reset", () => {
        cursor.current = undefined;
        stream.close();
        void load(true);
      });
      stream.onerror = () => {
        stream.close();
        if (stopped) return;
        setConnection("等待重连");
        clearTimeout(reconnect);
        reconnect = setTimeout(() => void load(true), 1500);
      };
    };
    async function load(reconnectStream: boolean) {
      if (stopped) return;
      if (reconnectStream) reconnectNeeded = true;
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      setLoading(true);
      try {
        const snapshot = await request<Snapshot>(
          "/notifications?limit=30" + (category ? "&category=" + category : ""),
        );
        if (stopped || current !== epoch.current) return;
        setItems(snapshot.items);
        setUnread(snapshot.unreadCount);
        setNext(snapshot.next);
        setError("");
        setCode("");
        if (selectedRef.current) {
          try {
            const d = await request<Notice>(
              "/notifications/" + encodeURIComponent(selectedRef.current.id),
            );
            if (!stopped && current === epoch.current) setSelected(d);
          } catch {
            if (!stopped && current === epoch.current) setSelected(null);
          }
        }
        if (!cursor.current) cursor.current = snapshot.cursor;
        retryAttempt = 0;
        if (reconnectNeeded) {
          reconnectNeeded = false;
          connect();
        }
      } catch (e) {
        fail(e);
        if (
          !stopped &&
          current === epoch.current &&
          !(e instanceof NoticeError && [401, 403, 409].includes(e.status))
        ) {
          clearTimeout(reconnect);
          const wait = Math.min(10000, 1500 * 2 ** Math.min(retryAttempt++, 3));
          reconnect = setTimeout(() => void load(true), wait);
        }
      } finally {
        inFlight = false;
        if (!stopped) setLoading(false);
        if (again && !stopped) {
          again = false;
          void load(false);
        }
      }
    }
    refresh.current = () => void load(true);
    void load(true);
    return () => {
      stopped = true;
      epoch.current++;
      source.current?.close();
      source.current = null;
      clearTimeout(reconnect);
      clearTimeout(debounce);
    };
  }, [scope, category, accountTick]);
  async function act(path: string) {
    const context = epoch.current;
    setLoading(true);
    try {
      await request(path, "POST", {});
      if (context === epoch.current) {
        setScopeMessage("");
        refresh.current();
      }
    } catch (e) {
      if (context === epoch.current)
        setError(e instanceof Error ? e.message : "操作未完成");
    } finally {
      if (context === epoch.current) setLoading(false);
    }
  }
  async function details(n: Notice) {
    const context = epoch.current;
    try {
      const current = await request<Notice>(
        "/notifications/" + encodeURIComponent(n.id),
      );
      if (context !== epoch.current) return;
      setSelected(current);
      if (current.readAt === null)
        await act("/notifications/" + encodeURIComponent(n.id) + "/read");
    } catch (e) {
      if (context === epoch.current) {
        setSelected(null);
        setError(e instanceof Error ? e.message : "通知已不可访问");
      }
    }
  }
  async function more() {
    if (next === null) return;
    const context = epoch.current;
    setLoading(true);
    try {
      const s = await request<Snapshot>(
        "/notifications?limit=30&before=" +
          next +
          (category ? "&category=" + category : ""),
      );
      if (context !== epoch.current) return;
      setItems((old) => [
        ...old,
        ...s.items.filter((n) => !old.some((x) => x.id === n.id)),
      ]);
      setNext(s.next);
      setUnread(s.unreadCount);
    } catch (e) {
      if (context === epoch.current)
        setError(e instanceof Error ? e.message : "历史加载失败");
    } finally {
      if (context === epoch.current) setLoading(false);
    }
  }
  const time = (ms: number) =>
    new Date(ms).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  return (
    <div className="notice-center">
      <button
        className="icon-button notice-bell"
        aria-label="通知中心"
        title="通知中心"
        onClick={() => setOpen((v) => !v)}
      >
        <Bell size={18} />
        {unread > 0 && (
          <span className="notice-badge">{unread > 99 ? "99+" : unread}</span>
        )}
      </button>
      {open && (
        <section className="notice-popover" role="dialog" aria-label="通知中心">
          <div className="notice-heading">
            <div>
              <small>EVENTS / INBOX</small>
              <h2>
                通知中心 <span>{unread} 条未读</span>
              </h2>
            </div>
            <button
              className="icon-button"
              aria-label="关闭通知中心"
              onClick={() => setOpen(false)}
            >
              <X size={17} />
            </button>
          </div>
          <div className="notice-spaces">
            {desktop && <button
              className={scope === "local" ? "selected" : ""}
              onClick={() => chooseScope("local")}
            >
              本机空间
            </button>}
            <button
              className={scope === "account" ? "selected" : ""}
              onClick={() => chooseScope("account")}
            >
              账号空间
            </button>
            <span>{connection}</span>
          </div>
          <nav className="notice-filters" aria-label="通知分类">
            {categories.map(([key, label]) => (
              <button
                key={key}
                className={category === key ? "selected" : ""}
                onClick={() => setCategory(key)}
              >
                {label}
              </button>
            ))}
          </nav>
          <div className="notice-actions">
            <button
              disabled={loading || unread === 0}
              onClick={() => void act("/notifications/read-all")}
            >
              <CheckCheck size={14} />
              全部已读
            </button>
            <button disabled={loading} onClick={() => refresh.current()}>
              <RefreshCw size={13} className={loading ? "notice-spin" : ""} />
              刷新
            </button>
          </div>
          {scopeMessage && (
            <div className="notice-context" role="status">
              {scopeMessage}
            </div>
          )}
          {error && (
            <div className="notice-error" role="status">
              {error}
              {code === "EVENTS_MIGRATION_REQUIRED" && scope === "local" && (
                <button
                  disabled={loading}
                  onClick={() => void act("/notifications/enable")}
                >
                  启用本机通知并保存升级备份
                </button>
              )}
            </div>
          )}
          <div className="notice-list" aria-live="polite">
            {loading && items.length === 0 ? (
              <p className="notice-empty">正在读取通知…</p>
            ) : items.length === 0 ? (
              <p className="notice-empty">
                {error
                  ? "恢复连接后可继续查看通知。"
                  : "暂无通知。任务、资料和安全事件会保存在这里。"}
              </p>
            ) : (
              items.map((n) => (
                <button
                  key={n.id}
                  className={
                    "notice-item " + (n.readAt === null ? "unread" : "")
                  }
                  onClick={() => void details(n)}
                >
                  <span className="notice-dot" />
                  <div>
                    <strong>{n.title}</strong>
                    <small>
                      {categories.find(([key]) => key === n.category)?.[1] ??
                        "系统"}{" "}
                      · {time(n.event.createdAt)}
                    </small>
                  </div>
                  <ChevronRight size={14} />
                </button>
              ))
            )}
            {next !== null && (
              <button
                className="notice-more"
                disabled={loading}
                onClick={() => void more()}
              >
                加载更早通知
              </button>
            )}
          </div>
          {selected && (
            <div className="notice-detail">
              <button
                className="icon-button"
                aria-label="关闭通知详情"
                onClick={() => setSelected(null)}
              >
                <X size={14} />
              </button>
              <strong>{selected.title}</strong>
              <p>{time(selected.event.createdAt)}</p>
              <p className="notice-description">
                {selected.event.kind === "TASK_SUCCEEDED"
                  ? "任务执行已完成。生成的候选产物仍需确认，才会正式归入我的资料。"
                  : selected.category === "approval"
                    ? "审批状态已更新，后续操作仍以当前有效的授权与确认结果为准。"
                    : selected.category === "asset"
                      ? "资料状态已更新。你可以在我的资料查看当前有权访问的资料。"
                      : selected.category === "security"
                        ? "请留意当前账号与资源的安全状态。已撤销的权限将限制后续访问。"
                        : selected.category === "system"
                          ? "系统状态已更新，这条记录会保留在通知历史中。"
                          : "任务状态发生变化，这条记录会保留在通知历史中。"}
              </p>
              <details>
                <summary>查看事件记录</summary>
                <p>
                  版本 {selected.event.version} · 序号 {selected.event.sequence}
                </p>
                <code>{selected.event.kind}</code>
                <small>事件 {selected.event.eventId}</small>
                {selected.event.taskId && (
                  <small>关联任务 {selected.event.taskId}</small>
                )}
                {selected.event.assetId && (
                  <small>关联资料 {selected.event.assetId}</small>
                )}
              </details>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
