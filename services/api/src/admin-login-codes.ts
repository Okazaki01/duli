import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { Database } from './database';

type Clock = { monotonic(): number };
type Active = { id: string; digest: string; deadline: number; confirmed: boolean; settingsRevision: number; roleRevision: number; credentialRevision: number };
type Admin = { id: string; intervalSeconds: number; settingsRevision: number; roleRevision: number; credentialRevision: number; challenge: null | { id: string; expiresAt: string; status: string; consumed: boolean; remainingMs: number; available?: boolean } };
type Status = { generation: string | null; bootId: string; enforced: boolean; now: string; admins: Admin[] };

// Only the HMAC and its non-secret bindings are retained here. The console owns the clear code.
export class AdminLoginCodes {
  readonly bootId = randomUUID();
  private readonly active = new Map<string, Active>();
  private readonly pending = new Map<string, Active>();
  constructor(private readonly db: Database, readonly generation: string | undefined, private readonly key?: Buffer,
    private readonly clock: Clock = { monotonic: () => performance.now() }) {}

  static async fromEnvironment(db: Database, generation?: string) {
    let key: Buffer | undefined;
    if (process.env.DULI_ADMIN_CONTROL_KEY_FILE) {
      try {
        const value = (await readFile(process.env.DULI_ADMIN_CONTROL_KEY_FILE, 'utf8')).trim();
        if (/^[a-fA-F0-9]{64}$/.test(value)) key = Buffer.from(value, 'hex');
      } catch { /* Missing key must leave admin authentication closed. */ }
    }
    return new AdminLoginCodes(db, generation, key);
  }
  hasKey() { return !!this.key; }
  authenticate(value: string) {
    if (!this.key || !/^[a-fA-F0-9]{64}$/.test(value)) return false;
    const { timingSafeEqual } = require('node:crypto') as typeof import('node:crypto');
    return timingSafeEqual(this.key, Buffer.from(value, 'hex'));
  }
  private digest(owner: string, id: string, code: string, item: Pick<Active, 'settingsRevision' | 'roleRevision' | 'credentialRevision'>) {
    if (!this.key || !this.generation) return undefined;
    return createHmac('sha256', this.key).update(JSON.stringify(['duli-admin-login-v1', owner, id, code, this.generation,
      this.bootId, item.settingsRevision, item.roleRevision, item.credentialRevision])).digest('hex');
  }
  private async rawStatus(): Promise<Status> {
    return (await this.db.identity.query('SELECT governance.admin_login_status($1,$2) result', [this.generation ?? null, this.bootId])).rows[0].result;
  }
  async status(): Promise<Status> {
    const status = await this.rawStatus();
    for (const admin of status.admins) {
      if (!admin.challenge) continue;
      const local = this.active.get(admin.id), challenge = admin.challenge;
      if (!local || local.id !== challenge.id || !local.confirmed) {
        challenge.available = false;
        if (challenge.status === 'ACTIVE' || challenge.status === 'RESERVED') challenge.status = 'STALE';
        challenge.remainingMs = 0;
      } else {
        const remaining = Math.max(0, Math.floor(local.deadline - this.clock.monotonic()));
        challenge.remainingMs = Math.min(Number(challenge.remainingMs), remaining);
        if (!remaining || !challenge.remainingMs) challenge.status = 'EXPIRED';
        challenge.available = challenge.status === 'ACTIVE' && challenge.remainingMs > 0;
      }
    }
    return status;
  }
  async issue(input: { ownerId: string; challengeId: string; code: string; expectedSettingsRevision: number }) {
    if (!this.key || !this.generation) throw Error('ADMIN_CONTROL_UNAVAILABLE');
    const status = await this.rawStatus(), admin = status.admins.find(row => row.id === input.ownerId);
    if (!admin) throw Error('ADMIN_NOT_FOUND');
    if (admin.settingsRevision !== input.expectedSettingsRevision) throw Error('ADMIN_VERSION_CONFLICT');
    const proposed = { settingsRevision: admin.settingsRevision, roleRevision: admin.roleRevision, credentialRevision: admin.credentialRevision };
    const digest = this.digest(input.ownerId, input.challengeId, input.code, proposed)!;
    let local = this.active.get(input.ownerId)?.id === input.challengeId ? this.active.get(input.ownerId) : this.pending.get(input.ownerId);
    if (local?.id === input.challengeId) {
      if (local.digest !== digest) throw Error('ADMIN_IDEMPOTENCY_CONFLICT');
    } else {
      local = { id: input.challengeId, digest, ...proposed, confirmed: false,
        deadline: this.clock.monotonic() + admin.intervalSeconds * 1000 };
      this.pending.set(input.ownerId, local);
    }
    const values = [input.ownerId, input.challengeId, digest, this.generation, this.bootId,
      proposed.settingsRevision, proposed.roleRevision, proposed.credentialRevision];
    let result: any;
    try {
      result = (await this.db.identity.query('SELECT governance.admin_login_issue($1,$2,$3,$4,$5,$6,$7,$8) result', values)).rows[0].result;
    } catch (error) {
      // A retry with the identical challenge id reconciles a possibly committed statement.
      try { result = (await this.db.identity.query('SELECT governance.admin_login_issue($1,$2,$3,$4,$5,$6,$7,$8) result', values)).rows[0].result; }
      catch { throw error; }
    }
    if (this.active.get(input.ownerId) !== local && this.pending.get(input.ownerId) !== local) throw Error('ADMIN_CHALLENGE_SUPERSEDED');
    local.deadline = Math.min(local.deadline, this.clock.monotonic() + Math.max(0, Number(result.remainingMs)));
    local.confirmed = true;
    if (this.pending.get(input.ownerId) === local) { this.active.set(input.ownerId, local); this.pending.delete(input.ownerId); }
    result.remainingMs = Math.max(0, Math.min(Number(result.remainingMs), Math.floor(local.deadline - this.clock.monotonic())));
    result.available = !!result.available && result.remainingMs > 0;
    return result;
  }
  async settings(input: { ownerId: string; intervalSeconds: number; expectedSettingsRevision: number; operationId: string }) {
    const values = [input.ownerId, input.intervalSeconds, input.expectedSettingsRevision, input.operationId];
    let result: any;
    try { result = (await this.db.identity.query('SELECT governance.admin_login_settings_set($1,$2,$3,$4) result', values)).rows[0].result; }
    catch (error) {
      try { result = (await this.db.identity.query('SELECT governance.admin_login_settings_set($1,$2,$3,$4) result', values)).rows[0].result; }
      catch { throw error; }
    }
    const active = this.active.get(input.ownerId), pending = this.pending.get(input.ownerId);
    if (active && active.settingsRevision < result.settingsRevision) this.active.delete(input.ownerId);
    if (pending && pending.settingsRevision < result.settingsRevision) this.pending.delete(input.ownerId);
    return result;
  }
  async activate(input: { generation: string; operationId: string }) {
    if (!this.key || !this.generation || input.generation !== this.generation) throw Error('ADMIN_GENERATION_MISMATCH');
    const values = [input.generation, input.operationId];
    try { return (await this.db.identity.query('SELECT governance.admin_login_activate($1,$2) result', values)).rows[0].result; }
    catch (error) {
      try { return (await this.db.identity.query('SELECT governance.admin_login_activate($1,$2) result', values)).rows[0].result; }
      catch { throw error; }
    }
  }
  // The caller owns the transaction. It must commit a rejected result to persist the failure count.
  async preflight(client: PoolClient, owner: string, verifiedHash: string, code: string | undefined, reservation: string) {
    await client.query('SELECT governance.confirm_login_lock()');
    const local = this.active.get(owner);
    const valid = !!this.key && !!local?.confirmed && local.deadline > this.clock.monotonic();
    const candidate = valid && code && /^\d{8}$/.test(code) ? this.digest(owner, local!.id, code, local!) : null;
    const result = (await client.query('SELECT governance.confirm_login($1,$2,$3,$4,$5,$6,$7,$8) result',
      [owner, verifiedHash, this.generation ?? null, this.bootId, local?.id ?? null, reservation, candidate, valid])).rows[0].result;
    return result;
  }
  async finish(client: PoolClient, owner: string, verifiedHash: string, reservation: string, accepted: any) {
    await client.query('SELECT governance.confirm_login_lock()');
    if (accepted.reservationId) {
      const local = this.active.get(owner);
      if (!local?.confirmed) throw Error('LOGIN_STATE_CHANGED');
      if (local.deadline <= this.clock.monotonic()) throw Error('ADMIN_RESERVATION_EXPIRED');
    }
    return (await client.query('SELECT governance.finish_admin_login($1,$2,$3,$4,$5,$6,$7,$8,$9) result',
      [owner, verifiedHash, this.generation ?? null, this.bootId, reservation, accepted.credentialRevision,
        accepted.roleRevision, accepted.roleActive, accepted.enforced])).rows[0].result;
  }
}
