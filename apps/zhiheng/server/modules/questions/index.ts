import { randomUUID } from "node:crypto";
import { attemptSchema, type Attempt } from "../../../shared/contracts.js";
import { getQuestion } from "../catalog/index.js";
import { legacyHistoryAttemptSchema } from '../../../../../packages/contracts/src/learning-history';
import type { Repository } from "../../storage.js";
export function questionService(repo: Repository<Attempt>) {
  return {
    historySnapshot() {
      const included: import('zod').infer<typeof legacyHistoryAttemptSchema>[] = [], excluded: {id:string;reason:string}[] = [];
      const all=repo.all(),ids=new Map<string,number>(),ops=new Map<string,number>();
      for(const item of all){ids.set(item.id,(ids.get(item.id)??0)+1);ops.set(item.idempotencyKey,(ops.get(item.idempotencyKey)??0)+1);}
      for(const item of all){try{
        const value=legacyHistoryAttemptSchema.parse({id:item.id,questionId:item.questionId,choice:item.choice,createdAt:item.createdAt,idempotencyKey:item.idempotencyKey,source:'legacy-unversioned'});
        const keyed=repo.get(item.idempotencyKey),question=getQuestion(item.questionId);
        if(!keyed||keyed.id!==item.id||ids.get(item.id)!==1||ops.get(item.idempotencyKey)!==1||item.correct!==(item.choice===question.correct))throw Error('LEGACY_CONFLICT');
        included.push(value);
      }catch{excluded.push({id:item?.id??'旧演示记录',reason:'旧演示题来源、标识或判分需要核对'});}}
      included.sort((a,b)=>a.id.localeCompare(b.id));return {included,excluded};
    },
    adoptHistory(input:unknown) {
      const items=legacyHistoryAttemptSchema.array().max(100000).parse(input),all=repo.all();
      if(new Set(items.map(item=>item.id)).size!==items.length||new Set(items.map(item=>item.idempotencyKey)).size!==items.length)throw Error('CORE_HISTORY_DUPLICATE');
      for(const item of items){
        getQuestion(item.questionId);const old=repo.get(item.idempotencyKey);
        if(all.some(existing=>existing.id===item.id&&existing.idempotencyKey!==item.idempotencyKey)||old&&(old.id!==item.id||old.questionId!==item.questionId||old.choice!==item.choice||old.createdAt!==item.createdAt))throw Error('CORE_HISTORY_IMMUTABLE_CONFLICT');
      }
      for(const item of items)if(!repo.get(item.idempotencyKey))repo.put(item.idempotencyKey,{id:item.id,questionId:item.questionId,choice:item.choice,createdAt:item.createdAt,idempotencyKey:item.idempotencyKey,correct:item.choice===getQuestion(item.questionId).correct});
    },
    all() {
      return repo.all().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    restore(items: Attempt[]) {
      for (const item of items) {
        const question = getQuestion(item.questionId);
        const previous = repo.get(item.idempotencyKey);
        if (
          previous &&
          (previous.questionId !== item.questionId ||
            previous.choice !== item.choice)
        )
          throw new Error("BACKUP_CONFLICT");
        if (!previous)
          repo.put(item.idempotencyKey, {
            ...item,
            correct: item.choice === question.correct,
          });
      }
    },
    submit(input: unknown) {
      const data = attemptSchema.parse(input),
        q = getQuestion(data.questionId);
      if (q.packVersion !== data.packVersion || q.systemId !== data.systemId)
        throw new Error("EXAM_CONTEXT_MISMATCH");
      const old = repo.get(data.idempotencyKey);
      if (
        old &&
        (old.questionId !== data.questionId || old.choice !== data.choice)
      )
        throw new Error("IDEMPOTENCY_CONFLICT");
      const attempt = old ?? {
        id: randomUUID(),
        questionId: q.id,
        choice: data.choice,
        correct: data.choice === q.correct,
        createdAt: new Date().toISOString(),
        idempotencyKey: data.idempotencyKey,
      };
      if (!old) repo.put(data.idempotencyKey, attempt);
      return {
        attempt,
        correctChoice: q.correct,
        explanation: q.explanation,
        sourceLabel: q.sourceLabel,
      };
    },
  };
}
