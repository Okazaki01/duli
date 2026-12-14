// Negative control: test the proposed reuse of an ordinary P1.2 local asset.
// Runs only on synthetic resources supplied by the P1.3.11 integration suite.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LocalHub } from "../apps/zhiheng/server/modules/assets/local.ts";
export async function probeInheritedAccess({
  admin,
  receipt,
  other,
  owner,
  userOther,
  origin,
  root,
  evidence,
}) {
  // The synthetic source is explicitly made shareable to exercise the actual grant path.
  await admin.query(
    "UPDATE hub.assets SET rights='public-distribution' WHERE id=$1",
    [receipt.assetId],
  );
  await admin.query(
    "INSERT INTO hub.grants VALUES($1,$2,$3,now()+interval '1 hour',false)",
    [receipt.assetId, owner, other],
  );
  const readCloud = () =>
    fetch(origin + "/api/v2/hub/versions/" + receipt.versionId + "/content", {
      headers: { Cookie: "cpa_session=" + userOther.token },
    });
  const allowed = await readCloud();
  assert.equal(allowed.status, 200);
  const content = Buffer.from(await allowed.arrayBuffer()),
    sha = createHash("sha256").update(content).digest("hex");
  const master = randomBytes(32),
    profile = join(root, "negative-control"),
    localRoot = join(profile, "hub"),
    snapshot = join(profile, "archive");
  await mkdir(profile, { recursive: true });
  const backup = (cmd) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/hub-backup.mjs",
        cmd,
        resolve(localRoot),
        resolve(snapshot),
        ...(cmd === "recover" ? ["--apply"] : []),
      ],
      {
        windowsHide: true,
        env: { ...process.env, CPA_VAULT_KEY: master.toString("base64") },
      },
    );
  let hub = new LocalHub(localRoot, master);
  try {
    const spec = {
      operationId: randomUUID(),
      filename: "synthetic.txt",
      name: "合成权限反例",
      mime: "text/plain",
      size: content.length,
      sha256: sha,
      category: "document",
      sourceType: "private",
      sourceRef: "synthetic-cloud-version:" + receipt.versionId,
    };
    const upload = (
      await hub.call({ method: "POST", url: "/imports", json: spec })
    ).json;
    await hub.call({
      method: "PUT",
      url: "/imports/" + upload.id + "/parts/1",
      bytes: content,
    });
    const local = (
      await hub.call({
        method: "POST",
        url: "/imports/" + upload.id + "/finish",
        json: {},
      })
    ).json;
    await hub.close();
    hub = null;
    await backup("snapshot");
    await admin.query(
      "UPDATE hub.grants SET revoked=true WHERE asset_id=$1 AND grantee=$2",
      [receipt.assetId, other],
    );
    const denied = await readCloud();
    assert.ok([403, 404, 410].includes(denied.status));
    const readLocal = async () =>
      Buffer.from(
        (
          await hub.call({
            method: "GET",
            url: "/versions/" + local.versionId + "/read?part=1",
          })
        ).bytes,
      );
    hub = new LocalHub(localRoot, master);
    assert.deepEqual(await readLocal(), content);
    await hub.close();
    hub = null;
    await backup("recover");
    hub = new LocalHub(localRoot, master);
    assert.deepEqual(await readLocal(), content);
    await writeFile(
      join(evidence, "inherited-access-negative-control.json"),
      JSON.stringify(
        {
          scope:
            "ordinary P1.2 import used as a hypothetical mixed-task archive; no production mixed-task route",
          cloudBefore: allowed.status,
          cloudAfter: denied.status,
          localAfterRevoke: "readable",
          restoredLocalAfterRevoke: "readable",
          inheritedAccessGate: "FAIL",
          bytes: content.length,
          generatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
  } finally {
    await hub?.close();
  }
}
