import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  DELIVERY_INSPECTION_LIMIT,
  validateDeliveryFile,
} from "../packages/scheduler/src/delivery-formats.ts";

const bundledPython = join(
  process.env.USERPROFILE ?? "",
  ".cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe",
);
const python =
  process.env.DULI_TEST_PYTHON ??
  (existsSync(bundledPython) ? bundledPython : "python");

function fixture(kind) {
  const process = spawnSync(
    python,
    ["tests/fixtures/p1311-delivery-fixtures.py", kind],
    {
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    },
  );
  assert.equal(process.status, 0, process.stderr.toString("utf8"));
  assert.ok(process.stdout.length > 0, `empty ${kind} fixture`);
  return process.stdout;
}

function inspection(filename, bytes, overrides = {}) {
  const digest = createHash("sha256").update(bytes).digest("hex");
  return validateDeliveryFile({
    filename,
    expectedSize: bytes.length,
    expectedSha256: digest,
    // Deliberately split signatures across chunks.
    open: async () =>
      Readable.from([
        bytes.subarray(0, 1),
        bytes.subarray(1, 7),
        bytes.subarray(7),
      ]),
    ...overrides,
  });
}

const cases = [];
async function pass(name, test) {
  await test();
  cases.push(name);
  console.log("PASS", name);
}

for (const [extension, contents, mime, category] of [
  ["txt", "合成学习资料\n", "text/plain", "document"],
  ["md", "# 学习笔记\n", "text/markdown", "document"],
  ["csv", "科目,得分\n会计,88\n", "text/csv", "sheet"],
]) {
  await pass(`valid ${extension} whole-file hash and MIME`, async () => {
    const bytes = Buffer.from(contents);
    const result = await inspection(`synthetic.${extension}`, bytes, {
      declaredMime: mime,
    });
    assert.equal(result.status, "ACTIVE");
    assert.equal(
      result.sha256,
      createHash("sha256").update(bytes).digest("hex"),
    );
    assert.equal(result.size, bytes.length);
    assert.equal(result.mime, mime);
    assert.equal(result.category, category);
    assert.equal(result.preview, "plain-text");
  });
}

for (const kind of ["png", "jpg", "pdf"]) {
  await pass(`real ${kind} file and truncated file`, async () => {
    const bytes = fixture(kind);
    const good = await inspection(`synthetic.${kind}`, bytes);
    assert.equal(good.status, "ACTIVE");
    assert.equal(
      good.preview,
      kind === "pdf" ? "isolated-pdf" : "isolated-image",
    );
    const truncated = await inspection(
      `synthetic.${kind}`,
      bytes.subarray(0, -8),
    );
    assert.equal(truncated.status, "QUARANTINED");
    assert.equal(truncated.preview, "none");
  });
}

for (const kind of ["docx", "pptx", "xlsx"]) {
  await pass(`real ${kind} through Office sandbox`, async () => {
    const result = await inspection(`synthetic.${kind}`, fixture(kind));
    assert.equal(result.status, "ACTIVE");
    assert.equal(result.reason, "sandbox-ooxml");
    assert.equal(typeof result.officeText, "string");
  });
}

await pass(
  "default PPTX printer settings remain quarantined by P1.2",
  async () => {
    const result = await inspection("synthetic.pptx", fixture("pptx-default"));
    assert.equal(result.status, "QUARANTINED");
    assert.equal(result.reason, "office-inspection-failed");
  },
);

await pass("spreadsheet formula cannot bypass Office quarantine", async () => {
  const result = await inspection("synthetic.xlsx", fixture("formula"));
  assert.equal(result.status, "QUARANTINED");
  assert.equal(result.reason, "office-inspection-failed");
});

await pass("ZIP remains isolated and malformed ZIP is identified", async () => {
  const bytes = fixture("zip");
  const result = await inspection("synthetic.zip", bytes);
  assert.equal(result.status, "QUARANTINED");
  assert.equal(result.reason, "uninspected-container");
  assert.equal(result.preview, "none");
  const broken = await inspection("synthetic.zip", bytes.subarray(0, -8));
  assert.equal(broken.status, "QUARANTINED");
  assert.equal(broken.reason, "malformed-file");
});

await pass("wrong MIME and false extension remain quarantined", async () => {
  const image = fixture("png");
  assert.equal(
    (
      await inspection("synthetic.png", image, {
        declaredMime: "application/pdf",
      })
    ).reason,
    "mime-mismatch",
  );
  assert.equal(
    (await inspection("synthetic.pdf", image)).reason,
    "signature-mismatch",
  );
});

await pass("full text encoding checked beyond sniffing prefix", async () => {
  const corrupted = Buffer.concat([
    Buffer.alloc(9000, 0x61),
    Buffer.from([0xff]),
  ]);
  const result = await inspection("synthetic.txt", corrupted);
  assert.equal(result.status, "QUARANTINED");
  assert.equal(result.reason, "malformed-file");
});

await pass("PNG CRC corruption remains quarantined", async () => {
  const bytes = Buffer.from(fixture("png"));
  bytes[bytes.length - 1] ^= 1;
  const result = await inspection("synthetic.png", bytes);
  assert.equal(result.status, "QUARANTINED");
  assert.equal(result.reason, "malformed-file");
});

await pass("size and digest mismatches fail closed", async () => {
  const data = Buffer.from("test");
  await assert.rejects(
    inspection("test.txt", data, { expectedSha256: "0".repeat(64) }),
    /DELIVERY_INTEGRITY_MISMATCH/,
  );
  await assert.rejects(
    inspection("test.txt", data, { expectedSize: data.length + 1 }),
    /DELIVERY_INTEGRITY_MISMATCH/,
  );
  await assert.rejects(
    inspection("test.txt", data, { expectedSize: data.length - 1 }),
    /DELIVERY_INTEGRITY_MISMATCH/,
  );
  await assert.rejects(
    inspection("test.txt", data, { expectedSha256: "bad" }),
    /DELIVERY_HASH_INVALID/,
  );
  await assert.rejects(
    inspection("test.txt", data, { expectedSize: 0 }),
    /DELIVERY_SIZE_INVALID/,
  );
});

await pass("unsafe filenames and unsupported extensions rejected", async () => {
  const data = Buffer.from("data");
  for (const name of ["../escape.txt", "a..txt", "test.exe", "CON.txt"])
    await assert.rejects(inspection(name, data), /DELIVERY_UNSUPPORTED_FORMAT/);
});

await pass(
  "large candidate is streamed, hashed and held in quarantine",
  async () => {
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    const last = Buffer.from("a");
    const digest = createHash("sha256");
    for (let i = 0; i < 24; i++) digest.update(chunk);
    digest.update(last);
    const result = await validateDeliveryFile({
      filename: "large.txt",
      expectedSize: DELIVERY_INSPECTION_LIMIT + 1,
      expectedSha256: digest.digest("hex"),
      open: async function* () {
        for (let i = 0; i < 24; i++) yield chunk;
        yield last;
      },
    });
    assert.equal(result.status, "QUARANTINED");
    assert.equal(result.reason, "inspection-size-limit");
    assert.equal(result.size, DELIVERY_INSPECTION_LIMIT + 1);
  },
);

console.log(
  JSON.stringify(
    { status: "passed", cases: cases.length, names: cases },
    null,
    2,
  ),
);
