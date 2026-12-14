import { startEventStream } from "./event-stream";
import { startEventDispatcher } from "../../../../packages/scheduler/src/event-dispatcher";
import { verifyRecoveryObject } from "./recovery-resource";
import { artifactSpec } from "../../../../packages/scheduler/src/archive";
import { artifactContent } from "../../../../packages/scheduler/src/consistency-schema";
import { Pool as SchedulerPool } from "pg";
import { Scheduler } from "../../../../packages/scheduler/src/engine";
import { recoveryStore, recoveryCommands, recoveryClientConfig } from '../../../../packages/scheduler/src/recovery-store';
import { taskApi } from "../../../../packages/scheduler/src/task-api";
import { ACCOUNT_TASK_FREEZE, assertAccountTasksOpen, assertTaskArchiveOpen } from '../../../../packages/scheduler/src/convergence-policy';
import { collectDiagnosticReport, protectedServiceChecks } from "../../../../packages/scheduler/src/diagnostic-report";
import { OrdinaryTaskHost } from "../../../../packages/scheduler/ordinary-host.mjs";
import { pgStore } from "../../../../packages/scheduler/src/stores";
import { readPreview } from "../../../../packages/asset-inspection/src/preview";
import { processorCapabilities } from "../../../../packages/hub-contracts/src/processing";
import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { randomUUID, createHash } from "node:crypto";
import { resolve,join,dirname } from "node:path";
import { once } from "node:events";
import { HttpException } from "@nestjs/common";
import { z, ZodError } from "zod";
import { Database } from "../database";
import { Identity, fail } from "../identity";
import { ASSET_FORMATS } from "../../../../packages/hub-contracts/src/formats";
import { purgeAsset } from "./retention";
import { HubUploads, PART, categories } from "./uploads";
import { startAssetReconciliation } from "./reconcile";
import { S3ObjectStore } from "./s3-store";
import { storageCredentialsFromEnv } from "./storage-credentials";
import {protectedRouter} from '../protected/router';
import {createUploadAdmission} from '../deployment/admission';

export function createHubRouter(
  db: Database,
  identity: Identity,
  options: { enableAssetReconciliation?: boolean } = {},
) {
  const uploadAdmission = createUploadAdmission();
  const router = express.Router(),
    uuid = (x: unknown) => z.string().uuid().parse(x);
  const protectedDomain=protectedRouter(identity);
  router.use('/protected',protectedDomain.router);
  const ordinaryVersion = async(owner:string,version:string) => db.asUser(owner,async c=>{
    const configured=(await c.query("SELECT to_regprocedure('hub.protected_version_restricted(uuid)') f")).rows[0].f;
    if(configured && (await c.query("SELECT hub.protected_version_restricted($1) blocked",[version])).rows[0].blocked)
      fail(403,"PROTECTED_RUNTIME_REQUIRED","受保护资料须在独砺 Windows 受信查看器打开。");
  });
  let store: S3ObjectStore | undefined;
  function storage() {
    if (store) return store;
    const endpoint = process.env.DULI_S3_ENDPOINT,
      bucket = process.env.DULI_S3_BUCKET,
      credentials = storageCredentialsFromEnv(process.env);
    if (!endpoint || !bucket || !credentials)
      fail(503, "STORAGE_UNCONFIGURED", "尚未配置私有对象存储。");
    const url = new URL(endpoint);
    if (
      url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        url.hostname === "127.0.0.1" &&
        process.env.NODE_ENV !== "production"
      )
    )
      fail(503, "STORAGE_POLICY", "存储连接不符合部署策略。");
    return (store = new S3ObjectStore({
      endpoint,
      bucket,
      region: process.env.DULI_S3_REGION ?? "us-east-1",
      credentials,
      keyPrefix: process.env.DULI_S3_KEY_PREFIX,
      encryption: z
        .enum(["AES256", "aws:kms"])
        .optional()
        .parse(
          process.env.DULI_S3_ENCRYPTION ??
            (process.env.NODE_ENV === "production" ? "AES256" : undefined),
        ),
      kmsKeyId: process.env.DULI_S3_KMS_KEY_ID,
    }));
  }
  router.use(async (req, res, next) => {
    try {
      const principal = await identity.authenticate(req);
      res.locals.actor = principal.id;
      db.withPrincipal(principal, () => next());
    } catch (e) {
      next(e);
    }
  });
  const actor = (res: Response) => String(res.locals.actor);
  router.use((req,res,next)=>{
    const path=req.path;
    if(path==='/tasks/capabilities' && req.method==='GET')return next();
    if(['/tasks','/scheduling','/task-artifacts','/events','/notifications'].some(p=>path===p||path.startsWith(p+'/')))
      return res.status(503).json({code:ACCOUNT_TASK_FREEZE,message:'账号任务处于恢复安全隔离，普通学习和私人资产仍可使用。',retryable:false});
    next();
  });
  let scheduler: Promise<Scheduler> | undefined;
  const schedPool = process.env.SCHEDULER_DATABASE_URL
    ? new SchedulerPool({
        connectionString: process.env.SCHEDULER_DATABASE_URL,
        max: 3,
        connectionTimeoutMillis: 4000,
      })
    : undefined;
  const schedulerStore = schedPool
    ? pgStore(schedPool, db.principal)
    : undefined;
  function engine() {
    assertAccountTasksOpen();
    return (scheduler ??= (async () => {
      if (!schedPool || !schedulerStore)
        fail(503, "SCHEDULER_UNCONFIGURED", "未配置独立调度身份。");
      const authority = (await schedPool.query("SELECT id FROM hub.instance"))
        .rows[0].id;
      return recoveryCommands(new Scheduler(recoveryStore(schedulerStore,authority,recoveryClientConfig(authority,'cloud')), {
        authority,
        mode: "cloud",
        toolRead: async (resource, owner) => {
          if (resource.kind !== "asset") throw Error("LOCAL_FILES_UNAVAILABLE");
          const info = await schedulerStore.transaction(async (tx) => {
            await tx.scope(owner);
            return (
              await tx.query<{
                data: import("./recovery-resource").RecoveryObject;
              }>(
                "SELECT hub.sched_resource_info(?,?) data",
                resource.assetId,
                resource.versionId,
              )
            )[0].data;
          });
          if (
            !info ||
            Number(info.size) > 512 * 1024 ||
            info.bucket !== storage().bucket
          )
            throw Error("ASSET_SCOPE_REVOKED");
          const object = await storage().get({
            key: info.key,
            versionId: info.version,
            signal: AbortSignal.timeout(16000),
          });
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const b of object.body) {
            size += b.length;
            if (size > 512 * 1024) throw Error("TOOL_OUTPUT_LIMIT");
            chunks.push(b);
          }
          return {
            bytes: Buffer.concat(chunks),
            mediaType: "application/octet-stream",
          };
        },
        resourceCheck: async (owner, asset, version) => {
          const info = await schedulerStore.transaction(async (tx) => {
            await tx.scope(owner);
            return (
              await tx.query<{
                data: import("./recovery-resource").RecoveryObject;
              }>("SELECT hub.sched_resource_info(?,?) data", asset, version)
            )[0].data;
          });
          if (!info) throw Error("ASSET_UNAVAILABLE");
          await verifyRecoveryObject(storage(), info);
        },
      }),'scheduler',recoveryClientConfig(authority,'cloud'));
    })().catch((e) => {
      scheduler = undefined;
      throw e;
    }));
  }
  // This service-owned pool is never bound to a browser request's AsyncLocalStorage.
  const dispatchPool = process.env.SCHEDULER_DATABASE_URL
    ? new SchedulerPool({
        connectionString: process.env.SCHEDULER_DATABASE_URL,
        max: 2,
        connectionTimeoutMillis: 4000,
      })
    : undefined;
  const dispatchStore = dispatchPool ? pgStore(dispatchPool) : undefined;
  let dispatchEngine: Promise<Scheduler> | undefined;
  const getDispatchEngine = () =>
    (dispatchEngine ??= (async () => {
      assertAccountTasksOpen();
      if (!dispatchPool || !dispatchStore)
        throw Error("SCHEDULER_UNCONFIGURED");
      const authority = (
        await dispatchPool.query("SELECT id FROM hub.instance")
      ).rows[0].id;
      return recoveryCommands(new Scheduler(recoveryStore(dispatchStore,authority,recoveryClientConfig(authority,'cloud')), { authority, mode: "cloud",
        resourceCheck:async(owner,asset,version)=>{
          const info=await dispatchStore.transaction(async tx=>{
            await tx.scope(owner);
            return (await tx.query<{data:import("./recovery-resource").RecoveryObject}>("SELECT hub.sched_resource_info(?,?) data",asset,version))[0].data;
          });
          if(!info)throw Error("ASSET_UNAVAILABLE");
          await verifyRecoveryObject(storage(),info);
        },
      }),'scheduler',recoveryClientConfig(authority,'cloud'));
    })().catch((e) => {
      dispatchEngine = undefined;
      throw e;
    }));
  const stopEvents = async () => {}; // No account dispatcher is started while recovery safety is frozen.
  const taskHost=new OrdinaryTaskHost({
    engine:getDispatchEngine,workerPath:resolve("packages/scheduler/worker.mjs"),
    processScript:resolve("packages/scheduler/native/runtime/windows-process.exe"),maxConcurrent:4,
    journalDirectory:join(dirname(process.env.OBJECT_DIRECTORY??resolve(".local/p1-runtime/objects")),"ordinary-task-cleanup"),
    journalKey:process.env.OBJECT_ENCRYPTION_KEY?Buffer.from(process.env.OBJECT_ENCRYPTION_KEY,"hex"):undefined,
  });
  const executionAvailable=false; // P1.3.15 account rollback safety gate is not accepted.
  let hostScan:Promise<void>|undefined;
  const scanTasks=async()=>{
    if(!dispatchStore||!taskHost.availableSlots||!executionAvailable)return;
    const owners=await dispatchStore.transaction(async tx=>{
      await tx.scope("*");
      return tx.query<{owner_id:string}>("SELECT DISTINCT owner_id FROM sched_tasks WHERE status='QUEUED' AND enabled=1 AND cap IN ('verify','summarize') AND input_text NOT LIKE 'DULI-MIXED-INPUT:%' LIMIT 64");
    });
    for(const row of owners){
      if(!taskHost.availableSlots)break;
      const tasks=await (await getDispatchEngine()).center.queued(row.owner_id,taskHost.availableSlots);
      for(const task of tasks)taskHost.start(row.owner_id,task);
    }
  };
  const hostTimer=setInterval(()=>{
    if(!hostScan)hostScan=scanTasks().catch(()=>{}).finally(()=>{hostScan=undefined;});
  },1000);
  hostTimer.unref();
  router.use("/tasks",async(req,res,next)=>{
    try{
      res.json(await taskApi({
        owner:actor(res),space:"account",platform:"web",enabled:!!schedPool,
        executionAvailable,
        engine,start:()=>{
          if(!hostScan)hostScan=scanTasks().catch(()=>{}).finally(()=>{hostScan=undefined;});
        },
        readSource:async(asset,version)=>{
          await ordinaryVersion(actor(res),version);
          const stamp=await (await engine()).center.sourceStamp(actor(res),asset,version);
          const info=await schedulerStore!.transaction(async tx=>{
            await tx.scope(actor(res));
            return (await tx.query<{data:import("./recovery-resource").RecoveryObject}>("SELECT hub.sched_resource_info(?,?) data",asset,version))[0].data;
          });
          const metadata=await db.asUser(actor(res),async c=>(await c.query("SELECT v.mime,v.size_bytes FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE v.id=$1 AND a.id=$2 AND (a.owner_id=$3 OR (a.space='public' AND a.rights='public-distribution'))",[version,asset,actor(res)])).rows[0]);
          if(!info||!metadata||!["text/plain","text/markdown","text/csv"].includes(metadata.mime)||Number(metadata.size_bytes)>65536)
            throw Error("ORDINARY_TEXT_ASSET_REQUIRED");
          if(info.bucket!==storage().bucket)throw Error("ASSET_SCOPE_REVOKED");
          const object=await storage().get({key:info.key,versionId:info.version,signal:AbortSignal.timeout(16000)});
          const chunks:Buffer[]=[];let length=0;
          for await(const b of object.body){length+=b.length;if(length>65536)throw Error("ORDINARY_INPUT_LIMIT");chunks.push(Buffer.from(b));}
          const bytes=Buffer.concat(chunks),input=bytes.toString("utf8");
          if(!Buffer.from(input).equals(bytes)||createHash("sha256").update(bytes).digest("hex")!==info.sha256)throw Error("SOURCE_CORRUPT");
          return {input,source:{assetId:asset,versionId:version,stamp}};
        },
      },req.method,req.path,new URL(req.originalUrl,"http://local").searchParams,req.body));
    }catch(e){
      if(e instanceof Error&&/^[A-Z_]+$/.test(e.message)){
        next(new HttpException({code:e.message,message:"任务状态或权限已变化，请刷新后重试。"},e.message==="NOT_FOUND"?404:409));
      }else next(e);
    }
  });
  // Read-only probe identity, bounded independently from business connection queues.
  const diagnosticPool=new SchedulerPool({connectionString:process.env.APP_DATABASE_URL,max:1,connectionTimeoutMillis:2000,query_timeout:2000,idleTimeoutMillis:10000,application_name:'duli-diagnostics-health'});
  diagnosticPool.on('error',()=>console.warn('DIAGNOSTIC_POOL_CONNECTION_LOST'));
  router.get('/diagnostics',async(req,res,next)=>{
    try{
      const report=await collectDiagnosticReport({space:'account',snapshot:async()=> (await engine()).observability.snapshot(actor(res)),
        probes:[{id:'database',run:async()=>{await diagnosticPool.query('SELECT 1');}},
          process.env.DULI_S3_ENDPOINT?{id:'s3',run:async()=>{await storage().health();}}:{id:'s3',absent:'NOT_CONFIGURED'}],
        extraChecks:()=>protectedServiceChecks(process.env),backup:{schemaVersion:null,recoveryBlocked:null,automaticSnapshots:null,mode:'operator-managed'}});
      await identity.authenticate(req);
      res.setHeader('Cache-Control','no-store');res.json(report);
    }catch(e){next(e);}
  });
  router.get('/diagnostics/trace/:id',async(req,res,next)=>{
    try{
      const trace=await (await engine()).observability.trace(actor(res),uuid(req.params.id),Number(req.query.after??0),Number(req.query.executionOffset??0));
      await identity.authenticate(req);res.setHeader('Cache-Control','no-store');res.json(trace);
    }catch(e){if(e instanceof Error&&e.message==='NOT_FOUND')next(new HttpException({code:'NOT_FOUND',message:'任务不存在或无权访问。'},404));else next(e);}
  });
  const streams = new Set<ReturnType<typeof startEventStream>>();
  let sweep: Promise<void> | undefined;
  const sweepTimer = setInterval(() => {
    if (schedPool && !sweep)
      sweep = Promise.resolve().then(() => engine())
        .then((s) => s.maintain())
        .catch(() => console.warn("CLOUD_SCHEDULER_MAINTENANCE_DEFERRED"))
        .finally(() => {
          sweep = undefined;
        });
  }, 5000);
  sweepTimer.unref();
  router.get("/notifications", async (req, res) => {
    const v = z
      .object({
        category: z.string().optional(),
        unread: z.enum(["0", "1"]).optional(),
        before: z.coerce.number().int().nonnegative().optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      })
      .parse(req.query);
    res.json(
      await (
        await engine()
      ).events.list(actor(res), {
        category: v.category,
        unread: v.unread === "1",
        before: v.before,
        limit: v.limit,
      }),
    );
  });
  router.post("/notifications/read-all", async (_req, res) =>
    res.json(await (await engine()).events.markRead(actor(res))),
  );
  router.get("/notifications/:id", async (req, res) =>
    res.json(
      await (
        await engine()
      ).events.detail(actor(res), z.string().max(300).parse(req.params.id)),
    ),
  );
  router.post("/notifications/:id/read", async (req, res) =>
    res.json(
      await (
        await engine()
      ).events.markRead(actor(res), z.string().max(300).parse(req.params.id)),
    ),
  );
  router.get("/events/replay", async (req, res) =>
    res.json(
      await (
        await engine()
      ).events.replay(
        actor(res),
        z.string().max(2048).optional().parse(req.query.cursor),
      ),
    ),
  );
  router.get("/events/stream", async (req, res) => {
    const bus = (await engine()).events,
      owner = actor(res);
    await bus.ready(owner);
    const cursor = z
      .string()
      .max(2048)
      .optional()
      .parse(req.get("last-event-id") ?? req.query.cursor);
    const stream = startEventStream(
      req,
      res,
      cursor,
      (position, sink) => bus.push(owner, position, sink),
      () => bus.list(owner),
    );
    streams.add(stream);
    res.once("close", () => streams.delete(stream));
  });
  router.post("/scheduling/jobs", async (req, res) => {
    const v = z
      .object({
        taskId: z.string().uuid(),
        capability: z.enum(["verify", "summarize"]),
        input: z.string().max(65536),
        idempotencyKey: z.string().uuid().optional(),
      })
      .strict()
      .parse(req.body);
    const e = await engine();
    try {
      res.json({
        taskId: await e.enqueue(
          actor(res),
          v.taskId,
          v.capability,
          v.input,
          0,
          3600000,
          v.idempotencyKey,
        ),
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (
        code === "23505" ||
        (err instanceof Error && err.message === "IDEMPOTENCY_CONFLICT")
      )
        fail(409, "REQUEST_CONFLICT", "操作标识不能用于此请求。");
      if (err instanceof Error && err.message === "INVALID_TASK")
        fail(400, "INVALID_TASK", "任务参数不合法。");
      if (err instanceof Error && err.message === "QUEUE_FULL")
        fail(429, "QUEUE_FULL", "任务排队数量已达上限。");
      throw err;
    }
  });
  for (const action of ["cancel", "pause", "resume"] as const)
    router.post("/scheduling/jobs/:id/" + action, async (req, res) => {
      const v = z
        .object({
          expectedRevision: z.number().int().nonnegative(),
          requestId: z.string().uuid(),
        })
        .strict()
        .parse(req.body);
      const e = await engine();
      try {
        res.json(
          action === "resume"
            ? await e.resume(
                actor(res),
                uuid(req.params.id),
                v.expectedRevision,
              )
            : await e.control(
                actor(res),
                uuid(req.params.id),
                action,
                v.requestId,
                v.expectedRevision,
                true,
              ),
        );
      } catch (err) {
        if (err instanceof Error && /^[A-Z_]+$/.test(err.message))
          fail(
            err.message === "NOT_FOUND" ? 404 : 409,
            err.message,
            "状态或权限已变化，请核对任务后再操作。",
          );
        throw err;
      }
    });
  router.get("/scheduling/jobs/:id/control", async (req, res) => {
    const e = await engine();
    try {
      const v = await e.controlInfo(actor(res), uuid(req.params.id));
      res.json(
        v
          ? {
              status: v.status,
              reason: v.kind,
              noticeAt: v.notice_ms,
              stoppedAt: v.cleanup_ms,
              overdue: v.cleanupOverdue,
            }
          : null,
      );
    } catch (err) {
      if (err instanceof Error && err.message === "NOT_FOUND")
        fail(404, "NOT_FOUND", "任务不可访问。");
      throw err;
    }
  });
  router.get("/scheduling/jobs/:id", async (req, res) => {
    const e = await engine();
    try {
      res.json(await e.inspect(actor(res), uuid(req.params.id)));
    } catch (err) {
      if (err instanceof Error && err.message === "NOT_FOUND")
        fail(404, "NOT_FOUND", "任务不可访问。");
      throw err;
    }
  });
  router.get("/scheduling/jobs/:id/checkpoints", async (req, res) => {
    try {
      res.json(
        await (
          await engine()
        ).checkpoints.list(actor(res), uuid(req.params.id)),
      );
    } catch (e) {
      if (e instanceof Error && /^[A-Z_]+$/.test(e.message))
        fail(
          e.message === "NOT_FOUND" ? 404 : 409,
          e.message,
          "无法读取检查点。",
        );
      throw e;
    }
  });
  router.post("/scheduling/jobs/:id/recover", async (req, res) => {
    const v = z
      .object({
        checkpointId: z.string().uuid(),
        expectedRevision: z.number().int().nonnegative(),
        requestId: z.string().uuid(),
      })
      .strict()
      .parse(req.body);
    try {
      res.json(
        await (
          await engine()
        ).checkpoints.resume(
          actor(res),
          uuid(req.params.id),
          v.checkpointId,
          v.expectedRevision,
          v.requestId,
        ),
      );
    } catch (e) {
      if (e instanceof Error && /^[A-Z_]+$/.test(e.message))
        fail(
          e.message === "NOT_FOUND" ? 404 : 409,
          e.message,
          "恢复条件尚不满足。",
        );
      throw e;
    }
  });
  router.post("/security/extensions", async (req, res) => {
    try {
      res.json(
        await (await engine()).security.registerExtension(actor(res), req.body),
      );
    } catch (e) {
      if (e instanceof Error && /^[A-Z_]+$/.test(e.message))
        fail(409, e.message, "扩展声明未获接纳。");
      throw e;
    }
  });
  router.post("/scheduling/jobs/:id/tool-approvals", async (req, res) => {
    try {
      res.json(
        await (
          await engine()
        ).security.approve(actor(res), uuid(req.params.id), req.body),
      );
    } catch (e) {
      if (e instanceof Error && /^[A-Z_]+$/.test(e.message))
        fail(409, e.message, "工具审批条件未满足。");
      throw e;
    }
  });
  router.delete(
    "/scheduling/jobs/:id/tool-approvals/:grant",
    async (req, res) => {
      try {
        res.json(
          await (
            await engine()
          ).security.revoke(
            actor(res),
            uuid(req.params.id),
            uuid(req.params.grant),
          ),
        );
      } catch (e) {
        if (e instanceof Error && /^[A-Z_]+$/.test(e.message))
          fail(409, e.message, "授权不可撤销。");
        throw e;
      }
    },
  );
  router.post("/scheduling/jobs/:id/authorization", async (req, res) => {
    const v = z
      .object({
        enabled: z.boolean(),
        expectedGrantRevision: z.number().int().positive(),
        requestId: z.string().uuid(),
      })
      .strict()
      .parse(req.body);
    try {
      res.json(
        await (
          await engine()
        ).grantTask(
          actor(res),
          uuid(req.params.id),
          v.enabled,
          v.expectedGrantRevision,
          v.requestId,
        ),
      );
    } catch (e) {
      if (e instanceof Error && /^[A-Z_]+$/.test(e.message))
        fail(409, e.message, "任务授权已变化。");
      throw e;
    }
  });
  router.get("/security/audit", async (req, res) =>
    res.json(await (await engine()).security.audit(actor(res))),
  );
  const uploads = () => new HubUploads(db, storage());
  const taskError = (err: unknown): never => {
    if (err instanceof Error && /^[A-Z_]+$/.test(err.message))
      fail(
        err.message === "NOT_FOUND" ? 404 : 409,
        err.message,
        "任务权限或状态已变化。",
      );
    throw err;
  };
  router.get("/scheduling/jobs/:id/artifact", async (req, res) => {
    try {
      res.json(
        await (
          await engine()
        ).consistency.candidate(actor(res), uuid(req.params.id)),
      );
    } catch (e) {
      taskError(e);
    }
  });
  router.post("/task-artifacts/:id/approve", async (req, res) => {
    try {
      const v = z
        .object({
          requestId: z.string().uuid(),
          expectedRevision: z.number().int().nonnegative(),
        })
        .strict()
        .parse(req.body);
      res.json(
        await (
          await engine()
        ).consistency.approve(
          actor(res),
          uuid(req.params.id),
          v.requestId,
          v.expectedRevision,
        ),
      );
    } catch (e) {
      taskError(e);
    }
  });
  router.get("/task-artifacts", async (req, res) => {
    try { res.json(await (await engine()).consistency.listCandidates(actor(res), Number(req.query.offset || 0),req.query.taskId?uuid(req.query.taskId):undefined)); }
    catch (error) { taskError(error); }
  });
  router.get("/task-artifacts/:id/preview", async (req, res) => {
    try { res.json(await (await engine()).consistency.preview(actor(res), uuid(req.params.id))); }
    catch (error) { taskError(error); }
  });
  router.post("/task-artifacts/:id/reject", async (req, res) => {
    try {
      const input = z.object({requestId:z.string().uuid(), expectedRevision:z.number().int().nonnegative()}).strict().parse(req.body);
      res.json(await (await engine()).consistency.reject(actor(res), uuid(req.params.id), input.requestId, input.expectedRevision));
    } catch (error) { taskError(error); }
  });
  router.post("/task-artifacts/:id/archive", async (req, res) => {
    try {
      assertTaskArchiveOpen();
      const id = uuid(req.params.id),
        owner = actor(res),
        e = await engine(),
        a = await e.consistency.artifact(owner, id),
        u = uploads();
      await db.asUser(owner, async (c) => {
        const check = (
          await c.query("SELECT hub.sched_archive_preflight($1) ok", [id])
        ).rows[0].ok;
        if (!check) fail(409, "ARCHIVE_APPROVAL_REQUIRED", "请先确认候选。");
      });
      const opened = await u.begin(
        owner,
        artifactSpec(id, a.result_hash, a.content_hash),
      );
      const upload = String(opened.id);
      await e.consistency.bindUpload(owner, id, upload);
      if (opened.state === "UPLOAD_PENDING")
        await u.part(
          owner,
          upload,
          1,
          Buffer.from(artifactContent(a.result_hash)),
          id,
        );
      res.json(await u.finish(owner, upload, id));
    } catch (e) {
      taskError(e);
    }
  });

  router.get("/processing/capabilities", (_req, res) =>
    res.json({ items: processorCapabilities }),
  );
  router.get("/formats", async (_req, res) => {
    const canPublishPublic = await db.asUser(actor(res), async (c) =>
      Boolean(
        (await c.query("SELECT id FROM hub.curators WHERE id=hub.actor()"))
          .rowCount,
      ),
    );
    res.json({
      categories,
      formats: ASSET_FORMATS,
      partSize: PART,
      canPublishPublic: false,
    });
  });
  router.post("/imports", async (req, res) => {
    res.json(await uploads().begin(actor(res), req.body));
  });
  router.put(
    "/imports/:id/parts/:no",
    uploadAdmission.part,
    express.raw({ type: "application/octet-stream", limit: PART }),
    async (req, res) => {
      const value = await uploadAdmission.run(res, async () => {
        if (!Buffer.isBuffer(req.body)) fail(415, "PART_BINARY", "请使用二进制分片。");
        return uploads().part(actor(res), uuid(req.params.id), Number(req.params.no), req.body);
      });
      res.json(value);
    },
  );
  router.post("/imports/:id/finish", uploadAdmission.completion, async (req, res) => {
    const value = await uploadAdmission.run(res, () => uploads().finish(actor(res), uuid(req.params.id)));
    res.json(value);
  });
  router.delete("/imports/:id", async (req, res) => {
    res.json(await uploads().cancel(actor(res), uuid(req.params.id)));
  });
  router.get("/assets", async (req, res) => {
    const q = z
      .object({
        q: z.string().max(180).default(""),
        category: z.string().max(30).default(""),
        space: z.enum(["", "private", "public"]).default(""),
        tag: z.string().max(40).default(""),
        subject: z.string().max(80).default(""),
        year: z.coerce.number().int().optional(),
        source: z.string().max(80).default(""),
        review: z.string().max(80).default(""),
        state: z.string().max(40).default(""),
        since: z.string().datetime().optional(),
        view: z.enum(["all", "recent", "favorites", "trash"]).default("all"),
        sort: z.enum(["updated", "name", "created"]).default("updated"),
        offset: z.coerce.number().int().min(0).max(1000000).default(0),
        limit: z.coerce.number().int().min(1).max(100).default(40),
      })
      .parse(req.query);
    const order =
      q.view === "recent"
        ? "p.seen_at DESC"
        : {
            updated: "a.updated_at DESC",
            name: "a.name",
            created: "a.created_at DESC",
          }[q.sort];
    const rows = await db.asUser(
      actor(res),
      async (c) =>
        (
          await c.query(
            `SELECT a.*,coalesce(p.favorite,false) favorite,v.state FROM hub.assets a LEFT JOIN hub.preferences p ON p.asset_id=a.id AND p.owner_id=hub.actor() LEFT JOIN hub.versions v ON v.asset_id=a.id AND v.seq=a.revision
 WHERE a.purge_state='retained' AND (a.deleted_at IS NOT NULL)=($1='trash') AND ($1<>'recent' OR p.seen_at IS NOT NULL) AND ($1<>'favorites' OR p.favorite) AND strpos(lower(a.name),lower($2))>0 AND ($3='' OR category=$3 OR ($3='ai' AND source_type='ai')) AND ($4='' OR space=$4) AND ($5='' OR $5=ANY(tags)) AND ($6='' OR subject=$6) AND ($7::int IS NULL OR exam_year=$7) AND ($8='' OR source_type=$8) AND ($9='' OR review=$9) AND ($10='' OR v.state=$10) AND ($11::timestamptz IS NULL OR a.created_at>=$11) ORDER BY ${order},a.id LIMIT $12 OFFSET $13`,
            [
              q.view,
              q.q,
              q.category,
              q.space,
              q.tag,
              q.subject,
              q.year ?? null,
              q.source,
              q.review,
              q.state,
              q.since ?? null,
              q.limit + 1,
              q.offset,
            ],
          )
        ).rows,
    );
    res.json({
      items: rows.slice(0, q.limit),
      next: rows.length > q.limit ? q.offset + q.limit : null,
    });
  });
  router.get("/assets/:id", async (req, res) => {
    const id = uuid(req.params.id);
    res.json(
      await db.asUser(actor(res), async (c) => {
        const a = (
          await c.query(
            "SELECT * FROM hub.assets WHERE id=$1 AND deleted_at IS NULL",
            [id],
          )
        ).rows[0];
        if (!a) fail(404, "NOT_FOUND", "资料不可用。");
        await c.query(
          "INSERT INTO hub.preferences(owner_id,asset_id,seen_at) VALUES(hub.actor(),$1,now()) ON CONFLICT(owner_id,asset_id) DO UPDATE SET seen_at=now()",
          [id],
        );
        const versions = (
          await c.query(
            "SELECT v.id,v.seq,v.filename,v.mime,v.size_bytes,v.sha256,v.state,v.created_at,s.source_ref,s.source_type,s.rights,s.scope,s.generating_task_id FROM hub.versions v LEFT JOIN hub.version_sources s ON s.version_id=v.id WHERE v.asset_id=$1 ORDER BY v.seq DESC",
            [id],
          )
        ).rows;
        const protectedAvailable=(await c.query("SELECT to_regprocedure('hub.protected_version_restricted(uuid)') f")).rows[0].f;
        if(protectedAvailable)for(const version of versions)version.protected=(await c.query('SELECT hub.protected_version_restricted($1) blocked',[version.id])).rows[0].blocked;
        const history = (
          await c.query(
            "SELECT action,at FROM hub.audit WHERE asset_id=$1 ORDER BY id DESC LIMIT 50",
            [id],
          )
        ).rows;
        const relations = (
          await c.query(
            "SELECT r.* FROM hub.relations r JOIN hub.versions v ON r.version_id=v.id WHERE v.asset_id=$1",
            [id],
          )
        ).rows;
        const processing = (
          await c.query(
            "SELECT p.operation,p.state,p.reason,p.at,p.version_id FROM hub.processing_records p JOIN hub.versions v ON v.id=p.version_id WHERE v.asset_id=$1 ORDER BY p.id DESC LIMIT 50",
            [id],
          )
        ).rows;
        return { asset: a, versions, history, relations, processing };
      }),
    );
  });
  router.post("/assets/:id/favorite", async (req, res) => {
    const id = uuid(req.params.id),
      on = z.boolean().parse(req.body?.on);
    await db.asUser(actor(res), async (c) => {
      if (
        !(
          await c.query(
            "SELECT id FROM hub.assets WHERE id=$1 AND deleted_at IS NULL",
            [id],
          )
        ).rowCount
      )
        fail(404, "NOT_FOUND", "资料不可用。");
      await c.query(
        "INSERT INTO hub.preferences(owner_id,asset_id,favorite) VALUES(hub.actor(),$1,$2) ON CONFLICT(owner_id,asset_id) DO UPDATE SET favorite=$2",
        [id, on],
      );
    });
    res.json({ ok: true });
  });
  for (const action of ["trash", "restore"] as const)
    router.post("/assets/:id/" + action, async (req, res) => {
      const id = uuid(req.params.id);
      const changePrincipal=db.principal();
      if(protectedDomain.authority&&changePrincipal)await protectedDomain.authority.fenceAsset({id:changePrincipal.owner,sessionId:changePrincipal.sessionId,permissionRevision:changePrincipal.revision} as import("../identity").Principal,id);
      await db.asUser(actor(res), async (c) => {
        if (
          !(
            await c.query(
              "UPDATE hub.assets SET deleted_at=" +
                (action === "trash" ? "now()" : "NULL") +
                ",updated_at=now() WHERE id=$1 AND owner_id=hub.actor() AND purge_state='retained' RETURNING id",
              [id],
            )
          ).rowCount
        )
          fail(404, "NOT_FOUND", "不可修改该资源。");
        await c.query(
          "INSERT INTO hub.audit(owner_id,asset_id,action) VALUES(hub.actor(),$1,$2)",
          [id, action],
        );
        if (action === "trash")
          await c.query(
            "UPDATE hub.grants SET revoked=true WHERE asset_id=$1",
            [id],
          );
      });
      res.json({ ok: true });
    });
  router.post("/assets/:id/purge", async (req, res) => {
    await purgeAsset(db, storage(), actor(res), uuid(req.params.id));
    res.json({ ok: true });
  });
  router.post("/assets/:id/grant", async (req, res) => {
    const id = uuid(req.params.id),
      g = z
        .object({
          grantee: z.string().uuid(),
          expiresAt: z.string().datetime(),
          revoked: z.boolean(),
        })
        .strict()
        .parse(req.body);
    const grantPrincipal=db.principal();
    if(!g.revoked)fail(503,'CROSS_USER_GRANT_SAFETY_FROZEN','跨用户新授权与重新授权尚未通过恢复安全验收。');
    if(protectedDomain.authority&&grantPrincipal)await protectedDomain.authority.fenceAsset({id:grantPrincipal.owner,sessionId:grantPrincipal.sessionId,permissionRevision:grantPrincipal.revision} as import("../identity").Principal,id);
    await db.asUser(actor(res), async (c) => {
      if (
        !(
          await c.query(
            "SELECT id FROM hub.assets WHERE id=$1 AND owner_id=hub.actor() AND deleted_at IS NULL AND rights='public-distribution' FOR UPDATE",
            [id],
          )
        ).rowCount
      )
        fail(403, "NO_DISTRIBUTION_RIGHTS", "无分发授权。");
      await c.query(
        "INSERT INTO hub.grants(asset_id,owner_id,grantee,expires_at,revoked) VALUES($1,hub.actor(),$2,$3,$4) ON CONFLICT(asset_id,grantee) DO UPDATE SET revoked=$4,expires_at=$3",
        [id, g.grantee, g.expiresAt, g.revoked],
      );
      await c.query(
        "INSERT INTO hub.audit(owner_id,asset_id,action) VALUES(hub.actor(),$1,'grant_changed')",
        [id],
      );
    });
    res.json({ ok: true });
  });
  router.post("/references", async (req, res) => {
    const refs = z
      .array(
        z.object({
          assetId: z.string().uuid(),
          versionId: z.string().uuid().optional(),
        }),
      )
      .min(1)
      .max(50)
      .parse(req.body?.items);
    res.json({
      items: await db.asUser(actor(res), async (c) => {
        for (const target of [...new Set(refs.map((x) => x.assetId))].sort())
          await c.query(
            "SELECT pg_advisory_xact_lock_shared(hashtextextended($1,12))",
            [target],
          );
        const items = [];
        for (const x of refs) {
          const row = (
            await c.query(
              "SELECT a.id,v.id version_id,a.name,vs.source_ref,v.sha256,(SELECT id FROM hub.instance) AS authority_id FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id JOIN hub.version_sources vs ON vs.version_id=v.id WHERE a.id=$1 AND (v.id=$2::uuid OR ($2::uuid IS NULL AND v.seq=a.revision)) AND a.deleted_at IS NULL AND v.state='ACTIVE'",
              [x.assetId, x.versionId ?? null],
            )
          ).rows[0];
          if (!row)
            fail(410, "REFERENCE_UNAVAILABLE", "引用已失效或没有权限。");
          await c.query(
            "INSERT INTO hub.refs(id,owner_id,version_id) VALUES($1,hub.actor(),$2) ON CONFLICT(owner_id,version_id) DO NOTHING",
            [randomUUID(), row.version_id],
          );
          const ref = (
            await c.query(
              "SELECT id FROM hub.refs WHERE version_id=$1 AND owner_id=hub.actor()",
              [row.version_id],
            )
          ).rows[0];
          items.push({ ...row, reference_id: ref.id });
        }
        return items;
      }),
    });
  });
  router.get("/references/:id", async (req, res) => {
    const row = await db.asUser(
      actor(res),
      async (c) =>
        (
          await c.query(
            "SELECT r.id reference_id,v.id version_id,a.id asset_id,a.name,v.sha256,vs.source_ref FROM hub.refs r JOIN hub.versions v ON v.id=r.version_id JOIN hub.assets a ON a.id=v.asset_id JOIN hub.version_sources vs ON vs.version_id=v.id WHERE r.id=$1 AND a.deleted_at IS NULL AND v.state='ACTIVE'",
            [uuid(req.params.id)],
          )
        ).rows[0],
    );
    if (!row) fail(410, "REFERENCE_UNAVAILABLE", "引用已失效。");
    res.json(row);
  });
  router.get("/versions/:id/preview", async (req, res) => {
    const id = uuid(req.params.id),
      row = await db.asUser(
        actor(res),
        async (c) =>
          (
            await c.query(
              "SELECT p.ciphertext FROM hub.previews p JOIN hub.versions v ON v.id=p.version_id JOIN hub.assets a ON a.id=v.asset_id WHERE v.id=$1 AND a.deleted_at IS NULL AND v.state='ACTIVE'",
              [id],
            )
          ).rows[0],
      );
    if (!row) fail(404, "NO_PREVIEW", "预览不可用。");
    await ordinaryVersion(actor(res),id);
    res
      .type("text/plain")
      .send(
        readPreview(
          Buffer.from(process.env.OBJECT_ENCRYPTION_KEY!, "hex"),
          id,
          row.ciphertext,
        ),
      );
  });
  router.get("/versions/:id/content", async (req, res) => {
    const id = uuid(req.params.id),
      owner = actor(res);
    const read = () =>
      db.asUser(
        owner,
        async (c) =>
          (
            await c.query(
              "SELECT v.* FROM hub.versions v JOIN hub.assets a ON a.id=v.asset_id WHERE v.id=$1 AND a.deleted_at IS NULL AND v.state='ACTIVE'",
              [id],
            )
          ).rows[0],
      );
    const v = await read();
    if (!v) fail(404, "NOT_FOUND", "文件未通过检查或不可访问。");
    await ordinaryVersion(owner,id);
    let range: { start: number; end: number } | undefined;
    const total = Number(v.size_bytes);
    if (req.headers.range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
      if (!m || Number(m[1]) >= total) fail(416, "RANGE", "范围无效。");
      range = {
        start: Number(m[1]),
        end: m[2] ? Math.min(total - 1, Number(m[2])) : total - 1,
      };
      if (range.end < range.start) fail(416, "RANGE", "范围无效。");
    }
    if (v.storage_bucket !== storage().bucket)
      fail(503, "STORE_CHANGED", "存储位置已变化，请联系管理员。");
    const out = await storage().get({
      key: v.storage_key,
      versionId: v.store_version,
      range,
      signal: AbortSignal.timeout(120000),
    });
    await db.asUser(owner, (c) =>
      c.query(
        "INSERT INTO hub.audit(owner_id,asset_id,version_id,action) VALUES($1,$2,$3,'download')",
        [owner, v.asset_id, id],
      ),
    );
    res.set({
      "Content-Type": v.mime,
      "Accept-Ranges": "bytes",
      "Content-Length": String(range ? range.end - range.start + 1 : total),
      "Content-Disposition":
        "attachment; filename*=UTF-8''" + encodeURIComponent(v.filename),
      "Cache-Control": "private,no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (range)
      res
        .status(206)
        .set("Content-Range", `bytes ${range.start}-${range.end}/${total}`);
    res.on("close", () => out.body.destroy());
    let check = 0;
    try {
      for await (const chunk of out.body) {
        if (check <= 0) {
          await identity.authenticate(req);
          if (!(await read())) throw Error("REVOKED");
          check = 1024 * 1024;
        }
        check -= chunk.length;
        if (!res.write(chunk))
          await once(res, "drain", { signal: AbortSignal.timeout(15000) });
      }
      res.end();
    } catch {
      res.destroy();
    }
  });
  router.use(
    (e: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (
        e instanceof Error &&
        /^(CURSOR_|EVENTS_|EVENT_|DEVICE_SESSION_REVOKED|NOT_FOUND)/.test(
          e.message,
        )
      ) {
        res
          .status(
            e.message === "NOT_FOUND"
              ? 404
              : e.message === "DEVICE_SESSION_REVOKED"
                ? 401
                : 409,
          )
          .json({
            code: e.message,
            message: "事件权限或游标已变化，请重新获取通知。",
          });
        return;
      }
      const status =
        e instanceof HttpException
          ? e.getStatus()
          : e instanceof ZodError
            ? 400
            : 503;
      res.status(status).json(
        e instanceof HttpException
          ? e.getResponse()
          : {
              code: status === 400 ? "INVALID_INPUT" : "ASSET_UNAVAILABLE",
              message:
                status === 400
                  ? "请检查资产参数。"
                  : "操作未确认，请稍后重试。",
            },
      );
    },
  );
  const stop = options.enableAssetReconciliation === false
    ? async () => {}
    : startAssetReconciliation(db, storage);
  return {
    router,
    close: async () => {
      clearInterval(hostTimer);
      await hostScan;
      await taskHost.close();
      for (const stream of streams) await stream.done();
      await stopEvents();
      await protectedDomain.close();
      await dispatchPool?.end();
      clearInterval(sweepTimer);
      await sweep;
      await schedPool?.end();
      await diagnosticPool.end();
      await stop();
      store?.close();
    },
  };
}
