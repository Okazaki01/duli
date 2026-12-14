import {
  createHash,
  hkdfSync,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  verify,
  constants,
  publicEncrypt,
  createPublicKey,
} from "node:crypto";
import { z } from "zod";
import { PROTECTED_FORMATS } from "../hub-contracts/src/protected-formats";

export const PROTOCOL = "DULI-RA-1";
export const MAX_PDF_BYTES = 1024 * 1024;
export const MAX_ASSET_BYTES = 64 * 1024 * 1024;
export const MAX_CHUNKS = 1024;
export const FORMATS = PROTECTED_FORMATS;
export const formatSchema = z.enum(FORMATS);
export type ProtectedFormat = z.infer<typeof formatSchema>;
export const CHUNK_BYTES = 64 * 1024;
export const BUNDLE_CHUNK_BYTES = 256 * 1024;
export const WINDOW_MS = 5000;
export const id = z.string().uuid();
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const sha = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const encode = (value: unknown) => JSON.stringify(value);
export const bytes64 = (value: string, maximum: number) => {
  if (value.length > Math.ceil(maximum / 3) * 4) throw Error("ENCODING_LIMIT");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw Error("INVALID_ENCODING");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > maximum || bytes.toString("base64") !== value)
    throw Error("INVALID_ENCODING");
  return bytes;
};
export const chunkSchema = z
  .object({
    index: z.number().int().min(0).max(15),
    slot: id,
    length: z.number().int().min(1).max(CHUNK_BYTES),
    nonce: z.string().length(16),
    tag: z.string().length(24),
    ciphertext: z.string().max(Math.ceil(CHUNK_BYTES / 3) * 4),
    hash: digest,
  })
  .strict();
export const headerSchema = z
  .object({
    protocol: z.literal(PROTOCOL),
    protection: z.literal("PROTECTED"),
    delivery: id,
    version: id,
    realm: id,
    representation: z.literal("pdf"),
    keyRecord: id,
    chunks: z.array(chunkSchema).min(1).max(16),
  })
  .strict();
export type Container = z.infer<typeof headerSchema>;
export const legacyManifestSchema = headerSchema.extend({
  chunks: z
    .array(chunkSchema.omit({ ciphertext: true }))
    .min(1)
    .max(16),
});
export const bundleManifestSchema = headerSchema
  .omit({ chunks: true })
  .extend({
    protocol: z.literal("DULI-RA-2"),
    representation: formatSchema,
    chunks: z
      .array(
        chunkSchema.omit({ ciphertext: true }).extend({
          index: z
            .number()
            .int()
            .min(0)
            .max(MAX_CHUNKS - 1),
          length: z.number().int().min(1).max(BUNDLE_CHUNK_BYTES),
        }),
      )
      .min(1)
      .max(MAX_CHUNKS),
  })
  .strict();
export const manifestSchema = z.discriminatedUnion("protocol", [
  legacyManifestSchema,
  bundleManifestSchema,
]);
export type Manifest = z.infer<typeof manifestSchema>;
export const manifestOf = (c: Container): Manifest => ({
  ...c,
  chunks: c.chunks.map(({ ciphertext: _, ...chunk }) => chunk),
});
export const keyContext = (
  delivery: string,
  version: string,
  keyRecord: string,
  realm: string,
) => encode([PROTOCOL, realm, delivery, version, keyRecord]);
export function chunkContext(
  c: Pick<Manifest, "realm" | "delivery" | "version" | "representation"> & {
    protocol?: string;
  },
  chunk: Pick<z.infer<typeof chunkSchema>, "index" | "slot" | "length">,
) {
  return encode([
    c.protocol ?? PROTOCOL,
    c.realm,
    c.delivery,
    c.version,
    c.representation,
    chunk.index,
    chunk.slot,
    chunk.length,
  ]);
}
export function chunkKey(root: Uint8Array, context: string) {
  return Buffer.from(
    hkdfSync(
      "sha256",
      root,
      Buffer.alloc(0),
      Buffer.from("DULI-RA-KEY:" + context),
      32,
    ),
  );
}
export function encryptChunk(
  key: Uint8Array,
  plaintext: Uint8Array,
  context: string,
) {
  const nonce = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(context));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: encrypted.toString("base64"),
    hash: sha(encrypted),
  };
}
export function decryptChunk(
  key: Uint8Array,
  chunk: z.infer<typeof chunkSchema>,
  context: string,
) {
  const ciphertext = bytes64(chunk.ciphertext, CHUNK_BYTES);
  if (ciphertext.length !== chunk.length || sha(ciphertext) !== chunk.hash)
    throw Error("CIPHERTEXT_INTEGRITY");
  const nonce = bytes64(chunk.nonce, 12),
    tag = bytes64(chunk.tag, 16);
  if (nonce.length !== 12 || tag.length !== 16)
    throw Error("CIPHERTEXT_INTEGRITY");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
export function validateContainer(raw: unknown) {
  const c = headerSchema.parse(raw);
  let total = 0;
  const slots = new Set<string>();
  c.chunks.forEach((chunk, index) => {
    if (chunk.index !== index || slots.has(chunk.slot))
      throw Error("INVALID_MANIFEST");
    slots.add(chunk.slot);
    total += chunk.length;
    if (index < c.chunks.length - 1 && chunk.length !== CHUNK_BYTES)
      throw Error("INVALID_MANIFEST");
    const encrypted = bytes64(chunk.ciphertext, CHUNK_BYTES);
    if (encrypted.length !== chunk.length || sha(encrypted) !== chunk.hash)
      throw Error("CIPHERTEXT_INTEGRITY");
    if (
      bytes64(chunk.nonce, 12).length !== 12 ||
      bytes64(chunk.tag, 16).length !== 16
    )
      throw Error("CIPHERTEXT_INTEGRITY");
  });
  if (total > MAX_PDF_BYTES) throw Error("PDF_LIMIT");
  return c;
}
export function verifyDevice(key: string, payload: string, signature: string) {
  return verify(
    "sha256",
    Buffer.from(payload),
    { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
    bytes64(signature, 512),
  );
}
export function recipientKey(spki: string) {
  const key = createPublicKey(spki);
  if (
    key.asymmetricKeyType !== "rsa" ||
    key.asymmetricKeyDetails?.modulusLength !== 3072 ||
    key.asymmetricKeyDetails?.publicExponent !== 65537n
  )
    throw Error("INVALID_RECIPIENT");
  return key;
}
export function wrapChunk(key: Uint8Array, recipient: string) {
  return publicEncrypt(
    {
      key: recipientKey(recipient),
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    key,
  ).toString("base64");
}
