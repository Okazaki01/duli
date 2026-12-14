import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID, randomBytes } from "node:crypto";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
import { preserveLiveScheduler } from "../scripts/preserve-live-scheduler.mjs";
const root = resolve("work/tasks/duli-p138/tmp/backup-" + randomUUID());
await mkdir(root, { recursive: true });
const hubRoot = join(root, "hub"),
  hub = new LocalHub(hubRoot, randomBytes(32));
const identity = (
  await hub.call({
    method: "GET",
    url: "/internal-scheduler-identity",
    trustedScheduler: true,
  })
).json;
const request = async (op, ...args) =>
  (
    await hub.call({
      trustedScheduler: true,
      generation: identity.generation,
      method: "POST",
      url: "/internal-scheduler",
      json: { op, args },
    })
  ).json;
await request("recovery:ready", identity.authority);
const task = randomUUID();
await request(
  "enqueue",
  identity.authority,
  task,
  "verify",
  "synthetic old checkpoint",
);
let current = await request("inspect", identity.authority, task);
await request(
  "control",
  identity.authority,
  task,
  "pause",
  randomUUID(),
  current.revision,
);
const source = new DatabaseSync(join(hubRoot, "hub.db"));
source.prepare("VACUUM INTO ?").run(join(root, "old.sqlite"));
current = await request("inspect", identity.authority, task);
await request(
  "control",
  identity.authority,
  task,
  "cancel",
  randomUUID(),
  current.revision,
);
await hub.close();
const live = new DatabaseSync(join(hubRoot, "hub.db")),
  old = new DatabaseSync(join(root, "old.sqlite"));
preserveLiveScheduler(live, old);
assert.equal(
  old.prepare("SELECT status FROM sched_tasks WHERE id=?").get(task).status,
  "CANCELLED",
);
const point = live
    .prepare("SELECT id FROM sched_checkpoints WHERE task_id=?")
    .get(task).id,
  id = randomUUID();
const values = [
  id,
  identity.authority,
  task,
  point,
  0,
  1,
  "f".repeat(64),
  identity.generation,
];
const insert =
  "INSERT INTO sched_recoveries(id,owner_id,task_id,checkpoint_id,from_epoch,to_epoch,request_hash,generation,status,created_ms) VALUES(?,?,?,?,?,?,?,?,'REJECTED',1)";
live.prepare(insert).run(...values);
old.prepare(insert).run(...values);
live.prepare("UPDATE sched_recoveries SET status='QUEUED'").run();
assert.throws(
  () => preserveLiveScheduler(live, old),
  /RECOVERY_HIGH_WATER_UNAVAILABLE/,
);
live.prepare("UPDATE sched_recoveries SET status='REJECTED'").run();
old.prepare("UPDATE sched_recoveries SET status='QUEUED'").run();
preserveLiveScheduler(live, old);
assert.equal(
  old.prepare("SELECT status FROM sched_recoveries").get().status,
  "REJECTED",
);
for (const db of [live, old]) db.close();
const facts = [
  "old-paused-checkpoint-backup-does-not-revive-cancelled-task",
  "rejected-recovery-cannot-roll-back-to-queued",
  "newer-rejected-recovery-survives-old-queued-backup",
];
await mkdir(resolve("work/tasks/duli-p138/evidence"), { recursive: true });
await writeFile(
  resolve("work/tasks/duli-p138/evidence/backup.json"),
  JSON.stringify(
    { status: "passed", generatedAt: new Date().toISOString(), facts },
    null,
    2,
  ),
);
console.log("PASS", facts);
