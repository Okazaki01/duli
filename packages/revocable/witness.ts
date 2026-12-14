import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { sha, encode } from "./crypto";
import { statSync, statfsSync, existsSync } from "node:fs";
import { dirname } from "node:path";

export type WitnessHead = { seq: number; hash: string; state: string };
type State = {
  realm?: string;
  epoch?: string;
  clock?: string;
  records: Record<string, Record<string, unknown>[]>;
};
function delta(before: string, after: string) {
  const old = (JSON.parse(before) as State).records ?? {},
    next = JSON.parse(after) as State;
  const changes: Record<
    string,
    { put: Record<string, unknown>[]; remove: string[] }
  > = {};
  for (const [table, rows] of Object.entries(next.records)) {
    const previous = new Map(
      (old[table] ?? []).map((row) => [String(row.id), encode(row)]),
    );
    const current = new Set(rows.map((row) => String(row.id)));
    const put = rows.filter(
      (row) => previous.get(String(row.id)) !== encode(row),
    );
    const remove = [...previous.keys()].filter((key) => !current.has(key));
    if (put.length || remove.length || !(table in old))
      changes[table] = { put, remove };
  }
  return encode({
    realm: next.realm,
    epoch: next.epoch,
    clock: next.clock,
    tables: Object.keys(next.records),
    changes,
  });
}
function applyDelta(prior: string, patch: string) {
  const state = JSON.parse(prior) as State;
  state.records ??= {};
  const change = JSON.parse(patch);
  if (state.realm && state.realm !== change.realm)
    throw Error("WITNESS_REALM_MISMATCH");
  for (const [table, value] of Object.entries(change.changes) as [
    string,
    { put: Record<string, unknown>[]; remove: string[] },
  ][]) {
    const rows = new Map(
      (state.records[table] ?? []).map((row) => [String(row.id), row]),
    );
    value.remove.forEach((key) => rows.delete(key));
    value.put.forEach((row) => rows.set(String(row.id), row));
    state.records[table] = [...rows.values()].sort((a, b) =>
      String(a.id).localeCompare(String(b.id), "en"),
    );
  }
  state.epoch = change.epoch;
  const records: State["records"] = {};
  for (const table of change.tables)
    records[table] = state.records[table] ?? [];
  return encode({
    realm: change.realm,
    epoch: state.epoch,
    clock: change.clock,
    records,
  });
}
export class WitnessClient {
  constructor(
    private endpoint: string,
    private token: string,
    private allowTest = false,
  ) {
    const u = new URL(endpoint);
    if (
      u.protocol !== "https:" &&
      !(allowTest && u.protocol === "http:" && u.hostname === "127.0.0.1")
    )
      throw Error("WITNESS_HTTPS_REQUIRED");
  }
  private async request(path: string, body?: unknown) {
    const r = await fetch(this.endpoint + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: "Bearer " + this.token,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : encode(body),
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) throw Error("WITNESS_UNAVAILABLE");
    return (await r.json()) as WitnessHead;
  }
  head() {
    return this.request("/head");
  }
  append(prior: WitnessHead, operation: string, state: string) {
    return this.request("/append", [
      prior.seq,
      prior.hash,
      operation,
      delta(prior.state, state),
    ]);
  }
}

/** Separate-process TEST witness. Production requires separate identity and fault domain. */
export function startTestWitness(path: string, token: string) {
  if (token.length < 40) throw Error("WITNESS_TOKEN_REQUIRED");
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS journal(seq INTEGER PRIMARY KEY,hash TEXT NOT NULL,operation TEXT UNIQUE NOT NULL,state TEXT NOT NULL);CREATE TABLE IF NOT EXISTS current_state(id INTEGER PRIMARY KEY CHECK(id=1),state TEXT NOT NULL)",
  );
  const head = (): WitnessHead => {
    const row = db
      .prepare("SELECT seq,hash,state FROM journal ORDER BY seq DESC LIMIT 1")
      .get();
    return row
      ? {
          seq: Number(row.seq),
          hash: String(row.hash),
          state: String(
            db.prepare("SELECT state FROM current_state WHERE id=1").get()!
              .state,
          ),
        }
      : { seq: 0, hash: "0".repeat(64), state: "{}" };
  };
  let previous = "0".repeat(64),
    replayed = "{}",
    expectedSequence = 0;
  for (const row of db
    .prepare("SELECT * FROM journal ORDER BY seq")
    .iterate()) {
    expectedSequence++;
    if (
      Number(row.seq) !== expectedSequence ||
      sha(encode([expectedSequence, previous, row.operation, row.state])) !==
        row.hash
    )
      throw Error("WITNESS_CHAIN_CORRUPT");
    replayed = applyDelta(replayed, String(row.state));
    previous = String(row.hash);
  }
  if (expectedSequence > 0 && head().state !== replayed)
    throw Error("WITNESS_STATE_CORRUPT");
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403).end("{}");
      return;
    }
    try {
      if (req.method === "GET" && req.url === "/head") {
        res.end(encode(head()));
        return;
      }
      if (req.method !== "POST" || req.url !== "/append") throw Error();
      const disk = statfsSync(dirname(path));
      const bytes =
        statSync(path).size +
        (existsSync(path + "-wal") ? statSync(path + "-wal").size : 0);
      if (
        bytes > 256 * 1024 * 1024 ||
        disk.bavail * disk.bsize < 256 * 1024 * 1024
      )
        throw Error("WITNESS_QUOTA");
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const c of req) {
        size += c.length;
        if (size > 2 * 1024 * 1024) throw Error();
        chunks.push(c);
      }
      const raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!Array.isArray(raw) || raw.length !== 4) throw Error();
      const [seq, hash, op, state] = raw;
      if (
        !Number.isSafeInteger(seq) ||
        typeof hash !== "string" ||
        typeof op !== "string" ||
        typeof state !== "string"
      )
        throw Error();
      db.exec("BEGIN IMMEDIATE");
      try {
        const old = db
          .prepare("SELECT seq,hash,state FROM journal WHERE operation=?")
          .get(op);
        if (old) {
          if (old.state !== state || Number(old.seq) !== head().seq)
            throw Error();
          db.exec("COMMIT");
          res.end(encode(head()));
          return;
        }
        const current = head();
        if (current.seq !== seq || current.hash !== hash) throw Error();
        const next = sha(encode([seq + 1, hash, op, state]));
        db.prepare("INSERT INTO journal VALUES(?,?,?,?)").run(
          seq + 1,
          next,
          op,
          state,
        );
        const merged = applyDelta(current.state, state);
        db.prepare(
          "INSERT INTO current_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state",
        ).run(merged);
        db.exec("COMMIT");
        res.end(encode(head()));
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      if (!res.headersSent) res.writeHead(409);
      res.end("{}");
    }
  });
  return {
    server,
    close: async () => {
      await new Promise<void>((done) => server.close(() => done()));
      db.close();
    },
  };
}
