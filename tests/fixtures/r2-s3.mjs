import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { freePort } from "../../scripts/database-runtime.mjs";

const docker = promisify(execFile);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const containerLabel = "duli.r2-s3";

async function inspectOwnedContainer(id, runId) {
  const result = await docker("docker", ["inspect", "--type=container", id], {
    windowsHide: true,
    timeout: 10000,
  });
  const [container] = JSON.parse(result.stdout);
  assert.equal(container.Id, id, "S3_CONTAINER_ID_MISMATCH");
  assert.equal(
    container.Config.Labels?.[containerLabel],
    runId,
    "S3_CONTAINER_LABEL_MISMATCH",
  );
  return container;
}

/** Start an isolated loopback-only SeaweedFS S3 fixture with versioning. */
export async function startSyntheticS3(root) {
  const runId = randomUUID();
  const bucket = "duli-r2-" + runId.replaceAll("-", "").slice(0, 16);
  const taskRoot = resolve(root);
  const dataDir = join(taskRoot, "s3-data");
  const configPath = join(taskRoot, "s3-config.json");
  await mkdir(dataDir, { recursive: true });

  const credentials = {
    accessKeyId: randomBytes(16).toString("hex"),
    secretAccessKey: randomBytes(32).toString("hex"),
  };
  await writeFile(
    configPath,
    JSON.stringify({
      identities: [
        {
          name: "synthetic",
          credentials: [
            {
              accessKey: credentials.accessKeyId,
              secretKey: credentials.secretAccessKey,
            },
          ],
          actions: ["Admin", "Read", "Write", "List", "Tagging"],
        },
      ],
    }),
    { flag: "wx" },
  );

  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const created = await docker(
    "docker",
    [
      "run",
      "--rm",
      "-d",
      "--name",
      bucket,
      "--label",
      `${containerLabel}=${runId}`,
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--memory",
      "1g",
      "--cpus",
      "1",
      "--pids-limit",
      "128",
      "--tmpfs",
      "/tmp:size=64m",
      "--publish",
      `127.0.0.1:${port}:8333`,
      "--mount",
      `type=bind,source=${dataDir},target=/data`,
      "--mount",
      `type=bind,source=${configPath},target=/config.json,readonly`,
      "chrislusf/seaweedfs@sha256:57877e32bb90073b37dc109b438ba66e84fd5ed9ced5f5c04f56444ef243ce59",
      "mini",
      "-dir=/data",
      "-ip=127.0.0.1",
      "-ip.bind=0.0.0.0",
      "-s3.config=/config.json",
      "-master.volumeSizeLimitMB=128",
      "-volume.max=4",
      "-admin.ui=false",
      "-webdav=false",
    ],
    { windowsHide: true, timeout: 40000 },
  );
  const containerId = created.stdout.trim();
  assert.match(containerId, /^[a-f0-9]{64}$/);

  const client = new S3Client({
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials,
    maxAttempts: 1,
  });
  // seedPDFAsset accepts the client directly and needs its isolated bucket.
  Object.defineProperty(client, "syntheticBucket", { value: bucket });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    await inspectOwnedContainer(containerId, runId);
    try {
      await docker("docker", ["stop", "--time", "3", containerId], {
        windowsHide: true,
        timeout: 10000,
      });
    } finally {
      client.destroy();
      await unlink(configPath).catch(() => {});
      stopped = true;
    }
  };

  try {
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }));
        ready = true;
        break;
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 404) {
          await client.send(new CreateBucketCommand({ Bucket: bucket }));
          ready = true;
          break;
        }
        await delay(250);
      }
    }
    assert.ok(ready, "S3_READY_TIMEOUT");
    await client.send(
      new PutBucketVersioningCommand({
        Bucket: bucket,
        VersioningConfiguration: { Status: "Enabled" },
      }),
    );
    assert.equal(
      (await client.send(new GetBucketVersioningCommand({ Bucket: bucket })))
        .Status,
      "Enabled",
      "S3_VERSIONING_NOT_ENABLED",
    );
    return { endpoint, bucket, credentials, client, stop };
  } catch (error) {
    try {
      await stop();
    } catch {
      client.destroy();
    }
    throw error;
  }
}

/** Seed one private synthetic PDF and its matching object/version provenance. */
export async function seedPDFAsset(runtimeAdmin, s3, owner, pdfBytes) {
  assert.ok(Buffer.isBuffer(pdfBytes), "PDF_BYTES_MUST_BE_BUFFER");
  assert.ok(pdfBytes.length > 0, "PDF_BYTES_EMPTY");
  assert.ok(pdfBytes.subarray(0, 5).equals(Buffer.from("%PDF-")), "NOT_A_PDF");
  const bucket = s3.syntheticBucket;
  assert.equal(typeof bucket, "string", "SYNTHETIC_S3_CLIENT_REQUIRED");

  const assetId = randomUUID();
  const versionId = randomUUID();
  const objectKey = `r2-synthetic/${assetId}/${versionId}.pdf`;
  const sha256 = createHash("sha256").update(pdfBytes).digest("hex");
  const put = await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: objectKey,
      Body: pdfBytes,
      ContentType: "application/pdf",
      Metadata: { sha256 },
    }),
  );
  assert.ok(put.VersionId, "S3_VERSION_ID_MISSING");

  try {
    await runtimeAdmin.query(
      "INSERT INTO hub.assets(id,owner_id,space,name,category,source_type,source_ref,rights,revision) VALUES($1,$2,'private',$3,'document','unknown',$4,'private-use',1)",
      [assetId, owner, `Synthetic PDF ${assetId}`, `r2-synthetic:${assetId}`],
    );
    await runtimeAdmin.query(
      "INSERT INTO hub.versions(id,asset_id,seq,filename,mime,size_bytes,sha256,storage_key,store_version,state,storage_bucket) VALUES($1,$2,1,'synthetic.pdf','application/pdf',$3,$4,$5,$6,'ACTIVE',$7)",
      [
        versionId,
        assetId,
        pdfBytes.length,
        sha256,
        objectKey,
        put.VersionId,
        bucket,
      ],
    );
    await runtimeAdmin.query(
      "INSERT INTO hub.version_sources(version_id,owner_id,source_type,source_ref,rights,scope,origin_kind) VALUES($1,$2,'unknown',$3,'private-use',$4::jsonb,'original')",
      [versionId, owner, `r2-synthetic:${assetId}`, JSON.stringify({})],
    );
  } catch (error) {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        VersionId: put.VersionId,
      }),
    );
    throw error;
  }

  return {
    assetId,
    versionId,
    objectKey,
    objectVersion: put.VersionId,
    sha256,
    sizeBytes: pdfBytes.length,
  };
}
