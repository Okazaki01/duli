import { useEffect, useRef, useState } from "react";
import {
  Activity,
  CheckCircle2,
  FileText,
  RefreshCw,
  Search,
} from "lucide-react";
import type {
  CreateOrdinaryTask,
  OrdinaryCapability,
  TaskCenterCapabilities,
  TaskDetail,
  TaskLog,
  TaskPage,
  TaskSpace,
  TaskState,
  TaskSummary,
  TaskWorker,
} from "../../../../packages/hub-contracts/src/task-center";
import { useWorkspace } from "../workspace";
import { TaskDeliveries } from "../assets-center/TaskDeliveries";
import {
  AssetRequestError,
  assetApiPath,
  digestAssetFile,
  requestAssetApi,
} from "../assets-center/asset-client";
import type { Asset, Detail, Version } from "../assets-center/types";
import "./task-center.css";

const stateNames: Record<TaskState, string> = {
  PENDING: "待处理",
  QUEUED: "排队中",
  RUNNING: "执行中",
  RETRYING: "重试中",
  SUCCEEDED: "已完成",
  FAILED: "失败",
  EXPIRED: "已超时",
  PAUSING: "暂停中",
  PAUSED: "已暂停",
  CANCELLING: "停止中",
  CANCELLED: "已取消",
};
const eventNames: Record<string, string> = {
  TASK_CREATED: "任务已创建",
  TASK_QUEUED: "任务已排队",
  TASK_STARTED: "任务开始执行",
  TASK_PROGRESS: "任务进度更新",
  TASK_PAUSING: "正在暂停",
  TASK_PAUSED: "任务已暂停",
  TASK_RESUMED: "任务已恢复",
  TASK_RETRYING: "任务重试中",
  TASK_CANCELLING: "正在停止",
  TASK_CANCELLED: "任务已取消",
  TASK_SUCCEEDED: "任务执行完成",
  TASK_FAILED: "任务执行失败",
  TASK_EXPIRED: "任务已超时",
  TASK_REVOKED: "执行授权已撤销",
  TASK_REAUTHORIZED: "执行授权已恢复",
  EXECUTION_STOP_CONFIRMED: "执行停止已确认",
  WORKER_CONTROL_ACK: "工作进程已收到停止请求",
  CLEANUP_TIMEOUT_UNCONFIRMED: "停止清理超时，尚未确认",
  RECOVERY_BLOCKED: "恢复受阻",
  CHECKPOINT_STORED: "执行进度已保存",
  POLICY_CHANGED: "输入与执行条件已更新",
  TASK_WAITING_APPROVAL: "等待交付审批",
  TASK_APPROVED: "交付已获批准",
  ARTIFACT_APPROVED: "交付已获批准",
  TASK_REJECTED: "交付已拒绝",
};
const deliveryNames: Record<TaskSummary["deliveryState"], string> = {
  NONE: "暂无交付",
  PENDING: "等待审批",
  APPROVED: "已批准待归档",
  REJECTED: "交付已拒绝",
  ARCHIVED: "交付已归档",
};
const executionNames: Record<string, string> = {
  ACTIVE: "执行中",
  FENCED: "执行权已失效",
  SUCCEEDED: "已完成",
};
const actionNames = {
  cancel: "取消任务",
  pause: "暂停",
  resume: "恢复",
  retry: "重试",
  revoke: "撤销执行授权",
} as const;
type Action = keyof typeof actionNames;
type InputMode = "text" | "file" | "asset";
type PendingCreate = {
  taskId: string;
  requestId: string;
  operationId: string;
  source?: { assetId: string; versionId: string };
};
type PendingAction = {
  taskId: string;
  action: Action;
  revision: number;
  requestId: string;
};

const when = (value: number | null) =>
  value === null || !Number.isFinite(value)
    ? "—"
    : new Date(value).toLocaleString("zh-CN", { hour12: false });
function duration(value: number) {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1000) return `${Math.round(value)} 毫秒`;
  let seconds = Math.floor(value / 1000);
  const days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  return [
    days ? `${days} 天` : "",
    hours ? `${hours} 小时` : "",
    minutes ? `${minutes} 分` : "",
    seconds || (!days && !hours && !minutes) ? `${seconds} 秒` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
const capabilityName = (capability: OrdinaryCapability) =>
  capability === "verify" ? "文本完整性校验" : "文本统计校验";
const fileAllowed = (name: string) => /\.(txt|md|csv)$/i.test(name);
const usableVersion = (version: Version) =>
  version.state === "ACTIVE" &&
  !version.protected &&
  fileAllowed(version.filename) &&
  Number(version.size_bytes) > 0 &&
  Number(version.size_bytes) <= 65536;
function mergeEvents(old: TaskLog[], incoming: TaskLog[]) {
  const entries = new Map(old.map((event) => [event.sequence, event]));
  incoming.forEach((event) => entries.set(event.sequence, event));
  return [...entries.values()].sort((a, b) => a.sequence - b.sequence);
}
function errorMessage(error: unknown) {
  if (error instanceof AssetRequestError && error.status === 409)
    return `${error.message} 数据可能已变化，已重新读取，请核对后重试。`;
  return error instanceof Error ? error.message : "操作未完成，请重试。";
}

export default function TaskCenter() {
  const workspace = useWorkspace();
  const desktop = workspace.state.runtime?.mode === "desktop";
  const [scope, setScope] = useState<TaskSpace>(desktop ? "local" : "account");
  const [contextVersion, setContextVersion] = useState(0);
  const [accountHint, setAccountHint] = useState("");
  const [capabilities, setCapabilities] =
    useState<TaskCenterCapabilities | null>(null);
  const [capError, setCapError] = useState("");
  const [listError, setListError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [workerError, setWorkerError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [connection, setConnection] = useState("定时更新");
  const [tick, setTick] = useState(0);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [offset, setOffset] = useState(0);
  const [previousOffsets, setPreviousOffsets] = useState<number[]>([]);
  const [page, setPage] = useState<TaskPage | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [workers, setWorkers] = useState<TaskWorker[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createCapability, setCreateCapability] =
    useState<OrdinaryCapability>("verify");
  const [inputMode, setInputMode] = useState<InputMode>("text");
  const [input, setInput] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [uploadMessage, setUploadMessage] = useState("");
  const [assetQuery, setAssetQuery] = useState("");
  const [assetOffset, setAssetOffset] = useState(0);
  const [assetPrevious, setAssetPrevious] = useState<number[]>([]);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [assetNext, setAssetNext] = useState<number | null>(null);
  const [assetDetail, setAssetDetail] = useState<Detail | null>(null);
  const [versionId, setVersionId] = useState("");
  const [assetLoading, setAssetLoading] = useState(false);
  const [assetError, setAssetError] = useState("");

  const epoch = useRef(0);
  const scopeRef = useRef(scope);
  const contextIdentity = useRef({});
  const renderIdentity = contextIdentity.current;
  const mounted = useRef(true);
  const identity = useRef<Promise<string> | null>(null);
  const boundAccount = useRef<string | undefined>(undefined);
  const active = useRef<AbortController | null>(null);
  const actionLock = useRef(false);
  const detailRef = useRef<TaskDetail | null>(null);
  const selectionRef = useRef<string | null>(null);
  const assetSelection = useRef(0);
  const pendingCreate = useRef<PendingCreate | null>(null);
  const pendingAction = useRef<PendingAction | null>(null);
  const pendingReads = useRef(new Set<AbortController>());
  const refreshQueued = useRef(false);

  const refresh = () => setTick((value) => value + 1);
  const requestRefresh = () => {
    if (pendingReads.current.size) refreshQueued.current = true;
    else refresh();
  };
  const trackRead = (controller: AbortController) => {
    pendingReads.current.add(controller);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      pendingReads.current.delete(controller);
      if (
        !pendingReads.current.size &&
        refreshQueued.current &&
        mounted.current
      ) {
        refreshQueued.current = false;
        refresh();
      }
    };
  };
  const current = (generation: number, expected: TaskSpace) =>
    mounted.current &&
    epoch.current === generation &&
    scopeRef.current === expected;

  function resetContext(next: TaskSpace, message = "") {
    epoch.current++;
    scopeRef.current = next;
    contextIdentity.current = {};
    active.current?.abort();
    active.current = null;
    actionLock.current = false;
    identity.current = null;
    boundAccount.current = undefined;
    pendingCreate.current = null;
    pendingAction.current = null;
    assetSelection.current++;
    refreshQueued.current = false;
    detailRef.current = null;
    selectionRef.current = null;
    setScope(next);
    setContextVersion((value) => value + 1);
    setAccountHint("");
    setCapabilities(null);
    setCapError("");
    setListError("");
    setDetailError("");
    setWorkerError("");
    setActionError("");
    setNotice(message);
    setConnection("定时更新");
    setPage(null);
    setWorkers([]);
    setSelectedId(null);
    setDetail(null);
    setOffset(0);
    setPreviousOffsets([]);
    setListLoading(true);
    setDetailLoading(false);
    setBusy(false);
    setCreateOpen(false);
    setInputMode("text");
    setInput("");
    setFile(null);
    setUploadMessage("");
    setAssetQuery("");
    setAssetOffset(0);
    setAssetPrevious([]);
    setAssets([]);
    setAssetNext(null);
    setAssetDetail(null);
    setVersionId("");
    setAssetError("");
    setAssetLoading(false);
  }

  async function api<T>(
    uri: string,
    method = "GET",
    data?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const generation = epoch.current;
    const requestedScope = scope;
    const check = () => {
      if (
        contextIdentity.current !== renderIdentity ||
        !current(generation, requestedScope)
      )
        throw Error("空间已切换，请重新操作。");
    };
    try {
      check();
      let expected: string | undefined;
      if (requestedScope === "local") {
        if (!desktop) throw Error("本机任务仅可在 Windows 桌面端使用。");
        const handshake = await fetch(assetApiPath + "/local/session", {
          method: "POST",
          headers: {
            "X-Duli-Client": "AssetCenter",
            "Content-Type": "application/json",
          },
          body: "{}",
          signal,
        });
        if (!handshake.ok) throw Error("本机身份握手失败。");
      } else {
        if (!identity.current) {
          let pending: Promise<string>;
          pending = requestAssetApi<{ accountId: string }>("/session-info")
            .then((result) => {
              check();
              boundAccount.current = result.accountId;
              setAccountHint(result.accountId);
              return result.accountId;
            })
            .catch((error) => {
              if (identity.current === pending) identity.current = null;
              throw error;
            });
          identity.current = pending;
        }
        expected = await identity.current;
      }
      check();
      const result = await requestAssetApi<T>(
        (requestedScope === "local" ? "/local" : "") + uri,
        method,
        data,
        signal,
        expected,
      );
      check();
      if (requestedScope === "account" && expected) {
        const latest = await requestAssetApi<{ accountId: string }>(
          "/session-info",
          "GET",
          undefined,
          signal,
        );
        check();
        if (latest.accountId !== expected)
          throw new AssetRequestError(409, "ACCOUNT_CHANGED", "账号已切换。");
      }
      return result;
    } catch (error) {
      if (
        current(generation, requestedScope) &&
        requestedScope === "account" &&
        error instanceof AssetRequestError &&
        (error.code === "ACCOUNT_CHANGED" ||
          (error.status === 401 && boundAccount.current))
      ) {
        resetContext(
          "account",
          "账号已变化，已清除旧空间显示；请核对当前账号和任务状态。",
        );
      }
      throw error;
    }
  }

  useEffect(() => {
    mounted.current = true;
    const onAccountChange = () => {
      if (scopeRef.current === "account")
        resetContext("account", "账号已变化，请核对当前空间后继续。");
    };
    window.addEventListener("duli-account-changed", onAccountChange);
    return () => {
      mounted.current = false;
      epoch.current++;
      active.current?.abort();
      window.removeEventListener("duli-account-changed", onAccountChange);
    };
  }, []);
  useEffect(() => {
    if (!desktop && scopeRef.current === "local") resetContext("account");
  }, [desktop]);

  useEffect(() => {
    const controller = new AbortController();
    const done = trackRead(controller);
    const generation = epoch.current;
    api<TaskCenterCapabilities>(
      "/tasks/capabilities",
      "GET",
      undefined,
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted && current(generation, scope)) {
          setCapabilities(value);
          setCapError("");
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted && current(generation, scope)) {
          setCapabilities(null);
          setCapError(errorMessage(error));
          setListLoading(false);
        }
      })
      .finally(done);
    return () => {
      controller.abort();
      done();
    };
  }, [scope, contextVersion, tick]);

  useEffect(() => {
    if (!capabilities?.enabled) {
      setListLoading(false);
      return;
    }
    const controller = new AbortController();
    const done = trackRead(controller);
    const generation = epoch.current;
    setListLoading((value) => (page === null ? true : value));
    const params = new URLSearchParams({ offset: String(offset) });
    if (status) params.set("status", status);
    if (query) params.set("q", query);
    const timer = setTimeout(
      () => {
        void api<TaskPage>(
          "/tasks?" + params,
          "GET",
          undefined,
          controller.signal,
        )
          .then((result) => {
            if (!controller.signal.aborted && current(generation, scope)) {
              setPage(result);
              setListError("");
            }
          })
          .catch((error) => {
            if (!controller.signal.aborted && current(generation, scope)) {
              setListError(errorMessage(error));
              setPage(null);
            }
          })
          .finally(() => {
            if (!controller.signal.aborted && current(generation, scope))
              setListLoading(false);
            done();
          });
      },
      query ? 180 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
      done();
    };
  }, [
    scope,
    contextVersion,
    capabilities?.enabled,
    query,
    status,
    offset,
    tick,
  ]);

  useEffect(() => {
    if (!capabilities?.enabled) return;
    const controller = new AbortController();
    const done = trackRead(controller);
    const generation = epoch.current;
    api<{ items: TaskWorker[] }>(
      "/tasks/workers",
      "GET",
      undefined,
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted && current(generation, scope)) {
          setWorkers(result.items);
          setWorkerError("");
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted && current(generation, scope)) {
          setWorkers([]);
          setWorkerError(errorMessage(error));
        }
      })
      .finally(done);
    return () => {
      controller.abort();
      done();
    };
  }, [scope, contextVersion, capabilities?.enabled, tick]);

  useEffect(() => {
    if (!selectedId || !capabilities?.enabled) return;
    const controller = new AbortController();
    const done = trackRead(controller);
    const generation = epoch.current;
    const old = detailRef.current;
    const after =
      old?.taskId === selectedId ? (old.events.at(-1)?.sequence ?? 0) : 0;
    if (!old || old.taskId !== selectedId) setDetailLoading(true);
    api<TaskDetail>(
      `/tasks/${encodeURIComponent(selectedId)}?after=${after}`,
      "GET",
      undefined,
      controller.signal,
    )
      .then((result) => {
        if (
          controller.signal.aborted ||
          !current(generation, scope) ||
          selectionRef.current !== selectedId
        )
          return;
        const previous = detailRef.current;
        const merged =
          result.enabled &&
          previous?.enabled &&
          previous.taskId === result.taskId
            ? { ...result, events: mergeEvents(previous.events, result.events) }
            : result;
        detailRef.current = merged;
        setDetail(merged);
        setDetailError("");
      })
      .catch((error) => {
        if (
          !controller.signal.aborted &&
          current(generation, scope) &&
          selectionRef.current === selectedId
        )
          setDetailError(errorMessage(error));
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          current(generation, scope) &&
          selectionRef.current === selectedId
        )
          setDetailLoading(false);
        done();
      });
    return () => {
      controller.abort();
      done();
    };
  }, [scope, contextVersion, capabilities?.enabled, selectedId, tick]);

  useEffect(() => {
    let stopped = false;
    let source: EventSource | null = null;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const generation = epoch.current;
    async function connect() {
      try {
        const snapshot = await api<{ cursor: string }>(
          "/notifications?limit=1",
        );
        if (stopped || !current(generation, scope)) return;
        const params = new URLSearchParams({ cursor: snapshot.cursor });
        if (scope === "account" && boundAccount.current)
          params.set("account", boundAccount.current);
        source = new EventSource(
          assetApiPath +
            (scope === "local" ? "/local" : "") +
            "/events/stream?" +
            params,
        );
        source.onopen = () => {
          if (!stopped && current(generation, scope)) setConnection("实时更新");
        };
        source.addEventListener("update", () => {
          if (stopped || !current(generation, scope)) return;
          clearTimeout(debounce);
          debounce = setTimeout(requestRefresh, 100);
        });
        source.addEventListener("reset", () => {
          source?.close();
          if (!stopped && current(generation, scope)) {
            requestRefresh();
            reconnect = setTimeout(() => void connect(), 1500);
          }
        });
        source.onerror = () => {
          source?.close();
          if (!stopped && current(generation, scope)) {
            setConnection("定时更新");
            reconnect = setTimeout(() => void connect(), 5000);
          }
        };
      } catch {
        if (!stopped && current(generation, scope)) {
          setConnection("定时更新");
          reconnect = setTimeout(() => void connect(), 5000);
        }
      }
    }
    void connect();
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") requestRefresh();
    }, 3000);
    const onVisible = () => {
      if (document.visibilityState === "visible") requestRefresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      source?.close();
      clearTimeout(reconnect);
      clearTimeout(debounce);
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [scope, contextVersion]);

  useEffect(() => {
    if (!createOpen || inputMode !== "asset" || !capabilities?.enabled) return;
    const controller = new AbortController();
    const generation = epoch.current;
    setAssetLoading(true);
    const params = new URLSearchParams({
      space: "private",
      view: "all",
      q: assetQuery,
      offset: String(assetOffset),
    });
    const timer = setTimeout(
      () => {
        void api<{ items: Asset[]; next: number | null }>(
          "/assets?" + params,
          "GET",
          undefined,
          controller.signal,
        )
          .then((result) => {
            if (!controller.signal.aborted && current(generation, scope)) {
              setAssets(result.items);
              setAssetNext(result.next);
              setAssetError("");
            }
          })
          .catch((error) => {
            if (!controller.signal.aborted && current(generation, scope)) {
              setAssets([]);
              setAssetError(errorMessage(error));
            }
          })
          .finally(() => {
            if (!controller.signal.aborted && current(generation, scope))
              setAssetLoading(false);
          });
      },
      assetQuery ? 180 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    scope,
    contextVersion,
    createOpen,
    inputMode,
    capabilities?.enabled,
    assetQuery,
    assetOffset,
  ]);

  function selectTask(id: string) {
    if (selectionRef.current === id) return;
    selectionRef.current = id;
    detailRef.current = null;
    pendingAction.current = null;
    setDetail(null);
    setDetailError("");
    setActionError("");
    setSelectedId(id);
  }
  function changeDraft() {
    pendingCreate.current = null;
    setActionError("");
    setUploadMessage("");
  }
  async function chooseAsset(id: string) {
    const generation = epoch.current;
    const choice = ++assetSelection.current;
    setAssetLoading(true);
    setAssetError("");
    setAssetDetail(null);
    setVersionId("");
    changeDraft();
    try {
      const result = await api<Detail>("/assets/" + encodeURIComponent(id));
      if (!current(generation, scope) || assetSelection.current !== choice)
        return;
      setAssetDetail(result);
      setVersionId(result.versions.find(usableVersion)?.id ?? "");
    } catch (error) {
      if (current(generation, scope) && assetSelection.current === choice)
        setAssetError(errorMessage(error));
    } finally {
      if (current(generation, scope) && assetSelection.current === choice)
        setAssetLoading(false);
    }
  }

  async function recoverImportedAsset(
    version: string,
    name: string,
    signal: AbortSignal,
  ) {
    let next: number | null = 0;
    do {
      const params: URLSearchParams = new URLSearchParams({
        space: "private",
        view: "all",
        q: name,
        offset: String(next),
      });
      const result: { items: Asset[]; next: number | null } = await api(
        "/assets?" + params,
        "GET",
        undefined,
        signal,
      );
      for (const asset of result.items.filter((item) => item.name === name)) {
        const value = await api<Detail>(
          "/assets/" + encodeURIComponent(asset.id),
          "GET",
          undefined,
          signal,
        );
        const imported = value.versions.find((item) => item.id === version);
        if (imported) {
          if (!usableVersion(imported))
            throw Error(
              "文件未通过资产接收检查，不能用于创建任务。请在我的资料查看处理状态。",
            );
          return { assetId: asset.id, versionId: version };
        }
      }
      next = result.next;
    } while (next !== null);
    throw Error(
      "文件已接收，但未能定位版本。请在我的资料检查后，选择已有资产创建任务。",
    );
  }

  async function importFile(
    selected: File,
    pending: PendingCreate,
    signal: AbortSignal,
  ) {
    if (!fileAllowed(selected.name))
      throw Error("请选择 TXT、MD 或 CSV 文件。");
    if (selected.size < 1 || selected.size > 65536)
      throw Error("文件大小须为 1 至 65536 字节。");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await selected.arrayBuffer(),
      );
    } catch {
      throw Error("文件必须是有效的 UTF-8 文本。");
    }
    signal.throwIfAborted();
    if (!text || text.includes("\u0000"))
      throw Error("文件须包含非空文本，且不能包含空字符。");
    setUploadMessage("正在校验文件并导入当前空间…");
    const sha256 = await digestAssetFile(selected, signal);
    const spec = {
      operationId: pending.operationId,
      filename: selected.name,
      size: selected.size,
      sha256,
      mime: "application/octet-stream",
      name: selected.name,
      category: /\.csv$/i.test(selected.name) ? "sheet" : "document",
      space: "private",
      tags: [],
      sourceType: "private",
      sourceRef: "",
      rights: "private-use",
      knowledgeRefs: [],
      expectedRevision: 0,
    };
    const upload = await api<{
      id: string;
      state: string;
      partSize: number;
      parts: number[];
      versionId?: string;
    }>("/imports", "POST", spec, signal);
    if (upload.state !== "ACTIVE") {
      const count = Math.ceil(selected.size / upload.partSize);
      for (let index = 0; index < count; index++) {
        if (!upload.parts.includes(index + 1))
          await api(
            `/imports/${encodeURIComponent(upload.id)}/parts/${index + 1}`,
            "PUT",
            selected.slice(
              index * upload.partSize,
              (index + 1) * upload.partSize,
            ),
            signal,
          );
      }
    }
    const receipt = await api<{
      assetId?: string;
      versionId: string;
      state?: string;
    }>(`/imports/${encodeURIComponent(upload.id)}/finish`, "POST", {}, signal);
    if (receipt.state && receipt.state !== "ACTIVE")
      throw Error(
        "文件未通过资产接收检查，不能用于创建任务。请在我的资料查看处理状态。",
      );
    if (!receipt.versionId)
      throw Error("文件已接收，但没有返回版本标识。请在我的资料检查。");
    return receipt.assetId
      ? { assetId: receipt.assetId, versionId: receipt.versionId }
      : recoverImportedAsset(receipt.versionId, selected.name.trim(), signal);
  }

  async function createTask() {
    if (
      actionLock.current ||
      !desktop ||
      !capabilities?.canCreate ||
      !capabilities.enabled
    )
      return;
    const generation = epoch.current;
    let payload: CreateOrdinaryTask;
    if (inputMode === "text") {
      const bytes = new TextEncoder().encode(input);
      if (bytes.length < 1 || bytes.length > 65536) {
        setActionError("文本须为 1 至 65536 UTF-8 字节。");
        return;
      }
      if (
        input.includes("\u0000") ||
        new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) !== input
      ) {
        setActionError("文本包含无效字符或空字符，请检查后重试。");
        return;
      }
    } else if (inputMode === "file" && !capabilities.canUseLocalFiles) {
      setActionError("当前空间不支持从文件创建任务。");
      return;
    } else if (inputMode === "file" && !file) {
      setActionError("请先选择文本文件。");
      return;
    } else if (inputMode === "asset" && (!assetDetail || !versionId)) {
      setActionError("请先选择可用的普通文本资产版本。");
      return;
    }
    const pending = pendingCreate.current ?? {
      taskId: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
    };
    pendingCreate.current = pending;
    actionLock.current = true;
    setBusy(true);
    setActionError("");
    setNotice("");
    const controller = new AbortController();
    active.current = controller;
    try {
      if (inputMode === "file" && file && !pending.source)
        pending.source = await importFile(file, pending, controller.signal);
      if (!current(generation, scope)) return;
      payload = {
        taskId: pending.taskId,
        requestId: pending.requestId,
        capability: createCapability,
      };
      if (inputMode === "text") payload.input = input;
      else if (inputMode === "file") payload.source = pending.source;
      else if (assetDetail)
        payload.source = { assetId: assetDetail.asset.id, versionId };
      const result = await api<{ taskId: string }>(
        "/tasks",
        "POST",
        payload,
        controller.signal,
      );
      if (!current(generation, scope)) return;
      pendingCreate.current = null;
      setInput("");
      setFile(null);
      setUploadMessage("");
      setAssetDetail(null);
      setVersionId("");
      setCreateOpen(false);
      setNotice("任务已创建，状态以执行记录为准。");
      selectTask(result.taskId);
      setOffset(0);
      setPreviousOffsets([]);
      refresh();
    } catch (error) {
      if (current(generation, scope)) {
        setActionError(errorMessage(error));
        if (error instanceof AssetRequestError && error.status === 409)
          refresh();
      }
    } finally {
      if (current(generation, scope)) {
        active.current = null;
        actionLock.current = false;
        setBusy(false);
      }
    }
  }
  async function enableLocal() {
    if (scope !== "local" || !desktop || actionLock.current) return;
    const generation = epoch.current;
    actionLock.current = true;
    setBusy(true);
    setActionError("");
    try {
      await api("/tasks/enable", "POST", {});
      if (current(generation, scope)) {
        setNotice("已启用本机后台任务。");
        refresh();
      }
    } catch (error) {
      if (current(generation, scope)) setActionError(errorMessage(error));
    } finally {
      if (current(generation, scope)) {
        actionLock.current = false;
        setBusy(false);
      }
    }
  }
  async function control(action: Action) {
    if (!detail || !desktop || !capabilities?.canControl || actionLock.current)
      return;
    if (
      action === "cancel" &&
      !window.confirm("取消这个任务？正在执行的任务会进入停止流程。")
    )
      return;
    if (
      action === "revoke" &&
      !window.confirm("撤销这个任务的执行授权？这也可能影响其待归档交付。")
    )
      return;
    const generation = epoch.current;
    const task = detail;
    let operation = pendingAction.current;
    if (
      !operation ||
      operation.taskId !== task.taskId ||
      operation.action !== action ||
      operation.revision !== task.revision
    )
      operation = {
        taskId: task.taskId,
        action,
        revision: task.revision,
        requestId: crypto.randomUUID(),
      };
    pendingAction.current = operation;
    actionLock.current = true;
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      const result = await api<{ taskId?: string }>(
        `/tasks/${encodeURIComponent(task.taskId)}/${action}`,
        "POST",
        {
          requestId: operation.requestId,
          expectedRevision: operation.revision,
        },
      );
      if (!current(generation, scope)) return;
      pendingAction.current = null;
      setNotice(
        action === "retry"
          ? "已创建重试任务。"
          : "请求已提交，请查看最新状态。",
      );
      if (action === "retry" && result.taskId) selectTask(result.taskId);
      refresh();
    } catch (error) {
      if (current(generation, scope)) {
        setActionError(errorMessage(error));
        if (error instanceof AssetRequestError && error.status === 409) {
          pendingAction.current = null;
          refresh();
        }
      }
    } finally {
      if (current(generation, scope)) {
        actionLock.current = false;
        setBusy(false);
      }
    }
  }
  const mayCreate =
    desktop && !!capabilities?.enabled && !!capabilities.canCreate;
  const mayControl =
    desktop && !!capabilities?.enabled && !!capabilities.canControl;
  const textBytes = new TextEncoder().encode(input).length;
  const latestExecution = detail?.enabled
    ? detail.executionHistory[0]
    : undefined;

  return (
    <div className="task-center">
      <header className="tc-heading">
        <div>
          <small>TASK CENTER / DULI</small>
          <h1>后台任务</h1>
          <p>查看任务状态、执行记录与待确认交付。</p>
        </div>
        <div className="tc-heading-actions">
          <span className="tc-live">
            <i />
            {connection}
          </span>
          <button onClick={refresh} aria-label="刷新任务">
            <RefreshCw size={15} /> 刷新
          </button>
          {mayCreate && (
            <button
              className="tc-primary"
              onClick={() => {
                setCreateOpen(!createOpen);
                setActionError("");
              }}
              aria-expanded={createOpen}
            >
              创建任务
            </button>
          )}
        </div>
      </header>

      <div className="tc-scopebar">
        {desktop && (
          <button
            className={scope === "local" ? "selected" : ""}
            onClick={() => {
              if (scope !== "local") resetContext("local");
            }}
          >
            本机任务
          </button>
        )}
        <button
          className={scope === "account" ? "selected" : ""}
          onClick={() => {
            if (scope !== "account") resetContext("account");
          }}
        >
          账号任务
        </button>
        <span>
          {scope === "local"
            ? "仅保存在本机空间"
            : accountHint
              ? `当前账号 ${accountHint}`
              : "登录后查看账号空间"}
        </span>
      </div>
      {notice && (
        <div role="status" className="tc-notice">
          {notice}
        </div>
      )}
      {(capError || actionError) && (
        <div role="alert" className="tc-alert">
          {capError || actionError}
          <div>
            <button onClick={refresh}>重新读取</button>
            {scope === "account" && (
              <button onClick={() => workspace.go("account")}>
                账号与设备
              </button>
            )}
          </div>
        </div>
      )}
      {!capabilities && !capError && (
        <p className="tc-empty" role="status">
          正在连接任务空间…
        </p>
      )}
      {capabilities && !capabilities.enabled && (
        <div className="tc-unavailable">
          <h2>后台任务尚未启用</h2>
          <p>
            {scope === "local"
              ? "后台任务需要独立恢复见证准入；启用本机存储不代表任务可执行。缺少或无法通过核对时保持不可用，普通学习与学习待办可继续使用。"
              : "账号受管任务当前冻结，不影响本机学习。"}
          </p>
          {scope === "local" && desktop && (
            <button
              disabled={busy}
              className="tc-primary"
              onClick={() => void enableLocal()}
            >
              启用本机后台任务
            </button>
          )}
        </div>
      )}
      {capabilities?.enabled && (
        <>
          {!desktop && (
            <p className="tc-context">
              Web 端可查看账号任务和审批交付；创建与任务控制请使用 Windows
              桌面端。
            </p>
          )}
          {createOpen && mayCreate && (
            <section className="tc-create" aria-label="创建任务">
              <div className="tc-section-heading">
                <div>
                  <small>NEW TASK</small>
                  <h2>创建普通文本任务</h2>
                </div>
                <button
                  onClick={() => {
                    setCreateOpen(false);
                    setActionError("");
                  }}
                  disabled={busy}
                >
                  收起
                </button>
              </div>
              <p>
                当前支持完整性和字符统计校验，不生成 AI
                正文。任务只使用当前空间中的普通资料。
              </p>
              <div className="tc-create-grid">
                <label>
                  校验方式
                  <select
                    value={createCapability}
                    disabled={busy}
                    onChange={(event) => {
                      changeDraft();
                      setCreateCapability(
                        event.target.value as OrdinaryCapability,
                      );
                    }}
                  >
                    <option value="verify">文本完整性校验</option>
                    <option value="summarize">文本统计校验</option>
                  </select>
                </label>
                <label>
                  输入来源
                  <select
                    value={inputMode}
                    disabled={busy}
                    onChange={(event) => {
                      changeDraft();
                      setInputMode(event.target.value as InputMode);
                    }}
                  >
                    <option value="text">直接输入文本</option>
                    {capabilities.canUseLocalFiles && (
                      <option value="file">选择文本文件并导入</option>
                    )}
                    <option value="asset">选择已导入资产</option>
                  </select>
                </label>
              </div>
              {inputMode === "text" && (
                <label>
                  待校验文本
                  <textarea
                    rows={5}
                    value={input}
                    disabled={busy}
                    onChange={(event) => {
                      changeDraft();
                      setInput(event.target.value);
                    }}
                    placeholder="输入要校验的普通文本"
                  />
                  <span className={textBytes > 65536 ? "tc-over" : "tc-hint"}>
                    {textBytes} / 65536 UTF-8 字节
                  </span>
                </label>
              )}
              {inputMode === "file" && (
                <label>
                  选择普通文本文件
                  <input
                    type="file"
                    accept=".txt,.md,.csv,text/plain,text/markdown,text/csv"
                    disabled={busy}
                    onChange={(event) => {
                      changeDraft();
                      setFile(event.target.files?.[0] ?? null);
                    }}
                  />
                  <span className="tc-hint">
                    仅 UTF-8 的 TXT、MD、CSV，1–65536
                    字节。文件会先导入当前空间，再按固定版本创建任务。
                  </span>
                </label>
              )}
              {inputMode === "asset" && (
                <div className="tc-asset-picker">
                  <div className="tc-asset-tools">
                    <input
                      aria-label="搜索可用资产"
                      placeholder="搜索当前空间资产"
                      value={assetQuery}
                      disabled={busy}
                      onChange={(event) => {
                        setAssetQuery(event.target.value);
                        setAssetOffset(0);
                        setAssetPrevious([]);
                      }}
                    />
                    <button
                      disabled={busy}
                      onClick={() => workspace.go("assets")}
                    >
                      打开我的资料
                    </button>
                  </div>
                  {assetLoading && <p role="status">正在读取资产…</p>}
                  {assetError && (
                    <p role="alert" className="tc-inline-error">
                      {assetError}
                    </p>
                  )}
                  {!assetLoading && !assetError && !assets.length && (
                    <p>没有匹配的资产。</p>
                  )}
                  {!!assets.length && (
                    <div className="tc-asset-list">
                      {assets.map((asset) => (
                        <button
                          className={
                            assetDetail?.asset.id === asset.id ? "selected" : ""
                          }
                          disabled={busy}
                          key={asset.id}
                          onClick={() => void chooseAsset(asset.id)}
                        >
                          {asset.name}
                          <span>
                            {asset.state === "ACTIVE"
                              ? "查看版本"
                              : asset.state}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="tc-pager">
                    <button
                      disabled={busy || !assetPrevious.length}
                      onClick={() => {
                        setAssetOffset(assetPrevious.at(-1) ?? 0);
                        setAssetPrevious(assetPrevious.slice(0, -1));
                      }}
                    >
                      上一页
                    </button>
                    <button
                      disabled={busy || assetNext === null}
                      onClick={() => {
                        if (assetNext !== null) {
                          setAssetPrevious([...assetPrevious, assetOffset]);
                          setAssetOffset(assetNext);
                        }
                      }}
                    >
                      下一页
                    </button>
                  </div>
                  {assetDetail && (
                    <label>
                      选择「{assetDetail.asset.name}」的普通文本版本
                      <select
                        value={versionId}
                        disabled={busy}
                        onChange={(event) => {
                          changeDraft();
                          setVersionId(event.target.value);
                        }}
                      >
                        <option value="">选择版本</option>
                        {assetDetail.versions
                          .filter(usableVersion)
                          .map((version) => (
                            <option key={version.id} value={version.id}>
                              v{version.seq} · {version.filename} ·{" "}
                              {version.size_bytes} 字节
                            </option>
                          ))}
                      </select>
                      {!assetDetail.versions.some(usableVersion) && (
                        <span className="tc-hint">
                          没有符合格式、大小和状态要求的版本。
                        </span>
                      )}
                    </label>
                  )}
                  <p className="tc-hint">
                    仅可使用普通、未受保护的有效版本；服务端会再次核对权限、格式和完整性。
                  </p>
                </div>
              )}
              {uploadMessage && (
                <p role="status" className="tc-hint">
                  {uploadMessage}
                </p>
              )}
              <button
                className="tc-primary"
                disabled={busy}
                onClick={() => void createTask()}
              >
                {busy ? "正在提交…" : "创建任务"}
              </button>
            </section>
          )}

          <div className="tc-work">
            <section className="tc-panel tc-list-panel" aria-label="任务列表">
              <div className="tc-panel-head">
                <div>
                  <small>ACTIVITY</small>
                  <h2>任务记录</h2>
                </div>
                <span>{scope === "local" ? "本机" : "账号"}空间</span>
              </div>
              <div className="tc-filters">
                <div className="tc-search">
                  <Search size={15} />
                  <input
                    value={query}
                    aria-label="搜索任务"
                    placeholder="搜索任务"
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setOffset(0);
                      setPreviousOffsets([]);
                      setPage(null);
                    }}
                  />
                </div>
                <select
                  aria-label="筛选任务状态"
                  value={status}
                  onChange={(event) => {
                    setStatus(event.target.value);
                    setOffset(0);
                    setPreviousOffsets([]);
                    setPage(null);
                  }}
                >
                  <option value="">全部状态</option>
                  <option value="WAITING_APPROVAL">等待审批</option>
                  {Object.entries(stateNames).map(([value, title]) => (
                    <option value={value} key={value}>
                      {title}
                    </option>
                  ))}
                </select>
              </div>
              {listError ? (
                <div className="tc-empty">
                  <p role="alert">{listError}</p>
                  <button onClick={refresh}>重试</button>
                </div>
              ) : listLoading && !page ? (
                <div className="tc-empty" role="status">
                  正在读取任务…
                </div>
              ) : !page?.items.length ? (
                <div className="tc-empty">
                  <Activity size={22} />
                  <p>
                    {query || status
                      ? "没有符合条件的任务。"
                      : "当前空间还没有任务。"}
                  </p>
                  {mayCreate && (
                    <button onClick={() => setCreateOpen(true)}>
                      创建第一个任务
                    </button>
                  )}
                </div>
              ) : (
                <div className="tc-rows">
                  {page.items.map((task) => (
                    <button
                      className={`tc-row ${selectedId === task.taskId ? "selected" : ""}`}
                      key={task.taskId}
                      onClick={() => selectTask(task.taskId)}
                    >
                      <div>
                        <strong>{task.title}</strong>
                        <span className="tc-status-group">
                          <span
                            className={`tc-status tc-${task.status.toLowerCase()}`}
                            aria-label={`任务状态：${stateNames[task.status] ?? task.status}`}
                          >
                            {stateNames[task.status] ?? task.status}
                          </span>
                          {task.enabled && task.deliveryState !== "NONE" && (
                            <span
                              className={`tc-status tc-delivery-${task.deliveryState.toLowerCase()}`}
                            >
                              {task.deliveryState === "PENDING"
                                ? "交付：等待审批"
                                : deliveryNames[task.deliveryState]}
                            </span>
                          )}
                        </span>
                      </div>
                      <p>
                        {capabilityName(task.capability)} ·{" "}
                        {when(task.createdAt)}
                      </p>
                      <div className="tc-row-foot">
                        <span>{task.phase || "等待状态更新"}</span>
                        <span>
                          {task.progress === null
                            ? "进度未报告"
                            : `${task.progress}%`}
                        </span>
                      </div>
                      {task.progress !== null && (
                        <progress
                          max={100}
                          value={task.progress}
                          aria-label={`${task.title} 进度`}
                        />
                      )}
                    </button>
                  ))}
                </div>
              )}
              <div className="tc-pager">
                <button
                  disabled={!previousOffsets.length}
                  onClick={() => {
                    setOffset(previousOffsets.at(-1) ?? 0);
                    setPreviousOffsets(previousOffsets.slice(0, -1));
                    setPage(null);
                  }}
                >
                  上一页
                </button>
                <span>第 {previousOffsets.length + 1} 页</span>
                <button
                  disabled={page?.next == null}
                  onClick={() => {
                    if (page?.next != null) {
                      setPreviousOffsets([...previousOffsets, offset]);
                      setOffset(page.next);
                      setPage(null);
                    }
                  }}
                >
                  下一页
                </button>
              </div>
            </section>
            <section className="tc-panel tc-detail" aria-label="任务详情">
              {!selectedId ? (
                <div className="tc-detail-empty">
                  <FileText size={24} />
                  <h2>选择一项任务</h2>
                  <p>在这里查看执行状态、时间线和交付。</p>
                </div>
              ) : detailLoading && !detail ? (
                <div className="tc-detail-empty" role="status">
                  正在读取任务详情…
                </div>
              ) : !detail ? (
                <div className="tc-detail-empty">
                  <p role="alert">{detailError || "任务详情暂不可用。"}</p>
                  <button onClick={refresh}>重试</button>
                </div>
              ) : (
                <>
                  <div className="tc-panel-head">
                    <div>
                      <small>TASK DETAILS</small>
                      <h2>{detail.title}</h2>
                    </div>
                    <span className="tc-status-group">
                      <span
                        className={`tc-status tc-${detail.status.toLowerCase()}`}
                        aria-label={`任务状态：${stateNames[detail.status] ?? detail.status}`}
                      >
                        {stateNames[detail.status] ?? detail.status}
                      </span>
                      {detail.enabled && detail.deliveryState !== "NONE" && (
                        <span
                          className={`tc-status tc-delivery-${detail.deliveryState.toLowerCase()}`}
                        >
                          {detail.deliveryState === "PENDING"
                            ? "交付：等待审批"
                            : deliveryNames[detail.deliveryState]}
                        </span>
                      )}
                    </span>
                  </div>
                  {detailError && (
                    <div className="tc-alert" role="alert">
                      详情更新失败：{detailError}{" "}
                      <button onClick={refresh}>重试</button>
                    </div>
                  )}
                  <p className="tc-id">{detail.taskId}</p>
                  <div className="tc-progress-head">
                    <span>
                      当前步骤：
                      {detail.enabled
                        ? detail.phase || "尚无阶段信息"
                        : "权限失效"}
                    </span>
                    <strong>
                      {detail.progress === null
                        ? "进度未报告"
                        : `${detail.progress}%`}
                    </strong>
                  </div>
                  {detail.progress !== null && (
                    <progress
                      max={100}
                      value={detail.progress}
                      aria-label="任务进度"
                    />
                  )}
                  {detail.failureReason && (
                    <div className="tc-alert">
                      <strong>
                        {detail.enabled ? "失败原因" : "访问权限"}
                      </strong>
                      <p>{detail.failureReason}</p>
                    </div>
                  )}
                  <dl className="tc-facts">
                    <div>
                      <dt>任务类型</dt>
                      <dd>{capabilityName(detail.capability)}</dd>
                    </div>
                    <div>
                      <dt>创建时间</dt>
                      <dd>{when(detail.createdAt)}</dd>
                    </div>
                    <div>
                      <dt>截止时间</dt>
                      <dd>{when(detail.deadlineAt)}</dd>
                    </div>
                    <div>
                      <dt>执行尝试</dt>
                      <dd>
                        {detail.enabled
                          ? `${detail.executionCount} 次`
                          : "权限失效"}
                      </dd>
                    </div>
                    <div>
                      <dt>重试操作</dt>
                      <dd>
                        {detail.enabled
                          ? `${detail.retryCount} 次`
                          : "权限失效"}
                      </dd>
                    </div>
                    <div>
                      <dt>最近一次实际开始</dt>
                      <dd>
                        {!detail.enabled
                          ? "权限失效"
                          : latestExecution
                            ? when(latestExecution.startedAt)
                            : "尚未开始"}
                      </dd>
                    </div>
                    <div>
                      <dt>最近一次实际结束</dt>
                      <dd>
                        {!detail.enabled
                          ? "权限失效"
                          : latestExecution
                            ? latestExecution.endedAt === null
                              ? "尚未结束"
                              : when(latestExecution.endedAt)
                            : "尚未开始"}
                      </dd>
                    </div>
                    <div>
                      <dt>最近一次执行耗时</dt>
                      <dd>
                        {!detail.enabled
                          ? "权限失效"
                          : latestExecution
                            ? `${duration(latestExecution.durationMs)}${latestExecution.endedAt === null ? "（进行中）" : ""}`
                            : "尚未开始"}
                      </dd>
                    </div>
                    <div>
                      <dt>工作进程</dt>
                      <dd>
                        {detail.workerId
                          ? `${detail.workerId.slice(0, 8)} · ${detail.workerOnline ? "在线" : "离线"}`
                          : "未分配"}
                      </dd>
                    </div>
                    <div>
                      <dt>执行授权</dt>
                      <dd>{detail.enabled ? "有效" : "已失效"}</dd>
                    </div>
                  </dl>
                  {detail.enabled && (
                    <p className="tc-count-hint">
                      执行尝试包含恢复或接管产生的执行；重试操作仅统计由当前任务发起的重试。
                    </p>
                  )}
                  {mayControl && (
                    <div className="tc-controls">
                      {detail.canPause && (
                        <button
                          disabled={busy}
                          onClick={() => void control("pause")}
                        >
                          暂停
                        </button>
                      )}
                      {detail.canResume && (
                        <button
                          disabled={busy}
                          onClick={() => void control("resume")}
                        >
                          恢复
                        </button>
                      )}
                      {detail.canRetry && (
                        <button
                          disabled={busy}
                          onClick={() => void control("retry")}
                        >
                          重试
                        </button>
                      )}
                      {detail.canCancel && (
                        <button
                          disabled={busy}
                          onClick={() => void control("cancel")}
                        >
                          取消任务
                        </button>
                      )}
                      {detail.enabled &&
                        [
                          "QUEUED",
                          "RUNNING",
                          "PAUSED",
                          "PAUSING",
                          "SUCCEEDED",
                        ].includes(detail.status) && (
                          <button
                            disabled={busy}
                            className="tc-danger"
                            onClick={() => void control("revoke")}
                          >
                            撤销执行授权
                          </button>
                        )}
                    </div>
                  )}
                  <details className="tc-detail-section tc-executions">
                    <summary>
                      {detail.enabled
                        ? `执行历史（显示 ${detail.executionHistory.length} / ${detail.executionCount} 次，最多 20 次）`
                        : "执行历史（权限失效）"}
                    </summary>
                    {!detail.enabled ? (
                      <p>权限失效，无法读取执行历史。</p>
                    ) : !detail.executionHistory.length ? (
                      <p>尚无实际执行记录。</p>
                    ) : (
                      <ol className="tc-execution-list">
                        {detail.executionHistory.map((execution) => (
                          <li key={execution.executionId}>
                            <div className="tc-execution-heading">
                              <strong>第 {execution.attempt} 次尝试</strong>
                              <span>
                                {executionNames[execution.status] ??
                                  execution.status}
                              </span>
                            </div>
                            <p>
                              开始：{when(execution.startedAt)} · 结束：
                              {execution.endedAt === null
                                ? "尚未结束"
                                : when(execution.endedAt)}
                            </p>
                            <p>
                              耗时：{duration(execution.durationMs)}
                              {execution.endedAt === null ? "（进行中）" : ""}
                            </p>
                            <p>
                              工作进程：<code>{execution.workerId}</code>
                            </p>
                            <p>
                              执行编号：<code>{execution.executionId}</code>
                            </p>
                          </li>
                        ))}
                      </ol>
                    )}
                  </details>
                  <div className="tc-detail-section">
                    <div className="tc-section-heading">
                      <h3>审批记录</h3>
                      {detail.enabled && (
                        <span>{detail.approvals.length} 条已读取</span>
                      )}
                    </div>
                    {!detail.enabled ? (
                      <p>权限失效，无法读取审批记录。</p>
                    ) : !detail.approvals.length ? (
                      <p>暂无审批事件记录。</p>
                    ) : (
                      <ol className="tc-timeline">
                        {detail.approvals.map((event) => (
                          <li key={event.sequence}>
                            <i />
                            <div>
                              <strong>
                                {eventNames[event.kind] ?? event.kind}
                              </strong>
                              <span>
                                {when(event.at)} · 序号 {event.sequence}
                              </span>
                            </div>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                  <div className="tc-detail-section">
                    <h3>归档与正式资产</h3>
                    {!detail.enabled ? (
                      <p>权限失效，无法读取交付状态及归档保存记录。</p>
                    ) : (
                      <>
                        <p>交付状态：{deliveryNames[detail.deliveryState]}</p>
                        {detail.archive ? (
                          <>
                            <p>归档时间：{when(detail.archive.createdAt)}</p>
                            <p>
                              保存记录编号：<code>{detail.archive.receiptId}</code>
                            </p>
                            <p>
                              正式资产：<code>{detail.archive.assetId}</code>
                            </p>
                            <p>
                              正式版本：<code>{detail.archive.versionId}</code>
                            </p>
                            <button
                              className="tc-link"
                              onClick={() => workspace.go("assets")}
                            >
                              前往我的资料
                            </button>
                          </>
                        ) : (
                          <p>暂无归档保存记录。</p>
                        )}
                      </>
                    )}
                  </div>
                  <div className="tc-detail-section">
                    <h3>输入与结果</h3>
                    <p>输入大小：{detail.inputBytes} 字节</p>
                    {detail.source && (
                      <p>
                        固定资产版本：<code>{detail.source.versionId}</code>{" "}
                        <button
                          className="tc-link"
                          onClick={() => workspace.go("assets")}
                        >
                          前往我的资料
                        </button>
                      </p>
                    )}
                    {detail.input !== null && (
                      <details>
                        <summary>查看输入文本</summary>
                        <pre>{detail.input}</pre>
                      </details>
                    )}
                    {detail.outputSummary && (
                      <p>
                        统计结果：{detail.outputSummary.characters} 个字符 ·{" "}
                        {detail.outputSummary.bytes} 字节
                      </p>
                    )}
                    {detail.resultHash && (
                      <p className="tc-hash">
                        结果 SHA-256：<code>{detail.resultHash}</code>
                      </p>
                    )}
                    {detail.artifactId && (
                      <p>
                        {detail.deliveryState === "PENDING"
                          ? "已有任务交付，请在下方交付记录中预览并决定是否归档。"
                          : detail.deliveryState === "REJECTED"
                            ? "交付已拒绝，可在下方查看交付记录。"
                            : detail.deliveryState === "ARCHIVED"
                              ? "交付已归档，可在下方查看交付记录。"
                              : "已有任务交付，可在下方查看交付记录。"}
                      </p>
                    )}
                  </div>
                  {detail.control && (
                    <div className="tc-detail-section">
                      <h3>停止请求</h3>
                      <p>
                        {(
                          {
                            pause: "暂停",
                            cancel: "取消",
                            recovery: "恢复核对",
                            failure: "执行失败",
                            deadline: "任务超时",
                          } as Record<string, string>
                        )[detail.control.kind] ?? "停止核对"}{" "}
                        ·{" "}
                        {stateNames[detail.control.status as TaskState] ??
                          detail.control.status}
                      </p>
                      <p>
                        请求：{when(detail.control.requestedAt)}　停止确认：
                        {when(detail.control.stoppedAt)}
                      </p>
                    </div>
                  )}
                  {!!detail.checkpoints.length && (
                    <details className="tc-detail-section">
                      <summary>检查点（{detail.checkpoints.length}）</summary>
                      {detail.checkpoints.map((item) => (
                        <p key={item.id}>
                          #{item.sequence} · {item.state} ·{" "}
                          {when(item.createdAt)} · 有效至 {when(item.expiresAt)}
                        </p>
                      ))}
                    </details>
                  )}
                  <div className="tc-detail-section">
                    <div className="tc-section-heading">
                      <h3>执行时间线</h3>
                      <span>{detail.events.length} 条已读取</span>
                    </div>
                    {!detail.enabled ? (
                      <p>权限失效，无法读取事件记录。</p>
                    ) : !detail.events.length ? (
                      <p>暂无事件记录。</p>
                    ) : (
                      <ol className="tc-timeline">
                        {detail.events.map((event) => (
                          <li key={event.sequence}>
                            <i />
                            <div>
                              <strong>
                                {eventNames[event.kind] ?? event.kind}
                              </strong>
                              <span>
                                {when(event.at)} · 序号 {event.sequence}
                              </span>
                            </div>
                          </li>
                        ))}
                      </ol>
                    )}
                    {detail.eventsNext !== null && (
                      <button onClick={refresh}>读取更多事件</button>
                    )}
                  </div>
                </>
              )}
            </section>
          </div>
          <div className="tc-bottom">
            <section className="tc-panel tc-workers">
              <div className="tc-panel-head">
                <div>
                  <small>WORKERS</small>
                  <h2>工作进程</h2>
                </div>
                <span>当前空间</span>
              </div>
              {workerError ? (
                <p role="alert" className="tc-inline-error">
                  {workerError}
                </p>
              ) : !workers.length ? (
                <p>当前没有登记的工作进程。</p>
              ) : (
                <div className="tc-worker-list">
                  {workers.map((worker) => (
                    <div key={worker.workerId}>
                      <span
                        className={`tc-worker-dot ${worker.online ? "online" : ""}`}
                      />
                      <div>
                        <strong>
                          {worker.workerId.slice(0, 8)} ·{" "}
                          {worker.online ? "在线" : "离线"}
                        </strong>
                        <p>
                          {worker.enabled ? "已启用" : "已停用"} · 能力{" "}
                          {worker.capabilities
                            .map(
                              (v) =>
                                (
                                  ({
                                    verify: "文本完整性校验",
                                    summarize: "文本统计校验",
                                  }) as Record<string, string>
                                )[v] ?? "未开放能力",
                            )
                            .join("、") || "未报告"}
                        </p>
                        <small>
                          最近心跳 {when(worker.lastHeartbeatAt)}
                          {worker.taskId
                            ? ` · 任务 ${worker.taskId.slice(0, 8)}`
                            : ""}
                        </small>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <section className="tc-panel tc-deliveries">
              <div className="tc-panel-head">
                <div>
                  <small>DELIVERIES</small>
                  <h2>交付审批</h2>
                </div>
                <CheckCircle2 size={18} />
              </div>
              <p>先预览任务候选，再决定是否归档到当前空间。</p>
              {selectedId &&
              detail?.taskId === selectedId &&
              detail.enabled &&
              detail.artifactId &&
              !detailError ? (
                <TaskDeliveries
                  key={`${scope}-${contextVersion}-${selectedId ?? "all"}-${detail?.artifactId ?? "pending"}`}
                  api={api}
                  taskId={selectedId ?? undefined}
                  onArchived={() => {
                    setNotice("交付已归档到当前空间。");
                    refresh();
                  }}
                />
              ) : (
                <p>请先选择一项仍有访问权限的任务，再查看其交付。</p>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
