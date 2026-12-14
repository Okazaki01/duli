import { open, writeFile, statfs } from "node:fs/promises";
import {
  createHash,
  createCipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { constants, verify } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  bundleManifestSchema,
  encode,
  sha,
  bytes64,
  MAX_ASSET_BYTES,
  type Manifest,
} from "./crypto";
import { PROTECTED_MIME, protectedDigest } from "./local-store";
import { ASSET_FORMATS } from "../hub-contracts/src/formats";

export const BUNDLE_MAGIC = Buffer.from("DULIRA2\n");
export const HEADER_CAPACITY = 512 * 1024;
export const DATA_OFFSET = 12 + HEADER_CAPACITY;
export const STORAGE_PART = 8 * 1024 * 1024;
export const bundleSchemaV10 =
  "ALTER TABLE protected_objects ADD COLUMN package_layout TEXT NOT NULL DEFAULT 'RA1_JSON' CHECK(package_layout IN('RA1_JSON','RA2_BUNDLE'));ALTER TABLE protected_objects ADD COLUMN bundle_parts INTEGER NOT NULL DEFAULT 1 CHECK(bundle_parts BETWEEN 1 AND 9);";
export const bundleDigest = sha(bundleSchemaV10);
export function upgradeBundle(db: DatabaseSync) {
  if (
    Number(db.prepare("PRAGMA user_version").get()?.user_version) !== 9 ||
    db.prepare("SELECT sha256 FROM schema_migrations WHERE version=9").get()
      ?.sha256 !== protectedDigest
  )
    throw Error("V9_REQUIRED");
  db.exec(bundleSchemaV10);
  db.prepare("INSERT INTO schema_migrations VALUES(10,?)").run(bundleDigest);
  db.exec("PRAGMA user_version=10");
}
export function inspectBundleManifest(raw: unknown, trust: string) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw Error("BUNDLE_HEADER_REQUIRED");
  const { seal, ...body } = raw as Record<string, unknown>,
    manifest = bundleManifestSchema.parse(body);
  if (
    !Array.isArray(seal) ||
    seal.length !== 2 ||
    seal.some((value) => typeof value !== "string")
  )
    throw Error("BUNDLE_SEAL_REQUIRED");
  const [payload, signature] = seal as string[];
  if (
    !verify(
      "sha256",
      Buffer.from(payload),
      { key: trust, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
      bytes64(signature, 512),
    )
  )
    throw Error("BUNDLE_SIGNATURE");
  const fields = JSON.parse(payload);
  if (
    !Array.isArray(fields) ||
    fields.length !== 7 ||
    fields[0] !== "DULI-RA-MANIFEST" ||
    fields[1] !== sha(encode(manifest)) ||
    fields[2] !== manifest.delivery ||
    fields[3] !== manifest.version ||
    fields[4] !== manifest.keyRecord ||
    fields[6] !== sha(trust)
  )
    throw Error("BUNDLE_MANIFEST_BINDING");
  let size = 0;
  const slots = new Set<string>();
  const blockSize = manifest.chunks[0].length;
  if (manifest.chunks.length > 1 && ![65536, 262144].includes(blockSize))
    throw Error("BUNDLE_BLOCK_SIZE");
  for (const [index, chunk] of manifest.chunks.entries()) {
    if (
      chunk.index !== index ||
      slots.has(chunk.slot) ||
      (index < manifest.chunks.length - 1 && chunk.length !== blockSize) ||
      chunk.length > blockSize ||
      bytes64(chunk.nonce, 12).length !== 12 ||
      bytes64(chunk.tag, 16).length !== 16
    )
      throw Error("BUNDLE_MANIFEST_ORDER");
    slots.add(chunk.slot);
    size += chunk.length;
  }
  if (size < 1 || size > MAX_ASSET_BYTES) throw Error("BUNDLE_LIMIT");
  return { manifest, size };
}
export async function inspectBundleFile(path: string, trust: string) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > DATA_OFFSET + MAX_ASSET_BYTES)
      throw Error("BUNDLE_LIMIT");
    const header = Buffer.alloc(DATA_OFFSET);
    if (
      (await file.read(header, 0, header.length, 0)).bytesRead !==
        header.length ||
      !header.subarray(0, 8).equals(BUNDLE_MAGIC)
    )
      throw Error("BUNDLE_HEADER");
    const length = header.readUInt32LE(8);
    if (
      length < 1 ||
      length > HEADER_CAPACITY ||
      header.subarray(12 + length).some((value) => value !== 0)
    )
      throw Error("BUNDLE_HEADER");
    const text = header.subarray(12, 12 + length).toString("utf8"),
      raw = JSON.parse(text);
    if (encode(raw) !== text) throw Error("BUNDLE_CANONICAL_HEADER");
    const { manifest, size } = inspectBundleManifest(raw, trust);
    if (stat.size !== DATA_OFFSET + size) throw Error("BUNDLE_TRUNCATED");
    const digest = createHash("sha256").update(header);
    let offset = DATA_OFFSET;
    for (const chunk of manifest.chunks) {
      const bytes = Buffer.alloc(chunk.length);
      if (
        (await file.read(bytes, 0, bytes.length, offset)).bytesRead !==
          bytes.length ||
        sha(bytes) !== chunk.hash
      )
        throw Error("BUNDLE_CHUNK_INTEGRITY");
      digest.update(bytes);
      offset += bytes.length;
    }
    return {
      manifest,
      size: stat.size,
      hash: digest.digest("hex"),
      header: raw,
    };
  } finally {
    await file.close();
  }
}
type Ports = {
  db: DatabaseSync;
  key: Buffer;
  objects: string;
  object: (id: string, part: number) => string;
  plain: (id: string, part: number) => Promise<Buffer>;
  tx: <T>(work: () => T) => T;
};
export async function commitBundle(ports: Ports, path: string, trust: string) {
  const verified = await inspectBundleFile(path, trust),
    { manifest, size, hash } = verified;
  const previous = ports.db
    .prepare("SELECT * FROM protected_objects WHERE delivery_id=?")
    .get(manifest.delivery);
  const receipt = (row: Record<string, unknown>) => ({
    receiptId: row.receipt_id,
    versionId: row.version_id,
    authority: ports.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v,
    generation: ports.db
      .prepare("SELECT v FROM meta WHERE k='recoveryGeneration'")
      .get()!.v,
  });
  if (previous) {
    if (previous.container_hash !== hash)
      throw Error("PROTECTED_PACKAGE_CONFLICT");
    return receipt(previous);
  }
  const disk = await statfs(ports.objects);
  if (disk.bavail * disk.bsize < size + 256 * 1024 * 1024)
    throw Error("DISK_LOW");
  const usage = Number(
    ports.db
      .prepare(
        "SELECT coalesce(sum(size_bytes),0) used FROM versions WHERE state<>'DELETED'",
      )
      .get()!.used,
  );
  if (usage + size > 2 * 1024 * 1024 * 1024) throw Error("STORAGE_QUOTA");
  let upload = ports.db
    .prepare("SELECT * FROM imports WHERE op=?")
    .get(manifest.delivery);
  if (upload && upload.digest !== hash)
    throw Error("PROTECTED_PACKAGE_CONFLICT");
  const object = upload ? String(upload.id) : randomUUID(),
    parts: Record<string, string> = {};
  const kind =
    ASSET_FORMATS.find((format) => format.extension === manifest.representation)
      ?.kind ?? "document";
  const category = kind === "spreadsheet" ? "sheet" : kind;
  const spec = {
    operationId: manifest.delivery,
    filename: "受保护资料.duli",
    name: "受保护 " + manifest.representation.toUpperCase(),
    size,
    sha256: hash,
    mime: PROTECTED_MIME,
    category,
    sourceType: "private",
    sourceRef: "duli-protected:" + manifest.delivery,
    space: "private",
    rights: "private-use",
  };
  if (!upload)
    ports.tx(() =>
      ports.db
        .prepare(
          "INSERT INTO imports(id,op,digest,spec,state,expires,source) VALUES(?,?,?,?,'UPLOAD_PENDING',?,'private')",
        )
        .run(
          object,
          manifest.delivery,
          hash,
          encode(spec),
          Date.now() + 86400000,
        ),
    );
  const input = await open(path, "r"),
    copied = createHash("sha256");
  try {
    for (let offset = 0, no = 1; offset < size; no++) {
      const length = Math.min(STORAGE_PART, size - offset),
        bytes = Buffer.alloc(length);
      if ((await input.read(bytes, 0, length, offset)).bytesRead !== length)
        throw Error("BUNDLE_TRUNCATED");
      copied.update(bytes);
      const nonce = randomBytes(12),
        cipher = createCipheriv("aes-256-gcm", ports.key, nonce);
      cipher.setAAD(Buffer.from(object + ":" + no));
      const wrapped = Buffer.concat([
        nonce,
        cipher.update(bytes),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      try {
        await writeFile(ports.object(object, no), wrapped, {
          flag: "wx",
          flush: true,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (sha(await ports.plain(object, no)) !== sha(bytes))
        throw Error("BUNDLE_STORED_INTEGRITY");
      parts[no] = sha(bytes);
      offset += length;
      ports.tx(() =>
        ports.db
          .prepare(
            "UPDATE imports SET state='OBJECT_STORED',parts=? WHERE id=?",
          )
          .run(encode(parts), object),
      );
    }
  } finally {
    await input.close();
  }
  if (copied.digest("hex") !== hash) throw Error("BUNDLE_SOURCE_CHANGED");
  return ports.tx(() => {
    const now = new Date().toISOString(),
      asset = randomUUID(),
      id = randomUUID();
    ports.db
      .prepare(
        "INSERT INTO assets(id,name,category,revision,source_type,source_ref,rights,created_at,updated_at) VALUES(?,?,?,1,?,?,?,?,?)",
      )
      .run(
        asset,
        spec.name,
        category,
        "private",
        spec.sourceRef,
        "private-use",
        now,
        now,
      );
    ports.db
      .prepare(
        "INSERT INTO versions(id,asset_id,seq,filename,mime,size_bytes,sha256,state,object_id,created_at,source_ref) VALUES(?,?,1,?,?,?,?,'ACTIVE',?,?,?)",
      )
      .run(
        manifest.version,
        asset,
        spec.filename,
        PROTECTED_MIME,
        size,
        hash,
        object,
        now,
        spec.sourceRef,
      );
    ports.db
      .prepare(
        "INSERT INTO protected_objects(version_id,delivery_id,container_hash,receipt_id,state,package_layout,bundle_parts) VALUES(?,?,?,?,'ACTIVATION_PENDING','RA2_BUNDLE',?)",
      )
      .run(
        manifest.version,
        manifest.delivery,
        hash,
        id,
        Object.keys(parts).length,
      );
    ports.db
      .prepare(
        "INSERT INTO audit(asset_id,version_id,action,at) VALUES(?,?,'import',?)",
      )
      .run(asset, manifest.version, now);
    ports.db
      .prepare("UPDATE imports SET state='ACTIVE',result=? WHERE id=?")
      .run(manifest.version, object);
    return {
      ...receipt({ receipt_id: id, version_id: manifest.version }),
      assetId: asset,
    };
  });
}
