import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { preserveLiveScheduler } from "../scripts/preserve-live-scheduler.mjs";
const dir = resolve("work/tasks/duli-p1310/tmp/backup-" + randomUUID()),
  liveRoot = join(dir, "data", "hub"),
  stagedRoot = join(dir, "staged");
await mkdir(stagedRoot, { recursive: true });
const master = randomBytes(32),
  hub = new LocalHub(liveRoot, master),
  facts = [];
const identity = (
  await hub.call({
    trustedScheduler: true,
    method: "GET",
    url: "/internal-scheduler-identity",
  })
).json;
const invoke = async (op, ...args) =>
  (
    await hub.call({
      trustedScheduler: true,
      generation: identity.generation,
      method: "POST",
      url: "/internal-scheduler",
      json: { op, args },
    })
  ).json;
let restarted;
try {
  await invoke("events:ready", identity.authority);
  const publication = {
    aggregateType: "system",
    aggregateId: identity.authority,
    kind: "SYSTEM_NOTICE",
    requestId: randomUUID(),
    payload: { code: "SYNC_COMPLETED" },
  };
  await invoke("events:publish", identity.authority, publication);
  let list;
  for (let n = 0; n < 50; n++) {
    list = await invoke("events:list", identity.authority);
    if (list.unreadCount === 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(list.unreadCount, 1);
  const first = list.items[0],
    cursor = list.cursor;
  const snapshot = new DatabaseSync(join(liveRoot, "hub.db"));
  snapshot.prepare("VACUUM INTO ?").run(join(stagedRoot, "hub.db"));
  snapshot.close();
  await invoke("events:read", identity.authority, first.id);
  await new Promise((r) => setTimeout(r, 1500));
  await hub.close();
  const live = new DatabaseSync(join(liveRoot, "hub.db")),
    staged = new DatabaseSync(join(stagedRoot, "hub.db"));
  const counts = (table) =>
    live.prepare("SELECT count(*) n FROM " + table).get().n;
  const before = {
    events: counts("sched_bus_events"),
    inbox: counts("sched_bus_inbox"),
    deliveries: counts("sched_bus_deliveries"),
  };
  preserveLiveScheduler(live, staged);
  assert.notEqual(
    staged
      .prepare("SELECT read_ms FROM sched_notifications WHERE id=?")
      .get(first.id).read_ms,
    null,
  );
  assert.equal(
    staged.prepare("SELECT last_seq FROM sched_feed_heads").get().last_seq,
    live.prepare("SELECT last_seq FROM sched_feed_heads").get().last_seq,
  );
  for (const [key, table] of [
    ["events", "sched_bus_events"],
    ["inbox", "sched_bus_inbox"],
    ["deliveries", "sched_bus_deliveries"],
  ])
    assert.equal(
      staged.prepare("SELECT count(*) n FROM " + table).get().n,
      before[key],
    );
  facts.push(
    "restore-preserves-read-state-cursors-inbox-and-no-trigger-duplicates",
  );
  assert.equal(
    staged
      .prepare(
        "SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'sched_bus_%'",
      )
      .get().n,
    7,
  );
  facts.push("transactional-restore-reinstates-all-source-triggers");
  const currentRead = staged
    .prepare("SELECT read_ms FROM sched_notifications WHERE id=?")
    .get(first.id).read_ms;
  staged
    .prepare("UPDATE sched_notifications SET read_ms=read_ms+1 WHERE id=?")
    .run(first.id);
  assert.throws(
    () => preserveLiveScheduler(live, staged),
    /NOTIFICATION_HIGH_WATER_UNAVAILABLE/,
  );
  staged
    .prepare("UPDATE sched_notifications SET read_ms=? WHERE id=?")
    .run(currentRead, first.id);
  const newGeneration = randomUUID();
  staged
    .prepare("UPDATE meta SET v=? WHERE k='recoveryGeneration'")
    .run(newGeneration);
  live.close();
  staged.close();
  facts.push("conflicting-read-timestamp-refuses-restore");
  restarted = new LocalHub(stagedRoot, master);
  const newList = (
    await restarted.call({
      generation: newGeneration,
      method: "GET",
      url: "/notifications",
    })
  ).json;
  assert.equal(newList.unreadCount, 0);
  assert.equal(newList.items.length, 1);
  await assert.rejects(
    () =>
      restarted.call({
        generation: newGeneration,
        method: "GET",
        url: "/events/replay?cursor=" + encodeURIComponent(cursor),
      }),
    /事件权限或游标已变化/,
  );
  facts.push(
    "restored-generation-invalidates-old-cursor-without-unreading-notice",
  );
  const fresh = (
    await restarted.call({
      generation: newGeneration,
      method: "GET",
      url: "/events/replay?cursor=" + encodeURIComponent(newList.cursor),
    })
  ).json;
  assert.equal(fresh.items.length, 0);
  facts.push(
    "fresh-authorized-cursor-continues-without-duplicate-notification",
  );
} catch (e) {
  facts.push({ failed: String(e.stack || e) });
  console.error(e);
  process.exitCode = 1;
} finally {
  await hub.close().catch(() => {});
  await restarted?.close();
  await mkdir(resolve("work/tasks/duli-p1310/evidence"), { recursive: true });
  await writeFile(
    resolve("work/tasks/duli-p1310/evidence/backup.json"),
    JSON.stringify(
      {
        status: facts.every((x) => typeof x === "string") ? "passed" : "failed",
        generatedAt: new Date().toISOString(),
        facts,
      },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify(facts, null, 2));
