import { useEffect, useRef, useState } from "react";
import { AssetRequestError } from "./asset-client";
import "./deliveries.css";

type Api = <T>(url: string, method?: string, body?: unknown) => Promise<T>;
type Row = { id: string; taskId: string; createdAt: number };
type Preview = {
  id: string;
  taskId: string;
  executionId: string;
  sha256: string;
  status: string;
  text: string;
  revision: number;
};
async function confirmationId(item: Preview) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify([
          "duli-archive-confirm-v1",
          item.id,
          item.sha256,
          item.revision,
        ]),
      ),
    ),
  );
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = Array.from(bytes.slice(0, 16), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
export function TaskDeliveries({
  api,
  onArchived,
  taskId,
}: {
  api: Api;
  onArchived: () => void;
  taskId?:string;
}) {
  const [open, setOpen] = useState(false),
    [rows, setRows] = useState<Row[]>([]),
    [next, setNext] = useState<number | null>(null);
  const [selected, select] = useState<Preview | null>(null),
    [message, notify] = useState(""),
    [busy, working] = useState(false);
  const alive = useRef(0),
    lock = useRef(false);
  useEffect(() => {
    const invalidate = () => {
      alive.current++;
      lock.current = false;
      working(false);
      setOpen(false);
      setRows([]);
      select(null);
      notify("");
    };
    window.addEventListener("duli-account-changed", invalidate);
    return () => {
      alive.current++;
      window.removeEventListener("duli-account-changed", invalidate);
    };
  }, []);
  async function perform(action: (current: () => boolean) => Promise<void>) {
    if (lock.current) return;
    const gen = alive.current,
      current = () => gen === alive.current;
    lock.current = true;
    working(true);
    notify("");
    try {
      await action(current);
    } catch (e) {
      if (current()) {
        select(null);
        notify(e instanceof Error ? e.message : "操作失败，请刷新候选记录。");
      }
    } finally {
      if (current()) {
        lock.current = false;
        working(false);
      }
    }
  }
  function load(offset = 0) {
    void perform(async (current) => {
      const page = await api<{ items: Row[]; next: number | null }>(
        "/task-artifacts?offset=" + offset+(taskId?"&taskId="+encodeURIComponent(taskId):""),
      );
      if (current()) {
        setRows((old) =>
          offset
            ? [
                ...old,
                ...page.items.filter((r) => !old.some((o) => o.id === r.id)),
              ]
            : page.items,
        );
        setNext(page.next);
      }
    });
  }
  function show(id: string) {
    void perform(async (current) => {
      const preview = await api<Preview>("/task-artifacts/" + id + "/preview");
      if (current()) select(preview);
    });
  }
  function decide(reject: boolean) {
    if (!selected) return;
    const item = selected;
    void perform(async (current) => {
      const url = "/task-artifacts/" + item.id;
      if (item.status !== "ARCHIVED") {
        const requestId = reject
          ? crypto.randomUUID()
          : await confirmationId(item);
        if (!current()) return;
        try {
          await api(url + (reject ? "/reject" : "/approve"), "POST", {
            requestId,
            expectedRevision: item.revision,
          });
        } catch (error) {
          if (reject || !current()) throw error;
          const now = await api<Preview>(url + "/preview");
          if (now.status !== "ARCHIVED" || now.sha256 !== item.sha256)
            throw error;
        }
      }
      if (!current()) return;
      if (reject) {
        select(null);
        notify("已拒绝此候选。任务执行记录已保留。");
        return;
      }
      for (let attempt = 0; current(); attempt++) {
        try {
          const receipt = await api<{ receiptId: string }>(
            url + "/archive",
            "POST",
            {},
          );
          if (current()) {
            select(null);
            notify("已归档，保存记录 " + receipt.receiptId);
            onArchived();
          }
          return;
        } catch (error) {
          if (
            !(
              error instanceof AssetRequestError &&
              error.status === 409 &&
              error.code === "UPLOAD_BUSY"
            ) ||
            attempt >= 5
          )
            throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(1200, 100 * 2 ** attempt)),
          );
        }
      }
    });
  }
  return (
    <section className="ac-deliveries">
      <button
        aria-expanded={open}
        disabled={busy}
        onClick={() => {
          setOpen(!open);
          select(null);
          if (!open) load();
        }}
      >
        任务交付记录
      </button>
      {open && (
        <div>
          <p>查看任务产物，核对内容后可归入当前空间。</p>
          <button
            disabled={busy}
            onClick={() => {
              select(null);
              load();
            }}
          >
            刷新交付记录
          </button>
          {busy && <p role="status">正在读取或提交…</p>}
          {!busy && !rows.length && !message && (
            <p>当前空间还没有可查看的交付记录。</p>
          )}
          {rows.map((r) => (
            <button
              key={r.id}
              data-task={r.taskId}
              disabled={busy}
              onClick={() => show(r.id)}
            >
              <strong>任务校验报告</strong> <small>{r.taskId.slice(0, 8)}</small>
              <time>{new Date(r.createdAt).toLocaleString()}</time>
            </button>
          ))}
          {next !== null && (
            <button disabled={busy} onClick={() => load(next)}>
              更多记录
            </button>
          )}
          {selected && (
            <article>
              <h3>任务结果预览</h3>
              <pre>{selected.text}</pre>
              <details>
                <summary>来源与校验</summary>
                <p>任务 {selected.taskId}</p>
                <p>执行 {selected.executionId}</p>
                <p>SHA-256 {selected.sha256}</p>
              </details>
              {selected.status === "CANDIDATE" && (
                <>
                  <button disabled={busy} onClick={() => decide(false)}>
                    确认并归档
                  </button>
                  <button disabled={busy} onClick={() => decide(true)}>
                    拒绝此候选
                  </button>
                </>
              )}
              {selected.status === "ARCHIVED" && (
                <button disabled={busy} onClick={() => decide(false)}>
                  查看归档保存记录
                </button>
              )}
              {selected.status === "REJECTED" && <p>已拒绝</p>}
            </article>
          )}
          {message && <p role="status">{message}</p>}
        </div>
      )}
    </section>
  );
}
