import { EventBus } from "./event-bus";
import { ObservabilityQueries } from "./observability";
import { TaskCenterQueries } from "./task-center";
import { TaskSecurity, type ToolResource } from "./security";
import { CheckpointManager, type RecoveryTask } from "./checkpoint";
import { appendOutbox, createCandidate, TaskConsistency } from "./consistency";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Store, Tx } from "./stores";
export const capabilities = ["verify", "summarize"] as const;
type Capability = (typeof capabilities)[number];
export type Ticket = {
  authority: string;
  mode: "local" | "cloud";
  generation: string;
  taskId: string;
  executionId: string;
  workerId: string;
  epoch: number;
  token: string;
  capability: Capability;
  input: string;
};
export type Options = {
  authority: string;
  mode: "local" | "cloud";
  leaseMs?: number;
  heartbeatMs?: number;
  maxAttempts?: number;
  maxConcurrent?: number;
  toolRead?: (
    resource: ToolResource,
    owner: string,
  ) => Promise<{ bytes: Uint8Array; mediaType: string }>;
  fileRoot?: (path: string) => Promise<{ path: string; identity: string }>;
  resourceCheck?: (
    owner: string,
    asset: string,
    version: string,
  ) => Promise<void>;
};
type W = {
  id: string;
  owner_id: string;
  caps: string;
  auth_rev: string | number;
  enabled: number;
  enrol_hash: string | null;
  enrol_until: number | string;
  enrol_gen: string | null;
  session_hash: string | null;
  session_gen: string | null;
  heartbeat_until: string | number;
};
type T = {
  id: string;
  owner_id: string;
  cap: Capability;
  input_text: string;
  epoch: number | string;
  attempt: number;
  grant_rev: number | string;
  revision: number | string;
  status: string;
  current_id: string;
  result_hash: string | null;
  deadline_ms: number | string;
  enabled: number;
};
type Exec = {
  id: string;
  worker_id: string;
  token_hash: string;
  session_hash: string;
  epoch: number | string;
  generation: string;
  status: string;
};
const H = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(32).toString("hex");
function fail(code: string): never {
  throw new Error(code);
}
function uuid(v: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v))
    fail("INVALID_ID");
}
function hashSecret(v: string) {
  if (typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))
    fail("INVALID_CREDENTIAL");
  return H(v);
}
function bound(v: number, min: number, max: number) {
  if (!Number.isSafeInteger(v) || v < min || v > max) fail("INVALID_LIMIT");
  return v;
}
type Context = { tx: Tx; gen: string; now: number };
type Policy = {
  witness_id: string;
  business_root: string | null;
  provider: string | null;
  approval_grant: number | string;
  approval_generation: string;
  asset_id: string | null;
  version_id: string | null;
  asset_stamp: string;
  approval_hash: string;
  approval_until: number | string;
  budget: number | string;
  revision: number | string;
};
type Control = {
  kind: string;
  request_id: string;
  execution_id: string | null;
  epoch: number | string;
  grant_rev: number | string;
  generation: string;
  checkpoint: string | null;
  checkpoint_hash: string | null;
  cleanup_ms: number | null;
  cleanup_due: number;
  notice_ms: number | null;
};
type Effect = {
  effect_key: string;
  state: string;
  task_id: string;
  receipt: string | null;
};

export class Scheduler {
  readonly recoveryManaged = false;
  readonly authority: string;
  readonly mode: "local" | "cloud";
  private lease: number;
  private heartbeat: number;
  private max: number;
  readonly consistency: TaskConsistency;
  readonly checkpoints: CheckpointManager;
  readonly security: TaskSecurity;
  readonly events: EventBus;
  readonly center: TaskCenterQueries;
  readonly observability: ObservabilityQueries;
  private slots: number;
  constructor(
    private store: Store,
    opt: Options,
  ) {
    this.center = new TaskCenterQueries(work => this.run(work),this.owner.bind(this));
    this.observability = new ObservabilityQueries(work=>this.run(work),this.owner.bind(this),opt.mode,opt.authority);
    this.events = new EventBus(
      (work) => this.run(work),
      opt.authority,
      opt.mode,
      this.owner.bind(this),
      (work) => this.preflight(work),
      store.recoveryManaged ? 30000 : 2000,
    );
    this.security = new TaskSecurity(
      (work) => this.run(work),
      {
        owner: this.owner.bind(this),
        task: async (c, owner, id) => {
          const t = await this.own(c, owner, id);
          await this.checkSource(c, t);
          return t;
        },
        guard: async (c, s, k) => {
          const { t } = await this.guard(c, s, k);
          await this.checkSource(c, t);
          await this.checkPolicy(c, t);
          if (
            !(
              await c.tx.query(
                "SELECT id FROM sched_executions WHERE id=? AND status='ACTIVE'" +
                  this.eligible,
                k.executionId,
                k.taskId,
                k.workerId,
              )
            ).length
          )
            fail("FENCED");
          return t;
        },
        read: opt.toolRead,
        root: opt.fileRoot,
      },
      opt.authority,
      opt.mode,
    );
    this.consistency = new TaskConsistency(
      (work) => this.run(work),
      (c, id, kind) => this.event(c, id, kind),
      this.authorityOwner.bind(this),
    );
    this.checkpoints = new CheckpointManager(
      (work) => this.run(work),
      {
        owner: this.owner.bind(this),
        task: (c, owner, id) => this.own(c, owner, id),
        guard: async (c, s, k) => {
          const { t } = await this.guard(c, s, k);
          if (
            !(
              await c.tx.query(
                "SELECT id FROM sched_executions WHERE id=? AND status='ACTIVE'" +
                  this.eligible,
                k.executionId,
                k.taskId,
                k.workerId,
              )
            ).length
          )
            fail("FENCED");
          return t;
        },
        manifest: async (c, t) =>
          this.snapshot(t as T, await this.policy(c, t as T)),
        policy: async (c, t, skip) => {
          await this.checkPolicy(c, t as T, false, skip);
          const p = await this.policy(c, t as T);
          if (p && Number(p.budget) < 1 && !skip) fail("BUDGET");
        },
        effect: async (c, t) => {
          const p = await this.policy(c, t as T);
          if (!p?.business_root) return { skipExternal: false };
          const [fx] = await c.tx.query<Effect>(
            "SELECT * FROM sched_effects WHERE effect_key=?",
            this.effectKey(t as T, p),
          );
          if (fx && fx.task_id !== t.id) fail("EFFECT_BELONGS_TO_ANOTHER_TASK");
          if (fx && ["DISPATCHING", "SENT", "UNKNOWN"].includes(fx.state))
            fail("EFFECT_NEEDS_REVIEW");
          if (fx?.state === "CONFIRMED_FAILURE")
            fail("EXTERNAL_FAILED_NEEDS_DECISION");
          return { skipExternal: fx?.state === "CONFIRMED_SUCCESS" };
        },
        event: (c, id, kind) => this.event(c, id, kind),
        resource: opt.resourceCheck,
      },
      opt.mode,
    );
    uuid(opt.authority);
    if (store.mode !== opt.mode) fail("AUTHORITY_MODE");
    this.mode = opt.mode;
    this.authority = opt.authority;
    this.lease = bound(opt.leaseMs ?? 30000, 100, 300000);
    this.heartbeat = bound(opt.heartbeatMs ?? 30000, 100, 300000);
    this.max = bound(opt.maxAttempts ?? 4, 1, 10);
    this.slots = bound(opt.maxConcurrent ?? 8, 1, 128);
  }
  private run<R>(work: (c: Context) => Promise<R>) {
    return this.store.transaction(async (tx) => {
      const a = await tx.identity();
      if (a.authority !== this.authority) fail("AUTHORITY_MISMATCH");
      const now = await tx.clock();
      const ok = await tx.query(
        "UPDATE sched_head SET last_ms=? WHERE singleton=1 AND last_ms<=? RETURNING singleton",
        now,
        now,
      );
      if (!ok.length) fail("CLOCK_REGRESSION");
      return work({ tx, gen: a.generation, now });
    });
  }
  private preflight<R>(work: (c: Context) => Promise<R>) {
    const read = this.store.preflight?.bind(this.store) ?? this.store.transaction.bind(this.store);
    return read(async (tx) => {
      const a=await tx.identity();
      if(a.authority!==this.authority)fail("AUTHORITY_MISMATCH");
      const now=await tx.clock();
      return work({tx,gen:a.generation,now});
    });
  }
  hasCheckpoints() {
    return this.run((c) => c.tx.checkpoints());
  }
  hasConsistency() {
    return this.run((c) => c.tx.consistency());
  }
  private authorityOwner(id: string) {
    this.owner(id);
  }
  private owner(id: string) {
    uuid(id);
    if (this.mode === "local" && id !== this.authority) fail("WRONG_OWNER");
  }
  private async event(
    c: Context,
    id: string,
    kind: string,
    exec: string | null = null,
  ) {
    const [t] = await c.tx.query<{ seq: number; revision: number }>(
      "UPDATE sched_tasks SET revision=revision+1,seq=seq+1 WHERE id=? RETURNING seq,revision",
      id,
    );
    await c.tx.query(
      "INSERT INTO sched_events(task_id,seq,kind,revision,at_ms,execution_id) VALUES(?,?,?,?,?,?)",
      id,
      Number(t.seq),
      kind,
      Number(t.revision),
      c.now,
      exec,
    );
    if (await c.tx.consistency())
      await appendOutbox(c.tx, id, Number(t.seq), kind, c.now);
  }
  private async session(c: Context, v: string) {
    const [w] = await c.tx.query<W>(
      "SELECT * FROM sched_workers WHERE session_hash=? AND enabled=1 AND session_gen=? AND heartbeat_until>@now",
      hashSecret(v),
      c.gen,
    );
    if (!w) fail("WORKER_SESSION_INVALID");
    await c.tx.scope(w.owner_id);
    return w;
  }
  private async registry(c: Context, id: string, kind: string) {
    await c.tx.query(
      "INSERT INTO sched_registry_events(id,worker_id,kind,auth_rev,generation,at_ms) SELECT ?,id,?,auth_rev,?,@now FROM sched_workers WHERE id=?",
      randomUUID(),
      kind,
      c.gen,
      id,
    );
  }
  // Trusted coordinator operations. Not part of the child IPC command surface.
  authorize(
    id: string,
    owner: string,
    caps: readonly string[],
    onlyIdle = false,
  ) {
    uuid(id);
    this.owner(owner);
    if (
      !caps.length ||
      caps.some(
        (x) => x !== "external" && !capabilities.includes(x as Capability),
      )
    )
      fail("INVALID_CAPABILITY");
    return this.run(async (c) => {
      const [old] = await c.tx.query<W>(
        "SELECT * FROM sched_workers WHERE id=?",
        id,
      );
      if (old && old.owner_id !== owner) fail("WORKER_OWNER_IMMUTABLE");
      const occupied =
        old?.enabled &&
        ((old.session_gen === c.gen && Number(old.heartbeat_until) > c.now) ||
          (old.enrol_gen === c.gen &&
            Number(old.enrol_until) > c.now &&
            old.enrol_hash));
      if (onlyIdle && occupied) fail("WORKER_ALREADY_REGISTERED");
      if (!occupied) {
        const [n] = await c.tx.query<{ n: number }>(
          "SELECT count(*) n FROM sched_workers WHERE owner_id=? AND enabled=1 AND ((session_gen=? AND heartbeat_until>@now) OR (enrol_gen=? AND enrol_hash IS NOT NULL AND enrol_until>@now))",
          owner,
          c.gen,
          c.gen,
        );
        if (Number(n.n) >= 1024) fail("REGISTRY_FULL");
      }
      const key = secret();
      await c.tx.query(
        "INSERT INTO sched_workers(id,owner_id,caps,auth_rev,enabled,enrol_hash,enrol_gen,enrol_until) VALUES(?,?,?,1,1,?,?,@now+60000) ON CONFLICT(id) DO UPDATE SET caps=excluded.caps,auth_rev=sched_workers.auth_rev+1,enabled=1,enrol_hash=excluded.enrol_hash,enrol_gen=excluded.enrol_gen,enrol_until=excluded.enrol_until,session_hash=NULL,session_gen=NULL,heartbeat_until=0",
        id,
        owner,
        JSON.stringify([...new Set(caps)].sort()),
        H(key),
        c.gen,
      );
      await this.registry(c, id, "AUTHORIZED");
      return key;
    });
  }
  revoke(id: string) {
    uuid(id);
    return this.run(async (c) => {
      const changed = await c.tx.query(
        "UPDATE sched_workers SET enabled=0,auth_rev=auth_rev+1,enrol_hash=NULL,session_hash=NULL,session_gen=NULL,heartbeat_until=0 WHERE id=? AND enabled=1 RETURNING id",
        id,
      );
      if (changed.length) await this.registry(c, id, "REVOKED");
    });
  }
  grantTask(
    owner: string,
    id: string,
    enabled: boolean,
    expectedGrant?: number,
    requestId?: string,
    expectedRevision?: number,
  ) {
    this.owner(owner);
    uuid(id);
    return this.run(async (c) => {
      await c.tx.scope(owner);
      const [before] = await c.tx.query<{ enabled: number; grant_rev: number; revision: number }>(
        "SELECT enabled,grant_rev,revision FROM sched_tasks WHERE id=? AND owner_id=?",
        id,
        owner,
      );
      if (!before) fail("NOT_FOUND");
      const requestHash = H(
        JSON.stringify([id, enabled, expectedGrant ?? null,...(expectedRevision===undefined?[]:[expectedRevision])]),
      );
      if (requestId) {
        uuid(requestId);
        const prior = await this.consistency.receipt(
          c,
          owner,
          "task-authorization",
          requestId,
          requestHash,
        );
        if (prior) {
          if (
            Number(before.grant_rev) !==
              (prior as { grantRevision: number }).grantRevision ||
            !!before.enabled !== enabled
          )
            fail("GRANT_STALE");
          return prior;
        }
      }
      if (
        expectedRevision!==undefined && Number(before.revision)!==expectedRevision
      ) fail("REVISION_CONFLICT");
      if (
        expectedGrant !== undefined &&
        Number(before.grant_rev) !== expectedGrant
      )
        fail("GRANT_STALE");
      const v = await c.tx.query(
        "UPDATE sched_tasks SET grant_rev=grant_rev+1,enabled=? WHERE owner_id=? AND id=? AND status IN ('QUEUED','RUNNING','PAUSED','PAUSING','SUCCEEDED') RETURNING id",
        enabled ? 1 : 0,
        owner,
        id,
      );
      if (!v.length) fail("NOT_MUTABLE");
      if (enabled) await c.tx.bindOrigin(id, owner);
      await this.event(c, id, enabled ? "TASK_REAUTHORIZED" : "TASK_REVOKED");
      if (await c.tx.security())
        await this.security.recordInTransaction(
          c,
          owner,
          id,
          enabled ? "TASK_REAUTHORIZED" : "TASK_REVOKED",
          requestId,
        );
      if (requestId) {
        const response = {
          taskId: id,
          enabled,
          grantRevision: Number(before.grant_rev) + 1,
        };
        await this.consistency.record(
          c,
          owner,
          "task-authorization",
          requestId,
          requestHash,
          id,
          response,
        );
        return response;
      }
    });
  }
  enqueue(
    owner: string,
    id: string,
    cap: string,
    input = "",
    priority = 0,
    timeoutMs = 3600000,
    idempotencyKey?: string,
    prepared?: { beforeQueued(context: { tx: Tx; gen: string; now: number }): Promise<void> },
    ordinarySource?: {assetId: string; versionId: string; stamp: string},
    retryFrom?: {taskId:string;revision:number;requestId:string},
  ) {
    this.owner(owner);
    uuid(id);
    if (
      !capabilities.includes(cap as Capability) ||
      typeof input !== "string" ||
      Buffer.from(input).toString("utf8") !== input ||
      input.includes("\u0000") ||
      Buffer.byteLength(input) > 65536
    )
      fail("INVALID_TASK");
    const mixed = input === "DULI-MIXED-INPUT:" + id;
    if (input.startsWith("DULI-MIXED-INPUT:") && !prepared)
      return this.security.rejectMixedTaskCreation(
        owner, id, idempotencyKey ?? randomUUID(), "MIXED_PREPARATION_REQUIRED",
      );
    if ((mixed && (this.mode !== "local" || !prepared)) || (!!prepared && !mixed))
      fail("MIXED_PREPARATION_REQUIRED");
    bound(priority, 0, 100);
    bound(timeoutMs, 100, 86400000);
    if(ordinarySource){uuid(ordinarySource.assetId);uuid(ordinarySource.versionId);if(mixed)fail("MIXED_PREPARATION_REQUIRED");}
    const digest = H(JSON.stringify([owner, cap, input, priority, timeoutMs,...(ordinarySource?[ordinarySource]:[])]));
    return this.run(async (c) => {
      await c.tx.scope(owner);
      if(retryFrom){
        uuid(retryFrom.taskId);uuid(retryFrom.requestId);
        const original=await this.own(c,owner,retryFrom.taskId);
        if(!original.enabled)fail("REVOKED");
        if(!(await c.tx.originValid(original.id)))fail("DEVICE_SESSION_REVOKED");
        await this.checkSource(c,original);
        const key=H(JSON.stringify([retryFrom.taskId,retryFrom.revision,id]));
        const prior=await this.consistency.receipt(c,owner,"retry",retryFrom.requestId,key);
        if(prior){
          const [created]=await c.tx.query<{enabled:number}>("SELECT enabled FROM sched_tasks WHERE id=? AND owner_id=?",id,owner);
          if(!created?.enabled)fail("REVOKED");
          return id;
        }
        if((await c.tx.query("SELECT id FROM sched_tasks WHERE id=?",id)).length)
          fail("RETRY_TARGET_CONFLICT");
        if(Number(original.revision)!==retryFrom.revision)fail("REVISION_CONFLICT");
        if(!["FAILED","EXPIRED"].includes(original.status)||original.input_text!==input||original.cap!==cap)fail("ILLEGAL_TRANSITION");
        const p=await this.policy(c,original);
        if(p?.business_root||(await c.tx.query("SELECT effect_key FROM sched_effects WHERE task_id=? AND state<>'UNSENT' LIMIT 1",original.id)).length)fail("EFFECT_UNRESOLVED");
        if((p?.asset_id??null)!==(ordinarySource?.assetId??null)||(p?.version_id??null)!==(ordinarySource?.versionId??null)||(p?.asset_stamp??"")!==(ordinarySource?.stamp??""))fail("SOURCE_PERMISSION_CHANGED");
      }
      const bindSource = async () => {
        if(!ordinarySource)return;
        if(await c.tx.assetStamp(ordinarySource.assetId,ordinarySource.versionId)!==ordinarySource.stamp)fail("ASSET_CHANGED");
        const [policy]=await c.tx.query<Policy>("SELECT * FROM sched_policies WHERE task_id=?",id);
        if(policy){
          if(policy.asset_id!==ordinarySource.assetId||policy.version_id!==ordinarySource.versionId||policy.asset_stamp!==ordinarySource.stamp)fail("IDEMPOTENCY_CONFLICT");
          return;
        }
        await c.tx.query("INSERT INTO sched_policies(task_id,asset_id,version_id,business_root,provider,witness_id,asset_stamp,approval_grant,approval_generation,approval_hash,approval_until,budget,revision) VALUES(?,?,?,NULL,NULL,'internal-only',?,1,?,'',0,1,1)",
          id,ordinarySource.assetId,ordinarySource.versionId,ordinarySource.stamp,c.gen);
      };
      if (idempotencyKey) {
        uuid(idempotencyKey);
        const replay = await this.consistency.receipt(
          c,
          owner,
          "create",
          idempotencyKey,
          H(JSON.stringify([id, digest])),
        );
        if (replay) {
          if (!(await this.own(c, owner, id)).enabled) fail("REVOKED");
          await bindSource();
          await prepared?.beforeQueued(c);
          return id;
        }
      }
      const [old] = await c.tx.query<{
        request_hash: string;
        owner_id: string;
        enabled: number;
      }>(
        "SELECT request_hash,owner_id,enabled FROM sched_tasks WHERE id=?",
        id,
      );
      if (old) {
        if (!old.enabled) fail("REVOKED");
        if (old.owner_id !== owner || old.request_hash !== digest)
          fail("IDEMPOTENCY_CONFLICT");
        await bindSource();
        await prepared?.beforeQueued(c);
        if (idempotencyKey)
          await this.consistency.record(
            c,
            owner,
            "create",
            idempotencyKey,
            H(JSON.stringify([id, digest])),
            id,
            id,
          );
        return id;
      }
      const [quota] = await c.tx.query<{ n: number }>(
        "SELECT count(*) n FROM sched_tasks WHERE owner_id=? AND status IN ('RUNNING','QUEUED','PAUSED','PAUSING','CANCELLING')",
        owner,
      );
      if (Number(quota.n) >= 1024) fail("QUEUE_FULL");
      await c.tx.query(
        "INSERT INTO sched_tasks(id,owner_id,cap,input_text,priority,status,created_ms,deadline_ms,request_hash) VALUES(?,?,?,?,?,'PENDING',?,?,?)",
        id,
        owner,
        cap,
        input,
        priority,
        c.now,
        c.now + timeoutMs,
        digest,
      );
      await c.tx.bindOrigin(id, owner);
      await bindSource();
      await prepared?.beforeQueued(c);
      await this.event(c, id, "TASK_CREATED");
      await c.tx.query("UPDATE sched_tasks SET status='QUEUED' WHERE id=?", id);
      await this.event(c, id, "TASK_QUEUED");
      if(retryFrom){
        await this.event(c,retryFrom.taskId,"TASK_RETRYING");
        await this.consistency.record(c,owner,"retry",retryFrom.requestId,
          H(JSON.stringify([retryFrom.taskId,retryFrom.revision,id])),retryFrom.taskId,{taskId:id});
      }
      if (idempotencyKey)
        await this.consistency.record(
          c,
          owner,
          "create",
          idempotencyKey,
          H(JSON.stringify([id, digest])),
          id,
          id,
        );
      return id;
    });
  }
  register(id: string, key: string) {
    uuid(id);
    return this.run(async (c) => {
      const s = secret();
      const ok = await c.tx.query(
        "UPDATE sched_workers SET session_hash=?,session_gen=?,enrol_hash=NULL,last_beat=@now,heartbeat_until=@now+? WHERE id=? AND enabled=1 AND enrol_hash=? AND enrol_gen=? AND enrol_until>@now AND session_hash IS NULL RETURNING id",
        H(s),
        c.gen,
        this.heartbeat,
        id,
        hashSecret(key),
        c.gen,
      );
      if (!ok.length) fail("REGISTRATION_DENIED");
      await this.registry(c, id, "REGISTERED");
      return s;
    });
  }
  unregister(s: string) {
    return this.run(async (c) => {
      const w = await this.session(c, s);
      await c.tx.query(
        "UPDATE sched_workers SET session_hash=NULL,session_gen=NULL,enrol_hash=NULL,enabled=0,heartbeat_until=0,auth_rev=auth_rev+1 WHERE id=?",
        w.id,
      );
      await this.registry(c, w.id, "UNREGISTERED");
    });
  }
  beat(s: string) {
    return this.run(async (c) => {
      const w = await this.session(c, s);
      const ok = await c.tx.query(
        "UPDATE sched_workers SET last_beat=@now,heartbeat_until=@now+? WHERE id=? AND heartbeat_until>@now RETURNING id",
        this.heartbeat,
        w.id,
      );
      if (!ok.length) fail("HEARTBEAT_EXPIRED");
    });
  }
  health(id: string) {
    uuid(id);
    return this.run(async (c) => {
      const [w] = await c.tx.query<W>(
        "SELECT * FROM sched_workers WHERE id=?",
        id,
      );
      return {
        online:
          !!w &&
          !!w.enabled &&
          !!w.session_hash &&
          w.session_gen === c.gen &&
          Number(w.heartbeat_until) > c.now,
        lastHeartbeatValidUntil: w ? Number(w.heartbeat_until) : null,
      };
    });
  }
  private effectKey(t: T, p?: Policy) {
    return p?.business_root
      ? H(
          JSON.stringify([
            "external-probe-v1",
            this.authority,
            t.owner_id,
            p.provider,
            p.business_root,
            "primary",
          ]),
        )
      : "";
  }
  private async own(c: Context, owner: string, id: string) {
    this.owner(owner);
    uuid(id);
    await c.tx.scope(owner);
    if (!(await c.tx.controls())) fail("CONTROL_MIGRATION_REQUIRED");
    const [t] = await c.tx.query<T>(
      "SELECT * FROM sched_tasks WHERE id=? AND owner_id=?",
      id,
      owner,
    );
    if (!t) fail("NOT_FOUND");
    return t;
  }
  private async policy(c: Context, t: T) {
    const [p] = await c.tx.query<Policy>(
      "SELECT * FROM sched_policies WHERE task_id=?",
      t.id,
    );
    return p;
  }
  private async checkSource(c: Context, t: T) {
    if (!(await c.tx.controls())) return;
    const p = await this.policy(c, t);
    if (
      p?.asset_id &&
      (await c.tx.assetStamp(p.asset_id, p.version_id!)) !== p.asset_stamp
    )
      fail("SOURCE_PERMISSION_CHANGED");
  }
  private async checkPolicy(
    c: Context,
    t: T,
    forSend = false,
    withoutExternal = false,
  ) {
    const p = await this.policy(c, t);
    if (!(await c.tx.originValid(t.id))) fail("DEVICE_SESSION_REVOKED");
    if (!t.enabled) fail("REVOKED");
    if (Number(t.deadline_ms) <= (await c.tx.clock())) fail("DEADLINE");
    if (p) {
      if (
        Number(t.grant_rev) !== Number(p.approval_grant) ||
        p.approval_generation !== c.gen
      )
        fail("APPROVAL_STALE");
      if (
        Number(p.budget) < 1 &&
        (forSend || (t.status === "PAUSED" && !withoutExternal))
      )
        fail("BUDGET");
      if (p.approval_hash && Number(p.approval_until) <= (await c.tx.clock()))
        fail("APPROVAL_EXPIRED");
      if (
        p.asset_id &&
        (await c.tx.assetStamp(p.asset_id, p.version_id!)) !== p.asset_stamp
      )
        fail("ASSET_CHANGED");
    }
    if (forSend && !p?.approval_hash) fail("EXPLICIT_EFFECT_APPROVAL_REQUIRED");
    return p;
  }
  setPolicy(
    owner: string,
    id: string,
    p: {
      assetId?: string;
      versionId?: string;
      approvalHash?: string;
      approvalUntil?: number;
      budget: number;
      provider?: string;
      businessRoot?: string;
      witnessId?: string;
    },
  ) {
    return this.run(async (c) => {
      const t = await this.own(c, owner, id);
      if (!["QUEUED", "PAUSED"].includes(t.status)) fail("NOT_MUTABLE");
      if (
        !Number.isSafeInteger(p.budget) ||
        p.budget < 0 ||
        !!p.assetId !== !!p.versionId ||
        (p.approvalHash && !/^[0-9a-f]{64}$/.test(p.approvalHash))
      )
        fail("INVALID_POLICY");
      const old = await this.policy(c, t);
      if (
        !!p.provider !== !!p.businessRoot ||
        (p.provider &&
          (new URL(p.provider).origin !== p.provider || !p.approvalHash)) ||
        (p.businessRoot && p.businessRoot.length > 160)
      )
        fail("INVALID_EFFECT_PLAN");
      if (
        old?.business_root &&
        (old.business_root !== p.businessRoot ||
          old.provider !== p.provider ||
          old.witness_id !== (p.witnessId ?? "internal-only"))
      )
        fail("IMMUTABLE_EFFECT_PLAN");
      const stamp = p.assetId
        ? await c.tx.assetStamp(p.assetId, p.versionId!)
        : "";
      if (stamp === null) fail("ASSET_UNAVAILABLE");
      await c.tx.query(
        "INSERT INTO sched_policies(task_id,asset_id,version_id,business_root,provider,witness_id,asset_stamp,approval_grant,approval_generation,approval_hash,approval_until,budget,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1) ON CONFLICT(task_id) DO UPDATE SET asset_id=excluded.asset_id,version_id=excluded.version_id,business_root=excluded.business_root,provider=excluded.provider,witness_id=excluded.witness_id,asset_stamp=excluded.asset_stamp,approval_grant=excluded.approval_grant,approval_generation=excluded.approval_generation,approval_hash=excluded.approval_hash,approval_until=excluded.approval_until,budget=excluded.budget,revision=sched_policies.revision+1",
        id,
        p.assetId ?? null,
        p.versionId ?? null,
        p.businessRoot ?? null,
        p.provider ?? null,
        p.witnessId ?? "internal-only",
        stamp,
        Number(t.grant_rev),
        c.gen,
        p.approvalHash ?? "",
        p.approvalUntil ?? 0,
        p.budget,
      );
      await this.event(c, id, "POLICY_CHANGED");
    });
  }
  private snapshot(t: T, p?: Policy) {
    return JSON.stringify({
      v: 1,
      safePoint: "before-pure-computation",
      input: H(t.input_text),
      plan: t.cap + ":v1",
      epoch: Number(t.epoch),
      grant: Number(t.grant_rev),
      policy: p
        ? [
            p.asset_id,
            p.version_id,
            p.asset_stamp,
            p.approval_hash,
            Number(p.approval_until),
            Number(p.revision),
          ]
        : null,
    });
  }
  control(
    owner: string,
    id: string,
    kind: "cancel" | "pause",
    request: string,
    revision: number,
    requireCurrentAuthorization = false,
  ) {
    uuid(request);
    if (!["cancel", "pause"].includes(kind)) fail("INVALID_CONTROL");
    return this.run(async (c) => {
      const t = await this.own(c, owner, id);
      const [old] = await c.tx.query<Control>(
        "SELECT * FROM sched_controls WHERE task_id=?",
        id,
      );
      // Trusted supervisors must still be able to stop already-revoked work.
      // Every HTTP adapter sets this flag for a user-issued control.
      if(requireCurrentAuthorization){
        if(!t.enabled)fail("REVOKED");
        if(!(await c.tx.originValid(t.id)))fail("DEVICE_SESSION_REVOKED");
        await this.checkSource(c,t);
      }
      if (old?.request_id === request) {
        if (old.kind !== kind) fail("COMMAND_CONFLICT");
        return { status: t.status };
      }
      if (old?.kind === "failure" && old.cleanup_ms === null)
        fail("FAILURE_CLEANUP_PENDING");
      if (Number(t.revision) !== revision) fail("REVISION_CONFLICT");
      if (
        !["RUNNING", "QUEUED", "PAUSED", "PAUSING"].includes(t.status) ||
        (kind === "pause" && ["PAUSED", "PAUSING"].includes(t.status))
      )
        fail("ILLEGAL_TRANSITION");
      const running =
        !!t.current_id && ["RUNNING", "PAUSING"].includes(t.status);
      const [fx] = await c.tx.query<Effect>(
        "SELECT * FROM sched_effects WHERE effect_key=?",
        this.effectKey(t, await this.policy(c, t)),
      );
      const expired = Number(t.deadline_ms) <= c.now;
      const unsafe = kind === "pause" && !!fx && fx.state !== "UNSENT";
      const target =
        kind === "cancel" || unsafe || expired
          ? running
            ? "CANCELLING"
            : expired
              ? "EXPIRED"
              : "CANCELLED"
          : running
            ? "PAUSING"
            : "PAUSED";
      const snap =
        target === "PAUSED" ? this.snapshot(t, await this.policy(c, t)) : null;
      await c.tx.query(
        "INSERT INTO sched_controls(task_id,execution_id,epoch,request_id,kind,requested_ms,cleanup_due,grant_rev,generation,checkpoint,checkpoint_hash) VALUES(?,?,?,?,?,@now,@now+5000,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET execution_id=excluded.execution_id,epoch=excluded.epoch,request_id=excluded.request_id,kind=excluded.kind,requested_ms=excluded.requested_ms,cleanup_due=excluded.cleanup_due,grant_rev=excluded.grant_rev,generation=excluded.generation,notice_ms=NULL,timeout_ms=NULL,cleanup_ms=NULL,evidence=NULL,checkpoint=excluded.checkpoint,checkpoint_hash=excluded.checkpoint_hash",
        id,
        running ? t.current_id : null,
        Number(t.epoch),
        request,
        expired ? "deadline" : kind,
        Number(t.grant_rev),
        c.gen,
        snap,
        snap ? H(snap) : null,
      );
      await c.tx.query(
        "UPDATE sched_tasks SET status=? WHERE id=?",
        target,
        id,
      );
      if (running)
        await c.tx.query(
          "UPDATE sched_executions SET status='FENCED',ended_ms=@now WHERE id=? AND status='ACTIVE'",
          t.current_id,
        );
      if (
        (
          await c.tx.query(
            "UPDATE sched_effects SET state='UNKNOWN',updated_ms=@now WHERE task_id=? AND state IN ('DISPATCHING','SENT') RETURNING effect_key",
            id,
          )
        ).length
      )
        await this.event(c, id, "EFFECT_UNKNOWN", t.current_id);
      if (target === "PAUSED") await this.checkpoints.boundary(c, t);
      await this.event(c, id, "TASK_" + target, t.current_id);
      return { status: target };
    });
  }
  controlInfo(owner: string, id: string) {
    return this.run(async (c) => {
      const t = await this.own(c, owner, id);
      const [v] = await c.tx.query<Control>(
        "SELECT * FROM sched_controls WHERE task_id=?",
        id,
      );
      return v
        ? {
            ...v,
            status: t.status,
            cleanupOverdue:
              !v.cleanup_ms &&
              (["CANCELLING", "PAUSING"].includes(t.status) ||
                (t.status === "RUNNING" && v.kind === "failure")) &&
              Number(v.cleanup_due) <= c.now,
          }
        : null;
    });
  }
  private async cleaning(
    c: Context,
    owner: string,
    id: string,
    exec: string,
    epoch: number,
  ) {
    const t = await this.own(c, owner, id);
    const [u] = await c.tx.query<Control>(
      "SELECT * FROM sched_controls WHERE task_id=?",
      id,
    );
    if (
      !u ||
      !(
        ["PAUSING", "CANCELLING"].includes(t.status) ||
        (t.status === "RUNNING" && u.kind === "failure")
      ) ||
      u.execution_id !== exec ||
      Number(u.epoch) !== epoch ||
      u.generation !== c.gen
    )
      fail("STALE_CLEANUP");
    return t;
  }
  acknowledge(owner: string, id: string, exec: string, epoch: number) {
    return this.run(async (c) => {
      await this.cleaning(c, owner, id, exec, epoch);
      const r = await c.tx.query(
        "UPDATE sched_controls SET notice_ms=@now WHERE task_id=? AND notice_ms IS NULL RETURNING task_id",
        id,
      );
      if (r.length) await this.event(c, id, "WORKER_CONTROL_ACK", exec);
    });
  }
  bindRuntime(
    owner: string,
    id: string,
    exec: string,
    epoch: number,
    pid: number,
    nonce: string,
    containerId: string,
    containerName: string,
  ) {
    return this.run(async (c) => {
      const t = await this.own(c, owner, id);
      uuid(nonce);
      if (
        t.current_id !== exec ||
        Number(t.epoch) !== epoch ||
        !["RUNNING", "PAUSING", "CANCELLING"].includes(t.status) ||
        !Number.isSafeInteger(pid) ||
        pid < 1 ||
        (containerId && !/^[0-9a-f]{64}$/.test(containerId))
      )
        fail("BAD_RUNTIME");
      await c.tx.query(
        "INSERT INTO sched_runtime(execution_id,task_id,pid,handle_nonce,container_id,container_name) VALUES(?,?,?,?,?,?) ON CONFLICT(execution_id) DO NOTHING",
        exec,
        id,
        pid,
        nonce,
        containerId || null,
        containerName || null,
      );
      if (containerId)
        await c.tx.query(
          "UPDATE sched_runtime SET container_id=? WHERE execution_id=? AND container_name=? AND handle_nonce=? AND pid=? AND container_id IS NULL",
          containerId,
          exec,
          containerName,
          nonce,
          pid,
        );
      const [r] = await c.tx.query<{
        pid: number;
        handle_nonce: string;
        container_id: string | null;
        container_name: string | null;
      }>("SELECT * FROM sched_runtime WHERE execution_id=?", [exec][0]);
      if (
        Number(r.pid) !== pid ||
        r.handle_nonce !== nonce ||
        r.container_id !== (containerId || null) ||
        r.container_name !== (containerName || null)
      )
        fail("RUNTIME_CONFLICT");
    });
  }
  stopped(
    owner: string,
    id: string,
    exec: string,
    epoch: number,
    proof: string,
  ) {
    return this.run(async (c) => {
      const t = await this.cleaning(c, owner, id, exec, epoch);
      const [u] = await c.tx.query<Control>(
        "SELECT * FROM sched_controls WHERE task_id=?",
        id,
      );
      let e;
      try {
        e = JSON.parse(proof);
      } catch {
        fail("STOP_EVIDENCE_REQUIRED");
      }
      if (
        proof.length > 2048 ||
        e.executionId !== exec ||
        e.epoch !== epoch ||
        e.process?.status !== "stopped" ||
        e.process.target !== "child-process" ||
        (!Number.isInteger(e.process.after?.exitCode) &&
          !e.process.after?.signalCode) ||
        !Array.isArray(e.containers) ||
        e.containers.some((x: { status?: string }) => x.status !== "stopped")
      )
        fail("STOP_EVIDENCE_REQUIRED");
      const [binding] = await c.tx.query<{
        pid: number;
        handle_nonce: string;
        container_id: string | null;
        container_name: string | null;
      }>("SELECT * FROM sched_runtime WHERE execution_id=?", exec);
      if (
        !binding ||
        e.handleNonce !== binding.handle_nonce ||
        Number(e.process.before?.pid) !== Number(binding.pid) ||
        (binding.container_name &&
          !binding.container_id &&
          !e.containers.some(
            (v: { action?: string; identity?: string }) =>
              v.action === "verified-absent" &&
              v.identity === "docker:" + binding.container_name,
          )) ||
        (binding.container_id &&
          !e.containers.some(
            (v: {
              before?: { expectedFullId?: string };
              after?: { running?: boolean };
            }) =>
              v.before?.expectedFullId === binding.container_id &&
              v.after?.running === false,
          ))
      )
        fail("STOP_BINDING_MISMATCH");
      const paused = t.status === "PAUSING",
        snap = paused ? this.snapshot(t, await this.policy(c, t)) : null;
      const status =
        u.kind === "deadline" ||
        (paused && Number(t.deadline_ms) <= (await c.tx.clock()))
          ? "EXPIRED"
          : u.kind === "failure"
            ? "FAILED"
            : paused
              ? "PAUSED"
              : "CANCELLED";
      await c.tx.query(
        "UPDATE sched_controls SET cleanup_ms=@now,evidence=?,checkpoint=?,checkpoint_hash=? WHERE task_id=?",
        proof,
        snap,
        snap ? H(snap) : null,
        id,
      );
      await c.tx.query(
        "UPDATE sched_tasks SET status=?,current_id=NULL WHERE id=?",
        status,
        id,
      );
      if (status === "PAUSED") await this.checkpoints.boundary(c, t);
      await this.event(c, id, "EXECUTION_STOP_CONFIRMED", exec);
      await this.event(c, id, "TASK_" + status);
      return { status };
    });
  }
  async resume(owner: string, id: string, revision: number, requestId?: string) {
    const cp = await this.run(async (c) => {
      await c.tx.scope(owner);
      return (await c.tx.checkpoints())
        ? (
            await c.tx.query<{ checkpoint_id: string }>(
              "SELECT checkpoint_id FROM sched_checkpoint_heads WHERE task_id=?",
              id,
            )
          )[0]
        : undefined;
    });
    if (cp)
      await this.run(async (c) => {
        const t = await this.own(c, owner, id),
          [u] = await c.tx.query<Control>(
            "SELECT * FROM sched_controls WHERE task_id=?",
            id,
          );
        if (u?.checkpoint !== null && u?.checkpoint !== undefined) {
          const snap = this.snapshot(t, await this.policy(c, t));
          if (u.checkpoint !== snap || u.checkpoint_hash !== H(snap))
            fail("CHECKPOINT_INVALID");
        }
      });
    if (cp)
      return this.checkpoints.resume(
        owner,
        id,
        cp.checkpoint_id,
        revision,
        requestId ?? randomUUID(),
      );
    return this.run(async (c) => {
      const t = await this.own(c, owner, id);
      if (
        (await c.tx.checkpoints()) &&
        (
          await c.tx.query(
            "SELECT id FROM sched_checkpoints WHERE task_id=? LIMIT 1",
            id,
          )
        ).length
      )
        fail("CHECKPOINT_HEAD_MISSING");
      if (t.status !== "PAUSED" || Number(t.revision) !== revision)
        fail("STALE_RESUME");
      const p = await this.checkPolicy(c, t),
        [u] = await c.tx.query<Control>(
          "SELECT * FROM sched_controls WHERE task_id=?",
          id,
        );
      const snap = this.snapshot(t, p);
      if (
        !u ||
        u.generation !== c.gen ||
        u.checkpoint !== snap ||
        u.checkpoint_hash !== H(snap) ||
        Number(u.grant_rev) !== Number(t.grant_rev)
      )
        fail("CHECKPOINT_INVALID");
      if (
        (
          await c.tx.query(
            "SELECT effect_key FROM sched_effects WHERE effect_key=? AND state<>'UNSENT'",
            this.effectKey(t, await this.policy(c, t)),
          )
        ).length
      )
        fail("EFFECT_NEEDS_REVIEW");
      if (
        (
          await c.tx.query(
            "SELECT id FROM sched_executions WHERE task_id=? AND status='ACTIVE'",
            id,
          )
        ).length
      )
        fail("EXECUTION_NOT_RELEASED");
      await c.tx.query("UPDATE sched_tasks SET status='QUEUED' WHERE id=?", id);
      await this.event(c, id, "TASK_RESUMED");
      await this.event(c, id, "TASK_QUEUED");
      return { status: "QUEUED" };
    });
  }
  async beginEffect(
    s: string,
    k: Ticket,
    provider: string,
    witnessId = "internal-only",
  ) {
    await this.run(async (c) => {
      const { t } = await this.guard(c, s, k);
      if (!(await c.tx.controls())) fail("CONTROL_MIGRATION_REQUIRED");
      const policy = await this.checkPolicy(c, t, true);
      if (
        !policy?.business_root ||
        policy.provider !== provider ||
        policy.witness_id !== witnessId
      )
        fail("PROVIDER_NOT_APPROVED");
      if (
        !(
          await c.tx.query(
            "SELECT id FROM sched_executions WHERE id=? AND status='ACTIVE'" +
              this.eligible,
            k.executionId,
            k.taskId,
            k.workerId,
          )
        ).length
      )
        fail("FENCED");
      const key = this.effectKey(t, policy),
        [old] = await c.tx.query<Effect>(
          "SELECT * FROM sched_effects WHERE effect_key=?",
          key,
        );
      if (old) {
        if (old.state !== "UNSENT" || old.task_id !== t.id)
          fail("EFFECT_ALREADY_RESERVED");
        return;
      }
      await c.tx.query(
        "INSERT INTO sched_effects(effect_key,owner_id,task_id,execution_id,provider,business_root,witness_id,payload_hash,state,updated_ms) VALUES(?,?,?,?,?,?,?,?,'UNSENT',@now)",
        key,
        t.owner_id,
        t.id,
        k.executionId,
        provider,
        policy.business_root,
        witnessId,
        H(t.input_text),
      );
      if (await c.tx.consistency())
        await c.tx.query(
          "UPDATE sched_effects SET operation_id=effect_key,external_request_id=effect_key WHERE effect_key=?",
          key,
        );
      await this.event(c, t.id, "EFFECT_UNSENT");
    });
    return this.run(async (c) => {
      const { t } = await this.guard(c, s, k);
      const policy = await this.checkPolicy(c, t, true);
      if (
        !policy?.business_root ||
        policy.provider !== provider ||
        policy.witness_id !== witnessId
      )
        fail("PROVIDER_NOT_APPROVED");
      if (
        !(
          await c.tx.query(
            "SELECT id FROM sched_executions WHERE id=? AND status='ACTIVE'" +
              this.eligible,
            k.executionId,
            k.taskId,
            k.workerId,
          )
        ).length
      )
        fail("FENCED");
      const blocked = await c.tx.query(
        "SELECT effect_key FROM sched_effects WHERE owner_id=? AND provider=? AND state IN ('UNKNOWN','DISPATCHING','SENT') LIMIT 1",
        t.owner_id,
        provider,
      );
      if (blocked.length) fail("RECONCILE_PRIOR_EFFECT");
      const key = this.effectKey(t, policy);
      if (
        !(
          await c.tx.query(
            "UPDATE sched_effects SET state='DISPATCHING',execution_id=?,updated_ms=@now WHERE effect_key=? AND task_id=? AND state='UNSENT' RETURNING effect_key",
            k.executionId,
            key,
            t.id,
          )
        ).length
      )
        fail("EFFECT_ALREADY_RESERVED");
      await c.tx.query(
        "UPDATE sched_policies SET budget=budget-1 WHERE task_id=? AND budget>0",
        t.id,
      );
      if (await c.tx.consistency())
        await c.tx.query(
          "UPDATE sched_effects SET operation_id=effect_key,external_request_id=effect_key,cost_status='RESERVED' WHERE effect_key=?",
          key,
        );
      await this.event(c, t.id, "EFFECT_DISPATCHING", k.executionId);
      return { key };
    });
  }
  markSent(owner: string, key: string) {
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      const rows = await c.tx.query<{ task_id: string }>(
        "UPDATE sched_effects SET state='SENT',updated_ms=@now WHERE effect_key=? AND owner_id=? AND state='DISPATCHING' RETURNING task_id",
        key,
        owner,
      );
      if (rows.length) await this.event(c, rows[0].task_id, "EFFECT_SENT");
    });
  }
  effectInfo(owner: string, key: string) {
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      return (
        (
          await c.tx.query<Effect>(
            "SELECT * FROM sched_effects WHERE owner_id=? AND effect_key=?",
            owner,
            key,
          )
        )[0] ?? null
      );
    });
  }
  settleEffect(owner: string, key: string, outcome: string, receipt: string) {
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      if (
        !["CONFIRMED_SUCCESS", "CONFIRMED_FAILURE", "UNKNOWN"].includes(
          outcome,
        ) ||
        !receipt ||
        receipt.length > 256
      )
        fail("INVALID_RECONCILIATION");
      const [fx] = await c.tx.query<Effect>(
        "SELECT * FROM sched_effects WHERE effect_key=? AND owner_id=?",
        key,
        owner,
      );
      if (!fx) fail("NOT_FOUND");
      if (fx.state === "UNSENT") fail("EFFECT_NOT_DISPATCHED");
      if (fx.state.startsWith("CONFIRMED_")) {
        if (fx.state === outcome && fx.receipt === receipt) return;
        fail("CONFLICTING_RECEIPT");
      }
      await c.tx.query(
        "UPDATE sched_effects SET state=?,receipt=?,updated_ms=@now WHERE effect_key=?",
        outcome,
        receipt,
        key,
      );
      if (await c.tx.consistency())
        await c.tx.query(
          "UPDATE sched_effects SET cost_status=?,reconciliation_status=? WHERE effect_key=?",
          outcome === "CONFIRMED_SUCCESS"
            ? "POSSIBLY_CHARGED"
            : outcome === "CONFIRMED_FAILURE"
              ? "PROVIDER_CONFIRMED_FAILURE"
              : "UNCONFIRMED",
          outcome.startsWith("CONFIRMED_") ? "VERIFIED" : "PENDING",
          key,
        );
      await this.event(c, fx.task_id, "EFFECT_" + outcome);
    });
  }

  private async sweep(c: Context, owner?: string) {
    if (await c.tx.events()) {
      const offline = await c.tx.query<{ id: string }>(
        "SELECT w.id FROM sched_workers w WHERE (?='' OR w.owner_id=?) AND w.session_hash IS NOT NULL AND w.heartbeat_until<=@now AND NOT EXISTS(SELECT 1 FROM sched_registry_events e WHERE e.worker_id=w.id AND e.auth_rev=w.auth_rev AND e.kind='HEARTBEAT_LOST') LIMIT 64",
        owner ?? "",
        owner ?? "00000000-0000-4000-8000-000000000000",
      );
      for (const w of offline) await this.registry(c, w.id, "HEARTBEAT_LOST");
    }
    if (await c.tx.controls()) {
      const timed = await c.tx.query<{ task_id: string }>(
        "UPDATE sched_controls SET timeout_ms=@now WHERE timeout_ms IS NULL AND cleanup_ms IS NULL AND cleanup_due<=@now AND (task_id IN(SELECT id FROM sched_tasks WHERE status IN ('PAUSING','CANCELLING')) OR kind='failure' AND task_id IN(SELECT id FROM sched_tasks WHERE status='RUNNING')) RETURNING task_id",
      );
      for (const r of timed)
        await this.event(c, r.task_id, "CLEANUP_TIMEOUT_UNCONFIRMED");
      const expired = await c.tx.query<{ id: string }>(
        "UPDATE sched_tasks SET status='EXPIRED' WHERE status='PAUSED' AND deadline_ms<=@now RETURNING id",
      );
      for (const r of expired) await this.event(c, r.id, "TASK_EXPIRED");
    }
    const lost = await c.tx.query<T>(
      "SELECT t.* FROM sched_tasks t LEFT JOIN sched_executions x ON t.current_id=x.id LEFT JOIN sched_workers w ON w.id=x.worker_id WHERE (?='' OR t.owner_id=?) AND ((t.status='QUEUED' AND t.deadline_ms<=@now) OR (t.status='RUNNING' AND (t.deadline_ms<=@now OR t.enabled=0 OR x.lease_until<=@now OR w.heartbeat_until<=@now OR w.enabled=0 OR w.auth_rev<>x.auth_rev OR t.grant_rev<>x.grant_rev OR x.generation<>? OR w.session_hash IS NULL OR w.session_hash<>x.session_hash))) ORDER BY t.created_ms,t.id LIMIT 64",
      owner ?? "",
      owner ?? "00000000-0000-4000-8000-000000000000",
      c.gen,
    );
    for (const t of lost) {
      if (
        t.status === "RUNNING" &&
        (await c.tx.checkpoints()) &&
        (
          await c.tx.query(
            "SELECT task_id FROM sched_checkpoint_heads WHERE task_id=? UNION ALL SELECT execution_id FROM sched_runtime_hosts WHERE execution_id=?",
            t.id,
            t.current_id,
          )
        ).length > 0 &&
        t.enabled &&
        Number(t.deadline_ms) > c.now
      ) {
        const [prior] = await c.tx.query<{
          kind: string;
          cleanup_ms: number | null;
        }>("SELECT kind,cleanup_ms FROM sched_controls WHERE task_id=?", t.id);
        if (!(prior?.kind === "recovery" && prior.cleanup_ms === null))
          await this.checkpoints.freeze(c, t, randomUUID());
        continue;
      }
      if (t.current_id)
        await c.tx.query(
          "UPDATE sched_executions SET status='FENCED',ended_ms=@now WHERE id=? AND status='ACTIVE'",
          t.current_id,
        );
      if (
        (await c.tx.controls()) &&
        t.status === "RUNNING" &&
        ((await this.policy(c, t))?.business_root ||
          (
            await c.tx.query(
              "SELECT execution_id FROM sched_runtime WHERE execution_id=?",
              t.current_id,
            )
          ).length)
      ) {
        if (
          (
            await c.tx.query(
              "SELECT task_id FROM sched_controls WHERE task_id=? AND execution_id=? AND kind='failure' AND cleanup_ms IS NULL",
              t.id,
              t.current_id,
            )
          ).length
        )
          continue;
        const why =
          Number(t.deadline_ms) <= c.now
            ? "deadline"
            : !t.enabled
              ? "revoke"
              : "failure";
        await c.tx.query(
          "UPDATE sched_tasks SET status=? WHERE id=?",
          why === "failure" ? "RUNNING" : "CANCELLING",
          t.id,
        );
        await c.tx.query(
          "INSERT INTO sched_controls(task_id,execution_id,epoch,request_id,kind,requested_ms,cleanup_due,grant_rev,generation) VALUES(?,?,?,?,?,@now,@now+5000,?,?) ON CONFLICT(task_id) DO UPDATE SET execution_id=excluded.execution_id,epoch=excluded.epoch,request_id=excluded.request_id,kind=excluded.kind,requested_ms=excluded.requested_ms,cleanup_due=excluded.cleanup_due,grant_rev=excluded.grant_rev,generation=excluded.generation,notice_ms=NULL,timeout_ms=NULL,cleanup_ms=NULL,evidence=NULL",
          t.id,
          t.current_id,
          Number(t.epoch),
          randomUUID(),
          why,
          Number(t.grant_rev),
          c.gen,
        );
        await c.tx.query(
          "UPDATE sched_effects SET state='UNKNOWN',updated_ms=@now WHERE task_id=? AND state IN ('SENT','DISPATCHING')",
          t.id,
        );
        await this.event(
          c,
          t.id,
          why === "failure" ? "EXECUTION_FAILURE_CLEANUP" : "TASK_CANCELLING",
          t.current_id,
        );
        continue;
      }
      const end =
        Number(t.deadline_ms) <= (await c.tx.clock())
          ? "EXPIRED"
          : !t.enabled || t.attempt >= this.max
            ? "FAILED"
            : "RETRYING";
      await c.tx.query(
        "UPDATE sched_tasks SET status=?,current_id=NULL WHERE id=?",
        end,
        t.id,
      );
      await this.event(c, t.id, "TASK_" + end, t.current_id);
      if (end === "RETRYING") {
        await c.tx.query(
          "UPDATE sched_tasks SET status='QUEUED' WHERE id=?",
          t.id,
        );
        await this.event(c, t.id, "TASK_QUEUED");
      }
    }
  }
  maintain() {
    return this.run(async (c) => {
      await c.tx.scope("*");
      await this.sweep(c);
    });
  }
  claim(
    s: string,
    requestId?: string,
    runtime?: {
      pid: number;
      nonce: string;
      host: string;
      boot: string;
      birth: string;
      sandbox: boolean;
    },
    onlyTaskId?: string,
  ) {
    if(onlyTaskId)uuid(onlyTaskId);
    return this.run(async (c) => {
      const w = await this.session(c, s);
      if (requestId) {
        uuid(requestId);
        if (!(await c.tx.consistency())) fail("CONSISTENCY_MIGRATION_REQUIRED");
        const [r] = await c.tx.query<{ execution_id: string | null }>(
          "SELECT execution_id FROM sched_claims WHERE worker_id=? AND session_hash=? AND request_id=?",
          w.id,
          H(s),
          requestId,
        );
        if (r) {
          if (!r.execution_id) return null;
          const [x] = await c.tx.query<{ task_id: string; epoch: number }>(
            "SELECT task_id,epoch FROM sched_executions WHERE id=?",
            r.execution_id,
          );
          if(onlyTaskId&&x.task_id!==onlyTaskId)fail("CLAIM_SCOPE_CONFLICT");
          const [t] = await c.tx.query<T>(
            "SELECT * FROM sched_tasks WHERE id=?",
            x.task_id,
          );
          const ticket = {
            authority: this.authority,
            mode: this.mode,
            generation: c.gen,
            taskId: t.id,
            executionId: r.execution_id,
            workerId: w.id,
            epoch: Number(x.epoch),
            token: createHmac("sha256", s)
              .update(JSON.stringify([this.authority, c.gen, r.execution_id]))
              .digest("hex"),
            capability: t.cap,
            input: t.input_text,
          };
          await this.guard(c, s, ticket);
          await this.checkSource(c, t);
          if (
            !(
              await c.tx.query(
                "SELECT id FROM sched_executions WHERE id=? AND status='ACTIVE'" +
                  this.eligible,
                r.execution_id,
                t.id,
                w.id,
              )
            ).length
          )
            fail("FENCED");
          return ticket;
        }
      }
      const take = async () => {
        await this.sweep(c, w.owner_id);
        const caps = JSON.parse(w.caps) as Capability[];
        const v3 = await c.tx.controls();
        if (!v3 && (caps as string[]).includes("external")) return null;
        if (
          v3 &&
          (
            await c.tx.query(
              "SELECT u.task_id FROM sched_controls u JOIN sched_executions x ON x.id=u.execution_id WHERE x.worker_id=? AND u.cleanup_ms IS NULL AND u.execution_id IS NOT NULL LIMIT 1",
              w.id,
            )
          ).length
        )
          return null;
        const modeFilter = v3
          ? (caps as string[]).includes("external")
            ? " AND EXISTS(SELECT 1 FROM sched_policies p WHERE p.task_id=sched_tasks.id AND p.business_root IS NOT NULL)"
            : " AND NOT EXISTS(SELECT 1 FROM sched_policies p WHERE p.task_id=sched_tasks.id AND p.business_root IS NOT NULL)"
          : "";
        if (
          (
            await c.tx.query(
              "SELECT id FROM sched_executions WHERE worker_id=? AND status='ACTIVE'",
              w.id,
            )
          ).length
        )
          return null;
        const [limit] = await c.tx.query<{ n: number }>(
          "SELECT count(*) n FROM sched_executions WHERE status='ACTIVE'",
        );
        if (Number(limit.n) >= this.slots) return null;
        for (let scan = 0; scan < 64; scan++) {
          const [t] = await c.tx.query<T>(
            "SELECT * FROM sched_tasks WHERE owner_id=? AND enabled=1 AND status='QUEUED' AND deadline_ms>@now AND cap IN (" +
              caps.map(() => "?").join(",") +
              ")" +
              modeFilter +
              (onlyTaskId ? " AND id=?" : "") +
              " ORDER BY priority DESC,created_ms,id LIMIT 1",
            w.owner_id,
            ...caps,
            ...(onlyTaskId ? [onlyTaskId] : []),
          );
          if (!t) return null;
          try {
            if (!(await c.tx.originValid(t.id))) fail("DEVICE_SESSION_REVOKED");
            await this.checkSource(c, t);
            if (await c.tx.checkpoints())
              await this.checkpoints.selected(c, {
                ...t,
                epoch: Number(t.epoch) + 1,
              });
          } catch (e) {
            if (
              e instanceof Error &&
              /^(CHECKPOINT_|APPROVAL_|ASSET_|SOURCE_|DEVICE_|RECOVERY_|BUDGET$|EFFECT_|EXTERNAL_)/.test(
                e.message,
              )
            ) {
              await c.tx.query(
                "UPDATE sched_tasks SET status='PAUSED' WHERE id=? AND status='QUEUED'",
                t.id,
              );
              if (await c.tx.checkpoints())
                await c.tx.query(
                  "UPDATE sched_recoveries SET status='REJECTED' WHERE task_id=? AND to_epoch=? AND status='QUEUED'",
                  t.id,
                  Number(t.epoch) + 1,
                );
              await this.event(c, t.id, "RECOVERY_BLOCKED");
              continue;
            }
            throw e;
          }

          const id = randomUUID(),
            tok = requestId
              ? createHmac("sha256", s)
                  .update(JSON.stringify([this.authority, c.gen, id]))
                  .digest("hex")
              : secret(),
            epoch = Number(t.epoch) + 1;
          const ok = await c.tx.query(
            "UPDATE sched_tasks SET status='RUNNING',epoch=?,attempt=attempt+1,current_id=? WHERE id=? AND epoch=? AND status='QUEUED' AND deadline_ms>@now AND EXISTS(SELECT id FROM sched_workers WHERE id=? AND heartbeat_until>@now) RETURNING id",
            epoch,
            id,
            t.id,
            Number(t.epoch),
            w.id,
          );
          if (!ok.length) fail("CLAIM_EXPIRED");
          await c.tx.query(
            "INSERT INTO sched_executions(id,task_id,worker_id,epoch,attempt,generation,auth_rev,grant_rev,session_hash,token_hash,status,started_ms,lease_until) VALUES(?,?,?,?,?,?,?,?,?,?,'ACTIVE',@now,@now+?)",
            id,
            t.id,
            w.id,
            epoch,
            t.attempt + 1,
            c.gen,
            Number(w.auth_rev),
            Number(t.grant_rev),
            H(s),
            H(tok),
            this.lease,
          );
          if (await c.tx.checkpoints())
            await this.checkpoints.selected(c, { ...t, epoch }, id);
          if (runtime && (await c.tx.checkpoints())) {
            uuid(runtime.nonce);
            if (
              !Number.isSafeInteger(runtime.pid) ||
              runtime.pid < 1 ||
              !/^\d+$/.test(runtime.birth) ||
              ![runtime.host, runtime.boot].every((v) =>
                /^[a-f0-9]{64}$/.test(v),
              )
            )
              fail("BAD_RUNTIME");
            await c.tx.query(
              "INSERT INTO sched_runtime VALUES(?,?,?,?,NULL,?)",
              id,
              t.id,
              runtime.pid,
              runtime.nonce,
              runtime.sandbox ? "duli-p136-" + id : null,
            );
            await c.tx.query(
              "INSERT INTO sched_runtime_hosts VALUES(?,?,?,?,?)",
              id,
              w.owner_id,
              runtime.host,
              runtime.boot,
              runtime.birth,
            );
          }
          await this.event(c, t.id, "TASK_STARTED", id);
          return {
            authority: this.authority,
            mode: this.mode,
            generation: c.gen,
            taskId: t.id,
            executionId: id,
            workerId: w.id,
            epoch,
            token: tok,
            capability: t.cap,
            input: t.input_text,
          } satisfies Ticket;
        }
        return null;
      };
      const value = await take();
      if (requestId)
        await c.tx.query(
          "INSERT INTO sched_claims VALUES(?,?,?,?)",
          w.id,
          H(s),
          requestId,
          value?.executionId ?? null,
        );
      return value;
    });
  }
  private async guard(c: Context, s: string, k: Ticket) {
    const w = await this.session(c, s);
    if (
      !k ||
      k.authority !== this.authority ||
      k.mode !== this.mode ||
      k.generation !== c.gen ||
      w.id !== k.workerId
    )
      fail("FENCED");
    const [t] = await c.tx.query<T>(
      "SELECT * FROM sched_tasks WHERE id=? AND owner_id=?",
      k.taskId,
      w.owner_id,
    );
    const [x] = await c.tx.query<Exec>(
      "SELECT * FROM sched_executions WHERE id=? AND task_id=? AND worker_id=? AND epoch=? AND token_hash=? AND session_hash=? AND generation=? AND auth_rev=? AND grant_rev=?",
      k.executionId,
      k.taskId,
      w.id,
      k.epoch,
      hashSecret(k.token),
      H(s),
      c.gen,
      Number(w.auth_rev),
      Number(t?.grant_rev ?? 0),
    );
    if (
      !x ||
      !t ||
      !t.enabled ||
      t.current_id !== x.id ||
      Number(t.epoch) !== k.epoch ||
      t.input_text !== k.input ||
      t.cap !== k.capability ||
      !JSON.parse(w.caps).includes(t.cap)
    )
      fail("FENCED");
    if (!(await c.tx.originValid(t.id))) fail("DEVICE_SESSION_REVOKED");
    return { t, x };
  }
  // Redacted, owner-scoped observation. No lease/session/enrollment secrets are returned.
  inspect(owner: string, id: string) {
    this.owner(owner);
    uuid(id);
    return this.run(async (c) => {
      await c.tx.scope(owner);
      const [t] = await c.tx.query<T>(
        "SELECT * FROM sched_tasks WHERE owner_id=? AND id=?",
        owner,
        id,
      );
      if (!t) fail("NOT_FOUND");
      const [x] = await c.tx.query<Exec & { lease_until: number }>(
        "SELECT * FROM sched_executions WHERE id=?",
        t.current_id ?? "",
      );
      const [w] = x
        ? await c.tx.query<W>(
            "SELECT * FROM sched_workers WHERE id=?",
            x.worker_id,
          )
        : [];
      const online =
        !!w?.enabled &&
        !!w.session_hash &&
        w.session_gen === c.gen &&
        Number(w.heartbeat_until) > c.now;
      const leaseTimeValid = !!x && Number(x.lease_until) > c.now;
      const authorized =
        online &&
        leaseTimeValid &&
        !!t.enabled &&
        t.status === "RUNNING" &&
        x.status === "ACTIVE" &&
        x.generation === c.gen &&
        x.session_hash === w!.session_hash &&
        Number(t.deadline_ms) > c.now &&
        !!(
          await c.tx.query(
            "SELECT id FROM sched_executions WHERE id=? AND epoch=? AND auth_rev=? AND grant_rev=?",
            t.current_id,
            Number(t.epoch),
            Number(w!.auth_rev),
            Number(t.grant_rev),
          )
        ).length;
      return {
        taskId: id,
        status: t.status,
        revision: Number(t.revision),
        attempt: t.attempt,
        epoch: Number(t.epoch),
        workerId: x?.worker_id ?? null,
        workerOnline: online,
        leaseTimeValid,
        authorized: authorized && (await c.tx.originValid(t.id)),
        processAlive: null,
        result: t.result_hash,
      };
    });
  }
  private eligible =
    " AND lease_until>@now AND EXISTS(SELECT id FROM sched_tasks WHERE id=? AND status='RUNNING' AND deadline_ms>@now) AND EXISTS(SELECT id FROM sched_workers WHERE id=? AND heartbeat_until>@now)";
  validate(s: string, k: Ticket) {
    return this.run(async (c) => {
      const { t } = await this.guard(c, s, k);
      if (await c.tx.controls()) await this.checkPolicy(c, t);
      if (
        !(
          await c.tx.query(
            "SELECT id FROM sched_executions WHERE id=? AND status='ACTIVE'" +
              this.eligible,
            k.executionId,
            k.taskId,
            k.workerId,
          )
        ).length
      )
        fail("FENCED");
      return true;
    });
  }
  renew(s: string, k: Ticket) {
    return this.run(async (c) => {
      const { t } = await this.guard(c, s, k);
      if (await c.tx.controls()) await this.checkPolicy(c, t);
      if (
        !(
          await c.tx.query(
            "UPDATE sched_executions SET lease_until=@now+? WHERE id=? AND status='ACTIVE'" +
              this.eligible +
              " RETURNING id",
            this.lease,
            k.executionId,
            k.taskId,
            k.workerId,
          )
        ).length
      )
        fail("FENCED");
      return true;
    });
  }
  complete(s: string, k: Ticket, result: string) {
    if (!/^[a-f0-9]{64}$/.test(result)) fail("INVALID_DIGEST");
    return this.run(async (c) => {
      const { t, x } = await this.guard(c, s, k);
      if (t.input_text === "DULI-MIXED-INPUT:" + t.id)
        fail("MIXED_TRUSTED_COMPLETION_REQUIRED");
      await this.checkSource(c, t);
      if (t.status === "RUNNING" && (await c.tx.controls())) {
        const p = await this.checkPolicy(c, t);
        if (
          p?.business_root &&
          !(
            await c.tx.query(
              "SELECT effect_key FROM sched_effects WHERE task_id=? AND effect_key=? AND state='CONFIRMED_SUCCESS'",
              t.id,
              this.effectKey(t, p),
            )
          ).length
        )
          fail("REQUIRED_EFFECT_NOT_CONFIRMED");
      }
      if (
        (await c.tx.controls()) &&
        (
          await c.tx.query(
            "SELECT effect_key FROM sched_effects WHERE effect_key=? AND state<>'CONFIRMED_SUCCESS'",
            this.effectKey(t, await this.policy(c, t)),
          )
        ).length
      )
        fail("EFFECT_UNRESOLVED");
      if (t.status === "SUCCEEDED" && x.status === "SUCCEEDED") {
        if (t.result_hash !== result) fail("RESULT_CONFLICT");
        return { taskId: t.id, result };
      }
      if (
        !(
          await c.tx.query(
            "UPDATE sched_executions SET status='SUCCEEDED',ended_ms=@now WHERE id=? AND status='ACTIVE'" +
              this.eligible +
              " RETURNING id",
            k.executionId,
            k.taskId,
            k.workerId,
          )
        ).length
      )
        fail("FENCED");
      await c.tx.query(
        "UPDATE sched_tasks SET status='SUCCEEDED',result_hash=? WHERE id=?",
        result,
        k.taskId,
      );
      if (await c.tx.checkpoints())
        await c.tx.query(
          "UPDATE sched_recoveries SET status='SUCCEEDED' WHERE task_id=? AND execution_id=? AND status='CLAIMED'",
          k.taskId,
          k.executionId,
        );
      await this.event(c, k.taskId, "TASK_SUCCEEDED", k.executionId);
      if (await c.tx.consistency())
        await createCandidate(c.tx, t.id, k.executionId, result, c.gen, c.now);
      return { taskId: k.taskId, result };
    });
  }
}
