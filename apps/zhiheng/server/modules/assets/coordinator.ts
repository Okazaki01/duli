import type { EventBus } from "../../../../../packages/scheduler/src/event-bus";
import {
  createServer,
  createConnection,
  type Socket,
  type Server,
} from "node:net";
import {
  createHmac,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import {
  LocalError,
  LocalHub,
  type LocalCall,
  type LocalResponse,
} from "./local.js";
const MAX = 12 * 1024 * 1024;
// Expose only known refusal codes; never return arbitrary exception details or configuration.
const taskRefusalMessages: Record<string,string> = {
  INDEPENDENT_RECOVERY_WITNESS_REQUIRED: '后台任务不可用：未配置独立 Recovery Witness 恢复见证。本机阅读、答题、笔记和学习待办仍可使用。',
  RECOVERY_CONFIG_SCOPE: '后台任务不可用：恢复见证配置与当前数据域不匹配。请保留数据并核对配置。',
  RECOVERY_STATE_MISMATCH: '后台任务不可用：本机状态未通过独立恢复核验，继续保持隔离。',
  WITNESS_UNAVAILABLE: '后台任务不可用：独立恢复见证不可达，不能跳过核验。',
  TASK_ARCHIVE_SAFETY_FROZEN: '任务正式归档尚未通过安全验收，当前保持关闭；普通私人资料导入仍可使用。',
  EXTERNAL_EFFECT_SAFETY_FROZEN: '受管任务外发当前保持关闭。',
  ACCOUNT_TASK_RECOVERY_FROZEN: '账号受管任务当前保持关闭。',
};
function reader(s: Socket) {
  const iter = s[Symbol.asyncIterator]();
  let buf: Buffer = Buffer.alloc(0);
  return async () => {
    const need = async (n: number) => {
      const chunks: Buffer[] = [buf];
      let len = buf.length;
      while (len < n) {
        const x = await iter.next();
        if (x.done) throw Error("IPC_CLOSED");
        const b = Buffer.from(x.value);
        chunks.push(b);
        len += b.length;
      }
      buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, len);
    };
    await need(4);
    const n = buf.readUInt32BE(0);
    if (n > MAX) throw Error("IPC_LIMIT");
    await need(n + 4);
    const v = buf.subarray(4, n + 4);
    buf = buf.subarray(n + 4);
    return v.toString("utf8");
  };
}
function send(s: Socket, data: string) {
  const b = Buffer.from(data);
  if (b.length > MAX) throw Error("IPC_LIMIT");
  const h = Buffer.alloc(4);
  h.writeUInt32BE(b.length);
  s.write(Buffer.concat([h, b]));
}
const eq = (a: string, b: string) =>
  /^[a-f0-9]{64}$/.test(a) &&
  /^[a-f0-9]{64}$/.test(b) &&
  timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
export class LocalCoordinator {
  private endpoint: string;
  private srv?: Server;
  private hub?: LocalHub;
  private starting?: Promise<void>;
  private root: string;
  private runtimeInstalled?: Promise<unknown>;
  constructor(
    root: string,
    private master: Buffer,
    private taskRuntime?: {workerPath:string;processScript:string},
  ) {
    this.root = resolve(root);
    const tag = createHash("sha256")
      .update(this.root.toLowerCase())
      .digest("hex")
      .slice(0, 32);
    this.endpoint =
      process.platform === "win32"
        ? "\\\\.\\pipe\\duli-hub-" + tag
        : join(tmpdir(), "duli-hub-" + tag + ".sock");
  }
  private sig(s: string) {
    return createHmac("sha256", this.master)
      .update("duli-hub-ipc-v1:")
      .update(s)
      .digest("hex");
  }
  private async serve(sock: Socket) {
    const read = reader(sock);
    sock.setTimeout(120000, () => sock.destroy());
    try {
      const clientNonce = await read();
      if (!/^[0-9a-f]{64}$/.test(clientNonce)) throw Error("IPC_AUTH");
      const challenge = randomBytes(32).toString("hex"),
        transcript = clientNonce + challenge;
      send(sock, challenge + this.sig("server" + transcript));
      const proof = await read();
      if (!eq(proof, this.sig("client" + transcript))) throw Error("IPC_AUTH");
      const req = z
        .object({
          method: z.enum(["GET", "POST", "PUT", "DELETE"]),
          url: z.string().max(4096),
          trustedScheduler: z.literal(true).optional(),
          trustedDesktop: z.literal(true).optional(),
          trustedTaskConfig:z.literal(true).optional(),
          uiChannel:z.enum(["desktop","web"]).optional(),
          trustedProtected: z.literal(true).optional(),
          eventBatch: z.literal(true).optional(),
          generation: z.string().uuid().optional(),
          json: z.unknown().optional(),
          binary: z.string().max(11200000).optional(),
        })
        .strict()
        .parse(JSON.parse(await read()));
      this.hub ??= new LocalHub(this.root, this.master, this.taskRuntime);
      if (req.eventBatch) {
        if (
          req.method !== "GET" ||
          req.url !== "/events/stream-batch" ||
          !req.generation
        )
          throw Error("IPC_EVENT_REQUEST_REJECTED");
        sock.setTimeout(2000, () => sock.destroy());
        const v = z
          .object({ cursor: z.string().max(2048).optional() })
          .strict()
          .parse(req.json ?? {});
        const result = await this.hub.deliverEvents(
          req.generation,
          v.cursor,
          async (frame) => {
            send(sock, JSON.stringify({ frame }));
            const ack = z
              .object({ action: z.enum(["written", "blocked", "closed"]) })
              .strict()
              .parse(JSON.parse(await read()));
            return ack.action;
          },
        );
        send(sock, JSON.stringify({ done: result }));
        return;
      }
      const result = await this.hub.call({
        ...req,
        bytes:
          req.binary === undefined
            ? undefined
            : Buffer.from(req.binary, "base64"),
      });
      send(
        sock,
        JSON.stringify({
          json: result.json,
          binary: result.bytes?.toString("base64"),
        }),
      );
    } catch (e) {
      const refusalCode=e instanceof LocalError?e.code:e instanceof Error?e.message:'';
      if (!sock.destroyed)
        send(
          sock,
          JSON.stringify({
            error: Object.hasOwn(taskRefusalMessages,refusalCode)
              ? {status:503,code:refusalCode,message:taskRefusalMessages[refusalCode]}
              : e instanceof Error &&
              /^(CURSOR_|STALE_AUTHORITY|EVENTS_)/.test(e.message)
                ? { status: 409, code: e.message, message: e.message }
                : e instanceof LocalError
                  ? { status: e.status, code: e.code, message: e.message }
                  : e instanceof z.ZodError
                    ? {
                        status: 400,
                        code: "INVALID_INPUT",
                        message: "文件参数不合法。",
                      }
                    : {
                        status: 503,
                        code: "LOCAL_UNAVAILABLE",
                        message: "本机资产操作未确认，请核对后重试。",
                      },
          }),
        );
    } finally {
      sock.end();
    }
  }
  private async elect() {
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const srv = createServer((s) => {
        this.serve(s).catch(() => s.destroy());
      });
      srv.maxConnections = 16;
      const ready = once(srv, "listening");
      srv.listen(this.endpoint);
      try {
        await ready;
        this.srv = srv;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
      }
    })();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }
  async deliverEvents(
    generation: string,
    cursor: string | undefined,
    sink: Parameters<EventBus["push"]>[2],
  ): ReturnType<EventBus["push"]> {
    await this.call({ method: "GET", url: "/handshake" });
    const s = createConnection(this.endpoint);
    await once(s, "connect");
    s.setTimeout(5000, () => s.destroy());
    const read = reader(s);
    try {
      const clientNonce = randomBytes(32).toString("hex");
      send(s, clientNonce);
      const hello = await read(),
        nonce = hello.slice(0, 64),
        transcript = clientNonce + nonce;
      if (
        !/^[a-f0-9]{128}$/.test(hello) ||
        !eq(hello.slice(64), this.sig("server" + transcript))
      )
        throw Error("IPC_IDENTITY");
      send(s, this.sig("client" + transcript));
      send(
        s,
        JSON.stringify({
          method: "GET",
          url: "/events/stream-batch",
          eventBatch: true,
          generation,
          json: { cursor },
        }),
      );
      while (true) {
        const message = JSON.parse(await read());
        if (message.error)
          throw new LocalError(
            message.error.status,
            message.error.code,
            message.error.message,
          );
        if (message.done) return message.done;
        if ("frame" in message) {
          const action = await sink(message.frame);
          send(s, JSON.stringify({ action }));
          continue;
        }
        throw Error("IPC_EVENT_RESPONSE_REJECTED");
      }
    } finally {
      s.end();
      s.destroy();
    }
  }
  async call(req: LocalCall): Promise<LocalResponse> {
    if(this.taskRuntime&&req.trustedDesktop&&req.url.startsWith("/tasks")){
      if(!this.runtimeInstalled){
        const installing=this.call({trustedTaskConfig:true,method:"POST",url:"/internal-task-runtime",json:this.taskRuntime});
        this.runtimeInstalled=installing.finally(()=>{this.runtimeInstalled=undefined;});
      }
      await this.runtimeInstalled;
    }
    let s = createConnection(this.endpoint);
    try {
      await once(s, "connect");
    } catch (e) {
      s.destroy();
      if (
        !["ENOENT", "ECONNREFUSED"].includes(
          (e as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw e;
      await this.elect();
      s = createConnection(this.endpoint);
      await once(s, "connect");
    }
    s.setTimeout(120000, () => s.destroy());
    const read = reader(s);
    try {
      const clientNonce = randomBytes(32).toString("hex");
      send(s, clientNonce);
      const hello = await read(),
        nonce = hello.slice(0, 64),
        transcript = clientNonce + nonce;
      if (
        !/^[a-f0-9]{128}$/.test(hello) ||
        !eq(hello.slice(64), this.sig("server" + transcript))
      )
        throw Error("IPC_IDENTITY");
      send(s, this.sig("client" + transcript));
      send(
        s,
        JSON.stringify({
          method: req.method,
          url: req.url,
          trustedScheduler: req.trustedScheduler,
          trustedDesktop: req.trustedDesktop,
          trustedTaskConfig:req.trustedTaskConfig,
          uiChannel:req.uiChannel,
          trustedProtected: req.trustedProtected,
          generation: req.generation,
          json: req.json,
          binary: req.bytes?.toString("base64"),
        }),
      );
      const v = JSON.parse(await read()) as {
        error?: { status: number; code: string; message: string };
        json?: unknown;
        binary?: string;
      };
      if (v.error)
        throw new LocalError(v.error.status, v.error.code, v.error.message);
      return {
        json: v.json,
        bytes:
          v.binary === undefined ? undefined : Buffer.from(v.binary, "base64"),
      };
    } finally {
      s.destroy();
    }
  }
  async close() {
    if (this.srv) {
      const done = once(this.srv, "close");
      this.srv.close();
      await done;
    }
    await this.hub?.close();
  }
}
