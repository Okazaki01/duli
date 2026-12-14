import { createInterface } from "node:readline";
import { startTestWitness } from "./witness.ts";
const lines = createInterface({ input: process.stdin });
const first = await new Promise((resolve) => lines.once("line", resolve));
const config = JSON.parse(first);
if (config.mode !== "TEST") throw Error("TEST_ONLY");
const witness = startTestWitness(config.path, config.token);
await new Promise((resolve) =>
  witness.server.listen(config.port, "127.0.0.1", resolve),
);
process.stdout.write(
  JSON.stringify({ ready: true, port: config.port, mode: "TEST" }) + "\n",
);
process.once("SIGTERM", async () => {
  await witness.close();
  process.exit(0);
});
