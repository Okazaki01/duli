import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';
import { Database } from './database';
import { fail, hash } from './identity';
import { z } from 'zod';
import { notePageQuerySchema, noteCreationProofSchema } from '../../../packages/contracts/src/note-exchange';
import { noteWriteRequestSchema, noteWriteReceiptSchema, type NoteWriteReceipt } from '../../../packages/contracts/src/note-write';
const projection='id,title,body,revision,updated_at AS "updatedAt"';
export class Notes {
 constructor(private db: Database) {}
 createWithin(client:PoolClient,owner:string,input:{title:string;body:string;operationId:string}){return this.createIn(client,owner,input);}
 updateWithin(client:PoolClient,owner:string,id:string,input:{title:string;body:string;revision:number}){return this.updateIn(client,owner,id,input);}
 removeWithin(client:PoolClient,owner:string,id:string,revision:number){return this.removeIn(client,owner,id,revision);}
 async page(owner: string, query: unknown) {
  const { cursor } = notePageQuerySchema.parse(query);
  let after: { owner: string; id: string; created: string } | undefined;
  if (cursor) {
   try {
    after = z.strictObject({ owner: z.string().uuid(), id: z.string().uuid(), created: z.string().datetime() })
      .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
   } catch { fail(400, 'NOTE_CURSOR_INVALID', '笔记页码已失效，请刷新首页。'); }
   if (after!.owner !== owner) fail(400, 'NOTE_CURSOR_INVALID', '请在当前账号刷新笔记首页。');
  }
  return this.db.asUser(owner, async c => {
   // Preserve PostgreSQL microseconds in the cursor. JS Date truncates them.
   const rows = (await c.query(`SELECT ${projection},to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created
     FROM learning.notes WHERE owner_id=$1 AND deleted_at IS NULL
     ${after ? 'AND (created_at,id)<($2::timestamptz,$3::uuid)' : ''}
     ORDER BY created_at DESC,id DESC LIMIT 21`, after ? [owner, after.created, after.id] : [owner])).rows;
   const visible = rows.slice(0, 20), last = visible.at(-1);
   return { items: visible.map(({ created, ...item }) => item), nextCursor: rows.length > 20
     ? Buffer.from(JSON.stringify({ owner, id: last.id, created: last.created })).toString('base64url') : null };
  });
 }
 async creationProof(owner: string, operationId: string) {
  return this.db.asUser(owner, async c => {
   const row = (await c.query(`SELECT id,request_hash,revision,deleted_at,updated_at FROM learning.notes WHERE owner_id=$1 AND operation_id=$2`, [owner, operationId])).rows[0];
   if (!row) fail(404, 'OPERATION_NOT_FOUND', '尚未观察到这次笔记创建提交，请保留原请求。');
   return noteCreationProofSchema.parse({ operationId, requestHash: row.request_hash, noteId: row.id,
     currentRevision: row.revision, deleted: Boolean(row.deleted_at), updatedAt: row.updated_at.toISOString() });
  });
 }
 async list(owner:string) { return this.db.asUser(owner,async c=>({items:(await c.query(`SELECT ${projection} FROM learning.notes WHERE deleted_at IS NULL ORDER BY updated_at DESC,id LIMIT 100`)).rows})); }
 async get(owner:string,id:string) {return this.db.asUser(owner,async c=>{const r=await c.query(`SELECT ${projection} FROM learning.notes WHERE id=$1 AND deleted_at IS NULL`,[id]);if(!r.rows[0])fail(404,'NOT_FOUND','未找到笔记。');return {item:r.rows[0]};});}
 private async event(c:PoolClient,owner:string,id:string,revision:number,type:string) {await c.query('INSERT INTO infrastructure.outbox(id,owner_id,event_type,aggregate_id,revision) VALUES($1,$2,$3,$4,$5)',[randomUUID(),owner,type,id,revision]);}
 async create(owner:string,input:{title:string;body:string;operationId:string}) {
  return this.db.asUser(owner,c=>this.createIn(c,owner,input));
 }
 private async createIn(c:PoolClient,owner:string,input:{title:string;body:string;operationId:string}) {
   await this.operationLock(c,owner,input.operationId);
   const digest=hash(JSON.stringify({title:input.title,body:input.body}));
   const r=await c.query(`INSERT INTO learning.notes(id,owner_id,title,body,operation_id,request_hash) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(owner_id,operation_id) DO NOTHING RETURNING ${projection}`,[randomUUID(),owner,input.title,input.body,input.operationId,digest]);
   if(r.rows[0]) {await this.event(c,owner,r.rows[0].id,1,'NoteCreated.v1');return {item:r.rows[0]};}
   const old=await c.query(`SELECT ${projection},request_hash,deleted_at FROM learning.notes WHERE operation_id=$1`,[input.operationId]);
   if(old.rows[0]?.request_hash!==digest || old.rows[0]?.deleted_at) fail(409,'IDEMPOTENCY_CONFLICT','重复操作与原请求不同，请重新发起。');
   const {request_hash,deleted_at,...item}=old.rows[0]; return {item};
 }
 async update(owner:string,id:string,input:{title:string;body:string;revision:number}) {
  return this.db.asUser(owner,c=>this.updateIn(c,owner,id,input));
 }
 private async updateIn(c:PoolClient,owner:string,id:string,input:{title:string;body:string;revision:number}) {
   const r=await c.query(`UPDATE learning.notes SET title=$1,body=$2,revision=revision+1,updated_at=now() WHERE id=$3 AND revision=$4 AND deleted_at IS NULL RETURNING ${projection}`,[input.title,input.body,id,input.revision]);
   if(!r.rows[0]) {const exists=await c.query('SELECT id FROM learning.notes WHERE id=$1 AND deleted_at IS NULL',[id]);if(!exists.rowCount)fail(404,'NOT_FOUND','未找到笔记。');fail(409,'VERSION_CONFLICT','笔记已在另一端更新，请保留草稿并刷新。');}
   await this.event(c,owner,id,r.rows[0].revision,'NoteRevised.v1');return {item:r.rows[0]};
 }
 async remove(owner:string,id:string,revision:number) {
  await this.db.asUser(owner,c=>this.removeIn(c,owner,id,revision));
 }
 private async removeIn(c:PoolClient,owner:string,id:string,revision:number) {
   const r=await c.query('UPDATE learning.notes SET deleted_at=now(),updated_at=now(),revision=revision+1 WHERE id=$1 AND revision=$2 AND deleted_at IS NULL RETURNING revision',[id,revision]);
   if(!r.rowCount) {const exists=await c.query('SELECT id FROM learning.notes WHERE id=$1 AND deleted_at IS NULL',[id]);if(!exists.rowCount)fail(404,'NOT_FOUND','未找到笔记。');fail(409,'VERSION_CONFLICT','笔记版本已变化，请刷新后删除。');}
   await this.event(c,owner,id,r.rows[0].revision,'NoteDeleted.v1');
   return r.rows[0].revision as number;
 }
 private async operationLock(c:PoolClient,owner:string,operationId:string) {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,20261109))',['note-write:'+owner+':'+operationId]);
 }
 async writeReceipt(owner:string,operationId:string) {
  return this.db.asUser(owner,async c=>{
   const row=(await c.query('SELECT receipt FROM learning.note_write_operations WHERE owner_id=$1 AND operation_id=$2',[owner,operationId])).rows[0];
   if(!row)fail(404,'OPERATION_NOT_FOUND','尚未观察到这次笔记操作的结果，请保留原请求。');
   return noteWriteReceiptSchema.parse(row.receipt);
  });
 }
 async write(owner:string,input:unknown) {
  const request=noteWriteRequestSchema.parse(input),requestHash=hash(JSON.stringify(request));
  return this.db.asUser(owner,async c=>{
   await this.operationLock(c,owner,request.operationId);
   const previous=(await c.query('SELECT request_hash,receipt FROM learning.note_write_operations WHERE owner_id=$1 AND operation_id=$2',[owner,request.operationId])).rows[0];
   if(previous){
    if(previous.request_hash!==requestHash)fail(409,'IDEMPOTENCY_CONFLICT','同一操作编号的笔记请求已变化，请核对原请求。');
    return noteWriteReceiptSchema.parse(previous.receipt);
   }
   const common={operationId:request.operationId,requestHash,kind:request.kind,at:new Date().toISOString()};
   let receipt:NoteWriteReceipt;
   if(request.kind==='create'){
    const reserved=(await c.query('SELECT id FROM learning.notes WHERE owner_id=$1 AND operation_id=$2',[owner,request.operationId])).rowCount;
    if(reserved)receipt={...common,status:'REJECTED',code:'OPERATION_ID_RESERVED'};
    else{
     const {item}=await this.createIn(c,owner,request);
     receipt={...common,status:'APPLIED',noteId:item.id,revision:item.revision,deleted:false};
    }
   }else{
    const current=(await c.query('SELECT revision,deleted_at FROM learning.notes WHERE id=$1 FOR UPDATE',[request.noteId])).rows[0];
    if(!current||current.deleted_at)receipt={...common,status:'REJECTED',code:'NOT_FOUND'};
    else if(current.revision!==request.expectedRevision)receipt={...common,status:'REJECTED',code:'VERSION_CONFLICT'};
    else if(current.revision===2147483647)receipt={...common,status:'REJECTED',code:'REVISION_EXHAUSTED'};
    else if(request.kind==='update'){
     const {item}=await this.updateIn(c,owner,request.noteId,{title:request.title,body:request.body,revision:request.expectedRevision});
     receipt={...common,status:'APPLIED',noteId:item.id,revision:item.revision,deleted:false};
    }else{
     const revision=await this.removeIn(c,owner,request.noteId,request.expectedRevision);
     receipt={...common,status:'APPLIED',noteId:request.noteId,revision,deleted:true};
    }
   }
   await c.query('INSERT INTO learning.note_write_operations(owner_id,operation_id,request_hash,receipt) VALUES($1,$2,$3,$4)',[owner,request.operationId,requestHash,receipt]);
   return noteWriteReceiptSchema.parse(receipt);
  });
 }
}
