import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Ticket } from "./engine";
import type { ConsistencyContext } from "./consistency";
export const toolNames = ["task.inspect", "asset.read", "file.read"] as const;
export type ToolName = (typeof toolNames)[number];
const uuid = z.string().uuid(),
  digest = z.string().regex(/^[a-f0-9]{64}$/);
export const extensionManifest = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/),
    kind: z.enum(["plugin", "skill", "mcp"]),
    codeHash: digest,
    tools: z.array(z.enum(toolNames)).min(1).max(3),
  })
  .strict();
export type ToolResource =
  | { kind: "asset"; assetId: string; versionId: string }
  | {
      kind: "file";
      root: { path: string; identity: string };
      relative: string;
    };
type Run = <R>(f: (c: ConsistencyContext) => Promise<R>) => Promise<R>;
type Task = {
  id: string;
  owner_id: string;
  cap: string;
  input_text: string;
  enabled: number;
  grant_rev: number | string;
  epoch: number | string;
  status: string;
  deadline_ms: number | string;
};
type Hooks = {
  owner: (id: string) => void;
  task: (c: ConsistencyContext, owner: string, id: string) => Promise<Task>;
  guard: (c: ConsistencyContext, s: string, k: Ticket) => Promise<Task>;
  read?: (
    r: ToolResource,
    owner: string,
  ) => Promise<{ bytes: Uint8Array; mediaType: string }>;
  root?: (path: string) => Promise<{ path: string; identity: string }>;
};
type Grant = {
  id: string;
  owner_id: string;
  task_id: string;
  subject: string;
  tools: string;
  asset_id: string | null;
  version_id: string | null;
  root_id: string | null;
  root_revision: number | null;
  grant_rev: number;
  generation: string;
  snapshot: string;
  snapshot_hash: string;
  expires_ms: number;
  revoked: number;
  revision: number;
  decision_id: string;
  request_hash: string;
};
type Root = {
  id: string;
  owner_id: string;
  path: string;
  identity: string;
  revision: number;
  revoked: number;
};
const H = (s: string | Uint8Array) =>
  createHash("sha256").update(s).digest("hex");
const code = (e: unknown) =>
  e instanceof Error && /^[A-Z_]{1,80}$/.test(e.message)
    ? e.message
    : "SECURITY_REJECTED";
function fail(s: string): never {
  throw Error(s);
}
export function safeRelativePath(path: string) {
  if (
    typeof path !== "string" ||
    path.length < 1 ||
    path.length > 1024 ||
    /[\\:\x00-\x1f]/.test(path) ||
    path.startsWith("/") ||
    path.includes("%")
  )
    fail("PATH_REJECTED");
  const segments = path.split("/");
  if (
    segments.some(
      (s) =>
        !s ||
        s === "." ||
        s === ".." ||
        s.startsWith(".") ||
        /[. ]$/.test(s) ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(s) ||
        /^(vault\.(?:dpapi|key)|credentials(?:\.json)?|.*\.env|.*\.pem|.*\.key)$/i.test(
          s,
        ),
    )
  )
    fail("PATH_REJECTED");
  return path;
}
export class TaskSecurity {
  constructor(
    private run: Run,
    private h: Hooks,
    private authority: string,
    private mode: "local" | "cloud",
  ) {}
  private async own(c: ConsistencyContext, owner: string, task: string) {
    this.h.owner(owner);
    await c.tx.scope(owner);
    if (!(await c.tx.security())) fail("SECURITY_MIGRATION_REQUIRED");
    const t = await this.h.task(c, owner, uuid.parse(task));
    if (!t.enabled || !(await c.tx.originValid(task)))
      fail("TASK_AUTHORIZATION_REVOKED");
    return t;
  }
  private async recordAudit(
    c: ConsistencyContext,
    owner: string | null,
    task: string | null,
    subject: string,
    action: string,
    outcome: "ALLOW" | "DENY",
    reason: string,
    request: string = randomUUID(),
  ) {
    const [{ seq, last_hash }] = await c.tx.query<{
      seq: number;
      last_hash: string;
    }>("SELECT seq,last_hash FROM sched_security_head WHERE singleton=1");
    const event = randomUUID(),
      n = Number(seq) + 1;
    const rowHash = H(
      [
        last_hash,
        event,
        n,
        owner ?? "",
        task ?? "",
        "broker",
        subject,
        action,
        outcome,
        reason,
        request,
        c.now,
      ].join("|"),
    );
    await c.tx.query(
      "INSERT INTO sched_security_audit VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      event,
      n,
      owner,
      task,
      "broker",
      subject,
      action,
      outcome,
      reason,
      request,
      c.now,
      last_hash,
      rowHash,
    );
    await c.tx.query(
      "UPDATE sched_security_head SET seq=?,last_hash=? WHERE singleton=1",
      n,
      rowHash,
    );
  }
  recordInTransaction(
    c: ConsistencyContext,
    owner: string,
    task: string,
    action: string,
    request?: string,
  ) {
    return this.recordAudit(
      c,
      owner,
      task,
      task,
      action,
      "ALLOW",
      "EXPLICIT_TASK_AUTHORIZATION",
      request,
    );
  }
  /** Commit a denial without creating a task. No submitted content is retained. */
  async rejectMixedTaskCreation(
    owner: string,
    proposedTask: string,
    request: string,
    responseCode: "ORDINARY_INPUT_LIMIT" | "MIXED_PREPARATION_REQUIRED",
  ): Promise<never> {
    this.h.owner(owner);
    uuid.parse(proposedTask);
    uuid.parse(request);
    await this.run(async (c) => {
      await c.tx.scope(owner);
      await c.tx.requireActor();
      if (!(await c.tx.security())) fail("SECURITY_MIGRATION_REQUIRED");
      await this.recordAudit(
        c,
        owner,
        null,
        "task-create:" + proposedTask,
        "TASK_CREATION_DENIED",
        "DENY",
        "RESTRICTED_MIXED_ENTRY_DISABLED",
        request,
      );
    });
    // Throw after the audit transaction commits; throwing inside it rolls back
    // the very denial record needed to trace this rejected request.
    fail(responseCode);
  }
  async verifyCode(
    s: string,
    k: Ticket,
    grant: string,
    subject: string,
    codeHash: string,
  ) {
    const decision = await this.checkedRun(
      s,
      k,
      subject,
      randomUUID(),
      async (c) => {
        try {
          const t = await this.h.guard(c, s, k);
          const [g] = await c.tx.query<Grant>(
            "SELECT * FROM sched_tool_grants WHERE id=? AND owner_id=? AND task_id=?",
            grant,
            t.owner_id,
            t.id,
          );
          const [e] = await c.tx.query<{ manifest: string }>(
            "SELECT manifest FROM sched_extensions WHERE digest=?",
            subject,
          );
          if (
            !g ||
            !e ||
            H(e.manifest) !== subject ||
            extensionManifest.parse(JSON.parse(e.manifest)).codeHash !==
              codeHash
          )
            fail("EXTENSION_CODE_MISMATCH");
          const tool = z.enum(toolNames).parse(JSON.parse(g.tools)[0]);
          const params =
            tool === "file.read"
              ? { relativePath: "_launch_check_" }
              : tool === "asset.read"
                ? { assetId: g.asset_id, versionId: g.version_id }
                : {};
          await this.authorize(c, s, k, grant, subject, tool, params);
          await this.recordAudit(
            c,
            t.owner_id,
            t.id,
            subject,
            "EXTENSION_CODE_VERIFIED",
            "ALLOW",
            "BOUND_ADAPTER_HASH",
          );
          return { ok: true };
        } catch (e) {
          if (await c.tx.security())
            await this.denied(
              c,
              s,
              k,
              subject,
              code(e),
              randomUUID(),
              "EXTENSION_DENIED",
            );
          return { denied: code(e) };
        }
      },
      "EXTENSION_DENIED",
    );
    if (decision.denied) fail(decision.denied);
    return true;
  }

  private async checkedRun<R>(
    s: string,
    k: Ticket,
    subject: string,
    request: string,
    work: (c: ConsistencyContext) => Promise<R>,
    action: string = "TOOL_DENIED",
  ): Promise<R> {
    try {
      return await this.run(work);
    } catch (error) {
      await this.run(async (c) => {
        if (await c.tx.security())
          await this.denied(c, s, k, subject, code(error), request, action);
      });
      throw Error(code(error));
    }
  }
  ready(owner: string) {
    return this.run(async (c) => {
      this.h.owner(owner);
      await c.tx.scope(owner);
      if (!(await c.tx.security())) fail("SECURITY_MIGRATION_REQUIRED");
      return { enabled: true };
    });
  }
  registerExtension(owner: string, raw: unknown) {
    return this.run(async (c) => {
      this.h.owner(owner);
      await c.tx.scope(owner);
      if (!(await c.tx.security())) fail("SECURITY_MIGRATION_REQUIRED");
      const m = extensionManifest.parse(raw);
      const manifest = JSON.stringify({
          ...m,
          tools: [...new Set(m.tools)].sort(),
        }),
        hash = H(manifest);
      await c.tx.query(
        "INSERT INTO sched_extensions VALUES(?,?,@now) ON CONFLICT(digest) DO NOTHING",
        hash,
        manifest,
      );
      await this.recordAudit(
        c,
        owner,
        null,
        hash,
        "EXTENSION_DECLARED",
        "ALLOW",
        "UNTRUSTED_BY_DEFAULT",
      );
      return { digest: hash, defaultTrusted: false };
    });
  }
  async registerRoot(owner: string, path: string) {
    this.h.owner(owner);
    if (this.mode !== "local" || !this.h.root) fail("LOCAL_ROOT_UNAVAILABLE");
    const root = await this.h.root(path);
    return this.run(async (c) => {
      await c.tx.scope(owner);
      if (!(await c.tx.security())) fail("SECURITY_MIGRATION_REQUIRED");
      const id = randomUUID();
      await c.tx.query(
        "INSERT INTO sched_file_roots(id,owner_id,path,identity,created_ms) VALUES(?,?,?,?,@now)",
        id,
        owner,
        root.path,
        root.identity,
      );
      await this.recordAudit(
        c,
        owner,
        null,
        id,
        "ROOT_REGISTERED",
        "ALLOW",
        "EXPLICIT_ROOT",
      );
      return { rootId: id, revision: 1 };
    });
  }
  revokeRoot(owner: string, id: string) {
    return this.run(async (c) => {
      this.h.owner(owner);
      await c.tx.scope(owner);
      const changed = await c.tx.query(
        "UPDATE sched_file_roots SET revoked=1,revision=revision+1 WHERE id=? AND owner_id=? AND revoked=0 RETURNING id",
        uuid.parse(id),
        owner,
      );
      if (!changed.length) fail("NOT_FOUND");
      await this.recordAudit(
        c,
        owner,
        null,
        id,
        "ROOT_REVOKED",
        "ALLOW",
        "GRANT_REVOKED",
      );
      return { revoked: true };
    });
  }
  approve(owner: string, task: string, raw: unknown) {
    const v = z
      .object({
        decisionId: uuid,
        subject: digest,
        tools: z.array(z.enum(toolNames)).min(1).max(3),
        assetId: uuid.optional(),
        versionId: uuid.optional(),
        rootId: uuid.optional(),
        expiresAt: z.number().int().positive(),
      })
      .strict()
      .parse(raw);
    return this.run(async (c) => {
      const t = await this.own(c, owner, task);
      if (
        !["QUEUED", "RUNNING", "PAUSED"].includes(t.status) ||
        v.expiresAt <= c.now ||
        v.expiresAt > Number(t.deadline_ms)
      )
        fail("APPROVAL_STALE");
      const tools = [...new Set(v.tools)].sort();
      const [ext] = await c.tx.query<{ manifest: string }>(
        "SELECT manifest FROM sched_extensions WHERE digest=?",
        v.subject,
      );
      if (!ext) fail("EXTENSION_NOT_DECLARED");
      const manifest = extensionManifest.parse(JSON.parse(ext.manifest));
      if (tools.some((tool) => !manifest.tools.includes(tool)))
        fail("UNDECLARED_TOOL");
      if (
        !!v.assetId !== !!v.versionId ||
        tools.includes("asset.read") !== !!v.assetId ||
        tools.includes("file.read") !== !!v.rootId
      )
        fail("INVALID_RESOURCE_SCOPE");
      const stamp = v.assetId
        ? await c.tx.assetStamp(v.assetId, v.versionId!)
        : "";
      if (stamp === null) fail("ASSET_UNAVAILABLE");
      const [root] = v.rootId
        ? await c.tx.query<Root>(
            "SELECT * FROM sched_file_roots WHERE id=? AND owner_id=?",
            v.rootId,
            owner,
          )
        : [];
      if (v.rootId && (!root || root.revoked || this.mode !== "local"))
        fail("ROOT_REVOKED");
      const origin = (
        await c.tx.query(
          "SELECT session_id,session_revision FROM sched_task_origins WHERE task_id=?",
          task,
        )
      )[0] ?? { kind: "trusted-machine" };
      const policy =
        (
          await c.tx.query("SELECT * FROM sched_policies WHERE task_id=?", task)
        )[0] ?? null;
      const snapshot = JSON.stringify({
        v: 1,
        authority: this.authority,
        mode: this.mode,
        generation: c.gen,
        owner,
        device: origin,
        policyHash: H(JSON.stringify(policy)),
        approver: c.tx.actor() ?? { kind: "trusted-machine" },
        task,
        input: H(t.input_text),
        plan: t.cap + ":v2",
        epoch: t.status === "RUNNING" ? Number(t.epoch) : Number(t.epoch) + 1,
        grant: Number(t.grant_rev),
        subject: v.subject,
        tools,
        asset: v.assetId ? [v.assetId, v.versionId, stamp] : null,
        root: root ? [root.id, Number(root.revision), H(root.identity)] : null,
        expiresAt: v.expiresAt,
      });
      const requestHash = H(JSON.stringify({ ...v, tools }));
      const [old] = await c.tx.query<Grant>(
        "SELECT * FROM sched_tool_grants WHERE owner_id=? AND decision_id=?",
        owner,
        v.decisionId,
      );
      if (old) {
        if (old.request_hash !== requestHash) fail("IDEMPOTENCY_CONFLICT");
        if (
          !(await c.tx.approvalValid("tool", old.id)) ||
          old.revoked ||
          old.snapshot !== snapshot ||
          old.generation !== c.gen ||
          Number(old.grant_rev) !== Number(t.grant_rev)
        )
          fail("APPROVAL_STALE");
        return {
          grantId: old.id,
          snapshotHash: old.snapshot_hash,
          revision: Number(old.revision),
        };
      }
      const id = randomUUID(),
        hash = H(snapshot);
      await c.tx.query(
        "INSERT INTO sched_tool_grants(id,owner_id,task_id,subject,tools,asset_id,version_id,root_id,root_revision,grant_rev,generation,snapshot,snapshot_hash,expires_ms,decision_id,request_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id,
        owner,
        task,
        v.subject,
        JSON.stringify(tools),
        v.assetId ?? null,
        v.versionId ?? null,
        v.rootId ?? null,
        root ? Number(root.revision) : null,
        Number(t.grant_rev),
        c.gen,
        snapshot,
        hash,
        v.expiresAt,
        v.decisionId,
        requestHash,
      );
      await c.tx.bindApproval("tool", id, owner);
      await this.recordAudit(
        c,
        owner,
        task,
        v.subject,
        "TOOLS_APPROVED",
        "ALLOW",
        "EXPLICIT_TASK_SCOPE",
        v.decisionId,
      );
      return { grantId: id, snapshotHash: hash, revision: 1 };
    });
  }
  revoke(owner: string, task: string, grant: string) {
    return this.run(async (c) => {
      await this.own(c, owner, task);
      const rows = await c.tx.query<{ subject: string }>(
        "UPDATE sched_tool_grants SET revoked=1,revision=revision+1 WHERE id=? AND task_id=? AND revoked=0 RETURNING subject",
        uuid.parse(grant),
        task,
      );
      if (!rows.length) fail("NOT_FOUND");
      await this.recordAudit(
        c,
        owner,
        task,
        rows[0].subject,
        "TOOLS_REVOKED",
        "ALLOW",
        "GRANT_REVOKED",
      );
      return { revoked: true };
    });
  }
  private async authorize(
    c: ConsistencyContext,
    s: string,
    k: Ticket,
    grant: string,
    subject: string,
    tool: ToolName,
    raw: unknown,
  ) {
    const t = await this.h.guard(c, s, k);
    if (!(await c.tx.security())) fail("SECURITY_MIGRATION_REQUIRED");
    const [g] = await c.tx.query<Grant>(
      "SELECT * FROM sched_tool_grants WHERE id=? AND owner_id=? AND task_id=?",
      uuid.parse(grant),
      t.owner_id,
      t.id,
    );
    if (
      !g ||
      g.subject !== subject ||
      g.revoked ||
      g.generation !== c.gen ||
      Number(g.grant_rev) !== Number(t.grant_rev) ||
      Number(g.expires_ms) <= (await c.tx.clock())
    )
      fail("TOOL_GRANT_REVOKED");
    if (!(await c.tx.approvalValid("tool", g.id)))
      fail("APPROVAL_DEVICE_REVOKED");
    if (H(g.snapshot) !== g.snapshot_hash) fail("APPROVAL_CORRUPT");
    const snap = JSON.parse(g.snapshot);
    const currentPolicy =
      (
        await c.tx.query("SELECT * FROM sched_policies WHERE task_id=?", t.id)
      )[0] ?? null;
    if (snap.policyHash !== H(JSON.stringify(currentPolicy)))
      fail("APPROVAL_PLAN_CHANGED");
    if (
      snap.authority !== this.authority ||
      snap.mode !== this.mode ||
      snap.task !== t.id ||
      snap.owner !== t.owner_id ||
      snap.input !== H(t.input_text) ||
      snap.plan !== t.cap + ":v2" ||
      snap.epoch !== k.epoch ||
      !JSON.parse(g.tools).includes(tool)
    )
      fail("TOOL_NOT_ALLOWED");
    const [extension] = await c.tx.query<{ manifest: string }>(
      "SELECT manifest FROM sched_extensions WHERE digest=?",
      subject,
    );
    if (
      !extension ||
      H(extension.manifest) !== subject ||
      !extensionManifest
        .parse(JSON.parse(extension.manifest))
        .tools.includes(tool)
    )
      fail("UNDECLARED_TOOL");
    let resource: ToolResource | null = null;
    if (tool === "asset.read") {
      const r = z
        .object({ assetId: uuid, versionId: uuid })
        .strict()
        .parse(raw);
      if (
        r.assetId !== g.asset_id ||
        r.versionId !== g.version_id ||
        (await c.tx.assetStamp(r.assetId, r.versionId)) !== snap.asset?.[2]
      )
        fail("ASSET_SCOPE_REVOKED");
      resource = { kind: "asset", ...r };
    } else if (tool === "file.read") {
      const r = z
        .object({ relativePath: z.string().max(1024) })
        .strict()
        .parse(raw);
      const path = safeRelativePath(r.relativePath);
      const [root] = await c.tx.query<Root>(
        "SELECT * FROM sched_file_roots WHERE id=? AND owner_id=?",
        g.root_id,
        t.owner_id,
      );
      if (
        !root ||
        root.revoked ||
        Number(root.revision) !== Number(g.root_revision) ||
        H(root.identity) !== snap.root?.[2]
      )
        fail("ROOT_REVOKED");
      resource = {
        kind: "file",
        root: { path: root.path, identity: root.identity },
        relative: path,
      };
    } else z.object({}).strict().parse(raw);
    await this.h.guard(c, s, k);
    if (
      Number(g.expires_ms) <= (await c.tx.clock()) ||
      !(await c.tx.approvalValid("tool", g.id))
    )
      fail("TOOL_GRANT_REVOKED");
    return {
      task: t,
      grant: g,
      resource,
      assetHash:
        resource?.kind === "asset" ? snap.asset?.[2].split(":")[0] : undefined,
    };
  }
  private async denied(
    c: ConsistencyContext,
    s: string,
    k: Ticket,
    subject: string,
    reason: string,
    request: string,
    action: string = "TOOL_DENIED",
  ) {
    const [w] = await c.tx.query<{ owner_id: string }>(
      "SELECT owner_id FROM sched_workers WHERE session_hash=? AND enabled=1 AND session_gen=? AND heartbeat_until>@now",
      H(s),
      c.gen,
    );
    const owner = w?.owner_id ?? null;
    await c.tx.scope(owner ?? "*");
    const task =
      owner &&
      (
        await c.tx.query(
          "SELECT id FROM sched_tasks WHERE id=? AND owner_id=?",
          k.taskId,
          owner,
        )
      ).length
        ? k.taskId
        : null;
    await this.recordAudit(
      c,
      owner,
      task,
      /^[a-f0-9]{64}$/.test(subject) ? subject : H(String(subject)),
      action,
      "DENY",
      reason,
      request,
    );
  }
  async invoke(
    s: string,
    k: Ticket,
    grant: string,
    subject: string,
    tool: string,
    raw: unknown,
  ) {
    const correlation = randomUUID();
    const first = await this.checkedRun(
      s,
      k,
      subject,
      correlation,
      async (c) => {
        try {
          digest.parse(subject);
          if (!(toolNames as readonly string[]).includes(tool))
            fail("TOOL_NOT_ALLOWED");
          const v = await this.authorize(
            c,
            s,
            k,
            grant,
            subject,
            tool as ToolName,
            raw,
          );
          await this.recordAudit(
            c,
            v.task.owner_id,
            v.task.id,
            subject,
            "TOOL_AUTHORIZED",
            "ALLOW",
            "CURRENT_AUTHORITY",
            correlation,
          );
          return { value: v };
        } catch (e) {
          if (await c.tx.security())
            await this.denied(c, s, k, subject, code(e), correlation);
          return { denied: code(e) };
        }
      },
    );
    if (first.denied) fail(first.denied);
    const value = first.value!;
    let result: { bytes: Uint8Array; mediaType: string };
    try {
      result = value.resource
        ? this.h.read
          ? await this.h.read(value.resource, value.task.owner_id)
          : fail("TOOL_ADAPTER_UNAVAILABLE")
        : {
            bytes: Buffer.from(
              JSON.stringify({
                taskId: k.taskId,
                epoch: k.epoch,
                plan: k.capability + ":v2",
              }),
            ),
            mediaType: "application/json",
          };
      if (result.bytes.byteLength > 512 * 1024) fail("TOOL_OUTPUT_LIMIT");
      if (
        value.resource?.kind === "asset" &&
        H(result.bytes) !== value.assetHash
      )
        fail("SOURCE_CORRUPT");
    } catch (e) {
      await this.run(async (c) => {
        await c.tx.scope(value.task.owner_id);
        await this.recordAudit(
          c,
          value.task.owner_id,
          k.taskId,
          subject,
          "TOOL_FAILED",
          "DENY",
          code(e),
          correlation,
        );
      });
      throw Error(code(e));
    }
    const final = await this.checkedRun(
      s,
      k,
      subject,
      correlation,
      async (c) => {
        try {
          const current = await this.authorize(
            c,
            s,
            k,
            grant,
            subject,
            tool as ToolName,
            raw,
          );
          if (
            Number(current.grant.revision) !== Number(value.grant.revision) ||
            current.grant.snapshot_hash !== value.grant.snapshot_hash
          )
            fail("TOOL_GRANT_REVOKED");
          await this.recordAudit(
            c,
            current.task.owner_id,
            k.taskId,
            subject,
            "TOOL_COMPLETED",
            "ALLOW",
            "POSTCHECK_PASSED",
            correlation,
          );
          return { ok: true };
        } catch (e) {
          await this.denied(c, s, k, subject, code(e), correlation);
          return { denied: code(e) };
        }
      },
    );
    if (final.denied) fail(final.denied);
    return {
      trust: "untrusted" as const,
      mediaType: result.mediaType,
      sha256: H(result.bytes),
      content: Buffer.from(result.bytes).toString("base64"),
    };
  }
  audit(owner: string) {
    return this.run(async (c) => {
      this.h.owner(owner);
      await c.tx.scope(owner);
      return c.tx.query(
        "SELECT id,seq,task_id,actor_kind,subject,action,outcome,reason,request_id,at_ms FROM sched_security_audit WHERE owner_id=? ORDER BY seq DESC LIMIT 200",
        owner,
      );
    });
  }
  verifyAudit() {
    return this.run(async (c) => {
      await c.tx.scope("*");
      const rows = await c.tx.query<{
        id: string;
        seq: number;
        owner_id: string | null;
        task_id: string | null;
        actor_kind: string;
        subject: string;
        action: string;
        outcome: string;
        reason: string;
        request_id: string;
        at_ms: number;
        previous_hash: string;
        row_hash: string;
      }>("SELECT * FROM sched_security_audit ORDER BY seq");
      let prev = "",
        n = 0;
      for (const r of rows) {
        n++;
        if (
          Number(r.seq) !== n ||
          r.previous_hash !== prev ||
          H(
            [
              prev,
              r.id,
              n,
              r.owner_id ?? "",
              r.task_id ?? "",
              r.actor_kind,
              r.subject,
              r.action,
              r.outcome,
              r.reason,
              r.request_id,
              Number(r.at_ms),
            ].join("|"),
          ) !== r.row_hash
        )
          fail("AUDIT_INTEGRITY");
        prev = r.row_hash;
      }
      const [head] = await c.tx.query<{ seq: number; last_hash: string }>(
        "SELECT seq,last_hash FROM sched_security_head WHERE singleton=1",
      );
      if (Number(head.seq) !== n || head.last_hash !== prev)
        fail("AUDIT_INTEGRITY");
      return { valid: true, count: n };
    });
  }
}
