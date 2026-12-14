import { LocalCoordinator } from "../apps/zhiheng/server/modules/assets/coordinator.ts";
import { writeFile, access } from "node:fs/promises";
const root = process.env.P1310_HUB_ROOT,
  key = process.env.P1310_TEST_MASTER,
  mode = process.argv[2];
if (!root || !key) throw Error("TEST_CONTEXT_REQUIRED");
const coord = new LocalCoordinator(root, Buffer.from(key, "base64"));
try {
  if (mode === "host") {
    await coord.call({ method: "GET", url: "/handshake" });
    if (process.connected) process.send({ ready: true });
    await new Promise((ok) => process.once("disconnect", ok));
  } else if (mode === "revoke") {
    const marker = process.env.P1310_MARKER,
      output = process.env.P1310_RESULT,
      task = process.env.P1310_TASK,
      generation = process.env.P1310_GENERATION,
      owner = process.env.P1310_OWNER;
    const deadline = Date.now() + 15000;
    if (process.connected) process.send({ ready: true });
    while (Date.now() < deadline) {
      try {
        await access(marker);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    await access(marker);
    const started = Date.now();
    await writeFile(output + ".started", String(started));
    const result = await coord.call({
      trustedScheduler: true,
      generation,
      method: "POST",
      url: "/internal-scheduler",
      json: { op: "grantTask", args: [owner, task, false] },
    });
    await writeFile(
      output,
      JSON.stringify({
        started,
        finished: Date.now(),
        result: result.json ?? null,
      }),
    );
    if (process.connected)
      process.send({ done: true }, () => process.disconnect());
  } else throw Error("INVALID_TEST_MODE");
} finally {
  await coord.close();
}
