import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { inspectOffice } from "../../asset-inspection/src/office";
import {
  ASSET_INSPECTION_PREFIX_BYTES,
  getAssetFormat,
  inspectAssetFile,
  type AssetPreview,
} from "../../hub-contracts/src/formats";
import { limit as ASSET_SIZE_LIMIT } from "../../hub-contracts/src/imports";

// Whole-file structure inspection is intentionally bounded. Larger files are
// still hashed in a stream but remain quarantined until an isolated inspector
// can process them. This is also the existing Office inspection limit.
export const DELIVERY_INSPECTION_LIMIT = 24 * 1024 * 1024;

const allowed = new Set([
  "txt",
  "md",
  "markdown",
  "csv",
  "png",
  "jpg",
  "jpeg",
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "zip",
]);
const officeFormats = new Set(["docx", "pptx", "xlsx"]);

export interface DeliveryFileInput {
  filename: string;
  declaredMime?: string;
  expectedSize: number;
  expectedSha256: string;
  open: () => Promise<AsyncIterable<Uint8Array>>;
}

export interface DeliveryFileInspection {
  status: "ACTIVE" | "QUARANTINED";
  reason: string;
  filename: string;
  size: number;
  sha256: string;
  mime: string;
  category: "document" | "presentation" | "sheet" | "image" | "archive";
  preview: AssetPreview;
  /** Text extracted inside the existing Office sandbox, not an HTML preview. */
  officeText?: string;
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function pngCrc(bytes: Buffer, start: number, end: number) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++)
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Checks the complete PNG chunk envelope and every CRC. Decoding still belongs
// to an isolated, resource-bounded image viewer.
function validPng(bytes: Buffer) {
  if (bytes.length < 45) return false;
  let offset = 8;
  let header = false;
  let imageData = false;
  let afterData = false;
  let palette = false;
  let color = -1;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) return false;
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    const end = offset + 8 + length;
    if (pngCrc(bytes, offset + 4, end) !== bytes.readUInt32BE(end))
      return false;
    if (!header) {
      if (type !== "IHDR" || length !== 13) return false;
      const width = bytes.readUInt32BE(offset + 8);
      const height = bytes.readUInt32BE(offset + 12);
      const depth = bytes[offset + 16];
      color = bytes[offset + 17];
      const depths: Record<number, number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      if (
        !width ||
        !height ||
        width > 0x7fffffff ||
        height > 0x7fffffff ||
        !depths[color]?.includes(depth) ||
        bytes[offset + 18] !== 0 ||
        bytes[offset + 19] !== 0 ||
        bytes[offset + 20] > 1
      )
        return false;
      header = true;
    } else if (type === "IHDR") return false;
    else if (type === "IDAT") {
      if (afterData || (color === 3 && !palette)) return false;
      imageData ||= length > 0;
    } else {
      if (imageData) afterData = true;
      if (type === "IEND")
        return length === 0 && imageData && end + 4 === bytes.length;
      if (type === "PLTE") {
        if (
          palette ||
          imageData ||
          color === 0 ||
          color === 4 ||
          length < 3 ||
          length > 768 ||
          length % 3 !== 0
        )
          return false;
        palette = true;
      }
      // Unknown critical chunks require a decoder aware of the extension.
      if (type[0] === type[0].toUpperCase() && type !== "PLTE") return false;
    }
    offset = end + 4;
  }
  return false;
}

// Checks marker boundaries, a frame and at least one scan. It does not decode
// entropy data or claim the image is safe to execute in an arbitrary viewer.
function validJpeg(bytes: Buffer) {
  if (bytes.length < 8 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2;
  let frame = false;
  let scan = false;
  let inScan = false;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) {
      if (!inScan) return false;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return false;
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)))
      continue;
    if (marker === 0xd9) return frame && scan && offset === bytes.length;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8 || marker === 0 || offset + 2 > bytes.length)
      return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      if (
        length < 8 ||
        bytes.readUInt16BE(offset + 3) === 0 ||
        bytes.readUInt16BE(offset + 5) === 0 ||
        bytes[offset + 7] === 0 ||
        length !== 8 + 3 * bytes[offset + 7]
      )
        return false;
      frame = true;
    }
    if (marker === 0xda) {
      if (
        !frame ||
        length < 8 ||
        bytes[offset + 2] === 0 ||
        length !== 6 + 2 * bytes[offset + 2]
      )
        return false;
      scan = true;
      inScan = true;
    } else inScan = false;
    offset += length;
  }
  return false;
}

// Verify the final trailer and the pointed-to cross-reference envelope without
// evaluating PDF actions, scripts, streams or links in the coordinator.
function validPdf(bytes: Buffer) {
  const header = bytes.subarray(0, 12).toString("latin1");
  if (!/^%PDF-[12]\.[0-9]/.test(header)) return false;
  const trailer = bytes
    .subarray(Math.max(0, bytes.length - 65557))
    .toString("latin1");
  const match = /startxref\s+(\d+)\s+%%EOF[\x00\x09\x0a\x0c\x0d\x20]*$/.exec(
    trailer,
  );
  if (!match) return false;
  const xref = Number(match[1]);
  if (!Number.isSafeInteger(xref) || xref < 0 || xref >= bytes.length)
    return false;
  const target = bytes
    .subarray(xref, Math.min(bytes.length, xref + 80))
    .toString("latin1");
  return /^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(target);
}

// ZIP is never extracted here and is always returned as quarantined. This
// detects truncated or inconsistent container directories before retention.
function validZip(bytes: Buffer) {
  const signature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const end = bytes.lastIndexOf(signature);
  if (end < 0 || end + 22 > bytes.length || end < bytes.length - 65557)
    return false;
  const disk = bytes.readUInt16LE(end + 4);
  const directoryDisk = bytes.readUInt16LE(end + 6);
  const entriesOnDisk = bytes.readUInt16LE(end + 8);
  const entries = bytes.readUInt16LE(end + 10);
  const directorySize = bytes.readUInt32LE(end + 12);
  const directoryOffset = bytes.readUInt32LE(end + 16);
  const commentLength = bytes.readUInt16LE(end + 20);
  if (
    disk ||
    directoryDisk ||
    entriesOnDisk !== entries ||
    entries === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff ||
    end + 22 + commentLength !== bytes.length ||
    directoryOffset + directorySize !== end
  )
    return false;
  let offset = directoryOffset;
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50)
      return false;
    const name = bytes.readUInt16LE(offset + 28);
    const extra = bytes.readUInt16LE(offset + 30);
    const comment = bytes.readUInt16LE(offset + 32);
    const local = bytes.readUInt32LE(offset + 42);
    if (local + 4 > directoryOffset || bytes.readUInt32LE(local) !== 0x04034b50)
      return false;
    offset += 46 + name + extra + comment;
    if (offset > end) return false;
  }
  return offset === end;
}

function validText(bytes: Buffer) {
  try {
    const encoding =
      bytes[0] === 0xff && bytes[1] === 0xfe
        ? "utf-16le"
        : bytes[0] === 0xfe && bytes[1] === 0xff
          ? "utf-16be"
          : "utf-8";
    const value = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return !/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(value);
  } catch {
    return false;
  }
}

/**
 * Inspect a candidate snapshot. The hash binds this result to the exact bytes
 * consumed here. The caller must authorize the source and verify the same hash
 * again when the bytes are read for delivery or committed to object storage.
 * A structural match is not a malware scan or a full rendering guarantee.
 */
export async function validateDeliveryFile(
  input: DeliveryFileInput,
): Promise<DeliveryFileInspection> {
  const format = getAssetFormat(input.filename);
  if (
    !format ||
    !allowed.has(format.extension) ||
    input.filename.includes("..")
  )
    throw Error("DELIVERY_UNSUPPORTED_FORMAT");
  if (
    !Number.isSafeInteger(input.expectedSize) ||
    input.expectedSize < 1 ||
    input.expectedSize > ASSET_SIZE_LIMIT
  )
    throw Error("DELIVERY_SIZE_INVALID");
  if (!/^[0-9a-f]{64}$/.test(input.expectedSha256))
    throw Error("DELIVERY_HASH_INVALID");

  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  const inspectInMemory = input.expectedSize <= DELIVERY_INSPECTION_LIMIT;
  let prefix = Buffer.alloc(0);
  let size = 0;
  for await (const chunk of await input.open()) {
    if (!(chunk instanceof Uint8Array)) throw Error("DELIVERY_STREAM_INVALID");
    if (
      typeof SharedArrayBuffer !== "undefined" &&
      chunk.buffer instanceof SharedArrayBuffer
    )
      throw Error("DELIVERY_STREAM_INVALID");
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    size += bytes.length;
    if (size > input.expectedSize || size > ASSET_SIZE_LIMIT)
      throw Error("DELIVERY_INTEGRITY_MISMATCH");
    hash.update(bytes);
    if (prefix.length < ASSET_INSPECTION_PREFIX_BYTES)
      prefix = Buffer.concat([
        prefix,
        bytes.subarray(0, ASSET_INSPECTION_PREFIX_BYTES - prefix.length),
      ]);
    // Copy only the bounded inspection input, while the iterator still owns
    // this chunk. Large-file hashing does not copy an arbitrarily large chunk.
    if (inspectInMemory && bytes.length) chunks.push(Buffer.from(bytes));
  }
  const sha256 = hash.digest("hex");
  if (size !== input.expectedSize || sha256 !== input.expectedSha256)
    throw Error("DELIVERY_INTEGRITY_MISMATCH");

  const inspection = inspectAssetFile({
    filename: input.filename,
    declaredMime: input.declaredMime,
    prefix,
  });
  const category = format.kind === "spreadsheet" ? "sheet" : format.kind;
  if (
    !["document", "presentation", "sheet", "image", "archive"].includes(
      category,
    )
  )
    throw Error("DELIVERY_UNSUPPORTED_FORMAT");
  const result: DeliveryFileInspection = {
    status: "QUARANTINED",
    reason: inspection.reason,
    filename: input.filename,
    size,
    sha256,
    mime: format.mime,
    category: category as DeliveryFileInspection["category"],
    preview: "none",
  };
  if (inspection.status === "rejected")
    throw Error("DELIVERY_UNSUPPORTED_FORMAT");
  if (
    inspection.status === "quarantined" &&
    inspection.reason !== "uninspected-container"
  )
    return result;
  if (size > DELIVERY_INSPECTION_LIMIT)
    return { ...result, reason: "inspection-size-limit" };
  const bytes = Buffer.concat(chunks, size);
  if (officeFormats.has(format.extension)) {
    const office = await inspectOffice(
      input.filename,
      inspection.reason,
      size,
      async () => Readable.from([bytes]),
    );
    return office.accepted
      ? {
          ...result,
          status: "ACTIVE",
          reason: "sandbox-ooxml",
          officeText: office.text,
        }
      : { ...result, reason: "office-inspection-failed" };
  }
  if (format.extension === "zip")
    return {
      ...result,
      reason: validZip(bytes) ? "uninspected-container" : "malformed-file",
    };
  const valid =
    format.extension === "png"
      ? validPng(bytes)
      : ["jpg", "jpeg"].includes(format.extension)
        ? validJpeg(bytes)
        : format.extension === "pdf"
          ? validPdf(bytes)
          : validText(bytes);
  return valid
    ? {
        ...result,
        status: "ACTIVE",
        reason: "verified-structure",
        preview: inspection.preview,
      }
    : { ...result, reason: "malformed-file" };
}
