import { Router, type Request } from "express";
import { Pool } from "pg";
import { z } from "zod";
import type { Identity } from "../identity";
import { ProtectedAuthority } from "./authority";
import { WitnessClient } from "../../../../packages/revocable/witness";
import { KmsClient } from "../../../../packages/revocable/kms-client";
import {
  id,
  encode,
  formatSchema,
} from "../../../../packages/revocable/crypto";

export function protectedRouter(identity: Identity) {
  const router = Router();
  // Fixed product gate, including direct KRS calls; no env flag can release it.
  if (!protectedProductAccess) {
    router.use((_req,res)=>res.status(503).json({code:'PROTECTED_RELEASE_SAFETY_FROZEN',message:'受保护资料密钥释放尚未准入。',retryable:false}));
    return {router,close:async()=>{},authority:undefined};
  }
  const url = process.env.PROTECTED_DATABASE_URL;
  if (!url) {
    router.use((_req, res) =>
      res.status(503).json({ code: "PROTECTED_NOT_CONFIGURED" }),
    );
    return { router, close: async () => {}, authority: undefined };
  }
  const test =
    process.env.DULI_PROTECTED_TEST === "1" &&
    process.env.NODE_ENV !== "production";
  const pool = new Pool({
    connectionString: url,
    max: 3,
    connectionTimeoutMillis: 2000,
  });
  const required = (name: string) => {
    const value = process.env[name];
    if (!value) throw Error("PROTECTED_CONFIG_REQUIRED");
    return value;
  };
  const witness = new WitnessClient(
    required("PROTECTED_WITNESS_URL"),
    required("PROTECTED_WITNESS_TOKEN"),
    test,
  );
  const authority = new ProtectedAuthority(
    pool,
    witness,
    required("PROTECTED_REALM"),
  );
  identity.setProtectionObserver((owner) =>
    authority.observeSessions(owner).then(() => {}),
  );
  identity.setProtectionFence((owner, session) =>
    authority.fenceSession(owner, session).then(() => {}),
  );
  const internal = required("PROTECTED_KRS_TOKEN"),
    krsUrl = required("PROTECTED_KRS_URL");
  if (
    new URL(krsUrl).protocol !== "https:" &&
    !(test && new URL(krsUrl).hostname === "127.0.0.1")
  )
    throw Error("PROTECTED_HTTPS_REQUIRED");
  const principal = (request: Request) => identity.authenticate(request);
  const service = (request: Request) => {
    if (request.headers["x-duli-krs"] !== internal)
      throw Error("PROTECTED_SERVICE_DENIED");
  };
  router.get("/trust", async (_req, res) => {
    const r = await fetch(krsUrl + "/trust", {
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) throw Error("KRS_UNAVAILABLE");
    const trust = await r.json();
    res.json({
      publicKey: trust.publicKey,
      mode: trust.mode,
      krs: krsUrl,
      realm: required("PROTECTED_REALM"),
    });
  });
  router.post("/devices/challenge", async (req, res) => {
    const [key, invitation] = z
      .tuple([z.string().max(900), z.string().length(64)])
      .parse(req.body);
    res.json(await authority.enrollment(await principal(req), key, invitation));
  });
  router.post("/internal/enrollment-invitation", async (req, res) => {
    service(req);
    res.json(await authority.invitation(await principal(req)));
  });
  router.post("/devices/enroll", async (req, res) => {
    const [challenge, signature] = z
      .tuple([id, z.string().max(1024)])
      .parse(req.body);
    res.json(
      await authority.enroll(await principal(req), challenge, signature),
    );
  });
  router.post("/sources", async (req, res) => {
    const [asset, version, parents] = z
      .tuple([id, id, z.array(id).max(16)])
      .parse(req.body);
    res.json(
      await authority.createSource(
        await principal(req),
        asset,
        version,
        parents,
      ),
    );
  });
  router.post("/deliveries", async (req, res) => {
    const [device, sources, size, local, challenge, signature, format] = z
      .tuple([
        id,
        z.array(id).min(1).max(16),
        z.number().int().positive(),
        id,
        id,
        z.string().max(1024),
        formatSchema.optional(),
      ])
      .parse(req.body);
    const p = await principal(req),
      template = await authority.begin(
        p,
        device,
        sources,
        size,
        local,
        challenge,
        signature,
        format,
      );
    const response = await fetch(krsUrl + "/material", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Duli-Krs": internal,
        Cookie: req.headers.cookie ?? "",
        "X-CSRF-Token": String(req.headers["x-csrf-token"] ?? ""),
      },
      body: encode([template.delivery]),
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) throw Error("PROTECTED_MATERIAL_UNAVAILABLE");
    res.json(template);
  });
  router.post("/creation-challenge", async (req, res) => {
    const [device, sources, size, local, format] = z
      .tuple([
        id,
        z.array(id).min(1).max(16),
        z.number().int().positive(),
        id,
        formatSchema.optional(),
      ])
      .parse(req.body);
    res.json(
      await authority.creationChallenge(
        await principal(req),
        device,
        sources,
        size,
        local,
        format,
      ),
    );
  });
  router.post("/challenges", async (req, res) =>
    res.json(await authority.challenge(await principal(req), req.body)),
  );
  router.get("/status", async (req, res) =>
    res.json(
      await authority.status(
        await principal(req),
        id.parse(req.query.delivery),
      ),
    ),
  );
  router.post("/manifest", async (req, res) => {
    const [device, manifest, signature, preview, previewSignature] = z
      .tuple([
        id,
        z.string().max(512 * 1024),
        z.string().max(1024),
        z.string().max(2048),
        z.string().max(1024),
      ])
      .parse(req.body);
    res.json(
      await authority.registerManifest(
        await principal(req),
        device,
        manifest,
        signature,
        preview,
        previewSignature,
      ),
    );
  });
  router.post("/activate", async (req, res) => {
    const [device, delivery, commit, signature] = z
      .tuple([id, id, z.string().max(2048), z.string().max(1024)])
      .parse(req.body);
    res.json(
      await authority.activate(
        await principal(req),
        device,
        delivery,
        commit,
        signature,
      ),
    );
  });
  router.post("/revoke", async (req, res) => {
    const [kind, resource] = z
      .tuple([z.enum(["source", "delivery", "device"]), id])
      .parse(req.body);
    res.json(await authority.revoke(await principal(req), kind, resource));
  });
  router.post("/source-revision", async (req, res) => {
    const [source] = z.tuple([id]).parse(req.body);
    res.json(await authority.reviseSource(await principal(req), source));
  });
  router.post("/rights/propose", async (req, res) => {
    const [source, beneficiary, evidence, permissions] = z
      .tuple([
        id,
        id,
        id,
        z
          .array(z.enum(["view", "retain", "export", "derive"]))
          .min(1)
          .max(4),
      ])
      .parse(req.body);
    res.json(
      await authority.proposeIndependent(
        await principal(req),
        source,
        beneficiary,
        evidence,
        permissions,
      ),
    );
  });
  router.post("/rights/approve", async (req, res) => {
    const [review] = z.tuple([id]).parse(req.body);
    res.json(await authority.approveIndependent(await principal(req), review));
  });
  router.post("/internal/material", async (req, res) => {
    service(req);
    const [delivery] = z.tuple([id]).parse(req.body);
    res.json(await authority.material(await principal(req), delivery));
  });
  router.post("/internal/material-confirm", async (req, res) => {
    service(req);
    const [delivery, wrapper] = z
      .tuple([
        id,
        z
          .object({
            blob: z.string(),
            version: z.string(),
            mode: z.enum(["TEST-CNG", "PRODUCTION"]),
          })
          .strict(),
      ])
      .parse(req.body);
    res.json(
      await authority.setMaterial(await principal(req), delivery, wrapper),
    );
  });
  router.post("/internal/material-claim", async (req, res) => {
    service(req);
    const [delivery] = z.tuple([id]).parse(req.body);
    res.json(await authority.claimMaterial(await principal(req), delivery));
  });
  router.post("/internal/inspect", async (req, res) => {
    service(req);
    const [challenge, signature] = z
      .tuple([id, z.string().max(1024)])
      .parse(req.body);
    res.json(
      await authority.inspectRelease(
        await principal(req),
        challenge,
        signature,
      ),
    );
  });
  router.post("/internal/consume", async (req, res) => {
    service(req);
    const [challenge, sender] = z
      .tuple([id, z.string().length(64)])
      .parse(req.body);
    res.json(await authority.consume(await principal(req), challenge, sender));
  });
  router.post("/internal/admit", async (req, res) => {
    service(req);
    const [challenge, sender] = z
      .tuple([id, z.string().length(64)])
      .parse(req.body);
    res.json(await authority.admit(await principal(req), challenge, sender));
  });
  router.post("/internal/identity-changed", async (req, res) => {
    service(req);
    res.json(await authority.observeSessions());
  });
  router.post("/internal/rewrap", async (req, res) => {
    service(req);
    const [delivery, expected, wrapper] = z
      .tuple([
        id,
        z.string().length(64),
        z
          .object({
            blob: z.string(),
            version: z.string(),
            mode: z.enum(["TEST-CNG", "PRODUCTION"]),
          })
          .strict(),
      ])
      .parse(req.body);
    res.json(
      await authority.replaceWrapper(
        await principal(req),
        delivery,
        expected,
        wrapper,
      ),
    );
  });
  router.use(
    (
      err: unknown,
      _req: Request,
      res: import("express").Response,
      _next: import("express").NextFunction,
    ) => {
      const code =
        err instanceof Error && /^[A-Z_]+$/.test(err.message)
          ? err.message
          : "PROTECTED_REQUEST_REJECTED";
      res.status(409).json({ code, message: "受保护资料当前不可访问。" });
    },
  );
  return { router, authority, close: () => pool.end() };
}
const protectedProductAccess = false;
