/** Fixed application-owned executable. It has no DB client, credential loader, dynamic import or tool host. */
import { createHash, randomUUID } from "node:crypto";
let last = 0,
  stop = false;
const waiting = new Map();
function rpc(op, ...args) {
  if (stop && op !== "unregister") return Promise.reject(Error("WORKER_STOPPED"));
  const id = ++last;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    process.send({ id, op, args });
  });
}
process.on("disconnect", () => process.exit(1));
process.on("message", async (m) => {
  if (m.control) {
    stop = true;
    if (process.connected)
      process.send({ controlAck: true }, () => process.exit(0));
    return;
  }
  if (m.stop) {
    stop = true;
    return;
  }
  if ("reply" in m) {
    const p = waiting.get(m.reply);
    waiting.delete(m.reply);
    if (p) m.ok ? p.resolve(m.value) : p.reject(Error("BROKER_REJECTED"));
    return;
  }
  if (m.start) {
    let session, activeTicket, heartbeatTimer, heartbeatError;
    let heartbeatBusy = false, heartbeatClosed = false;
    let heartbeatFlight = Promise.resolve();
    const heartbeat = () => {
      if (stop || heartbeatClosed || heartbeatBusy || !session) return;
      const capturedSession = session, capturedTicket = activeTicket;
      heartbeatBusy = true;
      heartbeatFlight = (async () => {
        await rpc("beat", capturedSession);
        if (!stop && !heartbeatClosed && capturedTicket && activeTicket === capturedTicket && session === capturedSession)
          await rpc("renew", capturedSession, capturedTicket);
      })().catch(error => {
        heartbeatError = error;
        if (!stop) {
          stop = true;
          process.exitCode = 1;
          if (process.connected) process.disconnect();
        }
      }).finally(() => { heartbeatBusy = false; });
    };
    const drainRenewal = async () => {
      activeTicket = undefined;
      await heartbeatFlight;
      if (heartbeatError || stop) throw Error("WORKER_KEEPALIVE_LOST");
    };
    const stopHeartbeat = async () => {
      heartbeatClosed = true;
      clearInterval(heartbeatTimer);
      await heartbeatFlight;
      if (heartbeatError || stop) throw Error("WORKER_KEEPALIVE_LOST");
    };
    try {
      session = await rpc("register", m.worker, m.secret);
      heartbeatTimer = setInterval(heartbeat, 1000);
      heartbeatTimer.unref();
      let ticks = 0;
      do {
        await rpc("beat", session);
        const t = await rpc(
          "claim",
          session,
          ...(m.idempotent ? [randomUUID()] : []),
        );
        if (t) {
          activeTicket = t;
          await rpc("validate", session, t);
          const recovered = m.checkpoints
            ? await rpc("recovery:load", session, t)
            : null;
          if (m.checkpoints && !recovered)
            await rpc("recovery:write", session, t, randomUUID(), {
              stage: "input-boundary",
            });
          if (m.external && !recovered?.skipExternal)
            await rpc("external", session, t);
          let result;
          if (recovered?.payload.stage === "computed")
            result = recovered.payload.result;
          else if (m.checkpoints && t.capability === "summarize") {
            let offset =
              recovered?.payload.stage === "summarizing"
                ? recovered.payload.offset
                : 0;
            let characters =
              recovered?.payload.stage === "summarizing"
                ? recovered.payload.characters
                : 0;
            let bytes =
              recovered?.payload.stage === "summarizing"
                ? recovered.payload.bytes
                : 0;
            while (offset < t.input.length) {
              let chunk = "";
              for (
                let count = 0;
                count < 512 && offset < t.input.length;
                count++
              ) {
                const c = String.fromCodePoint(t.input.codePointAt(offset));
                chunk += c;
                offset += c.length;
                characters++;
              }
              bytes += Buffer.byteLength(chunk);
              await rpc("recovery:write", session, t, randomUUID(), {
                stage: "summarizing",
                offset,
                characters,
                bytes,
              });
              await rpc("renew", session, t);
            }
            result = createHash("sha256")
              .update(JSON.stringify({ characters, bytes }))
              .digest("hex");
          } else {
            const input =
              t.capability === "verify"
                ? t.input
                : JSON.stringify({
                    characters: [...t.input].length,
                    bytes: Buffer.byteLength(t.input),
                  });
            result = createHash("sha256").update(input).digest("hex");
          }
          if (m.checkpoints) {
            const checkpoint = await rpc(
              "recovery:write",
              session,
              t,
              randomUUID(),
              { stage: "computed", result },
            );
            if (process.connected)
              process.send({
                checkpointReady: { taskId: t.taskId, ...checkpoint },
              });
            if (m.holdCheckpointMs) {
              const until = Date.now() + m.holdCheckpointMs;
              while (!stop && Date.now() < until) {
                await new Promise((r) =>
                  setTimeout(r, Math.min(1000, until - Date.now())),
                );
                if (stop) break;
                await rpc("beat", session);
                await rpc("renew", session, t);
              }
            }
          }
          // No old in-flight renewal can race past the terminal commit.
          await drainRenewal();
          await rpc("beat", session);
          await rpc("renew", session, t);
          await rpc("complete", session, t, result);
          ticks++;
        }
        if (!m.once && !stop) await new Promise((r) => setTimeout(r, 1000));
      } while (!m.once && !stop);
      await stopHeartbeat();
      await rpc("unregister", session);
      process.send({ finished: true, processed: ticks }, () => process.exit(0));
    } catch {
      process.exitCode = 1;
      if (process.connected) process.disconnect();
    } finally {
      heartbeatClosed = true;
      clearInterval(heartbeatTimer);
    }
  }
});
