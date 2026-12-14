import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../server/storage.js";
import { questionService } from "../server/modules/questions/index.js";
import { publicQuestions } from "../server/modules/catalog/index.js";
import {
  validateBaseUrl,
  isPublicAddress,
  seal,
  unseal,
} from "../server/modules/model-gateway/security.js";
import {
  buildRequest,
  readResponse,
} from "../server/modules/model-gateway/adapters.js";
import { createApp } from "../server/app.js";
import { context } from "../shared/contracts.js";
import { loadVaultKey } from "../server/vault.js";

test("Local vault key survives reload on the current machine", () => {
  const dir = mkdtempSync(join(tmpdir(), "cpa-vault-test-"));
  try {
    const first = loadVaultKey(dir);
    const second = loadVaultKey(dir);
    assert.equal(first.length, 32);
    assert.ok(first.equals(second));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Comprehensive profile cannot submit professional demo questions", async () => {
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
    const update = await app.inject({
      method: "PUT",
      url: "/api/profile",
      headers,
      payload: { ...initial.profile, stage: "comprehensive" },
    });
    assert.equal(update.statusCode, 200);
    const answer = await app.inject({
      method: "POST",
      url: "/api/attempts",
      headers,
      payload: {
        questionId: "acc-01-v1",
        choice: 1,
        systemId: "CN_CPA",
        packVersion: context.packVersion,
        idempotencyKey: randomUUID(),
      },
    });
    assert.equal(answer.statusCode, 400);
    assert.equal(answer.json().error, "STAGE_CONTENT_UNAVAILABLE");
  } finally {
    await app.close();
  }
});

test("Public catalog never returns answer keys or explanations", () => {
  for (const q of publicQuestions()) {
    assert.equal("correct" in q, false);
    assert.equal("explanation" in q, false);
    assert.equal(q.systemId, "CN_CPA");
  }
});
test("Answer submission is persistent, deterministic and idempotent", () => {
  const store = createStore(":memory:");
  try {
    const service = questionService(store.scope("questions.attempts"));
    const input = {
      questionId: "acc-01-v1",
      choice: 1,
      systemId: "CN_CPA",
      packVersion: context.packVersion,
      idempotencyKey: randomUUID(),
    };
    const a = service.submit(input),
      b = service.submit(input);
    assert.equal(a.attempt.id, b.attempt.id);
    assert.equal(a.attempt.correct, true);
    assert.equal(service.all().length, 1);
    assert.throws(
      () => service.submit({ ...input, choice: 0 }),
      /IDEMPOTENCY_CONFLICT/,
    );
    assert.throws(() => service.submit({ ...input, systemId: "US_CPA" }));
    assert.throws(() => service.submit({ ...input, packVersion: "CN-2027" }));
  } finally {
    store.close();
  }
});
test("Remote URL validation blocks non-HTTPS and local access", () => {
  for (const url of [
    "http://example.com/v1",
    "https://127.0.0.1/v1",
    "https://[::1]/v1",
    "https://user:pass@example.com/v1",
    "https://example.com:8443/v1",
    "https://example.com/v1?q=1",
    "https://localhost/v1",
    "https://2130706433/v1",
    "https://example.com/v1/chat/completions",
  ])
    assert.throws(() => validateBaseUrl(url, "openai-chat"), url);
  assert.equal(
    validateBaseUrl("https://example.com/v1/", "openai-chat"),
    "https://example.com/v1",
  );
});
test("SSRF address guard covers private, metadata, mapped IPv6 and reserved ranges", () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.4.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "192.0.2.1",
    "198.18.0.1",
    "224.0.0.1",
    "::1",
    "fe80::1",
    "fc00::1",
    "::ffff:127.0.0.1",
    "2001:db8::1",
  ])
    assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress("1.1.1.1"), true);
});
test("Local models have an exact loopback and port boundary", () => {
  assert.equal(
    validateBaseUrl("http://127.0.0.1:11434/api", "ollama"),
    "http://127.0.0.1:11434/api",
  );
  for (const url of [
    "http://127.0.0.1:8080/api",
    "http://192.168.1.1:11434/api",
    "https://example.com/api",
    "http://127.0.0.1:11434/v1",
  ])
    assert.throws(() => validateBaseUrl(url, "ollama"));
});
test("Authenticated encryption binds secret to provider and rejects wrong key", () => {
  const key = randomBytes(32),
    cipher = seal("synthetic-test-secret", key, "provider-a");
  assert.equal(cipher.includes("synthetic-test-secret"), false);
  assert.equal(unseal(cipher, key, "provider-a"), "synthetic-test-secret");
  assert.throws(() => unseal(cipher, key, "provider-b"));
  assert.throws(() => unseal(cipher, randomBytes(32), "provider-a"));
});
test("Four protocol adapters map requests and parse their own responses", () => {
  assert.equal(
    buildRequest({ type: "openai-chat", model: "test" }, "hello", "dummy").path,
    "/chat/completions",
  );
  assert.equal(
    buildRequest({ type: "openai-responses", model: "test" }, "hello", "dummy")
      .path,
    "/responses",
  );
  assert.equal(
    buildRequest({ type: "anthropic", model: "test",maxOutputTokens:1200 }, "hello", "dummy")
      .headers["x-api-key"],
    "dummy",
  );
  assert.equal(
    buildRequest({ type: "ollama", model: "test" }, "hello").path,
    "/chat",
  );
  assert.equal(
    readResponse("openai-chat", {
      choices: [{ message: { content: "chat" } }],
    }),
    "chat",
  );
  assert.equal(
    readResponse("openai-responses", {
      output: [{ content: [{ type: "output_text", text: "response" }] }],
    }),
    "response",
  );
  assert.equal(
    readResponse("anthropic", { content: [{ type: "text", text: "native" }] }),
    "native",
  );
  assert.equal(
    readResponse("ollama", { message: { content: "local" } }),
    "local",
  );
  assert.throws(() => readResponse("openai-chat", {}), /EMPTY_RESPONSE/);
});
test("API lifecycle preserves data and never exports a saved provider secret", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cpa-test-"));
  const key = randomBytes(32),
    dataPath = join(dir, "test.db");
  const headers = { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317" };
  let app = await createApp({ dataPath, vaultKey: key, port: 4317 });
  try {
    const badOrigin = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: { host: headers.host, origin: "https://attacker.example" },
      payload: {},
    });
    assert.equal(badOrigin.statusCode, 403);
    const badHost = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { host: "attacker.example" },
    });
    assert.equal(badHost.statusCode, 403);
    let r = await app.inject({
      method: "POST",
      url: "/api/attempts",
      headers,
      payload: {
        questionId: "acc-01-v1",
        choice: 0,
        systemId: "CN_CPA",
        packVersion: context.packVersion,
        idempotencyKey: randomUUID(),
      },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().attempt.correct, false);
    r = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers,
      payload: {
        title: "学习会计等式",
        subject: "accounting",
        minutes: 25,
        dueDate: "2026-11-02",
      },
    });
    assert.equal(r.statusCode, 200);
    const taskId = r.json().id;
    r = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers,
      payload: {
        title: "invalid",
        subject: "accounting",
        minutes: 25,
        dueDate: "2026-02-30",
      },
    });
    assert.equal(r.statusCode, 400);
    r = await app.inject({
      method: "PATCH",
      url: "/api/tasks/" + taskId,
      headers,
      payload: { done: true },
    });
    assert.equal(r.statusCode, 200);
    r = await app.inject({
      method: "POST",
      url: "/api/notes",
      headers,
      payload: {
        title: "复盘",
        subject: "accounting",
        content: "区分资产和权益。",
      },
    });
    assert.equal(r.statusCode, 200);
    r = await app.inject({
      method: "POST",
      url: "/api/providers",
      headers,
      payload: {
        name: "测试配置",
        type: "openai-chat",
        baseUrl: "https://example.com/v1",
        model: "synthetic",
        apiKey: "never-export-this-synthetic-secret",
        dailyLimit: 10,
        enabled: true,
      },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().hasKey, true);
    assert.ok(!r.body.includes("never-export-this"));
    r = await app.inject({ method: "GET", url: "/api/export", headers });
    assert.equal(r.statusCode, 200);
    assert.ok(!r.body.includes("never-export-this"));
    assert.ok(!r.body.includes("encryptedKey"));
    await app.close();
    app = await createApp({ dataPath, vaultKey: key, port: 4317 });
    r = await app.inject({ method: "GET", url: "/api/state", headers });
    const state = r.json();
    assert.equal(state.attempts.length, 1);
    assert.equal(state.tasks[0].done, true);
    assert.equal(state.notes[0].content, "区分资产和权益。");
    assert.equal(state.providers[0].hasKey, true);
    assert.equal("correct" in state.questions[0], false);
    r = await app.inject({
      method: "POST",
      url: "/api/tutor",
      headers,
      payload: { prompt: "如何复盘", mentor: "reviewer" },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().offline, true);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
