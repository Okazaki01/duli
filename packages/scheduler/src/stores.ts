import type { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";

type Value = string | number | null;
export interface Tx {
  query<T extends object>(sql: string, ...args: Value[]): Promise<T[]>;
  scope(owner: string): Promise<void>;
  events(): Promise<boolean>;
  decisionGuards(): Promise<boolean>;
  requireActor(): Promise<void>;
  actor(): { owner: string; sessionId: string; revision: number } | undefined;
  bindApproval(kind: string, id: string, owner: string): Promise<void>;
  approvalValid(kind: string, id: string): Promise<boolean>;
  security(): Promise<boolean>;
  bindOrigin(task: string, owner: string): Promise<void>;
  originValid(task: string): Promise<boolean>;
  checkpoints(): Promise<boolean>;
  retainAsset(id: string, version: string): Promise<string | null>;
  consistency(): Promise<boolean>;
  controls(): Promise<boolean>;
  assetStamp(id: string, version: string): Promise<string | null>;
  clock(): Promise<number>;
  identity(): Promise<{ authority: string; generation: string }>;
}
export interface Store {
  mode: "local" | "cloud";
  recoveryManaged?: boolean;
  /** Validation only; a successful preflight never grants execution or commits a business result. */
  preflight?<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
}
export function sqliteStore(db: DatabaseSync): Store {
  db.exec("PRAGMA busy_timeout=4000; PRAGMA foreign_keys=ON");
  let tail: Promise<unknown> = Promise.resolve();
  return {
    mode: "local",
    transaction<T>(work: (tx: Tx) => Promise<T>) {
      const run = async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const tx: Tx = {
            query: async <T extends object>(sql: string, ...args: Value[]) =>
              db
                .prepare(
                  sql.replaceAll(
                    "@now",
                    "CAST(round((julianday('now')-2440587.5)*86400000) AS INTEGER)",
                  ),
                )
                .all(...args) as T[],
            scope: async () => {},
            events: async () =>
              !!db
                .prepare(
                  "SELECT name FROM sqlite_master WHERE name='sched_bus_events'",
                )
                .get(),
            requireActor: async () => {},
            decisionGuards: async () =>
              db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name IN ('sched_no_approve_after_reject','sched_no_archive_after_reject')").get()?.n===2,
            actor: () => undefined,
            bindApproval: async () => {},
            approvalValid: async () => true,
            security: async () =>
              !!db
                .prepare(
                  "SELECT name FROM sqlite_master WHERE name='sched_security_head'",
                )
                .get(),
            bindOrigin: async () => {},
            originValid: async () => true,
            checkpoints: async () =>
              !!db
                .prepare(
                  "SELECT name FROM sqlite_master WHERE name='sched_checkpoints'",
                )
                .get(),
            retainAsset: async (id, v) => {
              const r = db
                .prepare(
                  "SELECT v.sha256||':'||a.revision||':'||coalesce((SELECT max(id) FROM audit WHERE asset_id=a.id AND action IN ('trash','restore')),0) stamp FROM versions v JOIN assets a ON a.id=v.asset_id LEFT JOIN retention rt ON rt.asset_id=a.id WHERE a.id=? AND v.id=? AND a.revision=v.seq AND a.deleted_at IS NULL AND v.state='ACTIVE' AND coalesce(rt.state,'retained')='retained'",
                )
                .get(id, v);
              return r ? String(r.stamp) : null;
            },
            consistency: async () =>
              !!db
                .prepare(
                  "SELECT name FROM sqlite_master WHERE name='sched_commands'",
                )
                .get(),
            controls: async () =>
              !!db
                .prepare(
                  "SELECT name FROM sqlite_master WHERE name='sched_effects'",
                )
                .get(),
            assetStamp: async (id, v) => {
              const r = db
                .prepare(
                  "SELECT v.sha256||':'||a.revision||':'||coalesce((SELECT max(id) FROM audit WHERE asset_id=a.id AND action IN ('trash','restore')),0) stamp FROM versions v JOIN assets a ON a.id=v.asset_id WHERE a.id=? AND v.id=? AND v.seq=a.revision AND a.deleted_at IS NULL AND v.state='ACTIVE' AND v.mime<>'application/vnd.duli.protected'",
                )
                .get(id, v);
              return r ? String(r.stamp) : null;
            },
            clock: async () =>
              Number(
                db
                  .prepare(
                    "SELECT round((julianday('now')-2440587.5)*86400000) n",
                  )
                  .get()!.n,
              ),
            identity: async () => ({
              authority: String(
                db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v,
              ),
              generation: String(
                db
                  .prepare("SELECT v FROM meta WHERE k='recoveryGeneration'")
                  .get()!.v,
              ),
            }),
          };
          const result = await work(tx);
          db.exec("COMMIT");
          return result;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      };
      const p = tail.then(run, run);
      tail = p.catch(() => {});
      return p;
    },
  };
}
const observed = new WeakSet<Pool>();
export function pgStore(
  pool: Pool,
  caller?: () =>
    { owner: string; sessionId: string; revision: number } | undefined,
): Store {
  if (!observed.has(pool)) {
    observed.add(pool);
    pool.on("error", () => console.warn("SCHEDULER_POOL_CONNECTION_LOST"));
  }
  return {
    mode: "cloud",
    async transaction<T>(work: (tx: Tx) => Promise<T>) {
      const principal = caller?.();
      const validatedOrigins = new Set<string>(),
        validatedApprovals = new Map<string, [string, string]>();
      const c = await pool.connect();
      let discard = false;
      const lost = () => {
        discard = true;
      };
      c.on("error", lost);
      try {
        await c.query("BEGIN");
        await c.query("SET LOCAL lock_timeout='4s'");
        await c.query("SET LOCAL statement_timeout='8s'");
        await c.query(
          "SELECT singleton FROM hub.sched_head WHERE singleton=1 FOR UPDATE",
        );
        const secured = !!(
          await c.query(
            "SELECT to_regprocedure('hub.security_require_session(text,text,bigint)') f",
          )
        ).rows[0].f;
        if (principal && secured)
          await c.query("SELECT hub.security_require_session($1,$2,$3)", [
            principal.sessionId,
            principal.owner,
            principal.revision,
          ]);
        const tx: Tx = {
          query: async <T extends object>(sql: string, ...args: Value[]) => {
            let n = 0;
            return (
              await c.query<T>(
                sql
                  .replaceAll(
                    "@now",
                    "floor(extract(epoch from clock_timestamp())*1000)::bigint",
                  )
                  .replace(
                    /\bsched_(recovery_commits|tasks|executions|workers|events|head|registry_events|controls|effects|policies|runtime|commands|claims|outbox|inbox|projection|artifacts|archives|checkpoints|checkpoint_heads|checkpoint_pins|recoveries|runtime_hosts|security_head|security_audit|task_origins|extensions|file_roots|tool_grants|approval_devices|bus_types|bus_aggregates|bus_events|bus_deliveries|bus_inbox|bus_consumer_heads|bus_dead|bus_audit|feed_heads|feed|notifications)\b/g,
                    "hub.sched_$1",
                  )
                  .replace(/\?/g, () => "$" + ++n),
                args,
              )
            ).rows;
          },
          events: async () =>
            !!(await c.query("SELECT to_regclass('hub.sched_bus_events') t"))
              .rows[0].t,
          decisionGuards: async () => (await c.query("SELECT count(*)=2 ok FROM pg_trigger WHERE tgenabled IN ('O','A') AND ((tgrelid=to_regclass('hub.sched_artifacts') AND tgname='delivery_no_approve') OR (tgrelid=to_regclass('hub.sched_archives') AND tgname='delivery_no_archive'))")).rows[0].ok,
          requireActor: async () => {
            if (principal && secured)
              await c.query("SELECT hub.security_require_session($1,$2,$3)", [
                principal.sessionId,
                principal.owner,
                principal.revision,
              ]);
          },
          actor: () => principal,
          bindApproval: async (kind, id, owner) => {
            if (principal && secured) {
              if (principal.owner !== owner) throw Error("ACTOR_MISMATCH");
              await c.query(
                "INSERT INTO hub.sched_approval_devices VALUES($1,$2,$3,$4,$5) ON CONFLICT(kind,approval_id) DO UPDATE SET session_id=excluded.session_id,session_revision=excluded.session_revision",
                [kind, id, owner, principal.sessionId, principal.revision],
              );
            }
          },
          approvalValid: async (kind, id) => {
            const valid =
              !secured ||
              (
                await c.query("SELECT hub.security_approval_valid($1,$2) ok", [
                  kind,
                  id,
                ])
              ).rows[0].ok;
            if (valid && secured)
              validatedApprovals.set(kind + ":" + id, [kind, id]);
            return valid;
          },
          security: async () => secured,
          bindOrigin: async (task, owner) => {
            if (secured) {
              if (principal && principal.owner !== owner)
                throw Error("ACTOR_MISMATCH");
              if (!principal) {
                const previous = await c.query(
                  "SELECT session_id FROM hub.sched_task_origins WHERE task_id=$1",
                  [task],
                );
                if (
                  previous.rows[0] &&
                  previous.rows[0].session_id !== "trusted-machine"
                )
                  throw Error("DEVICE_REAUTHENTICATION_REQUIRED");
              }
              await c.query(
                "INSERT INTO hub.sched_task_origins VALUES($1,$2,$3,$4) ON CONFLICT(task_id) DO UPDATE SET session_id=excluded.session_id,session_revision=excluded.session_revision",
                [
                  task,
                  owner,
                  principal?.sessionId ?? "trusted-machine",
                  principal?.revision ?? 0,
                ],
              );
            }
          },
          originValid: async (task) => {
            const valid =
              !secured ||
              (await c.query("SELECT hub.security_origin_valid($1) ok", [task]))
                .rows[0].ok;
            if (valid && secured) validatedOrigins.add(task);
            return valid;
          },
          checkpoints: async () =>
            !!(await c.query("SELECT to_regclass('hub.sched_checkpoints') t"))
              .rows[0].t,
          retainAsset: async (id, v) =>
            (
              await c.query("SELECT hub.sched_retain_asset($1,$2) stamp", [
                id,
                v,
              ])
            ).rows[0].stamp,
          consistency: async () =>
            !!(await c.query("SELECT to_regclass('hub.sched_commands') t"))
              .rows[0].t,
          controls: async () =>
            !!(await c.query("SELECT to_regclass('hub.sched_effects') AS t"))
              .rows[0].t,
          assetStamp: async (id, v) =>
            (
              await c.query(
                secured
                  ? "SELECT hub.sched_retain_asset($1,$2) stamp"
                  : "SELECT hub.sched_asset_stamp($1,$2) stamp",
                [id, v],
              )
            ).rows[0].stamp,
          scope: async (owner) => {
            if (principal && owner !== principal.owner)
              throw Error("ACTOR_MISMATCH");
            await c.query("SELECT set_config('duli.scheduler_scope',$1,true)", [
              owner,
            ]);
          },
          clock: async () =>
            Number(
              (
                await c.query(
                  "SELECT floor(extract(epoch from clock_timestamp())*1000)::bigint n",
                )
              ).rows[0].n,
            ),
          identity: async () =>
            (
              await c.query(
                "SELECT i.id authority,h.generation FROM hub.instance i CROSS JOIN hub.sched_head h WHERE h.singleton=1",
              )
            ).rows[0],
        };
        const result = await work(tx);
        if (principal && secured)
          await c.query("SELECT hub.security_require_session($1,$2,$3)", [
            principal.sessionId,
            principal.owner,
            principal.revision,
          ]);
        for (const task of validatedOrigins)
          if (
            !(await c.query("SELECT hub.security_origin_valid($1) ok", [task]))
              .rows[0].ok
          )
            throw Error("DEVICE_SESSION_REVOKED");
        for (const [kind, id] of validatedApprovals.values())
          if (
            !(
              await c.query("SELECT hub.security_approval_valid($1,$2) ok", [
                kind,
                id,
              ])
            ).rows[0].ok
          )
            throw Error("APPROVAL_DEVICE_REVOKED");
        await c.query("COMMIT");
        return result;
      } catch (e) {
        try {
          await c.query("ROLLBACK");
        } catch {
          discard = true;
        }
        throw e;
      } finally {
        c.release(discard);
        c.removeListener("error", lost);
      }
    },
  };
}
