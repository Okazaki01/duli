import type {
  DiagnosticAlert,
  DiagnosticCheck,
  DiagnosticReport,
  DiagnosticSnapshot,
} from "../../hub-contracts/src/diagnostics";
export type Probe = {
  id: string;
  run?: () => Promise<void>;
  absent?: DiagnosticCheck["state"];
  code?: string;
};
export async function diagnosticProbe(probe: Probe): Promise<DiagnosticCheck> {
  if (!probe.run)
    return {
      id: probe.id,
      state: probe.absent ?? "NOT_CONFIGURED",
      code: probe.code ?? "NOT_CONFIGURED",
      latencyMs: null,
    };
  const start = performance.now();
  try {
    await probe.run();
    return {
      id: probe.id,
      state: "OK",
      code: "CHECK_PASSED",
      latencyMs: Math.round(performance.now() - start),
    };
  } catch {
    return {
      id: probe.id,
      state: "UNAVAILABLE",
      code: probe.id.toUpperCase().replaceAll("-", "_") + "_UNAVAILABLE",
      latencyMs: Math.round(performance.now() - start),
    };
  }
}
export async function collectDiagnosticReport(input: {
  space: "local" | "account";
  snapshot: () => Promise<DiagnosticSnapshot>;
  probes: Probe[];
  extraChecks?: () => Promise<DiagnosticCheck[]>;
  backup: DiagnosticReport["backup"];
  resources?: DiagnosticReport["resources"];
}): Promise<DiagnosticReport> {
  let snapshot: DiagnosticSnapshot | null = null,
    snapshotCode = "OK";
  const [checks, extras] = await Promise.all([
    Promise.all(input.probes.map(diagnosticProbe)),
    input.extraChecks?.() ?? Promise.resolve([]),
    input
      .snapshot()
      .then((x) => {
        snapshot = x;
      })
      .catch((e) => {
        const value = e instanceof Error ? e.message : "";
        // Never disguise authentication failure as a partial successful report.
        if (
          /SESSION|ACTOR|WRONG_OWNER|AUTHORITY_MISMATCH|DEVICE_REVOKED/.test(
            value,
          )
        )
          throw e;
        snapshotCode =
          value === "TASK_CENTER_NOT_ENABLED" ? value : "SCHEDULER_UNAVAILABLE";
      }),
  ]);
  const alerts: DiagnosticAlert[] = [];
  const add = (
    code: string,
    count: number,
    message: string,
    level: DiagnosticAlert["level"] = "warning",
  ) => {
    if (count > 0) {
      const prior = alerts.find((a) => a.code === code);
      if (prior) {
        prior.count = Math.max(prior.count, count);
        if (level === "error") prior.level = "error";
      } else alerts.push({ code, count, message, level });
    }
  };
  const current = snapshot as DiagnosticSnapshot | null;
  if (!current)
    add(
      snapshotCode,
      1,
      snapshotCode === "TASK_CENTER_NOT_ENABLED"
        ? "任务与事件功能尚未启用。"
        : "调度数据暂不可用，请检查执行服务。",
      "error",
    );
  if (current) {
    add(
      "EXPIRED_EXECUTION_LEASE",
      current.metrics.expiredActiveLeases,
      "存在尚未收敛的过期执行租约。",
      "error",
    );
    add(
      "POSSIBLE_TASK_STALL",
      current.metrics.suspectedStalls,
      "部分运行任务执行条件失效或长期没有进度，需要核验。",
    );
    add(
      "EXTERNAL_RESULT_UNRESOLVED",
      current.metrics.unknownOperations,
      "外部操作尚未完成确认，禁止直接重发。",
      "error",
    );
    add(
      "EVENT_DEAD_LETTER",
      current.delivery.dead,
      "事件投递存在死信，请通过既有运维工具核对并处理。",
      "error",
    );
    add(
      "EVENT_LEASE_EXPIRED",
      current.delivery.expiredLeases,
      "消费者投递租约已过期，等待安全回收。",
    );
    if (
      current.delivery.oldestPendingAt !== null &&
      current.sampledAt - current.delivery.oldestPendingAt > 60000
    )
      add(
        "EVENT_BACKLOG",
        current.delivery.pending + current.delivery.leased,
        "事件待投递已超过一分钟。",
      );
    add(
      "WORKER_UNAVAILABLE",
      current.metrics.queued > 0 && current.metrics.workersOnline === 0
        ? current.metrics.queued
        : 0,
      "任务排队中，当前没有在线Worker。",
    );
  }
  const allChecks: DiagnosticCheck[] = [
    ...checks,
    ...extras,
    {
      id: "scheduler",
      state: current
        ? "OK"
        : snapshotCode === "TASK_CENTER_NOT_ENABLED"
          ? "NOT_CONFIGURED"
          : "UNAVAILABLE",
      code: snapshotCode,
      latencyMs: null,
    },
  ];
  for (const check of allChecks)
    if (check.state === "UNAVAILABLE")
      add(check.code, 1, "依赖检查失败：" + check.id, "error");
  if (input.resources && input.resources.rssBytes > 512 * 1024 ** 2)
    add(
      "LOCAL_SERVICE_MEMORY",
      1,
      "当前本机服务进程内存超过512MiB，请核对任务和预览负载。",
    );
  if (
    input.resources?.diskFreeBytes !== null &&
    input.resources?.diskFreeBytes !== undefined &&
    input.resources.diskFreeBytes < 1024 ** 3
  )
    add("LOCAL_DISK_LOW", 1, "本机数据所在磁盘可用空间不足1GiB。", "error");
  return {
    reportVersion: 1,
    generatedAt: Date.now(),
    space: input.space,
    snapshot: current,
    snapshotCode,
    checks: allChecks,
    alerts,
    resources: input.resources ?? null,
    backup: input.backup,
    gates: {
      restrictedMixed: false,
      p1311: "FAIL",
      productionSecurity: "NOT READY",
    },
  };
}

/** The app never releases keys to check health. Only the configured KRS public trust response is probed. */
export async function protectedServiceChecks(
  env: NodeJS.ProcessEnv,
): Promise<DiagnosticCheck[]> {
  const configured = !!env.PROTECTED_DATABASE_URL && !!env.PROTECTED_KRS_URL;
  const kms: DiagnosticCheck = {
    id: "kms",
    state: configured ? "NOT_ASSESSED" : "NOT_CONFIGURED",
    code: configured ? "KMS_CHECK_FROM_KRS_HOST" : "NOT_CONFIGURED",
    latencyMs: null,
  };
  if (!configured)
    return [
      kms,
      {
        id: "krs",
        state: "NOT_CONFIGURED",
        code: "NOT_CONFIGURED",
        latencyMs: null,
      },
    ];
  const start = performance.now();
  try {
    const url = new URL(env.PROTECTED_KRS_URL!);
    const test =
      env.DULI_PROTECTED_TEST === "1" && env.NODE_ENV !== "production";
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === "https:" ||
        (test && url.protocol === "http:" && url.hostname === "127.0.0.1")
      )
    )
      throw Error("INVALID_CONFIG");
    const response = await fetch(
      new URL(url.toString().replace(/\/$/, "") + "/trust"),
      { signal: AbortSignal.timeout(2000), redirect: "error" },
    );
    if (!response.ok || !response.body) throw Error("KRS_UNAVAILABLE");
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 8192) throw Error("KRS_RESPONSE_LIMIT");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const trust = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      mode?: string;
    };
    if (trust.mode !== "TEST-CNG" && trust.mode !== "PRODUCTION")
      throw Error("KRS_TRUST_INVALID");
    return [
      kms,
      {
        id: "krs",
        state: "DEGRADED",
        code:
          trust.mode === "TEST-CNG"
            ? "TEST_KRS_REACHABLE"
            : "KRS_REACHABLE_PRODUCTION_NOT_ASSESSED",
        latencyMs: Math.round(performance.now() - start),
      },
    ];
  } catch {
    return [
      kms,
      {
        id: "krs",
        state: "UNAVAILABLE",
        code: "KRS_UNAVAILABLE",
        latencyMs: Math.round(performance.now() - start),
      },
    ];
  }
}
