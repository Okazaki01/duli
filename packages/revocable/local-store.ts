import type { DatabaseSync } from "node:sqlite";
import {
  createHash,
  constants,
  verify,
  randomUUID,
  randomBytes,
  createCipheriv,
} from "node:crypto";
import { writeFile, statfs } from "node:fs/promises";
import {
  validateContainer,
  manifestOf,
  encode,
  type Container,
} from "./crypto";

export const PROTECTED_MIME = "application/vnd.duli.protected";
export const protectedSchemaV9 = `CREATE TABLE protected_objects(version_id TEXT PRIMARY KEY REFERENCES versions(id),delivery_id TEXT NOT NULL UNIQUE,container_hash TEXT NOT NULL,receipt_id TEXT NOT NULL UNIQUE,state TEXT NOT NULL CHECK(state IN('ACTIVATION_PENDING','ACTIVE','LOCKED')));`;
export const protectedDigest = createHash("sha256")
  .update(protectedSchemaV9)
  .digest("hex");
export function upgradeProtected(db: DatabaseSync) {
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 8)
    throw Error("V8_REQUIRED");
  db.exec(protectedSchemaV9);
  db.prepare("INSERT INTO schema_migrations VALUES(9,?)").run(protectedDigest);
  db.exec("PRAGMA user_version=9");
}
export function inspectProtectedPackage(raw: unknown, trustKey: string) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw Error("PROTECTED_CONTAINER_REQUIRED");
  const record = raw as Record<string, unknown>;
  const { seal, ...body } = record;
  const container = validateContainer(body);
  if (
    !Array.isArray(seal) ||
    seal.length !== 2 ||
    seal.some((v) => typeof v !== "string")
  )
    throw Error("PROTECTED_SEAL_REQUIRED");
  const [payload, signature] = seal as string[];
  if (
    !verify(
      "sha256",
      Buffer.from(payload),
      {
        key: trustKey,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: 32,
      },
      Buffer.from(signature, "base64"),
    )
  )
    throw Error("PROTECTED_SEAL_INVALID");
  const expected = JSON.parse(payload);
  if (
    expected[0] !== "DULI-RA-MANIFEST" ||
    expected[1] !==
      createHash("sha256")
        .update(encode(manifestOf(container)))
        .digest("hex") ||
    expected[2] !== container.delivery ||
    expected[3] !== container.version ||
    expected[4] !== container.keyRecord
  )
    throw Error("PROTECTED_MANIFEST_MISMATCH");
  return container;
}
export async function commitCipherPackage(
  ports: {
    db: DatabaseSync;
    key: Buffer;
    objects: string;
    object: (id: string, no: number) => string;
    plain: (id: string, no: number) => Promise<Buffer>;
    tx: <T>(f: () => T) => T;
  },
  raw: unknown,
  trustKey: string,
) {
  const container = inspectProtectedPackage(raw, trustKey),
    bytes = Buffer.from(encode(raw));
  if (bytes.length > 2 * 1024 * 1024) throw Error("PROTECTED_PACKAGE_LIMIT");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const previous = ports.db
    .prepare("SELECT * FROM protected_objects WHERE delivery_id=?")
    .get(container.delivery);
  if (previous) {
    if (previous.container_hash !== hash)
      throw Error("PROTECTED_PACKAGE_CONFLICT");
    return {
      receiptId: previous.receipt_id,
      versionId: previous.version_id,
      authority: ports.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!
        .v,
      generation: ports.db
        .prepare("SELECT v FROM meta WHERE k='recoveryGeneration'")
        .get()!.v,
    };
  }
  const disk = await statfs(ports.objects);
  if (disk.bavail * disk.bsize < bytes.length + 256 * 1024 * 1024)
    throw Error("DISK_LOW");
  let upload = ports.db
    .prepare("SELECT * FROM imports WHERE op=?")
    .get(container.delivery);
  if (upload && upload.digest !== hash)
    throw Error("PROTECTED_PACKAGE_CONFLICT");
  const objectId = upload ? String(upload.id) : randomUUID();
  const spec = {
    operationId: container.delivery,
    filename: "受保护PDF.duli",
    mime: PROTECTED_MIME,
    size: bytes.length,
    sha256: hash,
    name: "受保护 PDF",
    category: "document",
    sourceType: "private",
    sourceRef: "duli-protected:" + container.delivery,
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
          objectId,
          container.delivery,
          hash,
          encode(spec),
          Date.now() + 86400000,
        ),
    );
  if (!upload || upload.state === "UPLOAD_PENDING") {
    const nonce = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", ports.key, nonce);
    cipher.setAAD(Buffer.from(objectId + ":1"));
    const encrypted = Buffer.concat([
      nonce,
      cipher.update(bytes),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    try {
      await writeFile(ports.object(objectId, 1), encrypted, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    ports.tx(() =>
      ports.db
        .prepare("UPDATE imports SET state='OBJECT_STORED',parts=? WHERE id=?")
        .run(encode({ 1: hash }), objectId),
    );
  }
  const stored = await ports.plain(objectId, 1);
  if (createHash("sha256").update(stored).digest("hex") !== hash)
    throw Error("PROTECTED_STORED_INTEGRITY");
  return ports.tx(() => {
    const now = new Date().toISOString(),
      asset = randomUUID(),
      receipt = randomUUID();
    ports.db
      .prepare(
        "INSERT INTO assets(id,name,category,revision,source_type,source_ref,rights,created_at,updated_at) VALUES(?,?,?,1,?,?,?,?,?)",
      )
      .run(
        asset,
        "受保护 PDF",
        "document",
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
        container.version,
        asset,
        spec.filename,
        PROTECTED_MIME,
        bytes.length,
        hash,
        objectId,
        now,
        spec.sourceRef,
      );
    ports.db
      .prepare(
        "INSERT INTO protected_objects(version_id,delivery_id,container_hash,receipt_id,state) VALUES(?,?,?,?,'ACTIVATION_PENDING')",
      )
      .run(container.version, container.delivery, hash, receipt);
    ports.db
      .prepare(
        "INSERT INTO audit(asset_id,version_id,action,at) VALUES(?,?,'import',?)",
      )
      .run(asset, container.version, now);
    ports.db
      .prepare("UPDATE imports SET state='ACTIVE',result=? WHERE id=?")
      .run(container.version, objectId);
    return {
      receiptId: receipt,
      versionId: container.version,
      assetId: asset,
      authority: ports.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!
        .v,
      generation: ports.db
        .prepare("SELECT v FROM meta WHERE k='recoveryGeneration'")
        .get()!.v,
    };
  });
}
export function isProtectedVersion(db: DatabaseSync, version: string) {
  return !!db
    .prepare("SELECT id FROM versions WHERE id=? AND mime=?")
    .get(version, PROTECTED_MIME);
}
