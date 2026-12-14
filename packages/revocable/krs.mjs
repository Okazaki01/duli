import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { KmsClient } from "./kms-client.ts";
import { chunkContext, chunkKey, encode, sha, wrapChunk } from "./crypto.ts";

const lines = createInterface({ input: process.stdin });
const config = JSON.parse(
  await new Promise((resolve) => lines.once("line", resolve)),
);
if (config.test !== true)
  throw Error("PRODUCTION_KRS_REQUIRES_DEPLOYMENT_CONFIGURATION");
for (const url of [config.pdp, config.kms])
  if (new URL(url).hostname !== "127.0.0.1") throw Error("TEST_LOOPBACK_ONLY");
const kms = new KmsClient(config.kms, config.kmsToken, true);
const signingKeyId = sha(await kms.signingKey());
const instance = crypto.randomUUID();
const request = async (path, body, headers) => {
  const r = await fetch(config.pdp + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Duli-Krs": config.serviceToken,
      Origin: new URL(config.pdp).origin,
      Cookie: headers.cookie ?? "",
      "X-CSRF-Token": headers["x-csrf-token"] ?? "",
    },
    body: encode(body),
    signal: AbortSignal.timeout(2000),
  });
  const value = await r.json();
  if (!r.ok) throw Error(value.code ?? "PDP_UNAVAILABLE");
  return value;
};
const server = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.url === "/trust" && req.method === "GET") {
      res.end(encode({ publicKey: await kms.signingKey(), mode: "TEST-CNG" }));
      return;
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4096) throw Error("REQUEST_LIMIT");
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!Array.isArray(body)) throw Error("INVALID_REQUEST");
    if (
      req.url === "/material" &&
      body.length === 1 &&
      req.headers["x-duli-krs"] === config.serviceToken
    ) {
      const [deliveryId] = body;
      const d = await request("/internal/material", [deliveryId], req.headers);
      if (d.root_wrapper) {
        res.end("{}");
        return;
      }
      await request("/internal/material-claim", [deliveryId], req.headers);
      const root = await kms.generate(
        d.id,
        d.version_id,
        d.key_record,
        d.manifest.realm,
      );
      await request("/internal/material-confirm", [d.id, root], req.headers);
      res.end("{}");
      return;
    }
    if (req.url === "/seal" && body.length === 1) {
      const d = await request("/internal/material", [body[0]], req.headers);
      if (!["REGISTERED", "ACTIVE"].includes(d.state) || !d.manifest_digest)
        throw Error("PROTECTED_SEAL_STATE");
      const payload = encode([
        "DULI-RA-MANIFEST",
        d.manifest_digest,
        d.id,
        d.version_id,
        d.key_record,
        d.policy_id,
        signingKeyId,
      ]);
      res.end(encode([payload, await kms.sign(payload)]));
      return;
    }
    if (req.url !== "/release" || body.length !== 2)
      throw Error("INVALID_REQUEST");
    const [challenge, signature] = body;
    const proof = await request(
      "/internal/inspect",
      [challenge, signature],
      req.headers,
    );
    const sender = randomBytes(32).toString("hex");
    await request("/internal/consume", [challenge, sha(sender)], req.headers);
    const binding = proof.binding;
    const heartbeat = ["HEARTBEAT", "EXPORT_ORDINARY"].includes(binding[12]);
    let wrapped = "";
    if (heartbeat) {
      const d = proof.delivery;
      const root = await kms.unwrap(
        d.root_wrapper,
        d.id,
        d.version_id,
        d.key_record,
        d.manifest.realm,
      );
      root.fill(0);
    } else {
      const d = proof.delivery;
      const root = await kms.unwrap(
        d.root_wrapper,
        d.id,
        d.version_id,
        d.key_record,
        d.manifest.realm,
      );
      try {
        const context = chunkContext(
          d.manifest,
          d.manifest.chunks[Number(binding[11])],
        );
        const key = chunkKey(root, context);
        try {
          wrapped = wrapChunk(key, String(binding[15]));
        } finally {
          key.fill(0);
        }
      } finally {
        root.fill(0);
      }
    }
    const admitted = await request(
      "/internal/admit",
      [challenge, sender],
      req.headers,
    );
    if (Date.now() >= Number(binding[20]))
      throw Error("PROTECTED_RESPONSE_EXPIRED");
    const payload = encode([
      "DULI-RA-ENVELOPE",
      admitted.binding,
      wrapped,
      "RSA-OAEP-SHA256",
      instance,
      admitted.receipt,
      signingKeyId,
    ]);
    const signed = await kms.sign(payload);
    if (Date.now() >= Number(binding[20]))
      throw Error("PROTECTED_RESPONSE_EXPIRED");
    res.end(encode([payload, signed]));
  } catch (e) {
    res.writeHead(409);
    res.end(
      encode({
        code:
          e instanceof Error && /^[A-Z_]+$/.test(e.message)
            ? e.message
            : "KRS_UNAVAILABLE",
      }),
    );
  }
});
await new Promise((resolve) =>
  server.listen(config.port, "127.0.0.1", resolve),
);
process.stdout.write(
  encode({ ready: true, port: config.port, mode: "TEST-CNG", instance }) + "\n",
);
