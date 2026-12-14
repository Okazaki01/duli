import { createHash, randomUUID } from "node:crypto";
import type { Tx } from "./stores";
import type { Ticket } from "./engine";
import type { ConsistencyContext } from "./consistency";
export type RecoveryTask = {
  id: string;
  owner_id: string;
  cap: string;
  input_text: string;
  epoch: number | string;
  grant_rev: number | string;
  status: string;
  enabled: number;
  revision: number | string;
  current_id: string | null;
  deadline_ms: number | string;
};
export type CheckpointPayload =
  | { stage: "input-boundary" }
  | { stage: "summarizing"; offset: number; characters: number; bytes: number }
  | { stage: "computed"; result: string };
type CP = {
  id: string;
  owner_id: string;
  task_id: string;
  execution_id: string | null;
  epoch: number;
  request_id: string;
  seq: number;
  schema_version: number;
  plan_version: string;
  generation: string;
  grant_rev: number;
  token_hash: string;
  manifest: string;
  payload: string | null;
  digest: string;
  state: string;
  created_ms: number;
  expires_ms: number;
};
type Run = <R>(f: (c: ConsistencyContext) => Promise<R>) => Promise<R>;
type Hooks = {
  owner: (s: string) => void;
  task: (
    c: ConsistencyContext,
    owner: string,
    id: string,
  ) => Promise<RecoveryTask>;
  guard: (c: ConsistencyContext, s: string, k: Ticket) => Promise<RecoveryTask>;
  manifest: (c: ConsistencyContext, t: RecoveryTask) => Promise<string>;
  policy: (
    c: ConsistencyContext,
    t: RecoveryTask,
    skipBudget: boolean,
  ) => Promise<void>;
  effect: (
    c: ConsistencyContext,
    t: RecoveryTask,
  ) => Promise<{ skipExternal: boolean }>;
  event: (c: ConsistencyContext, id: string, kind: string) => Promise<void>;
  resource?: (owner: string, asset: string, version: string) => Promise<void>;
};
const H = (s: string) => createHash("sha256").update(s).digest("hex");
function fail(s: string): never {
  throw Error(s);
}
function id(s: string) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s))
    fail("INVALID_ID");
}
function digest(p: CP) {
  return H(
    JSON.stringify([
      p.id,
      p.owner_id,
      p.task_id,
      p.execution_id,
      Number(p.epoch),
      p.request_id,
      Number(p.seq),
      Number(p.schema_version),
      p.plan_version,
      p.generation,
      Number(p.grant_rev),
      p.token_hash,
      p.manifest,
      p.payload,
      Number(p.created_ms),
      Number(p.expires_ms),
    ]),
  );
}
function payload(t: RecoveryTask, value: unknown): CheckpointPayload {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("INVALID_CHECKPOINT_PAYLOAD");
  const p = value as Record<string, unknown>;
  if (p.stage === "input-boundary" && Object.keys(p).length === 1)
    return { stage: "input-boundary" };
  if (p.stage === "computed" && Object.keys(p).length === 2) {
    const input =
      t.cap === "verify"
        ? t.input_text
        : JSON.stringify({
            characters: [...t.input_text].length,
            bytes: Buffer.byteLength(t.input_text),
          });
    if (p.result !== H(input)) fail("INVALID_COMPUTED_RESULT");
    return { stage: "computed", result: String(p.result) };
  }
  if (
    p.stage === "summarizing" &&
    t.cap === "summarize" &&
    Object.keys(p).length === 4 &&
    Number.isSafeInteger(p.offset) &&
    Number(p.offset) >= 0 &&
    Number(p.offset) <= t.input_text.length
  ) {
    const n = Number(p.offset);
    if (
      n > 0 &&
      n < t.input_text.length &&
      /[\uD800-\uDBFF]/.test(t.input_text[n - 1]) &&
      /[\uDC00-\uDFFF]/.test(t.input_text[n])
    )
      fail("UNSAFE_CHARACTER_BOUNDARY");
    const prefix = t.input_text.slice(0, n);
    if (
      p.characters !== [...prefix].length ||
      p.bytes !== Buffer.byteLength(prefix)
    )
      fail("INVALID_CHECKPOINT_COUNTERS");
    return {
      stage: "summarizing",
      offset: n,
      characters: Number(p.characters),
      bytes: Number(p.bytes),
    };
  }
  return fail("INVALID_CHECKPOINT_PAYLOAD");
}
export class CheckpointManager {
  constructor(
    private run: Run,
    private h: Hooks,
    private mode: "local" | "cloud",
  ) {}
  private async task(c: ConsistencyContext, owner: string, task: string) {
    this.h.owner(owner);
    id(task);
    await c.tx.scope(owner);
    if (!(await c.tx.checkpoints())) fail("CHECKPOINT_MIGRATION_REQUIRED");
    return this.h.task(c, owner, task);
  }
  private async get(c: ConsistencyContext, owner: string, cp: string) {
    id(cp);
    await c.tx.scope(owner);
    const [p] = await c.tx.query<CP>(
      "SELECT * FROM sched_checkpoints WHERE owner_id=? AND id=?",
      owner,
      cp,
    );
    if (!p) fail("NOT_FOUND");
    return p;
  }
  private async source(c: ConsistencyContext, t: RecoveryTask, pin = false) {
    const [p] = await c.tx.query<{
      asset_id: string | null;
      version_id: string;
      asset_stamp: string;
    }>(
      "SELECT asset_id,version_id,asset_stamp FROM sched_policies WHERE task_id=?",
      t.id,
    );
    if (p?.asset_id) {
      const stamp = pin
        ? await c.tx.retainAsset(p.asset_id, p.version_id)
        : await c.tx.assetStamp(p.asset_id, p.version_id);
      if (stamp !== p.asset_stamp) fail("ASSET_CHANGED");
      return p;
    }
    return null;
  }
  private async probe(owner: string, task: string) {
    const r = await this.run(async (c) => {
      const t = await this.task(c, owner, task);
      if (!t.enabled) fail("NOT_FOUND");
      return this.source(c, t);
    });
    if (r && this.h.resource)
      try {
        await this.h.resource(owner, r.asset_id!, r.version_id);
      } catch {
        fail("RECOVERY_RESOURCE_UNAVAILABLE");
      }
  }
  private async probeTicket(s: string, k: Ticket) {
    const r = await this.run(async (c) => {
      const t = await this.h.guard(c, s, k);
      const p = await this.source(c, t);
      return p ? { ...p, owner: t.owner_id } : null;
    });
    if (r && this.h.resource)
      try {
        await this.h.resource(r.owner, r.asset_id!, r.version_id);
      } catch {
        fail("RECOVERY_RESOURCE_UNAVAILABLE");
      }
  }
  private async check(c: ConsistencyContext, t: RecoveryTask, p: CP) {
    if (p.task_id !== t.id || p.owner_id !== t.owner_id)
      fail("CHECKPOINT_TASK_MISMATCH");
    if (p.state !== "ACTIVE" || Number(p.expires_ms) <= c.now)
      fail("CHECKPOINT_EXPIRED");
    if (p.payload === null || digest(p) !== p.digest)
      fail("CHECKPOINT_CORRUPT");
    if (Number(p.schema_version) !== 1 || p.plan_version !== t.cap + ":v2")
      fail("CHECKPOINT_INCOMPATIBLE");
    if (
      p.generation !== c.gen ||
      Number(p.grant_rev) !== Number(t.grant_rev) ||
      !t.enabled
    )
      fail("CHECKPOINT_AUTHORIZATION_CHANGED");
    if (
      p.manifest !==
      (await this.h.manifest(c, { ...t, epoch: Number(p.epoch) }))
    )
      fail("CHECKPOINT_CONTEXT_CHANGED");
    if (p.execution_id) {
      const [x] = await c.tx.query<{
        token_hash: string;
        epoch: number;
        task_id: string;
      }>(
        "SELECT token_hash,epoch,task_id FROM sched_executions WHERE id=?",
        p.execution_id,
      );
      if (
        !x ||
        x.task_id !== t.id ||
        Number(x.epoch) !== Number(p.epoch) ||
        x.token_hash !== p.token_hash
      )
        fail("CHECKPOINT_EXECUTION_CHANGED");
    }
    const restored = payload(t, JSON.parse(p.payload));
    const effects = await this.h.effect(c, t);
    await this.h.policy(c, t, effects.skipExternal);
    await this.source(c, t);
    return {
      checkpointId: p.id,
      version: Number(p.seq),
      payload: restored,
      skipExternal: effects.skipExternal,
    };
  }
  private async store(
    c: ConsistencyContext,
    t: RecoveryTask,
    execution: string | null,
    token: string,
    request: string,
    value: CheckpointPayload,
    ttl: number,
    preCommit?: () => Promise<void>,
  ) {
    id(request);
    if (!Number.isSafeInteger(ttl) || ttl < 100 || ttl > 7 * 86400000)
      fail("INVALID_CHECKPOINT_TTL");
    const canonical = JSON.stringify(payload(t, value)),
      manifest = await this.h.manifest(c, t);
    const [old] = await c.tx.query<CP>(
      "SELECT * FROM sched_checkpoints WHERE task_id=? AND request_id=?",
      t.id,
      request,
    );
    if (old) {
      if (
        old.execution_id !== execution ||
        old.payload !== canonical ||
        old.manifest !== manifest
      )
        fail("IDEMPOTENCY_CONFLICT");
      if (digest(old) !== old.digest) fail("CHECKPOINT_CORRUPT");
      return { checkpointId: old.id, version: Number(old.seq) };
    }
    const [{ n }] = await c.tx.query<{ n: number }>(
      "SELECT count(*) n FROM sched_checkpoints WHERE task_id=?",
      t.id,
    );
    if (Number(n) >= 256) fail("CHECKPOINT_QUOTA");
    const resource = await this.source(c, t, true),
      [{ seq }] = await c.tx.query<{ seq: number }>(
        "SELECT coalesce(max(seq),0)+1 seq FROM sched_checkpoints WHERE task_id=?",
        t.id,
      );
    if (preCommit) await preCommit();
    c.now = await c.tx.clock();
    const p: CP = {
      id: randomUUID(),
      owner_id: t.owner_id,
      task_id: t.id,
      execution_id: execution,
      epoch: Number(t.epoch),
      request_id: request,
      seq: Number(seq),
      schema_version: 1,
      plan_version: t.cap + ":v2",
      generation: c.gen,
      grant_rev: Number(t.grant_rev),
      token_hash: token,
      manifest,
      payload: canonical,
      digest: "",
      state: "ACTIVE",
      created_ms: c.now,
      expires_ms: Math.min(c.now + ttl, Number(t.deadline_ms)),
    };
    p.digest = digest(p);
    await c.tx.query(
      "INSERT INTO sched_checkpoints VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      p.id,
      p.owner_id,
      p.task_id,
      p.execution_id,
      p.epoch,
      p.request_id,
      p.seq,
      1,
      p.plan_version,
      p.generation,
      p.grant_rev,
      p.token_hash,
      p.manifest,
      p.payload,
      p.digest,
      p.state,
      p.created_ms,
      p.expires_ms,
    );
    if (resource)
      await c.tx.query(
        "INSERT INTO sched_checkpoint_pins(checkpoint_id,owner_id,asset_id,version_id,stamp) VALUES(?,?,?,?,?)",
        p.id,
        t.owner_id,
        resource.asset_id,
        resource.version_id,
        resource.asset_stamp,
      );
    await c.tx.query(
      "INSERT INTO sched_checkpoint_heads VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET checkpoint_id=excluded.checkpoint_id",
      t.id,
      p.id,
    );
    await this.h.event(c, t.id, "CHECKPOINT_STORED");
    return { checkpointId: p.id, version: p.seq };
  }
  async write(
    s: string,
    k: Ticket,
    request: string,
    value: CheckpointPayload,
    ttl = 86400000,
  ) {
    return this.run(async (c) => {
      if (!(await c.tx.checkpoints())) fail("CHECKPOINT_MIGRATION_REQUIRED");
      const t = await this.h.guard(c, s, k);
      const effect = await this.h.effect(c, t);
      await this.h.policy(c, t, effect.skipExternal);
      return this.store(
        c,
        t,
        k.executionId,
        H(k.token),
        request,
        value,
        ttl,
        async () => {
          await this.h.guard(c, s, k);
          await this.h.policy(c, t, effect.skipExternal);
        },
      );
    });
  }
  async boundary(c: ConsistencyContext, t: RecoveryTask) {
    if (!(await c.tx.checkpoints())) return;
    if (
      (
        await c.tx.query(
          "SELECT checkpoint_id FROM sched_checkpoint_heads WHERE task_id=?",
          t.id,
        )
      ).length
    )
      return;
    const [x] = await c.tx.query<{ id: string; token_hash: string }>(
      "SELECT id,token_hash FROM sched_executions WHERE task_id=? AND epoch=?",
      t.id,
      Number(t.epoch),
    );
    try {
      return await this.store(
        c,
        t,
        x?.id ?? null,
        x?.token_hash ?? "",
        randomUUID(),
        { stage: "input-boundary" },
        86400000,
      );
    } catch (e) {
      if (
        e instanceof Error &&
        ["ASSET_CHANGED", "CHECKPOINT_QUOTA"].includes(e.message)
      ) {
        await this.h.event(c, t.id, "CHECKPOINT_SOURCE_UNAVAILABLE");
        return;
      }
      throw e;
    }
  }
  list(owner: string, task: string) {
    return this.run(async (c) => {
      const t = await this.task(c, owner, task);
      if (!t.enabled) fail("NOT_FOUND");
      await this.source(c, t);
      return c.tx.query(
        "SELECT id,seq,schema_version,plan_version,state,created_ms,expires_ms,digest,execution_id,epoch FROM sched_checkpoints WHERE task_id=? ORDER BY seq DESC",
        task,
      );
    });
  }
  async read(owner: string, cp: string) {
    const task = await this.run(
      async (c) => (await this.get(c, owner, cp)).task_id,
    );
    await this.probe(owner, task);
    return this.run(async (c) => {
      this.h.owner(owner);
      const p = await this.get(c, owner, cp);
      const t = await this.task(c, owner, p.task_id);
      const v = await this.check(c, t, p);
      return {
        ...v,
        digest: p.digest,
        state: p.state,
        expires: Number(p.expires_ms),
      };
    });
  }
  async selected(c: ConsistencyContext, t: RecoveryTask, execution?: string) {
    const [r] = await c.tx.query<{
      id: string;
      checkpoint_id: string;
      generation: string;
    }>(
      "SELECT id,checkpoint_id,generation FROM sched_recoveries WHERE task_id=? AND to_epoch=? AND status IN('QUEUED','CLAIMED')",
      t.id,
      Number(t.epoch),
    );
    if (!r) return null;
    if (r.generation !== c.gen) fail("STALE_RECOVERY");
    const p = await this.get(c, t.owner_id, r.checkpoint_id);
    if (Number(p.epoch) + 1 !== Number(t.epoch))
      fail("CHECKPOINT_EXECUTION_CHANGED");
    const v = await this.check(c, t, p);
    if (execution) {
      const [head] = await c.tx.query<{ epoch: number; execution_id: string }>(
        "SELECT p.epoch,p.execution_id FROM sched_checkpoint_heads h JOIN sched_checkpoints p ON p.id=h.checkpoint_id WHERE h.task_id=?",
        t.id,
      );
      if (
        !head ||
        Number(head.epoch) !== Number(t.epoch) ||
        head.execution_id !== execution
      ) {
        const [x] = await c.tx.query<{ token_hash: string }>(
          "SELECT token_hash FROM sched_executions WHERE id=?",
          execution,
        );
        await this.store(
          c,
          t,
          execution,
          x.token_hash,
          randomUUID(),
          v.payload,
          Math.max(100, Number(p.expires_ms) - c.now),
        );
      }
    }
    if (execution)
      await c.tx.query(
        "UPDATE sched_recoveries SET status='CLAIMED',execution_id=? WHERE id=? AND status='QUEUED'",
        execution,
        r.id,
      );
    return v;
  }
  async load(s: string, k: Ticket) {
    await this.probeTicket(s, k);
    return this.run(async (c) => {
      const t = await this.h.guard(c, s, k);
      return this.selected(c, t, k.executionId);
    });
  }
  async resume(
    owner: string,
    task: string,
    cp: string,
    revision: number,
    request: string,
  ) {
    id(request);
    await this.probe(owner, task);
    return this.run(async (c) => {
      const t = await this.task(c, owner, task),
        p = await this.get(c, owner, cp);
      const hash = H(JSON.stringify([task, cp, revision]));
      const [old] = await c.tx.query<{
        request_hash: string;
        task_id: string;
        checkpoint_id: string;
        status: string;
      }>(
        "SELECT * FROM sched_recoveries WHERE id=? AND owner_id=?",
        request,
        owner,
      );
      if (old) {
        if (old.request_hash !== hash) fail("IDEMPOTENCY_CONFLICT");
        if (old.status === "REJECTED") fail("STALE_RECOVERY");
        await this.check(c, t, p);
        return { status: t.status, checkpointId: cp };
      }
      if (
        t.status !== "PAUSED" ||
        Number(t.revision) !== revision ||
        p.task_id !== task ||
        Number(p.epoch) !== Number(t.epoch)
      )
        fail("STALE_RESUME");
      if (
        (
          await c.tx.query(
            "SELECT id FROM sched_executions WHERE task_id=? AND status='ACTIVE'",
            task,
          )
        ).length ||
        t.current_id
      )
        fail("EXECUTION_NOT_RELEASED");
      await this.check(c, t, p);
      await c.tx.query(
        "INSERT INTO sched_recoveries VALUES(?,?,?,?,?,?,?,?, 'QUEUED',NULL,@now)",
        request,
        owner,
        task,
        cp,
        Number(t.epoch),
        Number(t.epoch) + 1,
        hash,
        c.gen,
      );
      await c.tx.query(
        "UPDATE sched_tasks SET status='QUEUED' WHERE id=?",
        task,
      );
      await this.h.event(c, task, "TASK_RESUMED");
      await this.h.event(c, task, "TASK_QUEUED");
      return { status: "QUEUED", checkpointId: cp };
    });
  }
  initiate(owner: string, task: string, revision: number, request: string) {
    id(request);
    return this.run(async (c) => {
      const t = await this.task(c, owner, task);
      if (t.status !== "RUNNING" || Number(t.revision) !== revision)
        fail("STALE_RECOVERY");
      const [x] = await c.tx.query<{
        lease_until: number;
        heartbeat_until: number;
        enabled: number;
        status: string;
      }>(
        "SELECT x.lease_until,w.heartbeat_until,w.enabled,x.status FROM sched_executions x JOIN sched_workers w ON w.id=x.worker_id WHERE x.id=?",
        t.current_id ?? "",
      );
      if (
        x?.status === "ACTIVE" &&
        Number(x.lease_until) > c.now &&
        Number(x.heartbeat_until) > c.now &&
        x.enabled
      )
        fail("EXECUTION_STILL_VALID");
      await this.freeze(c, t, request);
      return { status: "PAUSING" };
    });
  }
  async freeze(c: ConsistencyContext, t: RecoveryTask, request: string) {
    if (!["RUNNING", "PAUSING"].includes(t.status)) fail("ILLEGAL_TRANSITION");
    await c.tx.query(
      "UPDATE sched_executions SET status='FENCED',ended_ms=@now WHERE id=? AND status='ACTIVE'",
      t.current_id,
    );
    await c.tx.query(
      "UPDATE sched_tasks SET status='PAUSING' WHERE id=?",
      t.id,
    );
    await c.tx.query(
      "UPDATE sched_effects SET state='UNKNOWN' WHERE task_id=? AND state IN('DISPATCHING','SENT')",
      t.id,
    );
    await c.tx.query(
      "INSERT INTO sched_controls(task_id,execution_id,epoch,request_id,kind,requested_ms,cleanup_due,grant_rev,generation) VALUES(?,?,?,?,'recovery',@now,@now+5000,?,?) ON CONFLICT(task_id) DO UPDATE SET execution_id=excluded.execution_id,epoch=excluded.epoch,request_id=excluded.request_id,kind='recovery',requested_ms=excluded.requested_ms,cleanup_due=excluded.cleanup_due,grant_rev=excluded.grant_rev,generation=excluded.generation,notice_ms=NULL,timeout_ms=NULL,cleanup_ms=NULL,evidence=NULL",
      t.id,
      t.current_id,
      Number(t.epoch),
      request,
      Number(t.grant_rev),
      c.gen,
    );
    await this.h.event(c, t.id, "RECOVERY_STOP_REQUIRED");
  }
  bindHost(
    owner: string,
    task: string,
    execution: string,
    epoch: number,
    host: string,
    boot: string,
    birth: string,
  ) {
    return this.run(async (c) => {
      const t = await this.task(c, owner, task);
      if (
        t.current_id !== execution ||
        Number(t.epoch) !== epoch ||
        !["RUNNING", "PAUSING", "CANCELLING"].includes(t.status) ||
        ![host, boot].every((v) => /^[a-f0-9]{64}$/.test(v))
      )
        fail("HOST_BINDING_INVALID");
      await c.tx.query(
        "INSERT INTO sched_runtime_hosts VALUES(?,?,?,?,?) ON CONFLICT(execution_id) DO NOTHING",
        execution,
        owner,
        host,
        boot,
        birth,
      );
      const [h] = await c.tx.query<{ host_id: string; boot_id: string }>(
        "SELECT host_id,boot_id FROM sched_runtime_hosts WHERE execution_id=?",
        execution,
      );
      if (!/^\d+$/.test(birth) || h.host_id !== host || h.boot_id !== boot)
        fail("HOST_BINDING_CONFLICT");
    });
  }
  runtime(owner: string, task: string) {
    return this.run(async (c) => {
      const t = await this.task(c, owner, task);
      if (
        !["RUNNING", "PAUSING", "CANCELLING"].includes(t.status) ||
        !t.current_id
      )
        fail("ILLEGAL_TRANSITION");
      return (
        (
          await c.tx.query(
            "SELECT r.*,h.host_id,h.boot_id,h.process_birth FROM sched_runtime r JOIN sched_runtime_hosts h ON h.execution_id=r.execution_id WHERE r.execution_id=?",
            t.current_id,
          )
        )[0] ?? null
      );
    });
  }
  afterNativeStop(
    owner: string,
    task: string,
    host: string,
    boot: string,
    proof: string,
  ) {
    return this.run(async (c) => {
      if (this.mode !== "local" || proof.length > 8192)
        fail("NATIVE_STOP_PROOF_INVALID");
      const t = await this.task(c, owner, task);
      if (!["PAUSING", "CANCELLING"].includes(t.status))
        fail("ILLEGAL_TRANSITION");
      const [r] = await c.tx.query<{
        pid: number;
        process_birth: string;
        host_id: string;
        boot_id: string;
        container_id: string | null;
        container_name: string | null;
      }>(
        "SELECT r.*,h.host_id,h.boot_id,h.process_birth FROM sched_runtime r JOIN sched_runtime_hosts h ON h.execution_id=r.execution_id WHERE r.execution_id=?",
        t.current_id,
      );
      const p = JSON.parse(proof);
      if (
        !r ||
        r.host_id !== host ||
        r.boot_id !== boot ||
        p.process?.status !== "stopped" ||
        Number(p.process.pid) !== Number(r.pid) ||
        p.process.expectedBirth !== r.process_birth ||
        ![
          "native-process-absent",
          "pid-reused-left-alone",
          "native-exit-observed",
          "native-termination",
        ].includes(p.process.action)
      )
        fail("NATIVE_STOP_PROOF_INVALID");
      if (
        r.container_name &&
        (!r.container_id ||
          !p.containers?.some(
            (v: {
              before?: { expectedFullId?: string };
              after?: { running?: boolean };
            }) =>
              v.before?.expectedFullId === r.container_id &&
              v.after?.running === false,
          ))
      )
        fail("CONTAINER_STOP_PROOF_REQUIRED");
      const [u] = await c.tx.query<{ kind: string }>(
        "SELECT kind FROM sched_controls WHERE task_id=?",
        task,
      );
      const status =
        t.status === "CANCELLING"
          ? u.kind === "deadline"
            ? "EXPIRED"
            : "CANCELLED"
          : !t.enabled
            ? "CANCELLED"
            : Number(t.deadline_ms) <= c.now
              ? "EXPIRED"
              : "PAUSED";
      await c.tx.query(
        "UPDATE sched_executions SET status='FENCED',ended_ms=@now WHERE id=? AND status='ACTIVE'",
        t.current_id,
      );
      if (status === "PAUSED") await this.boundary(c, t);
      await c.tx.query(
        "UPDATE sched_controls SET cleanup_ms=@now,evidence=? WHERE task_id=?",
        proof,
        task,
      );
      await c.tx.query(
        "UPDATE sched_tasks SET status=?,current_id=NULL WHERE id=?",
        status,
        task,
      );
      await c.tx.query(
        "UPDATE sched_workers SET enabled=0,session_hash=NULL,session_gen=NULL,enrol_hash=NULL,auth_rev=auth_rev+1,heartbeat_until=0 WHERE id=(SELECT worker_id FROM sched_executions WHERE id=?) AND session_hash=(SELECT session_hash FROM sched_executions WHERE id=?)",
        t.current_id,
        t.current_id,
      );
      await this.h.event(c, task, "NATIVE_STOP_CONFIRMED");
      await this.h.event(c, task, "TASK_" + status);
      return { status };
    });
  }
  afterBoot(
    owner: string,
    task: string,
    host: string,
    before: string,
    after: string,
  ) {
    return this.run(async (c) => {
      if (
        this.mode !== "local" ||
        before === after ||
        ![host, before, after].every((v) => /^[a-f0-9]{64}$/.test(v))
      )
        fail("BOOT_PROOF_INVALID");
      const t = await this.task(c, owner, task);
      if (
        !["RUNNING", "PAUSING", "CANCELLING"].includes(t.status) ||
        !t.current_id
      )
        fail("ILLEGAL_TRANSITION");
      const [h] = await c.tx.query<{ host_id: string; boot_id: string }>(
        "SELECT * FROM sched_runtime_hosts WHERE execution_id=?",
        t.current_id,
      );
      if (!h || h.host_id !== host || h.boot_id !== before)
        fail("BOOT_PROOF_INVALID");
      if (
        (
          await c.tx.query(
            "SELECT execution_id FROM sched_runtime WHERE execution_id=? AND container_name IS NOT NULL",
            t.current_id,
          )
        ).length
      )
        fail("CONTAINER_STOP_PROOF_REQUIRED");
      const [u] = await c.tx.query<{ kind: string }>(
        "SELECT kind FROM sched_controls WHERE task_id=?",
        task,
      );
      if (t.status === "RUNNING") await this.freeze(c, t, randomUUID());
      await c.tx.query(
        "UPDATE sched_executions SET status='FENCED',ended_ms=@now WHERE id=? AND status='ACTIVE'",
        t.current_id,
      );
      const terminal =
        t.status === "CANCELLING"
          ? u?.kind === "deadline"
            ? "EXPIRED"
            : "CANCELLED"
          : !t.enabled
            ? "CANCELLED"
            : Number(t.deadline_ms) <= c.now
              ? "EXPIRED"
              : "PAUSED";
      if (terminal === "PAUSED") await this.boundary(c, t);
      await c.tx.query(
        "UPDATE sched_controls SET cleanup_ms=@now,evidence=? WHERE task_id=?",
        JSON.stringify({
          type: "verified-local-OS-restart",
          host,
          before,
          after,
        }),
        task,
      );
      await c.tx.query(
        "UPDATE sched_tasks SET status=?,current_id=NULL WHERE id=?",
        terminal,
        task,
      );
      await c.tx.query(
        "UPDATE sched_workers SET enabled=0,session_hash=NULL,session_gen=NULL,enrol_hash=NULL,auth_rev=auth_rev+1,heartbeat_until=0 WHERE id=(SELECT worker_id FROM sched_executions WHERE id=?) AND session_hash=(SELECT session_hash FROM sched_executions WHERE id=?)",
        t.current_id,
        t.current_id,
      );
      await this.h.event(c, task, "BOOT_STOP_CONFIRMED");
      await this.h.event(c, task, "TASK_" + terminal);
      return { status: terminal };
    });
  }
  clean(owner: string, limit = 32) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 256)
      fail("INVALID_LIMIT");
    return this.run(async (c) => {
      this.h.owner(owner);
      await c.tx.scope(owner);
      const expired = await c.tx.query(
        "UPDATE sched_checkpoints SET state='EXPIRED' WHERE id IN(SELECT id FROM sched_checkpoints WHERE owner_id=? AND state='ACTIVE' AND expires_ms<=@now ORDER BY expires_ms LIMIT ?) RETURNING id",
        owner,
        limit,
      );
      const rows = await c.tx.query<CP>(
        "SELECT p.* FROM sched_checkpoints p JOIN sched_tasks t ON t.id=p.task_id WHERE p.owner_id=? AND p.state<>'PURGED' AND p.expires_ms<=@now AND t.status IN('SUCCEEDED','CANCELLED','FAILED','EXPIRED') AND NOT EXISTS(SELECT 1 FROM sched_effects e WHERE e.task_id=t.id AND e.state IN('DISPATCHING','SENT','UNKNOWN')) AND NOT EXISTS(SELECT 1 FROM sched_artifacts a LEFT JOIN sched_archives r ON r.artifact_id=a.id WHERE a.task_id=t.id AND r.artifact_id IS NULL) ORDER BY p.expires_ms LIMIT ?",
        owner,
        limit,
      );
      for (const p of rows) {
        await c.tx.query(
          "UPDATE sched_checkpoints SET state='PURGED',payload=NULL WHERE id=?",
          p.id,
        );
        await c.tx.query(
          "UPDATE sched_checkpoint_pins SET released_ms=@now WHERE checkpoint_id=? AND released_ms IS NULL",
          p.id,
        );
        await this.h.event(c, p.task_id, "CHECKPOINT_PURGED");
      }
      return { expired: expired.length, purged: rows.length };
    });
  }
}
