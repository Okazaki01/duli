import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { createApp } from "../server/app";
import { coreVersion } from "../shared/learning-core";
const headers = { host: "127.0.0.1:4318", origin: "http://127.0.0.1:4318" };
async function fixture(path = ":memory:") {
  const app = await createApp({
    dataPath: path,
    vaultKey: randomBytes(32),
    port: 4318,
    accountBaseUrl: "http://127.0.0.1:53071",
  });
  return {
    app,
    call: (method: any, url: string, payload?: any) =>
      app.inject({ method, url, headers, payload }),
  };
}
test("Core API preserves origin checks, separate year consent, private source connection and source allowlist", async () => {
  const f = await fixture();
  try {
    const initial = (await f.call("GET", "/api/state")).json();
    assert.equal(initial.learningCore.catalog.books.length, 6);
    const input = {
      questionId: "finance-numeric-01",
      version: coreVersion,
      answers: { p1: "0" },
      operationId: randomUUID(),
      allowReferenceYear: false,
    };
    assert.equal(
      (await f.call("POST", "/api/learning/core/attempts", input)).json().error,
      "CORE_REFERENCE_YEAR_ACK_REQUIRED",
    );
    const foreign = await f.app.inject({
      method: "POST",
      url: "/api/learning/core/attempts",
      headers: { ...headers, origin: "https://foreign.invalid" },
      payload: { ...input, allowReferenceYear: true },
    });
    assert.equal(foreign.statusCode, 403);
    assert.equal(
      (
        await f.call("POST", "/api/learning/core/library/connect", {
          root: "\\\\foreign.invalid\\share",
          acknowledgeLocal: true,
        })
      ).json().error,
      "TEXTBOOK_LOCAL_PATH_REQUIRED",
    );
    assert.equal(
      (
        await f.call(
          "GET",
          "/api/learning/core/textbooks/not-a-registered-source/pages/1",
        )
      ).statusCode,
      404,
    );
    const context = (
      await f.call("GET", "/api/learning/core/agent-context")
    ).json();
    assert.equal(context.privateTextIncluded, false);
    assert.equal(context.modelCalled, false);
    assert.ok(!JSON.stringify(context).includes("sourcePath"));
  } finally {
    await f.app.close();
  }
});
test("Private textbook range reading and OCR search use the registered source hash and retain original page positions", async () => {
  const f = await fixture();
  try {
    const pdf = await f.app.inject({
      method: "GET",
      url: "/api/learning/core/textbooks/finance/pdf",
      headers: { ...headers, range: "bytes=0-15" },
    });
    assert.equal(pdf.statusCode, 206);
    assert.match(pdf.rawPayload.toString(), /^%PDF/);
    assert.equal(pdf.rawPayload.length, 16);
    const page = await f.call(
      "GET",
      "/api/learning/core/textbooks/finance/pages/9",
    );
    assert.equal(page.statusCode, 200);
    assert.equal(page.json().page, 9);
    assert.match(page.json().notice, /OCR/);
    const results = (
      await f.call(
        "GET",
        "/api/learning/core/textbooks/search?q=" +
          encodeURIComponent("财务") +
          "&bookId=finance",
      )
    ).json();
    assert.ok(results.length > 0);
    assert.ok(results.length <= 30);
    assert.ok(
      results.every(
        (r: any) => r.bookId === "finance" && r.page >= 1 && r.page <= 547,
      ),
    );
    assert.equal(
      (
        await f.call("GET", "/api/learning/core/textbooks/finance/pages/99999")
      ).json().error,
      "TEXTBOOK_PAGE_INVALID",
    );
  } finally {
    await f.app.close();
  }
});
test("Backup v4 previews domain counts, rejects score tampering before all writes and accepts older v2 without clearing core records", async () => {
  const a = await fixture(),
    b = await fixture();
  try {
    await a.call("POST", "/api/learning/core/attempts", {
      questionId: "accounting-single-01",
      version: coreVersion,
      answers: { p1: 1 },
      operationId: randomUUID(),
      allowReferenceYear: true,
    });
    await a.call("POST", "/api/notes", {
      title: "保留源笔记",
      content: "校验先于写入",
      subject: "general",
    });
    const data = (await a.call("GET", "/api/export")).json();
    assert.equal(data.formatVersion, 4);
    assert.ok(data.coreData);
    assert.ok(!("sourcePath" in data));
    assert.ok(
      !JSON.stringify(data).includes("OCR文字须对照原页，尚未专业逐字校对。\n"),
    );
    const preview = (await b.call("POST", "/api/import/preview", data)).json();
    assert.equal(preview.coreAdded.attempts, 1);
    assert.equal(
      (await b.call("GET", "/api/state")).json().learningCore.attempts.length,
      0,
    );
    const bad = structuredClone(data);
    bad.coreData.attempts[0].objectiveScore = 999;
    assert.equal(
      (await b.call("POST", "/api/import", bad)).json().error,
      "BACKUP_CONFLICT",
    );
    assert.equal((await b.call("GET", "/api/state")).json().notes.length, 0);
    assert.equal(
      (
        await b.call("POST", "/api/import/confirm", {
          backup: data,
          fingerprint: preview.fingerprint,
        })
      ).statusCode,
      200,
    );
    let state = (await b.call("GET", "/api/state")).json();
    assert.equal(state.learningCore.attempts.length, 1);
    assert.equal(state.notes.length, 1);
    const v2 = { ...data, formatVersion: 2 };
    delete v2.coreData;
    assert.equal((await b.call("POST", "/api/import", v2)).statusCode, 200);
    state = (await b.call("GET", "/api/state")).json();
    assert.equal(state.learningCore.attempts.length, 1);
  } finally {
    await a.app.close();
    await b.app.close();
  }
});
test("Actual SQLite close/reopen preserves a live exam draft, content version and reading notes independently of accounts", async () => {
  const dir = resolve(
    import.meta.dirname,
    "../../../work/tasks/duli-p2-complete-20261106/tmp/core-api-" +
      randomUUID(),
  );
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "study.db");
  let f = await fixture(path);
  let examId = "",
    readingId = "";
  try {
    const core = (await f.call("GET", "/api/state")).json().learningCore,
      b = core.catalog.books[0],
      chapter = b.chapters[0];
    const read = (
      await f.call("PUT", "/api/learning/core/reading", {
        bookId: b.id,
        chapterId: chapter.id,
        completed: true,
        note: "与原章关联的笔记",
        expectedRevision: 0,
        allowReferenceYear: true,
      })
    ).json();
    readingId = read.id;
    const started = (
      await f.call("POST", "/api/learning/core/exams", {
        unit: "paper1",
        year: 2026,
        durationMinutes: 10,
        operationId: randomUUID(),
        allowReferenceYear: true,
      })
    ).json();
    examId = started.exam.id;
    assert.equal(
      (
        await f.call("PUT", "/api/learning/core/exams/" + examId, {
          answers: {
            "paper1-case-01": {
              difference: "10",
              evidence: "重启后继续",
              tax: "50",
            },
          },
          expectedRevision: 1,
        })
      ).statusCode,
      200,
    );
  } finally {
    await f.app.close();
  }
  f = await fixture(path);
  try {
    const core = (await f.call("GET", "/api/state")).json().learningCore;
    assert.equal(
      core.reading.find((r: any) => r.id === readingId).note,
      "与原章关联的笔记",
    );
    assert.equal(
      core.exams.find((e: any) => e.id === examId).answers["paper1-case-01"]
        .evidence,
      "重启后继续",
    );
    assert.equal(
      (
        await f.call("POST", "/api/learning/core/exams/" + examId + "/submit", {
          expectedRevision: 2,
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (await f.call("GET", "/api/state")).json().learningCore.attempts.length,
      1,
    );
  } finally {
    await f.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
