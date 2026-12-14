import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { createApp } from "./app.js";
import { loadVaultKey } from "./vault.js";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.CPA_DATA_DIR
  ? resolve(process.env.CPA_DATA_DIR)
  : process.platform === 'win32' && process.env.APPDATA ? join(process.env.APPDATA,'ZhihengCPA','data') : resolve(root, ".local");
const port = Number(process.env.PORT ?? 4318);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error("Invalid PORT");
const app = await createApp({
  dataPath: resolve(dataDir, "study.db"),
  vaultKey: loadVaultKey(dataDir),
  port,
  staticDir: resolve(root, "dist"),
  wikiLayaScript:resolve(root,"desktop","wiki-laya.py"),
  classroomLauncherPath: resolve(root,"desktop","classroom-engine.py"),
});
await app.listen({ host: "127.0.0.1", port });
console.log(`独砺 DULI 本地工作区: http://127.0.0.1:${port}`);
console.log("仅供本机个人使用。题目为自编演示，正式内容与生产账号尚未接入。");
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    await app.close();
    process.exit(0);
  });
