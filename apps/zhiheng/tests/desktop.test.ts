import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.js";
import { createStore } from "../server/storage.js";
import { migrateLegacy } from "../desktop/migrate.js";
import { loadVaultKey } from "../server/vault.js";
import { questionService } from "../server/modules/questions/index.js";
import type { Attempt } from "../shared/contracts.js";

test("Importing older attempts preserves chronological first and latest results", () => {
  const store = createStore(":memory:");
  const repo = store.scope<Attempt>("questions.attempts");
  const recent = {
    id: randomUUID(),
    questionId: "acc-01-v1",
    choice: 1,
    correct: true,
    createdAt: "2026-11-02T10:00:00.000Z",
    idempotencyKey: randomUUID(),
  };
  repo.put(recent.idempotencyKey, recent);
  const service = questionService(repo);
  try {
    service.restore([
      {
        id: randomUUID(),
        questionId: "acc-01-v1",
        choice: 0,
        correct: false,
        createdAt: "2026-11-01T10:00:00.000Z",
        idempotencyKey: randomUUID(),
      },
    ]);
    const ordered = service.all();
    assert.equal(ordered[0].correct, false);
    assert.equal(ordered.at(-1)?.id, recent.id);
    assert.equal(ordered.at(-1)?.correct, true);
  } finally {
    store.close();
  }
});

test("Desktop server uses an ephemeral port and rejects unauthenticated access", async () => {
  const token = randomBytes(32).toString("hex");
  const app = await createApp({
    dataPath: ":memory:",
    vaultKey: randomBytes(32),
    port: 0,
    desktopToken: token,
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    assert.equal((await fetch(origin + "/api/state")).status, 401);
    assert.equal(
      (
        await fetch(origin + "/api/state", {
          headers: { "x-desktop-session": "bad" },
        })
      ).status,
      401,
    );
    const valid = await fetch(origin + "/api/health", {
      headers: { "x-desktop-session": token },
    });
    assert.equal(valid.status, 200);
    assert.equal((await valid.json()).mode, "desktop");
    const forged = await fetch(origin + "/api/tasks", {
      method: "POST",
      headers: {
        "x-desktop-session": token,
        origin: "https://attacker.example",
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(forged.status, 403);
  } finally {
    await app.close();
  }
});

test("Backup preview does not write; restore is validated, additive and idempotent", async () => {
  const app = await createApp({
    dataPath: ":memory:",
    vaultKey: randomBytes(32),
    port: 4317,
  });
  const headers = { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317" };
  try {
    const initial = (
      await app.inject({ method: "GET", url: "/api/state", headers })
    ).json();
    const fixture = {
      formatVersion: 1,
      profile: { ...initial.profile, displayName: "Restored" },
      attempts: [
        {
          id: randomUUID(),
          questionId: "acc-01-v1",
          choice: 1,
          correct: false,
          createdAt: new Date().toISOString(),
          idempotencyKey: randomUUID(),
        },
      ],
      tasks: [
        {
          id: randomUUID(),
          title: "Restored task",
          subject: "accounting",
          minutes: 20,
          dueDate: "2026-11-02",
          done: true,
        },
      ],
      notes: [
        {
          id: randomUUID(),
          title: "Restored note",
          content: "Useful knowledge",
          subject: "general",
          updatedAt: new Date().toISOString(),
        },
      ],
      providers: [{ apiKey: "never-import-this" }],
    };
    const preview = await app.inject({
      method: "POST",
      url: "/api/import/preview",
      headers,
      payload: fixture,
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().added.notes, 1);
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/state", headers })).json()
        .notes.length,
      0,
    );
    let result = await app.inject({
      method: "POST",
      url: "/api/import",
      headers,
      payload: fixture,
    });
    assert.equal(result.statusCode, 200);
    result = await app.inject({
      method: "POST",
      url: "/api/import",
      headers,
      payload: fixture,
    });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json().added, { attempts: 0, tasks: 0, notes: 0 });
    const state = (
      await app.inject({ method: "GET", url: "/api/state", headers })
    ).json();
    assert.equal(state.profile.displayName, "Restored");
    assert.equal(state.attempts[0].correct, true);
    assert.equal(state.providers.length, 0);
    const conflict = {
      ...fixture,
      profile: { ...fixture.profile, displayName: "Should not overwrite" },
      attempts: [{ ...fixture.attempts[0], choice: 0 }],
    };
    result = await app.inject({
      method: "POST",
      url: "/api/import",
      headers,
      payload: conflict,
    });
    assert.equal(result.statusCode, 400);
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/state", headers })).json()
        .profile.displayName,
      "Restored",
    );
    result = await app.inject({
      method: "POST",
      url: "/api/import",
      headers,
      payload: {
        ...fixture,
        profile: { ...fixture.profile, systemId: "US_CPA" },
      },
    });
    assert.equal(result.statusCode, 400);
  } finally {
    await app.close();
  }
});

test("Failed storage transaction leaves all namespaces unchanged", () => {
  const store = createStore(":memory:");
  const a = store.scope<{ text: string }>("first"),
    b = store.scope<{ text: string }>("second");
  try {
    assert.throws(() =>
      store.transaction(() => {
        a.put("a", { text: "one" });
        b.put("b", { text: "two" });
        throw new Error("fail");
      }),
    );
    assert.equal(a.all().length, 0);
    assert.equal(b.all().length, 0);
  } finally {
    store.close();
  }
});

test("Legacy migration snapshots a live SQLite database and preserves the source vault", async () => {
  const root = mkdtempSync(join(tmpdir(), "cpa-migration-test-"));
  const source = join(root, "old"),
    target = join(root, "new");
  mkdirSync(source);
  const key = loadVaultKey(source);
  const store = createStore(join(source, "study.db"));
  store
    .scope("knowledge.notes")
    .put("test", { title: "legacy", content: "preserve me" });
  try {
    assert.equal(await migrateLegacy(source, target), true);
    assert.ok(loadVaultKey(target).equals(key));
    const copied = createStore(join(target, "study.db"));
    try {
      assert.equal(
        copied.scope<{ content: string }>("knowledge.notes").get("test")
          ?.content,
        "preserve me",
      );
    } finally {
      copied.close();
    }
    assert.equal(await migrateLegacy(source, target), false);
    assert.equal(store.scope("knowledge.notes").all().length, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
