import { createHash } from 'node:crypto';
import { z } from 'zod';
import { accountProfileReceiptSchema } from '../../../packages/contracts/src/learning-profile';
import { Database } from './database';
import { fail } from './identity';
import type { PoolClient } from 'pg';
import { updateEntityVersions } from './entity-versions';

type DocumentState<Document> = { revision: number; deleted: boolean; document: Document | null; updatedAt: string | null };
type DocumentWrite<Document> = { operationId: string; expectedRevision: number } & ({ kind: 'save'; document: Document } | { kind: 'delete' });
const tables = {
  profile: { state: 'learning.account_profiles', operations: 'learning.account_profile_operations', label: '档案' },
  plan: { state: 'learning.account_plans', operations: 'learning.account_plan_operations', label: '计划' },
  reading: { state: 'learning.account_reading', operations: 'learning.account_reading_operations', label: '阅读进度' },
  history: { state: 'learning.account_history', operations: 'learning.account_history_operations', label: '学习历史' },
} as const;

/** Table identifiers come only from this trusted map. Request data is parameterized. */
export class AccountDocument<Document> {
  constructor(private readonly database: Database, private readonly domain: keyof typeof tables,
    private readonly schemas: { state: z.ZodType<DocumentState<Document>>; write: z.ZodType<DocumentWrite<Document>> }) {}

  async head(owner: string) {
    const table = tables[this.domain];
    return this.database.asUser(owner, async client => {
      const row = (await client.query(`SELECT revision,deleted FROM ${table.state} WHERE owner_id=$1`, [owner])).rows[0];
      return row ? { revision: Number(row.revision), deleted: row.deleted } : { revision: 0, deleted: false };
    });
  }

  async receipt(owner: string, operationId: string) {
    const table = tables[this.domain];
    return this.database.asUser(owner, async client => {
      const row = (await client.query(`SELECT request_hash,receipt FROM ${table.operations} WHERE owner_id=$1 AND operation_id=$2`, [owner, operationId])).rows[0];
      if (!row) fail(404, 'OPERATION_NOT_FOUND', `尚未取得这次${table.label}请求的回执。`);
      return { receipt: accountProfileReceiptSchema.parse(row.receipt), requestHash: row.request_hash };
    });
  }

  async current(owner: string) {
    return this.database.asUser(owner, client => this.currentWithin(client, owner));
  }
  async currentWithin(client: PoolClient, owner: string) {
    const table = tables[this.domain];
      const row = (await client.query(`SELECT revision,deleted,document,updated_at FROM ${table.state} WHERE owner_id=$1`, [owner])).rows[0];
      return row ? this.schemas.state.parse({ revision: Number(row.revision), deleted: row.deleted, document: row.document, updatedAt: row.updated_at.toISOString() })
        : { revision: 0, deleted: false, document: null, updatedAt: null };
  }

  async write(owner: string, input: unknown) {
    return this.database.asUser(owner, client => this.writeWithin(client, owner, input));
  }
  async writeWithin(client: PoolClient, owner: string, input: unknown) {
    const request = this.schemas.write.parse(input);
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const table = tables[this.domain];
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,20261109))', ['account-' + this.domain + ':' + owner]);
      const previous = (await client.query(`SELECT request_hash,receipt FROM ${table.operations} WHERE owner_id=$1 AND operation_id=$2`, [owner, request.operationId])).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash) fail(409, 'IDEMPOTENCY_CONFLICT', `同一操作的${table.label}或动作已变化，请核对原请求。`);
        return accountProfileReceiptSchema.parse(previous.receipt);
      }
      const current = (await client.query(`SELECT revision,document FROM ${table.state} WHERE owner_id=$1 FOR UPDATE`, [owner])).rows[0];
      const version = current ? Number(current.revision) : 0;
      if (request.expectedRevision !== version) fail(409, 'VERSION_CONFLICT', `账号${table.label}已有变化，请刷新并核对后重新预览。`);
      if (version >= Number.MAX_SAFE_INTEGER) fail(503, 'REVISION_EXHAUSTED', `账号${table.label}版本需要维护。`);
      const deleted = request.kind === 'delete';
      await updateEntityVersions(client,owner,this.domain,version,current?.document??null,deleted?null:request.document);
      const saved = (await client.query(
        `INSERT INTO ${table.state}(owner_id,revision,deleted,document) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted,document=excluded.document,updated_at=now() RETURNING updated_at`,
        [owner, version + 1, deleted, deleted ? null : request.document],
      )).rows[0];
      const receipt = { operationId: request.operationId, revision: version + 1, deleted, updatedAt: saved.updated_at.toISOString() };
      await client.query(`INSERT INTO ${table.operations}(owner_id,operation_id,request_hash,receipt) VALUES($1,$2,$3,$4)`, [owner, request.operationId, requestHash, receipt]);
      return receipt;
  }
}
