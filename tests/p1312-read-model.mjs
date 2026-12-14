import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
const root = resolve("work/tasks/duli-p1312/tmp/read-model-" + randomUUID());
await mkdir(root, { recursive: true });
const hub = new LocalHub(root, randomBytes(32));
try {
  const identity = (
    await hub.call({
      trustedScheduler: true,
      method: "GET",
      url: "/internal-scheduler-identity",
    })
  ).json;
  await hub.call({
    trustedScheduler: true,
    generation: identity.generation,
    method: "POST",
    url: "/internal-scheduler",
    json: { op: "events:ready", args: [identity.authority] },
  });
  const engine = hub.scheduler,
    target = randomUUID(),
    revoked = randomUUID();
  await engine.enqueue(identity.authority, target, "verify", "检索目标在旧页");
  await engine.enqueue(
    identity.authority,
    revoked,
    "verify",
    "禁止从搜索泄露撤权正文",
  );
  await engine.grantTask(identity.authority, revoked, false);
  for (let i = 0; i < 60; i++)
    await engine.enqueue(
      identity.authority,
      randomUUID(),
      "verify",
      "newer ordinary " + i,
    );
  const page = await engine.center.list(identity.authority, 0);
  assert.equal(page.items.length, 50);
  assert.equal(page.next, 50);
  const found = await engine.center.list(identity.authority, 0, "", "检索目标");
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].taskId, target);
  assert.equal(
    (await engine.center.list(identity.authority, 0, "", "泄露撤权")).items
      .length,
    0,
  );
  const detail = await engine.center.detail(identity.authority, revoked);
  assert.equal(detail.input, null);
  assert.deepEqual(detail.events, []);
  await assert.rejects(
    () => engine.center.list(randomUUID(), 0),
    /AUTHORITY|OWNER|SCOPE/,
  );
  console.log(
    JSON.stringify({
      pagination: true,
      searchBeyondFirstPage: true,
      revokedSearchRedacted: true,
      localOwnerScope: true,
      realSqlite: true,
    }),
  );
} finally {
  await hub.close();
}
