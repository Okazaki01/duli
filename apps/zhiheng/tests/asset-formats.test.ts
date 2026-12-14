import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  ASSET_FORMATS, ASSET_INSPECTION_PREFIX_BYTES, ASSET_KINDS, ASSET_ORIGIN_KINDS,
  getAssetFormat, inspectAssetFile, isSafeAssetFilename,
} from "../shared/asset-formats.js";

const utf8 = (value: string) => new TextEncoder().encode(value);
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
const zip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const riff = (type: string) => utf8("RIFF...." + type);
const ftyp = Uint8Array.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);

test("registry is listable and keeps asset semantics separate from file types", () => {
  assert.equal(new Set(ASSET_FORMATS.map((item) => item.extension)).size, ASSET_FORMATS.length);
  assert.deepEqual(JSON.parse(JSON.stringify(ASSET_FORMATS)), ASSET_FORMATS);
  for (const extension of ["pdf", "docx", "pptx", "xlsx", "png", "mp3", "mp4", "md", "json", "zip"]) {
    assert.ok(ASSET_FORMATS.some((item) => item.extension === extension), extension);
  }
  assert.ok(ASSET_KINDS.includes("knowledge"));
  assert.ok(ASSET_KINDS.includes("question"));
  assert.ok(ASSET_ORIGIN_KINDS.includes("ai"));
  assert.equal(getAssetFormat("资料.ＰＤＦ")?.extension, "pdf");
  assert.equal(getAssetFormat("知识.JSON")?.mime, "application/json");
});

test("display names reject paths, device names, alternate streams, controls and spoofing", () => {
  for (const filename of [
    "../讲义.pdf", "..\\讲义.pdf", "C:\\讲义.pdf", "\\\\server\\x.pdf",
    "文件.pdf:stream", "file?.pdf", "file.pdf.", "file.pdf ", ".",
    "NUL.pdf", "con .pdf", "COM¹.pdf", "LPT3.txt", "CONOUT$.pdf",
    "abc\u0000.pdf", "abc\u202epdf.txt", "abc\u2028.pdf", "abc／x.pdf",
  ]) {
    assert.equal(isSafeAssetFilename(filename), false, filename);
    assert.equal(inspectAssetFile({ filename, prefix: png }).reason, "unsafe-filename");
  }
  for (const filename of ["审计讲义 01.pdf", "notes.final.md", ".学习.txt", "图像-2026.PNG"]) {
    assert.equal(isSafeAssetFilename(filename), true, filename);
  }
});

test("recognized signatures and MIME hints match without claiming full validation", () => {
  const cases: Array<[string, string, Uint8Array, string]> = [
    ["讲义.pdf", "application/pdf", utf8("%PDF-1.7\n"), "isolated-pdf"],
    ["chart.PNG", "image/png", png, "isolated-image"],
    ["photo.jpeg", "image/jpeg", jpeg, "isolated-image"],
    ["image.gif", "image/gif", utf8("GIF89a"), "isolated-image"],
    ["image.webp", "image/webp", riff("WEBP"), "isolated-image"],
    ["lecture.wav", "audio/wav", riff("WAVE"), "isolated-media"],
    ["lecture.mp3", "audio/mpeg", Uint8Array.from([0xff, 0xfb, 0x90, 0x64]), "isolated-media"],
    ["lecture.flac", "audio/flac", utf8("fLaC"), "isolated-media"],
    ["lecture.ogg", "audio/ogg", utf8("OggS"), "isolated-media"],
    ["lecture.m4a", "audio/mp4", ftyp, "isolated-media"],
    ["lecture.mp4", "video/mp4", ftyp, "isolated-media"],
    ["lecture.webm", "video/webm", Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]), "isolated-media"],
    ["notes.md", "text/plain; charset=utf-8", utf8("学习笔记"), "plain-text"],
    ["table.csv", "text/csv", utf8("科目,年份\n审计,2026"), "plain-text"],
    ["questions.json", "application/json", utf8('{"questions":[]}'), "plain-text"],
  ];
  for (const [filename, declaredMime, prefix, preview] of cases) {
    const result = inspectAssetFile({ filename, declaredMime, prefix });
    assert.equal(result.status, "matched", filename);
    assert.equal(result.preview, preview, filename);
    assert.ok(["signature-match", "text-prefix"].includes(result.reason), filename);
  }
  assert.equal(inspectAssetFile({ filename: "image.png", declaredMime: "application/octet-stream", prefix: png }).status, "matched");
  assert.equal(inspectAssetFile({ filename: "image.png", prefix: png }).status, "matched");
});

test("wrong MIME, malformed MIME, and changed signatures stay quarantined", () => {
  assert.equal(inspectAssetFile({ filename: "image.png", declaredMime: "image/jpeg", prefix: png }).reason, "mime-mismatch");
  assert.equal(inspectAssetFile({ filename: "image.png", declaredMime: "image/png\r\nX-Injection: 1", prefix: png }).reason, "invalid-mime");
  assert.equal(inspectAssetFile({ filename: "image.png", declaredMime: "image/png", prefix: jpeg }).reason, "signature-mismatch");
  assert.equal(inspectAssetFile({ filename: "image.png", prefix: png.subarray(0, 4) }).reason, "signature-mismatch");
  assert.equal(inspectAssetFile({ filename: "image.png", prefix: utf8("hello") }).status, "quarantined");
  assert.equal(inspectAssetFile({ filename: "lecture.mp4", prefix: utf8("....ftyp") }).reason, "signature-mismatch");
  assert.equal(inspectAssetFile({ filename: "notes.txt", prefix: utf8("%PDF-1.7") }).reason, "signature-mismatch");
  assert.equal(inspectAssetFile({ filename: "notes.json", prefix: utf8("ordinary text") }).reason, "signature-mismatch");
  assert.equal(inspectAssetFile({ filename: "unknown.foo", prefix: utf8("hello") }).reason, "unsupported-format");
});

test("archives and Office containers are quarantined even with a matching ZIP or OLE header", () => {
  for (const filename of ["archive.zip", "handout.docx", "slides.pptx", "table.xlsx", "notes.odt", "table.ods"]) {
    const result = inspectAssetFile({ filename, prefix: zip });
    assert.equal(result.status, "quarantined", filename);
    assert.equal(result.reason, "uninspected-container", filename);
    assert.equal(result.preview, "none", filename);
  }
  for (const filename of ["old.doc", "old.ppt", "old.xls"]) {
    assert.equal(inspectAssetFile({ filename, prefix: ole }).reason, "uninspected-container", filename);
  }
  for (const filename of ["macro.docm", "macro.pptm", "macro.xlsm"]) {
    assert.equal(inspectAssetFile({ filename, prefix: zip }).reason, "active-content", filename);
  }
  assert.equal(inspectAssetFile({ filename: "archive.zip", prefix: utf8("not a zip") }).reason, "signature-mismatch");
});

test("active formats and recognizable active content cannot gain a preview by renaming", () => {
  const fixtures: Array<[string, Uint8Array]> = [
    ["diagram.svg", utf8('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ["page.html", utf8("<!doctype html><p>hello</p>")],
    ["data.xml", utf8("<?xml version=\"1.0\"?><root/>")],
    ["document.rtf", utf8("{\\rtf1 test}")],
    ["text.txt", utf8("  <script>alert(1)</script>")],
    ["notes.md", utf8("<svg onload=\"run()\"></svg>")],
    ["text.txt", utf8("#!/bin/sh\ncommand")],
    ["notes.pdf", Uint8Array.from([0x4d, 0x5a, 0, 0])],
    ["notes.pdf.js", utf8("alert(1)")],
    ["run.exe", Uint8Array.from([0x4d, 0x5a, 0, 0])],
  ];
  for (const [filename, prefix] of fixtures) {
    const result = inspectAssetFile({ filename, prefix });
    assert.equal(result.status, "quarantined", filename);
    assert.equal(result.reason, "active-content", filename);
    assert.equal(result.preview, "none", filename);
  }
});

test("text preflight accepts supported Unicode encodings and rejects malformed complete files", () => {
  const utf16 = new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("会计笔记", "utf16le")]));
  assert.equal(inspectAssetFile({ filename: "note.txt", prefix: utf16 }).status, "matched");
  assert.equal(inspectAssetFile({ filename: "empty.txt", prefix: new Uint8Array() }).status, "matched");
  assert.equal(inspectAssetFile({ filename: "empty.json", prefix: new Uint8Array() }).reason, "signature-mismatch");
  assert.equal(inspectAssetFile({ filename: "note.txt", prefix: Uint8Array.from([0x61, 0xff]) }).reason, "signature-mismatch");
  assert.equal(inspectAssetFile({ filename: "note.txt", prefix: Uint8Array.from([0x61, 0xc2]) }).reason, "signature-mismatch");
  assert.equal(inspectAssetFile({ filename: "note.txt", prefix: Uint8Array.from([0x61, 0, 0x62]) }).reason, "signature-mismatch");
  const cutPrefix = new Uint8Array(ASSET_INSPECTION_PREFIX_BYTES).fill(0x61);
  cutPrefix[cutPrefix.length - 1] = 0xc2;
  assert.equal(inspectAssetFile({ filename: "note.txt", prefix: cutPrefix }).status, "matched");
});
