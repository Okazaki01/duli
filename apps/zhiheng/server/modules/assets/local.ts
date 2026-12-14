import {protectedDigest,upgradeProtected,commitCipherPackage,PROTECTED_MIME,isProtectedVersion} from "../../../../../packages/revocable/local-store";
import {bundleDigest,upgradeBundle,commitBundle} from '../../../../../packages/revocable/bundle';
import {decisionDigest,installDecisionGuards} from "../../../../../packages/scheduler/src/delivery-schema";
import {
  eventDigest,
  upgradeEvents,
} from "../../../../../packages/scheduler/src/event-schema";
import { startEventDispatcher } from "../../../../../packages/scheduler/src/event-dispatcher";
import {
  securityDigest,
  upgradeSecurity,
} from "../../../../../packages/scheduler/src/security-schema";
import {
  registerFileRoot,
  readGrantedFile,
} from "../../../../../packages/scheduler/file-access";
import {
  checkpointDigest,
  upgradeCheckpoints,
} from "../../../../../packages/scheduler/src/checkpoint-schema";
import { artifactContent } from "../../../../../packages/scheduler/src/consistency-schema";
import {
  artifactSpec,
  localArchive,
  commitLocalArchive,
} from "../../../../../packages/scheduler/src/archive";
import {
  consistencyDigest,
  upgradeConsistency,
} from "../../../../../packages/scheduler/src/consistency-schema";
import { Scheduler } from "../../../../../packages/scheduler/src/engine";
import { recoveryStore, recoveryCommands, recoveryClientConfig, recoveryLedgerSchema, securityProjection } from "../../../../../packages/scheduler/src/recovery-store";
import { taskApi } from "../../../../../packages/scheduler/src/task-api";
import { assertTaskArchiveOpen } from '../../../../../packages/scheduler/src/convergence-policy';
import { OrdinaryTaskHost } from "../../../../../packages/scheduler/ordinary-host.mjs";
import { sqliteStore } from "../../../../../packages/scheduler/src/stores";
import {
  controlDigest,
  upgradeControl,
} from "../../../../../packages/scheduler/src/control-schema";
import { schedulerSchemaV2 } from "../../../../../packages/scheduler/src/sqlite-schema";
import { dispatch } from "../../../../../packages/scheduler/src/dispatch";
import { readPreview } from "../../../../../packages/asset-inspection/src/preview";
import { processorCapabilities } from "../../../../../packages/hub-contracts/src/processing";
import {
  expectedPartSize,
  canFinalize,
} from "../../../../../packages/hub-core/src/intake";
import { DatabaseSync } from "node:sqlite";
import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  hkdfSync,
} from "node:crypto";
import { mkdirSync, realpathSync, existsSync } from "node:fs";
import {
  open,
  readFile,
  unlink,
  statfs,
  rename,
  opendir,
  lstat,
} from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import {
  PART,
  importSpec,
  categories,
  type Spec,
} from "../../../../../packages/hub-contracts/src/imports";
import { ASSET_FORMATS, inspectAssetFile } from "../../../shared/asset-formats";
import { z } from "zod";

import { localSchemaV1 } from "./migrations.js";
import {
  LocalError,
  bad,
  sha,
  uid,
  type LocalCall,
  type LocalResponse,
  type Asset,
  type Version,
} from "./local-protocol.js";
export {
  LocalError,
  type LocalCall,
  type LocalResponse,
} from "./local-protocol.js";
import { handleIntake } from "./local-intake.js";
import { handleCatalog } from "./local-catalog.js";
import { localDiagnosticReport } from "./local-diagnostics";
export class LocalHub {
  private db: DatabaseSync;
  private scheduler?: Scheduler;
  private taskHost?: OrdinaryTaskHost;
  private hostScan = false;
  private hostTimer?: NodeJS.Timeout;
  private stopEvents?: () => Promise<void>;
  private schedulerDb?: DatabaseSync;
  private schedulerTimer?: NodeJS.Timeout;
  private schedulerTick?: Promise<void>;
  private root: string;
  private key: Buffer;
  private objects: string;
  private busy = new Set<string>();
  private timer: NodeJS.Timeout;
  private maintenance?: Promise<void>;
  private scan?: Awaited<ReturnType<typeof opendir>>;
  constructor(root: string, master: Buffer, private taskRuntime?: {workerPath:string;processScript:string}) {
    this.root = root;
    if (existsSync(root + ".restore-intent.json"))
      bad(503, "RESTORE_INTERRUPTED", "恢复切换未完成，请先运行恢复接管工具。");
    mkdirSync(root, { recursive: true });
    if (realpathSync.native(root).toLowerCase() !== resolve(root).toLowerCase())
      throw Error("INVALID_HUB_ROOT");
    this.objects = join(root, "objects");
    mkdirSync(this.objects, { recursive: true });
    if (
      realpathSync.native(this.objects).toLowerCase() !==
      this.objects.toLowerCase()
    )
      throw Error("INVALID_OBJECT_ROOT");
    this.db = new DatabaseSync(join(root, "hub.db"));
    this.db.exec(
      "PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=4000",
    );
    const ver = this.db.prepare("PRAGMA user_version").get()?.user_version;
    if (Number(ver) > 10) throw Error("INCOMPATIBLE_HUB_SCHEMA");
    this.tx(() => {
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL)",
      );
      const previous = this.db
          .prepare("SELECT sha256 FROM schema_migrations WHERE version=1")
          .get(),
        digest = sha(localSchemaV1);
      if (
        (previous && previous.sha256 !== digest) ||
        (Number(ver) >= 1 && !previous)
      )
        throw Error("UNRECOGNIZED_HUB_SCHEMA");
      if (!previous) {
        this.db.exec(localSchemaV1);
        this.db
          .prepare("INSERT INTO schema_migrations VALUES(1,?)")
          .run(digest);
      }
      this.db
        .prepare("INSERT OR IGNORE INTO meta(k,v) VALUES('owner',?)")
        .run(randomUUID());
      this.db
        .prepare(
          "INSERT OR IGNORE INTO meta(k,v) VALUES('recoveryGeneration',?)",
        )
        .run(randomUUID());
      if (Number(ver) >= 2) {
        if (
          Number(ver) >= 3 &&
          this.db
            .prepare("SELECT sha256 FROM schema_migrations WHERE version=3")
            .get()?.sha256 !== controlDigest
        )
          throw Error("UNKNOWN_CONTROL_SCHEMA");
        if (
          this.db
            .prepare("SELECT sha256 FROM schema_migrations WHERE version=2")
            .get()?.sha256 !== sha(schedulerSchemaV2)
        )
          throw Error("INVALID_SCHEDULER_SCHEMA");
      } else this.db.exec("PRAGMA user_version=1");
    });
    if (
      Number(ver) >= 4 &&
      this.db
        .prepare("SELECT sha256 FROM schema_migrations WHERE version=4")
        .get()?.sha256 !== consistencyDigest
    )
      throw Error("UNKNOWN_CONSISTENCY_SCHEMA");
    if (
      Number(ver) >= 5 &&
      this.db
        .prepare("SELECT sha256 FROM schema_migrations WHERE version=5")
        .get()?.sha256 !== checkpointDigest
    )
      throw Error("UNKNOWN_CHECKPOINT_SCHEMA");
    if (
      Number(ver) >= 6 &&
      this.db
        .prepare("SELECT sha256 FROM schema_migrations WHERE version=6")
        .get()?.sha256 !== securityDigest
    )
      throw Error("UNKNOWN_SECURITY_SCHEMA");
    if (
      Number(ver) >= 7 &&
      this.db
        .prepare("SELECT sha256 FROM schema_migrations WHERE version=7")
        .get()?.sha256 !== eventDigest
    )
      throw Error("UNKNOWN_EVENT_SCHEMA");
    if (Number(ver) >= 8 && this.db.prepare("SELECT sha256 FROM schema_migrations WHERE version=8").get()?.sha256 !== decisionDigest)
      throw Error("UNKNOWN_DELIVERY_SCHEMA");
    if(Number(ver)>=9 && this.db.prepare("SELECT sha256 FROM schema_migrations WHERE version=9").get()?.sha256!==protectedDigest)throw Error("UNKNOWN_PROTECTED_SCHEMA");
    if(Number(ver)>=10 && this.db.prepare("SELECT sha256 FROM schema_migrations WHERE version=10").get()?.sha256!==bundleDigest)throw Error('UNKNOWN_BUNDLE_SCHEMA');
    this.key = Buffer.from(
      hkdfSync(
        "sha256",
        master,
        "DULI-AssetCenter-v1",
        "encrypted object chunks",
        32,
      ),
    );
    this.timer = setInterval(() => {
      if (!this.maintenance)
        this.maintenance = this.maintain()
          .catch(() => {})
          .finally(() => {
            this.maintenance = undefined;
          });
    }, 60000);
    this.timer.unref();
    if (Number(ver) >= 2) this.enableScheduler();
    if(this.taskRuntime&&this.db.prepare("SELECT v FROM meta WHERE k='taskCenterEnabled'").get()?.v==="1")
      this.startTaskHost();
  }
  private enableScheduler() {
    if (this.scheduler) return this.scheduler;
    if (
      Number(this.db.prepare("PRAGMA user_version").get()?.user_version) === 1
    ) {
      // Only an explicitly privileged supervisor command upgrades hub.db, never a learning/asset read.
      const snapshot = join(
        this.root,
        "pre-scheduler-v1-" + randomUUID() + ".db",
      );
      this.db.prepare("VACUUM INTO ?").run(snapshot);
      const check = new DatabaseSync(snapshot, { readOnly: true });
      try {
        if (check.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
          throw Error("SNAPSHOT_INVALID");
      } finally {
        check.close();
      }
      this.tx(() => {
        this.db.exec(schedulerSchemaV2);
        this.db
          .prepare("INSERT INTO schema_migrations(version,sha256) VALUES(2,?)")
          .run(sha(schedulerSchemaV2));
        this.db.exec("PRAGMA user_version=2");
      });
    }
    this.schedulerDb = new DatabaseSync(join(this.root, "hub.db"));
    const authority = String(
      this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v,
    );
    const recoveryConfig=recoveryClientConfig(authority,'local');
    this.scheduler = recoveryCommands(new Scheduler(recoveryStore(sqliteStore(this.schedulerDb),authority,recoveryConfig), {
      authority,
      mode: "local",
      fileRoot: (path) =>
        registerFileRoot(path, [this.root, dirname(this.root)]),
      toolRead: async (resource) => {
        if (resource.kind === "file")
          return readGrantedFile(resource.root, resource.relative);
        const v = this.db
          .prepare(
            "SELECT v.* FROM versions v JOIN assets a ON a.id=v.asset_id WHERE v.id=? AND a.id=? AND a.deleted_at IS NULL AND v.state='ACTIVE'",
          )
          .get(resource.versionId, resource.assetId);
        if(v && v.mime===PROTECTED_MIME)throw Error("PROTECTED_RUNTIME_REQUIRED");
        if (!v || Number(v.size_bytes) > 512 * 1024)
          throw Error("TOOL_OUTPUT_LIMIT");
        return {
          bytes: await this.plain(String(v.object_id), 1),
          mediaType: String(v.mime),
        };
      },
      resourceCheck: async (_owner, asset, version) => {
        const v = this.db
          .prepare(
            "SELECT object_id,size_bytes,sha256 FROM versions WHERE id=? AND asset_id=?",
          )
          .get(version, asset);
        if (!v) throw Error("ASSET_UNAVAILABLE");
        const hash = createHash("sha256");
        for (let n = 1; n <= Math.ceil(Number(v.size_bytes) / PART); n++)
          hash.update(await this.plain(String(v.object_id), n));
        if (hash.digest("hex") !== v.sha256) throw Error("SOURCE_CORRUPT");
      },
    }),'scheduler',recoveryConfig);
    this.schedulerTimer = setInterval(() => {
      if (!this.schedulerTick)
        this.schedulerTick = this.scheduler!.maintain()
          .catch(() => console.warn("LOCAL_SCHEDULER_MAINTENANCE_DEFERRED"))
          .finally(() => {
            this.schedulerTick = undefined;
          });
    }, 1000);
    this.schedulerTimer.unref();
    if (
      Number(this.db.prepare("PRAGMA user_version").get()?.user_version) >=
        7 &&
      !this.stopEvents
    )
      this.stopEvents = startEventDispatcher(() => this.scheduler!.events);
    return this.scheduler;
  }
  private startTaskHost(){
    if(this.taskHost || !this.taskRuntime)return;
    this.taskHost=new OrdinaryTaskHost({engine:async()=>this.enableScheduler(),...this.taskRuntime,
      journalDirectory:join(this.root,"ordinary-task-cleanup"),journalKey:this.key});
    const poll=async()=>{
      if(this.hostScan || !this.taskHost || !this.taskHost.availableSlots)return;
      this.hostScan=true;
      try{
        const owner=String(this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v);
        const tasks=await this.enableScheduler().center.queued(owner,this.taskHost.availableSlots);
        for(const task of tasks)this.taskHost.start(owner,task);
      }finally{this.hostScan=false;}
    };
    this.hostTimer=setInterval(()=>{void poll().catch(()=>{});},750);
    this.hostTimer.unref();
    void poll().catch(()=>{});
  }
  async deliverEvents(
    generation: string,
    cursor: string | undefined,
    sink: Parameters<
      import("../../../../../packages/scheduler/src/event-bus").EventBus["push"]
    >[2],
  ) {
    const owner = String(
      this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v,
    );
    if (
      Number(this.db.prepare("PRAGMA user_version").get()?.user_version) < 7
    )
      bad(409, "EVENTS_MIGRATION_REQUIRED", "请先启用通知。");
    return this.enableScheduler().events.push(owner, cursor, sink, generation);
  }
  async close() {
    clearInterval(this.hostTimer);
    clearInterval(this.schedulerTimer);
    await this.taskHost?.close();
    await this.stopEvents?.();
    await this.schedulerTick;
    this.schedulerDb?.close();
    clearInterval(this.timer);
    await this.maintenance;
    await this.scan?.close();
    this.db.close();
  }
  private async maintain() {
    this.scan ??= await opendir(this.objects);
    for (let i = 0; i < 64; i++) {
      const d = await this.scan.read();
      if (!d) {
        await this.scan.close();
        this.scan = undefined;
        break;
      }
      const m = /^([0-9a-f-]{36})-[0-9]+\.bin(?:\.pending)?$/.exec(d.name);
      if (!m || !this.db.prepare("SELECT id FROM imports WHERE id=?").get(m[1]))
        this.db
          .prepare("INSERT OR REPLACE INTO orphan_observations VALUES(?,?)")
          .run(d.name, new Date().toISOString());
    }
    const v = this.db
      .prepare(
        "SELECT v.* FROM versions v JOIN assets a ON a.id=v.asset_id LEFT JOIN integrity i ON i.version_id=v.id WHERE a.deleted_at IS NULL AND (i.at IS NULL OR julianday('now')-julianday(i.at)>1) ORDER BY i.at LIMIT 1",
      )
      .get() as unknown as Version | undefined;
    if (v) {
      let outcome = "OK";
      try {
        const h = createHash("sha256");
        for (let i = 1; i <= Math.ceil(v.size_bytes / PART); i++)
          h.update(await this.plain(v.object_id, i));
        if (h.digest("hex") !== v.sha256) outcome = "CORRUPT";
      } catch {
        outcome = "MISSING_OR_DAMAGED";
      }
      this.db
        .prepare("INSERT OR REPLACE INTO integrity VALUES(?,?,?)")
        .run(v.id, outcome, new Date().toISOString());
    }
    const pending = this.db
      .prepare("SELECT id FROM imports WHERE state='METADATA_PENDING' LIMIT 8")
      .all();
    for (const x of pending) {
      try {
        await this.call({
          method: "POST",
          url: "/imports/" + x.id + "/finish",
          json: {},
        });
      } catch (e) {
        if (
          e instanceof LocalError &&
          ["VERSION_CONFLICT", "INTEGRITY", "SOURCE_SCOPE", "CORRUPT"].includes(
            e.code,
          )
        )
          this.db
            .prepare(
              "UPDATE imports SET state='RECONCILIATION_REQUIRED' WHERE id=? AND state='METADATA_PENDING'",
            )
            .run(x.id);
      }
    }
    const extra = this.db
      .prepare(
        "SELECT i.id,i.spec FROM imports i JOIN versions v ON i.result=v.id WHERE i.state='ACTIVE' AND v.object_id<>i.id AND i.source=i.id LIMIT 4",
      )
      .all();
    for (const x of extra) {
      for (
        let n = 1;
        n <=
        Math.ceil(importSpec.parse(JSON.parse(String(x.spec))).size / PART);
        n++
      )
        await unlink(this.object(String(x.id), n)).catch(
          (e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e;
          },
        );
      this.db
        .prepare("UPDATE imports SET source='reused' WHERE id=?")
        .run(x.id);
    }
    const expiredTrash = this.db
      .prepare(
        "SELECT id FROM assets WHERE deleted_at IS NOT NULL AND (julianday('now')-julianday(deleted_at)>30 OR id IN(SELECT asset_id FROM retention WHERE state='pending')) AND id NOT IN(SELECT asset_id FROM retention WHERE state='purged') ORDER BY deleted_at LIMIT 8",
      )
      .all();
    for (const a of expiredTrash)
      await this.purge(String(a.id)).catch(() => {});
    const due = this.db
      .prepare(
        "SELECT id FROM imports WHERE expires<=? AND state IN ('UPLOAD_PENDING','DELETE_PENDING','RECONCILIATION_REQUIRED') ORDER BY expires LIMIT 8",
      )
      .all(Date.now());
    for (const x of due)
      await this.call({ method: "DELETE", url: "/imports/" + x.id }).catch(
        () => {},
      );
  }
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const v = fn();
      this.db.exec("COMMIT");
      return v;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private object(id: string, no: number) {
    uid(id);
    if (!Number.isSafeInteger(no) || no < 1 || no > 64)
      throw Error("INVALID_PART");
    return join(this.objects, id + "-" + no + ".bin");
  }
  private async plain(id: string, no: number) {
    const p = this.object(id, no);
    if (realpathSync.native(p).toLowerCase() !== p.toLowerCase())
      throw Error("INVALID_OBJECT_PATH");
    const file = await lstat(p);
    if (!file.isFile() || file.size > PART + 28 || file.size < 28)
      bad(422, "CORRUPT", "分片长度异常。");
    const b = await readFile(p);
    const c = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    c.setAAD(Buffer.from(id + ":" + no));
    c.setAuthTag(b.subarray(-16));
    return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]);
  }
  private row(id: string) {
    const a = this.db
      .prepare("SELECT * FROM assets WHERE id=?")
      .get(uid(id)) as unknown as Asset | undefined;
    if (!a) bad(404, "NOT_FOUND", "资料不存在。");
    return a;
  }
  private record(id: string, action: string, version: string | null = null) {
    this.db
      .prepare(
        "INSERT INTO audit(asset_id,action,version_id,at) VALUES(?,?,?,?)",
      )
      .run(id, action, version, new Date().toISOString());
  }
  private async purge(id: string) {
    const a = this.row(id);
    if (!a.deleted_at) bad(409, "NOT_IN_TRASH", "须先移入回收站。");
    if (this.busy.has(id)) bad(409, "BUSY", "正在处理。");
    this.busy.add(id);
    try {
      this.tx(() => {
        if (
          this.db
            .prepare(
              "SELECT name FROM sqlite_master WHERE name='sched_checkpoint_pins'",
            )
            .get() &&
          this.db
            .prepare(
              "SELECT checkpoint_id FROM sched_checkpoint_pins WHERE asset_id=? AND released_ms IS NULL LIMIT 1",
            )
            .get(id)
        )
          bad(409, "IN_USE", "任务检查点仍保留此版本。");
        if (
          this.db
            .prepare(
              "SELECT 1 FROM refs r JOIN versions v ON v.id=r.version_id WHERE v.asset_id=? UNION ALL SELECT 1 FROM relations r JOIN versions v ON v.id=r.target WHERE r.kind='source_version' AND v.asset_id=? LIMIT 1",
            )
            .get(id, id)
        )
          bad(409, "IN_USE", "尚有版本引用，已保留。");
        this.db
          .prepare(
            "INSERT INTO retention VALUES(?,'pending') ON CONFLICT(asset_id) DO UPDATE SET state='pending'",
          )
          .run(id);
      });
      const rows = this.db
        .prepare(
          "SELECT DISTINCT object_id,size_bytes FROM versions WHERE asset_id=?",
        )
        .all(id);
      for (const r of rows) {
        const shared = this.db
          .prepare(
            "SELECT 1 FROM versions v LEFT JOIN retention r ON r.asset_id=v.asset_id WHERE v.object_id=? AND v.asset_id<>? AND COALESCE(r.state,'retained')='retained' LIMIT 1",
          )
          .get(r.object_id, id);
        if (!shared)
          for (let n = 1; n <= Math.ceil(Number(r.size_bytes) / PART); n++)
            await unlink(this.object(String(r.object_id), n)).catch(
              (e: NodeJS.ErrnoException) => {
                if (e.code !== "ENOENT") throw e;
              },
            );
      }
      this.tx(() => {
        this.db
          .prepare("UPDATE retention SET state='purged' WHERE asset_id=?")
          .run(id);
        this.db
          .prepare(
            "UPDATE imports SET state='PURGED' WHERE result IN(SELECT id FROM versions WHERE asset_id=?)",
          )
          .run(id);
        this.record(id, "purge");
      });
    } finally {
      this.busy.delete(id);
    }
  }
  async call(req: LocalCall): Promise<LocalResponse> {
    const u = new URL(req.url, "http://local"),
      segments = u.pathname.split("/").filter(Boolean),
      [route, id, action, num] = segments,
      m = req.method;
    const generation = String(
      this.db.prepare("SELECT v FROM meta WHERE k='recoveryGeneration'").get()
        ?.v,
    );
    if(route==="internal-task-runtime"&&req.trustedTaskConfig&&m==="POST"){
      const runtime=z.object({workerPath:z.string().min(1).max(4096),processScript:z.string().min(1).max(4096)}).strict().parse(req.json);
      if(this.taskRuntime&&this.taskRuntime.workerPath===runtime.workerPath&&this.taskRuntime.processScript===runtime.processScript)
        return {json:{configured:true}};
      // The code hash is verified before the runtime can become active.
      const checked=new OrdinaryTaskHost({engine:async()=>this.enableScheduler(),...runtime});
      await checked.close();
      if(!checked.runtimeReady)bad(409,"FIXED_WORKER_CODE_MISMATCH","固定任务执行文件尚未准备好。");
      this.taskRuntime??=runtime;
      if(this.db.prepare("SELECT v FROM meta WHERE k='taskCenterEnabled'").get()?.v==="1")this.startTaskHost();
      return {json:{configured:true}};
    }
    if (
      req.trustedScheduler &&
      req.method === "POST" &&
      req.url === "/internal-scheduler"
    ) {
      if (req.generation !== generation)
        bad(409, "STALE_AUTHORITY", "必须重新认证权威代际。");
      if((req.json as {op?:string})?.op==='recovery:install-ledger'){
        if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)<6)
          bad(409,'SECURITY_MIGRATION_REQUIRED','请先完成既有任务安全迁移。');
        if(!this.db.prepare("SELECT name FROM sqlite_master WHERE name='sched_recovery_commits'").get())
          this.tx(()=>this.db.exec(recoveryLedgerSchema));
        return {json:{installed:true,schema:'independent-recovery-coordination-v1'}};
      }
      if((req.json as {op?:string})?.op==='recovery:security-projection'){
        const owner=String(this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v);
        if(!this.schedulerDb)this.enableScheduler();
        return {json:await sqliteStore(this.schedulerDb!).transaction(tx=>securityProjection(tx,owner))};
      }
      if (
        ["consistency:", "recovery:", "security:", "events:"].some((prefix) =>
          (req.json as { op?: string })?.op?.startsWith(prefix),
        )
      ) {
        this.enableScheduler();
        if (
          Number(this.db.prepare("PRAGMA user_version").get()?.user_version) ===
          2
        )
          upgradeControl(this.db);
        if (
          Number(this.db.prepare("PRAGMA user_version").get()?.user_version) ===
          3
        ) {
          const snap = join(
            this.root,
            "pre-consistency-v3-" + randomUUID() + ".db",
          );
          this.db.prepare("VACUUM INTO ?").run(snap);
          upgradeConsistency(this.db);
        }
      }

      if (
        ["recovery:", "security:", "events:"].some((prefix) =>
          (req.json as { op?: string })?.op?.startsWith(prefix),
        ) &&
        Number(this.db.prepare("PRAGMA user_version").get()?.user_version) === 4
      ) {
        const file = join(
          this.root,
          "pre-checkpoints-v4-" + randomUUID() + ".db",
        );
        this.db.prepare("VACUUM INTO ?").run(file);
        const checked = new DatabaseSync(file, { readOnly: true });
        try {
          if (checked.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
            throw Error("SNAPSHOT_INVALID");
        } finally {
          checked.close();
        }
        upgradeCheckpoints(this.db);
      }
      if (
        ["security:", "events:"].some((prefix) =>
          (req.json as { op?: string })?.op?.startsWith(prefix),
        ) &&
        Number(this.db.prepare("PRAGMA user_version").get()?.user_version) === 5
      ) {
        const file = join(this.root, "pre-security-v5-" + randomUUID() + ".db");
        this.db.prepare("VACUUM INTO ?").run(file);
        upgradeSecurity(this.db);
      }
      if (
        (req.json as { op?: string })?.op?.startsWith("events:") &&
        Number(this.db.prepare("PRAGMA user_version").get()?.user_version) === 6
      ) {
        const file = join(this.root, "pre-events-v6-" + randomUUID() + ".db");
        this.db.prepare("VACUUM INTO ?").run(file);
        upgradeEvents(this.db);
        if (!this.stopEvents)
          this.stopEvents = startEventDispatcher(() => this.scheduler!.events);
      }
      const engine = this.enableScheduler();
      if (
        (req.json as { op?: string })?.op === "controlInfo" &&
        Number(this.db.prepare("PRAGMA user_version").get()?.user_version) === 2
      )
        return { json: null };
      if (
        [
          "bindRuntime",
          "control",
          "controlInfo",
          "acknowledge",
          "stopped",
          "resume",
          "setPolicy",
          "beginEffect",
          "prepareEffect",
          "effectInfo",
          "markSent",
          "settleEffect",
        ].includes(String((req.json as { op?: string })?.op)) &&
        Number(this.db.prepare("PRAGMA user_version").get()?.user_version) === 2
      ) {
        const file = join(this.root, "pre-controls-v2-" + randomUUID() + ".db");
        this.db.prepare("VACUUM INTO ?").run(file);
        const check = new DatabaseSync(file, { readOnly: true });
        try {
          if (check.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
            throw Error("SNAPSHOT_INVALID");
        } finally {
          check.close();
        }
        upgradeControl(this.db);
      }
      try {
        return { json: (await dispatch(engine, req.json)) ?? null };
      } catch (e) {
        const code =
          e instanceof Error && /^[A-Z_]+$/.test(e.message)
            ? e.message
            : "SCHEDULE_UNAVAILABLE";
        bad(409, code, "调度命令未获接纳。");
      }
    }
    if (
      req.trustedScheduler &&
      req.method === "GET" &&
      req.url === "/internal-scheduler-identity"
    )
      return {
        json: {
          authority: this.db
            .prepare("SELECT v FROM meta WHERE k='owner'")
            .get()!.v,
          generation,
        },
      };
    if (req.generation && req.generation !== generation)
      bad(409, "STALE_AUTHORITY", "本机空间已恢复，请重新进入。");
    if(req.uiChannel==="web"&&["tasks","task-artifacts","diagnostics"].includes(route))
      bad(403,"DESKTOP_REQUIRED","Web 伴侣使用账号空间任务。");
    if(route==='diagnostics'){
      if(!req.trustedDesktop)bad(403,'DESKTOP_REQUIRED','本机诊断仅供Windows桌面端使用。');
      try{
        if(!id&&m==='GET')return {json:await localDiagnosticReport(this.db,this.root,()=>this.enableScheduler())};
        if(id==='check-integrity'&&m==='POST'){
          if(req.json!==undefined)z.object({}).strict().parse(req.json);
          const rows=this.db.prepare('PRAGMA quick_check').all();
          return {json:{ok:rows.length===1&&rows[0].quick_check==='ok'}};
        }
        if(id==='trace'&&action&&m==='GET'&&segments.length===3){
          if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)<7)
            bad(409,'TASK_CENTER_NOT_ENABLED','请先明确启用任务与事件功能。');
          const owner=String(this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v);
          return {json:await this.enableScheduler().observability.trace(owner,uid(action),Number(u.searchParams.get('after')??0),Number(u.searchParams.get('executionOffset')??0))};
        }
        bad(404,'NOT_FOUND','诊断入口不存在。');
      }catch(e){if(e instanceof LocalError)throw e;
        const code=e instanceof Error&&/^[A-Z_]+$/.test(e.message)?e.message:'DIAGNOSTICS_UNAVAILABLE';
        bad(code==='NOT_FOUND'?404:409,code,'诊断数据或权限已变化，请刷新后重试。');}
    }
    if(route==="tasks"){
      if(!req.trustedDesktop)bad(403,"DESKTOP_REQUIRED","本机任务请在 Windows 完整版中管理。");
      const owner=String(this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v);
      if(id==="enable"&&m==="POST"){
        if(!this.taskRuntime)bad(503,"TASK_HOST_UNAVAILABLE","任务执行环境尚未准备好。");
        await this.call({trustedScheduler:true,generation,method:"POST",url:"/internal-scheduler",json:{op:"events:ready",args:[owner]}});
        if(Number(this.db.prepare("PRAGMA user_version").get()?.user_version)===7)
          this.tx(()=>installDecisionGuards(this.db));
        this.tx(()=>this.db.prepare("INSERT INTO meta(k,v) VALUES('taskCenterEnabled','1') ON CONFLICT(k) DO UPDATE SET v='1'").run());
        this.startTaskHost();
        return {json:{enabled:true}};
      }
      const enabled=this.db.prepare("SELECT v FROM meta WHERE k='taskCenterEnabled'").get()?.v==="1"&&!!this.taskRuntime&&!!this.taskHost?.runtimeReady;
      if(enabled)this.startTaskHost();
      try{
        return {json:await taskApi({
          owner,space:"local",platform:"desktop",enabled,engine:async()=>this.enableScheduler(),
          start:()=>this.startTaskHost(),
          readSource:async(asset,version)=>{
            const stamp=await this.enableScheduler().center.sourceStamp(owner,asset,version);
            const v=this.db.prepare("SELECT * FROM versions WHERE asset_id=? AND id=?").get(uid(asset),uid(version));
            if(!v||isProtectedVersion(this.db,version)||!["text/plain","text/markdown","text/csv"].includes(String(v.mime))||Number(v.size_bytes)>65536)
              throw Error("ORDINARY_TEXT_ASSET_REQUIRED");
            const bytes=await this.plain(String(v.object_id),1), input=bytes.toString("utf8");
            if(!Buffer.from(input).equals(bytes)||sha(bytes)!==v.sha256)throw Error("SOURCE_CORRUPT");
            return {input,source:{assetId:asset,versionId:version,stamp}};
          },
        },m,"/"+segments.slice(1).join("/"),u.searchParams,req.json)};
      }catch(e){
        const code=e instanceof Error&&/^[A-Z_]+$/.test(e.message)?e.message:"INVALID_TASK_REQUEST";
        bad(code==="NOT_FOUND"?404:409,code,"任务状态或权限已变化，请刷新后重试。");
      }
    }
    if(route==='internal-protected' && req.trustedProtected && m==='POST'){
      const input=z.object({operation:z.enum(['install','install-bundle','active']),container:z.unknown().optional(),path:z.string().max(4096).optional(),trustKey:z.string().max(1000).optional(),version:z.string().uuid().optional()}).strict().parse(req.json);
      if(input.operation==='install'||input.operation==='install-bundle'){
        await this.call({trustedScheduler:true,generation,method:'POST',url:'/internal-scheduler',json:{op:'events:ready',args:[String(this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v)]}});
        let current=Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
        if(current===7){this.db.prepare('VACUUM INTO ?').run(join(this.root,'pre-delivery-'+randomUUID()+'.db'));this.tx(()=>installDecisionGuards(this.db));current=8;}
        if(current===8){this.db.prepare('VACUUM INTO ?').run(join(this.root,'pre-protected-'+randomUUID()+'.db'));this.tx(()=>upgradeProtected(this.db));}
        if(!input.trustKey)throw Error('PROTECTED_TRUST_REQUIRED');
        if(input.operation==='install-bundle'){if(!input.path)throw Error('BUNDLE_PATH_REQUIRED');if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)===9)this.tx(()=>upgradeBundle(this.db));return {json:await commitBundle({db:this.db,key:this.key,objects:this.objects,object:this.object.bind(this),plain:this.plain.bind(this),tx:this.tx.bind(this)},input.path,input.trustKey)};}
        return {json:await commitCipherPackage({db:this.db,key:this.key,objects:this.objects,object:this.object.bind(this),plain:this.plain.bind(this),tx:this.tx.bind(this)},input.container,input.trustKey)};
      }
      this.tx(()=>this.db.prepare("UPDATE protected_objects SET state='ACTIVE' WHERE version_id=?").run(input.version!));return {json:{active:true}};
    }
    if(route==='protected-packages'&&id&&m==='GET'){
      if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)<9)bad(404,'NOT_FOUND','受保护版本不存在。');
      const row=this.db.prepare('SELECT v.object_id,v.sha256,v.size_bytes,p.* FROM versions v JOIN protected_objects p ON p.version_id=v.id JOIN assets a ON a.id=v.asset_id WHERE v.id=? AND a.deleted_at IS NULL').get(uid(id));
      if(!row)bad(404,'NOT_FOUND','受保护版本不存在。');
      if(u.searchParams.get('info')==='1')return {json:{layout:row.package_layout??'RA1_JSON',parts:Number(row.bundle_parts??1),size:Number(row.size_bytes),sha256:row.sha256}};
      if(row.package_layout==='RA2_BUNDLE'&&!u.searchParams.has('part'))bad(409,'BUNDLE_PART_REQUIRED','新版密文包需分段读取。');
      const part=Number(u.searchParams.get('part')??1);if(!Number.isSafeInteger(part)||part<1||part>Number(row.bundle_parts??1))bad(400,'BAD_PART','密文分段无效。');
      const expected=row.package_layout==='RA2_BUNDLE'?JSON.parse(String(this.db.prepare('SELECT parts FROM imports WHERE id=?').get(row.object_id)!.parts))[part]:row.sha256;
      const bytes=await this.plain(String(row.object_id),part);if(sha(bytes)!==expected)bad(422,'CORRUPT','密文包校验失败。');
      return {bytes,headers:{'content-type':PROTECTED_MIME}};
    }
    if (route === "notifications" || route === "events") {
      if (
        Number(this.db.prepare("PRAGMA user_version").get()?.user_version) < 7
      )
        bad(409, "EVENTS_MIGRATION_REQUIRED", "请先启用本机事件与通知。");
      const owner = String(
          this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v,
        ),
        bus = this.enableScheduler().events;
      const noticeId = id ? decodeURIComponent(id) : id;
      if (noticeId && !/^[a-zA-Z0-9:-]{1,300}$/.test(noticeId))
        bad(400, "INVALID_NOTIFICATION_ID", "通知标识不正确。");
      try {
        if (route === "events" && id === "replay" && m === "GET")
          return {
            json: await bus.replay(
              owner,
              u.searchParams.get("cursor") ?? undefined,
            ),
          };
        if (route === "notifications" && m === "GET" && !id)
          return {
            json: await bus.list(owner, {
              category: u.searchParams.get("category") ?? undefined,
              unread: u.searchParams.get("unread") === "1",
              before: Number(u.searchParams.get("before") ?? 0),
              limit: Number(u.searchParams.get("limit") ?? 30),
            }),
          };
        if (route === "notifications" && id === "read-all" && m === "POST")
          return { json: await bus.markRead(owner) };
        if (
          route === "notifications" &&
          id &&
          m === "POST" &&
          action === "read"
        )
          return { json: await bus.markRead(owner, noticeId) };
        if (route === "notifications" && id && m === "GET")
          return { json: await bus.detail(owner, noticeId) };
      } catch (e) {
        if (e instanceof LocalError) throw e;
        const code =
          e instanceof Error && /^[A-Z_]+$/.test(e.message)
            ? e.message
            : "EVENTS_UNAVAILABLE";
        bad(code === "NOT_FOUND" ? 404 : 409, code, "事件权限或游标已变化。");
      }
    }
    if (route === "handshake" && m === "GET") return { json: { generation } };

    if (route === "processing" && id === "capabilities" && m === "GET")
      return { json: { items: processorCapabilities } };
    if (route === "formats" && m === "GET")
      return {
        json: {
          categories,
          formats: ASSET_FORMATS,
          partSize: PART,
          canPublishPublic: false,
        },
      };
    if (route === "versions" && action === "preview" && m === "GET") {
      const r = this.db
        .prepare(
          "SELECT p.ciphertext FROM previews p JOIN versions v ON v.id=p.version_id JOIN assets a ON a.id=v.asset_id WHERE v.id=? AND a.deleted_at IS NULL AND v.state='ACTIVE'",
        )
        .get(uid(id));
      if (!r) bad(404, "NO_PREVIEW", "预览不可用。");
      return { json: readPreview(this.key, id, r.ciphertext as Uint8Array) };
    }
    const common = {
      db: this.db,
      row: this.row.bind(this),
      record: this.record.bind(this),
      tx: this.tx.bind(this),
      plain: this.plain.bind(this),
    };
    if (route === "task-artifacts" && !id && m === "GET") {
      if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version) < 4)
        return {json:{items:[],next:null}};
      const owner = String(this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v);
      return {json:await this.enableScheduler().consistency.listCandidates(owner,Number(u.searchParams.get("offset") || 0),u.searchParams.get("taskId")?uid(u.searchParams.get("taskId")!):undefined)};
    }
    if (route === "task-artifacts" && id) {
      if(m==='POST' && action==='archive')assertTaskArchiveOpen();
      if (
        Number(this.db.prepare("PRAGMA user_version").get()?.user_version) < 4
      )
        bad(
          409,
          "CONSISTENCY_MIGRATION_REQUIRED",
          "请先由可信调度器启用任务一致性。",
        );
      const engine = this.enableScheduler(),
        owner = String(
          this.db.prepare("SELECT v FROM meta WHERE k='owner'").get()!.v,
        );
      if (m === "GET" && action === "preview")
        return {json: await engine.consistency.preview(owner, uid(id))};
      if (m === "POST" && action === "reject") {
        const input = z.object({requestId:z.string().uuid(), expectedRevision:z.number().int().nonnegative()}).strict().parse(req.json);
        const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version);
        if (version < 7) bad(409,"EVENTS_MIGRATION_REQUIRED","请先在通知中心启用本机通知，再处理候选。");
        if (version === 7) {
          this.db.prepare("VACUUM INTO ?").run(join(this.root,"pre-delivery-v7-"+randomUUID()+".db"));
          this.tx(()=>installDecisionGuards(this.db));
        }
        return {json: await engine.consistency.reject(owner, uid(id), input.requestId, input.expectedRevision)};
      }
      if (m === "GET")
        return { json: await engine.consistency.artifact(owner, uid(id)) };
      if (m === "POST" && action === "approve") {
        const v = z
          .object({
            requestId: z.string().uuid(),
            expectedRevision: z.number().int().nonnegative(),
          })
          .strict()
          .parse(req.json);
        return {
          json: await engine.consistency.approve(
            owner,
            uid(id),
            v.requestId,
            v.expectedRevision,
          ),
        };
      }
      if (m === "POST" && action === "archive") {
        const a = await engine.consistency.artifact(owner, uid(id));
        const previous = localArchive(this.db, id, a.upload_id ?? "");
        if (previous) return { json: previous };
        const opened = await this.call({
          method: "POST",
          url: "/imports",
          json: artifactSpec(id, a.result_hash, a.content_hash),
        });
        const upload = String((opened.json as { id: string }).id);
        await engine.consistency.bindUpload(owner, id, upload);
        const bytes = Buffer.from(artifactContent(a.result_hash));
        if ((opened.json as { state: string }).state === "UPLOAD_PENDING")
          await handleIntake(
            {
              ...common,
              objects: this.objects,
              key: this.key,
              busy: this.busy,
              object: this.object.bind(this),
              archive: {
                begin: () => localArchive(this.db, id, upload),
                commit: (asset, version) =>
                  commitLocalArchive(this.db, id, upload, asset, version),
              },
            },
            { method: "PUT", url: "/imports/" + upload + "/parts/1", bytes },
            upload,
            "parts",
            "1",
          );
        return handleIntake(
          {
            ...common,
            objects: this.objects,
            key: this.key,
            busy: this.busy,
            object: this.object.bind(this),
            archive: {
              begin: () => localArchive(this.db, id, upload),
              commit: (asset, version) =>
                commitLocalArchive(this.db, id, upload, asset, version),
            },
          },
          { method: "POST", url: "/imports/" + upload + "/finish" },
          upload,
          "finish",
          "",
        );
      }
    }
    if (route === "imports")
      return handleIntake(
        {
          ...common,
          objects: this.objects,
          key: this.key,
          busy: this.busy,
          object: this.object.bind(this),
        },
        req,
        id,
        action,
        num,
      );
    return handleCatalog({ ...common, purge: this.purge.bind(this) }, req);
  }
}
