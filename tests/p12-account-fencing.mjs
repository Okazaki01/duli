import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import Fastify from "fastify";
import { mountAssetProxy } from "../apps/zhiheng/server/modules/assets/proxy.ts";

// Run with: node --import tsx --test tests/p12-account-fencing.mjs
test("a stale account page cannot send writes or downloads after its session switches", { timeout: 12000 }, async () => {
  const accountA = randomUUID();
  const accountB = randomUUID();
  const token = "b".repeat(64);
  const downstreamCookie = "cpa_session=" + "c".repeat(64);
  const csrf = "synthetic-csrf-for-account-b";
  const received = [];

  // This loopback server records real outbound HTTP from the proxy; it is not
  // an account service or an assertion about remote authentication itself.
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    if (req.method === "GET") {
      res.writeHead(206, { "content-type": "application/octet-stream", "content-range": "bytes 0-3/4" });
      res.end("test");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamOrigin = "http://127.0.0.1:" + upstream.address().port;
  const app = Fastify({ logger: false });
  mountAssetProxy(app, (presented) => presented === token
    ? { userId: accountB, cookie: downstreamCookie, csrf }
    : undefined, upstreamOrigin);

  try {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const cookie = "duli_hub=" + token;
    const versionId = randomUUID();
    const writeBody = { name: "synthetic private file from stale A" };

    // The page still carries A while its current cookie resolves to B.
    const staleWrite = await fetch(origin + "/api/v2/hub/imports", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", "X-Duli-Account": accountA },
      body: JSON.stringify(writeBody),
    });
    assert.equal(staleWrite.status, 409);
    assert.equal((await staleWrite.json()).code, "ACCOUNT_CHANGED");
    assert.equal(received.length, 0, "stale account write must not reach the upstream server");

    // Downloads are links and carry the expected account in the query string.
    const staleDownload = await fetch(
      origin + "/api/v2/hub/versions/" + versionId + "/content?account=" + encodeURIComponent(accountA),
      { headers: { Cookie: cookie, Range: "bytes=0-3" } },
    );
    assert.equal(staleDownload.status, 409);
    assert.equal((await staleDownload.json()).code, "ACCOUNT_CHANGED");
    assert.equal(received.length, 0, "stale account download must not reach the upstream server");

    // A conflicting query cannot override an explicitly stale account header.
    const conflict = await fetch(
      origin + "/api/v2/hub/versions/" + versionId + "/content?account=" + encodeURIComponent(accountB),
      { headers: { Cookie: cookie, "X-Duli-Account": accountA } },
    );
    assert.equal(conflict.status, 409);
    await conflict.arrayBuffer();
    assert.equal(received.length, 0);

    const anonymous = await fetch(origin + "/api/v2/hub/imports", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Duli-Account": accountA },
      body: JSON.stringify(writeBody),
    });
    assert.equal(anonymous.status, 401);
    await anonymous.arrayBuffer();
    assert.equal(received.length, 0);

    // Positive controls ensure rejection does not result from a disconnected
    // proxy: current B requests are actually forwarded over HTTP.
    const validWrite = await fetch(origin + "/api/v2/hub/imports", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", "X-Duli-Account": accountB },
      body: JSON.stringify(writeBody),
    });
    assert.equal(validWrite.status, 200);
    assert.deepEqual(await validWrite.json(), { accepted: true });
    assert.equal(received.length, 1);
    assert.equal(received[0].method, "POST");
    assert.deepEqual(JSON.parse(received[0].body), writeBody);
    assert.equal(received[0].headers.cookie, downstreamCookie);
    assert.equal(received[0].headers["x-csrf-token"], csrf);

    const validDownload = await fetch(
      origin + "/api/v2/hub/versions/" + versionId + "/content?account=" + encodeURIComponent(accountB) + "&part=1",
      { headers: { Cookie: cookie, Range: "bytes=0-3" } },
    );
    assert.equal(validDownload.status, 206);
    assert.equal(await validDownload.text(), "test");
    assert.equal(received.length, 2);
    assert.equal(received[1].url, "/api/v2/hub/versions/" + versionId + "/content?part=1");
    assert.equal(received[1].headers.range, "bytes=0-3");
    assert.equal(received[1].headers.cookie, downstreamCookie);
  } finally {
    await app.close();
    upstream.closeAllConnections();
    await new Promise((resolveClose, reject) => upstream.close((error) => error ? reject(error) : resolveClose()));
  }
});
