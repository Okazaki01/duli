import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createApp } from "../apps/zhiheng/server/app.ts";
import { LocalCoordinator } from "../apps/zhiheng/server/modules/assets/coordinator.ts";
const root = resolve("work/tasks/duli-p1312/tmp/boundary-" + randomUUID());
await mkdir(root, { recursive: true });
const master = randomBytes(32),
  desktopToken = randomBytes(32).toString("hex");
const web = await createApp({
  dataPath: join(root, "study.db"),
  vaultKey: master,
  port: 0,
});
await web.listen({ host: "127.0.0.1", port: 0 });
const webOrigin = "http://127.0.0.1:" + web.server.address().port;
const desktop = await createApp({
  dataPath: join(root, "study.db"),
  vaultKey: master,
  port: 0,
  desktopToken,
  taskRuntime: {
    workerPath: resolve("packages/scheduler/worker.mjs"),
    processScript: resolve("packages/scheduler/windows-process.ps1"),
  },
});
await desktop.listen({ host: "127.0.0.1", port: 0 });
const desktopOrigin = "http://127.0.0.1:" + desktop.server.address().port;
let webCookie = "",
  desktopCookie = "";
async function request(origin, path, method = "GET", body) {
  const isDesktop = origin === desktopOrigin;
  const r = await fetch(origin + "/api/v2/hub/local" + path, {
    method,
    headers: {
      Origin: origin,
      "X-Duli-Client": "AssetCenter",
      "Content-Type": "application/json",
      ...(isDesktop ? { "X-Desktop-Session": desktopToken } : {}),
      Cookie: isDesktop ? desktopCookie : webCookie,
    },
    body:
      method === "GET" || body === undefined ? undefined : JSON.stringify(body),
  });
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  if (cookie) {
    if (isDesktop) desktopCookie = cookie;
    else webCookie = cookie;
  }
  return { status: r.status, json: await r.json() };
}
try {
  // Web wins the existing coordinator election by accessing local ordinary assets.
  assert.equal((await request(webOrigin, "/session", "POST", {})).status, 200);
  assert.equal((await request(webOrigin, "/assets")).status, 200);
  assert.equal(
    (await request(desktopOrigin, "/session", "POST", {})).status,
    200,
  );
  assert.equal(
    (await request(desktopOrigin, "/tasks/enable", "POST", {})).status,
    200,
  );
  const taskId = randomUUID(),
    requestId = randomUUID();
  assert.equal(
    (
      await request(desktopOrigin, "/tasks", "POST", {
        taskId,
        requestId,
        capability: "verify",
        input: "boundary ordinary",
      })
    ).status,
    200,
  );
  const forbidden=randomUUID();
  const mixed=await request(desktopOrigin,"/tasks","POST",{
    taskId:forbidden,requestId:randomUUID(),capability:"verify",input:"DULI-MIXED-INPUT:"+forbidden,
  });
  assert.equal(mixed.status,409);
  assert.equal((await request(desktopOrigin,"/tasks/"+forbidden)).status,404);
  const script=await request(desktopOrigin,"/tasks","POST",{
    taskId:randomUUID(),requestId:randomUUID(),capability:"external",input:"unapproved command",
  });
  assert.equal(script.status,409);
  for (const suffix of [
    "/tasks",
    "/tasks/" + taskId,
    "/tasks/" + taskId + "/pause",
    "/task-artifacts",
    "/task-artifacts/" + randomUUID() + "/approve",
    "//foo/task-artifacts/" + randomUUID() + "/approve",
  ]) {
    const r = await request(
      webOrigin,
      suffix,
      suffix.endsWith("pause") || suffix.endsWith("approve") ? "POST" : "GET",
      { trustedDesktop: true },
    );
    assert.ok([400, 403].includes(r.status), JSON.stringify({ suffix, r }));
  }
  const internal = await request(
    desktopOrigin,
    "/internal-task-runtime",
    "POST",
    { trustedTaskConfig: true, workerPath: "evil-worker.mjs" },
  );
  assert.notEqual(internal.status, 200);
  console.log(
    JSON.stringify({
      webFirstDesktopEnable: true,
      webLocalTaskDenied: true,
      webApprovalDenied: true,
      normalizedPathDenied: true,
      bodyCannotElevateRuntime: true,
      restrictedMixedAndExternalClosed:true,
    }),
  );
} finally {
  await desktop.close();
  await web.close();
}
const handoffRoot = join(root, "handoff"),
  handoffKey = randomBytes(32);
const firstWeb = new LocalCoordinator(handoffRoot, handoffKey);
const survivingDesktop = new LocalCoordinator(handoffRoot, handoffKey, {
  workerPath: resolve("packages/scheduler/worker.mjs"),
  processScript: resolve("packages/scheduler/windows-process.ps1"),
});
const nextWeb = new LocalCoordinator(handoffRoot, handoffKey);
let firstClosed = false;
try {
  const generation = (await firstWeb.call({ method: "GET", url: "/handshake" }))
    .json.generation;
  await survivingDesktop.call({
    trustedDesktop: true,
    generation,
    method: "POST",
    url: "/tasks/enable",
    json: {},
  });
  await firstWeb.close();
  firstClosed = true;
  const nextGeneration = (
    await nextWeb.call({ method: "GET", url: "/handshake" })
  ).json.generation;
  const cap = (
    await survivingDesktop.call({
      trustedDesktop: true,
      generation: nextGeneration,
      method: "GET",
      url: "/tasks/capabilities",
    })
  ).json;
  assert.equal(cap.enabled, true);
  console.log(
    JSON.stringify({
      webWinsAgainAfterCoordinatorExit: true,
      survivingDesktopReinstallsRuntime: true,
    }),
  );
} finally {
  await survivingDesktop.close();
  await nextWeb.close();
  if (!firstClosed) await firstWeb.close();
}
