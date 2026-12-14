import { randomUUID, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Principal } from "../identity";
import {
  id,
  sha,
  encode,
  verifyDevice,
  recipientKey,
  WINDOW_MS,
  manifestSchema,
  CHUNK_BYTES,
  BUNDLE_CHUNK_BYTES,
  MAX_PDF_BYTES,
  MAX_ASSET_BYTES,
  formatSchema,
  type ProtectedFormat,
  type Manifest,
} from "../../../../packages/revocable/crypto";
import {
  WitnessClient,
  type WitnessHead,
} from "../../../../packages/revocable/witness";
import type { WrappedRoot } from "../../../../packages/revocable/kms-client";

type Row = Record<string, unknown>;
type Delivery = {
  id: string;
  owner_id: string;
  version_id: string;
  key_record: string;
  policy_id: string;
  revision: string;
  source_ids: string[];
  source_digest: string;
  state: string;
  root_wrapper: WrappedRoot | null;
  manifest: Manifest | null;
  manifest_digest: string | null;
  key_epoch: string;
  local_authority: string | null;
  local_commit: string | null;
  receipt_id: string | null;
};
type Device = {
  id: string;
  owner_id: string;
  session_id: string;
  session_revision: string;
  public_key: string;
  revision: string;
  revoked: boolean;
};
type Challenge = {
  id: string;
  owner_id: string;
  device_id: string;
  delivery_id: string;
  binding: string;
  revision_digest: string;
  deadline: string;
  state: string;
  sender_hash: string | null;
};
const tables = [
  "protected_devices",
  "protected_sources",
  "protected_deliveries",
  "protected_challenges",
  "protected_sessions",
  "protected_enrollments",
  "protected_audit",
  "protected_write_slots",
  "protected_budgets",
  "protected_invitations",
  "protected_rights_reviews",
  "protected_reviewers",
  "protected_creation_challenges",
  "protected_delivery_edges",
  "protected_archive_origins",
] as const;
const requestSchema = z.tuple([
  id,
  id,
  id,
  formatSchema,
  z.number().int().min(0).max(1023),
  z.enum(["WRITE_CANDIDATE", "READ", "HEARTBEAT", "EXPORT_ORDINARY"]),
  id,
  z.string().max(900),
  id,
  z.number().int().nonnegative(),
]);

export class ProtectedAuthority {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    readonly pool: Pool,
    readonly witness: WitnessClient,
    readonly realm: string,
  ) {}
  private async snapshot(c: PoolClient) {
    const records: Record<string, Row[]> = {};
    for (const name of tables) {
      const rows = (await c.query(`SELECT * FROM hub.${name} ORDER BY id`)).rows;
      // The legacy witness is byte-for-byte compatible while there are no
      // derived deliveries. New immutable edges participate in every checkpoint.
      if (!["protected_delivery_edges","protected_archive_origins"].includes(name) || rows.length)
        records[name] = rows;
    }
    const head = (
      await c.query(
        "SELECT epoch,last_ms FROM hub.protected_head WHERE singleton",
      )
    ).rows[0];
    return encode({
      realm: this.realm,
      epoch: head.epoch,
      clock: head.last_ms,
      records,
    });
  }
  private transaction<T>(
    write: boolean,
    operation: string,
    work: (c: PoolClient, head: WitnessHead) => Promise<T>,
  ) {
    const pending = this.tail.then(async () => {
      const until = Date.now() + 1500;
      for (;;) {
        try {
          return await this.execute(write, operation, work);
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              error.message === "PROTECTED_OPERATION_PENDING"
            ) ||
            Date.now() >= until
          )
            throw error;
          await new Promise((done) => setTimeout(done, 40));
        }
      }
    });
    this.tail = pending.catch(() => {});
    return pending;
  }
  private async prune(c: PoolClient) {
    await c.query("DELETE FROM hub.protected_challenges WHERE deadline<$1", [
      Date.now() - 5000,
    ]);
    await c.query("DELETE FROM hub.protected_enrollments WHERE deadline<$1", [
      Date.now() - 60000,
    ]);
    await c.query(
      `DELETE FROM hub.protected_creation_challenges c WHERE c.deadline<$1
       AND NOT (c.consumed AND EXISTS (
         SELECT 1 FROM hub.protected_deliveries d
         WHERE d.id=c.delivery_id AND d.state IN ('MATERIAL_PENDING','CANDIDATE','REGISTERED','KEY_OPERATION_UNKNOWN')
           AND NOT EXISTS (SELECT 1 FROM hub.protected_archive_origins o WHERE o.id=d.id)
       ))`,
      [Date.now() - 60000],
    );
    await c.query(
      "DELETE FROM hub.protected_audit WHERE id NOT IN(SELECT id FROM hub.protected_audit ORDER BY at_ms DESC,id LIMIT 128)",
    );
    const counts = (
      await c.query(
        "SELECT (SELECT count(*) FROM hub.protected_deliveries) deliveries,(SELECT count(*) FROM hub.protected_devices) devices,(SELECT count(*) FROM hub.protected_sources) sources,(SELECT count(*) FROM hub.protected_challenges) challenges",
      )
    ).rows[0];
    if (
      Number(counts.deliveries) > 64 ||
      Number(counts.devices) > 32 ||
      Number(counts.sources) > 128 ||
      Number(counts.challenges) > 1024
    )
      throw Error("PROTECTED_CAPACITY_LIMIT");
  }
  private async execute<T>(
    write: boolean,
    operation: string,
    work: (c: PoolClient, head: WitnessHead) => Promise<T>,
  ) {
    const c = await this.pool.connect();
    let committed = false;
    try {
      await c.query("BEGIN");
      await c.query(
        "SET LOCAL lock_timeout='3s';SET LOCAL statement_timeout='4s'",
      );
      await c.query("SELECT hub.bus_lock()");
      const local = (
        await c.query(
          "SELECT * FROM hub.protected_head WHERE singleton FOR UPDATE",
        )
      ).rows[0];
      if (local.frozen) throw Error("PROTECTED_OPERATION_PENDING");
      if (Date.now() < Number(local.last_ms))
        throw Error("PROTECTED_CLOCK_ROLLBACK");
      const remote = await this.witness.head();
      if (
        local.frozen ||
        Number(local.seq) !== remote.seq ||
        local.hash !== remote.hash
      )
        throw Error("PROTECTED_HIGH_WATER_MISMATCH");
      if (remote.seq > 0 && (await this.snapshot(c)) !== remote.state)
        throw Error("PROTECTED_STATE_ROLLBACK");
      const value = await work(c, remote);
      if (write) {
        await this.prune(c);
        await c.query(
          "UPDATE hub.protected_head SET last_ms=$1 WHERE singleton",
          [Date.now()],
        );
        const state = await this.snapshot(c);
        if (Buffer.byteLength(state, "utf8") > 1536 * 1024)
          throw Error("PROTECTED_CAPACITY_LIMIT");
        await c.query(
          "INSERT INTO hub.protected_intents VALUES($1,$2,$3,$4,'PENDING',$5)",
          [operation, remote.seq, remote.hash, state, Date.now()],
        );
        await c.query(
          "UPDATE hub.protected_head SET frozen=true WHERE singleton",
        );
        await c.query("COMMIT");
        committed = true;
        const next = await this.witness.append(remote, operation, state);
        await c.query("BEGIN");
        await c.query("SELECT hub.bus_lock()");
        await c.query(
          "SELECT singleton FROM hub.protected_head WHERE singleton FOR UPDATE",
        );
        if ((await this.snapshot(c)) !== state)
          throw Error("PROTECTED_INTENT_STATE_CHANGED");
        await c.query(
          "UPDATE hub.protected_head SET seq=$1,hash=$2,frozen=false WHERE singleton",
          [next.seq, next.hash],
        );
        await c.query(
          "UPDATE hub.protected_intents SET state='CONFIRMED',state_snapshot='' WHERE id=$1",
          [operation],
        );
      }
      await c.query("COMMIT");
      return value;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      if (committed) throw Error("PROTECTED_COMMIT_UNKNOWN");
      throw e;
    } finally {
      c.release();
    }
  }
  private async session(c: PoolClient, p: Principal) {
    const valid = (
      await c.query("SELECT hub.protected_session_valid($1,$2,$3) valid", [
        p.id,
        p.sessionId,
        p.permissionRevision ?? 1,
      ])
    ).rows[0].valid;
    if (!valid) throw Error("PROTECTED_SESSION_REVOKED");
    const old = (
      await c.query("SELECT * FROM hub.protected_sessions WHERE id=$1", [
        p.sessionId,
      ])
    ).rows[0];
    if (
      old &&
      (old.revoked || Number(old.revision) !== (p.permissionRevision ?? 1))
    )
      throw Error("PROTECTED_SESSION_REVOKED");
    return { valid };
  }
  private async device(c: PoolClient, p: Principal, key: string) {
    await this.session(c, p);
    const row = (
      await c.query<Device>(
        "SELECT * FROM hub.protected_devices WHERE id=$1 FOR SHARE",
        [key],
      )
    ).rows[0];
    if (
      !row ||
      row.owner_id !== p.id ||
      row.session_id !== p.sessionId ||
      row.revoked ||
      Number(row.session_revision) !== (p.permissionRevision ?? 1)
    )
      throw Error("PROTECTED_DEVICE_REVOKED");
    return row;
  }
  private async audit(
    c: PoolClient,
    owner: string,
    kind: string,
    resource: string,
    code = "OK",
  ) {
    await c.query("INSERT INTO hub.protected_audit VALUES($1,$2,$3,$4,$5,$6)", [
      randomUUID(),
      owner,
      kind,
      resource,
      Date.now(),
      code,
    ]);
  }
  private async sources(c: PoolClient, p: Principal, sourceIds: string[]) {
    const seen = new Set<string>(),
      active = new Set<string>(),
      vector: unknown[] = [];
    const visit = async (key: string, depth: number): Promise<void> => {
      if (active.has(key) || depth > 32 || seen.size >= 128)
        throw Error("PROTECTED_LINEAGE_INVALID");
      if (seen.has(key)) return;
      active.add(key);
      seen.add(key);
      const s = (
        await c.query(
          "SELECT * FROM hub.protected_sources WHERE id=$1 FOR SHARE",
          [key],
        )
      ).rows[0];
      if (!s || s.revoked) throw Error("PROTECTED_SOURCE_REVOKED");
      if (s.rights === "independent-reviewed") {
        if (!s.review_receipt || s.owner_id !== p.id)
          throw Error("PROTECTED_RIGHTS_UNREVIEWED");
        const review = (
          await c.query(
            "SELECT * FROM hub.protected_rights_reviews WHERE id=$1 AND state='APPROVED' AND beneficiary=$2",
            [s.review_receipt, p.id],
          )
        ).rows[0];
        if (
          !review ||
          (review.expires_ms !== null &&
            Number(review.expires_ms) <= Date.now())
        )
          throw Error("PROTECTED_RIGHTS_EXPIRED");
        if (!(review.permissions as string[]).includes("view"))
          throw Error("PROTECTED_RIGHTS_SCOPE");
      } else if (s.asset_id) {
        const stamp = (
          await c.query(
            "SELECT hub.protected_source_stamp($1,$2,$3,false) stamp",
            [s.asset_id, s.version_id, p.id],
          )
        ).rows[0].stamp;
        if (!stamp || stamp !== s.source_stamp)
          throw Error("PROTECTED_SOURCE_REVOKED");
        vector.push([key, stamp]);
      } else if (s.owner_id !== p.id) throw Error("PROTECTED_SOURCE_REVOKED");
      vector.push([key, s.revision, s.rights]);
      if (s.rights !== "independent-reviewed")
        for (const parent of s.parent_ids as string[])
          await visit(parent, depth + 1);
      active.delete(key);
    };
    for (const key of sourceIds) await visit(key, 0);
    return vector;
  }
  async invitation(p: Principal) {
    const code = randomBytes(32).toString("hex");
    await this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      await c.query(
        "INSERT INTO hub.protected_invitations VALUES($1,$2,$3,$4,$5,false)",
        [randomUUID(), p.id, p.sessionId, sha(code), Date.now() + 60000],
      );
      await this.audit(c, p.id, "ENROLLMENT_INVITED", p.id);
    });
    return { invitation: code };
  }
  async enrollment(p: Principal, publicKey: string, invitation: string) {
    recipientKey(publicKey);
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      const challenge = randomUUID(),
        deadline = Date.now() + WINDOW_MS;
      if (!/^[a-f0-9]{64}$/.test(invitation))
        throw Error("PROTECTED_NATIVE_ENROLLMENT_REQUIRED");
      const accepted = await c.query(
        "UPDATE hub.protected_invitations SET consumed=true WHERE token_hash=$1 AND owner_id=$2 AND session_id=$3 AND NOT consumed AND deadline>$4 RETURNING id",
        [sha(invitation), p.id, p.sessionId, Date.now()],
      );
      if (!accepted.rowCount)
        throw Error("PROTECTED_NATIVE_ENROLLMENT_REQUIRED");
      await c.query(
        "INSERT INTO hub.protected_enrollments VALUES($1,$2,$3,$4,$5,false)",
        [challenge, p.id, p.sessionId, publicKey, deadline],
      );
      return {
        challenge,
        binding: encode([
          "DULI-RA-ENROLL",
          challenge,
          p.id,
          p.sessionId,
          sha(publicKey),
          deadline,
        ]),
      };
    });
  }
  async enroll(p: Principal, challenge: string, signature: string) {
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      const row = (
        await c.query(
          "SELECT * FROM hub.protected_enrollments WHERE id=$1 FOR UPDATE",
          [id.parse(challenge)],
        )
      ).rows[0];
      if (
        !row ||
        row.owner_id !== p.id ||
        row.session_id !== p.sessionId ||
        row.consumed ||
        Number(row.deadline) <= Date.now()
      )
        throw Error("PROTECTED_ENROLLMENT_REJECTED");
      const binding = encode([
        "DULI-RA-ENROLL",
        challenge,
        p.id,
        p.sessionId,
        sha(row.public_key),
        Number(row.deadline),
      ]);
      if (!verifyDevice(row.public_key, binding, signature))
        throw Error("PROTECTED_DEVICE_PROOF");
      const device = randomUUID();
      await c.query(
        "UPDATE hub.protected_enrollments SET consumed=true WHERE id=$1",
        [challenge],
      );
      await c.query(
        "INSERT INTO hub.protected_devices(id,owner_id,session_id,session_revision,public_key) VALUES($1,$2,$3,$4,$5)",
        [device, p.id, p.sessionId, p.permissionRevision ?? 1, row.public_key],
      );
      await c.query(
        "INSERT INTO hub.protected_sessions VALUES($1,$2,$3,false) ON CONFLICT(id) DO NOTHING",
        [p.sessionId, p.id, p.permissionRevision ?? 1],
      );
      await this.audit(c, p.id, "DEVICE_ENROLLED", device);
      return { device, mode: "SOFTWARE-CNG" };
    });
  }
  async createSource(
    p: Principal,
    asset: string,
    version: string,
    parents: string[],
  ) {
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      id.parse(asset);
      id.parse(version);
      z.array(id).max(16).parse(parents);
      // Creation is a rights-holder action. Shared readers cannot manufacture a looser source.
      const owned = (
        await c.query(
          "SELECT hub.protected_source_stamp($1,$2,$3,true) stamp",
          [asset, version, p.id],
        )
      ).rows[0].stamp;
      if (!owned) throw Error("PROTECTED_SOURCE_NOT_OWNED");
      const known = (
        await c.query(
          "SELECT id FROM hub.protected_sources WHERE asset_id=$1 AND version_id=$2",
          [asset, version],
        )
      ).rows.map((row) => String(row.id));
      parents = [...new Set([...parents, ...known])];
      if (parents.length > 16) throw Error("PROTECTED_LINEAGE_LIMIT");
      await this.sources(c, p, parents);
      const source = randomUUID();
      await c.query(
        "INSERT INTO hub.protected_sources(id,owner_id,asset_id,version_id,parent_ids,rights,source_stamp) VALUES($1,$2,$3,$4,$5,'restricted',$6)",
        [source, p.id, asset, version, encode(parents), owned],
      );
      await this.audit(c, p.id, "SOURCE_REGISTERED", source);
      return { source };
    });
  }
  async creationChallenge(
    p: Principal,
    device: string,
    sources: string[],
    size: number,
    localAuthority: string,
    format?: ProtectedFormat,
  ) {
    z.array(id).min(1).max(16).parse(sources);
    id.parse(localAuthority);
    if (
      !Number.isInteger(size) ||
      size < 1 ||
      size > (format ? MAX_ASSET_BYTES : MAX_PDF_BYTES)
    )
      throw Error("PDF_LIMIT");
    return this.transaction(true, randomUUID(), async (c) => {
      await this.device(c, p, device);
      await this.sources(c, p, sources);
      const challenge = randomUUID(),
        deadline = Date.now() + WINDOW_MS;
      const binding = encode([
        "DULI-RA-CREATE",
        challenge,
        p.id,
        p.sessionId,
        device,
        sources,
        size,
        localAuthority,
        deadline,
        ...(format ? [format] : []),
      ]);
      await c.query(
        "INSERT INTO hub.protected_creation_challenges(id,owner_id,device_id,binding,deadline) VALUES($1,$2,$3,$4,$5)",
        [challenge, p.id, device, binding, deadline],
      );
      return { challenge, binding };
    });
  }
  async begin(
    p: Principal,
    device: string,
    sources: string[],
    size: number,
    localAuthority: string,
    challenge: string,
    signature: string,
    format?: ProtectedFormat,
  ) {
    z.array(id).min(1).max(16).parse(sources);
    id.parse(localAuthority);
    if (
      !Number.isInteger(size) ||
      size < 1 ||
      size > (format ? MAX_ASSET_BYTES : MAX_PDF_BYTES)
    )
      throw Error("PDF_LIMIT");
    return this.transaction(true, randomUUID(), async (c) => {
      const dev = await this.device(c, p, device);
      const sourceVector = await this.sources(c, p, sources);
      for (const source of sources) {
        const rights = (
          await c.query(
            "SELECT r.permissions FROM hub.protected_sources s JOIN hub.protected_rights_reviews r ON r.id=s.review_receipt WHERE s.id=$1",
            [source],
          )
        ).rows[0];
        if (rights && !(rights.permissions as string[]).includes("retain"))
          throw Error("PROTECTED_RETENTION_NOT_LICENSED");
      }
      const creation = (
        await c.query(
          "SELECT * FROM hub.protected_creation_challenges WHERE id=$1 FOR UPDATE",
          [id.parse(challenge)],
        )
      ).rows[0];
      if (
        !creation ||
        creation.owner_id !== p.id ||
        creation.device_id !== device ||
        Number(creation.deadline) <= Date.now() ||
        !verifyDevice(dev.public_key, creation.binding, signature)
      )
        throw Error("PROTECTED_CREATION_PROOF");
      if (
        creation.binding !==
        encode([
          "DULI-RA-CREATE",
          challenge,
          p.id,
          p.sessionId,
          device,
          sources,
          size,
          localAuthority,
          Number(creation.deadline),
          ...(format ? [format] : []),
        ])
      )
        throw Error("PROTECTED_CREATION_PROOF");
      if (creation.consumed) throw Error("PROTECTED_CREATION_ALREADY_CONSUMED");
      const delivery = randomUUID(),
        version = randomUUID(),
        keyRecord = randomUUID(),
        policy = randomUUID();
      await c.query(
        "INSERT INTO hub.protected_deliveries(id,owner_id,version_id,key_record,policy_id,source_ids,state,local_authority) VALUES($1,$2,$3,$4,$5,$6,'MATERIAL_PENDING',$7)",
        [
          delivery,
          p.id,
          version,
          keyRecord,
          policy,
          encode(sources),
          localAuthority,
        ],
      );
      await c.query(
        "UPDATE hub.protected_creation_challenges SET consumed=true,delivery_id=$1 WHERE id=$2",
        [delivery, challenge],
      );
      await c.query("INSERT INTO hub.protected_archive_origins(id,local_authority,device_id,key_digest) VALUES($1,$2,$3,$4)",
        [delivery,localAuthority,device,sha(dev.public_key)]);
      const chunks = [];
      for (
        let index = 0, remaining = size;
        remaining > 0;
        index++, remaining -= format ? BUNDLE_CHUNK_BYTES : CHUNK_BYTES
      )
        chunks.push({
          index,
          slot: randomUUID(),
          length: Math.min(
            remaining,
            format ? BUNDLE_CHUNK_BYTES : CHUNK_BYTES,
          ),
        });
      await c.query(
        "INSERT INTO hub.protected_write_slots(id,delivery_id,state) SELECT unnest($1::uuid[]),$2,'AVAILABLE'",
        [chunks.map((chunk) => chunk.slot), delivery],
      );
      const template = {
        protocol: format ? "DULI-RA-2" : "DULI-RA-1",
        protection: "PROTECTED",
        realm: this.realm,
        delivery,
        version,
        keyRecord,
        representation: format ?? "pdf",
        chunks,
      };
      await c.query(
        "UPDATE hub.protected_deliveries SET manifest=$1 WHERE id=$2",
        [encode(template), delivery],
      );
      await c.query(
        "UPDATE hub.protected_deliveries SET source_digest=$1 WHERE id=$2",
        [sha(encode(sourceVector)), delivery],
      );
      const first = (
        await c.query(
          "SELECT asset_id,version_id FROM hub.protected_sources WHERE id=$1",
          [sources[0]],
        )
      ).rows[0];
      let stamp = first?.asset_id
        ? (
            await c.query(
              "SELECT hub.protected_source_stamp($1,$2,$3,false) stamp",
              [first.asset_id, first.version_id, p.id],
            )
          ).rows[0].stamp
        : null;
      if (!stamp)
        stamp = (
          await c.query(
            "SELECT hub.protected_reviewed_content_hash($1,$2) hash",
            [sources[0], p.id],
          )
        ).rows[0].hash;
      if (!stamp) throw Error("PROTECTED_COPY_SOURCE_REQUIRED");
      await this.audit(c, p.id, "DELIVERY_INTENT", delivery);
      return {
        ...template,
        expectedSourceHash: String(stamp).split(":")[0],
        expectedPolicy: policy,
      };
    });
  }
  async material(p: Principal, delivery: string) {
    return this.transaction(false, "", async (c) => {
      await this.session(c, p);
      const d = (
        await c.query<Delivery>(
          "SELECT * FROM hub.protected_deliveries WHERE id=$1",
          [id.parse(delivery)],
        )
      ).rows[0];
      if (!d || d.owner_id !== p.id) throw Error("NOT_FOUND");
      await this.checkDeliverySources(c, p, d);
      return d;
    });
  }
  async status(p: Principal, delivery: string) {
    return this.transaction(false, "", async (c) => {
      await this.session(c, p);
      const row = (
        await c.query<Delivery>(
          "SELECT * FROM hub.protected_deliveries WHERE id=$1 AND owner_id=$2",
          [id.parse(delivery), p.id],
        )
      ).rows[0];
      if (!row) throw Error("NOT_FOUND");
      let effective = row.state;
      try {
        await this.checkDeliverySources(c, p, row);
      } catch {
        effective = "LOCKED";
      }
      return {
        delivery: row.id,
        version: row.version_id,
        state: row.state,
        effective,
        policyId: row.policy_id,
        keyEpoch: Number(row.key_epoch),
        sourceIds: row.source_ids,
      };
    });
  }
  async setMaterial(p: Principal, delivery: string, wrapper: WrappedRoot) {
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      const d = (
        await c.query<Delivery>(
          "SELECT * FROM hub.protected_deliveries WHERE id=$1 FOR UPDATE",
          [delivery],
        )
      ).rows[0];
      if (
        !d ||
        d.owner_id !== p.id ||
        d.state !== "KEY_OPERATION_UNKNOWN" ||
        d.root_wrapper
      )
        throw Error("MATERIAL_STATE");
      await c.query(
        "UPDATE hub.protected_deliveries SET root_wrapper=$1,state='CANDIDATE' WHERE id=$2",
        [encode(wrapper), delivery],
      );
      await this.audit(c, p.id, "MATERIAL_CONFIRMED", delivery);
      return { ok: true };
    });
  }
  async claimMaterial(p: Principal, delivery: string) {
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      const d = (
        await c.query<Delivery>(
          "SELECT * FROM hub.protected_deliveries WHERE id=$1 FOR UPDATE",
          [delivery],
        )
      ).rows[0];
      if (
        !d ||
        d.owner_id !== p.id ||
        d.state !== "MATERIAL_PENDING" ||
        d.root_wrapper
      )
        throw Error("KEY_OPERATION_UNKNOWN");
      await this.sources(c, p, d.source_ids);
      await c.query(
        "UPDATE hub.protected_deliveries SET state='KEY_OPERATION_UNKNOWN' WHERE id=$1",
        [delivery],
      );
      await c.query(
        "INSERT INTO hub.protected_budgets(id,generations) VALUES($1,1) ON CONFLICT(id) DO UPDATE SET generations=hub.protected_budgets.generations+1",
        [p.id],
      );
      return d;
    });
  }
  private async assertDeliveryParents(c: PoolClient, p: Principal, delivery: string) {
    const visited = new Set<string>(), stack = new Set<string>();
    const visit = async (id: string): Promise<void> => {
      if (stack.has(id) || stack.size > 32) throw Error("PROTECTED_LINEAGE_INVALID");
      if (visited.has(id)) return;
      if (visited.size + stack.size >= 128) throw Error("PROTECTED_LINEAGE_LIMIT");
      stack.add(id);
      const edges = await c.query(
        "SELECT * FROM hub.protected_delivery_edges WHERE delivery_id=$1 ORDER BY parent_id LIMIT 17", [id]);
      if (edges.rowCount! > 16) throw Error("PROTECTED_LINEAGE_LIMIT");
      for (const edge of edges.rows) {
        const parent = (await c.query<Delivery>(
          "SELECT * FROM hub.protected_deliveries WHERE id=$1 FOR SHARE",[edge.parent_id])).rows[0];
        if (!parent || parent.owner_id !== p.id || parent.state !== "ACTIVE" ||
            parent.version_id !== edge.parent_version || parent.revision !== edge.parent_revision ||
            parent.policy_id !== edge.parent_policy)
          throw Error("PROTECTED_PARENT_DELIVERY_CHANGED");
        if (sha(encode(await this.sources(c,p,parent.source_ids))) !== parent.source_digest)
          throw Error("PROTECTED_SOURCE_REVISION_CHANGED");
        await visit(parent.id);
      }
      stack.delete(id);
      visited.add(id);
    };
    await visit(delivery);
  }
  private async checkDeliverySources(c: PoolClient,p: Principal,d: Delivery) {
    const sources = await this.sources(c,p,d.source_ids);
    if (sha(encode(sources)) !== d.source_digest) throw Error("PROTECTED_SOURCE_REVISION_CHANGED");
    await this.assertDeliveryParents(c,p,d.id);
    return sources;
  }
  private async authorized(
    c: PoolClient,
    p: Principal,
    deviceId: string,
    deliveryId: string,
    purpose: string,
  ) {
    const device = await this.device(c, p, deviceId);
    const d = (
      await c.query<Delivery>(
        "SELECT * FROM hub.protected_deliveries WHERE id=$1 FOR SHARE",
        [deliveryId],
      )
    ).rows[0];
    if (!d || d.owner_id !== p.id || !d.root_wrapper)
      throw Error("PROTECTED_ASSET_UNAVAILABLE");
    if (
      purpose === "WRITE_CANDIDATE"
        ? d.state !== "CANDIDATE"
        : purpose === "HEARTBEAT"
          ? !["CANDIDATE", "REGISTERED", "ACTIVE"].includes(d.state)
          : purpose === "PREVIEW"
            ? !["CANDIDATE", "ACTIVE"].includes(d.state)
            : d.state !== "ACTIVE"
    )
      throw Error("PROTECTED_ASSET_LOCKED");
    const sources = await this.checkDeliverySources(c,p,d);
    let canExport = true;
    // Removing online conditions requires an independently reviewed new source
    // and version. A direct permit on a child cannot override a dependent parent.
    if ((await c.query("SELECT 1 FROM hub.protected_delivery_edges WHERE delivery_id=$1 LIMIT 1",[deliveryId])).rowCount)
      canExport = false;
    for (const source of d.source_ids) {
      const permit = (
        await c.query(
          "SELECT r.permissions FROM hub.protected_sources s JOIN hub.protected_rights_reviews r ON r.id=s.review_receipt WHERE s.id=$1 AND s.rights='independent-reviewed' AND r.state='APPROVED' AND r.beneficiary=$2",
          [source, p.id],
        )
      ).rows[0];
      if (!permit || !(permit.permissions as string[]).includes("export"))
        canExport = false;
    }
    if (d.manifest?.representation === "zip") canExport = false;
    if (purpose === "EXPORT_ORDINARY" && !canExport)
      throw Error("PROTECTED_EXPORT_NOT_LICENSED");
    const epoch = (
      await c.query("SELECT epoch FROM hub.protected_head WHERE singleton")
    ).rows[0].epoch;
    const vector = sha(
      encode([
        p.id,
        p.sessionId,
        p.permissionRevision ?? 1,
        device.id,
        device.revision,
        d.id,
        d.policy_id,
        d.revision,
        d.key_epoch,
        epoch,
        sources,
      ]),
    );
    return { d, device, epoch, vector, canExport };
  }
  async challenge(p: Principal, raw: unknown) {
    const v = requestSchema.parse(raw);
    return this.transaction(true, randomUUID(), async (c) => {
      const [
        delivery,
        device,
        viewer,
        representation,
        index,
        purpose,
        slot,
        recipient,
        nonce,
        seq,
      ] = v;
      recipientKey(recipient);
      const auth = await this.authorized(c, p, device, delivery, purpose);
      const chunk = auth.d.manifest?.chunks[index];
      if (representation !== auth.d.manifest?.representation)
        throw Error("PROTECTED_REPRESENTATION_SCOPE");
      if (!chunk || chunk.slot !== slot) throw Error("PROTECTED_CHUNK_SCOPE");
      if (
        purpose === "WRITE_CANDIDATE" &&
        !(
          await c.query(
            "SELECT id FROM hub.protected_write_slots WHERE id=$1 AND state='AVAILABLE'",
            [slot],
          )
        ).rowCount
      )
        throw Error("PROTECTED_WRITE_SLOT_CONSUMED");
      const challenge = randomUUID(),
        deadline = Date.now() + WINDOW_MS;
      const binding = encode([
        "DULI-RA-RELEASE",
        challenge,
        p.id,
        p.sessionId,
        p.permissionRevision ?? 1,
        device,
        Number(auth.device.revision),
        viewer,
        delivery,
        auth.d.version_id,
        representation,
        index,
        purpose,
        slot,
        sha(recipient),
        recipient,
        nonce,
        seq,
        auth.epoch,
        auth.vector,
        deadline,
        auth.d.policy_id,
        auth.d.manifest_digest ?? "",
        Number(auth.d.key_epoch),
        auth.canExport,
      ]);
      await c.query(
        "INSERT INTO hub.protected_challenges(id,owner_id,device_id,delivery_id,binding,revision_digest,deadline,state) VALUES($1,$2,$3,$4,$5,$6,$7,'ISSUED')",
        [challenge, p.id, device, delivery, binding, auth.vector, deadline],
      );
      return { challenge, binding };
    });
  }
  async inspectRelease(p: Principal, challenge: string, signature: string) {
    return this.transaction(false, "", async (c) => {
      const g = (
        await c.query<Challenge>(
          "SELECT * FROM hub.protected_challenges WHERE id=$1",
          [id.parse(challenge)],
        )
      ).rows[0];
      if (
        !g ||
        g.owner_id !== p.id ||
        g.state !== "ISSUED" ||
        Number(g.deadline) <= Date.now()
      )
        throw Error("PROTECTED_TICKET_REJECTED");
      const binding = JSON.parse(g.binding) as (string | number)[];
      const auth = await this.authorized(
        c,
        p,
        g.device_id,
        g.delivery_id,
        String(binding[12]),
      );
      if (
        auth.vector !== g.revision_digest ||
        !verifyDevice(auth.device.public_key, g.binding, signature)
      )
        throw Error("PROTECTED_TICKET_REJECTED");
      return { grant: g, delivery: auth.d, binding };
    });
  }
  async consume(p: Principal, challenge: string, senderHash: string) {
    await this.transaction(true, randomUUID(), async (c) => {
      const g = (
        await c.query<Challenge>(
          "SELECT * FROM hub.protected_challenges WHERE id=$1 FOR UPDATE",
          [challenge],
        )
      ).rows[0];
      if (
        !g ||
        g.owner_id !== p.id ||
        g.state !== "ISSUED" ||
        Number(g.deadline) <= Date.now()
      )
        throw Error("PROTECTED_REPLAY");
      const binding = JSON.parse(g.binding);
      const auth = await this.authorized(
        c,
        p,
        g.device_id,
        g.delivery_id,
        binding[12],
      );
      if (auth.vector !== g.revision_digest)
        throw Error("PROTECTED_REVISION_CHANGED");
      // Independent witness append is completed by transaction() before returning.
      if (
        binding[12] === "WRITE_CANDIDATE" &&
        !(
          await c.query(
            "UPDATE hub.protected_write_slots SET state='CONSUMED' WHERE id=$1 AND state='AVAILABLE' RETURNING id",
            [binding[13]],
          )
        ).rowCount
      )
        throw Error("PROTECTED_WRITE_SLOT_CONSUMED");
      await c.query(
        "UPDATE hub.protected_challenges SET state='CONSUMED_PENDING',sender_hash=$1 WHERE id=$2",
        [senderHash, challenge],
      );
      await c.query(
        "INSERT INTO hub.protected_budgets(id,releases) VALUES($1,1) ON CONFLICT(id) DO UPDATE SET releases=hub.protected_budgets.releases+1",
        [p.id],
      );
      await this.audit(c, p.id, "TICKET_CONSUMED", challenge);
      return { ok: true };
    });
    return this.transaction(true, randomUUID(), async (c) => {
      const changed = await c.query(
        "UPDATE hub.protected_challenges SET state='CONSUMED' WHERE id=$1 AND owner_id=$2 AND sender_hash=$3 AND state='CONSUMED_PENDING' RETURNING id",
        [challenge, p.id, senderHash],
      );
      if (!changed.rowCount) throw Error("PROTECTED_CONSUMPTION_UNKNOWN");
      return { ok: true };
    });
  }
  async admit(p: Principal, challenge: string, sender: string) {
    return this.transaction(true, randomUUID(), async (c) => {
      const g = (
        await c.query<Challenge>(
          "SELECT * FROM hub.protected_challenges WHERE id=$1 FOR UPDATE",
          [challenge],
        )
      ).rows[0];
      if (
        !g ||
        g.owner_id !== p.id ||
        g.state !== "CONSUMED" ||
        g.sender_hash !== sha(sender) ||
        Number(g.deadline) <= Date.now()
      )
        throw Error("PROTECTED_ADMIT_REJECTED");
      const binding = JSON.parse(g.binding);
      const auth = await this.authorized(
        c,
        p,
        g.device_id,
        g.delivery_id,
        binding[12],
      );
      if (auth.vector !== g.revision_digest)
        throw Error("PROTECTED_REVISION_CHANGED");
      const receipt = randomUUID();
      await c.query(
        "UPDATE hub.protected_challenges SET state='ADMITTED',receipt_id=$1 WHERE id=$2",
        [receipt, challenge],
      );
      if (binding[12] === "WRITE_CANDIDATE")
        await c.query(
          "UPDATE hub.protected_write_slots SET receipt_id=$1 WHERE id=$2",
          [receipt, binding[13]],
        );
      await this.audit(c, p.id, "FINAL_ADMIT", challenge);
      return { receipt, binding: g.binding };
    });
  }
  async registerManifest(
    p: Principal,
    device: string,
    raw: string,
    signature: string,
    preview: string,
    previewSignature: string,
  ) {
    const manifest = manifestSchema.parse(JSON.parse(raw));
    if (encode(manifest) !== raw)
      throw Error("PROTECTED_CANONICAL_MANIFEST_REQUIRED");
    return this.transaction(true, randomUUID(), async (c) => {
      const auth = await this.authorized(
        c,
        p,
        device,
        manifest.delivery,
        "WRITE_CANDIDATE",
      );
      if (!verifyDevice(auth.device.public_key, encode(manifest), signature))
        throw Error("PROTECTED_COMMIT_PROOF");
      const proof = z
        .tuple([
          z.literal("DULI-RA-CREATION-PREVIEW"),
          id,
          z.string().length(64),
          id,
        ])
        .parse(JSON.parse(preview));
      if (
        proof[1] !== manifest.delivery ||
        proof[2] !== sha(raw) ||
        !verifyDevice(auth.device.public_key, preview, previewSignature)
      )
        throw Error("PROTECTED_PREVIEW_RECEIPT_REQUIRED");
      const expected = auth.d.manifest!;
      if (
        manifest.version !== auth.d.version_id ||
        manifest.keyRecord !== auth.d.key_record ||
        manifest.realm !== this.realm ||
        manifest.protocol !== expected.protocol ||
        manifest.representation !== expected.representation ||
        manifest.chunks.length !== expected.chunks.length ||
        manifest.chunks.some(
          (chunk, index) =>
            chunk.index !== index ||
            chunk.slot !== expected.chunks[index].slot ||
            chunk.length !== expected.chunks[index].length,
        )
      )
        throw Error("PROTECTED_MANIFEST_CONFLICT");
      if (
        Number(
          (
            await c.query(
              "SELECT count(*) count FROM hub.protected_write_slots WHERE id=ANY($1::uuid[]) AND delivery_id=$2 AND state='CONSUMED' AND receipt_id IS NOT NULL",
              [manifest.chunks.map((chunk) => chunk.slot), manifest.delivery],
            )
          ).rows[0].count,
        ) !== manifest.chunks.length
      )
        throw Error("PROTECTED_WRITE_RECEIPT_REQUIRED");
      await c.query(
        "UPDATE hub.protected_deliveries SET manifest=$1,manifest_digest=$2,state='REGISTERED' WHERE id=$3",
        [encode(manifest), sha(encode(manifest)), manifest.delivery],
      );
      await this.audit(c, p.id, "MANIFEST_REGISTERED", manifest.delivery);
      return { digest: sha(encode(manifest)) };
    });
  }
  async activate(
    p: Principal,
    device: string,
    delivery: string,
    commit: string,
    signature: string,
  ) {
    return this.transaction(true, randomUUID(), async (c) => {
      const d = (
        await c.query<Delivery>(
          "SELECT * FROM hub.protected_deliveries WHERE id=$1 FOR UPDATE",
          [delivery],
        )
      ).rows[0];
      const dev = await this.device(c, p, device);
      if (
        !d ||
        d.owner_id !== p.id ||
        !["REGISTERED", "ACTIVE"].includes(d.state)
      )
        throw Error("PROTECTED_ACTIVATION_REJECTED");
      await this.checkDeliverySources(c,p,d);
      let origin=(await c.query("SELECT * FROM hub.protected_archive_origins WHERE id=$1",[delivery])).rows[0];
      if(!origin){
        // Upgrade only from a surviving, witnessed creation proof. Never use
        // the identity or local-authority UUID asserted in the activation call.
        const proofs = (await c.query(
          "SELECT c.id,c.binding,c.owner_id,c.device_id,s.public_key FROM hub.protected_creation_challenges c JOIN hub.protected_devices s ON s.id=c.device_id WHERE c.delivery_id=$1 AND c.consumed LIMIT 2",
          [delivery])).rows;
        if(proofs.length===1){
          const proof=proofs[0], fields=JSON.parse(proof.binding);
          if(Array.isArray(fields) && fields[0]==="DULI-RA-CREATE" && fields[1]===proof.id &&
             fields[2]===d.owner_id && proof.owner_id===d.owner_id && fields[4]===proof.device_id &&
             fields[7]===d.local_authority && proof.device_id===dev.id){
            origin=(await c.query("INSERT INTO hub.protected_archive_origins(id,local_authority,device_id,key_digest) VALUES($1,$2,$3,$4) RETURNING *",
              [delivery,d.local_authority,proof.device_id,sha(proof.public_key)])).rows[0];
          }
        }
      }
      // An old REGISTERED row lacking trustworthy enrollment cannot adopt
      // the first caller as its local archive authority.
      const legacyReplay=!origin && d.state==="ACTIVE" && !!d.receipt_id && d.local_commit===commit;
      if(!legacyReplay && (!origin || origin.local_authority!==d.local_authority ||
         origin.device_id!==dev.id || origin.key_digest!==sha(dev.public_key)))
        throw Error("PROTECTED_ARCHIVE_ORIGIN_REQUIRED");
      const fields = z
        .tuple([
          z.literal("DULI-RA-COMMIT"),
          id,
          id,
          z.string().length(64),
          id,
          id,
          id,
        ])
        .parse(JSON.parse(commit));
      if (
        encode(fields) !== commit ||
        fields[1] !== delivery ||
        fields[2] !== d.version_id ||
        fields[3] !== d.manifest_digest ||
        fields[4] !== d.local_authority ||
        !verifyDevice(dev.public_key, commit, signature)
      )
        throw Error("PROTECTED_COMMIT_PROOF");
      if (d.state === "ACTIVE") {
        if (d.local_commit !== commit) throw Error("PROTECTED_COMMIT_CONFLICT");
        return { active: true };
      }
      await c.query(
        "UPDATE hub.protected_deliveries SET state='ACTIVE',receipt_id=$1,local_commit=$2 WHERE id=$3",
        [randomUUID(), commit, delivery],
      );
      await this.audit(c, p.id, "DELIVERY_ACTIVE", delivery);
      return { active: true };
    });
  }
  async revoke(
    p: Principal,
    kind: "source" | "delivery" | "device",
    resource: string,
  ) {
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      id.parse(resource);
      const table =
        kind === "source"
          ? "protected_sources"
          : kind === "device"
            ? "protected_devices"
            : "protected_deliveries";
      const sql =
        kind === "delivery"
          ? "SET state='REVOKED',revision=revision+1"
          : "SET revoked=true,revision=revision+1";
      const changed = await c.query(
        `UPDATE hub.${table} ${sql} WHERE id=$1 AND owner_id=$2 RETURNING id`,
        [resource, p.id],
      );
      if (!changed.rowCount) throw Error("NOT_FOUND");
      await this.audit(c, p.id, "REVOKED_" + kind.toUpperCase(), resource);
      return { revoked: true };
    });
  }
  async observeSessions(owner?: string) {
    if (
      owner &&
      !(
        await this.pool.query(
          "SELECT id FROM hub.protected_sessions WHERE owner_id=$1 LIMIT 1",
          [owner],
        )
      ).rowCount
    )
      return { ok: true };
    return this.transaction(true, randomUUID(), async (c) => {
      const rows = (
        await c.query(
          "SELECT * FROM hub.protected_sessions WHERE ($1::uuid IS NULL OR owner_id=$1)",
          [owner ?? null],
        )
      ).rows;
      for (const row of rows) {
        const valid = (
          await c.query("SELECT hub.protected_session_valid($1,$2,$3) valid", [
            row.owner_id,
            row.id,
            row.revision,
          ])
        ).rows[0].valid;
        if (!valid)
          await c.query(
            "UPDATE hub.protected_sessions SET revoked=true WHERE id=$1",
            [row.id],
          );
      }
      return { ok: true };
    });
  }
  async fenceSession(owner: string, session: string) {
    if (
      !(
        await this.pool.query(
          "SELECT id FROM hub.protected_sessions WHERE owner_id=$1 AND id=$2",
          [owner, session],
        )
      ).rowCount
    )
      return { ok: true };
    return this.transaction(true, randomUUID(), async (c) => {
      await c.query(
        "UPDATE hub.protected_sessions SET revoked=true WHERE id=$1 AND owner_id=$2",
        [session, owner],
      );
      await c.query(
        "UPDATE hub.protected_devices SET revoked=true,revision=revision+1 WHERE session_id=$1 AND owner_id=$2 AND NOT revoked",
        [session, owner],
      );
      return { ok: true };
    });
  }
  async fenceAsset(p: Principal, asset: string) {
    if (
      !(
        await this.pool.query(
          "SELECT id FROM hub.protected_sources WHERE owner_id=$1 AND asset_id=$2 LIMIT 1",
          [p.id, asset],
        )
      ).rowCount
    )
      return { ok: true };
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      await c.query(
        "UPDATE hub.protected_sources SET revoked=true,revision=revision+1 WHERE asset_id=$1 AND owner_id=$2 AND NOT revoked",
        [asset, p.id],
      );
      return { ok: true };
    });
  }
  async observeSources() {
    return this.transaction(true, randomUUID(), async (c) => {
      const rows = (
        await c.query(
          "SELECT * FROM hub.protected_sources WHERE NOT revoked AND rights='restricted'",
        )
      ).rows;
      for (const row of rows) {
        const stamp = (
          await c.query(
            "SELECT hub.protected_source_stamp($1,$2,$3,false) stamp",
            [row.asset_id, row.version_id, row.owner_id],
          )
        ).rows[0].stamp;
        if (stamp !== row.source_stamp)
          await c.query(
            "UPDATE hub.protected_sources SET revoked=true,revision=revision+1 WHERE id=$1",
            [row.id],
          );
      }
      return { ok: true };
    });
  }
  async reviseSource(p: Principal, source: string) {
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      const row = (
        await c.query(
          "UPDATE hub.protected_sources SET revision=revision+1 WHERE id=$1 AND owner_id=$2 AND NOT revoked RETURNING revision",
          [id.parse(source), p.id],
        )
      ).rows[0];
      if (!row) throw Error("NOT_FOUND");
      await this.audit(c, p.id, "SOURCE_REVISION_CHANGED", source);
      return row;
    });
  }
  async replaceWrapper(
    p: Principal,
    delivery: string,
    expected: string,
    wrapper: WrappedRoot,
  ) {
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      const d = (
        await c.query<Delivery>(
          "SELECT * FROM hub.protected_deliveries WHERE id=$1 AND owner_id=$2 FOR UPDATE",
          [delivery, p.id],
        )
      ).rows[0];
      if (!d || !d.root_wrapper || sha(encode(d.root_wrapper)) !== expected)
        throw Error("PROTECTED_WRAPPER_REVISION_CHANGED");
      await this.sources(c, p, d.source_ids);
      await c.query(
        "UPDATE hub.protected_deliveries SET root_wrapper=$1,key_epoch=key_epoch+1 WHERE id=$2",
        [encode(wrapper), delivery],
      );
      await this.audit(c, p.id, "WRAPPER_ROTATED", delivery);
      return { ok: true };
    });
  }
  async proposeIndependent(
    p: Principal,
    source: string,
    beneficiary: string,
    evidence: string,
    permissions: string[],
  ) {
    id.parse(source);
    id.parse(beneficiary);
    id.parse(evidence);
    z.array(z.enum(["view", "retain", "export", "derive"]))
      .min(1)
      .max(4)
      .parse(permissions);
    if (new Set(permissions).size !== permissions.length)
      throw Error("INVALID_RIGHTS_SCOPE");
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      const s = (
        await c.query("SELECT * FROM hub.protected_sources WHERE id=$1", [
          source,
        ])
      ).rows[0];
      if (
        !s ||
        !(
          await c.query(
            "SELECT id FROM hub.protected_reviewers WHERE reviewer_id=$1 AND source_owner=$2 AND NOT revoked",
            [p.id, s.owner_id],
          )
        ).rowCount
      )
        throw Error("PROTECTED_RIGHTS_REVIEWER_REQUIRED");
      const snapshot = {
        firstSession: p.sessionId,
        firstRevision: p.permissionRevision ?? 1,
        deadline: Date.now() + 300000,
        lineage: encode(await this.rightsSnapshot(c, source)),
      };
      const review = randomUUID();
      await c.query(
        "INSERT INTO hub.protected_rights_reviews(id,source_id,beneficiary,evidence_id,first_reviewer,state,permissions,approval_snapshot) VALUES($1,$2,$3,$4,$5,'PROPOSED',$6,$7)",
        [
          review,
          source,
          beneficiary,
          evidence,
          p.id,
          encode(permissions),
          encode(snapshot),
        ],
      );
      await this.audit(c, p.id, "RIGHTS_REVIEW_PROPOSED", review);
      return { review };
    });
  }
  async approveIndependent(p: Principal, reviewId: string) {
    return this.transaction(true, randomUUID(), async (c) => {
      await this.session(c, p);
      const review = (
        await c.query(
          "SELECT * FROM hub.protected_rights_reviews WHERE id=$1 FOR UPDATE",
          [id.parse(reviewId)],
        )
      ).rows[0];
      if (
        !review ||
        review.state !== "PROPOSED" ||
        review.first_reviewer === p.id
      )
        throw Error("PROTECTED_SECOND_REVIEW_REQUIRED");
      const s = (
        await c.query("SELECT * FROM hub.protected_sources WHERE id=$1", [
          review.source_id,
        ])
      ).rows[0];
      const snapshot = review.approval_snapshot;
      if (
        !snapshot ||
        snapshot.deadline <= Date.now() ||
        snapshot.lineage !==
          encode(await this.rightsSnapshot(c, review.source_id))
      )
        throw Error("PROTECTED_REVIEW_SNAPSHOT_EXPIRED");
      await this.session(c, {
        id: review.first_reviewer,
        sessionId: snapshot.firstSession,
        permissionRevision: snapshot.firstRevision,
        email: "",
        displayName: "",
        csrfToken: "",
      });
      if (
        !(
          await c.query(
            "SELECT id FROM hub.protected_reviewers WHERE reviewer_id=$1 AND source_owner=$2 AND NOT revoked",
            [review.first_reviewer, s.owner_id],
          )
        ).rowCount
      )
        throw Error("PROTECTED_FIRST_REVIEWER_REVOKED");
      if (
        !(
          await c.query(
            "SELECT id FROM hub.protected_reviewers WHERE reviewer_id=$1 AND source_owner=$2 AND NOT revoked",
            [p.id, s.owner_id],
          )
        ).rowCount
      )
        throw Error("PROTECTED_RIGHTS_REVIEWER_REQUIRED");
      const source = randomUUID();
      await c.query(
        "INSERT INTO hub.protected_sources(id,owner_id,asset_id,version_id,parent_ids,rights,review_receipt,source_stamp) VALUES($1,$2,$3,$4,$5,'independent-reviewed',$6,$7)",
        [
          source,
          review.beneficiary,
          s.asset_id,
          s.version_id,
          encode([review.source_id]),
          reviewId,
          s.source_stamp,
        ],
      );
      await c.query(
        "UPDATE hub.protected_rights_reviews SET state='APPROVED',second_reviewer=$1,new_source_id=$2 WHERE id=$3",
        [p.id, source, reviewId],
      );
      await this.audit(c, p.id, "RIGHTS_REVIEW_APPROVED", reviewId);
      return { source };
    });
  }
  private async rightsSnapshot(c: PoolClient, source: string) {
    const visited = new Set<string>(),
      active = new Set<string>(),
      result: unknown[] = [];
    const visit = async (key: string, depth: number): Promise<void> => {
      if (active.has(key) || depth > 32 || visited.size >= 128)
        throw Error("PROTECTED_LINEAGE_INVALID");
      if (visited.has(key)) return;
      active.add(key);
      visited.add(key);
      const row = (
        await c.query(
          "SELECT *,hub.protected_source_stamp(asset_id,version_id,owner_id,false) current_stamp FROM hub.protected_sources WHERE id=$1",
          [key],
        )
      ).rows[0];
      if (!row) throw Error("PROTECTED_SOURCE_MISSING");
      result.push(row);
      for (const parent of [...row.parent_ids].sort())
        await visit(parent, depth + 1);
      active.delete(key);
    };
    await visit(source, 0);
    return result;
  }
  /** Explicit trusted maintenance operation. Never called by login, read, or key-release retries. */
  async recoverFromWitness() {
    const c = await this.pool.connect();
    let staged = false;
    try {
      await c.query("BEGIN");
      await c.query("SELECT hub.bus_lock()");
      const local = (
        await c.query(
          "SELECT * FROM hub.protected_head WHERE singleton FOR UPDATE",
        )
      ).rows[0];
      let remote = await this.witness.head();
      if (Number(local.seq) > remote.seq) throw Error("WITNESS_ROLLBACK");
      const pending = (
        await c.query(
          "SELECT * FROM hub.protected_intents WHERE state='PENDING' ORDER BY created_ms",
        )
      ).rows;
      if (pending.length > 1) throw Error("PROTECTED_RECOVERY_FORK");
      if (pending.length) {
        const intent = pending[0];
        if (
          Number(intent.prior_seq) === remote.seq &&
          intent.prior_hash === remote.hash
        )
          remote = await this.witness.append(
            remote,
            intent.id,
            intent.state_snapshot,
          );
        else if (
          Number(intent.prior_seq) + 1 !== remote.seq ||
          intent.state_snapshot !== remote.state
        )
          throw Error("PROTECTED_RECOVERY_FORK");
      }
      if (remote.seq === 0) throw Error("PROTECTED_TRUSTED_HISTORY_REQUIRED");
      const state = JSON.parse(remote.state) as {
        realm: string;
        epoch: string;
        clock: string;
        records: Record<string, Row[]>;
      };
      if (
        state.realm !== this.realm ||
        !state.records ||
        Object.keys(state.records).some(
          (name) => !tables.includes(name as (typeof tables)[number]),
        )
      )
        throw Error("PROTECTED_REALM_MISMATCH");
      for (const table of tables) {
        const rows = ["protected_delivery_edges","protected_archive_origins"].includes(table) && !(table in state.records)
          ? [] : state.records[table];
        if (!Array.isArray(rows)) throw Error("PROTECTED_RECOVERY_INCOMPLETE");
        if(table==="protected_archive_origins"){
          for(const row of rows)
            await c.query("INSERT INTO hub.protected_archive_origins(id,local_authority,device_id,key_digest) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING",
              [row.id,row.local_authority,row.device_id,row.key_digest]);
          const restored=(await c.query("SELECT * FROM hub.protected_archive_origins ORDER BY id")).rows;
          if(encode(restored)!==encode(rows)) throw Error("PROTECTED_ARCHIVE_ORIGIN_RESTORE_CONFLICT");
          continue;
        }
        if (table === "protected_delivery_edges") {
          for (const row of rows) {
            await c.query("INSERT INTO hub.protected_delivery_edges(id,delivery_id,parent_id,parent_version,parent_revision,parent_policy) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING",
              [row.id,row.delivery_id,row.parent_id,row.parent_version,row.parent_revision,row.parent_policy]);
          }
          const restored = (await c.query("SELECT * FROM hub.protected_delivery_edges ORDER BY id")).rows;
          if (encode(restored) !== encode(rows)) throw Error("PROTECTED_LINEAGE_RESTORE_CONFLICT");
          continue;
        }
        if (table === "protected_reviewers") {
          const grants = (
            await c.query("SELECT * FROM hub.protected_reviewers ORDER BY id")
          ).rows;
          if (encode(grants) !== encode(rows))
            throw Error("PROTECTED_RIGHTS_ADMIN_RECOVERY_REQUIRED");
          continue;
        }
        const existing = (await c.query(`SELECT id FROM hub.${table}`)).rows;
        const known = new Set(rows.map((row) => String(row.id)));
        for (const row of existing)
          if (!known.has(String(row.id))) {
            if (
              ![
                "protected_challenges",
                "protected_enrollments",
                "protected_audit",
                "protected_creation_challenges",
              ].includes(table)
            )
              throw Error("PROTECTED_RECOVERY_EXTRA_FACTS");
            await c.query(`DELETE FROM hub.${table} WHERE id=$1`, [row.id]);
          }
        const columns = (
          await c.query(
            "SELECT column_name FROM information_schema.columns WHERE table_schema='hub' AND table_name=$1 ORDER BY ordinal_position",
            [table],
          )
        ).rows.map((row) => String(row.column_name));
        if (columns.some((name) => !/^[a-z_]+$/.test(name)))
          throw Error("PROTECTED_SCHEMA_INVALID");
        for (const row of rows) {
          const values = columns.map((column) => {
            const value = row[column];
            return value !== null && typeof value === "object"
              ? encode(value)
              : value;
          });
          await c.query(
            `INSERT INTO hub.${table}(${columns.join(",")}) VALUES(${columns.map((_, i) => "$" + (i + 1)).join(",")}) ON CONFLICT(id) DO UPDATE SET ${columns
              .filter((name) => name !== "id")
              .map((name) => name + "=excluded." + name)
              .join(",")}`,
            values,
          );
        }
      }
      if (Date.now() < Number(state.clock))
        throw Error("PROTECTED_CLOCK_ROLLBACK");
      const epoch = randomUUID(),
        operation = randomUUID();
      await c.query(
        "UPDATE hub.protected_devices SET revoked=true,revision=revision+1 WHERE NOT revoked",
      );
      await c.query("UPDATE hub.protected_sessions SET revoked=true");
      await c.query(
        "UPDATE hub.protected_head SET seq=$1,hash=$2,epoch=$3,last_ms=$4,frozen=true WHERE singleton",
        [remote.seq, remote.hash, epoch, Date.now()],
      );
      await c.query(
        "UPDATE hub.protected_intents SET state='CONFIRMED',state_snapshot='' WHERE state='PENDING'",
      );
      const retired = await this.snapshot(c);
      await c.query(
        "INSERT INTO hub.protected_intents VALUES($1,$2,$3,$4,'PENDING',$5)",
        [operation, remote.seq, remote.hash, retired, Date.now()],
      );
      await c.query("COMMIT");
      staged = true;
      const confirmed = await this.witness.append(remote, operation, retired);
      await c.query("BEGIN");
      await c.query("SELECT hub.bus_lock()");
      await c.query(
        "SELECT singleton FROM hub.protected_head WHERE singleton FOR UPDATE",
      );
      if ((await this.snapshot(c)) !== retired)
        throw Error("PROTECTED_INTENT_STATE_CHANGED");
      await c.query(
        "UPDATE hub.protected_head SET seq=$1,hash=$2,frozen=false WHERE singleton",
        [confirmed.seq, confirmed.hash],
      );
      await c.query(
        "UPDATE hub.protected_intents SET state='CONFIRMED',state_snapshot='' WHERE id=$1",
        [operation],
      );
      await c.query("COMMIT");
      return { epoch, requiresFreshDevice: true };
    } catch (error) {
      await c.query("ROLLBACK").catch(() => {});
      if (staged) throw Error("PROTECTED_RECOVERY_PENDING");
      throw error;
    } finally {
      c.release();
    }
  }
}
