import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
type Session = { cookie: string; csrf: string; userId: string };
export function mountAssetProxy(
  app: FastifyInstance,
  session: (token: string) => Session | undefined,
  base: string,
) {
  app.register(
    async (sub) => {
      sub.addContentTypeParser(
        "application/octet-stream",
        { parseAs: "buffer", bodyLimit: 8 * 1024 * 1024 },
        (_req, b, done) => done(null, b),
      );
      sub.route({
        method: ["GET", "POST", "DELETE", "PUT"],
        url: "/*",
        bodyLimit: 8 * 1024 * 1024,
        handler: async (req, reply) => {
          const token = /(?:^|;\s*)duli_hub=([0-9a-f]{64})(?:;|$)/.exec(
              req.headers.cookie ?? "",
            )?.[1],
            auth = token && session(token);
          if (!auth)
            return reply.code(401).send({
              code: "LOGIN_REQUIRED",
              message: "请先在账号与设备登录，私人资料按账号隔离。",
            });
          const url = new URL(req.raw.url ?? "", base);
          if(url.pathname.startsWith('/api/v2/hub/protected/')&&!(url.pathname==='/api/v2/hub/protected/status'&&req.method==='GET'))
            return reply.code(403).send({code:'NATIVE_PROTECTED_RUNTIME_REQUIRED',message:'受保护操作需使用独砺 Windows 受信运行时。'});
          if (
            url.origin !== base ||
            !url.pathname.startsWith("/api/v2/hub/") ||
            !/^\/api\/v2\/hub\/[a-z0-9/:-]+$/.test(
              url.pathname.replace(/%3a/gi, ":"),
            )
          )
            return reply.code(400).send({ code: "BAD_PATH" });
          if (
            url.pathname === "/api/v2/hub/session-info" &&
            req.method === "GET"
          )
            return { accountId: auth.userId };
          const expected =
            req.headers["x-duli-account"] ?? url.searchParams.get("account");
          if (expected !== auth.userId)
            return reply.code(409).send({
              code: "ACCOUNT_CHANGED",
              message: "账号已切换。为保护私人文件，请关闭本页并重新进入。",
            });
          url.searchParams.delete("account");
          const h: Record<string, string> = {
            Cookie: auth.cookie,
            Origin: base,
            "X-CSRF-Token": auth.csrf,
          };
          if (req.headers.range) h.Range = req.headers.range;
          const eventStream = url.pathname === "/api/v2/hub/events/stream";
          if (eventStream && typeof req.headers["last-event-id"] === "string")
            h["Last-Event-ID"] = req.headers["last-event-id"];
          if (req.body !== undefined)
            h["Content-Type"] = Buffer.isBuffer(req.body)
              ? "application/octet-stream"
              : "application/json";
          const abort = new AbortController();
          const timer = eventStream
            ? undefined
            : setTimeout(() => abort.abort(), 120000);
          const checkSession = eventStream
            ? setInterval(() => {
                const current = session(token!);
                if (
                  !current ||
                  current.cookie !== auth.cookie ||
                  current.userId !== auth.userId
                )
                  abort.abort();
              }, 300)
            : undefined;
          checkSession?.unref();
          reply.raw.once("close", () => {
            clearTimeout(timer);
            clearInterval(checkSession);
            abort.abort();
          });
          reply.raw.once("finish", () => {
            clearTimeout(timer);
            clearInterval(checkSession);
          });
          try {
            const r = await fetch(url, {
              method: req.method,
              headers: h,
              redirect: "error",
              signal: abort.signal,
              body: Buffer.isBuffer(req.body)
                ? new Uint8Array(req.body)
                : req.body === undefined
                  ? undefined
                  : JSON.stringify(req.body),
            });
            reply.code(r.status);
            for (const name of [
              "content-type",
              "content-range",
              "accept-ranges",
              "content-disposition",
              "cache-control",
              "x-accel-buffering",
            ]) {
              const v = r.headers.get(name);
              if (v) reply.header(name, v);
            }
            return r.body
              ? reply.send(
                  Readable.from(
                    (async function* () {
                      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
                        if (eventStream) {
                          const current = session(token!);
                          if (
                            !current ||
                            current.cookie !== auth.cookie ||
                            current.userId !== auth.userId
                          ) {
                            abort.abort();
                            return;
                          }
                        }
                        yield chunk;
                      }
                    })(),
                  ),
                )
              : reply.send();
          } catch {
            return reply.code(503).send({
              code: "HUB_UNAVAILABLE",
              message: "资产服务暂未连接，请检查账号服务与存储配置。",
            });
          }
        },
      });
    },
    { prefix: "/api/v2/hub" },
  );
}
