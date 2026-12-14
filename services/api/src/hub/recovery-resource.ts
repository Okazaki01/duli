import { createHash } from "node:crypto";
import type { S3ObjectStore } from "./s3-store";
export type RecoveryObject = {
  key: string;
  version: string;
  bucket: string;
  sha256: string;
  size: number;
};
export async function verifyRecoveryObject(
  store: S3ObjectStore,
  info: RecoveryObject,
) {
  if (store.bucket !== info.bucket) throw Error("STORAGE_SCOPE_CHANGED");
  const object = await store.get({
    key: info.key,
    versionId: info.version,
    signal: AbortSignal.timeout(16000),
  });
  const digest = createHash("sha256");
  let size = 0;
  for await (const chunk of object.body) {
    size += chunk.length;
    if (size > info.size) throw Error("SOURCE_CORRUPT");
    digest.update(chunk);
  }
  if (size !== Number(info.size) || digest.digest("hex") !== info.sha256)
    throw Error("SOURCE_CORRUPT");
}
