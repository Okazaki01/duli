import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { isAbsolute, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { LocalCoordinator } from "../apps/zhiheng/server/modules/assets/coordinator.ts";

// Run with: node --import tsx --test tests/p12-ipc-replay.mjs
function frame(value) {
  const data = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
}

async function recordHello(endpoint, nonce) {
  const socket = createConnection(endpoint);
  await once(socket, "connect");
  socket.write(frame(nonce));
  let bytes = Buffer.alloc(0);
  try {
    for await (const chunk of socket) {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length >= 4) {
        const length = bytes.readUInt32BE(0);
        assert.ok(length <= 1024, "unexpected handshake response size");
        if (bytes.length >= length + 4) return bytes.subarray(4, length + 4).toString("utf8");
      }
    }
    throw new Error("real coordinator closed before sending its hello");
  } finally {
    socket.destroy();
  }
}

async function startReplayServer(endpoint, recordedHello) {
  let resolveObservation;
  const observation = new Promise((resolveObservationPromise) => { resolveObservation = resolveObservationPromise; });
  const server = createServer((socket) => {
    let buffered = Buffer.alloc(0);
    let nonce;
    const afterNonce = [];
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      if (nonce !== undefined) {
        afterNonce.push(Buffer.from(chunk));
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 4) return;
      const length = buffered.readUInt32BE(0);
      if (length > 1024) return socket.destroy();
      if (buffered.length < 4 + length) return;
      nonce = buffered.subarray(4, 4 + length).toString("utf8");
      if (buffered.length > 4 + length) afterNonce.push(buffered.subarray(4 + length));
      socket.write(frame(recordedHello));
    });
    socket.on("close", () => resolveObservation({ nonce, afterNonce: Buffer.concat(afterNonce) }));
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(endpoint, resolveListen);
  });
  return { server, observation };
}

test("a recorded legitimate hello replayed by a fake pipe cannot obtain a user request", { timeout: 12000 }, async () => {
  const area = resolve("work/tasks/duli-p12/tmp");
  await mkdir(area, { recursive: true });
  const root = join(area, "ipc-replay-" + randomUUID());
  const master = randomBytes(32);
  const owner = new LocalCoordinator(root, master);
  const victim = new LocalCoordinator(root, master);
  let ownerClosed = false;
  let replay;
  try {
    // Positive control: a current coordinator/client handshake really works.
    const healthy = await owner.call({ method: "GET", url: "/formats" });
    assert.ok(Array.isArray(healthy.json.categories));
    const endpoint = owner.endpoint;
    assert.equal(typeof endpoint, "string");

    // This is an actual hello from the live owner, bound to an earlier nonce.
    const earlierNonce = randomBytes(32).toString("hex");
    const recordedHello = await recordHello(endpoint, earlierNonce);
    assert.match(recordedHello, /^[a-f0-9]{128}$/);
    const challenge = recordedHello.slice(0, 64);
    const expectedSignature = createHmac("sha256", master)
      .update("duli-hub-ipc-v1:").update("server" + earlierNonce + challenge).digest("hex");
    assert.equal(recordedHello.slice(64), expectedSignature, "captured hello must be genuine");

    await owner.close();
    ownerClosed = true;
    // The fake service receives only the recorded response; it cannot sign a
    // new challenge and never receives the secret used to start the owner.
    replay = await startReplayServer(endpoint, recordedHello);
    const syntheticSecret = "synthetic-private-" + randomUUID();
    await assert.rejects(
      victim.call({
        method: "PUT",
        url: "/imports/" + randomUUID() + "/parts/1",
        json: { note: syntheticSecret },
        bytes: Buffer.from(syntheticSecret),
      }),
      /IPC_IDENTITY/,
    );
    const observed = await replay.observation;
    assert.match(observed.nonce, /^[a-f0-9]{64}$/);
    assert.notEqual(observed.nonce, earlierNonce, "each connection must use a fresh client nonce");
    assert.equal(observed.afterNonce.length, 0, "neither proof nor request payload may reach the fake server");
  } finally {
    await victim.close();
    if (replay) await new Promise((resolveClose, reject) => replay.server.close((error) => error ? reject(error) : resolveClose()));
    if (!ownerClosed) await owner.close();
    // Delete only this test's generated directory after checking resolved paths.
    const actualArea = await realpath(area);
    const actualRoot = await realpath(root).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (actualRoot) {
      const within = relative(actualArea, actualRoot);
      assert.ok(within && !within.startsWith("..") && !isAbsolute(within) && within.startsWith("ipc-replay-"));
      await rm(actualRoot, { recursive: true, force: true });
    }
  }
});
