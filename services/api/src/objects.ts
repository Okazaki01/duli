import {
  randomUUID,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHash,
} from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { Database } from "./database";
import { fail } from "./identity";

interface Manifest {
  id: string;
  filename: string;
  storage_key: string;
  byte_size: number;
  sha256: string;
}
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
export class Objects {
  private root = resolve(process.env.OBJECT_DIRECTORY ?? ".local/objects");
  private key = Buffer.from(process.env.OBJECT_ENCRYPTION_KEY ?? "", "hex");
  constructor(private db: Database) {
    if (this.key.length !== 32)
      throw new Error("Object key must be configured");
  }
  private async verified(m: Manifest) {
    if (!/^[0-9a-f-]{36}$/i.test(m.storage_key))
      throw new Error("INVALID_STORAGE_KEY");
    const raw = await readFile(join(this.root, m.storage_key));
    if (raw.length !== Number(m.byte_size) + 28)
      throw new Error("INVALID_OBJECT_SIZE");
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      raw.subarray(0, 12),
    );
    cipher.setAuthTag(raw.subarray(-16));
    const bytes = Buffer.concat([
      cipher.update(raw.subarray(12, -16)),
      cipher.final(),
    ]);
    if (digest(bytes) !== m.sha256) throw new Error("OBJECT_HASH_MISMATCH");
    return bytes;
  }
  async reconcile(owner: string, id: string) {
    return this.db.asUser(owner, async (c) => {
      const m = (
        await c.query<Manifest>(
          "SELECT * FROM learning.object_write_intents WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!m) fail(404, "NOT_FOUND", "未找到写入记录。");
      await this.verified(m);
      await c.query(
        "INSERT INTO learning.objects(id,owner_id,filename,storage_key,byte_size,sha256) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING",
        [id, owner, m.filename, m.storage_key, m.byte_size, m.sha256],
      );
      const match = await c.query(
        "SELECT id FROM learning.objects WHERE id=$1 AND storage_key=$2 AND sha256=$3 AND byte_size=$4 AND filename=$5",
        [id, m.storage_key, m.sha256, m.byte_size, m.filename],
      );
      if (!match.rowCount) throw new Error("OBJECT_RECEIPT_CONFLICT");
      await c.query(
        "UPDATE learning.object_write_intents SET state='ACTIVE' WHERE id=$1",
        [id],
      );
      return { id, filename: m.filename, byteSize: Number(m.byte_size) };
    });
  }
  async put(owner: string, filename: string, content: string) {
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > 500000)
      fail(413, "FILE_TOO_LARGE", "文件超过内测容量限制。");
    const id = randomUUID(),
      storageKey = randomUUID(),
      nonce = randomBytes(12);
    await this.db.asUser(owner, (c) =>
      c.query(
        "INSERT INTO learning.object_write_intents(id,owner_id,filename,storage_key,byte_size,sha256) VALUES($1,$2,$3,$4,$5,$6)",
        [id, owner, filename, storageKey, bytes.length, digest(bytes)],
      ),
    );
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    const encrypted = Buffer.concat([
      nonce,
      cipher.update(bytes),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    await mkdir(this.root, { recursive: true });
    const fh = await open(join(this.root, storageKey), "wx", 0o600);
    try {
      await fh.writeFile(encrypted);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      return await this.reconcile(owner, id);
    } catch {
      try {
        return await this.reconcile(owner, id);
      } catch {
        fail(503, "OBJECT_COMMIT_UNKNOWN", "文件已保留，写入结果待核对。");
      }
    }
  }
  async get(owner: string, id: string) {
    const m = await this.db.asUser(
      owner,
      async (c) =>
        (
          await c.query<Manifest>(
            "SELECT id,filename,storage_key,byte_size,sha256 FROM learning.objects WHERE id=$1",
            [id],
          )
        ).rows[0],
    );
    if (!m) fail(404, "NOT_FOUND", "未找到文件。");
    return { filename: m.filename, bytes: await this.verified(m) };
  }
}
