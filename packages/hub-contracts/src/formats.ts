/**
 * File-format hints for asset intake, not a malware scanner or a parser.
 *
 * The caller must supply bytes read by the server from the beginning of the
 * actual file, up to ASSET_INSPECTION_PREFIX_BYTES. A match means only that
 * the name, supplied MIME hint and prefix are compatible; it does not prove
 * the full file is valid, harmless, or actually an Office document rather
 * than another ZIP container. Never use a filename as a storage path.
 *
 * Quarantined files must not be parsed, executed or previewed. A matched
 * format's preview field is an eligibility hint only: previews still need
 * their own isolated, bounded viewer with scripts and external requests
 * disabled; text must be rendered as escaped plain text. Downloads require
 * attachment disposition and nosniff. This module never decompresses files.
 */

export const ASSET_INSPECTION_PREFIX_BYTES = 8192;

// Knowledge and question are business classifications, not file signatures.
// AI is a provenance value and can apply to any file format.
export const ASSET_KINDS = [
  "document",
  "presentation",
  "spreadsheet",
  "image",
  "audio",
  "video",
  "knowledge",
  "question",
  "archive",
] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export const ASSET_ORIGIN_KINDS = [
  "original",
  "derived",
  "ai",
  "knowledge",
] as const;
export type AssetOriginKind = (typeof ASSET_ORIGIN_KINDS)[number];

export type AssetPreview =
  "plain-text" | "isolated-pdf" | "isolated-image" | "isolated-media" | "none";
type Signature =
  | "text"
  | "json"
  | "pdf"
  | "rtf"
  | "zip"
  | "ole"
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "bmp"
  | "mp3"
  | "wav"
  | "flac"
  | "ogg"
  | "ftyp"
  | "ebml"
  | "avi";
type QuarantinePolicy = "active-content" | "uninspected-container";

export interface AssetFormat {
  /** Lowercase extension without the dot; list entries are JSON serializable. */
  readonly extension: string;
  readonly kind: Exclude<AssetKind, "knowledge" | "question">;
  readonly mime: string;
  readonly acceptedMimes: readonly string[];
  readonly signature: Signature;
  readonly preview: AssetPreview;
  readonly quarantine: QuarantinePolicy | null;
}

function format(
  extension: string,
  kind: AssetFormat["kind"],
  mime: string,
  signature: Signature,
  preview: AssetPreview,
  quarantine: QuarantinePolicy | null = null,
  aliases: readonly string[] = [],
): AssetFormat {
  return Object.freeze({
    extension,
    kind,
    mime,
    signature,
    preview,
    quarantine,
    acceptedMimes: Object.freeze([mime, ...aliases]),
  });
}

/** A listable registry, not a promise of parsing or preview support. */
export const ASSET_FORMATS: readonly AssetFormat[] = Object.freeze([
  format("pdf", "document", "application/pdf", "pdf", "isolated-pdf"),
  format("txt", "document", "text/plain", "text", "plain-text"),
  format("md", "document", "text/markdown", "text", "plain-text", null, [
    "text/plain",
    "text/x-markdown",
  ]),
  format("markdown", "document", "text/markdown", "text", "plain-text", null, [
    "text/plain",
    "text/x-markdown",
  ]),
  format("json", "document", "application/json", "json", "plain-text", null, [
    "text/plain",
  ]),
  format(
    "rtf",
    "document",
    "application/rtf",
    "rtf",
    "none",
    "active-content",
    ["text/rtf"],
  ),
  format(
    "doc",
    "document",
    "application/msword",
    "ole",
    "none",
    "uninspected-container",
  ),
  format(
    "docx",
    "document",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "zip",
    "none",
    "uninspected-container",
    ["application/zip"],
  ),
  format(
    "docm",
    "document",
    "application/vnd.ms-word.document.macroenabled.12",
    "zip",
    "none",
    "active-content",
    ["application/zip"],
  ),
  format(
    "odt",
    "document",
    "application/vnd.oasis.opendocument.text",
    "zip",
    "none",
    "uninspected-container",
    ["application/zip"],
  ),
  format("html", "document", "text/html", "text", "none", "active-content", [
    "text/plain",
  ]),
  format("htm", "document", "text/html", "text", "none", "active-content", [
    "text/plain",
  ]),
  format(
    "xml",
    "document",
    "application/xml",
    "text",
    "none",
    "active-content",
    ["text/xml", "text/plain"],
  ),
  format(
    "ppt",
    "presentation",
    "application/vnd.ms-powerpoint",
    "ole",
    "none",
    "uninspected-container",
  ),
  format(
    "pptx",
    "presentation",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "zip",
    "none",
    "uninspected-container",
    ["application/zip"],
  ),
  format(
    "pptm",
    "presentation",
    "application/vnd.ms-powerpoint.presentation.macroenabled.12",
    "zip",
    "none",
    "active-content",
    ["application/zip"],
  ),
  format(
    "odp",
    "presentation",
    "application/vnd.oasis.opendocument.presentation",
    "zip",
    "none",
    "uninspected-container",
    ["application/zip"],
  ),
  format(
    "xls",
    "spreadsheet",
    "application/vnd.ms-excel",
    "ole",
    "none",
    "uninspected-container",
  ),
  format(
    "xlsx",
    "spreadsheet",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "zip",
    "none",
    "uninspected-container",
    ["application/zip"],
  ),
  format(
    "xlsm",
    "spreadsheet",
    "application/vnd.ms-excel.sheet.macroenabled.12",
    "zip",
    "none",
    "active-content",
    ["application/zip"],
  ),
  format(
    "ods",
    "spreadsheet",
    "application/vnd.oasis.opendocument.spreadsheet",
    "zip",
    "none",
    "uninspected-container",
    ["application/zip"],
  ),
  format("csv", "spreadsheet", "text/csv", "text", "plain-text", null, [
    "text/plain",
    "application/vnd.ms-excel",
  ]),
  format(
    "tsv",
    "spreadsheet",
    "text/tab-separated-values",
    "text",
    "plain-text",
    null,
    ["text/plain"],
  ),
  format("png", "image", "image/png", "png", "isolated-image", null, [
    "image/x-png",
  ]),
  format("jpg", "image", "image/jpeg", "jpeg", "isolated-image", null, [
    "image/pjpeg",
  ]),
  format("jpeg", "image", "image/jpeg", "jpeg", "isolated-image", null, [
    "image/pjpeg",
  ]),
  format("gif", "image", "image/gif", "gif", "isolated-image"),
  format("webp", "image", "image/webp", "webp", "isolated-image"),
  format("bmp", "image", "image/bmp", "bmp", "isolated-image", null, [
    "image/x-ms-bmp",
  ]),
  format("svg", "image", "image/svg+xml", "text", "none", "active-content", [
    "application/xml",
    "text/xml",
    "text/plain",
  ]),
  format("mp3", "audio", "audio/mpeg", "mp3", "isolated-media", null, [
    "audio/mp3",
  ]),
  format("wav", "audio", "audio/wav", "wav", "isolated-media", null, [
    "audio/x-wav",
    "audio/wave",
  ]),
  format("flac", "audio", "audio/flac", "flac", "isolated-media", null, [
    "audio/x-flac",
  ]),
  format("ogg", "audio", "audio/ogg", "ogg", "isolated-media", null, [
    "application/ogg",
  ]),
  format("m4a", "audio", "audio/mp4", "ftyp", "isolated-media", null, [
    "audio/x-m4a",
  ]),
  format("mp4", "video", "video/mp4", "ftyp", "isolated-media"),
  format("mov", "video", "video/quicktime", "ftyp", "isolated-media"),
  format("webm", "video", "video/webm", "ebml", "isolated-media"),
  format("mkv", "video", "video/x-matroska", "ebml", "none"),
  format("avi", "video", "video/x-msvideo", "avi", "none"),
  format(
    "zip",
    "archive",
    "application/zip",
    "zip",
    "none",
    "uninspected-container",
    ["application/x-zip-compressed"],
  ),
]);

const byExtension = new Map(
  ASSET_FORMATS.map((item) => [item.extension, item]),
);
const activeExtensions = new Set([
  "exe",
  "dll",
  "com",
  "scr",
  "msi",
  "cpl",
  "sys",
  "ocx",
  "bat",
  "cmd",
  "ps1",
  "psm1",
  "psd1",
  "sh",
  "command",
  "js",
  "mjs",
  "cjs",
  "vbs",
  "vbe",
  "wsf",
  "hta",
  "py",
  "pyw",
  "php",
  "rb",
  "pl",
  "reg",
  "lnk",
  "url",
]);

/**
 * Validate a display name for Windows and URL/header-adjacent usage.
 * A valid result is still display metadata only, never an object key or path.
 */
export function isSafeAssetFilename(filename: string): boolean {
  if (typeof filename !== "string" || !filename || filename.length > 180)
    return false;
  const normalized = filename.normalize("NFKC");
  if (
    normalized.length > 180 ||
    new TextEncoder().encode(normalized).length > 240
  )
    return false;
  if (normalized.trim() !== normalized || /[. ]$/u.test(normalized))
    return false;
  if (
    /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(
      normalized,
    )
  )
    return false;
  if (normalized === "." || normalized === "..") return false;
  const base = normalized.split(".")[0].trim();
  if (
    /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9]|lpt[1-9])$/iu.test(
      base,
    )
  )
    return false;
  return true;
}

function extensionOf(filename: string): string {
  const normalized = filename.normalize("NFKC");
  const index = normalized.lastIndexOf(".");
  return index > 0 ? normalized.slice(index + 1).toLowerCase() : "";
}

/** Resolve the last extension of a safe display filename, case-insensitively. */
export function getAssetFormat(filename: string): AssetFormat | undefined {
  return isSafeAssetFilename(filename)
    ? byExtension.get(extensionOf(filename))
    : undefined;
}

export type AssetInspectionReason =
  | "unsafe-filename"
  | "unsupported-format"
  | "invalid-prefix"
  | "invalid-mime"
  | "mime-mismatch"
  | "signature-mismatch"
  | "active-content"
  | "uninspected-container"
  | "signature-match"
  | "text-prefix";

export interface AssetInspection {
  readonly status: "matched" | "quarantined" | "rejected";
  readonly reason: AssetInspectionReason;
  readonly format?: AssetFormat;
  /** Non-none only indicates eligibility for a properly isolated viewer. */
  readonly preview: AssetPreview;
}

export interface AssetInspectionInput {
  readonly filename: string;
  /** Browser-provided hint, not an authority. Empty/octet-stream means unknown. */
  readonly declaredMime?: string;
  /** Actual initial bytes; pass the entire file if shorter than the prefix limit. */
  readonly prefix: Uint8Array;
}

function starts(bytes: Uint8Array, ...expected: number[]): boolean {
  return expected.every((value, index) => bytes[index] === value);
}

function asciiAt(bytes: Uint8Array, offset: number, expected: string): boolean {
  return [...expected].every(
    (character, index) => bytes[offset + index] === character.charCodeAt(0),
  );
}

function textPrefix(bytes: Uint8Array): string | undefined {
  try {
    let encoding = "utf-8";
    if (starts(bytes, 0xff, 0xfe)) encoding = "utf-16le";
    else if (starts(bytes, 0xfe, 0xff)) encoding = "utf-16be";
    // Only a full-size sample may end in the middle of a multibyte character.
    const value = new TextDecoder(encoding, { fatal: true }).decode(bytes, {
      stream: bytes.length >= ASSET_INSPECTION_PREFIX_BYTES,
    });
    return /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(value)
      ? undefined
      : value;
  } catch {
    return undefined;
  }
}

function matches(signature: Signature, bytes: Uint8Array): boolean {
  switch (signature) {
    case "text":
      return textPrefix(bytes) !== undefined;
    case "json": {
      const value = textPrefix(bytes);
      return (
        value !== undefined &&
        /^(?:[\[{"-]|\d|true|false|null)/u.test(value.trimStart())
      );
    }
    case "pdf":
      return asciiAt(bytes, 0, "%PDF-");
    case "rtf":
      return asciiAt(bytes, 0, "{\\rtf");
    case "zip":
      return (
        starts(bytes, 0x50, 0x4b, 0x03, 0x04) ||
        starts(bytes, 0x50, 0x4b, 0x05, 0x06) ||
        starts(bytes, 0x50, 0x4b, 0x07, 0x08)
      );
    case "ole":
      return starts(bytes, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
    case "png":
      return starts(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "jpeg":
      return starts(bytes, 0xff, 0xd8, 0xff);
    case "gif":
      return asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a");
    case "webp":
      return asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP");
    case "bmp":
      return (
        bytes.length >= 18 &&
        asciiAt(bytes, 0, "BM") &&
        [12, 40, 52, 56, 64, 108, 124].includes(
          new DataView(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
          ).getUint32(14, true),
        )
      );
    case "mp3":
      return (
        (bytes.length >= 10 && asciiAt(bytes, 0, "ID3")) ||
        (bytes.length >= 4 &&
          bytes[0] === 0xff &&
          (bytes[1] & 0xe6) === 0xe2 &&
          (bytes[1] & 0x18) !== 0x08 &&
          (bytes[2] & 0xf0) !== 0 &&
          (bytes[2] & 0xf0) !== 0xf0 &&
          (bytes[2] & 0x0c) !== 0x0c)
      );
    case "wav":
      return asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WAVE");
    case "flac":
      return asciiAt(bytes, 0, "fLaC");
    case "ogg":
      return asciiAt(bytes, 0, "OggS");
    // ISO BMFF and EBML identify containers only, not their tracks/codecs.
    case "ftyp": {
      if (bytes.length < 16 || !asciiAt(bytes, 4, "ftyp")) return false;
      const boxSize = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).getUint32(0);
      return (
        boxSize === 0 || boxSize >= 16 || (boxSize === 1 && bytes.length >= 24)
      );
    }
    case "ebml":
      return starts(bytes, 0x1a, 0x45, 0xdf, 0xa3);
    case "avi":
      return asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "AVI ");
  }
}

const binarySignatures: readonly Signature[] = [
  "pdf",
  "zip",
  "ole",
  "png",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "mp3",
  "wav",
  "flac",
  "ogg",
  "ftyp",
  "ebml",
  "avi",
];

function looksActive(bytes: Uint8Array): boolean {
  if (
    starts(bytes, 0x4d, 0x5a) ||
    starts(bytes, 0x7f, 0x45, 0x4c, 0x46) ||
    starts(bytes, 0xca, 0xfe, 0xba, 0xbe) ||
    starts(bytes, 0xcf, 0xfa, 0xed, 0xfe) ||
    starts(bytes, 0xfe, 0xed, 0xfa, 0xcf)
  )
    return true;
  const text = textPrefix(bytes);
  return (
    text !== undefined &&
    (/^\s*#!/u.test(text) ||
      /<(?:!\s*doctype\s+(?:html|svg)\b|(?:[\w.-]+:)?(?:html|svg|script|iframe|object|embed|frameset|frame)\b)/iu.test(
        text,
      ))
  );
}

function parseMime(value: string | undefined): string | null | undefined {
  if (value === undefined || value === "") return null;
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value))
    return undefined;
  const mime = value.split(";", 1)[0].trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u.test(mime))
    return undefined;
  return mime === "application/octet-stream" ? null : mime;
}

/**
 * Preflight classification only. Callers must independently validate size,
 * whole-file hash, authorization, storage and any isolated processing.
 */
export function inspectAssetFile(input: AssetInspectionInput): AssetInspection {
  if (!isSafeAssetFilename(input.filename))
    return { status: "rejected", reason: "unsafe-filename", preview: "none" };
  if (!(input.prefix instanceof Uint8Array))
    return { status: "rejected", reason: "invalid-prefix", preview: "none" };
  const prefix = input.prefix.subarray(0, ASSET_INSPECTION_PREFIX_BYTES);
  const found = getAssetFormat(input.filename);
  if (
    activeExtensions.has(extensionOf(input.filename)) ||
    looksActive(prefix)
  ) {
    return {
      status: "quarantined",
      reason: "active-content",
      format: found,
      preview: "none",
    };
  }
  if (!found)
    return {
      status: "rejected",
      reason: "unsupported-format",
      preview: "none",
    };
  const mime = parseMime(input.declaredMime);
  if (mime === undefined)
    return {
      status: "quarantined",
      reason: "invalid-mime",
      format: found,
      preview: "none",
    };
  if (mime !== null && !found.acceptedMimes.includes(mime)) {
    return {
      status: "quarantined",
      reason: "mime-mismatch",
      format: found,
      preview: "none",
    };
  }
  const textFormat = found.signature === "text" || found.signature === "json";
  if (
    !matches(found.signature, prefix) ||
    (textFormat &&
      binarySignatures.some((signature) => matches(signature, prefix)))
  ) {
    return {
      status: "quarantined",
      reason: "signature-mismatch",
      format: found,
      preview: "none",
    };
  }
  if (found.quarantine)
    return {
      status: "quarantined",
      reason: found.quarantine,
      format: found,
      preview: "none",
    };
  return {
    status: "matched",
    reason: textFormat ? "text-prefix" : "signature-match",
    format: found,
    preview: found.preview,
  };
}
