import { createHash } from "node:crypto";
import type { Tx } from "./stores";
import type {
  DiagnosticSnapshot,
  DiagnosticTrace,
} from "../../hub-contracts/src/diagnostics";

type Row = Record<string, unknown>;
type Context = { tx: Tx; now: number; gen: string };
type Run = <T>(work: (c: Context) => Promise<T>) => Promise<T>;
export const diagnosticCode = (value: unknown) =>
  typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value)
    ? value
    : "UNSPECIFIED";
const id = (value: string) => {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value))
    throw Error("INVALID_ID");
};
/** Read models only; no tool credentials, input text, object keys or external receipts. */
export class ObservabilityQueries {
  constructor(
    private run: Run,
    private owner: (owner: string) => void,
    private mode: "local" | "cloud",
    private authority: string,
  ) {}
  private async scope(c: Context, owner: string) {
    this.owner(owner);
    await c.tx.scope(owner);
    await c.tx.requireActor();
    if (!(await c.tx.events())) throw Error("TASK_CENTER_NOT_ENABLED");
  }
  private visible() {
    const stamp =
      this.mode === "cloud"
        ? "hub.sched_retain_asset(p.asset_id,p.version_id)"
        : "(SELECT v.sha256||':'||a.revision||':'||coalesce((SELECT max(id) FROM audit WHERE asset_id=a.id AND action IN('trash','restore')),0) FROM versions v JOIN assets a ON a.id=v.asset_id WHERE a.id=p.asset_id AND v.id=p.version_id AND v.seq=a.revision AND a.deleted_at IS NULL AND v.state='ACTIVE' AND v.mime<>'application/vnd.duli.protected')";
    return (
      "t.enabled=1" +
      (this.mode === "cloud" ? " AND hub.security_origin_valid(t.id)" : "") +
      " AND NOT EXISTS (SELECT 1 FROM sched_policies p WHERE p.task_id=t.id AND p.asset_id IS NOT NULL AND (" +
      stamp +
      " IS NULL OR " +
      stamp +
      "<>p.asset_stamp))"
    );
  }
  private cte() {
    return (
      "WITH visible_tasks AS (SELECT t.id,t.owner_id,t.status,t.revision,t.epoch,t.grant_rev,t.deadline_ms,t.current_id,t.created_ms FROM sched_tasks t WHERE t.owner_id=? AND " +
      this.visible() +
      ") "
    );
  }
  private traceId(owner: string, task: string) {
    return (
      "trace-" +
      createHash("sha256")
        .update(JSON.stringify([this.mode, this.authority, owner, task]))
        .digest("hex")
        .slice(0, 32)
    );
  }
  snapshot(owner: string): Promise<DiagnosticSnapshot> {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const query = <T extends object>(
        sql: string,
        ...args: (string | number | null)[]
      ) => c.tx.query<T>(this.cte() + sql, owner, ...args);
      const states = await query<Row>(
        "SELECT status,count(*) n FROM visible_tasks GROUP BY status",
      );
      const counts = Object.fromEntries(
        states.map((v) => [String(v.status), Number(v.n)]),
      );
      const durationRows = await query<Row>(
        "SELECT x.ended_ms-x.started_ms duration FROM sched_executions x JOIN visible_tasks t ON t.id=x.task_id WHERE x.ended_ms IS NOT NULL AND x.ended_ms>=x.started_ms ORDER BY x.ended_ms DESC,x.id LIMIT 1000",
      );
      const durations = durationRows
        .map((v) => Number(v.duration))
        .sort((a, b) => a - b);
      const [retry] = await query<Row>(
        "SELECT count(*) n FROM sched_commands r JOIN visible_tasks t ON t.id=r.task_id WHERE r.owner_id=? AND r.kind='retry'",
        owner,
      );
      const [recovery] = await query<Row>(
        "SELECT count(*) n FROM sched_events e JOIN visible_tasks t ON t.id=e.task_id WHERE e.kind='TASK_RESUMED'",
      );
      const [expired] = await query<Row>(
        "SELECT count(*) n FROM sched_executions x JOIN visible_tasks t ON t.id=x.task_id WHERE x.status='ACTIVE' AND x.lease_until<=@now",
      );
      const [online] = await c.tx.query<Row>(
        "SELECT count(*) n FROM sched_workers WHERE owner_id=? AND enabled=1 AND session_hash IS NOT NULL AND session_gen=? AND heartbeat_until>@now",
        owner,
        c.gen,
      );
      const [registered] = await c.tx.query<Row>(
        "SELECT count(*) n FROM sched_workers WHERE owner_id=?",
        owner,
      );
      const workers = await query<Row>(
        "SELECT w.id,w.enabled,w.session_hash,w.session_gen,w.heartbeat_until,w.last_beat,(SELECT count(*) FROM sched_executions x JOIN visible_tasks t ON t.id=x.task_id WHERE x.worker_id=w.id AND x.status='ACTIVE') active_count,(SELECT count(*) FROM sched_executions x JOIN visible_tasks t ON t.id=x.task_id WHERE x.worker_id=w.id AND x.status='ACTIVE' AND x.lease_until>@now) lease_count FROM sched_workers w WHERE w.owner_id=? ORDER BY w.last_beat DESC,w.id LIMIT 100",
        owner,
      );
      const active = await query<Row>(
        "SELECT t.id,t.status,t.epoch,t.grant_rev,t.deadline_ms,x.id execution_id,x.worker_id,x.status exec_status,x.epoch exec_epoch,x.generation,x.grant_rev exec_grant,x.auth_rev,x.session_hash exec_session,x.started_ms,x.lease_until,w.enabled worker_enabled,w.auth_rev worker_auth,w.session_hash worker_session,w.session_gen,w.heartbeat_until,p.approval_grant,p.approval_generation,p.approval_hash,p.approval_until,p.budget,(SELECT max(e.at_ms) FROM sched_events e WHERE e.task_id=t.id) last_event FROM visible_tasks t LEFT JOIN sched_executions x ON x.id=t.current_id LEFT JOIN sched_workers w ON w.id=x.worker_id LEFT JOIN sched_policies p ON p.task_id=t.id WHERE t.status IN ('RUNNING','QUEUED','RETRYING','PAUSING','CANCELLING','PAUSED') ORDER BY CASE WHEN t.status='RUNNING' THEN 0 WHEN t.status IN ('PAUSING','CANCELLING') THEN 1 WHEN t.status='PAUSED' THEN 2 ELSE 3 END,t.created_ms DESC,t.id LIMIT 100",
      );
      const candidates = await query<Row>(
        "SELECT a.id,a.content_hash,a.approval_id,a.approval_hash,a.approval_until,t.grant_rev," +
          (this.mode === "cloud"
            ? "hub.security_approval_valid('artifact',a.id)"
            : "1") +
          " approval_valid FROM sched_artifacts a JOIN visible_tasks t ON t.id=a.task_id WHERE t.status='SUCCEEDED' AND a.grant_rev=t.grant_rev AND a.generation=? AND NOT EXISTS (SELECT 1 FROM sched_archives r WHERE r.artifact_id=a.id) AND NOT EXISTS (SELECT 1 FROM sched_commands r WHERE r.task_id=t.id AND r.kind='reject-artifact')",
        c.gen,
      );
      let waitingApproval = 0,
        waitingArchive = 0;
      for (const a of candidates) {
        const valid =
          a.approval_id &&
          Number(a.approval_until) > c.now &&
          !!a.approval_valid &&
          a.approval_hash ===
            createHash("sha256")
              .update(
                JSON.stringify([a.id, a.content_hash, a.grant_rev, c.gen]),
              )
              .digest("hex");
        if (valid) waitingArchive++;
        else waitingApproval++;
      }
      const [outbox] = await query<Row>(
        "SELECT count(*) n FROM sched_outbox o JOIN visible_tasks t ON t.id=o.task_id WHERE o.acked_ms IS NULL",
      );
      const [inbox] = await query<Row>(
        "SELECT count(*) n FROM sched_inbox i JOIN visible_tasks t ON t.id=i.task_id",
      );
      const busPredicate =
        "e.owner_id=? AND (e.task_id IS NULL OR EXISTS (SELECT 1 FROM visible_tasks t WHERE t.id=e.task_id))";
      const deliveries = await query<Row>(
        "SELECT d.state,count(*) n FROM sched_bus_deliveries d JOIN sched_bus_events e ON e.event_id=d.event_id WHERE " +
          busPredicate +
          " GROUP BY d.state",
        owner,
      );
      const deliveryCount = Object.fromEntries(
        deliveries.map((v) => [String(v.state), Number(v.n)]),
      );
      const [deliveryAges] = await query<Row>(
        "SELECT min(CASE WHEN d.state IN ('PENDING','LEASED') THEN e.created_ms ELSE NULL END) oldest,count(CASE WHEN d.state='LEASED' AND d.lease_until<=@now THEN 1 ELSE NULL END) expired FROM sched_bus_deliveries d JOIN sched_bus_events e ON e.event_id=d.event_id WHERE " +
          busPredicate,
        owner,
      );
      const unknown = await query<Row>(
        "SELECT o.operation_id,o.effect_key,o.task_id,o.state,o.updated_ms FROM sched_effects o JOIN visible_tasks t ON t.id=o.task_id WHERE o.owner_id=? AND o.state IN ('UNKNOWN','DISPATCHING','SENT') ORDER BY o.updated_ms,o.effect_key LIMIT 100",
        owner,
      );
      const security = await query<Row>(
        "SELECT a.id,a.task_id,a.action,a.reason,a.at_ms FROM sched_security_audit a WHERE a.owner_id=? AND a.outcome='DENY' AND (a.task_id IS NULL OR EXISTS (SELECT 1 FROM visible_tasks t WHERE t.id=a.task_id)) ORDER BY a.seq DESC LIMIT 100",
        owner,
      );
      const failures = await query<Row>(
        "SELECT t.id,t.status,u.evidence,coalesce(u.cleanup_ms,t.created_ms) at_ms FROM visible_tasks t LEFT JOIN sched_controls u ON u.task_id=t.id WHERE (t.status IN ('FAILED','EXPIRED') OR (t.status IN ('PAUSING','PAUSED','CANCELLING') AND u.kind IN ('failure','recovery'))) ORDER BY t.created_ms DESC,t.id LIMIT 100",
      );
      const [unknownCount] = await query<Row>(
        "SELECT count(*) n FROM sched_effects o JOIN visible_tasks t ON t.id=o.task_id WHERE o.owner_id=? AND o.state IN ('UNKNOWN','DISPATCHING','SENT')",
        owner,
      );
      const [securityCount] = await query<Row>(
        "SELECT count(*) n FROM sched_security_audit a WHERE a.owner_id=? AND a.outcome='DENY' AND (a.task_id IS NULL OR EXISTS(SELECT 1 FROM visible_tasks t WHERE t.id=a.task_id))",
        owner,
      );
      const validExecutionSql =
        "x.status='ACTIVE' AND x.lease_until>@now AND w.enabled=1 AND w.session_hash IS NOT NULL AND w.session_gen=? AND w.heartbeat_until>@now AND x.generation=? AND x.epoch=t.epoch AND x.grant_rev=t.grant_rev AND x.auth_rev=w.auth_rev AND x.session_hash=w.session_hash AND t.deadline_ms>@now AND (p.task_id IS NULL OR (p.approval_grant=t.grant_rev AND p.approval_generation=? AND (p.approval_hash='' OR p.approval_until>@now) AND p.budget>0))";
      const [stalled] = await query<Row>(
        "SELECT count(*) n FROM visible_tasks t LEFT JOIN sched_executions x ON x.id=t.current_id LEFT JOIN sched_workers w ON w.id=x.worker_id LEFT JOIN sched_policies p ON p.task_id=t.id WHERE t.status='RUNNING' AND (CASE WHEN " +
          validExecutionSql +
          " THEN 0 ELSE 1 END=1 OR @now-coalesce((SELECT max(e.at_ms) FROM sched_events e WHERE e.task_id=t.id),x.started_ms,t.created_ms)>120000)",
        c.gen,
        c.gen,
        c.gen,
      );
      const terminal =
        (counts.SUCCEEDED ?? 0) + (counts.FAILED ?? 0) + (counts.EXPIRED ?? 0);
      return {
        sampledAt: c.now,
        ownerId: owner,
        space: this.mode === "local" ? "local" : "account",
        metrics: {
          total: Object.values(counts).reduce((a, b) => a + b, 0),
          queued:
            (counts.PENDING ?? 0) +
            (counts.QUEUED ?? 0) +
            (counts.RETRYING ?? 0),
          running: counts.RUNNING ?? 0,
          succeeded: counts.SUCCEEDED ?? 0,
          failed: (counts.FAILED ?? 0) + (counts.EXPIRED ?? 0),
          cancelled: counts.CANCELLED ?? 0,
          paused: counts.PAUSED ?? 0,
          waitingApproval,
          waitingArchive,
          successRate: terminal ? (counts.SUCCEEDED ?? 0) / terminal : null,
          failureRate: terminal
            ? ((counts.FAILED ?? 0) + (counts.EXPIRED ?? 0)) / terminal
            : null,
          meanExecutionMs: durations.length
            ? durations.reduce((a, b) => a + b, 0) / durations.length
            : null,
          p95ExecutionMs: durations.length
            ? durations[Math.ceil(durations.length * 0.95) - 1]
            : null,
          durationSamples: durations.length,
          workersOnline: Number(online.n),
          workersRegistered: Number(registered.n),
          expiredActiveLeases: Number(expired.n),
          recoveries: Number(recovery.n),
          retries: Number(retry.n),
          unknownOperations: Number(unknownCount.n),
          securityDenials: Number(securityCount.n),
          suspectedStalls: Number(stalled.n),
        },
        tasks: active.map((t) => {
          const heartbeatValid =
            !!t.worker_enabled &&
            !!t.worker_session &&
            t.session_gen === c.gen &&
            Number(t.heartbeat_until) > c.now;
          const leaseValid =
            t.exec_status === "ACTIVE" && Number(t.lease_until) > c.now;
          const executionValid =
            leaseValid &&
            heartbeatValid &&
            t.status === "RUNNING" &&
            t.generation === c.gen &&
            Number(t.exec_epoch) === Number(t.epoch) &&
            Number(t.exec_grant) === Number(t.grant_rev) &&
            Number(t.auth_rev) === Number(t.worker_auth) &&
            t.exec_session === t.worker_session &&
            Number(t.deadline_ms) > c.now &&
            (t.approval_grant == null ||
              (Number(t.approval_grant) === Number(t.grant_rev) &&
                t.approval_generation === c.gen &&
                (!t.approval_hash || Number(t.approval_until) > c.now) &&
                Number(t.budget) > 0));
          return {
            taskId: String(t.id),
            traceId: this.traceId(owner, String(t.id)),
            status: String(t.status),
            executionId: t.execution_id ? String(t.execution_id) : null,
            workerId: t.worker_id ? String(t.worker_id) : null,
            startedAt: t.started_ms == null ? null : Number(t.started_ms),
            leaseUntil: t.lease_until == null ? null : Number(t.lease_until),
            lastEventAt: t.last_event == null ? null : Number(t.last_event),
            heartbeatValid,
            leaseValid,
            executionValid,
            suspectedStall:
              t.status === "RUNNING" &&
              (!executionValid ||
                c.now - Number(t.last_event ?? t.started_ms) > 120000),
          };
        }),
        workers: workers.map((w) => ({
          workerId: String(w.id),
          enabled: !!w.enabled,
          heartbeatValid:
            !!w.enabled &&
            !!w.session_hash &&
            w.session_gen === c.gen &&
            Number(w.heartbeat_until) > c.now,
          lastHeartbeatAt: Number(w.last_beat),
          activeExecutions: Number(w.active_count),
          validLeases: Number(w.lease_count),
        })),
        delivery: {
          outboxPending: Number(outbox.n),
          inboxConsumed: Number(inbox.n),
          pending: deliveryCount.PENDING ?? 0,
          leased: deliveryCount.LEASED ?? 0,
          expiredLeases: Number(deliveryAges.expired),
          dead: deliveryCount.DEAD ?? 0,
          oldestPendingAt:
            deliveryAges.oldest == null ? null : Number(deliveryAges.oldest),
        },
        unknown: unknown.map((o) => ({
          operationId: createHash("sha256")
            .update(String(o.operation_id ?? o.effect_key))
            .digest("hex")
            .slice(0, 32),
          taskId: String(o.task_id),
          state: String(o.state),
          updatedAt: Number(o.updated_ms),
        })),
        security: security.map((a) => ({
          id: String(a.id),
          taskId: a.task_id ? String(a.task_id) : null,
          action: diagnosticCode(a.action),
          reason: diagnosticCode(a.reason),
          at: Number(a.at_ms),
        })),
        failures: failures.map((t) => {
          let reason =
            t.status === "EXPIRED"
              ? "TASK_DEADLINE_EXCEEDED"
              : "EXECUTION_NOT_COMPLETED";
          try {
            const e = JSON.parse(String(t.evidence ?? "{}"));
            if (e.failureCode) reason = diagnosticCode(e.failureCode);
          } catch {}
          return {
            taskId: String(t.id),
            status: String(t.status),
            reason,
            at: Number(t.at_ms),
          };
        }),
        limits: { rows: 100, durationSamples: 1000, stallAfterMs: 120000 },
      };
    });
  }
  trace(
    owner: string,
    task: string,
    after = 0,
    executionOffset = 0,
  ): Promise<DiagnosticTrace> {
    id(task);
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(executionOffset) ||
      executionOffset < 0 ||
      executionOffset > 1000000
    )
      throw Error("INVALID_CURSOR");
    return this.run(async (c) => {
      await this.scope(c, owner);
      const query = <T extends object>(
        sql: string,
        ...args: (string | number | null)[]
      ) => c.tx.query<T>(this.cte() + sql, owner, ...args);
      const [t] = await query<Row>(
        "SELECT id,status,revision FROM visible_tasks WHERE id=?",
        task,
      );
      if (!t) throw Error("NOT_FOUND");
      const events = await query<Row>(
        "SELECT e.seq,e.kind,e.revision,e.at_ms,e.execution_id FROM sched_events e JOIN visible_tasks t ON t.id=e.task_id WHERE t.id=? AND e.seq>? ORDER BY e.seq LIMIT 101",
        task,
        after,
      );
      const executions = await query<Row>(
        "SELECT x.id,x.worker_id,x.attempt,x.status,x.started_ms,x.ended_ms FROM sched_executions x JOIN visible_tasks t ON t.id=x.task_id WHERE t.id=? ORDER BY x.attempt,x.id LIMIT 51 OFFSET ?",
        task,
        executionOffset,
      );
      const [total] = await query<Row>(
        "SELECT count(*) n FROM sched_executions x JOIN visible_tasks t ON t.id=x.task_id WHERE t.id=?",
        task,
      );
      const [retries] = await query<Row>(
        "SELECT count(*) n FROM sched_commands r JOIN visible_tasks t ON t.id=r.task_id WHERE t.id=? AND r.kind='retry'",
        task,
      );
      const [resource] = await query<Row>(
        "SELECT " +
          (this.mode === "local"
            ? "length(CAST(s.input_text AS BLOB))"
            : "octet_length(s.input_text)") +
          " input_bytes,(SELECT count(*) FROM sched_checkpoints cp WHERE cp.task_id=t.id AND cp.state<>'PURGED') checkpoints,(SELECT count(*) FROM sched_effects e WHERE e.task_id=t.id) operations,(SELECT count(*) FROM sched_effects e WHERE e.task_id=t.id AND e.cost_status IN ('UNCONFIRMED','POSSIBLY_CHARGED')) unconfirmed FROM sched_tasks s JOIN visible_tasks t ON t.id=s.id WHERE t.id=?",
        task,
      );
      const [p] = await query<Row>(
        "SELECT p.asset_id,p.version_id,p.budget FROM sched_policies p JOIN visible_tasks t ON t.id=p.task_id WHERE t.id=?",
        task,
      );
      const [a] = await query<Row>(
        "SELECT a.id,r.receipt_id,r.asset_id,r.version_id FROM sched_artifacts a JOIN visible_tasks t ON t.id=a.task_id LEFT JOIN sched_archives r ON r.artifact_id=a.id WHERE t.id=? AND a.grant_rev=t.grant_rev AND a.generation=?",
        task,
        c.gen,
      );
      return {
        sampledAt: c.now,
        taskId: task,
        resources: {
          inputBytes: Number(resource.input_bytes),
          retainedCheckpoints: Number(resource.checkpoints),
          externalOperations: Number(resource.operations),
          unconfirmedCosts: Number(resource.unconfirmed),
          remainingBudgetUnits: p?.budget == null ? null : Number(p.budget),
          workerCpuMs: null,
          workerPeakMemoryBytes: null,
        },
        traceId: this.traceId(owner, task),
        ownerId: owner,
        space: this.mode === "local" ? "local" : "account",
        status: String(t.status),
        revision: Number(t.revision),
        retryCount: Number(retries.n),
        executionCount: Number(total.n),
        source: p?.asset_id
          ? { assetId: String(p.asset_id), versionId: String(p.version_id) }
          : null,
        artifactId: a ? String(a.id) : null,
        archive: a?.receipt_id
          ? {
              receiptId: String(a.receipt_id),
              assetId: String(a.asset_id),
              versionId: String(a.version_id),
            }
          : null,
        events: events.slice(0, 100).map((e) => ({
          sequence: Number(e.seq),
          executionId: e.execution_id ? String(e.execution_id) : null,
          kind: diagnosticCode(e.kind),
          revision: Number(e.revision),
          at: Number(e.at_ms),
        })),
        executions: executions.slice(0, 50).map((x) => ({
          executionId: String(x.id),
          workerId: String(x.worker_id),
          attempt: Number(x.attempt),
          status: diagnosticCode(x.status),
          startedAt: Number(x.started_ms),
          endedAt: x.ended_ms == null ? null : Number(x.ended_ms),
          durationMs: Math.max(
            0,
            Number(x.ended_ms ?? c.now) - Number(x.started_ms),
          ),
        })),
        nextEvent: events.length > 100 ? Number(events[99].seq) : null,
        nextExecution: executions.length > 50 ? executionOffset + 50 : null,
      };
    });
  }
}
