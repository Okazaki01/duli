import type { DatabaseSync } from "node:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { PROTECTED_FORMATS } from "../../hub-contracts/src/protected-formats";
import type { Ticket } from "./engine";
import type { Tx } from "./stores";

// This schema is installed explicitly by the local owner, never on import. It
// is deliberately separate from the existing SQLite user_version migrations.
export const mixedInputSchema = `
CREATE TABLE sched_mixed_ledger(singleton INTEGER PRIMARY KEY CHECK(singleton=1),schema_hash TEXT NOT NULL);
CREATE TABLE sched_mixed_intents(task_id TEXT PRIMARY KEY REFERENCES sched_tasks(id),owner_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE,generation TEXT NOT NULL,grant_rev INTEGER NOT NULL,commitment TEXT NOT NULL,sealed TEXT NOT NULL,created_ms INTEGER NOT NULL);
CREATE TABLE sched_mixed_refs(task_id TEXT NOT NULL REFERENCES sched_mixed_intents(task_id),reference_id TEXT NOT NULL REFERENCES refs(id),PRIMARY KEY(task_id,reference_id));
`;
const schemaHash = createHash("sha256").update(mixedInputSchema).digest("hex");
const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const uid = z.string().uuid();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const localSource = z.object({
  kind: z.literal("local"),
  authorityId: uid,
  assetId: uid,
  versionId: uid,
  authorizationRevision: revision,
  policyId: uid,
  policyRevision: revision,
  classification: z.enum(["ORDINARY_PRIVATE", "ORDINARY_PUBLIC"]),
}).strict();

// `signedEvidence` is opaque to the local ledger. The required account verifier
// must authenticate it, compare every field below with the account authority's
// current state and complete ancestor closure, and obtain a fresh TASK_INPUT
// decision for this execution. The local snapshot is never an authorization.
const accountSource = z.object({
  kind: z.literal("account"),
  authorityId: uid,
  assetId: uid,
  versionId: uid,
  sourceId: uid,
  deliveryId: uid,
  policyId: uid,
  policyRevision: revision,
  authorizationRevision: revision,
  keyEpoch: revision,
  evidenceId: uid,
  signedEvidence: z.string().min(1).max(16384),
  classification: z.enum(["RESTRICTED_SOURCE", "RESTRICTED_DERIVED"]),
}).strict();
const input = z.object({
  localAssetId: uid,
  localVersionId: uid,
  format: z.enum(PROTECTED_FORMATS),
  // Actual bytes are checked by the trusted reader/processor, never by Worker.
  contentHash: digest,
  contentLength: z.number().int().min(1).max(64 * 1024 * 1024),
  source: z.discriminatedUnion("kind", [localSource, accountSource]),
}).strict();
const request = z.object({
  requestId: uid,
  outputPolicy: z.object({
    policyId: uid,
    revision,
    classification: z.literal("RESTRICTED_DERIVED"),
  }).strict(),
  inputs: z.array(input).min(2).max(16),
}).strict();
export type MixedInputRequest = z.infer<typeof request>;
export type AccountInputEvidence = z.infer<typeof accountSource>;
export type MixedInputBinding = {
  phase: "CREATE" | "READ";
  localAuthority: string;
  generation: string;
  taskId: string;
  executionId: string | null;
  epoch: number | null;
};
// All deadlines use the local wall clock. The verifier authenticates the ticket,
// checks current authorization and the entire ancestor closure, and reports the
// earliest applicable account-approval deadline; null means none applies.
// This is not a long-lived permission to reuse the captured evidence.
export type AccountInputVerifier = (
  evidence: AccountInputEvidence,
  binding: MixedInputBinding,
) => Promise<{ validUntilMs: number; authorizationUntilMs: number; approvalUntilMs: number | null }>;
type LocalStamp = {
  assetId: string;
  versionId: string;
  referenceId: string;
  versionSequence: number;
  storedHash: string;
  storedLength: number;
  mime: string;
  sourceType: string;
  sourceRef: string;
  versionSourceRef: string;
  rights: string;
  protectedDelivery: string | null;
  trashRestoreRevision: number;
};
export type MixedInputSnapshot = {
  schema: 1;
  ownerId: string;
  generation: string;
  grantRevision: number;
  taskId: string;
  request: MixedInputRequest;
  local: LocalStamp[];
};
type Guard = { generation: string; grantRevision: number; now: number; validUntilMs: number };
type MixedContext = { tx: Tx; gen: string; now: number };
export type PreparedMixedInput = { beforeQueued(c: MixedContext): Promise<void> };
type Row = Record<string, unknown>;
const localStampQuery = `SELECT a.id asset_id,a.source_type,a.source_ref,a.rights,
  v.id version_id,v.seq version_seq,v.sha256,v.size_bytes,v.mime,v.source_ref version_source_ref,
  p.delivery_id,p.state protected_state,
  coalesce((SELECT max(id) FROM audit WHERE asset_id=a.id AND action IN ('trash','restore')),0) trash_restore_revision,
  (SELECT id FROM refs WHERE version_id=v.id) reference_id
  FROM assets a JOIN versions v ON v.asset_id=a.id
  LEFT JOIN retention r ON r.asset_id=a.id
  LEFT JOIN protected_objects p ON p.version_id=v.id
  WHERE a.id=? AND v.id=? AND a.deleted_at IS NULL AND v.state='ACTIVE'
   AND coalesce(r.state,'retained')='retained'
   AND NOT EXISTS(SELECT 1 FROM integrity i WHERE i.version_id=v.id AND i.outcome<>'OK')`;

function fail(code: string): never { throw Error(code); }
function same(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function sqlTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Explicit, local-only schema installation; no production endpoint is installed. */
export function installMixedInputLedger(db: DatabaseSync) {
  db.exec("PRAGMA foreign_keys=ON");
  sqlTransaction(db, () => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sched_mixed_ledger','sched_mixed_intents','sched_mixed_refs')").all();
    if (tables.length) {
      if (tables.length !== 3 || db.prepare("SELECT schema_hash FROM sched_mixed_ledger WHERE singleton=1").get()?.schema_hash !== schemaHash)
        fail("MIXED_SCHEMA_MISMATCH");
      return;
    }
    for (const table of ["meta", "refs", "assets", "versions", "retention", "integrity", "audit", "protected_objects", "sched_tasks", "sched_executions", "sched_workers", "sched_head", "sched_policies"])
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) fail("MIXED_BASE_SCHEMA_REQUIRED");
    db.exec(mixedInputSchema);
    db.prepare("INSERT INTO sched_mixed_ledger VALUES(1,?)").run(schemaHash);
  });
}

/** The only scheduler input for this task. No source metadata or body is present. */
export function mixedInputMarker(taskId: string) {
  uid.parse(taskId);
  return "DULI-MIXED-INPUT:" + taskId;
}

/**
 * Trusted LocalHub/broker component. It must not be made callable from Worker,
 * renderer, or an ordinary scheduler dispatch route. The caller provides the
 * local hub key and an account-authority verifier; neither enters the DB.
 */
export class MixedInputLedger {
  private readonly encryptionKey: Buffer;
  private readonly commitmentKey: Buffer;
  private disposed = false;
  constructor(
    private readonly db: DatabaseSync,
    localHubKey: Uint8Array,
    private readonly verifyAccount: AccountInputVerifier,
  ) {
    if (!(localHubKey instanceof Uint8Array) || localHubKey.byteLength !== 32 || typeof verifyAccount !== "function") fail("MIXED_KEY_OR_VERIFIER_REQUIRED");
    if (Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys) !== 1) fail("MIXED_FOREIGN_KEYS_REQUIRED");
    if (db.prepare("SELECT schema_hash FROM sched_mixed_ledger WHERE singleton=1").get()?.schema_hash !== schemaHash) fail("MIXED_SCHEMA_MISMATCH");
    this.encryptionKey = Buffer.from(hkdfSync("sha256", localHubKey, "DULI-mixed-input-v1", "seal", 32));
    this.commitmentKey = Buffer.from(hkdfSync("sha256", localHubKey, "DULI-mixed-input-v1", "commitment", 32));
  }
  dispose() {
    this.disposed = true;
    this.encryptionKey.fill(0);
    this.commitmentKey.fill(0);
  }
  private requireOpen() { if (this.disposed) fail("MIXED_LEDGER_CLOSED"); }

  private commitment(plain: string) {
    this.requireOpen();
    return createHmac("sha256", this.commitmentKey).update(plain).digest("hex");
  }
  private aad(owner: string, task: string, generation: string, grant: number) {
    return Buffer.from(JSON.stringify(["DULI-MIXED-SNAPSHOT-1", owner, task, generation, grant]));
  }
  private seal(snapshot: MixedInputSnapshot) {
    this.requireOpen();
    const plain = JSON.stringify(snapshot);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, nonce);
    cipher.setAAD(this.aad(snapshot.ownerId, snapshot.taskId, snapshot.generation, snapshot.grantRevision));
    const bytes = Buffer.concat([nonce, cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
    return { sealed: bytes.toString("base64"), commitment: this.commitment(plain) };
  }
  private open(owner: string, ticket: Ticket, guard: Guard): { snapshot: MixedInputSnapshot; commitment: string } {
    const row = this.db.prepare("SELECT owner_id,generation,grant_rev,commitment,sealed FROM sched_mixed_intents WHERE task_id=?").get(ticket.taskId);
    return this.openRow(row, owner, ticket.taskId, guard.generation, guard.grantRevision);
  }
  private openRow(row: Row | undefined, owner: string, taskId: string, generation: string, grantRevision: number): { snapshot: MixedInputSnapshot; commitment: string } {
    this.requireOpen();
    if (!row) fail("MIXED_INTENT_REQUIRED");
    if (row.owner_id !== owner || row.generation !== generation || Number(row.grant_rev) !== grantRevision) fail("MIXED_SNAPSHOT_STALE");
    const encoded = String(row.sealed);
    const blob = Buffer.from(encoded, "base64");
    if (blob.toString("base64") !== encoded) fail("MIXED_SNAPSHOT_CORRUPT");
    if (blob.length < 29) fail("MIXED_SNAPSHOT_CORRUPT");
    try {
      const d = createDecipheriv("aes-256-gcm", this.encryptionKey, blob.subarray(0, 12));
      d.setAAD(this.aad(owner, taskId, generation, grantRevision));
      d.setAuthTag(blob.subarray(-16));
      const plain = Buffer.concat([d.update(blob.subarray(12, -16)), d.final()]).toString("utf8");
      const commitment = this.commitment(plain);
      if (!same(String(row.commitment), commitment)) fail("MIXED_SNAPSHOT_CORRUPT");
      const snapshot = JSON.parse(plain) as MixedInputSnapshot;
      if (snapshot.schema !== 1 || snapshot.ownerId !== owner || snapshot.taskId !== taskId || snapshot.generation !== generation || snapshot.grantRevision !== grantRevision) fail("MIXED_SNAPSHOT_CORRUPT");
      request.parse(snapshot.request);
      if (!Array.isArray(snapshot.local) || snapshot.local.length !== snapshot.request.inputs.length) fail("MIXED_SNAPSHOT_CORRUPT");
      return { snapshot, commitment };
    } catch { return fail("MIXED_SNAPSHOT_CORRUPT"); }
  }

  private guard(owner: string, session: string, t: Ticket): Guard {
    if (!uid.safeParse(owner).success || !t || t.mode !== "local" || t.authority !== owner || t.input !== mixedInputMarker(t.taskId) || !/^[a-f0-9]{64}$/.test(session) || !/^[a-f0-9]{64}$/.test(t.token)) fail("MIXED_FENCED");
    const identity = this.db.prepare("SELECT (SELECT v FROM meta WHERE k='owner') owner,(SELECT v FROM meta WHERE k='recoveryGeneration') generation").get();
    if (!identity || identity.owner !== owner || identity.generation !== t.generation) fail("MIXED_FENCED");
    const now = Number(this.db.prepare("SELECT CAST(round((julianday('now')-2440587.5)*86400000) AS INTEGER) n").get()!.n);
    if (!this.db.prepare("UPDATE sched_head SET last_ms=? WHERE singleton=1 AND last_ms<=? RETURNING singleton").get(now, now)) fail("CLOCK_REGRESSION");
    const row = this.db.prepare(`SELECT t.grant_rev,t.deadline_ms,x.lease_until,w.heartbeat_until,
      p.task_id policy_task,p.approval_grant,p.approval_generation,p.approval_hash,p.approval_until,
      p.asset_id,p.version_id,p.asset_stamp FROM sched_tasks t
      JOIN sched_executions x ON x.id=t.current_id AND x.task_id=t.id
      JOIN sched_workers w ON w.id=x.worker_id
      LEFT JOIN sched_policies p ON p.task_id=t.id
      WHERE t.id=? AND t.owner_id=? AND t.status='RUNNING' AND t.enabled=1
       AND t.deadline_ms>? AND t.epoch=? AND t.cap=? AND t.input_text=?
       AND x.id=? AND x.worker_id=? AND x.epoch=? AND x.status='ACTIVE'
       AND x.lease_until>? AND x.generation=? AND x.grant_rev=t.grant_rev
       AND x.token_hash=? AND x.session_hash=? AND x.auth_rev=w.auth_rev
       AND w.owner_id=? AND w.enabled=1 AND w.heartbeat_until>?
       AND w.session_gen=? AND w.session_hash=x.session_hash
       AND EXISTS(SELECT 1 FROM json_each(w.caps) WHERE value=t.cap)`).get(
      t.taskId, owner, now, t.epoch, t.capability, t.input,
      t.executionId, t.workerId, t.epoch, now, t.generation,
      hash(t.token), hash(session), owner, now, t.generation,
    );
    if (!row) fail("MIXED_FENCED");
    let approvalUntil = Number.MAX_SAFE_INTEGER;
    if (row.policy_task) {
      if (Number(row.approval_grant) !== Number(row.grant_rev) || row.approval_generation !== t.generation) fail("MIXED_APPROVAL_STALE");
      if (row.approval_hash) {
        approvalUntil = Number(row.approval_until);
        if (!Number.isSafeInteger(approvalUntil) || approvalUntil <= now) fail("MIXED_APPROVAL_EXPIRED");
      }
      if (row.asset_id) {
        const stamp = this.db.prepare("SELECT v.sha256||':'||v.seq||':'||coalesce((SELECT max(id) FROM audit WHERE asset_id=a.id AND action IN ('trash','restore')),0) stamp FROM versions v JOIN assets a ON a.id=v.asset_id WHERE a.id=? AND v.id=? AND a.deleted_at IS NULL AND v.state='ACTIVE' AND v.mime<>'application/vnd.duli.protected'").get(String(row.asset_id), String(row.version_id));
        if (!stamp || stamp.stamp !== row.asset_stamp) fail("MIXED_POLICY_ASSET_CHANGED");
      }
    }
    const validUntilMs = Math.min(Number(row.deadline_ms), Number(row.lease_until), Number(row.heartbeat_until), approvalUntil);
    if (!Number.isSafeInteger(validUntilMs) || validUntilMs <= now) fail("MIXED_FENCED");
    return { generation: String(identity.generation), grantRevision: Number(row.grant_rev), now, validUntilMs };
  }

  private localStamp(item: MixedInputRequest["inputs"][number], owner: string): LocalStamp {
    const row = this.db.prepare(localStampQuery).get(item.localAssetId, item.localVersionId);
    return this.stampFromRow(row, item, owner);
  }
  private stampFromRow(row: Row | undefined, item: MixedInputRequest["inputs"][number], owner: string): LocalStamp {
    if (!row) fail("MIXED_LOCAL_INPUT_UNAVAILABLE");
    if (item.source.kind === "local") {
      if (row.mime === "application/vnd.duli.protected" || row.delivery_id || item.source.authorityId !== owner || item.source.assetId !== item.localAssetId || item.source.versionId !== item.localVersionId ||
          (item.source.classification === "ORDINARY_PUBLIC" && row.rights !== "public-distribution") ||
          (item.source.classification === "ORDINARY_PRIVATE" && (row.rights !== "private-use" || row.source_type !== "private")) ||
          row.sha256 !== item.contentHash || Number(row.size_bytes) !== item.contentLength) fail("MIXED_LOCAL_INPUT_MISMATCH");
    } else if (row.mime !== "application/vnd.duli.protected" || row.protected_state !== "ACTIVE" || row.delivery_id !== item.source.deliveryId || item.source.versionId !== item.localVersionId) {
      fail("MIXED_PROTECTED_INPUT_MISMATCH");
    }
    if (!row.reference_id) fail("MIXED_REFERENCE_MISSING");
    return {
      assetId: String(row.asset_id), versionId: String(row.version_id), referenceId: String(row.reference_id),
      versionSequence: Number(row.version_seq), storedHash: String(row.sha256),
      storedLength: Number(row.size_bytes), mime: String(row.mime),
      sourceType: String(row.source_type), sourceRef: String(row.source_ref),
      versionSourceRef: String(row.version_source_ref), rights: String(row.rights),
      protectedDelivery: row.delivery_id === null ? null : String(row.delivery_id),
      trashRestoreRevision: Number(row.trash_restore_revision),
    };
  }
  private validateLocals(snapshot: MixedInputSnapshot) {
    const current = snapshot.request.inputs.map((v) => this.localStamp(v, snapshot.ownerId));
    if (JSON.stringify(current) !== JSON.stringify(snapshot.local)) fail("MIXED_INPUT_CHANGED");
    const refs = this.db.prepare("SELECT reference_id FROM sched_mixed_refs WHERE task_id=? ORDER BY reference_id").all(snapshot.taskId).map((r) => String(r.reference_id));
    const actual = snapshot.request.inputs.map((v) => this.db.prepare("SELECT id FROM refs WHERE version_id=?").get(v.localVersionId)).map((v) => v && String(v.id)).sort();
    if (actual.some((v) => !v) || JSON.stringify(refs) !== JSON.stringify(actual)) fail("MIXED_REFERENCE_MISSING");
  }
  private async authorize(snapshot: Pick<MixedInputSnapshot, "ownerId" | "generation" | "taskId" | "request">, ticket?: Ticket) {
    const binding: MixedInputBinding = {
      phase: ticket ? "READ" : "CREATE",
      localAuthority: snapshot.ownerId, generation: snapshot.generation,
      taskId: snapshot.taskId, executionId: ticket?.executionId ?? null, epoch: ticket?.epoch ?? null,
    };
    const started = performance.now();
    let expires = Date.now() + 5000;
    for (const entry of snapshot.request.inputs) {
      if (entry.source.kind !== "account") continue;
      const r = await this.verifyAccount(structuredClone(entry.source), { ...binding });
      if (!r || !Number.isSafeInteger(r.validUntilMs) || !Number.isSafeInteger(r.authorizationUntilMs) ||
          (r.approvalUntilMs !== null && !Number.isSafeInteger(r.approvalUntilMs))) fail("MIXED_ACCOUNT_AUTH_EXPIRED");
      expires = Math.min(expires, r.validUntilMs, r.authorizationUntilMs, r.approvalUntilMs ?? Number.MAX_SAFE_INTEGER);
      if (expires <= Date.now()) fail("MIXED_ACCOUNT_AUTH_EXPIRED");
    }
    if (performance.now() - started >= 5000 || Date.now() >= expires) fail("MIXED_ACCOUNT_AUTH_EXPIRED");
    return expires;
  }

  /**
   * Called by the trusted local owner before enqueue. The returned hook must be
   * called in Scheduler.enqueue's own transaction, after the PENDING insert and
   * before QUEUED. It must also run on enqueue replay. No I/O happens after the
   * hook's account decision except through the supplied transaction.
   */
  async prepareForEnqueue(owner: string, taskId: string, value: MixedInputRequest): Promise<PreparedMixedInput> {
    this.requireOpen();
    uid.parse(owner);
    uid.parse(taskId);
    const parsed = request.parse(value);
    if (!parsed.inputs.some((v) => v.source.kind === "account") || !parsed.inputs.some((v) => v.source.kind === "local") || new Set(parsed.inputs.map((v) => v.localVersionId)).size !== parsed.inputs.length) fail("MIXED_INPUT_SET_INVALID");
    const initial = this.db.prepare("SELECT (SELECT v FROM meta WHERE k='owner') owner,(SELECT v FROM meta WHERE k='recoveryGeneration') generation").get();
    if (!initial || initial.owner !== owner || !uid.safeParse(initial.generation).success) fail("MIXED_FENCED");
    const generation = String(initial.generation);
    const started = performance.now();
    const expires = await this.authorize({ ownerId: owner, generation, taskId, request: parsed });
    return { beforeQueued: async ({ tx, gen, now }) => {
      const checkFresh = () => {
        this.requireOpen();
        if (Date.now() >= expires || performance.now() - started >= 5000 || gen !== generation) fail("MIXED_ACCOUNT_AUTH_EXPIRED");
      };
      checkFresh();
      const identity = await tx.identity();
      if (identity.authority !== owner || identity.generation !== generation) fail("MIXED_FENCED");
      const [schema] = await tx.query<{ schema_hash: string }>("SELECT schema_hash FROM sched_mixed_ledger WHERE singleton=1");
      if (schema?.schema_hash !== schemaHash) fail("MIXED_SCHEMA_MISMATCH");
      const [task] = await tx.query<{ owner_id: string; input_text: string; grant_rev: number; status: string; enabled: number; deadline_ms: number }>(
        "SELECT owner_id,input_text,grant_rev,status,enabled,deadline_ms FROM sched_tasks WHERE id=?", taskId);
      if (!task || task.owner_id !== owner || task.input_text !== mixedInputMarker(taskId) || !task.enabled || !["PENDING", "QUEUED", "RUNNING"].includes(task.status) || Number(task.deadline_ms) <= now) fail("MIXED_FENCED");
      const grantRevision = Number(task.grant_rev);
      if (parsed.inputs.some((v) => v.source.kind === "local" && v.source.authorizationRevision !== grantRevision)) fail("MIXED_LOCAL_AUTH_STALE");
      const old = await tx.query<Row>("SELECT task_id,owner_id,generation,grant_rev,commitment,sealed FROM sched_mixed_intents WHERE task_id=? OR request_id=?", taskId, parsed.requestId);
      if (old.length) {
        if (old.length !== 1 || old[0].task_id !== taskId) fail("MIXED_INTENT_CONFLICT");
        const opened = this.openRow(old[0], owner, taskId, generation, grantRevision);
        if (JSON.stringify(opened.snapshot.request) !== JSON.stringify(parsed)) fail("MIXED_INTENT_CONFLICT");
        const current: LocalStamp[] = [];
        const actual: string[] = [];
        for (const item of parsed.inputs) {
          const [row] = await tx.query<Row>(localStampQuery, item.localAssetId, item.localVersionId);
          current.push(this.stampFromRow(row, item, owner));
          const [ref] = await tx.query<{ id: string }>("SELECT id FROM refs WHERE version_id=?", item.localVersionId);
          if (!ref) fail("MIXED_REFERENCE_MISSING");
          actual.push(ref.id);
        }
        if (JSON.stringify(current) !== JSON.stringify(opened.snapshot.local)) fail("MIXED_INPUT_CHANGED");
        const refs = await tx.query<{ reference_id: string }>("SELECT reference_id FROM sched_mixed_refs WHERE task_id=? ORDER BY reference_id", taskId);
        if (JSON.stringify(refs.map((v) => v.reference_id)) !== JSON.stringify(actual.sort())) fail("MIXED_REFERENCE_MISSING");
        checkFresh();
        return;
      }
      if (task.status !== "PENDING") fail("MIXED_INTENT_REQUIRED");
      for (const item of parsed.inputs)
        await tx.query("INSERT OR IGNORE INTO refs(id,version_id) VALUES(?,?)", randomUUID(), item.localVersionId);
      const local: LocalStamp[] = [];
      for (const item of parsed.inputs) {
        const [row] = await tx.query<Row>(localStampQuery, item.localAssetId, item.localVersionId);
        local.push(this.stampFromRow(row, item, owner));
      }
      const snapshot: MixedInputSnapshot = { schema: 1, ownerId: owner, generation, grantRevision, taskId, request: parsed, local };
      const sealed = this.seal(snapshot);
      await tx.query("INSERT INTO sched_mixed_intents VALUES(?,?,?,?,?,?,?,?)", taskId, owner, parsed.requestId, generation, grantRevision, sealed.commitment, sealed.sealed, now);
      for (const stamp of local)
        await tx.query("INSERT INTO sched_mixed_refs VALUES(?,?)", taskId, stamp.referenceId);
      checkFresh();
    } };
  }

  /**
   * Broker-only gate. Invoke before and after each bounded read. At receipt the
   * broker must convert the returned wall-clock deadline to a local monotonic
   * deadline, bounded by its own five-second request-start timer. Expiry or a
   * clock anomaly stops reading; an earlier successful check is not renewable.
   */
  async checkWithDeadline(owner: string, session: string, ticket: Ticket): Promise<{ snapshot: MixedInputSnapshot; validUntilMs: number }> {
    this.requireOpen();
    const first = sqlTransaction(this.db, () => {
      const g = this.guard(owner, session, ticket);
      const opened = this.open(owner, ticket, g);
      this.validateLocals(opened.snapshot);
      return opened;
    });
    const expires = await this.authorize(first.snapshot, ticket);
    return sqlTransaction(this.db, () => {
      const g = this.guard(owner, session, ticket);
      const validUntilMs = Math.min(expires, g.validUntilMs);
      if (Date.now() >= validUntilMs) fail("MIXED_ACCOUNT_AUTH_EXPIRED");
      const opened = this.open(owner, ticket, g);
      if (!same(first.commitment, opened.commitment)) fail("MIXED_SNAPSHOT_CHANGED");
      this.validateLocals(opened.snapshot);
      if (Date.now() >= validUntilMs) fail("MIXED_ACCOUNT_AUTH_EXPIRED");
      return { snapshot: opened.snapshot, validUntilMs };
    });
  }

  /** Compatibility helper; consumers performing reads must use checkWithDeadline. */
  async check(owner: string, session: string, ticket: Ticket): Promise<MixedInputSnapshot> {
    return (await this.checkWithDeadline(owner, session, ticket)).snapshot;
  }
}
