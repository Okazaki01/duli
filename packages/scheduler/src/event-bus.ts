import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ConsistencyContext } from "./consistency";
import { consumeTaskProjection } from "./consistency";
import { eventDefinitions, type EventKind } from "./event-types";
type Run = <R>(f: (c: ConsistencyContext) => Promise<R>) => Promise<R>;
export type BusEvent = {
  event_id: string;
  owner_id: string | null;
  aggregate_type: string;
  aggregate_id: string;
  seq: number;
  kind: string;
  event_version: number;
  task_id: string | null;
  asset_id: string | null;
  source_kind: string;
  source_id: string;
  payload: string;
  payload_identity: string;
  created_ms: number;
  purged_ms: number | null;
};
export type Delivery = {
  eventId: string;
  consumer: "task-projection" | "notification-center";
  token: string;
};
const bodySchema = z
  .object({
    code: z
      .string()
      .regex(/^[A-Z_]{1,80}$/)
      .optional(),
    checkpointVersion: z.number().int().nonnegative().optional(),
    stage: z.enum(["input-boundary", "summarizing", "computed"]).optional(),
    gate: z.literal("artifact-archive").optional(),
    readCount: z.number().int().nonnegative().optional(),
  })
  .strict();
const consumerSchema = z.enum(["task-projection", "notification-center"]);
function fail(s: string): never {
  throw Error(s);
}
const safeCode = (e: unknown) =>
  e instanceof z.ZodError
    ? "EVENT_SCHEMA_INVALID"
    : e instanceof Error && /^[A-Z_]{1,80}$/.test(e.message)
      ? e.message
      : "CONSUMER_FAILURE";
export class EventBus {
  private stopping = false;
  constructor(
    private run: Run,
    private authority: string,
    private mode: "local" | "cloud",
    private owner: (s: string) => void,
    private preflight?: Run,
    private deliveryLeaseMs = 2000,
  ) {}
  private async scope(c: ConsistencyContext, owner: string) {
    this.owner(owner);
    await c.tx.scope(owner);
    if (!(await c.tx.events())) fail("EVENTS_MIGRATION_REQUIRED");
  }
  private visible() {
    return this.mode === "cloud"
      ? "hub.bus_visible(e.event_id)"
      : `(e.owner_id=(SELECT v FROM meta WHERE k='owner') AND (e.task_id IS NULL OR EXISTS(SELECT 1 FROM sched_tasks t LEFT JOIN sched_policies p ON p.task_id=t.id WHERE t.id=e.task_id AND t.owner_id=e.owner_id AND t.enabled=1 AND (p.asset_id IS NULL OR p.asset_stamp=(SELECT v.sha256||':'||a.revision||':'||coalesce((SELECT max(id) FROM audit WHERE asset_id=a.id AND action IN('trash','restore')),0) FROM versions v JOIN assets a ON a.id=v.asset_id WHERE a.id=p.asset_id AND v.id=p.version_id AND v.seq=a.revision AND a.deleted_at IS NULL AND v.state='ACTIVE')))) AND (e.asset_id IS NULL OR EXISTS(SELECT 1 FROM assets a WHERE a.id=e.asset_id)))`;
  }
  private async audit(
    c: ConsistencyContext,
    event: string,
    consumer: string,
    action: string,
    code: string,
  ) {
    await c.tx.query(
      "INSERT INTO sched_bus_audit VALUES(?,?,?,?,?,@now)",
      randomUUID(),
      event,
      consumer,
      action,
      code,
    );
  }
  ready(owner: string) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      return {
        enabled: true,
        authority: this.authority,
        mode: this.mode,
        generation: c.gen,
      };
    });
  }
  async emit(
    c: ConsistencyContext,
    v: {
      owner: string | null;
      aggregateType: string;
      aggregateId: string;
      kind: string;
      sourceKind: string;
      sourceId: string;
      taskId?: string;
      assetId?: string;
      payload?: unknown;
      version?: number;
    },
  ) {
    const event = v.sourceKind + ":" + v.sourceId;
    const [previous] = await c.tx.query<BusEvent>(
      "SELECT * FROM sched_bus_events WHERE event_id=?",
      event,
    );
    if (previous) {
      if (
        previous.owner_id !== v.owner ||
        previous.aggregate_type !== v.aggregateType ||
        previous.aggregate_id !== v.aggregateId ||
        previous.kind !== v.kind ||
        Number(previous.event_version) !== (v.version ?? 1) ||
        previous.payload_identity !==
          Buffer.from(
            JSON.stringify(bodySchema.parse(v.payload ?? {})),
          ).toString("hex")
      )
        fail("EVENT_IDEMPOTENCY_CONFLICT");
      return event;
    }
    const [{ seq }] = await c.tx.query<{ seq: number }>(
      "INSERT INTO sched_bus_aggregates VALUES(?,?,?,1) ON CONFLICT(owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=sched_bus_aggregates.seq+1 RETURNING seq",
      v.owner ?? "",
      v.aggregateType,
      v.aggregateId,
    );
    await c.tx.query(
      "INSERT INTO sched_bus_events(event_id,owner_id,aggregate_type,aggregate_id,seq,kind,event_version,task_id,asset_id,source_kind,source_id,payload,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,@now)",
      event,
      v.owner,
      v.aggregateType,
      v.aggregateId,
      Number(seq),
      v.kind,
      v.version ?? 1,
      v.taskId ?? null,
      v.assetId ?? null,
      v.sourceKind,
      v.sourceId,
      JSON.stringify(bodySchema.parse(v.payload ?? {})),
    );
    return event;
  }
  /** Trusted domain integration only. No browser/MCP arbitrary event publisher. */
  publish(owner: string, raw: unknown) {
    const v = z
      .object({
        aggregateType: z.enum(["task", "asset", "system"]),
        aggregateId: z.string().uuid(),
        kind: z.string().regex(/^[A-Z_]{1,80}$/),
        requestId: z.string().uuid(),
        payload: bodySchema.default({}),
      })
      .strict()
      .parse(raw);
    return this.run(async (c) => {
      await this.scope(c, owner);
      if (!(v.kind in eventDefinitions)) fail("EVENT_TYPE_UNREGISTERED");
      if (
        v.aggregateType === "task" &&
        !(
          await c.tx.query(
            "SELECT id FROM sched_tasks WHERE id=? AND owner_id=?",
            v.aggregateId,
            owner,
          )
        ).length
      )
        fail("NOT_FOUND");
      if (v.aggregateType === "asset") {
        const permitted =
          this.mode === "cloud"
            ? (
                await c.tx.query<{ ok: boolean }>(
                  "SELECT hub.bus_asset_visible(?) ok",
                  v.aggregateId,
                )
              )[0]?.ok
            : !!(
                await c.tx.query(
                  "SELECT id FROM assets WHERE id=?",
                  v.aggregateId,
                )
              ).length;
        if (!permitted) fail("NOT_FOUND");
      }
      return {
        eventId: await this.emit(c, {
          owner,
          aggregateType: v.aggregateType,
          aggregateId: v.aggregateId,
          kind: v.kind,
          sourceKind: "domain",
          sourceId: v.requestId,
          taskId: v.aggregateType === "task" ? v.aggregateId : undefined,
          assetId: v.aggregateType === "asset" ? v.aggregateId : undefined,
          payload: v.payload,
        }),
      };
    });
  }
  claim(consumer: Delivery["consumer"]) {
    consumerSchema.parse(consumer);
    return this.run(async (c) => {
      await c.tx.scope("*");
      if (!(await c.tx.events())) fail("EVENTS_MIGRATION_REQUIRED");
      const expired = await c.tx.query<{ event_id: string; attempts: number }>(
        "SELECT event_id,attempts FROM sched_bus_deliveries WHERE consumer=? AND state='LEASED' AND lease_until<=@now ORDER BY lease_until LIMIT 64",
        consumer,
      );
      for (const old of expired) {
        const committed =
          (
            await c.tx.query(
              "SELECT event_id FROM sched_bus_inbox WHERE event_id=? AND consumer=?",
              old.event_id,
              consumer,
            )
          ).length > 0;
        if (committed) {
          await c.tx.query(
            "UPDATE sched_bus_deliveries SET state='DELIVERED',delivered_ms=coalesce(delivered_ms,@now),lease_token=NULL,lease_until=0,last_code=NULL WHERE event_id=? AND consumer=?",
            old.event_id,
            consumer,
          );
          await c.tx.query(
            "UPDATE sched_bus_dead SET resolved_ms=@now WHERE event_id=? AND consumer=?",
            old.event_id,
            consumer,
          );
          await this.audit(
            c,
            old.event_id,
            consumer,
            "RECOVERED_ACK",
            "INBOX_ALREADY_COMMITTED",
          );
        } else {
          const dead = Number(old.attempts) >= 3;
          await c.tx.query(
            "UPDATE sched_bus_deliveries SET state=?,available_ms=@now+?,lease_until=0,lease_token=NULL,last_code=? WHERE event_id=? AND consumer=?",
            dead ? "DEAD" : "PENDING",
            Math.min(30000, 100 * 2 ** Number(old.attempts)),
            "CONSUMER_LEASE_EXPIRED",
            old.event_id,
            consumer,
          );
          if (dead)
            await c.tx.query(
              "INSERT INTO sched_bus_dead VALUES(?,?,1,'CONSUMER_LEASE_EXPIRED',@now,@now,NULL) ON CONFLICT(event_id,consumer) DO UPDATE SET failures=sched_bus_dead.failures+1,error_code='CONSUMER_LEASE_EXPIRED',last_ms=excluded.last_ms,resolved_ms=NULL",
              old.event_id,
              consumer,
            );
          await this.audit(
            c,
            old.event_id,
            consumer,
            dead ? "DEAD" : "RETRY",
            "CONSUMER_LEASE_EXPIRED",
          );
        }
      }
      const [d] = await c.tx.query<BusEvent & { attempts: number }>(
        "SELECT e.*,d.attempts FROM sched_bus_deliveries d JOIN sched_bus_events e ON e.event_id=d.event_id WHERE d.consumer=? AND d.state='PENDING' AND d.available_ms<=@now AND d.lease_until<=@now AND NOT EXISTS(SELECT 1 FROM sched_bus_events p JOIN sched_bus_deliveries pd ON pd.event_id=p.event_id AND pd.consumer=d.consumer WHERE coalesce(p.owner_id,'')=coalesce(e.owner_id,'') AND p.aggregate_type=e.aggregate_type AND p.aggregate_id=e.aggregate_id AND p.seq<e.seq AND pd.state<>'DELIVERED') ORDER BY e.created_ms,e.event_id LIMIT 1",
        consumer,
      );
      if (!d) return null;
      const token = randomUUID();
      await c.tx.query(
        "UPDATE sched_bus_deliveries SET state='LEASED',lease_token=?,lease_until=@now+?,attempts=attempts+1 WHERE event_id=? AND consumer=?",
        token,
        this.deliveryLeaseMs,
        d.event_id,
        consumer,
      );
      await this.audit(c, d.event_id, consumer, "CLAIMED", "LEASE_GRANTED");
      return { eventId: d.event_id, consumer, token } satisfies Delivery;
    });
  }
  private async rejectStaleDelivery(ticket: Delivery) {
    if(!this.preflight)return;
    await this.preflight(async c=>{
      await c.tx.scope("*");
      const [d]=await c.tx.query<{lease_token:string;lease_until:number;state:string}>(
        "SELECT lease_token,lease_until,state FROM sched_bus_deliveries WHERE event_id=? AND consumer=?",
        ticket.eventId,consumerSchema.parse(ticket.consumer));
      if(!d)fail("NOT_FOUND");
      if(d.lease_token!==ticket.token||d.state!=="LEASED"||Number(d.lease_until)<=await c.tx.clock())fail("DELIVERY_FENCED");
    });
  }
  async consume(ticket: Delivery) {
    await this.rejectStaleDelivery(ticket);
    return this.run(async (c) => {
      await c.tx.scope("*");
      const [e] = await c.tx.query<
        BusEvent & { lease_token: string; lease_until: number; state: string }
      >(
        "SELECT e.*,d.lease_token,d.lease_until,d.state FROM sched_bus_events e JOIN sched_bus_deliveries d ON d.event_id=e.event_id WHERE e.event_id=? AND d.consumer=?",
        ticket.eventId,
        consumerSchema.parse(ticket.consumer),
      );
      if (!e) fail("NOT_FOUND");
      if (
        e.lease_token !== ticket.token ||
        e.state !== "LEASED" ||
        Number(e.lease_until) <= (await c.tx.clock())
      )
        fail("DELIVERY_FENCED");
      if (
        (
          await c.tx.query(
            "SELECT event_id FROM sched_bus_inbox WHERE event_id=? AND consumer=?",
            e.event_id,
            ticket.consumer,
          )
        ).length
      )
        return { duplicate: true };
      const kind = e.kind as EventKind,
        definition = Object.hasOwn(eventDefinitions, kind)
          ? eventDefinitions[kind]
          : undefined;
      if (Number(e.event_version) !== 1 || !definition)
        fail("EVENT_VERSION_UNSUPPORTED");
      bodySchema.parse(JSON.parse(e.payload));
      const [head] = await c.tx.query<{ seq: number }>(
        "SELECT seq FROM sched_bus_consumer_heads WHERE consumer=? AND owner_key=? AND aggregate_type=? AND aggregate_id=?",
        ticket.consumer,
        e.owner_id ?? "",
        e.aggregate_type,
        e.aggregate_id,
      );
      if (Number(head?.seq ?? 0) + 1 !== Number(e.seq))
        fail("EVENT_OUT_OF_ORDER");
      if (e.owner_id) await c.tx.scope(e.owner_id);
      if (ticket.consumer === "task-projection" && e.source_kind === "task") {
        await consumeTaskProjection(c.tx, e.owner_id!, e.source_id);
        await c.tx.query(
          "UPDATE sched_outbox SET acked_ms=coalesce(acked_ms,@now) WHERE event_id=?",
          e.source_id,
        );
      }
      if (
        ticket.consumer === "notification-center" &&
        e.owner_id &&
        definition.expose
      ) {
        const visible =
          (
            await c.tx.query(
              "SELECT e.event_id FROM sched_bus_events e WHERE e.event_id=? AND " +
                this.visible(),
              e.event_id,
            )
          ).length > 0;
        if (visible) {
          if (definition.notify)
            await c.tx.query(
              "INSERT INTO sched_notifications VALUES(?,?,?,?,?,@now,NULL) ON CONFLICT(event_id) DO NOTHING",
              "notice:" + e.event_id,
              e.event_id,
              e.owner_id,
              definition.category,
              definition.title,
            );
          const [{ last_seq }] = await c.tx.query<{ last_seq: number }>(
            "INSERT INTO sched_feed_heads(owner_id,last_seq,floor_seq) VALUES(?,1,0) ON CONFLICT(owner_id) DO UPDATE SET last_seq=sched_feed_heads.last_seq+1 RETURNING last_seq",
            e.owner_id,
          );
          await c.tx.query(
            "INSERT INTO sched_feed VALUES(?,?,?,@now)",
            e.owner_id,
            Number(last_seq),
            e.event_id,
          );
        }
      }
      await c.tx.query(
        "INSERT INTO sched_bus_inbox VALUES(?,?,1,?,?,?,?,@now)",
        e.event_id,
        ticket.consumer,
        e.owner_id ?? "",
        e.aggregate_type,
        e.aggregate_id,
        Number(e.seq),
      );
      await c.tx.query(
        "INSERT INTO sched_bus_consumer_heads VALUES(?,?,?,?,?) ON CONFLICT(consumer,owner_key,aggregate_type,aggregate_id) DO UPDATE SET seq=excluded.seq",
        ticket.consumer,
        e.owner_id ?? "",
        e.aggregate_type,
        e.aggregate_id,
        Number(e.seq),
      );
      await this.audit(
        c,
        e.event_id,
        ticket.consumer,
        "CONSUMED",
        "INBOX_COMMITTED",
      );
      if (
        !(
          await c.tx.query(
            "SELECT event_id FROM sched_bus_deliveries WHERE event_id=? AND consumer=? AND lease_token=? AND lease_until>@now AND state='LEASED'",
            ticket.eventId,
            ticket.consumer,
            ticket.token,
          )
        ).length
      )
        fail("DELIVERY_FENCED");
      return { duplicate: false };
    });
  }
  async ack(ticket: Delivery) {
    await this.rejectStaleDelivery(ticket);
    return this.run(async (c) => {
      await c.tx.scope("*");
      const rows = await c.tx.query(
        "UPDATE sched_bus_deliveries SET state='DELIVERED',delivered_ms=coalesce(delivered_ms,@now),last_code=NULL WHERE event_id=? AND consumer=? AND lease_token=? AND lease_until>@now AND state='LEASED' AND EXISTS(SELECT 1 FROM sched_bus_inbox i WHERE i.event_id=sched_bus_deliveries.event_id AND i.consumer=sched_bus_deliveries.consumer) RETURNING event_id",
        ticket.eventId,
        ticket.consumer,
        ticket.token,
      );
      if (!rows.length) fail("DELIVERY_FENCED");
      await c.tx.query(
        "UPDATE sched_bus_dead SET resolved_ms=@now WHERE event_id=? AND consumer=?",
        ticket.eventId,
        ticket.consumer,
      );
      await this.audit(
        c,
        ticket.eventId,
        ticket.consumer,
        "DELIVERED",
        "ACK_COMMITTED",
      );
      return true;
    });
  }
  fail(ticket: Delivery, error: unknown) {
    return this.run(async (c) => {
      await c.tx.scope("*");
      const [d] = await c.tx.query<{ attempts: number }>(
        "SELECT attempts FROM sched_bus_deliveries WHERE event_id=? AND consumer=? AND lease_token=? AND state='LEASED' AND lease_until>@now AND NOT EXISTS(SELECT 1 FROM sched_bus_inbox i WHERE i.event_id=sched_bus_deliveries.event_id AND i.consumer=sched_bus_deliveries.consumer)",
        ticket.eventId,
        ticket.consumer,
        ticket.token,
      );
      if (!d) return { stale: true };
      const code = safeCode(error),
        dead = Number(d.attempts) >= 3;
      const changed = await c.tx.query(
        "UPDATE sched_bus_deliveries SET state=?,last_code=?,available_ms=@now+?,lease_until=0,lease_token=NULL WHERE event_id=? AND consumer=? AND lease_token=? AND lease_until>@now AND state='LEASED' AND NOT EXISTS(SELECT 1 FROM sched_bus_inbox i WHERE i.event_id=sched_bus_deliveries.event_id AND i.consumer=sched_bus_deliveries.consumer) RETURNING event_id",
        dead ? "DEAD" : "PENDING",
        code,
        Math.min(30000, 100 * 2 ** Number(d.attempts)),
        ticket.eventId,
        ticket.consumer,
        ticket.token,
      );
      if (!changed.length) return { stale: true };
      if (dead)
        await c.tx.query(
          "INSERT INTO sched_bus_dead VALUES(?,?,1,?,@now,@now,NULL) ON CONFLICT(event_id,consumer) DO UPDATE SET failures=sched_bus_dead.failures+1,error_code=excluded.error_code,last_ms=excluded.last_ms,resolved_ms=NULL",
          ticket.eventId,
          ticket.consumer,
          code,
        );
      await this.audit(
        c,
        ticket.eventId,
        ticket.consumer,
        dead ? "DEAD" : "RETRY",
        code,
      );
      return { dead };
    });
  }
  async dispatch(limit = 32) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      fail("INVALID_LIMIT");
    let delivered = 0;
    for (let i = 0; i < limit; i++) {
      if(this.stopping)break;
      let found = false;
      for (const consumer of [
        "task-projection",
        "notification-center",
      ] as const) {
        if(this.stopping)break;
        const ticket = await this.claim(consumer);
        if (!ticket) continue;
        found = true;
        try {
          await this.consume(ticket);
          await this.ack(ticket);
          delivered++;
        } catch (e) {
          await this.fail(ticket, e);
        }
      }
      if (!found) break;
    }
    return { delivered };
  }
  /** Stop between complete delivery attempts; an in-flight transaction still drains normally. */
  stopDispatch() { this.stopping = true; }
  dead(owner: string) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      return c.tx.query(
        "SELECT x.*,e.kind,e.aggregate_type,e.aggregate_id,e.seq,d.state,d.attempts,d.available_ms FROM sched_bus_dead x JOIN sched_bus_events e ON e.event_id=x.event_id JOIN sched_bus_deliveries d ON d.event_id=x.event_id AND d.consumer=x.consumer WHERE e.owner_id=? AND x.resolved_ms IS NULL ORDER BY x.first_ms LIMIT 100",
        owner,
      );
    });
  }
  retry(owner: string, event: string, consumer: Delivery["consumer"]) {
    consumerSchema.parse(consumer);
    return this.run(async (c) => {
      await this.scope(c, owner);
      if (
        !(
          await c.tx.query(
            "SELECT event_id FROM sched_bus_events WHERE event_id=? AND owner_id=?",
            event,
            owner,
          )
        ).length
      )
        fail("NOT_FOUND");
      const d = await c.tx.query(
        "UPDATE sched_bus_deliveries SET state='PENDING',attempts=0,available_ms=@now,lease_until=0,lease_token=NULL WHERE event_id=? AND consumer=? AND state='DEAD' RETURNING event_id",
        event,
        consumer,
      );
      if (!d.length) fail("DEAD_LETTER_NOT_FOUND");
      await this.audit(c, event, consumer, "MANUAL_RETRY", "EXPLICIT_RETRY");
      return { retried: true };
    });
  }
  private encode(owner: string, gen: string, seq: number) {
    return Buffer.from(
      JSON.stringify({
        authority: this.authority,
        mode: this.mode,
        owner,
        generation: gen,
        seq,
      }),
    ).toString("base64url");
  }
  private async position(
    c: ConsistencyContext,
    owner: string,
    cursor?: string,
  ) {
    const [h] = await c.tx.query<{ last_seq: number; floor_seq: number }>(
      "SELECT last_seq,floor_seq FROM sched_feed_heads WHERE owner_id=?",
      owner,
    );
    const last = Number(h?.last_seq ?? 0),
      floor = Number(h?.floor_seq ?? 0);
    let at = floor;
    if (cursor) {
      let v;
      try {
        v = z
          .object({
            authority: z.string().uuid(),
            mode: z.enum(["local", "cloud"]),
            owner: z.string().uuid(),
            generation: z.string().uuid(),
            seq: z.number().int().nonnegative(),
          })
          .strict()
          .parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
      } catch {
        fail("CURSOR_INVALID");
      }
      if (!v) throw Error("CURSOR_INVALID");
      if (
        v.authority !== this.authority ||
        v.mode !== this.mode ||
        v.owner !== owner ||
        v.generation !== c.gen
      )
        fail("CURSOR_SCOPE_CHANGED");
      if (!Number.isSafeInteger(v.seq) || v.seq < floor || v.seq > last)
        fail("CURSOR_EXPIRED");
      at = v.seq;
    }
    return { at, last, floor };
  }
  private map(e: BusEvent, seq?: number) {
    return {
      eventId: e.event_id,
      version: Number(e.event_version),
      kind: e.kind,
      sequence: Number(e.seq),
      aggregate: { type: e.aggregate_type, id: e.aggregate_id },
      taskId: e.task_id,
      assetId: e.asset_id,
      createdAt: Number(e.created_ms),
      data: bodySchema.parse(JSON.parse(e.payload)),
      feedSequence: seq,
    };
  }
  list(
    owner: string,
    options: {
      category?: string;
      unread?: boolean;
      before?: number;
      limit?: number;
    } = {},
  ) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const limit = options.limit ?? 30;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        fail("INVALID_LIMIT");
      if (
        options.category &&
        !["task", "approval", "asset", "security", "system"].includes(
          options.category,
        )
      )
        fail("INVALID_CATEGORY");
      const rows = await c.tx.query<
        BusEvent & {
          id: string;
          title: string;
          category: string;
          read_ms: number | null;
          feed_seq: number;
        }
      >(
        "SELECT e.*,n.id,n.title,n.category,n.read_ms,f.seq feed_seq FROM sched_notifications n JOIN sched_bus_events e ON e.event_id=n.event_id JOIN sched_feed f ON f.event_id=e.event_id AND f.owner_id=n.owner_id WHERE n.owner_id=? AND " +
          this.visible() +
          " AND (?='' OR n.category=?) AND (?=0 OR n.read_ms IS NULL) AND (?=0 OR f.seq<?) ORDER BY f.seq DESC LIMIT ?",
        owner,
        options.category ?? "",
        options.category ?? "",
        options.unread ? 1 : 0,
        options.before ?? 0,
        options.before ?? 0,
        limit + 1,
      );
      const [{ n }] = await c.tx.query<{ n: number }>(
        "SELECT count(*) n FROM sched_notifications n JOIN sched_bus_events e ON e.event_id=n.event_id WHERE n.owner_id=? AND n.read_ms IS NULL AND " +
          this.visible(),
        owner,
      );
      const position = await this.position(c, owner);
      return {
        authority: this.authority,
        mode: this.mode,
        generation: c.gen,
        items: rows.slice(0, limit).map((r) => ({
          id: r.id,
          title: r.title,
          category: r.category,
          readAt: r.read_ms === null ? null : Number(r.read_ms),
          event: this.map(r, Number(r.feed_seq)),
        })),
        unreadCount: Number(n),
        next: rows.length > limit ? Number(rows[limit - 1].feed_seq) : null,
        cursor: this.encode(owner, c.gen, position.last),
      };
    });
  }
  detail(owner: string, id: string) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const [r] = await c.tx.query<
        BusEvent & {
          id: string;
          title: string;
          category: string;
          read_ms: number | null;
        }
      >(
        "SELECT e.*,n.id,n.title,n.category,n.read_ms FROM sched_notifications n JOIN sched_bus_events e ON e.event_id=n.event_id WHERE n.id=? AND n.owner_id=? AND " +
          this.visible(),
        id,
        owner,
      );
      if (!r) fail("NOT_FOUND");
      return {
        id: r.id,
        title: r.title,
        category: r.category,
        readAt: r.read_ms,
        event: this.map(r),
      };
    });
  }
  markRead(owner: string, id?: string) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const rows = await c.tx.query(
        "UPDATE sched_notifications SET read_ms=@now WHERE owner_id=? AND read_ms IS NULL AND (?='' OR id=?) AND EXISTS(SELECT 1 FROM sched_bus_events e WHERE e.event_id=sched_notifications.event_id AND " +
          this.visible() +
          ") RETURNING id",
        owner,
        id ?? "",
        id ?? "",
      );
      if (id && !rows.length) {
        if (
          !(
            await c.tx.query(
              "SELECT n.id FROM sched_notifications n JOIN sched_bus_events e ON e.event_id=n.event_id WHERE n.id=? AND n.owner_id=? AND " +
                this.visible(),
              id,
              owner,
            )
          ).length
        )
          fail("NOT_FOUND");
      }
      if (rows.length)
        await this.emit(c, {
          owner,
          aggregateType: "notifications",
          aggregateId: owner,
          kind: "NOTIFICATIONS_READ",
          sourceKind: "notification-read",
          sourceId: randomUUID(),
          payload: { readCount: rows.length },
        });
      return { changed: rows.length };
    });
  }
  replay(owner: string, cursor?: string) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const p = await this.position(c, owner, cursor);
      const rows = await c.tx.query<BusEvent & { feed_seq: number }>(
        "SELECT e.*,f.seq feed_seq FROM sched_feed f JOIN sched_bus_events e ON e.event_id=f.event_id WHERE f.owner_id=? AND f.seq>? ORDER BY f.seq LIMIT 50",
        owner,
        p.at,
      );
      const items = [];
      let at = p.at;
      for (const e of rows) {
        if (
          (
            await c.tx.query(
              "SELECT e.event_id FROM sched_bus_events e WHERE e.event_id=? AND " +
                this.visible(),
              e.event_id,
            )
          ).length
        )
          items.push({
            ...this.map(e, Number(e.feed_seq)),
            cursor: this.encode(owner, c.gen, Number(e.feed_seq)),
          });
        at = Number(e.feed_seq);
      }
      return {
        items,
        cursor: this.encode(owner, c.gen, at),
        more: at < p.last,
      };
    });
  }
  push(
    owner: string,
    cursor: string | undefined,
    sink: (
      event: { cursor: string; payload: ReturnType<EventBus["map"]> } | null,
    ) =>
      | "written"
      | "blocked"
      | "closed"
      | Promise<"written" | "blocked" | "closed">,
    expectedGeneration?: string,
  ) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      if (expectedGeneration && c.gen !== expectedGeneration)
        fail("STALE_AUTHORITY");
      const p = await this.position(c, owner, cursor);
      const rows = await c.tx.query<BusEvent & { feed_seq: number }>(
        "SELECT e.*,f.seq feed_seq FROM sched_feed f JOIN sched_bus_events e ON e.event_id=f.event_id WHERE f.owner_id=? AND f.seq>? ORDER BY f.seq LIMIT 50",
        owner,
        p.at,
      );
      let at = p.at,
        sent = 0;
      for (const e of rows) {
        const visible = (
          await c.tx.query(
            "SELECT e.event_id FROM sched_bus_events e WHERE e.event_id=? AND " +
              this.visible(),
            e.event_id,
          )
        ).length;
        if (visible) {
          await c.tx.requireActor();
          const action = await sink({
            cursor: this.encode(owner, c.gen, Number(e.feed_seq)),
            payload: this.map(e, Number(e.feed_seq)),
          });
          if (action === "closed") break;
          at = Number(e.feed_seq);
          sent++;
          if (action === "blocked") break;
        } else at = Number(e.feed_seq);
      }
      if (!sent) {
        await c.tx.requireActor();
        await sink(null);
      }
      return { cursor: this.encode(owner, c.gen, at), sent, more: at < p.last };
    });
  }
  clean(owner: string) {
    return this.run(async (c) => {
      await this.scope(c, owner);
      const before = c.now - 30 * 86400000;
      const rows = await c.tx.query<{
        seq: number;
        event_id: string;
        created_ms: number;
        read_ms: number | null;
        notice: string | null;
      }>(
        "SELECT f.seq,f.event_id,f.created_ms,n.read_ms,n.id notice FROM sched_feed f LEFT JOIN sched_notifications n ON n.event_id=f.event_id WHERE f.owner_id=? ORDER BY f.seq LIMIT 256",
        owner,
      );
      let floor = 0,
        removed = 0;
      for (const r of rows) {
        if (
          Number(r.created_ms) >= before ||
          (r.notice && r.read_ms === null) ||
          (
            await c.tx.query(
              "SELECT event_id FROM sched_bus_deliveries WHERE event_id=? AND state<>'DELIVERED'",
              r.event_id,
            )
          ).length
        )
          break;
        await c.tx.query(
          "DELETE FROM sched_notifications WHERE owner_id=? AND event_id=? AND read_ms IS NOT NULL",
          owner,
          r.event_id,
        );
        await c.tx.query(
          "DELETE FROM sched_feed WHERE owner_id=? AND seq=?",
          owner,
          Number(r.seq),
        );
        floor = Number(r.seq);
        removed++;
      }
      if (floor)
        await c.tx.query(
          "UPDATE sched_feed_heads SET floor_seq=? WHERE owner_id=? AND floor_seq<?",
          floor,
          owner,
          floor,
        );
      const purged = await c.tx.query(
        "UPDATE sched_bus_events SET payload='{}',purged_ms=@now WHERE owner_id=? AND created_ms<? AND purged_ms IS NULL AND NOT EXISTS(SELECT 1 FROM sched_bus_deliveries d WHERE d.event_id=sched_bus_events.event_id AND d.state<>'DELIVERED') AND NOT EXISTS(SELECT 1 FROM sched_notifications n WHERE n.event_id=sched_bus_events.event_id AND n.read_ms IS NULL) AND NOT EXISTS(SELECT 1 FROM sched_feed f WHERE f.event_id=sched_bus_events.event_id) RETURNING event_id",
        owner,
        before,
      );
      return { removed, purged: purged.length };
    });
  }
}
