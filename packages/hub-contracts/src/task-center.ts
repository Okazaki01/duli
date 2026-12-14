/** Ordinary task UI contract. Credentials and execution tickets never cross it. */
export type TaskSpace = "local" | "account";
export type OrdinaryCapability = "verify" | "summarize";
export type TaskState =
  | "PENDING"
  | "QUEUED"
  | "RUNNING"
  | "RETRYING"
  | "SUCCEEDED"
  | "FAILED"
  | "EXPIRED"
  | "PAUSING"
  | "PAUSED"
  | "CANCELLING"
  | "CANCELLED";
export type TaskSummary = {
  taskId: string;
  title: string;
  capability: OrdinaryCapability;
  status: TaskState;
  revision: number;
  createdAt: number;
  deadlineAt: number;
  attempt: number;
  enabled: boolean;
  progress: number | null;
  phase: string;
  workerId: string | null;
  workerOnline: boolean;
  canCancel: boolean;
  canPause: boolean;
  canResume: boolean;
  canRetry: boolean;
  artifactId: string | null;
  deliveryState: "NONE" | "PENDING" | "APPROVED" | "REJECTED" | "ARCHIVED";
};
export type TaskWorker = {
  workerId: string;
  online: boolean;
  enabled: boolean;
  capabilities: string[];
  lastHeartbeatAt: number | null;
  leaseUntil: number | null;
  taskId: string | null;
};
export type TaskLog = {
  sequence: number;
  kind: string;
  at: number;
  revision: number;
};
export type TaskDetail = TaskSummary & {
  /** Recent 20 actual executions; full event history remains paginated separately. */
  executionHistory: Array<{
    executionId: string;
    workerId: string;
    attempt: number;
    status: string;
    startedAt: number;
    endedAt: number | null;
    durationMs: number;
  }>;
  executionCount: number;
  /** Explicit retries launched from this task, not lease takeovers or checkpoint resumes. */
  retryCount: number;
  approvals: Array<{ sequence: number; kind: string; at: number }>;
  archive: {
    receiptId: string;
    assetId: string;
    versionId: string;
    createdAt: number;
  } | null;
  input: string | null;
  inputBytes: number;
  resultHash: string | null;
  outputSummary: { characters: number; bytes: number } | null;
  source: { assetId: string; versionId: string } | null;
  events: TaskLog[];
  eventsNext: number | null;
  failureReason: string | null;
  control: {
    status: string;
    kind: string;
    requestedAt: number;
    stoppedAt: number | null;
  } | null;
  checkpoints: Array<{
    id: string;
    sequence: number;
    createdAt: number;
    expiresAt: number;
    state: string;
  }>;
};
export type TaskPage = { items: TaskSummary[]; next: number | null };
export type TaskCenterCapabilities = {
  unavailableReason?: string;
  platform: "desktop" | "web";
  space: TaskSpace;
  enabled: boolean;
  canCreate: boolean;
  canControl: boolean;
  canUseLocalFiles: boolean;
  restrictedMixed: false;
};
export type CreateOrdinaryTask = {
  taskId: string;
  requestId: string;
  capability: OrdinaryCapability;
  input?: string;
  source?: { assetId: string; versionId: string };
};
