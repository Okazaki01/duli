import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Database } from './database';
import { fail } from './identity';
import { accountExamCommandSchema, accountExamStateSchema, accountExamReceiptSchema, type AccountExamState, type AccountExamReceipt } from '../../../packages/contracts/src/account-exams';
import { accountExamAttemptId } from '../../../packages/contracts/src/exam-identity';
import { z } from 'zod';

const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const durations = { accounting: 180, audit: 150, finance: 150, strategy: 120, law: 120, tax: 120, paper1: 210, paper2: 210 };
export class AccountExams {
  constructor(private readonly db: Database, private readonly now: () => Date = () => new Date(),private readonly normalize?:(publication:AccountExamState['document']['publication'],answers:AccountExamState['document']['answers'])=>AccountExamState['document']['answers']|undefined,private readonly materialize?:(client:PoolClient,owner:string,state:AccountExamState)=>Promise<unknown>) {}
  private async lock(client: PoolClient, key: string) { await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,20261110))', [key]); }
  private async read(client: PoolClient, owner: string, id: string) {
    const row = (await client.query('SELECT revision,document FROM learning.account_exams WHERE owner_id=$1 AND exam_id=$2 FOR UPDATE', [owner, id])).rows[0];
    return row ? accountExamStateSchema.parse({ id, revision: Number(row.revision), document: row.document }) : undefined;
  }
  private async save(client: PoolClient, owner: string, state: AccountExamState) {
    if (Buffer.byteLength(JSON.stringify(state)) > 512 * 1024) fail(413, 'EXAM_TOO_LARGE', '答卷超过账号模考保存范围，请缩短答案后重试。');
    if (!Number.isSafeInteger(state.revision)) fail(503, 'REVISION_EXHAUSTED', '账号模考版本需要维护。');
    await client.query('UPDATE learning.account_exams SET revision=$3,document=$4,updated_at=now() WHERE owner_id=$1 AND exam_id=$2', [owner, state.id, state.revision, state.document]);
    return state;
  }
  private async expire(client: PoolClient, owner: string, state: AccountExamState) {
    if (state.document.status !== 'draft' || Date.parse(state.document.publication.deadline) > this.now().valueOf()) return state;
    return this.seal(client, owner, state, state.document.publication.deadline);
  }
  private async seal(client: PoolClient, owner: string, state: AccountExamState, at: string) {
    const publication = state.document.publication;
    const next=await this.save(client, owner, { ...state, revision: state.revision + 1, document: { ...state.document, status: 'submitted', submittedAt: at,
      attemptIds: publication.questions.map(question => accountExamAttemptId(state.id, question.version, question.id)) } });
    await this.materialize?.(client,owner,next);return next;
  }
  async current(owner: string, id: string) {
    return this.db.asUser(owner, async client => {
      await this.lock(client, 'account-exam:' + owner + ':' + id);
      const state = await this.read(client, owner, id);
      if (!state) fail(404, 'NOT_FOUND', '未找到账号模考。');
      return this.expire(client, owner, state);
    });
  }
  async list(owner: string, query: unknown = {}) {
    const {cursor}=z.strictObject({cursor:z.string().max(1000).optional()}).parse(query);
    let after:{owner:string;id:string;created:string}|undefined;
    if(cursor){try{after=z.strictObject({owner:z.string().uuid(),id:z.string().uuid(),created:z.string().datetime()}).parse(JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')));}catch{fail(400,'EXAM_CURSOR_INVALID','模考页码已失效，请刷新。');}if(after!.owner!==owner)fail(400,'EXAM_CURSOR_INVALID','请在当前账号刷新模考列表。');}
    return this.db.asUser(owner, async client => {
      const rows=(await client.query(`SELECT exam_id AS id,revision,document->>'status' AS status,document->'publication'->>'title' AS title,document->'publication'->>'deadline' AS deadline,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created FROM learning.account_exams WHERE owner_id=$1 ${after?'AND (created_at,exam_id)<($2::timestamptz,$3::uuid)':''} ORDER BY created_at DESC,exam_id DESC LIMIT 51`,after?[owner,after.created,after.id]:[owner])).rows;
      const visible=rows.slice(0,50),last=visible.at(-1);
      return {items:visible.map(({created,...row})=>({...row,revision:Number(row.revision)})),nextCursor:rows.length>50?Buffer.from(JSON.stringify({owner,id:last.id,created:last.created})).toString('base64url'):null};
    });
  }
  async receipt(owner: string, operationId: string) {
    return this.db.asUser(owner, async client => {
      const row = (await client.query('SELECT receipt FROM learning.account_exam_operations WHERE owner_id=$1 AND operation_id=$2', [owner, operationId])).rows[0];
      if (!row) fail(404, 'OPERATION_NOT_FOUND', '尚未查到账号模考操作结果。');
      return accountExamReceiptSchema.parse(row.receipt);
    });
  }
  async command(owner: string, input: unknown) {
    const request = accountExamCommandSchema.parse(input), requestHash = hash(request);
    if(Buffer.byteLength(JSON.stringify(request))>480*1024)fail(413,'EXAM_TOO_LARGE','答卷超过账号模考保存范围，请缩短答案后重试。');
    return this.db.asUser(owner, async client => {
      await this.lock(client, 'account-exam-operation:' + owner + ':' + request.operationId);
      const previous = (await client.query('SELECT request_hash,receipt FROM learning.account_exam_operations WHERE owner_id=$1 AND operation_id=$2', [owner, request.operationId])).rows[0];
      if (previous) { if (previous.request_hash !== requestHash) fail(409, 'IDEMPOTENCY_CONFLICT', '原模考操作内容已变化。'); return accountExamReceiptSchema.parse(previous.receipt); }
      const id = request.kind === 'publish' ? request.publication.id : request.examId;
      if (request.kind === 'publish') await this.lock(client, 'account-exam-creation:' + owner + ':' + request.publication.operationId);
      await this.lock(client, 'account-exam:' + owner + ':' + id);
      let state = await this.read(client, owner, id), code: 'NOT_FOUND' | 'VERSION_CONFLICT' | 'EXAM_TERMINAL' | 'CREATION_CONFLICT' | 'EXAM_SOURCE_INVALID' | undefined;
      if (request.kind === 'publish') {
        const p = request.publication;
        const creation = JSON.parse(p.creation.requestJson);
        const valid = createHash('sha256').update(p.creation.requestJson).digest('hex') === p.creation.requestHash && creation.operationId === p.operationId && creation.unit === p.unit && creation.year === p.year && (creation.durationMinutes ?? durations[p.unit]) === p.durationMinutes && p.durationMinutes <= durations[p.unit];
        const normalized=this.normalize?this.normalize(p,p.answers):p.answers;
        if (!valid||!normalized) code = 'EXAM_SOURCE_INVALID';
        else if (state) { if (hash(state.document.publication) !== hash(p)) code = 'CREATION_CONFLICT'; }
        else if ((await client.query('SELECT 1 FROM learning.account_exams WHERE owner_id=$1 AND creation_operation_id=$2', [owner, p.operationId])).rowCount) code = 'CREATION_CONFLICT';
        else {
          state = { id, revision: 1, document: { publication: p, status: 'draft', answers:normalized!, submittedAt: null, attemptIds: [] } };
          await client.query('INSERT INTO learning.account_exams(owner_id,exam_id,creation_operation_id,revision,document) VALUES($1,$2,$3,1,$4)', [owner, id, p.operationId, state.document]);
          state = await this.expire(client, owner, state);
        }
      } else if (!state) code = 'NOT_FOUND';
      else {
        state = await this.expire(client, owner, state);
        if(request.kind==='delete'){
          if(state.revision!==request.expectedRevision)code='VERSION_CONFLICT';
          else if(state.document.status==='draft')code='EXAM_TERMINAL';
          else state=await this.save(client,owner,{...state,revision:state.revision+1,document:{...state.document,status:'deleted',answers:{},attemptIds:[],submittedAt:null,publication:{...state.document.publication,answers:{}}}});
        }
        else if (state.document.status !== 'draft') code = 'EXAM_TERMINAL';
        else if (state.revision !== request.expectedRevision) code = 'VERSION_CONFLICT';
        else if (request.kind === 'save') {
          const known = new Set(state.document.publication.questions.map(question => question.id));
          const normalized=this.normalize?this.normalize(state.document.publication,request.answers):request.answers;
          if (Object.keys(request.answers).some(id => !known.has(id))||!normalized) code = 'EXAM_SOURCE_INVALID';
          else state = await this.save(client, owner, { ...state, revision: state.revision + 1, document: { ...state.document, answers:normalized } });
        } else if (request.kind === 'submit') state = await this.seal(client, owner, state, this.now().toISOString());
        else state = await this.save(client, owner, { ...state, revision: state.revision + 1, document: { ...state.document, status: 'cancelled' } });
      }
      const receipt: AccountExamReceipt = code ? { status: 'REJECTED', operationId: request.operationId, requestHash, code } : { status: 'APPLIED', operationId: request.operationId, requestHash,examId:state!.id,revision:state!.revision,phase:state!.document.status };
      await client.query('INSERT INTO learning.account_exam_operations(owner_id,operation_id,request_hash,receipt) VALUES($1,$2,$3,$4)', [owner, request.operationId, requestHash, receipt]);
      return accountExamReceiptSchema.parse(receipt);
    });
  }
}
