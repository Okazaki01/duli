import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import type { AccountWebDocuments, AccountWebDomain, AccountWebDomainFactory, AccountWebDomainModule, AccountWebMutation } from '../../../packages/contracts/src/account-web';
import { Database } from './database';
import { fail } from './identity';
import { Notes } from './notes';
import { HttpException } from '@nestjs/common';
import { AccountLearningProfile } from './learning-profile';
import { AccountLearningPlan } from './learning-plan';
import { AccountLearningReading } from './learning-reading';
import { AccountLearningHistory } from './learning-history';
import {readEntityVersions,versionedWebResult}from './entity-versions';
import type{AccountExamPublication,AccountExamState}from '../../../packages/contracts/src/account-exams';
import{accountExamAttemptId}from '../../../packages/contracts/src/exam-identity';

const loadDomain: AccountWebDomainFactory = () =>
  createRequire(__filename)(resolve(__dirname, '../../../learning-domain.cjs')) as AccountWebDomainModule;

const requestSchema = z.strictObject({
  operationId: z.string().uuid().transform(id => id.toLowerCase()),
  path: z.string().min(1).max(256), method: z.string().min(1).max(10),
  body: z.unknown(), baseRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).superRefine((value,context)=>{const body=value.body as {operationId?:unknown}|undefined;if(body&&typeof body.operationId==='string'&&z.string().uuid().safeParse(body.operationId).success&&body.operationId.toLowerCase()!==value.operationId)context.addIssue({code:'custom',message:'操作标识不一致'});});
type Request = z.infer<typeof requestSchema>;
type Receipt = { operationId: string; status: 'APPLIED'; result: unknown }
  | { operationId: string; status: 'REJECTED'; code: string; message: string };

// Object property order may change in transit or in JSONB; array order is significant.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, canonical(record[key])]));
  }
  return value;
}
function requestHash(request: Request) {
  return createHash('sha256').update(JSON.stringify(canonical({ path: request.path, method: request.method,
    body: request.body, baseRevision: request.baseRevision }))).digest('hex');
}

export class AccountWeb {
  private readonly profile: AccountLearningProfile;
  private readonly plan: AccountLearningPlan;
  private readonly reading: AccountLearningReading;
  private readonly history: AccountLearningHistory;
  private readonly domain: AccountWebDomainModule;
  private readonly notes:Notes;
  constructor(private readonly database: Database, factory: AccountWebDomainFactory = loadDomain) {
    this.profile = new AccountLearningProfile(database);
    this.plan = new AccountLearningPlan(database);
    this.reading = new AccountLearningReading(database);
    this.history = new AccountLearningHistory(database);
    this.domain = factory();
    this.notes=new Notes(database);
  }

  // AccountDocument writers take these same locks. Holding all four in a fixed
  // order gives a consistent snapshot even at the database's READ COMMITTED level.
  private async lockDomains(client: PoolClient, owner: string) {
    for (const domain of ['profile', 'plan', 'reading', 'history'] as const)
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,20261109))', ['account-' + domain + ':' + owner]);
  }
  private async documents(client: PoolClient, owner: string): Promise<AccountWebDocuments> {
    return { profile: await this.profile.currentWithin(client, owner), plan: await this.plan.currentWithin(client, owner),
      reading: await this.reading.currentWithin(client, owner), history: await this.history.currentWithin(client, owner),entityVersions:await readEntityVersions(client,owner) };
  }
  async snapshot(owner: string) {
    return this.database.asUser(owner, async client => {
      await this.lockDomains(client, owner);
      return this.domain.accountWebSnapshot(await this.documents(client, owner));
    });
  }
  async preview(owner:string,input:unknown){
    const request=z.strictObject({path:z.string().max(256),body:z.unknown()}).parse(input);
    return this.database.asUser(owner,async client=>{await this.lockDomains(client,owner);return this.domain.accountWebPreview(await this.documents(client,owner),{...request,method:'POST'});});
  }
  normalizeExamAnswers(publication:AccountExamPublication,answers:AccountExamState['document']['answers']){
    try{return this.domain.accountWebNormalizeExamAnswers(publication,answers);}catch(error){if(this.domain.isAccountWebDomainError(error))return undefined;throw error;}
  }
  async materializeExam(client:PoolClient,owner:string,state:AccountExamState){
    const current=await this.history.currentWithin(client,owner),document=this.domain.accountWebMaterializeExam(current,state);
    return this.history.writeWithin(client,owner,{operationId:accountExamAttemptId(state.id,'finalize','history'),expectedRevision:current.revision,kind:'save',document});
  }
  async receipt(owner: string, operationId: string): Promise<Receipt> {
    const id = z.string().uuid().transform(value => value.toLowerCase()).parse(operationId);
    return this.database.asUser(owner, async client => {
      const row = (await client.query('SELECT receipt FROM learning.web_operations WHERE owner_id=$1 AND operation_id=$2', [owner, id])).rows[0];
      if (!row) fail(404, 'OPERATION_NOT_FOUND', '尚未取得这次学习操作的回执。');
      return row.receipt as Receipt;
    });
  }
  async mutate(owner: string, input: unknown): Promise<Receipt> {
    const request = requestSchema.parse(input), digest = requestHash(request);
    return this.database.asUser(owner, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,20261109))', ['account-web-operation:' + owner + ':' + request.operationId]);
      const previous = (await client.query('SELECT request_hash,receipt FROM learning.web_operations WHERE owner_id=$1 AND operation_id=$2', [owner, request.operationId])).rows[0];
      if (previous) {
        if (previous.request_hash !== digest) fail(409, 'IDEMPOTENCY_CONFLICT', '同一操作的请求已变化，请核对原请求。');
        return previous.receipt as Receipt;
      }
      const saveReceipt = async (receipt: Receipt) => {
        await client.query('INSERT INTO learning.web_operations(owner_id,operation_id,request_hash,receipt) VALUES($1,$2,$3,$4)',
          [owner, request.operationId, digest, receipt]);
        return receipt;
      };
      if(request.path==='/notes'||/^\/notes\/[0-9a-fA-F-]{36}$/.test(request.path)){
        let result:unknown;
        try{
          if(request.path==='/notes'&&request.method==='POST'){
            const value=z.strictObject({title:z.string().trim().min(1).max(120),content:z.string().max(20000),subject:z.string().max(30).optional(),operationId:z.string().uuid()}).parse(request.body);
            if(request.baseRevision!==0)throw new HttpException({code:'VERSION_CONFLICT',message:'创建笔记版本不符。'},409);
            const saved=await this.notes.createWithin(client,owner,{title:value.title,body:value.content,operationId:value.operationId});result=this.noteView(saved.item);
          }else if(request.path!=='/notes'&&(request.method==='PUT'||request.method==='DELETE')){
            const id=z.string().uuid().parse(request.path.slice(7));
            if(request.method==='DELETE'){const value=z.strictObject({revision:z.number().int().positive()}).parse(request.body);if(value.revision!==request.baseRevision)throw new HttpException({code:'VERSION_CONFLICT'},409);await this.notes.removeWithin(client,owner,id,value.revision);result={ok:true};}
            else{const value=z.strictObject({title:z.string().trim().min(1).max(120),content:z.string().max(20000),subject:z.string().max(30).optional(),revision:z.number().int().positive()}).parse(request.body);if(value.revision!==request.baseRevision)throw new HttpException({code:'VERSION_CONFLICT'},409);const saved=await this.notes.updateWithin(client,owner,id,{title:value.title,body:value.content,revision:value.revision});result=this.noteView(saved.item);}
          }else return saveReceipt({operationId:request.operationId,status:'REJECTED',code:'ACCOUNT_WEB_PATH_UNSUPPORTED',message:'笔记操作不支持。'});
        }catch(error){if(error instanceof HttpException){const body=error.getResponse()as{code?:string;message?:string};return saveReceipt({operationId:request.operationId,status:'REJECTED',code:body.code??'REQUEST_REJECTED',message:body.message??'笔记已变化，请刷新核对。'});}if(error instanceof z.ZodError)return saveReceipt({operationId:request.operationId,status:'REJECTED',code:'INVALID_INPUT',message:'笔记输入不符合格式。'});throw error;}
        return saveReceipt({operationId:request.operationId,status:'APPLIED',result});
      }
      let domain: AccountWebDomain;
      try { domain = this.domain.accountWebDomainFor(request.path, request.method); }
      catch (error) {
        if (!this.domain.isAccountWebDomainError(error)) throw error;
        return saveReceipt({ operationId: request.operationId, status: 'REJECTED', code: error.code, message: error.message });
      }
      await this.lockDomains(client, owner);
      const docs = await this.documents(client, owner);
      if (docs[domain].revision !== request.baseRevision)
        return saveReceipt({ operationId: request.operationId, status: 'REJECTED', code: 'VERSION_CONFLICT', message: '账号学习数据已有变化，请刷新后重新操作。' });
      if (request.baseRevision === Number.MAX_SAFE_INTEGER)
        return saveReceipt({ operationId: request.operationId, status: 'REJECTED', code: 'REVISION_EXHAUSTED', message: '账号学习数据版本需要维护。' });
      let changed: AccountWebMutation;
      try { changed = this.domain.accountWebMutate(docs, request); }
      catch (error) {
        if (!this.domain.isAccountWebDomainError(error)) throw error;
        return saveReceipt({ operationId: request.operationId, status: 'REJECTED', code: error.code, message: error.message });
      }
      const writer = { profile: this.profile, plan: this.plan, reading: this.reading, history: this.history }[domain];
      // Write and web receipt share one transaction; a failed insert rolls the write back.
      await writer.writeWithin(client, owner, { operationId: request.operationId, expectedRevision: request.baseRevision, kind: 'save', document: changed.document });
      if(changed.relatedPlan)await this.plan.writeWithin(client,owner,{operationId:request.operationId,expectedRevision:docs.plan.revision,kind:'save',document:changed.relatedPlan});
      return saveReceipt({ operationId: request.operationId, status: 'APPLIED', result: versionedWebResult(changed.result,await readEntityVersions(client,owner)) });
    });
  }
  private noteView(item:{id:string;title:string;body:string;revision:number;updatedAt:Date|string}){return{id:item.id,title:item.title,content:item.body,subject:'general',revision:item.revision,updatedAt:typeof item.updatedAt==='string'?item.updatedAt:item.updatedAt.toISOString()};}
}
