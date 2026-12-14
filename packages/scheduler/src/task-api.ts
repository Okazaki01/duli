import { z } from "zod";
import type { Scheduler } from "./engine";
import type { TaskCenterCapabilities } from "../../hub-contracts/src/task-center";
import { ordinaryRetryId } from "../ordinary-host.mjs";
import { ACCOUNT_TASK_FREEZE, assertAccountTasksOpen } from './convergence-policy';

const id = z.string().uuid();
const revision = z
  .object({ requestId: id, expectedRevision: z.number().int().nonnegative() })
  .strict();
const states = z.enum([
  "PENDING",
  "QUEUED",
  "RUNNING",
  "RETRYING",
  "SUCCEEDED",
  "FAILED",
  "EXPIRED",
  "PAUSING",
  "PAUSED",
  "CANCELLING",
  "CANCELLED",
  // A delivery filter, never persisted as a task state.
  "WAITING_APPROVAL",
]);
export type OrdinarySource = {
  assetId: string;
  versionId: string;
  stamp: string;
};
export type TaskApiContext = {
  owner: string;
  space: "local" | "account";
  platform: "desktop" | "web";
  enabled: boolean;
  engine: () => Promise<Scheduler>;
  start: (owner: string, task: string) => void;
  executionAvailable?: boolean;
  readSource: (
    asset: string,
    version: string,
  ) => Promise<{ input: string; source: OrdinarySource }>;
};
/** Both HTTP adapters call this owner-bound product API; no raw dispatch is exposed. */
export async function taskApi(
  ctx: TaskApiContext,
  method: string,
  path: string,
  query: URLSearchParams,
  body: unknown,
) {
  if (ctx.space === "local" && ctx.platform !== "desktop")
    throw Error("DESKTOP_REQUIRED");
  if (path === "/capabilities" && method === "GET")
    return {
      platform: ctx.platform,
      space: ctx.space,
      enabled: ctx.enabled,
      canCreate: ctx.space === 'local' && ctx.enabled && ctx.executionAvailable !== false,
      canControl: ctx.space === 'local' && ctx.enabled && ctx.executionAvailable !== false,
      canUseLocalFiles: false,
      restrictedMixed: false,
      ...(ctx.space === 'account' ? {unavailableReason: ACCOUNT_TASK_FREEZE} : {}),
    } satisfies TaskCenterCapabilities;
  if (!ctx.enabled) throw Error("TASK_CENTER_NOT_ENABLED");
  if (ctx.space === 'account') assertAccountTasksOpen();
  const engine = await ctx.engine();
  if (path === "/workers" && method === "GET")
    return engine.center.workers(ctx.owner);
  if (path === "/" && method === "GET") {
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .parse(query.get("offset") ?? 0);
    const status = query.get("status") || "";
    if (status) states.parse(status);
    return engine.center.list(
      ctx.owner,
      offset,
      status,
      z
        .string()
        .max(120)
        .parse(query.get("q") ?? ""),
    );
  }
  if (path === "/" && method === "POST") {
    if (ctx.executionAvailable === false) throw Error("TASK_HOST_UNAVAILABLE");
    const v = z
      .object({
        taskId: id,
        requestId: id,
        capability: z.enum(["verify", "summarize"]),
        input: z.string().optional(),
        source: z.object({ assetId: id, versionId: id }).strict().optional(),
      })
      .strict()
      .parse(body);
    if (!!v.source === (v.input !== undefined))
      throw Error("ORDINARY_INPUT_REQUIRED");
    if(v.source && engine.recoveryManaged)throw Error('MANAGED_SOURCE_RELEASE_UNAVAILABLE');
    const loaded = v.source
      ? await ctx.readSource(v.source.assetId, v.source.versionId)
      : { input: v.input!, source: undefined };
    if (loaded.input.startsWith("DULI-MIXED-INPUT:"))
      return engine.security.rejectMixedTaskCreation(
        ctx.owner, v.taskId, v.requestId, "ORDINARY_INPUT_LIMIT",
      );
    if (
      !loaded.input.length ||
      Buffer.byteLength(loaded.input) > 65536
    )
      throw Error("ORDINARY_INPUT_LIMIT");
    const taskId = await engine.enqueue(
      ctx.owner,
      v.taskId,
      v.capability,
      loaded.input,
      0,
      3600000,
      v.requestId,
      undefined,
      loaded.source,
    );
    ctx.start(ctx.owner, taskId);
    return { taskId };
  }
  const match =
    /^\/([a-fA-F0-9-]{36})(?:\/(cancel|pause|resume|retry|revoke))?$/.exec(
      path,
    );
  if (!match) throw Error("NOT_FOUND");
  const taskId = id.parse(match[1]);
  if (!match[2] && method === "GET")
    return engine.center.detail(
      ctx.owner,
      taskId,
      z.coerce
        .number()
        .int()
        .nonnegative()
        .parse(query.get("after") ?? 0),
    );
  if (!match[2] || method !== "POST") throw Error("NOT_FOUND");
  const v = revision.parse(body);
  await engine.center.detail(ctx.owner, taskId);
  if (match[2] === "cancel" || match[2] === "pause")
    return engine.control(
      ctx.owner,
      taskId,
      match[2],
      v.requestId,
      v.expectedRevision,
      true,
    );
  if (match[2] === "resume") {
    if (ctx.executionAvailable === false) throw Error("TASK_HOST_UNAVAILABLE");
    const r = await engine.resume(
      ctx.owner,
      taskId,
      v.expectedRevision,
      v.requestId,
    );
    ctx.start(ctx.owner, taskId);
    return r;
  }
  if (match[2] === "revoke")
    return engine.grantTask(
      ctx.owner,
      taskId,
      false,
      undefined,
      v.requestId,
      v.expectedRevision,
    );
  const newId = ordinaryRetryId(ctx.owner, taskId, v.requestId);
  if (ctx.executionAvailable === false) throw Error("TASK_HOST_UNAVAILABLE");
  const spec = await engine.center.retryInput(
    ctx.owner,
    taskId,
    v.expectedRevision,
    v.requestId,
    newId,
  );
  const result = await engine.enqueue(
    ctx.owner,
    newId,
    spec.capability,
    spec.input,
    0,
    3600000,
    v.requestId,
    undefined,
    spec.source,
    { taskId, revision: v.expectedRevision, requestId: v.requestId },
  );
  ctx.start(ctx.owner, result);
  return { taskId: result };
}
