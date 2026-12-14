/** Owner-scoped, content-free operational diagnostics. Never an administrator grant. */
export type HealthState =
  | "OK"
  | "DEGRADED"
  | "UNAVAILABLE"
  | "NOT_CONFIGURED"
  | "NOT_ASSESSED"
  | "NOT_APPLICABLE";
export type DiagnosticCheck = {
  id: string;
  state: HealthState;
  code: string;
  latencyMs: number | null;
};
export type DiagnosticAlert = {
  code: string;
  level: "warning" | "error";
  message: string;
  count: number;
};
export type DiagnosticTask = {
  taskId: string;
  traceId: string;
  status: string;
  executionId: string | null;
  workerId: string | null;
  startedAt: number | null;
  leaseUntil: number | null;
  lastEventAt: number | null;
  heartbeatValid: boolean;
  leaseValid: boolean;
  executionValid: boolean;
  suspectedStall: boolean;
};
export type DiagnosticSnapshot = {
  sampledAt: number;
  ownerId: string;
  space: "local" | "account";
  metrics: {
    total: number;
    queued: number;
    running: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    paused: number;
    waitingApproval: number;
    waitingArchive: number;
    successRate: number | null;
    failureRate: number | null;
    meanExecutionMs: number | null;
    p95ExecutionMs: number | null;
    durationSamples: number;
    workersOnline: number;
    workersRegistered: number;
    expiredActiveLeases: number;
    recoveries: number;
    retries: number;
    unknownOperations: number;
    securityDenials: number;
    suspectedStalls: number;
  };
  tasks: DiagnosticTask[];
  workers: Array<{
    workerId: string;
    enabled: boolean;
    heartbeatValid: boolean;
    lastHeartbeatAt: number;
    activeExecutions: number;
    validLeases: number;
  }>;
  delivery: {
    outboxPending: number;
    inboxConsumed: number;
    pending: number;
    leased: number;
    expiredLeases: number;
    dead: number;
    oldestPendingAt: number | null;
  };
  unknown: Array<{
    operationId: string;
    taskId: string;
    state: string;
    updatedAt: number;
  }>;
  security: Array<{
    id: string;
    taskId: string | null;
    action: string;
    reason: string;
    at: number;
  }>;
  failures: Array<{
    taskId: string;
    status: string;
    reason: string;
    at: number;
  }>;
  limits: { rows: number; durationSamples: number; stallAfterMs: number };
};
export type DiagnosticTrace = {
  sampledAt: number;
  resources: {
    inputBytes: number;
    retainedCheckpoints: number;
    externalOperations: number;
    unconfirmedCosts: number;
    remainingBudgetUnits: number | null;
    workerCpuMs: null;
    workerPeakMemoryBytes: null;
  };
  taskId: string;
  traceId: string;
  ownerId: string;
  space: "local" | "account";
  status: string;
  revision: number;
  retryCount: number;
  executionCount: number;
  source: { assetId: string; versionId: string } | null;
  artifactId: string | null;
  archive: { receiptId: string; assetId: string; versionId: string } | null;
  executions: Array<{
    executionId: string;
    workerId: string;
    attempt: number;
    status: string;
    startedAt: number;
    endedAt: number | null;
    durationMs: number;
  }>;
  events: Array<{
    sequence: number;
    executionId: string | null;
    kind: string;
    revision: number;
    at: number;
  }>;
  nextEvent: number | null;
  nextExecution: number | null;
};
export type DiagnosticReport = {
  reportVersion: 1;
  generatedAt: number;
  space: "local" | "account";
  snapshot: DiagnosticSnapshot | null;
  snapshotCode: string;
  checks: DiagnosticCheck[];
  alerts: DiagnosticAlert[];
  resources: {
    scope: "current-local-service";
    rssBytes: number;
    heapUsedBytes: number;
    cpuUserMs: number;
    cpuSystemMs: number;
    uptimeSeconds: number;
    diskFreeBytes: number | null;
  } | null;
  backup: {
    schemaVersion: number | null;
    recoveryBlocked: boolean | null;
    automaticSnapshots: number | null;
    mode: "offline-encrypted-tool" | "operator-managed";
  };
  gates: {
    restrictedMixed: false;
    p1311: "FAIL";
    productionSecurity: "NOT READY";
  };
};
