import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createStore } from '../server/storage';
import { codeWorkspaceService } from '../server/modules/code-workspace';
import { sourceCandidateService } from '../server/modules/source-candidates';
import { developerBridge } from '../server/modules/developer-bridge';
import { feedbackService } from '../server/modules/feedback';
import type { CodeRun } from '../shared/code-workspace';
import type { SourceScope, SourceCandidate } from '../shared/source-candidates';
import type { BridgeCapture } from '../server/modules/developer-bridge/source';
import { codeRecipeVersion } from '../shared/code-workspace';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const original = 'export const add = (a: number, b: number) => a - b;\n';
const fixed = 'export const add = (a: number, b: number) => a + b;\n';
const spec = "import test from 'node:test'; import assert from 'node:assert/strict'; import {add} from './calc.js'; test('sum',()=>assert.equal(add(2,3),5));\n";

async function fixture(extra = '') {
  const base = resolve('work/tasks/duli-p65d-20261108/tmp/tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'case-'));
  const store = createStore(join(dir, 'study.db'));
  const key = randomBytes(32);
  const supervisorPath = join(dir, 'supervisor.cjs');
  writeFileSync(supervisorPath, 'synthetic supervisor');
  let allowed = true, time = Date.now(), session = randomUUID();
  let componentGate: (() => Promise<void>) | undefined;
  let applyGate: (() => Promise<void>) | undefined;
  let captureGate: (() => Promise<void>) | undefined;
  const feedback = feedbackService(store, key, { authorizeDecision() { if (!allowed) throw Error('FOUNDER_SESSION_REQUIRED'); },
    async checkBinding() {}, checkBindingSync() {} });
  const ticket = feedback.create({ operationId: randomUUID(), title: '合成源码反馈', description: '仅用于定向验证的合成源码问题。',
    steps: '运行加法断言', expected: '相加得到五', actual: '计算结果为负一' });
  const binding = { ticketId: ticket.id, ticketRevision: 1, grantId: randomUUID(), sourceDigest: 'e'.repeat(64), documentHash: 'f'.repeat(64) };
  const draft = feedback.createProposal(binding, { operationId: randomUUID(), snapshotHash: binding.documentHash,
    title: '合成加法建议', diagnosis: '合成加法模块使用了减号，需要修正。', changes: [{ area: 'calc.ts', description: '用加号替换减号。' }],
    validationPlan: '执行既有断言后由用户记录验证结果。', risks: '合成夹具' }, () => {});
  const proposal = await feedback.decide(draft.id, { operationId: randomUUID(), revision: 1, contentHash: draft.contentHash,
    decision: 'approved', note: '合成前置' });
  const installed = { componentHash: 'c'.repeat(64), supervisorHash: sha('synthetic supervisor'),
    imageId: 'sha256:' + 'a'.repeat(64), nodeVersion: '24.22.2', typescriptVersion: '5.9.3',
    recipeVersion: codeRecipeVersion, dockerPath: process.execPath, supervisorPath };
  const component: any = {
    status: async () => ({ available: true, installed: true, installing: false, ...installed, message: 'fixture' }),
    requireInstalled: async () => { await componentGate?.(); return installed; },
  };
  const code = codeWorkspaceService(store, key, {
    dataDir: join(dir, 'workspaces'), receiptRoot: join(dir, 'receipts'), supervisorPath,
    processAdapterPath: 'unused', sessionId: session, executorOwned: () => true, component,
    proposal: () => proposal, ticket: () => ticket,
    authorize: () => { if (!allowed) throw Error('FOUNDER_SESSION_REQUIRED'); },
    now: () => time, beforeApply: async () => { await applyGate?.(); },
  });
  let bridge!: ReturnType<typeof developerBridge>;
  let injectedRuns: CodeRun[] | undefined;
  const candidates = sourceCandidateService(store, key, { code: { ...code, candidateRuns: id => injectedRuns?.filter(run => run.contractId === id) ?? code.candidateRuns(id) }, now: () => time,
    feedback: { proposal: feedback.executionProposal, verify(id, input) { const updated = feedback.verify(id, input); Object.assign(proposal, updated); return updated; } },
    authorize: () => { if (!allowed) throw Error('FOUNDER_SESSION_REQUIRED'); },
    validateBinding: binding => bridge.validateSourceBinding(binding),
  });
  const captureSync = (): BridgeCapture => ({ workspaceName: '合成空间', sourceDigest: 'd'.repeat(64),
    document: { format: 'duli-diagnostics-v1', capturedAt: '2026-11-08', scope: 'local', data: { runtime: 'fixture' }, notice: 'fixture' } });
  const makeBridge = () => developerBridge(store, key, {
    sourceCandidates: { capture: code.captureSource, submit: candidates.submit },
    source: { workspaces: () => [{ id: 'local', name: '合成空间', kind: 'local' }], captureSync,
      capture: async () => { await captureGate?.(); return captureSync(); } },
    sessionId: session, sessionActive: id => id === session,
    clientPath: supervisorPath, command: process.execPath, electron: false, now: () => time,
  });
  bridge = makeBridge();
  const files = [['calc.ts', original + extra], ['calc.test.ts', spec], ['private.ts', "export const personal = 'NOT_SELECTED_PRIVATE';\n"]]
    .map(([path, content]) => ({ path, contentBase64: Buffer.from(content).toString('base64') }));
  const workspace = await code.create({ operationId: randomUUID(), proposalId: proposal.id,
    decisionRevision: 2, contentHash: proposal.contentHash, name: '合成源码', files });
  const scope: SourceScope = { workspaceId: workspace.id, revision: 1, currentHash: workspace.currentHash,
    paths: ['calc.ts', 'calc.test.ts'], allowCandidate: true };
  return {
    store, key, code, candidates, ticket, proposal, scope, workspace, feedback,
    injectRuns: (runs: CodeRun[]) => { injectedRuns = runs; },
    bridge: () => bridge,
    allow: (value: boolean) => { allowed = value; },
    advance: (value: number) => { time += value; },
    holdComponent: (fn?: () => Promise<void>) => { componentGate = fn; },
    holdApply: (fn?: () => Promise<void>) => { applyGate = fn; },
    holdCapture: (fn?: () => Promise<void>) => { captureGate = fn; },
    async restartBridge() { await bridge.close(); session = randomUUID(); bridge = makeBridge(); },
    async grant(source = true) {
      const preview = await bridge.preview({ workspaceId: 'local', purpose: '修复合成加法', clientName: '合成Agent',
        fields: ['runtime'], ttlMinutes: 10, maxReads: 10, ...(source ? { source: scope } : {}) });
      return bridge.issue({ previewId: preview.id, payloadHash: preview.payloadHash, operationId: randomUUID(), acknowledge: true });
    },
    async close() { await bridge.close(); await code.close(); store.close(); },
  };
}
type Grant = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['grant']>>;
async function rpc(grant: Grant, name: string, args?: unknown, method = 'tools/call') {
  const env = grant.connection.mcpServers.duli_diagnostics.env;
  const response = await fetch(env.DULI_BRIDGE_URL, { method: 'POST',
    headers: { Authorization: 'Bearer ' + env.DULI_BRIDGE_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(method === 'tools/call' ? { params: { name, arguments: args ?? {} } } : {}) }),
  });
  return response.json() as Promise<any>;
}
const value = (response: any) => { assert.ok(response.result, JSON.stringify(response)); return JSON.parse(response.result.content[0].text); };
const candidateInput = (grant: Grant) => ({ operationId: randomUUID(), snapshotHash: grant.grant.documentHash,
  title: '修复合成加法', explanation: '将错误减法替换为加法，并保留既有断言。', risks: '仅供合成验证。',
  changes: [{ path: 'calc.ts', content: fixed }], testFiles: ['calc.test.ts'] });
const adoption = (candidate: SourceCandidate) => ({ operationId: randomUUID(), contentHash: candidate.contentHash, acknowledge: true });

test('P6.5-D legacy grants cannot access source tools and selected snapshots exclude other files', async () => {
  const f = await fixture('// ' + 'x'.repeat(140000));
  try {
    const legacy = await f.grant(false);
    assert.deepEqual((await rpc(legacy, '', {}, 'tools/list')).result.tools.map((tool: any) => tool.name), ['diagnostics_read']);
    assert.equal((await rpc(legacy, 'source_candidate_create', candidateInput(legacy))).error.message, 'BRIDGE_TOOL_NOT_ALLOWED');
    const grant = await f.grant();
    const tools = (await rpc(grant, '', {}, 'tools/list')).result.tools;
    assert.deepEqual(tools.map((tool: any) => tool.name), ['diagnostics_read', 'source_candidate_create']);
    const read = value(await rpc(grant, 'diagnostics_read'));
    assert.equal(read.snapshotHash, grant.grant.documentHash);
    assert.deepEqual(read.document.data.selectedSource.files.map((file: any) => file.path), ['calc.test.ts', 'calc.ts']);
    assert.ok(JSON.stringify(read).length > 128 * 1024);
    assert.ok(!JSON.stringify(read).includes('NOT_SELECTED_PRIVATE'));
    f.bridge().revoke(grant.grant.id, 1);
    const rejected = await rpc(grant, 'source_candidate_create', { ...candidateInput(grant),
      changes: [{ path: 'calc.ts', content: fixed + '// ' + 'x'.repeat(140000) }] });
    assert.equal(rejected.id, 1);
    assert.equal(rejected.error.message, 'BRIDGE_GRANT_INACTIVE');
  } finally { await f.close(); }
});

test('P6.5-D source candidate rejects out-of-scope files, commands, wrong hashes and invalid test lists', async () => {
  const f = await fixture();
  try {
    const grant = await f.grant();
    const raw = candidateInput(grant);
    for (const input of [
      { ...raw, changes: [{ path: 'private.ts', content: fixed }] },
      { ...raw, command: 'powershell' },
      { ...raw, snapshotHash: '0'.repeat(64) },
      { ...raw, testFiles: ['private.test.ts'] },
      { ...raw, changes: [{ path: 'calc.ts', content: '\ud800' }] },
      { ...raw, changes: [{ path: 'calc.ts', content: original }] },
    ]) assert.ok((await rpc(grant, 'source_candidate_create', input)).error);
    assert.equal(f.candidates.state(f.workspace.id).candidates.length, 0);
    assert.equal(f.code.detail(f.workspace.id).workspace.revision, 1);
  } finally { await f.close(); }
});

test('P6.5-D duplicate submissions preserve identity and per-grant candidate limit is atomic', async () => {
  const f = await fixture();
  try {
    const grant = await f.grant(), raw = candidateInput(grant);
    const replies = await Promise.all([rpc(grant, 'source_candidate_create', raw), rpc(grant, 'source_candidate_create', raw)]);
    assert.equal(value(replies[0]).id, value(replies[1]).id);
    assert.equal((await rpc(grant, 'source_candidate_create', { ...raw, title: '冲突标题' })).error.message, 'SOURCE_CANDIDATE_CONFLICT');
    for (let i = 0; i < 2; i++) value(await rpc(grant, 'source_candidate_create', candidateInput(grant)));
    assert.equal((await rpc(grant, 'source_candidate_create', candidateInput(grant))).error.message, 'SOURCE_CANDIDATE_LIMIT');
    assert.equal(f.candidates.state(f.workspace.id).candidates.length, 3);
    const stored = f.store.scope<{ id: string; encrypted: string }>('p65d.private.candidates').all();
    assert.ok(!JSON.stringify(stored).includes('替换为加法'));
    f.bridge().revoke(grant.grant.id, 1);
    assert.equal((await rpc(grant, 'source_candidate_create', raw)).error.message, 'BRIDGE_GRANT_INACTIVE');
  } finally { await f.close(); }
});

test('P6.5-D adopting a candidate creates one pending contract with no source mutation or automatic execution', async () => {
  const f = await fixture();
  try {
    const grant = await f.grant(), candidate = value(await rpc(grant, 'source_candidate_create', candidateInput(grant)));
    const input = adoption(candidate), adopted = await f.candidates.adopt(candidate.id, input);
    assert.equal(adopted.contract.status, 'preview');
    assert.equal(adopted.contract.changes[0].afterText, fixed);
    assert.equal((await f.candidates.adopt(candidate.id, input)).contract.id, adopted.contract.id);
    await assert.rejects(f.candidates.adopt(candidate.id, adoption(candidate)), /SOURCE_CANDIDATE_ADOPTED/);
    const state = await f.code.state(f.proposal.id);
    assert.equal(state.contracts.length, 1);
    assert.equal(state.runs.length, 0);
    assert.equal(f.code.detail(f.workspace.id).workspace.revision, 1);
    f.bridge().revoke(grant.grant.id, 1);
    assert.equal(f.code.contract(adopted.contract.id).status, 'preview');
    f.code.revoke(adopted.contract.id);
    assert.equal(f.candidates.state(f.workspace.id).candidates[0].contract?.status, 'revoked');
  } finally { await f.close(); }
});

test('P6.5-D revocation or management expiry during asynchronous adoption leaves no orphan contract', async () => {
  for (const change of ['revoke', 'lock'] as const) {
    const f = await fixture();
    let release!: () => void;
    try {
      const grant = await f.grant(), candidate = value(await rpc(grant, 'source_candidate_create', candidateInput(grant)));
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      f.holdComponent(async () => { entered(); await gate; });
      const pending = f.candidates.adopt(candidate.id, adoption(candidate));
      await started;
      if (change === 'revoke') f.bridge().revoke(grant.grant.id, 1);
      else f.allow(false);
      release();
      await assert.rejects(pending, /BRIDGE_GRANT_INACTIVE|FOUNDER_SESSION_REQUIRED/);
      assert.equal((await f.code.state(f.proposal.id)).contracts.length, 0);
      assert.equal(f.candidates.state(f.workspace.id).candidates[0].adoptedContractId, undefined);
    } finally { release?.(); await f.close(); }
  }
});

test('P6.5-D concurrent adoption records one contract and rolls back the losing transaction', async () => {
  const f = await fixture();
  try {
    const grant = await f.grant(), candidate = value(await rpc(grant, 'source_candidate_create', candidateInput(grant)));
    const result = await Promise.allSettled([f.candidates.adopt(candidate.id, adoption(candidate)), f.candidates.adopt(candidate.id, adoption(candidate))]);
    assert.equal(result.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal((await f.code.state(f.proposal.id)).contracts.length, 1);
    assert.ok(f.candidates.state(f.workspace.id).candidates[0].adoptedContractId);
  } finally { await f.close(); }
});

test('P6.5-D expired and old-instance grants fence adoption and feedback version changes invalidate source', async () => {
  const f = await fixture();
  try {
    const grant = await f.grant(), candidate = value(await rpc(grant, 'source_candidate_create', candidateInput(grant)));
    f.advance(600001);
    await assert.rejects(f.candidates.adopt(candidate.id, adoption(candidate)), /BRIDGE_GRANT_INACTIVE/);
    const next = await f.grant(), other = value(await rpc(next, 'source_candidate_create', candidateInput(next)));
    await f.restartBridge();
    await assert.rejects(f.candidates.adopt(other.id, adoption(other)), /BRIDGE_GRANT_INACTIVE/);
    const fresh = await f.grant();
    f.proposal.decisionRevision++;
    assert.equal((await rpc(fresh, 'diagnostics_read')).error.message, 'CODE_WORKSPACE_CHANGED');
  } finally { await f.close(); }
});

test('P6.5-D pending code execution and concurrent capture revocation block source delivery and adoption', async () => {
  const f = await fixture();
  let release!: () => void;
  try {
    const grant = await f.grant(), candidate = value(await rpc(grant, 'source_candidate_create', candidateInput(grant)));
    const contract = await f.code.preview(f.workspace.id, { operationId: randomUUID(), revision: 1, changes: [], testFiles: ['calc.test.ts'] });
    const confirm = { operationId: randomUUID(), payloadHash: contract.payloadHash, acknowledge: true };
    f.code.approve(contract.id, confirm);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.holdApply(async () => { entered(); await gate; });
    const run = await f.code.execute(contract.id, { ...confirm, operationId: randomUUID() });
    await started;
    assert.equal((await rpc(grant, 'diagnostics_read')).error.message, 'CODE_WORKSPACE_BUSY');
    await assert.rejects(f.candidates.adopt(candidate.id, adoption(candidate)), /CODE_WORKSPACE_BUSY/);
    f.code.stop(run.id);
    release();
    for (let i = 0; i < 100; i++) {
      if ((await f.code.state(f.proposal.id)).runs[0].status === 'cancelled') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal((await f.code.state(f.proposal.id)).runs[0].status, 'cancelled');
  } finally { release?.(); await f.close(); }
});

test('P6.5-D human verification binds the actual candidate contract and run, commits with feedback and preserves UNKNOWN', async () => {
  const f = await fixture();
  try {
    const grant = await f.grant(), candidate = value(await rpc(grant, 'source_candidate_create', candidateInput(grant)));
    const { contract } = await f.candidates.adopt(candidate.id, adoption(candidate));
    const unknown: CodeRun = { id: randomUUID(), contractId: contract.id, workspaceId: f.workspace.id, proposalId: f.proposal.id,
      workspaceRevision: 1, beforeHash: contract.beforeHash, afterHash: contract.afterHash, status: 'unknown', phase: 'interrupted',
      snapshotApplied: true, stopConfirmed: false, createdAt: new Date().toISOString(), logs: [] };
    f.injectRuns([unknown]);
    const input = { operationId: randomUUID(), contentHash: candidate.contentHash, runId: unknown.id,
      proposalRevision: 2, result: 'passed', version: 'synthetic-1', notes: '手工验证记录', acknowledge: true };
    assert.throws(() => f.candidates.verify(candidate.id, input), /SOURCE_CANDIDATE_VERIFICATION/);
    assert.throws(() => f.candidates.verify(candidate.id, { ...input, runId: randomUUID(), result: 'unknown' }), /SOURCE_CANDIDATE_VERIFICATION/);
    const uncertain = { ...input, operationId: randomUUID(), result: 'unknown' };
    const recorded = f.candidates.verify(candidate.id, uncertain);
    assert.equal(recorded?.result, 'unknown');
    assert.deepEqual(f.candidates.verify(candidate.id, uncertain), recorded);
    assert.equal(unknown.status, 'unknown');
    assert.equal(f.feedback.detail(f.ticket.id).resolution, null);
    const passed = { ...unknown, id: randomUUID(), status: 'passed' as const, stopConfirmed: true };
    f.injectRuns([unknown, passed]);
    const next = { ...input, operationId: randomUUID(), runId: passed.id, proposalRevision: f.proposal.decisionRevision };
    f.candidates.verify(candidate.id, next);
    const feedback = f.feedback.detail(f.ticket.id);
    assert.equal(feedback.proposals[0].verification?.source, 'user-recorded');
    assert.ok(feedback.proposals[0].verification?.notes.includes(candidate.id));
    assert.ok(feedback.proposals[0].verification?.notes.includes(passed.id));
    assert.equal(feedback.ticket.status, 'open');
    assert.equal(f.candidates.state(f.workspace.id).candidates[0].verifications?.length, 2);
    assert.throws(() => f.candidates.verify(candidate.id, { ...next, operationId: randomUUID(), proposalRevision: 2 }), /FEEDBACK_CHANGED/);
    assert.equal(f.candidates.state(f.workspace.id).candidates[0].verifications?.length, 2);
  } finally { await f.close(); }
});
