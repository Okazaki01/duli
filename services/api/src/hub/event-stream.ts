import type { IncomingMessage, ServerResponse } from "node:http";
import type { EventBus } from "../../../../packages/scheduler/src/event-bus";
export function startEventStream(
  req: IncomingMessage,
  res: ServerResponse,
  initialCursor: string | undefined,
  push: (
    cursor: string | undefined,
    sink: Parameters<EventBus["push"]>[2],
  ) => ReturnType<EventBus["push"]>,
  snapshot: () => ReturnType<EventBus["list"]>,
  invalidationOnly = false,
) {
  let cursor = initialCursor,
    closed = false,
    timer: NodeJS.Timeout | undefined,
    active: Promise<void> | undefined;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache,no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 1500\n\n");
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (!res.writableEnded) res.end();
  };
  req.once("aborted", close);
  res.once("close", close);
  const tick = () => {
    if (closed) return;
    active = (async () => {
      try {
        let blocked = false;
        const result = await push(cursor, (entry) => {
          if (closed || res.destroyed) return "closed";
          const text = entry
            ? "id: " +
              entry.cursor +
              "\nevent: update\ndata: " +
              JSON.stringify(
                invalidationOnly
                  ? { kind: "NOTIFICATIONS_CHANGED" }
                  : entry.payload,
              ) +
              "\n\n"
            : ": heartbeat\n\n";
          const ok = res.write(text);
          if (!ok) blocked = true;
          return ok ? "written" : "blocked";
        });
        cursor = result.cursor;
        if (blocked && !closed) {
          await new Promise<void>((resolve) => {
            const expire = setTimeout(() => {
              res.destroy();
              resolve();
            }, 15000);
            const drained = () => {
              clearTimeout(expire);
              resolve();
            };
            res.once("drain", drained);
            res.once("close", drained);
          });
        }
      } catch (e) {
        if (
          e instanceof Error &&
          ((e as Error & { code?: string }).code ?? e.message).startsWith(
            "CURSOR_",
          )
        )
          try {
            const s = await snapshot();
            if (!closed && !res.destroyed)
              res.write(
                "event: reset\ndata: " +
                  JSON.stringify({
                    code: (e as Error & { code?: string }).code ?? e.message,
                    cursor: s.cursor,
                  }) +
                  "\n\n",
              );
          } catch {}
        close();
      } finally {
        active = undefined;
        if (!closed) {
          timer = setTimeout(tick, 300);
          timer.unref();
        }
      }
    })();
  };
  tick();
  return {
    close,
    done: async () => {
      close();
      await active;
    },
  };
}
