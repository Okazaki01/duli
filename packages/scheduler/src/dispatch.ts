import { z } from "zod";
import type { Scheduler } from "./engine";
// Trusted supervisor interface; never bind this dispatcher to a browser or a plugin.
const id = z.string().uuid(),
  key = z.string().regex(/^[a-f0-9]{64}$/),
  cap = z.enum(["verify", "summarize"]);
const ticket = z
  .object({
    authority: id,
    mode: z.enum(["local", "cloud"]),
    generation: id,
    taskId: id,
    executionId: id,
    workerId: id,
    epoch: z.number().int().positive(),
    token: key,
    capability: cap,
    input: z.string().max(65536),
  })
  .strict();
export async function dispatch(s: Scheduler, raw: unknown) {
  const body = z
      .object({ op: z.string(), args: z.array(z.unknown()).max(8) })
      .strict()
      .parse(raw),
    a = body.args;
  if (body.op.startsWith("events:")) {
    switch (body.op.slice(7)) {
      case "ready":
        return s.events.ready(...z.tuple([id]).parse(a));
      case "publish":
        return s.events.publish(...z.tuple([id, z.unknown()]).parse(a));
      case "dispatch":
        return s.events.dispatch(
          ...z.tuple([z.number().int().optional()]).parse(a),
        );
      case "list":
        return s.events.list(
          ...z
            .tuple([
              id,
              z
                .object({
                  category: z.string().optional(),
                  unread: z.boolean().optional(),
                  before: z.number().int().nonnegative().optional(),
                  limit: z.number().int().positive().optional(),
                })
                .strict()
                .optional(),
            ])
            .parse(a),
        );
      case "read":
        return s.events.markRead(
          ...z.tuple([id, z.string().max(300).optional()]).parse(a),
        );
      case "detail":
        return s.events.detail(...z.tuple([id, z.string().max(300)]).parse(a));
      case "replay":
        return s.events.replay(
          ...z.tuple([id, z.string().max(2048).optional()]).parse(a),
        );
      case "dead":
        return s.events.dead(...z.tuple([id]).parse(a));
      case "retry":
        return s.events.retry(
          ...z
            .tuple([
              id,
              z.string().max(300),
              z.enum(["task-projection", "notification-center"]),
            ])
            .parse(a),
        );
      case "clean":
        return s.events.clean(...z.tuple([id]).parse(a));
    }
    throw Error("UNKNOWN_EVENT_COMMAND");
  }
  if (body.op.startsWith("security:")) {
    switch (body.op.slice(9)) {
      case "ready":
        return s.security.ready(...z.tuple([id]).parse(a));
      case "extension":
        return s.security.registerExtension(
          ...z.tuple([id, z.unknown()]).parse(a),
        );
      case "root":
        return s.security.registerRoot(
          ...z.tuple([id, z.string().max(4096)]).parse(a),
        );
      case "revokeRoot":
        return s.security.revokeRoot(...z.tuple([id, id]).parse(a));
      case "approve":
        return s.security.approve(...z.tuple([id, id, z.unknown()]).parse(a));
      case "revoke":
        return s.security.revoke(...z.tuple([id, id, id]).parse(a));
      case "invoke":
        return s.security.invoke(
          ...z
            .tuple([
              key,
              ticket,
              id,
              key,
              z.enum(["task.inspect", "asset.read", "file.read"]),
              z.unknown(),
            ])
            .parse(a),
        );
      case "audit":
        return s.security.audit(...z.tuple([id]).parse(a));
      case "verifyAudit":
        z.tuple([]).parse(a);
        return s.security.verifyAudit();
    }
    throw Error("UNKNOWN_SECURITY_COMMAND");
  }
  if (body.op.startsWith("recovery:")) {
    const state = z.discriminatedUnion("stage", [
      z.object({ stage: z.literal("input-boundary") }).strict(),
      z.object({ stage: z.literal("computed"), result: key }).strict(),
      z
        .object({
          stage: z.literal("summarizing"),
          offset: z.number().int().nonnegative(),
          characters: z.number().int().nonnegative(),
          bytes: z.number().int().nonnegative(),
        })
        .strict(),
    ]);
    switch (body.op.slice(9)) {
      case "ready":
        return s.hasCheckpoints();
      case "write":
        return s.checkpoints.write(
          ...z
            .tuple([key, ticket, id, state, z.number().int().optional()])
            .parse(a),
        );
      case "load":
        return s.checkpoints.load(...z.tuple([key, ticket]).parse(a));
      case "list":
        return s.checkpoints.list(...z.tuple([id, id]).parse(a));
      case "read":
        return s.checkpoints.read(...z.tuple([id, id]).parse(a));
      case "initiate":
        return s.checkpoints.initiate(
          ...z.tuple([id, id, z.number().int(), id]).parse(a),
        );
      case "resume":
        return s.checkpoints.resume(
          ...z.tuple([id, id, id, z.number().int(), id]).parse(a),
        );
      case "clean":
        return s.checkpoints.clean(
          ...z.tuple([id, z.number().int().optional()]).parse(a),
        );
      case "bindHost":
        return s.checkpoints.bindHost(
          ...z
            .tuple([
              id,
              id,
              id,
              z.number().int(),
              key,
              key,
              z.string().regex(/^\d+$/),
            ])
            .parse(a),
        );
      case "runtime":
        return s.checkpoints.runtime(...z.tuple([id, id]).parse(a));
      case "nativeStopped":
        return s.checkpoints.afterNativeStop(
          ...z.tuple([id, id, key, key, z.string().max(8192)]).parse(a),
        );
      case "afterBoot":
        return s.checkpoints.afterBoot(
          ...z.tuple([id, id, key, key, key]).parse(a),
        );
    }
    throw Error("UNKNOWN_RECOVERY_COMMAND");
  }
  if (body.op.startsWith("consistency:")) {
    switch (body.op.slice(12)) {
      case "ready":
        return s.consistency.ready(...z.tuple([id]).parse(a));
      case "candidate":
        return s.consistency.candidate(...z.tuple([id, id]).parse(a));
      case "artifact":
        return s.consistency.artifact(...z.tuple([id, id]).parse(a));
      case "approve":
        return s.consistency.approve(
          ...z
            .tuple([
              id,
              id,
              id,
              z.number().int().nonnegative(),
              z.number().int().min(1).max(60).optional(),
            ])
            .parse(a),
        );
      case "bindUpload":
        return s.consistency.bindUpload(...z.tuple([id, id, id]).parse(a));
      case "deliver":
        return s.consistency.deliver(...z.tuple([id]).parse(a));
      case "consume":
        return s.consistency.consume(
          ...z.tuple([id, z.string().max(100)]).parse(a),
        );
      case "ack":
        return s.consistency.ack(
          ...z.tuple([id, z.string().max(100), id]).parse(a),
        );
    }
    throw Error("UNKNOWN_CONSISTENCY_COMMAND");
  }
  switch (body.op) {
    case "enrollIdle":
      return s.authorize(
        ...z
          .tuple([
            id,
            id,
            z
              .array(z.enum(["verify", "summarize", "external"]))
              .min(1)
              .max(3),
          ])
          .parse(a),
        true,
      );
    case "authorize":
      return s.authorize(
        ...z
          .tuple([
            id,
            id,
            z
              .array(z.enum(["verify", "summarize", "external"]))
              .min(1)
              .max(3),
          ])
          .parse(a),
      );
    case "revoke":
      return s.revoke(...z.tuple([id]).parse(a));
    case "grantTask":
      return s.grantTask(...z.tuple([id, id, z.boolean()]).parse(a));
    case "enqueue": {
      const [owner, task, ability, input, idem] = z
        .tuple([id, id, cap, z.string().max(65536), id.optional()])
        .parse(a);
      return s.enqueue(owner, task, ability, input, 0, 3600000, idem);
    }
    case "inspect":
      return s.inspect(...z.tuple([id, id]).parse(a));
    case "register":
      return s.register(...z.tuple([id, key]).parse(a));
    case "unregister":
      return s.unregister(...z.tuple([key]).parse(a));
    case "beat":
      return s.beat(...z.tuple([key]).parse(a));
    case "health":
      return s.health(...z.tuple([id]).parse(a));
    case "claim":
      return s.claim(
        ...z
          .tuple([
            key,
            id.optional(),
            z
              .object({
                pid: z.number().int().positive(),
                nonce: id,
                host: key,
                boot: key,
                birth: z.string().regex(/^\d+$/),
                sandbox: z.boolean(),
              })
              .strict()
              .optional(),
          ])
          .parse(a),
      );
    case "renew":
      return s.renew(...z.tuple([key, ticket]).parse(a));
    case "validate":
      return s.validate(...z.tuple([key, ticket]).parse(a));
    case "complete":
      return s.complete(...z.tuple([key, ticket, key]).parse(a));
    case "bindRuntime":
      return s.bindRuntime(
        ...z
          .tuple([
            id,
            id,
            id,
            z.number().int(),
            z.number().int(),
            id,
            z.string(),
            z.string(),
          ])
          .parse(a),
      );
    case "control":
      return s.control(
        ...z
          .tuple([id, id, z.enum(["cancel", "pause"]), id, z.number().int()])
          .parse(a),
      );
    case "controlInfo":
      return s.controlInfo(...z.tuple([id, id]).parse(a));
    case "resume":
      return s.resume(...z.tuple([id, id, z.number().int()]).parse(a));
    case "acknowledge":
      return s.acknowledge(...z.tuple([id, id, id, z.number().int()]).parse(a));
    case "stopped":
      return s.stopped(
        ...z
          .tuple([id, id, id, z.number().int(), z.string().max(2048)])
          .parse(a),
      );
    case "setPolicy":
      return s.setPolicy(
        ...z
          .tuple([
            id,
            id,
            z.object({
              assetId: id.optional(),
              versionId: id.optional(),
              approvalHash: key.optional(),
              provider: z.string().optional(),
              businessRoot: z.string().max(160).optional(),
              witnessId: id.optional(),
              approvalUntil: z.number().int().optional(),
              budget: z.number().int().min(0),
            }),
          ])
          .parse(a),
      );
    case "beginEffect":
      return s.beginEffect(...z.tuple([key, ticket, z.string(), id]).parse(a));
    case "markSent":
      return s.markSent(...z.tuple([id, key]).parse(a));
    case "effectInfo":
      return s.effectInfo(...z.tuple([id, key]).parse(a));
    case "settleEffect":
      return s.settleEffect(
        ...z
          .tuple([
            id,
            key,
            z.enum(["CONFIRMED_SUCCESS", "CONFIRMED_FAILURE", "UNKNOWN"]),
            z.string().max(256),
          ])
          .parse(a),
      );
    case "checkpoint-version":
      return s.hasCheckpoints();
    case "consistency-version":
      return s.hasConsistency();
    case "maintain":
      return s.maintain();
    default:
      throw Error("UNKNOWN_SCHEDULER_COMMAND");
  }
}
