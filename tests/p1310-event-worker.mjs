import { randomUUID } from "node:crypto";
const pending = new Map();
function request(method, ...args) {
  const id = randomUUID();
  return new Promise((yes, no) => {
    pending.set(id, { yes, no });
    process.send({ type: "request", id, method, args }, (e) => {
      if (e && pending.delete(id)) no(e);
    });
  });
}
process.on("message", async (m) => {
  if (m.type === "response") {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    m.error ? p.no(Error(m.error)) : p.yes(m.value);
    return;
  }
  if (m.type !== "command") return;
  try {
    const value = await request(m.method, ...(m.args ?? []));
    process.send({ type: "answer", id: m.id, value });
  } catch (error) {
    process.send({
      type: "answer",
      id: m.id,
      error: String(error.message || error),
    });
  }
});
process.on("disconnect", () => process.exit(0));
