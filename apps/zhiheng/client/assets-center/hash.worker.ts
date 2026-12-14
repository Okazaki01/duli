import { sha256 } from "@noble/hashes/sha2.js";
self.onmessage = async (e: MessageEvent<File>) => {
  try {
    const f = e.data,
      h = sha256.create();
    for (let i = 0; i < f.size; i += 1024 * 1024)
      h.update(new Uint8Array(await f.slice(i, i + 1024 * 1024).arrayBuffer()));
    self.postMessage(
      Array.from(h.digest(), (x) => x.toString(16).padStart(2, "0")).join(""),
    );
  } catch {
    self.postMessage(null);
  }
};
