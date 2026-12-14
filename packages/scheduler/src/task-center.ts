import type {
  TaskDetail,
  TaskPage,
  TaskSummary,
  TaskWorker,
} from "../../hub-contracts/src/task-center";
import type { Tx } from "./stores";
import { createHash } from "node:crypto";

type Row = Record<string, unknown>;
type Context = { tx: Tx; now: number; gen: string };
type Run = <T>(work: (context: Context) => Promise<T>) => Promise<T>;
const ordinary =
  "cap IN ('verify','summarize') AND input_text NOT LIKE 'DULI-MIXED-INPUT:%' AND NOT EXISTS (SELECT 1 FROM sched_policies p WHERE p.task_id=sched_tasks.id AND p.business_root IS NOT NULL)";
export class TaskCenterQueries {
  constructor(
    private run: Run,
    private validateOwner: (owner: string) => void,
  ) {}
  private async scope(c: Context, owner: string) {
    this.validateOwner(owner);
    await c.tx.scope(owner);
    await c.tx.requireActor();
    if (!(await c.tx.events())) throw Error("TASK_CENTER_NOT_ENABLED");
  }
  private async visible(c: Context, t: Row) {
    if (!t.enabled || !(await c.tx.originValid(String(t.id)))) return false;
    const [p] = await c.tx.query<Row>(
      "SELECT * FROM sched_policies WHERE task_id=?",
      t.id as string,
    );
    return (
      !p?.asset_id ||
      (await c.tx.assetStamp(String(p.asset_id), String(p.version_id))) ===
        p.asset_stamp
    );
  }
  private async summary(c: Context, t: Row): Promise<TaskSummary> {
    const permitted = await this.visible(c, t);
    const [x] = await c.tx.query<Row>(
      "SELECT * FROM sched_executions WHERE id=?",
      String(t.current_id ?? ""),
    );
    const [w] = x
      ? await c.tx.query<Row>(
          "SELECT * FROM sched_workers WHERE id=? AND owner_id=?",
          String(x.worker_id),
          String(t.owner_id),
        )
      : [];
    const [cp] = await c.tx.query<Row>(
      "SELECT payload FROM sched_checkpoints WHERE task_id=? AND state='ACTIVE' ORDER BY seq DESC LIMIT 1",
      String(t.id),
    );
    const phases: Record<string, string> = {
      PENDING: "准备中",
      QUEUED: "等待 Worker",
      RUNNING: "正在执行",
      RETRYING: "等待重新执行",
      SUCCEEDED: "已完成，等待交付",
      FAILED: "执行失败",
      EXPIRED: "已超过期限",
      PAUSING: "正在停止并保存进度",
      PAUSED: "已暂停",
      CANCELLING: "正在确认停止",
      CANCELLED: "已取消",
    };
    let progress: number | null = null,
      phase = phases[String(t.status)] ?? "状态待更新";
    try {
      const payload = cp?.payload
        ? (JSON.parse(String(cp.payload)) as {
            stage?: string;
            offset?: number;
          })
        : null;
      if (payload?.stage === "computed") {
        progress = 95;
        phase = "等待提交";
      } else if (
        payload?.stage === "summarizing" &&
        typeof payload.offset === "number"
      ) {
        progress = Math.min(
          94,
          Math.floor(
            (payload.offset / Math.max(1, String(t.input_text).length)) * 94,
          ),
        );
        phase = "正在统计";
      }
    } catch {
      /* A bad checkpoint is never presented as verified progress. */
    }
    if (t.status === "SUCCEEDED") {
      progress = 100;
      phase = "已完成，等待交付";
    }
    if (t.status === "QUEUED" || t.status === "PENDING") {
      progress = 0;
      phase = "等待 Worker";
    }
    if (
      [
        "PAUSING",
        "PAUSED",
        "CANCELLING",
        "CANCELLED",
        "FAILED",
        "EXPIRED",
      ].includes(String(t.status))
    )
      phase = phases[String(t.status)];
    const [candidate] = permitted
      ? await c.tx.query<Row>(
          "SELECT id,grant_rev,generation,content_hash,approval_id,approval_hash,approval_until FROM sched_artifacts WHERE task_id=? AND owner_id=?",
          String(t.id),
          String(t.owner_id),
        )
      : [];
    const artifact =
      candidate &&
      Number(candidate.grant_rev) === Number(t.grant_rev) &&
      candidate.generation === c.gen
        ? candidate
        : undefined;
    let deliveryState: TaskSummary["deliveryState"] = "NONE";
    if (artifact) {
      const archived = await c.tx.query(
        "SELECT receipt_id FROM sched_archives WHERE artifact_id=?",
        String(artifact.id),
      );
      const rejected = await c.tx.query(
        "SELECT command_key FROM sched_commands WHERE task_id=? AND kind='reject-artifact' LIMIT 1",
        String(t.id),
      );
      if (archived.length) {
        phase = "已完成，已归档";
        deliveryState = "ARCHIVED";
      } else if (rejected.length) {
        phase = "已完成，交付已拒绝";
        deliveryState = "REJECTED";
      } else if (t.status === "SUCCEEDED") {
        const valid =
          artifact.approval_id &&
          Number(artifact.approval_until) > c.now &&
          artifact.approval_hash ===
            createHash("sha256")
              .update(
                JSON.stringify([
                  artifact.id,
                  artifact.content_hash,
                  t.grant_rev,
                  c.gen,
                ]),
              )
              .digest("hex") &&
          (await c.tx.approvalValid("artifact", String(artifact.id)));
        phase = valid ? "已批准，等待归档" : "已完成，等待审批";
        deliveryState = valid ? "APPROVED" : "PENDING";
      }
    }
    return {
      taskId: String(t.id),
      title: permitted
        ? String(t.input_text).split(/\r?\n/)[0].trim().slice(0, 80) ||
          "文本校验任务"
        : "访问权限已失效",
      capability: t.cap as TaskSummary["capability"],
      status: t.status as TaskSummary["status"],
      revision: Number(t.revision),
      createdAt: Number(t.created_ms),
      deadlineAt: Number(t.deadline_ms),
      attempt: Number(t.attempt),
      enabled: permitted,
      progress: permitted ? progress : null,
      phase: permitted ? phase : "当前身份无法读取此任务",
      workerId: x ? String(x.worker_id) : null,
      workerOnline:
        !!w?.enabled &&
        !!w.session_hash &&
        w.session_gen === c.gen &&
        Number(w.heartbeat_until) > c.now,
      canCancel:
        permitted &&
        ["RUNNING", "QUEUED", "PAUSED", "PAUSING"].includes(String(t.status)),
      canPause: permitted && ["RUNNING", "QUEUED"].includes(String(t.status)),
      canResume: permitted && t.status === "PAUSED",
      canRetry: permitted && ["FAILED", "EXPIRED"].includes(String(t.status)),
      artifactId: artifact ? String(artifact.id) : null,
      deliveryState,
    };
  }
  list(owner: string, offset = 0, status = "", q = ""): Promise<TaskPage> {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const summaries: TaskSummary[] = [];
      let cursor = offset;
      for (;;) {
        const rows = await c.tx.query<Row>(
          "SELECT * FROM sched_tasks WHERE owner_id=? AND " +
            ordinary +
            (status === "WAITING_APPROVAL"
              ? " AND status='SUCCEEDED' AND EXISTS (SELECT 1 FROM sched_artifacts a WHERE a.task_id=sched_tasks.id AND NOT EXISTS (SELECT 1 FROM sched_archives r WHERE r.artifact_id=a.id)) AND NOT EXISTS (SELECT 1 FROM sched_commands r WHERE r.task_id=sched_tasks.id AND r.kind='reject-artifact')"
              : status
                ? " AND status=?"
                : "") +
            " ORDER BY created_ms DESC,id LIMIT 51 OFFSET ?",
          owner,
          ...(status && status !== "WAITING_APPROVAL" ? [status] : []),
          cursor,
        );
        for (let index = 0; index < Math.min(rows.length, 50); index++) {
          const item = await this.summary(c, rows[index]);
          cursor++;
          if (
            (status !== "WAITING_APPROVAL" ||
              item.deliveryState === "PENDING") &&
            (!q ||
              item.title.toLocaleLowerCase().includes(q.toLocaleLowerCase()) ||
              item.taskId.includes(q))
          )
            summaries.push(item);
          if (summaries.length === 50)
            return {
              items: summaries,
              next: rows.length > index + 1 ? cursor : null,
            };
        }
        if (rows.length <= 50) return { items: summaries, next: null };
      }
    });
  }
  detail(owner: string, id: string, after = 0): Promise<TaskDetail> {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const [t] = await c.tx.query<Row>(
        "SELECT * FROM sched_tasks WHERE owner_id=? AND id=? AND " + ordinary,
        owner,
        id,
      );
      if (!t) throw Error("NOT_FOUND");
      const summary = await this.summary(c, t);
      const [p] = await c.tx.query<Row>(
        "SELECT * FROM sched_policies WHERE task_id=?",
        id,
      );
      const [u] = await c.tx.query<Row>(
        "SELECT * FROM sched_controls WHERE task_id=?",
        id,
      );
      const logs = summary.enabled
        ? await c.tx.query<Row>(
            "SELECT seq,kind,revision,at_ms FROM sched_events WHERE task_id=? AND seq>? ORDER BY seq LIMIT 101",
            id,
            after,
          )
        : [];
      const points = summary.enabled
        ? await c.tx.query<Row>(
            "SELECT id,seq,created_ms,expires_ms,state FROM sched_checkpoints WHERE task_id=? AND owner_id=? ORDER BY seq DESC LIMIT 10",
            id,
            owner,
          )
        : [];
      const input = summary.enabled ? String(t.input_text) : null;
      // Metadata only. Revoked task/source/device grants must not reappear through history.
      const executions = summary.enabled
        ? await c.tx.query<Row>(
            "SELECT id,worker_id,attempt,status,started_ms,ended_ms FROM sched_executions WHERE task_id=? ORDER BY attempt DESC LIMIT 20",
            id,
          )
        : [];
      const [executionTotal] = summary.enabled
        ? await c.tx.query<Row>(
            "SELECT count(*) n FROM sched_executions WHERE task_id=?",
            id,
          )
        : [];
      const [retries] = summary.enabled
        ? await c.tx.query<Row>(
            "SELECT count(*) n FROM sched_commands WHERE owner_id=? AND task_id=? AND kind='retry'",
            owner,
            id,
          )
        : [];
      const approvals = summary.enabled
        ? await c.tx.query<Row>(
            "SELECT seq,kind,created_ms AS at_ms FROM sched_bus_events WHERE owner_id=? AND task_id=? AND kind IN ('TASK_WAITING_APPROVAL','TASK_APPROVED','TASK_REJECTED') ORDER BY seq DESC LIMIT 50",
            owner,
            id,
          )
        : [];
      const [archive] =
        summary.enabled && summary.artifactId
          ? await c.tx.query<Row>(
              "SELECT receipt_id,asset_id,version_id,created_ms FROM sched_archives WHERE artifact_id=?",
              summary.artifactId,
            )
          : [];
      const stats =
        input === null
          ? null
          : { characters: [...input].length, bytes: Buffer.byteLength(input) };
      const verifiedStatistics =
        stats &&
        t.status === "SUCCEEDED" &&
        t.cap === "summarize" &&
        createHash("sha256").update(JSON.stringify(stats)).digest("hex") ===
          t.result_hash;
      const failureLabels: Record<string, string> = {
        WORKER_EXITED: "执行进程意外退出，已确认停止",
        FENCED: "旧执行权限已失效",
        ASSET_CHANGED: "来源版本或权限已变化",
        SOURCE_PERMISSION_CHANGED: "来源访问权限已变化",
        CHECKPOINT_INVALID: "检查点验证失败",
        APPROVAL_EXPIRED: "审批已过期",
        DEVICE_SESSION_REVOKED: "创建任务的设备会话已撤销",
      };
      let failure: string | null = null;
      try {
        const evidence = JSON.parse(String(u?.evidence ?? "{}")) as {
          failureCode?: string;
        };
        failure = evidence.failureCode
          ? (failureLabels[evidence.failureCode] ?? null)
          : null;
      } catch {}
      return {
        ...summary,
        executionHistory: executions.map((x) => ({
          executionId: String(x.id),
          workerId: String(x.worker_id),
          attempt: Number(x.attempt),
          status: String(x.status),
          startedAt: Number(x.started_ms),
          endedAt: x.ended_ms == null ? null : Number(x.ended_ms),
          durationMs: Math.max(
            0,
            Number(x.ended_ms ?? c.now) - Number(x.started_ms),
          ),
        })),
        executionCount: Number(executionTotal?.n ?? 0),
        retryCount: Number(retries?.n ?? 0),
        approvals: approvals.reverse().map((x) => ({
          sequence: Number(x.seq),
          kind: String(x.kind),
          at: Number(x.at_ms),
        })),
        archive: archive
          ? {
              receiptId: String(archive.receipt_id),
              assetId: String(archive.asset_id),
              versionId: String(archive.version_id),
              createdAt: Number(archive.created_ms),
            }
          : null,
        input,
        inputBytes: input === null ? 0 : Buffer.byteLength(input),
        resultHash:
          summary.enabled && t.result_hash ? String(t.result_hash) : null,
        outputSummary: verifiedStatistics ? stats : null,
        source:
          summary.enabled && p?.asset_id
            ? { assetId: String(p.asset_id), versionId: String(p.version_id) }
            : null,
        events: logs.slice(0, 100).map((v) => ({
          sequence: Number(v.seq),
          kind: String(v.kind),
          revision: Number(v.revision),
          at: Number(v.at_ms),
        })),
        eventsNext: logs.length > 100 ? Number(logs[99].seq) : null,
        failureReason: !summary.enabled
          ? "访问授权已失效"
          : t.status === "EXPIRED"
            ? "任务已超过执行期限"
            : (failure ??
              (t.status === "FAILED"
                ? "执行未完成，请查看事件记录并重新核对输入"
                : u?.kind === "recovery"
                  ? "执行进程已中断，核验检查点后可以恢复"
                  : u?.kind === "failure"
                    ? "Worker 已停止，正在确认清理"
                    : null)),
        control: u
          ? {
              status: String(t.status),
              kind: String(u.kind),
              requestedAt: Number(u.requested_ms),
              stoppedAt: u.cleanup_ms == null ? null : Number(u.cleanup_ms),
            }
          : null,
        checkpoints: points.map((v) => ({
          id: String(v.id),
          sequence: Number(v.seq),
          createdAt: Number(v.created_ms),
          expiresAt: Number(v.expires_ms),
          state: String(v.state),
        })),
      };
    });
  }
  workers(owner: string): Promise<{ items: TaskWorker[] }> {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const workers = await c.tx.query<Row>(
        "SELECT id,caps,enabled,session_hash,session_gen,heartbeat_until,last_beat FROM sched_workers WHERE owner_id=? ORDER BY last_beat DESC,id LIMIT 100",
        owner,
      );
      const items: TaskWorker[] = [];
      for (const w of workers) {
        const [x] = await c.tx.query<Row>(
          "SELECT task_id,lease_until FROM sched_executions WHERE worker_id=? AND status='ACTIVE' ORDER BY started_ms DESC LIMIT 1",
          String(w.id),
        );
        items.push({
          workerId: String(w.id),
          capabilities: JSON.parse(String(w.caps)) as string[],
          enabled: !!w.enabled,
          online:
            !!w.enabled &&
            !!w.session_hash &&
            w.session_gen === c.gen &&
            Number(w.heartbeat_until) > c.now,
          lastHeartbeatAt: Number(w.last_beat) || null,
          leaseUntil: x ? Number(x.lease_until) : null,
          taskId: x ? String(x.task_id) : null,
        });
      }
      return { items };
    });
  }
  sourceStamp(owner: string, asset: string, version: string) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const stamp = await c.tx.assetStamp(asset, version);
      if (!stamp) throw Error("ASSET_UNAVAILABLE");
      return stamp;
    });
  }
  queued(owner: string, limit: number) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const rows = await c.tx.query<Row>(
        "SELECT * FROM sched_tasks WHERE owner_id=? AND enabled=1 AND status='QUEUED' AND deadline_ms>@now AND " +
          ordinary +
          " ORDER BY priority DESC,created_ms,id LIMIT 1024",
        owner,
      );
      const ids: string[] = [];
      for (const row of rows) {
        if (await this.visible(c, row)) ids.push(String(row.id));
        if (ids.length >= limit) break;
      }
      return ids;
    });
  }
  boundExecution(
    owner: string,
    task: string,
    worker: string,
    pid: number,
    nonce: string,
  ) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const [x] = await c.tx.query<Row>(
        "SELECT x.id,x.epoch,x.generation FROM sched_tasks t JOIN sched_executions x ON x.id=t.current_id JOIN sched_runtime r ON r.execution_id=x.id WHERE t.id=? AND t.owner_id=? AND x.worker_id=? AND r.pid=? AND r.handle_nonce=?",
        task,
        owner,
        worker,
        pid,
        nonce,
      );
      return x
        ? {
            taskId: task,
            executionId: String(x.id),
            epoch: Number(x.epoch),
            generation: String(x.generation),
          }
        : null;
    });
  }
  retryInput(
    owner: string,
    id: string,
    revision: number,
    requestId?: string,
    newTaskId?: string,
  ) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const [t] = await c.tx.query<Row>(
        "SELECT * FROM sched_tasks WHERE owner_id=? AND id=? AND " + ordinary,
        owner,
        id,
      );
      if (!t) throw Error("NOT_FOUND");
      if (!(await this.visible(c, t))) throw Error("REVOKED");
      let repeated = false;
      if (requestId && newTaskId) {
        const [r] = await c.tx.query<Row>(
          "SELECT request_hash FROM sched_commands WHERE owner_id=? AND kind='retry' AND command_key=?",
          owner,
          requestId,
        );
        if (r) {
          const hash = createHash("sha256")
            .update(JSON.stringify([id, revision, newTaskId]))
            .digest("hex");
          if (r.request_hash !== hash) throw Error("IDEMPOTENCY_CONFLICT");
          repeated = true;
        }
      }
      if (Number(t.revision) !== revision && !repeated)
        throw Error("REVISION_CONFLICT");
      if (!["FAILED", "EXPIRED"].includes(String(t.status)))
        throw Error("ILLEGAL_TRANSITION");
      if (
        (
          await c.tx.query(
            "SELECT effect_key FROM sched_effects WHERE task_id=? AND state<>'UNSENT' LIMIT 1",
            id,
          )
        ).length
      )
        throw Error("EFFECT_UNRESOLVED");
      const [p] = await c.tx.query<Row>(
        "SELECT asset_id,version_id,asset_stamp FROM sched_policies WHERE task_id=?",
        id,
      );
      return {
        input: String(t.input_text),
        capability: t.cap as "verify" | "summarize",
        source: p?.asset_id
          ? {
              assetId: String(p.asset_id),
              versionId: String(p.version_id),
              stamp: String(p.asset_stamp),
            }
          : undefined,
      };
    });
  }
}
