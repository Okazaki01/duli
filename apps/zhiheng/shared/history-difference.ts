import type { AccountHistoryDocument } from '../../../packages/contracts/src/learning-history';
import type { CloudDocumentOverview, CloudDocumentPreview } from './cloud-document';
export type HistoryMetadata = { questions: { id: string; version: string; sha256: string; title: string }[]; excluded: { id: string; reason: string }[]; activeExams: { id: string; title: string; deadline: string }[];legacyNotice?:string };
export type HistoryOverview = CloudDocumentOverview<AccountHistoryDocument> & { metadata: HistoryMetadata };
export type HistoryPreview = Omit<CloudDocumentPreview<AccountHistoryDocument>, 'metadata'> & { metadata: HistoryMetadata };
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
export function historyDifference(local: AccountHistoryDocument | null, cloud: AccountHistoryDocument, metadata: HistoryMetadata) {
  const conflicts: string[] = [], changes: { kind: string; id: string; fields: string[] }[] = [];
  if (local && (local.contentVersion !== cloud.contentVersion || local.gradingVersion !== cloud.gradingVersion)) conflicts.push('内容版本或评分规则不一致');
  const known = new Map(metadata.questions.map(question => [question.version + '/' + question.id, question.sha256]));
  const compatibleQuestion = (question: AccountHistoryDocument['attempts'][number]['question']) => known.get(question.version + '/' + question.id) === question.sha256;
  for (const item of [...cloud.attempts, ...cloud.drafts]) if (!compatibleQuestion(item.question)) conflicts.push(item.id);
  for (const exam of cloud.exams) if (exam.questions.some(question => !compatibleQuestion(question)) || metadata.activeExams.some(active => active.id === exam.id)) conflicts.push(exam.id);
  const previous = new Map(local?.attempts.map(item => [item.id, item]) ?? []);
  for (const item of cloud.attempts) {
    const old = previous.get(item.id);
    if (old && (!same(old.question, item.question) || !same(old.answers, item.answers) || old.submittedAt !== item.submittedAt || old.operationId !== item.operationId)) conflicts.push(item.id);
    const fields: string[] = [];
    if (!old) fields.push('新增作答');
    else { if (!same(old.selfAssessment, item.selfAssessment)) fields.push(item.selfAssessment ? '采用云端自评' : '清除本机自评'); if (!same(old.review, item.review)) fields.push('采用云端复习安排'); }
    if (fields.length) changes.push({ kind: '作答', id: item.id, fields });
  }
  const localDrafts = new Map(local?.drafts.map(item => [item.id, item]) ?? []);
  const localExams = new Map(local?.exams.map(item => [item.id, item]) ?? []);
  for (const item of cloud.drafts) if (!same(localDrafts.get(item.id), item)) changes.push({ kind: '草稿', id: item.id, fields: ['采用云端答案草稿'] });
  for (const item of cloud.exams) if (!same(localExams.get(item.id), item)) changes.push({ kind: '答卷', id: item.id, fields: ['采用云端已交卷状态'] });
  const oldLegacy=new Map(local?.legacyAttempts.map(item=>[item.id,item])??[]),oldLegacyOps=new Map(local?.legacyAttempts.map(item=>[item.idempotencyKey,item.id])??[]);
  for(const item of cloud.legacyAttempts){if(oldLegacy.has(item.id)&&!same(oldLegacy.get(item.id),item)||oldLegacyOps.has(item.idempotencyKey)&&oldLegacyOps.get(item.idempotencyKey)!==item.id)conflicts.push(item.id);if(!oldLegacy.has(item.id))changes.push({kind:'旧演示作答',id:item.id,fields:['按当前演示题映射核对选择']});}
  const incoming = new Set([...cloud.attempts, ...cloud.drafts, ...cloud.exams, ...cloud.operations].map(item => item.id));
  for (const item of metadata.excluded) if (incoming.has(item.id)) conflicts.push(item.id);
  return { conflicts: [...new Set(conflicts)], changes };
}
