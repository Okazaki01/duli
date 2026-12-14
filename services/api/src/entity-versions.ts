import type { PoolClient } from 'pg';
import { fail } from './identity';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
function units(domain: string, document: any) {
  const result = new Map<string, unknown>();
  if (!document) return result;
  if (domain === 'history') {
    for (const attempt of document.attempts) {
      result.set('assessment:' + attempt.id, [attempt.question, attempt.selfAssessment ?? null]);
      result.set('review:' + attempt.id, [attempt.question, attempt.review]);
    }
    for (const draft of document.drafts) result.set('draft:' + draft.id, draft);
    for (const exam of document.exams) result.set('exam:' + exam.id, exam);
  }
  if (domain === 'reading') for (const record of document.records) result.set('reading:' + record.id, record);
  return result;
}
export async function updateEntityVersions(client: PoolClient, owner: string, domain: string, previousRevision: number, before: unknown, after: unknown) {
  if (domain !== 'history' && domain !== 'reading') return;
  const old = units(domain, before), next = units(domain, after);
  const saved = new Map<string, number>((await client.query('SELECT entity_key,revision FROM learning.web_entity_versions WHERE owner_id=$1 AND domain=$2', [owner, domain])).rows.map(row => [row.entity_key, Number(row.revision)]));
  for (const key of new Set([...old.keys(), ...next.keys()])) {
    const previous = saved.get(key) ?? previousRevision;
    const changed = JSON.stringify(canonical(old.get(key))) !== JSON.stringify(canonical(next.get(key)));
    const revision = previous + (changed ? 1 : 0);
    if (!Number.isSafeInteger(revision)) fail(503, 'REVISION_EXHAUSTED', '学习记录版本需要维护。');
    if (!saved.has(key) || changed) await client.query('INSERT INTO learning.web_entity_versions(owner_id,domain,entity_key,revision) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,domain,entity_key) DO UPDATE SET revision=excluded.revision', [owner, domain, key, revision]);
  }
}
export async function readEntityVersions(client: PoolClient, owner: string) {
  const result: { history: Record<string, number>; reading: Record<string, number> } = { history: {}, reading: {} };
  for (const row of (await client.query('SELECT domain,entity_key,revision FROM learning.web_entity_versions WHERE owner_id=$1', [owner])).rows) {
    if (row.domain === 'history' || row.domain === 'reading') result[row.domain as keyof typeof result][row.entity_key] = Number(row.revision);
  }
  return result;
}
export function versionedWebResult(value: unknown, tokens: { history: Record<string, number>; reading: Record<string, number> }): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const result = value as Record<string, any>;
  if (typeof result.id === 'string' && result.question && Array.isArray(result.grades)) {
    const assessment = tokens.history['assessment:' + result.id] ?? result.assessmentRevision ?? 0;
    return { ...result, assessmentRevision: assessment, reviewRevision: tokens.history['review:' + result.id] ?? result.reviewRevision ?? 0,
      ...(result.selfAssessment ? { selfAssessment: { ...result.selfAssessment, revision: assessment } } : {}) };
  }
  if (typeof result.id === 'string' && result.questionId && result.version && result.answers) return { ...result, revision: tokens.history['draft:' + result.id] ?? result.revision };
  if (typeof result.id === 'string' && result.bookId && result.sha256 && typeof result.completed === 'boolean') return { ...result, revision: tokens.reading['reading:' + result.id] ?? result.revision };
  if (typeof result.id === 'string' && Array.isArray(result.questions) && Array.isArray(result.attemptIds)) return { ...result, revision: tokens.history['exam:' + result.id] ?? result.revision };
  return { ...result, ...(result.attempt ? { attempt: versionedWebResult(result.attempt, tokens) } : {}), ...(result.exam ? { exam: versionedWebResult(result.exam, tokens) } : {}) };
}
