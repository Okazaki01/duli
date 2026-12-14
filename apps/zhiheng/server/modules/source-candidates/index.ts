import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import type { createStore } from '../../storage';
import { seal, unseal } from '../model-gateway/security';
import { fingerprint } from '../harness/protocol';
import type { codeWorkspaceService } from '../code-workspace';
import type { FeedbackProposal } from '../../../shared/feedback';
import {
  sourceCandidateInputSchema,
  type SourceCandidate, type SourceCandidateBinding, type SourceCandidateState,
} from '../../../shared/source-candidates';

type Store = ReturnType<typeof createStore>;
type CodeService = ReturnType<typeof codeWorkspaceService>;
type Receipt = { id: string; kind: 'submit' | 'adopt' | 'verify'; hash: string; candidateId: string };
const uuid = z.string().uuid();
const adoptSchema = z.strictObject({
  operationId: uuid,
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledge: z.literal(true),
});

export const sourceCandidateMessages: Record<string, string> = {
  SOURCE_CANDIDATE_INPUT: '源码候选格式、文件范围或测试清单无效。',
  SOURCE_CANDIDATE_NOT_FOUND: '找不到这份源码候选。',
  SOURCE_CANDIDATE_CHANGED: '候选、源码版本或授权范围已变化，请重新核对。',
  SOURCE_CANDIDATE_CONFLICT: '该操作编号已用于不同请求。',
  SOURCE_CANDIDATE_LIMIT: '这份授权已收到三份候选，请核对已有记录。',
  SOURCE_CANDIDATE_ADOPTED: '这份候选已采用，请查看关联的原合同。',
  SOURCE_CANDIDATE_TOO_LARGE: '候选文本超过传输上限，请减少修改范围。',
  SOURCE_CANDIDATE_VERIFICATION: '请核对候选关联的运行。通过验证需要已停止且固定命令完成的执行记录。',
};

export function sourceCandidateService(store: Store, key: Buffer, ports: {
  code: CodeService;
  validateBinding: (binding: SourceCandidateBinding) => void;
  authorize: () => void;
  feedback?: { proposal: (id: string) => FeedbackProposal; verify: (id: string, input: unknown) => FeedbackProposal };
  now?: () => number;
}) {
  const rows = store.scope<{ id: string; encrypted: string }>('p65d.private.candidates');
  const operations = store.scope<Receipt>('p65d.private.operations');
  const now = ports.now ?? Date.now;
  const decode = (row: { id: string; encrypted: string }): SourceCandidate =>
    JSON.parse(unseal(row.encrypted, key, 'source-candidate:' + row.id));
  const all = () => rows.all().map(decode);
  const put = (candidate: SourceCandidate) => rows.put(candidate.id, {
    id: candidate.id,
    encrypted: seal(JSON.stringify(candidate), key, 'source-candidate:' + candidate.id),
  });

  function get(id: string) {
    const row = rows.get(uuid.parse(id));
    if (!row) throw Error('SOURCE_CANDIDATE_NOT_FOUND');
    return decode(row);
  }

  function prior(id: string, kind: Receipt['kind'], input: unknown) {
    const hash = fingerprint(input);
    const old = operations.get(id);
    if (old && (old.kind !== kind || old.hash !== hash)) throw Error('SOURCE_CANDIDATE_CONFLICT');
    return { hash, old };
  }

  function submit(binding: SourceCandidateBinding, raw: unknown, finalAuthority: () => void) {
    const parsed = sourceCandidateInputSchema.safeParse(raw);
    if (!parsed.success) throw Error('SOURCE_CANDIDATE_INPUT');
    const input = parsed.data;
    if (Buffer.byteLength(JSON.stringify(input)) > 2 * 1024 * 1024) throw Error('SOURCE_CANDIDATE_TOO_LARGE');
    return store.transaction(() => {
      finalAuthority();
      ports.validateBinding(binding);
      if (input.snapshotHash !== binding.documentHash) throw Error('SOURCE_CANDIDATE_CHANGED');
      const { hash, old } = prior(input.operationId, 'submit', { binding, input });
      if (old) return get(old.candidateId);
      if (all().filter(candidate => candidate.binding.grantId === binding.grantId).length >= 3)
        throw Error('SOURCE_CANDIDATE_LIMIT');

      const snapshot = ports.code.captureSource(binding.scope);
      const changes = input.changes.map(change => {
        const before = snapshot.files.find(file => file.path === change.path);
        const bytes = Buffer.from(change.content, 'utf8');
        if (!before || bytes.length > 256 * 1024 || bytes.toString('utf8') !== change.content)
          throw Error('SOURCE_CANDIDATE_INPUT');
        return {
          path: change.path, beforeHash: before.sha256, afterHash: fingerprintBytes(bytes),
          beforeText: before.content, afterText: change.content,
        };
      });
      if (!changes.some(change => change.beforeHash !== change.afterHash)) throw Error('SOURCE_CANDIDATE_INPUT');
      if (input.testFiles.some(path => !snapshot.files.some(file => file.path === path) ||
        !/[.](?:test|spec)[.](?:ts|mts|js|mjs)$/.test(path))) throw Error('SOURCE_CANDIDATE_INPUT');
      const workspace = ports.code.detail(snapshot.workspaceId).workspace;
      const afterBytes = workspace.files.reduce((sum, file) => sum + file.bytes, 0) + changes.reduce((sum, change) =>
        sum + Buffer.byteLength(change.afterText) - Buffer.byteLength(change.beforeText), 0);
      if (afterBytes > 1024 * 1024) throw Error('SOURCE_CANDIDATE_INPUT');
      const content = { title: input.title, explanation: input.explanation, risks: input.risks, changes, testFiles: [...input.testFiles].sort() };
      const candidate: SourceCandidate = {
        id: randomUUID(), binding, proposalId: snapshot.proposalId, ...content,
        contentHash: fingerprint({ binding, content }), createdAt: new Date(now()).toISOString(),
      };
      put(candidate);
      operations.put(input.operationId, { id: input.operationId, kind: 'submit', hash, candidateId: candidate.id });
      return candidate;
    });
  }

  async function adopt(id: string, raw: unknown) {
    ports.authorize();
    const parsed = adoptSchema.safeParse(raw);
    if (!parsed.success) throw Error('SOURCE_CANDIDATE_INPUT');
    const input = parsed.data;
    const request = { id, input };
    const { hash, old } = prior(input.operationId, 'adopt', request);
    const candidate = get(id);
    if (old) {
      if (old.candidateId !== id || !candidate.adoptedContractId) throw Error('SOURCE_CANDIDATE_CHANGED');
      return { candidate, contract: ports.code.contract(candidate.adoptedContractId) };
    }
    if (candidate.contentHash !== input.contentHash) throw Error('SOURCE_CANDIDATE_CHANGED');
    if (candidate.adoptedContractId) throw Error('SOURCE_CANDIDATE_ADOPTED');
    ports.validateBinding(candidate.binding);
    const contract = await ports.code.preview(candidate.binding.scope.workspaceId, {
      operationId: input.operationId,
      revision: candidate.binding.scope.revision,
      changes: candidate.changes.map(change => ({ path: change.path, content: change.afterText })),
      testFiles: candidate.testFiles,
    }, contract => {
      // This callback shares code.preview's SQLite transaction, including its replay branch.
      ports.authorize();
      const fresh = get(id);
      const replay = prior(input.operationId, 'adopt', request).old;
      if (replay && fresh.adoptedContractId === contract.id) return;
      ports.validateBinding(fresh.binding);
      if (fresh.contentHash !== input.contentHash || fresh.adoptedContractId || contract.status !== 'preview' ||
        contract.workspaceId !== fresh.binding.scope.workspaceId ||
        contract.workspaceRevision !== fresh.binding.scope.revision ||
        contract.beforeHash !== fresh.binding.scope.currentHash ||
        fingerprint(contract.changes) !== fingerprint(fresh.changes) ||
        fingerprint(contract.testFiles) !== fingerprint(fresh.testFiles)) throw Error('SOURCE_CANDIDATE_CHANGED');
      put({ ...fresh, adoptedContractId: contract.id, adoptedAt: new Date(now()).toISOString() });
      operations.put(input.operationId, { id: input.operationId, kind: 'adopt', hash, candidateId: id });
    });
    return { candidate: get(id), contract };
  }

  function verify(id: string, raw: unknown) {
    const parsed = z.strictObject({
      operationId: uuid, contentHash: z.string().regex(/^[a-f0-9]{64}$/), runId: uuid,
      proposalRevision: z.number().int().positive(), result: z.enum(['passed', 'failed', 'unknown']),
      version: z.string().trim().min(1).max(120), notes: z.string().trim().max(1000), acknowledge: z.literal(true),
    }).safeParse(raw);
    if (!parsed.success) throw Error('SOURCE_CANDIDATE_INPUT');
    const input = parsed.data;
    return store.transaction(() => {
      ports.authorize();
      const candidate = get(id);
      const { hash, old } = prior(input.operationId, 'verify', { id, input });
      if (old) return candidate.verifications?.find(record => record.operationId === input.operationId);
      if (!ports.feedback || candidate.contentHash !== input.contentHash || !candidate.adoptedContractId)
        throw Error('SOURCE_CANDIDATE_VERIFICATION');
      const run = ports.code.candidateRuns(candidate.adoptedContractId).find(run => run.id === input.runId);
      if (!run || run.kind === 'rollback' || ['preparing', 'running'].includes(run.status) ||
        input.result === 'passed' && (run.status !== 'passed' || !run.stopConfirmed || run.snapshotApplied !== true))
        throw Error('SOURCE_CANDIDATE_VERIFICATION');
      const proposal = ports.feedback.proposal(candidate.proposalId);
      const updated = ports.feedback.verify(proposal.id, {
        operationId: input.operationId, revision: input.proposalRevision, contentHash: proposal.contentHash,
        result: input.result, version: input.version, acknowledge: true,
        notes: input.notes + '\n关联源码候选 ' + candidate.id + '\n合同 ' + candidate.adoptedContractId + '\n运行 ' + run.id,
      });
      const verification = { operationId: input.operationId, runId: run.id, result: input.result,
        version: input.version, notes: input.notes, at: updated.verification!.at,
        proposalDecisionRevision: updated.decisionRevision };
      put({ ...candidate, verifications: [...(candidate.verifications ?? []), verification] });
      operations.put(input.operationId, { id: input.operationId, kind: 'verify', hash, candidateId: id });
      return verification;
    });
  }

  function state(workspaceId: string): SourceCandidateState {
    uuid.parse(workspaceId);
    return { candidates: all().filter(candidate => candidate.binding.scope.workspaceId === workspaceId).map(candidate => {
      let reason: string | undefined;
      if (!candidate.adoptedContractId) {
        try { ports.validateBinding(candidate.binding); }
        catch (error) { reason = (error as Error).message; }
      }
      const contract = candidate.adoptedContractId ? ports.code.contract(candidate.adoptedContractId) : undefined;
      let verificationTarget: { proposalId: string; revision: number; contentHash: string } | undefined;
      if (contract && ports.feedback) {
        try {
          const proposal = ports.feedback.proposal(candidate.proposalId);
          verificationTarget = { proposalId: proposal.id, revision: proposal.decisionRevision, contentHash: proposal.contentHash };
        } catch { /* Historical candidates remain readable when their feedback is no longer actionable. */ }
      }
      return { ...candidate, usable: !reason && !contract, reason, contract,
        runs: contract ? ports.code.candidateRuns(contract.id) : [], verificationTarget };
    }) };
  }

  return { submit, adopt, verify, state,
    deliveryRows(proposalId:string){return all().filter(candidate=>candidate.proposalId===proposalId).map(candidate=>({
      id:candidate.id,title:candidate.title,scope:candidate.binding.scope,adoptedContractId:candidate.adoptedContractId,
      verifications:candidate.verifications??[],
    }));},
  };
}

const fingerprintBytes = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
