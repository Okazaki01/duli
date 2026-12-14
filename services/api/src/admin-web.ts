import { z } from 'zod';
import type { Database } from './database';
import type { Identity } from './identity';

const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const adminWebClaim = z.object({
  ownerId: z.uuid(), roleRevision: revision, credentialRevision: revision, bootId: z.uuid(),
}).strict();
export const adminWebLogin = z.object({
  loginName: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{2,39}$/),
  password: z.string().min(1).max(128),
}).strict();
export const adminWebAccounts = z.object({ offset: z.number().int().min(0).max(1_000_000) }).strict();
export const adminWebAccess = z.discriminatedUnion('operation', [
  z.object({ actor: adminWebClaim, operation: z.literal('disconnect') }).strict(),
  z.object({ actor: adminWebClaim, operation: z.literal('maintenance'), enabled: z.boolean() }).strict(),
]);
type Claim = z.infer<typeof adminWebClaim>;

export class AdminWeb {
  constructor(private readonly db: Database, private readonly identity: Identity, private readonly bootId: string) {}

  private async subject(ownerId: string, verifiedHash: string | null): Promise<Claim | undefined> {
    const { rows: [row] } = await this.db.identity.query(
      'SELECT role_revision, credential_revision FROM governance.web_admin_subject($1,$2)', [ownerId, verifiedHash]);
    if (row) return { ownerId, roleRevision: Number(row.role_revision),
      credentialRevision: Number(row.credential_revision), bootId: this.bootId };
  }

  async signIn(input: z.infer<typeof adminWebLogin>) {
    const { rows: [row] } = await this.db.identity.query(
      'SELECT owner_id FROM identity.login_names WHERE login_name=$1', [input.loginName]);
    const verifiedHash = await this.identity.verifyOwnPassword(row?.owner_id ?? '00000000-0000-0000-0000-000000000000', input.password);
    return row && verifiedHash ? this.subject(row.owner_id, verifiedHash) : undefined;
  }

  async authorized(actor: Claim) {
    if (actor.bootId !== this.bootId) return false;
    const current = await this.subject(actor.ownerId, null);
    return current?.roleRevision === actor.roleRevision && current.credentialRevision === actor.credentialRevision;
  }

  async accounts(offset: number) {
    const pageSize = 40;
    const result = await this.db.identity.query(
      `WITH page AS (
        SELECT id,email,display_name,created_at FROM identity.users
        ORDER BY created_at DESC,id DESC LIMIT $1 OFFSET $2
      )
      SELECT p.display_name AS "displayName", p.email, n.login_name AS "loginName",
        p.created_at AS "createdAt",
        (SELECT count(*)::integer FROM identity.sessions s
         WHERE s.owner_id=p.id AND s.revoked_at IS NULL AND s.expires_at>now()) AS "activeSessions"
      FROM page p LEFT JOIN identity.login_names n ON n.owner_id=p.id
      ORDER BY p.created_at DESC,p.id DESC`, [pageSize + 1, offset]);
    const { rows: [access] } = await this.db.identity.query('SELECT maintenance FROM identity.client_access WHERE singleton');
    return { accounts: result.rows.slice(0, pageSize), maintenance: access.maintenance,
      nextOffset: result.rows.length > pageSize ? offset + pageSize : null };
  }

  async access(input: z.infer<typeof adminWebAccess>) {
    const { actor, operation } = input;
    if (actor.bootId !== this.bootId) return undefined;
    const enabled = operation === 'maintenance' ? input.enabled : null;
    try {
      return (await this.db.identity.query('SELECT * FROM governance.web_admin_client_access($1,$2,$3,$4,$5)',
        [actor.ownerId, actor.roleRevision, actor.credentialRevision, operation, enabled])).rows[0];
    } catch (error) {
      if ((error as { code?: string }).code !== '42501') throw error;
    }
  }
}
