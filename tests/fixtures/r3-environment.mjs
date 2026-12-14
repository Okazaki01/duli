import { randomUUID, createHash } from "node:crypto";
import { PutObjectCommand } from "@aws-sdk/client-s3";
export async function seedAsset(admin, s3, owner, bytes, filename, mime) {
  const assetId = randomUUID(),
    versionId = randomUUID(),
    hash = createHash("sha256").update(bytes).digest("hex"),
    key = "r3-synthetic/" + assetId + "/" + versionId;
  const put = await s3.send(
    new PutObjectCommand({
      Bucket: s3.syntheticBucket,
      Key: key,
      Body: bytes,
      ContentType: mime,
      Metadata: { sha256: hash },
    }),
  );
  await admin.query("BEGIN");
  try {
    await admin.query(
      "INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,revision) VALUES($1,$2,'private',$3,'document','unknown',$4,'private-use',1)",
      [assetId, owner, "R3 synthetic " + filename, "r3-synthetic:" + assetId],
    );
    await admin.query(
      "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state,storage_bucket) VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,'ACTIVE',$9)",
      [
        versionId,
        assetId,
        filename,
        mime,
        bytes.length,
        hash,
        key,
        put.VersionId,
        s3.syntheticBucket,
      ],
    );
    await admin.query(
      "INSERT INTO hub.version_sources(version_id,owner_id,source_type,source_ref,rights,scope,origin_kind) VALUES($1,$2,'unknown',$3,'private-use','{}','original')",
      [versionId, owner, "r3-synthetic:" + assetId],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
  return { assetId, versionId, hash };
}
