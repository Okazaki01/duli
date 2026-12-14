import { useEffect, useRef, useState } from "react";
import {
  Activity,
  Download,
  RefreshCw,
  Search,
  ShieldCheck,
} from "lucide-react";
import type {
  DiagnosticAlert,
  DiagnosticReport,
  DiagnosticTrace,
  HealthState,
} from "../../../../packages/hub-contracts/src/diagnostics";
import {
  AssetRequestError,
  assetApiPath,
  requestAssetApi,
} from "../assets-center/asset-client";
import { useWorkspace } from "../workspace";
import "./diagnostics.css";

type Space = "local" | "account";
type Context = { generation: number; space: Space };

const time = (value: number | null) =>
  value === null || !Number.isFinite(value)
    ? "—"
    : new Date(value).toLocaleString("zh-CN", { hour12: false });
const duration = (value: number | null) =>
  value === null || !Number.isFinite(value)
    ? "—"
    : value < 1000
      ? `${Math.round(value)} 毫秒`
      : `${(value / 1000).toFixed(2)} 秒`;
const percent = (value: number | null) =>
  value === null || !Number.isFinite(value)
    ? "—"
    : `${(value * 100).toFixed(1)}%`;
const size = (value: number | null) =>
  value === null || !Number.isFinite(value)
    ? "未核对"
    : `${(value / 1024 / 1024).toFixed(1)} MiB`;
const stateNames: Record<HealthState, string> = {
  OK: "正常",
  DEGRADED: "异常",
  UNAVAILABLE: "不可用",
  NOT_CONFIGURED: "未配置",
  NOT_ASSESSED: "未核对",
  NOT_APPLICABLE: "不适用",
};
const checkNames: Record<string, string> = {
  database: "数据库",
  storage: "存储",
  worker: "Worker",
  bus: "事件总线",
  sqlite: "本机数据库",
  postgres: "账号数据库",
  s3: "对象存储",
};
const isAuthFailure = (error: unknown) =>
  error instanceof AssetRequestError &&
  ([401, 403, 409].includes(error.status) || error.code === "ACCOUNT_CHANGED");
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "暂时无法读取，请稍后重试。";

// Copy only contract fields. This prevents an unexpected server field from entering an export.
function reportDto(report: DiagnosticReport): DiagnosticReport {
  const s = report.snapshot;
  return {
    reportVersion: report.reportVersion,
    generatedAt: report.generatedAt,
    space: report.space,
    snapshot: s && {
      sampledAt: s.sampledAt,
      ownerId: s.ownerId,
      space: s.space,
      metrics: {
        total: s.metrics.total,
        queued: s.metrics.queued,
        running: s.metrics.running,
        succeeded: s.metrics.succeeded,
        failed: s.metrics.failed,
        cancelled: s.metrics.cancelled,
        paused: s.metrics.paused,
        waitingApproval: s.metrics.waitingApproval,
        waitingArchive: s.metrics.waitingArchive,
        successRate: s.metrics.successRate,
        failureRate: s.metrics.failureRate,
        meanExecutionMs: s.metrics.meanExecutionMs,
        p95ExecutionMs: s.metrics.p95ExecutionMs,
        durationSamples: s.metrics.durationSamples,
        workersOnline: s.metrics.workersOnline,
        workersRegistered: s.metrics.workersRegistered,
        expiredActiveLeases: s.metrics.expiredActiveLeases,
        recoveries: s.metrics.recoveries,
        retries: s.metrics.retries,
        unknownOperations: s.metrics.unknownOperations,
        securityDenials: s.metrics.securityDenials,
        suspectedStalls: s.metrics.suspectedStalls,
      },
      tasks: s.tasks.map(
        ({
          taskId,
          traceId,
          status,
          executionId,
          workerId,
          startedAt,
          leaseUntil,
          lastEventAt,
          heartbeatValid,
          leaseValid,
          executionValid,
          suspectedStall,
        }) => ({
          taskId,
          traceId,
          status,
          executionId,
          workerId,
          startedAt,
          leaseUntil,
          lastEventAt,
          heartbeatValid,
          leaseValid,
          executionValid,
          suspectedStall,
        }),
      ),
      workers: s.workers.map(
        ({
          workerId,
          enabled,
          heartbeatValid,
          lastHeartbeatAt,
          activeExecutions,
          validLeases,
        }) => ({
          workerId,
          enabled,
          heartbeatValid,
          lastHeartbeatAt,
          activeExecutions,
          validLeases,
        }),
      ),
      delivery: {
        outboxPending: s.delivery.outboxPending,
        inboxConsumed: s.delivery.inboxConsumed,
        pending: s.delivery.pending,
        leased: s.delivery.leased,
        expiredLeases: s.delivery.expiredLeases,
        dead: s.delivery.dead,
        oldestPendingAt: s.delivery.oldestPendingAt,
      },
      unknown: s.unknown.map(({ operationId, taskId, state, updatedAt }) => ({
        operationId,
        taskId,
        state,
        updatedAt,
      })),
      security: s.security.map(({ id, taskId, action, reason, at }) => ({
        id,
        taskId,
        action,
        reason,
        at,
      })),
      failures: s.failures.map(({ taskId, status, reason, at }) => ({
        taskId,
        status,
        reason,
        at,
      })),
      limits: {
        rows: s.limits.rows,
        durationSamples: s.limits.durationSamples,
        stallAfterMs: s.limits.stallAfterMs,
      },
    },
    snapshotCode: report.snapshotCode,
    checks: report.checks.map(({ id, state, code, latencyMs }) => ({
      id,
      state,
      code,
      latencyMs,
    })),
    alerts: report.alerts.map(({ code, level, message, count }) => ({
      code,
      level,
      message,
      count,
    })),
    resources: report.resources && {
      scope: report.resources.scope,
      rssBytes: report.resources.rssBytes,
      heapUsedBytes: report.resources.heapUsedBytes,
      cpuUserMs: report.resources.cpuUserMs,
      cpuSystemMs: report.resources.cpuSystemMs,
      uptimeSeconds: report.resources.uptimeSeconds,
      diskFreeBytes: report.resources.diskFreeBytes,
    },
    backup: {
      schemaVersion: report.backup.schemaVersion,
      recoveryBlocked: report.backup.recoveryBlocked,
      automaticSnapshots: report.backup.automaticSnapshots,
      mode: report.backup.mode,
    },
    gates: {
      restrictedMixed: report.gates.restrictedMixed,
      p1311: report.gates.p1311,
      productionSecurity: report.gates.productionSecurity,
    },
  };
}
function traceDto(trace: DiagnosticTrace): DiagnosticTrace {
  return {
    sampledAt: trace.sampledAt,
    resources: {
      inputBytes: trace.resources.inputBytes,
      retainedCheckpoints: trace.resources.retainedCheckpoints,
      externalOperations: trace.resources.externalOperations,
      unconfirmedCosts: trace.resources.unconfirmedCosts,
      remainingBudgetUnits: trace.resources.remainingBudgetUnits,
      workerCpuMs: null,
      workerPeakMemoryBytes: null,
    },
    taskId: trace.taskId,
    traceId: trace.traceId,
    ownerId: trace.ownerId,
    space: trace.space,
    status: trace.status,
    revision: trace.revision,
    retryCount: trace.retryCount,
    executionCount: trace.executionCount,
    source: trace.source && {
      assetId: trace.source.assetId,
      versionId: trace.source.versionId,
    },
    artifactId: trace.artifactId,
    archive: trace.archive && {
      receiptId: trace.archive.receiptId,
      assetId: trace.archive.assetId,
      versionId: trace.archive.versionId,
    },
    executions: trace.executions.map(
      ({
        executionId,
        workerId,
        attempt,
        status,
        startedAt,
        endedAt,
        durationMs,
      }) => ({
        executionId,
        workerId,
        attempt,
        status,
        startedAt,
        endedAt,
        durationMs,
      }),
    ),
    events: trace.events.map(
      ({ sequence, executionId, kind, revision, at }) => ({
        sequence,
        executionId,
        kind,
        revision,
        at,
      }),
    ),
    nextEvent: trace.nextEvent,
    nextExecution: trace.nextExecution,
  };
}
function saveJson(name: string, value: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
function uniqueAlerts(alerts: DiagnosticAlert[]) {
  const byCode = new Map<string, DiagnosticAlert>();
  for (const alert of alerts) {
    const old = byCode.get(alert.code);
    if (!old) byCode.set(alert.code, alert);
    else
      byCode.set(alert.code, {
        ...(old.level === "warning" && alert.level === "error" ? alert : old),
        count: Math.max(old.count, alert.count),
      });
  }
  return [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
}
function mergeTrace(
  old: DiagnosticTrace,
  next: DiagnosticTrace,
): DiagnosticTrace {
  const events = new Map(old.events.map((entry) => [entry.sequence, entry]));
  next.events.forEach((entry) => events.set(entry.sequence, entry));
  const executions = new Map(
    old.executions.map((entry) => [entry.executionId, entry]),
  );
  next.executions.forEach((entry) => executions.set(entry.executionId, entry));
  return {
    ...next,
    events: [...events.values()].sort((a, b) => a.sequence - b.sequence),
    executions: [...executions.values()],
  };
}

export default function DiagnosticsCenter() {
  const workspace = useWorkspace();
  const desktop = workspace.state.runtime?.mode === "desktop";
  const [space, setSpace] = useState<Space>(desktop ? "local" : "account");
  const [contextVersion, setContextVersion] = useState(0);
  const [accountHint, setAccountHint] = useState("");
  const [contextMessage, setContextMessage] = useState("");
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  const [reportError, setReportError] = useState("");
  const [reportLoading, setReportLoading] = useState(true);
  const [traceInput, setTraceInput] = useState("");
  const [trace, setTrace] = useState<DiagnosticTrace | null>(null);
  const [traceError, setTraceError] = useState("");
  const [traceLoading, setTraceLoading] = useState(false);
  const [integrityBusy, setIntegrityBusy] = useState(false);
  const [integrityResult, setIntegrityResult] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const generation = useRef(0);
  const spaceRef = useRef(space);
  const mounted = useRef(true);
  const account = useRef<string | undefined>(undefined);
  const reportRef = useRef<DiagnosticReport | null>(null);
  const traceRef = useRef<DiagnosticTrace | null>(null);
  const reportRequest = useRef<AbortController | null>(null);
  const traceRequest = useRef<AbortController | null>(null);
  const integrityRequest = useRef<AbortController | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const selection = useRef(0);
  const context = (): Context => ({
    generation: generation.current,
    space: spaceRef.current,
  });
  const current = (ctx: Context) =>
    mounted.current &&
    generation.current === ctx.generation &&
    spaceRef.current === ctx.space;
  const assertCurrent = (ctx: Context) => {
    if (!current(ctx)) throw new Error("空间已变化，请重新操作。");
  };
  function clearContext(next: Space, message = "", reload = true) {
    generation.current++;
    spaceRef.current = next;
    reportRequest.current?.abort();
    traceRequest.current?.abort();
    integrityRequest.current?.abort();
    exportRequest.current?.abort();
    reportRequest.current =
      traceRequest.current =
      integrityRequest.current =
      exportRequest.current =
        null;
    account.current = undefined;
    reportRef.current = null;
    traceRef.current = null;
    selection.current++;
    setSpace(next);
    setAccountHint("");
    setContextMessage(message);
    setReport(null);
    setReportError("");
    setReportLoading(reload);
    setTraceInput("");
    setTrace(null);
    setTraceError("");
    setTraceLoading(false);
    setIntegrityBusy(false);
    setIntegrityResult("");
    setExportBusy(false);
    if (reload) setContextVersion((value) => value + 1);
  }
  function rejectAuthority(error: unknown, ctx: Context) {
    if (!current(ctx) || !isAuthFailure(error)) return false;
    clearContext(
      ctx.space,
      "身份或访问权限已变化，旧报告和追踪已清除。请确认当前空间后刷新。",
      false,
    );
    setReportError(errorText(error));
    return true;
  }
  async function verifyAccount(ctx: Context, signal: AbortSignal) {
    const result = await requestAssetApi<{ accountId: string }>(
      "/session-info",
      "GET",
      undefined,
      signal,
    );
    assertCurrent(ctx);
    if (
      !result.accountId ||
      (account.current && account.current !== result.accountId)
    )
      throw new AssetRequestError(409, "ACCOUNT_CHANGED", "账号已变化。");
    account.current = result.accountId;
    setAccountHint(result.accountId);
    return result.accountId;
  }
  async function api<T>(
    ctx: Context,
    path: string,
    method: string,
    data: unknown,
    signal: AbortSignal,
  ) {
    assertCurrent(ctx);
    let expected: string | undefined;
    if (ctx.space === "local") {
      if (!desktop)
        throw new AssetRequestError(
          403,
          "LOCAL_ONLY",
          "本机诊断仅可在 Windows 桌面端使用。",
        );
      const handshake = await fetch(assetApiPath + "/local/session", {
        method: "POST",
        headers: {
          "X-Duli-Client": "AssetCenter",
          "Content-Type": "application/json",
        },
        body: "{}",
        signal,
      });
      if (!handshake.ok)
        throw new AssetRequestError(
          handshake.status,
          "LOCAL_AUTH",
          "本机身份握手失败。",
        );
    } else expected = await verifyAccount(ctx, signal);
    assertCurrent(ctx);
    const value = await requestAssetApi<T>(
      (ctx.space === "local" ? "/local" : "") + path,
      method,
      data,
      signal,
      expected,
    );
    assertCurrent(ctx);
    if (ctx.space === "account") {
      const latest = await verifyAccount(ctx, signal);
      if (latest !== expected)
        throw new AssetRequestError(409, "ACCOUNT_CHANGED", "账号已变化。");
    }
    assertCurrent(ctx);
    return value;
  }
  async function loadReport(force = false) {
    if (reportRequest.current && !force) return;
    reportRequest.current?.abort();
    const controller = new AbortController();
    reportRequest.current = controller;
    const ctx = context();
    setReportLoading(true);
    try {
      const value = await api<DiagnosticReport>(
        ctx,
        "/diagnostics",
        "GET",
        undefined,
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        !current(ctx) ||
        reportRequest.current !== controller
      )
        return;
      if (
        value.space !== ctx.space ||
        (value.snapshot && value.snapshot.space !== ctx.space)
      )
        throw new AssetRequestError(
          409,
          "SCOPE_CHANGED",
          "报告空间与当前空间不一致。",
        );
      const safe = reportDto(value);
      reportRef.current = safe;
      setReport(safe);
      setReportError("");
      setContextMessage("");
      // Completed tasks are not necessarily in the overview's bounded active list.
      // Revalidate any open trace independently so a revoked cached trace disappears.
      const selected = traceRef.current;
      const selectedGeneration = selection.current;
      if (selected) {
        try {
          await api<DiagnosticTrace>(
            ctx,
            `/diagnostics/trace/${encodeURIComponent(selected.taskId)}?after=0&executionOffset=0`,
            "GET",
            undefined,
            controller.signal,
          );
        } catch (error) {
          if (
            !controller.signal.aborted &&
            current(ctx) &&
            selectedGeneration === selection.current
          ) {
            if (error instanceof AssetRequestError && error.status === 404) {
              traceRef.current = null;
              setTrace(null);
              setTraceError("任务不存在或访问权限已失效，旧追踪已清除。");
            } else if (!rejectAuthority(error, ctx))
              setTraceError("追踪核权暂不可用，请刷新后重试。");
          }
        }
      }
    } catch (error) {
      if (
        controller.signal.aborted ||
        !current(ctx) ||
        reportRequest.current !== controller
      )
        return;
      if (!rejectAuthority(error, ctx)) setReportError(errorText(error));
    } finally {
      if (reportRequest.current === controller) {
        reportRequest.current = null;
        if (current(ctx)) setReportLoading(false);
      }
    }
  }
  async function loadTrace(id: string, more = false) {
    const taskId = id.trim();
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(taskId)) {
      setTraceError("请输入有效的任务 UUID。");
      return;
    }
    const previous = more ? traceRef.current : null;
    if (
      more &&
      (!previous ||
        previous.taskId !== taskId ||
        (previous.nextEvent === null && previous.nextExecution === null))
    )
      return;
    traceRequest.current?.abort();
    const controller = new AbortController();
    traceRequest.current = controller;
    const ctx = context();
    const chosen = ++selection.current;
    if (!more) {
      traceRef.current = null;
      setTrace(null);
      setTraceInput(taskId);
    }
    setTraceLoading(true);
    setTraceError("");
    const after = previous
      ? (previous.nextEvent ?? previous.events.at(-1)?.sequence ?? 0)
      : 0;
    const executionOffset = previous
      ? (previous.nextExecution ?? previous.executions.length)
      : 0;
    try {
      const value = await api<DiagnosticTrace>(
        ctx,
        `/diagnostics/trace/${encodeURIComponent(taskId)}?after=${after}&executionOffset=${executionOffset}`,
        "GET",
        undefined,
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        !current(ctx) ||
        selection.current !== chosen
      )
        return;
      if (
        value.space !== ctx.space ||
        value.taskId.toLowerCase() !== taskId.toLowerCase()
      )
        throw new AssetRequestError(
          409,
          "SCOPE_CHANGED",
          "追踪与当前任务或空间不一致。",
        );
      let safe = traceDto(value);
      if (
        previous &&
        (previous.revision !== safe.revision ||
          previous.traceId !== safe.traceId)
      ) {
        safe = traceDto(
          await api<DiagnosticTrace>(
            ctx,
            `/diagnostics/trace/${encodeURIComponent(taskId)}?after=0&executionOffset=0`,
            "GET",
            undefined,
            controller.signal,
          ),
        );
        if (
          controller.signal.aborted ||
          !current(ctx) ||
          selection.current !== chosen
        )
          return;
        traceRef.current = safe;
        setTrace(safe);
        setTraceError("任务在分页期间发生变化，已重新读取首批追踪。");
        return;
      }
      const result = previous ? mergeTrace(previous, safe) : safe;
      traceRef.current = result;
      setTrace(result);
    } catch (error) {
      if (
        controller.signal.aborted ||
        !current(ctx) ||
        selection.current !== chosen
      )
        return;
      if (error instanceof AssetRequestError && error.status === 404) {
        clearContext(
          ctx.space,
          "任务不存在或访问权限已变化，旧报告和追踪已清除。",
          false,
        );
        setReportError(errorText(error));
      } else if (!rejectAuthority(error, ctx)) setTraceError(errorText(error));
    } finally {
      if (traceRequest.current === controller) {
        traceRequest.current = null;
        if (current(ctx) && selection.current === chosen)
          setTraceLoading(false);
      }
    }
  }
  async function checkIntegrity() {
    if (spaceRef.current !== "local" || !desktop || integrityRequest.current)
      return;
    const controller = new AbortController();
    integrityRequest.current = controller;
    const ctx = context();
    setIntegrityBusy(true);
    setIntegrityResult("");
    try {
      const value = await api<{ ok: boolean }>(
        ctx,
        "/diagnostics/check-integrity",
        "POST",
        {},
        controller.signal,
      );
      if (current(ctx) && !controller.signal.aborted)
        setIntegrityResult(
          value.ok === true
            ? "本机数据库 quick_check 通过。"
            : "完整性检查未通过。请保留现有数据并排查。",
        );
    } catch (error) {
      if (
        current(ctx) &&
        !controller.signal.aborted &&
        !rejectAuthority(error, ctx)
      )
        setIntegrityResult(`完整性检查未完成：${errorText(error)}`);
    } finally {
      if (integrityRequest.current === controller) {
        integrityRequest.current = null;
        if (current(ctx)) setIntegrityBusy(false);
      }
    }
  }
  async function exportCurrent(kind: "report" | "trace") {
    const value = kind === "report" ? reportRef.current : traceRef.current;
    if (!value || exportRequest.current) return;
    const ctx = context();
    const controller = new AbortController();
    exportRequest.current = controller;
    setExportBusy(true);
    try {
      // Re-read the resource immediately before exporting: session identity alone
      // does not prove that a previously visible task is still authorized.
      let fresh: DiagnosticReport | DiagnosticTrace;
      if (kind === "report") {
        const latest = await api<DiagnosticReport>(
          ctx,
          "/diagnostics",
          "GET",
          undefined,
          controller.signal,
        );
        if (
          latest.space !== ctx.space ||
          (latest.snapshot && latest.snapshot.space !== ctx.space)
        )
          throw new AssetRequestError(
            409,
            "SCOPE_CHANGED",
            "报告空间与当前空间不一致。",
          );
        fresh = reportDto(latest);
      } else {
        const selected = value as DiagnosticTrace;
        const latest = await api<DiagnosticTrace>(
          ctx,
          `/diagnostics/trace/${encodeURIComponent(selected.taskId)}?after=0&executionOffset=0`,
          "GET",
          undefined,
          controller.signal,
        );
        if (
          latest.space !== ctx.space ||
          latest.taskId.toLowerCase() !== selected.taskId.toLowerCase()
        )
          throw new AssetRequestError(
            409,
            "SCOPE_CHANGED",
            "追踪与当前任务或空间不一致。",
          );
        if (
          latest.traceId !== selected.traceId ||
          latest.ownerId !== selected.ownerId
        )
          throw new AssetRequestError(409, "SCOPE_CHANGED", "追踪身份已变化。");
        fresh = traceDto(selected);
      }
      assertCurrent(ctx);
      if (
        controller.signal.aborted ||
        (kind === "report" ? reportRef.current : traceRef.current) !== value
      )
        return;
      const date = new Date().toISOString().replace(/[:.]/g, "-");
      saveJson(
        `独砺-${kind === "report" ? "诊断报告" : "任务追踪"}-${ctx.space}-${date}.json`,
        kind === "report"
          ? reportDto(fresh as DiagnosticReport)
          : traceDto(fresh as DiagnosticTrace),
      );
    } catch (error) {
      if (current(ctx) && !controller.signal.aborted) {
        if (
          kind === "trace" &&
          error instanceof AssetRequestError &&
          error.status === 404
        ) {
          clearContext(
            ctx.space,
            "任务不存在或访问权限已变化，旧报告和追踪已清除。",
            false,
          );
          setReportError(errorText(error));
        } else if (!rejectAuthority(error, ctx)) {
          if (kind === "report")
            setReportError(`导出失败：${errorText(error)}`);
          else setTraceError(`导出失败：${errorText(error)}`);
        }
      }
    } finally {
      if (exportRequest.current === controller) {
        exportRequest.current = null;
        if (current(ctx)) setExportBusy(false);
      }
    }
  }
  useEffect(() => {
    mounted.current = true;
    const onAccountChange = () => {
      if (spaceRef.current === "account")
        clearContext("account", "账号已变化，旧报告和追踪已清除。", true);
    };
    window.addEventListener("duli-account-changed", onAccountChange);
    return () => {
      mounted.current = false;
      generation.current++;
      reportRequest.current?.abort();
      traceRequest.current?.abort();
      integrityRequest.current?.abort();
      exportRequest.current?.abort();
      window.removeEventListener("duli-account-changed", onAccountChange);
    };
  }, []);
  useEffect(() => {
    if (!desktop && spaceRef.current === "local") clearContext("account");
  }, [desktop]);
  useEffect(() => {
    void loadReport();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadReport();
    }, 10000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadReport();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      reportRequest.current?.abort();
      reportRequest.current = null;
    };
  }, [space, contextVersion]);

  const snapshot = report?.snapshot;
  const metrics = snapshot?.metrics;
  const alerts = report ? uniqueAlerts(report.alerts) : [];
  const metricCards = metrics
    ? [
        ["任务总数", metrics.total, "当前可访问任务；撤权任务不计入"],
        ["排队中", metrics.queued, "等待执行"],
        ["执行中", metrics.running, "当前任务"],
        ["已成功", metrics.succeeded, "任务数"],
        ["失败 / 超时", metrics.failed, "任务数"],
        ["已取消", metrics.cancelled, "任务数"],
        ["已暂停", metrics.paused, "任务数"],
        ["待审批", metrics.waitingApproval, "交付状态"],
        ["待归档", metrics.waitingArchive, "交付状态"],
        [
          "成功率 / 失败率",
          `${percent(metrics.successRate)} / ${percent(metrics.failureRate)}`,
          "分母：已结束的成功、失败及超时任务",
        ],
        [
          "平均执行耗时",
          duration(metrics.meanExecutionMs),
          `最近 1000 次实际执行样本，当前 ${metrics.durationSamples} 次`,
        ],
        [
          "P95 执行耗时",
          duration(metrics.p95ExecutionMs),
          `最近 1000 次实际执行样本，当前 ${metrics.durationSamples} 次`,
        ],
      ]
    : [];
  return (
    <div className="diagnostics-center">
      <header className="dc-heading">
        <div>
          
          <h1>诊断中心</h1>
          <p>查看当前空间的任务运行、依赖健康和恢复状态。</p>
        </div>
        <div className="dc-heading-actions">
          <span>可见时每 10 秒更新</span>
          <button
            onClick={() => void loadReport(true)}
            disabled={reportLoading}
          >
            <RefreshCw size={14} />
            刷新
          </button>
          <button
            onClick={() => void exportCurrent("report")}
            disabled={!report || exportBusy}
          >
            <Download size={14} />
            导出报告
          </button>
        </div>
      </header>
      <nav className="dc-scope" aria-label="诊断空间">
        {desktop && (
          <button
            className={space === "local" ? "selected" : ""}
            aria-pressed={space === "local"}
            onClick={() => {
              if (spaceRef.current !== "local") clearContext("local");
            }}
          >
            本机空间
          </button>
        )}
        <button
          className={space === "account" ? "selected" : ""}
          aria-pressed={space === "account"}
          onClick={() => {
            if (spaceRef.current !== "account") clearContext("account");
          }}
        >
          账号空间
        </button>
        <span>
          {space === "local"
            ? "Windows 本机"
            : accountHint
              ? `当前账号 ${accountHint}`
              : "由服务端确认当前账号"}
        </span>
      </nav>
      {contextMessage && (
        <div className="dc-context" role="status">
          {contextMessage}
        </div>
      )}
      {reportError && (
        <div className="dc-error" role="alert">
          {reportError}
          {report && " 显示的是上次读取的报告，可刷新重试。"}
        </div>
      )}
      {reportLoading && !report && (
        <div className="dc-empty" role="status">
          正在读取诊断报告…
        </div>
      )}
      {!reportLoading && !report && (
        <div className="dc-empty">
          <h2>暂时无法读取诊断</h2>
          <p>请检查当前空间与连接，然后刷新。账号空间需要登录。</p>
          <button onClick={() => void loadReport(true)}>重试</button>
        </div>
      )}
      {report && (
        <>
          <div className="dc-report-meta">
            报告生成于 {time(report.generatedAt)}
            {snapshot && ` · 采样于 ${time(snapshot.sampledAt)}`} ·
            数据限于当前空间，不包含任务输入正文
          </div>
          {alerts.length > 0 && (
            <section className="dc-alerts" aria-label="诊断告警">
              {alerts.map((alert) => (
                <div className={"dc-alert " + alert.level} key={alert.code}>
                  <strong>
                    {alert.level === "error" ? "异常" : "提醒"} · {alert.code}
                  </strong>
                  <span>
                    {alert.message}（{alert.count}）
                  </span>
                </div>
              ))}
            </section>
          )}
          {!snapshot && (
            <div className="dc-empty">
              <h2>
                {/NOT_ENABLED|DISABLED|MIGRATION_REQUIRED/i.test(
                  report.snapshotCode,
                )
                  ? "任务诊断尚未启用"
                  : "任务统计暂不可用"}
              </h2>
              <p>
                状态：{report.snapshotCode}
                。请先检查后台任务的启用和服务状态；下方仍显示可用的依赖与备份信息。
              </p>
            </div>
          )}
          {metrics && (
            <section className="dc-section">
              <div className="dc-section-title">
                <div>
                  
                  <h2>任务概览</h2>
                </div>
                <span>当前空间 · {time(snapshot!.sampledAt)}</span>
              </div>
              <div className="dc-metrics">
                {metricCards.map(([label, value, hint]) => (
                  <article className="dc-metric" key={String(label)}>
                    <span>{label}</span>
                    <strong>{value}</strong>
                    <small>{hint}</small>
                  </article>
                ))}
              </div>
            </section>
          )}
          <div className="dc-columns">
            <section className="dc-panel">
              <div className="dc-section-title">
                <div>
                  
                  <h2>依赖健康</h2>
                </div>
                <ShieldCheck size={17} />
              </div>
              {report.checks.length ? (
                <div className="dc-list">
                  {report.checks.map((check) => (
                    <div className="dc-check" key={check.id}>
                      <div>
                        <strong>
                          {checkNames[check.id.toLowerCase()] ?? check.id}
                        </strong>
                        <small>
                          {check.code}
                          {check.latencyMs !== null
                            ? ` · ${duration(check.latencyMs)}`
                            : ""}
                        </small>
                      </div>
                      <span
                        className={
                          "dc-pill " +
                          (check.state === "OK"
                            ? "good"
                            : check.state === "DEGRADED" ||
                                check.state === "UNAVAILABLE"
                              ? "bad"
                              : "neutral")
                        }
                      >
                        {stateNames[check.state] ?? check.state}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="dc-blank">暂无依赖检查结果。</p>
              )}
              <p className="dc-hint">
                未配置、未核对和不适用不代表健康通过；检查状态以本次报告为准。
              </p>
            </section>
            <section className="dc-panel">
              <div className="dc-section-title">
                <div>
                  
                  <h2>执行状态</h2>
                </div>
                <Activity size={17} />
              </div>
              {metrics && snapshot ? (
                <>
                  <div className="dc-inline-stats">
                    <div>
                      <strong>
                        {metrics.workersOnline} / {metrics.workersRegistered}
                      </strong>
                      <span>在线 / 已登记 Worker</span>
                    </div>
                    <div>
                      <strong>{metrics.expiredActiveLeases}</strong>
                      <span>已过期活动租约</span>
                    </div>
                    <div>
                      <strong>
                        {metrics.recoveries} / {metrics.retries}
                      </strong>
                      <span>恢复 / 重试</span>
                    </div>
                  </div>
                  <p className="dc-hint">
                    心跳表示进程近期在线；租约表示领取期限；执行权是数据库中当前执行条件的快照。工具调用每次仍须独立核权，诊断结果不授予执行权限。
                  </p>
                  {snapshot.workers.length ? (
                    <div className="dc-list">
                      {snapshot.workers.map((worker) => (
                        <div className="dc-worker" key={worker.workerId}>
                          <strong>{worker.workerId}</strong>
                          <span>
                            {worker.enabled ? "已启用" : "已停用"} · 心跳
                            {worker.heartbeatValid ? "有效" : "无效"} ·{" "}
                            {time(worker.lastHeartbeatAt)}
                          </span>
                          <small>
                            活动执行 {worker.activeExecutions} · 有效租约{" "}
                            {worker.validLeases}
                          </small>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="dc-blank">暂无 Worker 记录。</p>
                  )}
                </>
              ) : (
                <p className="dc-blank">任务统计暂不可用。</p>
              )}
            </section>
          </div>
          {snapshot && (
            <>
              <section className="dc-panel dc-section">
                <div className="dc-section-title">
                  <div>
                    
                    <h2>运行与疑似停滞</h2>
                  </div>
                  <span>
                    点击任务查看追踪 · 最多显示 {snapshot.limits.rows} 条
                  </span>
                </div>
                {snapshot.tasks.length ? (
                  <div className="dc-tasks">
                    {snapshot.tasks.map((task) => (
                      <button
                        key={task.taskId}
                        className="dc-task"
                        onClick={() => {
                          void loadTrace(task.taskId);
                          document
                            .getElementById("diagnostic-trace")
                            ?.scrollIntoView({
                              behavior: "smooth",
                              block: "start",
                            });
                        }}
                      >
                        <div>
                          <strong>{task.taskId}</strong>
                          <span
                            className={
                              "dc-pill " +
                              (task.suspectedStall ? "bad" : "neutral")
                            }
                          >
                            {task.suspectedStall ? "疑似停滞" : task.status}
                          </span>
                        </div>
                        <small>
                          Worker {task.workerId ?? "—"} · 执行{" "}
                          {task.executionId ?? "—"}
                        </small>
                        <small>
                          心跳 {task.heartbeatValid ? "有效" : "无效"} · 租约{" "}
                          {task.leaseValid ? "有效" : "无效"} · 执行权{" "}
                          {task.executionValid ? "有效" : "无效"}
                        </small>
                        <small>
                          最近事件 {time(task.lastEventAt)} · 租约至{" "}
                          {time(task.leaseUntil)}
                        </small>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="dc-blank">当前没有运行或疑似停滞的任务。</p>
                )}
                <p className="dc-hint">
                  疑似停滞阈值 {duration(snapshot.limits.stallAfterMs)}
                  ；这是诊断提示，不自动改变任务状态。
                </p>
              </section>
              <div className="dc-columns dc-section">
                <section className="dc-panel">
                  <div className="dc-section-title">
                    <div>
                      
                      <h2>投递与事件总线</h2>
                    </div>
                  </div>
                  <div className="dc-facts">
                    <span>
                      Outbox 待发送 <b>{snapshot.delivery.outboxPending}</b>
                    </span>
                    <span>
                      Inbox 已消费 <b>{snapshot.delivery.inboxConsumed}</b>
                    </span>
                    <span>
                      总线待处理 pending <b>{snapshot.delivery.pending}</b>
                    </span>
                    <span>
                      总线已租用 <b>{snapshot.delivery.leased}</b>
                    </span>
                    <span>
                      总线过期租约 <b>{snapshot.delivery.expiredLeases}</b>
                    </span>
                    <span>
                      总线死信 dead <b>{snapshot.delivery.dead}</b>
                    </span>
                  </div>
                  <p className="dc-hint">
                    最早待处理：{time(snapshot.delivery.oldestPendingAt)}
                  </p>
                </section>
                <section className="dc-panel">
                  <div className="dc-section-title">
                    <div>
                      
                      <h2>未知结果</h2>
                    </div>
                    <span>
                      共 {snapshot.metrics.unknownOperations} 条 · 展示{" "}
                      {snapshot.unknown.length} 条
                    </span>
                  </div>
                  {snapshot.unknown.length ? (
                    <div className="dc-list">
                      {snapshot.unknown.map((entry) => (
                        <div className="dc-record" key={entry.operationId}>
                          <strong>
                            {entry.state} · 操作指纹 {entry.operationId}
                          </strong>
                          <span>任务 {entry.taskId}</span>
                          <small>{time(entry.updatedAt)}</small>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="dc-blank">暂无 结果待确认 操作。</p>
                  )}
                </section>
              </div>
              <div className="dc-columns dc-section">
                <section className="dc-panel">
                  <div className="dc-section-title">
                    <div>
                      
                      <h2>安全拒绝</h2>
                    </div>
                    <span>
                      共 {snapshot.metrics.securityDenials} 条 · 展示{" "}
                      {snapshot.security.length} 条
                    </span>
                  </div>
                  {snapshot.security.length ? (
                    <div className="dc-list">
                      {snapshot.security.map((entry) => (
                        <div className="dc-record" key={entry.id}>
                          <strong>
                            {entry.action} · {entry.reason}
                          </strong>
                          <span>任务 {entry.taskId ?? "—"}</span>
                          <small>{time(entry.at)}</small>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="dc-blank">暂无安全拒绝记录。</p>
                  )}
                </section>
                <section className="dc-panel">
                  <div className="dc-section-title">
                    <div>
                      
                      <h2>失败原因摘要</h2>
                    </div>
                    <span>最近记录</span>
                  </div>
                  {snapshot.failures.length ? (
                    <div className="dc-list">
                      {snapshot.failures.map((entry, index) => (
                        <div
                          className="dc-record"
                          key={`${entry.taskId}-${entry.at}-${index}`}
                        >
                          <strong>
                            {entry.status} · {entry.reason}
                          </strong>
                          <span>任务 {entry.taskId}</span>
                          <small>{time(entry.at)}</small>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="dc-blank">暂无失败记录。</p>
                  )}
                </section>
              </div>
            </>
          )}
          <section className="dc-panel dc-section" id="diagnostic-trace">
            <div className="dc-section-title">
              <div>
                
                <h2>任务追踪</h2>
              </div>
              <span>仅查询当前空间可访问的任务</span>
            </div>
            <form
              className="dc-trace-form"
              onSubmit={(event) => {
                event.preventDefault();
                void loadTrace(traceInput);
              }}
            >
              <label htmlFor="dc-task-id">任务 UUID</label>
              <input
                id="dc-task-id"
                value={traceInput}
                onChange={(event) => setTraceInput(event.target.value)}
                placeholder="输入任务 ID"
                autoComplete="off"
              />
              <button type="submit" disabled={traceLoading}>
                <Search size={14} />
                查询
              </button>
              <button
                type="button"
                disabled={!trace || traceLoading || exportBusy}
                onClick={() => void exportCurrent("trace")}
              >
                <Download size={14} />
                导出已加载追踪
              </button>
            </form>
            <p className="dc-hint">
              追踪为查询时的快照；再次查询可刷新。导出仅包含当前已加载的事件和执行记录。
            </p>
            {traceError && (
              <div className="dc-error" role="alert">
                {traceError}
              </div>
            )}
            {traceLoading && !trace && (
              <p className="dc-blank" role="status">
                正在读取追踪…
              </p>
            )}
            {!trace && !traceLoading && (
              <p className="dc-blank">输入任务 ID，或选择上方的活动任务。</p>
            )}
            {trace && (
              <div className="dc-trace">
                <p className="dc-hint">
                  任务资源记录：输入 {trace.resources.inputBytes} 字节 ·
                  保留检查点 {trace.resources.retainedCheckpoints} · 外部操作{" "}
                  {trace.resources.externalOperations} · 费用待确认{" "}
                  {trace.resources.unconfirmedCosts} · 剩余预算单位{" "}
                  {trace.resources.remainingBudgetUnits ?? "未设置"}
                  。单Worker历史CPU/峰值内存尚未采集；下方为当前本机服务进程资源。
                </p>
                <div className="dc-trace-meta">
                  <div>
                    <small>任务 / TRACE</small>
                    <strong>{trace.taskId}</strong>
                    <span>{trace.traceId}</span>
                    <span>采样时间 {time(trace.sampledAt)}</span>
                  </div>
                  <div>
                    <small>状态 / 版本</small>
                    <strong>
                      {trace.status} · {trace.revision}
                    </strong>
                    <span>
                      重试 {trace.retryCount} · 执行 {trace.executionCount}
                    </span>
                  </div>
                </div>
                <div className="dc-relations">
                  <span>
                    来源资料：
                    {trace.source
                      ? `${trace.source.assetId} / 版本 ${trace.source.versionId}`
                      : "无"}
                  </span>
                  <span>候选产物：{trace.artifactId ?? "无"}</span>
                  <span>
                    归档交付：
                    {trace.archive
                      ? `保存记录 ${trace.archive.receiptId} · 资料 ${trace.archive.assetId} / 版本 ${trace.archive.versionId}`
                      : "无"}
                  </span>
                </div>
                <div className="dc-trace-columns">
                  <div>
                    <h3>
                      事件记录 <small>{trace.events.length} 条已加载</small>
                    </h3>
                    {trace.events.length ? (
                      trace.events.map((entry) => (
                        <div className="dc-record" key={entry.sequence}>
                          <strong>
                            #{entry.sequence} · {entry.kind}
                          </strong>
                          <span>
                            版本 {entry.revision} · 执行{" "}
                            {entry.executionId ?? "—"}
                          </span>
                          <small>{time(entry.at)}</small>
                        </div>
                      ))
                    ) : (
                      <p className="dc-blank">暂无事件。</p>
                    )}
                  </div>
                  <div>
                    <h3>
                      实际执行 <small>{trace.executions.length} 条已加载</small>
                    </h3>
                    {trace.executions.length ? (
                      trace.executions.map((entry) => (
                        <div className="dc-record" key={entry.executionId}>
                          <strong>
                            第 {entry.attempt} 次 · {entry.status}
                          </strong>
                          <span>
                            执行 {entry.executionId} · Worker {entry.workerId}
                          </span>
                          <small>
                            开始 {time(entry.startedAt)} · 结束{" "}
                            {time(entry.endedAt)} · {duration(entry.durationMs)}
                          </small>
                        </div>
                      ))
                    ) : (
                      <p className="dc-blank">暂无执行记录。</p>
                    )}
                  </div>
                </div>
                {(trace.nextEvent !== null || trace.nextExecution !== null) && (
                  <button
                    className="dc-more"
                    disabled={traceLoading}
                    onClick={() => void loadTrace(trace.taskId, true)}
                  >
                    {traceLoading ? "加载中…" : "加载更多事件与执行记录"}
                  </button>
                )}
              </div>
            )}
          </section>
          <section className="dc-panel dc-section">
            <div className="dc-section-title">
              <div>
                
                <h2>备份与恢复</h2>
              </div>
              <span>
                {report.backup.mode === "offline-encrypted-tool"
                  ? "本机离线加密工具"
                  : "由服务运维管理"}
              </span>
            </div>
            {space === "local" ? (
              <div className="dc-facts">
                <span>
                  本机 Schema <b>{report.backup.schemaVersion ?? "未核对"}</b>
                </span>
                <span>
                  自动升级快照{" "}
                  <b>
                    {report.backup.automaticSnapshots === null
                      ? "未核对"
                      : `${report.backup.automaticSnapshots} 个`}
                  </b>
                </span>
                <span>
                  恢复阻塞{" "}
                  <b>
                    {report.backup.recoveryBlocked === null
                      ? "未核对"
                      : report.backup.recoveryBlocked
                        ? "是"
                        : "否"}
                  </b>
                </span>
              </div>
            ) : (
              <p className="dc-hint">
                账号空间的备份与恢复由服务部署方管理，本机 Schema
                和自动升级快照不适用。
              </p>
            )}
            <p className="dc-hint">
              学习数据备份不包含 Hub 资产、任务或其二进制对象。恢复 Hub
              必须离线操作，不支持通过 HTTP 热覆盖。
            </p>
            {space === "local" && desktop && (
              <div className="dc-backup-actions">
                <button
                  disabled={integrityBusy}
                  onClick={() => void checkIntegrity()}
                >
                  {integrityBusy ? "检查中…" : "检查本机数据库完整性"}
                </button>
                <button onClick={() => void workspace.exportData()}>
                  导出本机学习备份
                </button>
                {integrityResult && (
                  <span role="status">{integrityResult}</span>
                )}
              </div>
            )}
            <details className="dc-guide">
              <summary>查看离线备份与恢复说明</summary>
              <p>
                关闭使用该本机空间的应用和协调器。在源码工作区根目录使用 Node
                24，填写不重叠的绝对路径；快照目录必须全新。密钥不包含在快照中，需保留当前可用的
                Windows 身份与密钥。
              </p>
              <pre>
                {
                  'node --import tsx scripts/hub-backup.mjs snapshot "<本机hub绝对目录>" "<全新快照绝对目录>"\nnode --import tsx scripts/hub-backup.mjs recover "<本机hub绝对目录>" "<快照绝对目录>"'
                }
              </pre>
              <p>
                recover 默认只生成校验后的暂存目录；核对后再于同一命令末尾加{" "}
                <code>--apply</code> 切换，原库保留。中断并出现
                RESTORE_INTERRUPTED 时，用相同路径以 resume 代替
                recover。账号空间需由部署方协同备份数据库、对象、密钥与授权状态。
              </p>
            </details>
          </section>
          {report.resources && (
            <section className="dc-panel dc-section">
              <div className="dc-section-title">
                <div>
                  
                  <h2>当前本机服务资源</h2>
                </div>
                <span>仅当前服务进程</span>
              </div>
              <div className="dc-facts">
                <span>
                  进程内存 RSS <b>{size(report.resources.rssBytes)}</b>
                </span>
                <span>
                  堆内存 <b>{size(report.resources.heapUsedBytes)}</b>
                </span>
                <span>
                  磁盘剩余 <b>{size(report.resources.diskFreeBytes)}</b>
                </span>
                <span>
                  运行时长{" "}
                  <b>{duration(report.resources.uptimeSeconds * 1000)}</b>
                </span>
                <span>
                  CPU 用户 / 系统累计{" "}
                  <b>
                    {duration(report.resources.cpuUserMs)} /{" "}
                    {duration(report.resources.cpuSystemMs)}
                  </b>
                </span>
              </div>
            </section>
          )}
          <div className="dc-gates">
            受限混合任务：{report.gates.restrictedMixed ? "已启用" : "关闭"} ·
            P1.3.11：{report.gates.p1311} · 生产安全：
            {report.gates.productionSecurity}
          </div>
        </>
      )}
    </div>
  );
}
