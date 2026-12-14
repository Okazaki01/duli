import { mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { startDatabase, freePort } from "../../scripts/database-runtime.mjs";
import { startSyntheticS3 } from "./r2-s3.mjs";
import { createApp } from "../../apps/zhiheng/server/app.ts";

export async function startTaskEnvironment(
  taskRoot = "work/tasks/duli-p1312",
  { serverEntry = resolve("work/tasks/p1-implementation/cache/server/services/api/src/main.js") } = {},
) {
  const root = resolve(taskRoot, "tmp/ui-" + randomUUID());
  await mkdir(root, { recursive: true });
  const db = await startDatabase({ directory: join(root, "db") });
  let s3, backend, web;
  try {
    s3 = await startSyntheticS3(root);
    const port = await freePort(),
      origin = "http://127.0.0.1:" + port;
    Object.assign(process.env, db.env, {
      NODE_ENV: "test",
      PUBLIC_ORIGIN: origin,
      DISABLE_WORKER: "1",
      DULI_S3_ENDPOINT: s3.endpoint,
      DULI_S3_BUCKET: s3.bucket,
      DULI_S3_ACCESS_KEY_ID: s3.credentials.accessKeyId,
      DULI_S3_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
    });
    backend = await createRequire(import.meta.url)(resolve(serverEntry)).createApplication();
    await backend.app.listen(port, "127.0.0.1");
    const master = randomBytes(32);
    web = await createApp({
      dataPath: join(root, "web/study.db"),
      vaultKey: master,
      port: 0,
      accountBaseUrl: origin,
      staticDir: resolve("apps/zhiheng/dist"),
    });
    await web.listen({ host: "127.0.0.1", port: 0 });
    const email = randomUUID() + "@p1312-ui.invalid",
      password = "P1312-only-test-password!";
    const registration = await fetch(origin + "/api/v1/auth/register", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, displayName: "独砺验收" }),
    });
    if (registration.status !== 201) throw Error("FIXTURE_REGISTRATION_FAILED");
    const owner = (await registration.json()).user.id;
    return {
      root,
      db,
      s3,
      backend,
      web,
      owner,
      email,
      password,
      master,
      origin,
      port,
      webOrigin: "http://127.0.0.1:" + web.server.address().port,
      close: async () => {
        await web.close();
        await backend.close();
        await s3.stop();
        await db.stop();
      },
    };
  } catch (e) {
    await web?.close();
    await backend?.close();
    await s3?.stop();
    await db.stop();
    throw e;
  }
}
