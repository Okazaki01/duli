import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
const derive = (master: Buffer) =>
  Buffer.from(hkdfSync("sha256", master, "DULI-Assets", "preview-text-v1", 32));
export function sealPreview(master: Buffer, id: string, text: string) {
  const iv = randomBytes(12),
    c = createCipheriv("aes-256-gcm", derive(master), iv);
  c.setAAD(Buffer.from(id));
  const b = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), b]);
}
export function readPreview(master: Buffer, id: string, raw: Uint8Array) {
  const b = Buffer.from(raw),
    c = createDecipheriv("aes-256-gcm", derive(master), b.subarray(0, 12));
  c.setAAD(Buffer.from(id));
  c.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([c.update(b.subarray(28)), c.final()]).toString("utf8");
}
