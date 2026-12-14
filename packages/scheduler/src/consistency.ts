import { createHash, randomUUID } from "node:crypto";
import type { Tx } from "./stores";
import { artifactContent } from "./consistency-schema";
export type ConsistencyContext = { tx: Tx; gen: string; now: number };
type Run = <R>(work: (c: ConsistencyContext) => Promise<R>) => Promise<R>;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const requireId = (s: string) => {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s))
    throw Error("INVALID_ID");
};
export async function appendOutbox(
  tx: Tx,
  task: string,
  seq: number,
  kind: string,
  now: number,
) {
  await tx.query(
    "INSERT INTO sched_outbox(event_id,owner_id,task_id,seq,kind,created_ms) SELECT ?,owner_id,id,?,?,? FROM sched_tasks WHERE id=?",
    task + ":" + seq,
    seq,
    kind,
    now,
    task,
  );
}
export async function createCandidate(
  tx: Tx,
  task: string,
  execution: string,
  result: string,
  generation: string,
  now: number,
) {
  await tx.query(
    "INSERT INTO sched_artifacts(id,owner_id,task_id,execution_id,result_hash,content_hash,grant_rev,generation,created_ms) SELECT ?,owner_id,id,?,?,?,?,?,? FROM sched_tasks WHERE id=? ON CONFLICT(task_id) DO NOTHING",
    randomUUID(),
    execution,
    result,
    hash(artifactContent(result)),
    (
      await tx.query<{ grant_rev: number }>(
        "SELECT grant_rev FROM sched_tasks WHERE id=?",
        task,
      )
    )[0].grant_rev,
    generation,
    now,
    task,
  );
}
export async function consumeTaskProjection(
  tx: Tx,
  owner: string,
  eventId: string,
) {
  const [e] = await tx.query<{
    task_id: string;
    seq: number;
    consumer_version: number;
  }>(
    "SELECT * FROM sched_outbox WHERE event_id=? AND owner_id=?",
    eventId,
    owner,
  );
  if (!e) throw Error("NOT_FOUND");
  if (
    !(
      await tx.query(
        "SELECT id FROM sched_tasks WHERE id=? AND owner_id=?",
        e.task_id,
        owner,
      )
    ).length
  )
    throw Error("NOT_FOUND");
  if (Number(e.consumer_version) !== 1)
    throw Error("CONSUMER_VERSION_UNSUPPORTED");
  const consumer = "task-projection";
  if (
    (
      await tx.query(
        "SELECT event_id FROM sched_inbox WHERE consumer=? AND event_id=?",
        consumer,
        eventId,
      )
    ).length
  )
    return { duplicate: true };
  const [p] = await tx.query<{ seq: number }>(
    "SELECT seq FROM sched_projection WHERE consumer=? AND task_id=?",
    consumer,
    e.task_id,
  );
  if (Number(p?.seq ?? 0) + 1 !== Number(e.seq))
    throw Error("EVENT_OUT_OF_ORDER");
  await tx.query(
    "INSERT INTO sched_inbox VALUES(?,?,?,?,@now)",
    consumer,
    eventId,
    e.task_id,
    Number(e.seq),
  );
  await tx.query(
    "INSERT INTO sched_projection VALUES(?,?,?,1) ON CONFLICT(consumer,task_id) DO UPDATE SET seq=excluded.seq,applied=sched_projection.applied+1",
    consumer,
    e.task_id,
    Number(e.seq),
  );
  return { duplicate: false };
}
export class TaskConsistency {
  constructor(
    private run: Run,
    private event: (
      c: ConsistencyContext,
      id: string,
      kind: string,
    ) => Promise<void>,
    private owner: (id: string) => void,
  ) {}
  ready(owner: string) {
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      if (!(await c.tx.consistency()))
        throw Error("CONSISTENCY_MIGRATION_REQUIRED");
      return { enabled: true };
    });
  }
  async receipt(
    c: ConsistencyContext,
    owner: string,
    kind: string,
    key: string,
    digest: string,
  ) {
    if (!(await c.tx.consistency()))
      throw Error("CONSISTENCY_MIGRATION_REQUIRED");
    const [r] = await c.tx.query<{ request_hash: string; response: string }>(
      "SELECT request_hash,response FROM sched_commands WHERE owner_id=? AND kind=? AND command_key=?",
      owner,
      kind,
      key,
    );
    if (r && r.request_hash !== digest) throw Error("IDEMPOTENCY_CONFLICT");
    return r ? JSON.parse(r.response) : undefined;
  }
  async record(
    c: ConsistencyContext,
    owner: string,
    kind: string,
    key: string,
    digest: string,
    task: string,
    response: unknown,
  ) {
    await c.tx.query(
      "INSERT INTO sched_commands VALUES(?,?,?,?,?,?,@now)",
      owner,
      kind,
      key,
      digest,
      task,
      JSON.stringify(response),
    );
  }
  private async task(c: ConsistencyContext, owner: string, id: string) {
    this.owner(owner);
    requireId(id);
    await c.tx.scope(owner);
    if (!(await c.tx.consistency()))
      throw Error("CONSISTENCY_MIGRATION_REQUIRED");
    const [t] = await c.tx.query<{
      id: string;
      enabled: number;
      status: string;
      grant_rev: number;
      result_hash: string;
    }>("SELECT * FROM sched_tasks WHERE owner_id=? AND id=?", owner, id);
    if (!t || !t.enabled) throw Error("NOT_FOUND");
    if (!(await c.tx.originValid(t.id))) throw Error("DEVICE_SESSION_REVOKED");
    const [policy] = await c.tx.query<{
      asset_id: string | null;
      version_id: string;
      asset_stamp: string;
    }>(
      "SELECT asset_id,version_id,asset_stamp FROM sched_policies WHERE task_id=?",
      id,
    );
    if (
      policy?.asset_id &&
      (await c.tx.assetStamp(policy.asset_id, policy.version_id)) !==
        policy.asset_stamp
    )
      throw Error("SOURCE_PERMISSION_CHANGED");
    return t;
  }
  candidate(owner: string, task: string) {
    return this.run(async (c) => {
      await this.task(c, owner, task);
      return (
        (
          await c.tx.query(
            "SELECT id,task_id,result_hash,content_hash,upload_id,approval_revision FROM sched_artifacts WHERE task_id=?",
            task,
          )
        )[0] ?? null
      );
    });
  }
  artifact(owner: string, id: string) {
    return this.run(async (c) => {
      this.owner(owner);
      requireId(id);
      await c.tx.scope(owner);
      const [a] = await c.tx.query<{
        task_id: string;
        result_hash: string;
        content_hash: string;
        approval_id: string | null;
        upload_id: string | null;
      }>("SELECT * FROM sched_artifacts WHERE owner_id=? AND id=?", owner, id);
      if (!a) throw Error("NOT_FOUND");
      await this.task(c, owner, a.task_id);
      return a;
    });
  }
  listCandidates(owner: string, offset: number, taskId?:string) {
    if(taskId)requireId(taskId);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw Error("INVALID_OFFSET");
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      if (!(await c.tx.consistency())) return { items: [], next: null };
      const rows = await c.tx.query<{
        id: string;
        task_id: string;
        grant_rev: number;
        generation: string;
        created_ms: number;
      }>(
        "SELECT id,task_id,grant_rev,generation,created_ms FROM sched_artifacts WHERE owner_id=?"+(taskId?" AND task_id=?":"")+" ORDER BY created_ms DESC,id LIMIT 21 OFFSET ?",
        owner,
        ...(taskId?[taskId]:[]),
        offset,
      );
      const items = [];
      for (const row of rows.slice(0, 20)) {
        try {
          const task = await this.task(c, owner, row.task_id);
          if (
            Number(task.grant_rev) === Number(row.grant_rev) &&
            row.generation === c.gen
          )
            items.push({
              id: row.id,
              taskId: row.task_id,
              createdAt: Number(row.created_ms),
            });
        } catch (e) {
          if (!(
            e instanceof Error &&
            [
              "NOT_FOUND",
              "DEVICE_SESSION_REVOKED",
              "SOURCE_PERMISSION_CHANGED",
            ].includes(e.message)
          ))
            throw e;
        }
      }
      return { items, next: rows.length > 20 ? offset + 20 : null };
    });
  }
  /** The archived receipt and the rendered bytes both come from the original candidate. */
  preview(owner: string, id: string) {
    requireId(id);
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      const [a] = await c.tx.query<{
        task_id: string;
        execution_id: string;
        result_hash: string;
        content_hash: string;
        grant_rev: number;
        generation: string;
        approval_revision: number;
        created_ms: number;
        approval_hash: string | null;
        approval_id: string | null;
      }>("SELECT * FROM sched_artifacts WHERE owner_id=? AND id=?", owner, id);
      if (!a) throw Error("NOT_FOUND");
      const task = await this.task(c, owner, a.task_id);
      if (
        Number(a.grant_rev) !== Number(task.grant_rev) ||
        a.generation !== c.gen
      )
        throw Error("ARTIFACT_STALE");
      const text = artifactContent(a.result_hash);
      if (hash(text) !== a.content_hash) throw Error("ARTIFACT_HASH_MISMATCH");
      const [receipt] = await c.tx.query<{ created_ms: number }>(
        "SELECT created_ms FROM sched_archives WHERE artifact_id=?",
        id,
      );
      const inputs = await c.tx.query<{
        asset_id: string;
        version_id: string;
        asset_stamp: string;
      }>(
        "SELECT asset_id,version_id,asset_stamp FROM sched_policies WHERE task_id=? AND asset_id IS NOT NULL",
        a.task_id,
      );
      const steps = await c.tx.query<{ kind: string; at_ms: number }>(
        "SELECT kind,at_ms FROM sched_events WHERE task_id=? ORDER BY seq DESC LIMIT 50",
        a.task_id,
      );
      const [rejection] = await c.tx.query(
        "SELECT command_key FROM sched_commands WHERE owner_id=? AND task_id=? AND kind='reject-artifact'",
        owner,
        a.task_id,
      );
      return {
        id,
        taskId: a.task_id,
        executionId: a.execution_id,
        mime: "text/plain",
        filename: "task-result.txt",
        text,
        size: Buffer.byteLength(text),
        sha256: a.content_hash,
        revision: Number(a.approval_revision),
        createdAt: Number(a.created_ms),
        ownerId: owner,
        inputs: inputs.map((input) => ({
          assetId: input.asset_id,
          versionId: input.version_id,
          sha256: input.asset_stamp.split(":")[0],
        })),
        steps: steps
          .reverse()
          .map((step) => ({ kind: step.kind, at: Number(step.at_ms) })),
        approval: a.approval_id
          ? { requestId: a.approval_id, snapshotHash: a.approval_hash }
          : null,
        archivedAt: receipt ? Number(receipt.created_ms) : null,
        status: receipt ? "ARCHIVED" : rejection ? "REJECTED" : "CANDIDATE",
      };
    });
  }
  reject(owner: string, id: string, request: string, revision: number) {
    requireId(id);
    requireId(request);
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw Error("INVALID_REVISION");
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      const [a] = await c.tx.query<{
        task_id: string;
        approval_revision: number;
        grant_rev: number;
        generation: string;
      }>("SELECT * FROM sched_artifacts WHERE id=? AND owner_id=?", id, owner);
      if (!a) throw Error("NOT_FOUND");
      const t = await this.task(c, owner, a.task_id);
      if (Number(a.grant_rev) !== Number(t.grant_rev) || a.generation !== c.gen)
        throw Error("ARTIFACT_STALE");
      const digest = hash(JSON.stringify([id, revision]));
      if (!(await c.tx.decisionGuards())) throw Error("DELIVERY_MIGRATION_REQUIRED");
      const replay = await this.receipt(
        c,
        owner,
        "reject-artifact",
        request,
        digest,
      );
      if (replay) return replay;
      if (
        (
          await c.tx.query(
            "SELECT receipt_id FROM sched_archives WHERE artifact_id=?",
            id,
          )
        ).length
      )
        throw Error("ALREADY_ARCHIVED");
      if (Number(a.approval_revision) !== revision || t.status !== "SUCCEEDED")
        throw Error("APPROVAL_STALE");
      await this.ensureNotRejected(c, owner, a.task_id);
      await c.tx.query(
        "UPDATE sched_artifacts SET approval_id=NULL,approval_hash=NULL,approval_until=0,approval_revision=approval_revision+1 WHERE id=?",
        id,
      );
      const result = {
        artifactId: id,
        status: "REJECTED",
        revision: revision + 1,
      };
      await this.record(
        c,
        owner,
        "reject-artifact",
        request,
        digest,
        a.task_id,
        result,
      );
      await this.event(c, a.task_id, "TASK_REJECTED");
      return result;
    });
  }
  private async ensureNotRejected(
    c: ConsistencyContext,
    owner: string,
    task: string,
  ) {
    if (
      (
        await c.tx.query(
          "SELECT command_key FROM sched_commands WHERE owner_id=? AND task_id=? AND kind='reject-artifact'",
          owner,
          task,
        )
      ).length
    )
      throw Error("ARTIFACT_REJECTED");
  }
  approve(
    owner: string,
    id: string,
    request: string,
    expected: number,
    minutes = 5,
  ) {
    requireId(request);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60)
      throw Error("INVALID_LIMIT");
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      const [a] = await c.tx.query<{
        task_id: string;
        approval_revision: number;
        grant_rev: number;
        generation: string;
        content_hash: string;
        approval_id: string | null;
      }>("SELECT * FROM sched_artifacts WHERE owner_id=? AND id=?", owner, id);
      if (!a) throw Error("NOT_FOUND");
      const t = await this.task(c, owner, a.task_id);
      await this.ensureNotRejected(c, owner, a.task_id);
      const digest = hash(
        JSON.stringify([id, expected, minutes, a.content_hash]),
      );
      const replay = await this.receipt(
        c,
        owner,
        "approve-artifact",
        request,
        digest,
      );
      if (a.generation !== c.gen || Number(a.grant_rev) !== Number(t.grant_rev))
        throw Error("APPROVAL_STALE");
      if (replay) {
        if (
          a.approval_id !== request ||
          !(await c.tx.approvalValid("artifact", id))
        )
          throw Error("APPROVAL_STALE");
        return replay;
      }
      if (t.status !== "SUCCEEDED" || Number(a.approval_revision) !== expected)
        throw Error("APPROVAL_STALE");
      if (
        (
          await c.tx.query(
            "SELECT artifact_id FROM sched_archives WHERE artifact_id=?",
            id,
          )
        ).length
      )
        throw Error("ALREADY_ARCHIVED");
      const expiry = c.now + minutes * 60000;
      await c.tx.query(
        "UPDATE sched_artifacts SET approval_id=?,approval_hash=?,approval_until=?,approval_revision=approval_revision+1 WHERE id=?",
        request,
        hash(JSON.stringify([id, a.content_hash, t.grant_rev, c.gen])),
        expiry,
        id,
      );
      await c.tx.bindApproval("artifact", id, owner);
      await this.event(c, t.id, "ARTIFACT_APPROVED");
      const response = {
        artifactId: id,
        approvalId: request,
        revision: expected + 1,
        expires: expiry,
      };
      await this.record(
        c,
        owner,
        "approve-artifact",
        request,
        digest,
        t.id,
        response,
      );
      return response;
    });
  }
  bindUpload(owner: string, id: string, upload: string) {
    requireId(upload);
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      const [a] = await c.tx.query<{
        task_id: string;
        upload_id: string | null;
      }>("SELECT * FROM sched_artifacts WHERE owner_id=? AND id=?", owner, id);
      if (!a) throw Error("NOT_FOUND");
      await this.task(c, owner, a.task_id);
      if (a.upload_id && a.upload_id !== upload) throw Error("UPLOAD_CONFLICT");
      await c.tx.query(
        "UPDATE sched_artifacts SET upload_id=? WHERE id=?",
        upload,
        id,
      );
    });
  }
  // The only consumer in this stage is the deterministic, same-authority task projection.
  deliver(owner: string) {
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      if (!(await c.tx.consistency()))
        throw Error("CONSISTENCY_MIGRATION_REQUIRED");
      const [e] = await c.tx.query<{
        event_id: string;
        task_id: string;
        seq: number;
        kind: string;
        consumer_version: number;
      }>(
        "SELECT o.* FROM sched_outbox o WHERE o.owner_id=? AND o.acked_ms IS NULL AND o.lease_until<=@now AND NOT EXISTS(SELECT 1 FROM sched_outbox p WHERE p.task_id=o.task_id AND p.seq<o.seq AND p.acked_ms IS NULL) ORDER BY o.created_ms,o.task_id,o.seq LIMIT 1",
        owner,
      );
      if (!e) return null;
      if (Number(e.consumer_version) !== 1)
        throw Error("CONSUMER_VERSION_UNSUPPORTED");
      const token = randomUUID();
      await c.tx.query(
        "UPDATE sched_outbox SET delivery_token=?,lease_until=@now+250,attempts=attempts+1 WHERE event_id=?",
        token,
        e.event_id,
      );
      return {
        eventId: e.event_id,
        taskId: e.task_id,
        seq: Number(e.seq),
        kind: e.kind,
        token,
        consumerVersion: 1,
      };
    });
  }
  consume(owner: string, eventId: string) {
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      return consumeTaskProjection(c.tx, owner, eventId);
    });
  }
  ack(owner: string, eventId: string, token: string) {
    requireId(token);
    return this.run(async (c) => {
      this.owner(owner);
      await c.tx.scope(owner);
      const [e] = await c.tx.query<{ task_id: string }>(
        "SELECT * FROM sched_outbox WHERE event_id=? AND owner_id=?",
        eventId,
        owner,
      );
      if (!e) throw Error("NOT_FOUND");
      const r = await c.tx.query(
        "UPDATE sched_outbox SET acked_ms=@now WHERE event_id=? AND delivery_token=? AND lease_until>@now AND EXISTS(SELECT 1 FROM sched_inbox i WHERE i.event_id=sched_outbox.event_id AND i.consumer='task-projection') RETURNING event_id",
        eventId,
        token,
      );
      if (!r.length) throw Error("DELIVERY_FENCED");
      return true;
    });
  }
}
