import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createStore } from '../server/storage';
import { repairDeliveryService } from '../server/modules/repair-delivery';
import { deliveryEvidenceProvider } from '../server/modules/repair-delivery/evidence';
import { feedbackService } from '../server/modules/feedback';
import { repairWorkspaceService } from '../server/modules/repair-workspace';
import type { DeliveryFacts, DeliveryRuntime } from '../shared/repair-delivery';

function fixture() {
  const store = createStore(':memory:'), key = randomBytes(32);
  let allowed = true, available = true, time = Date.now();
  const facts: DeliveryFacts = { evidence: { kind: 'json', runId: randomUUID() }, proposalId: randomUUID(), ticketId: randomUUID(),
    ticketRevision: 1, proposalRevision: 3, contentHash: 'a'.repeat(64), workspaceId: randomUUID(), workspaceRevision: 2,
    contractId: randomUUID(), beforeHash: 'b'.repeat(64), afterHash: 'c'.repeat(64),
    verification: { result: 'passed', version: 'synthetic-1', notes: '合成人工验证', at: new Date(time).toISOString(), source: 'user-recorded' },
    testSummary: '固定测试已通过' };
  const runtime: DeliveryRuntime = { version: '0.31.0', packaged: true, edition: 'desktop', startedAt: new Date(time).toISOString() };
  const make = () => repairDeliveryService(store, key, { runtime, now: () => time,
    observe: () => structuredClone(facts),
    options: () => [{ evidence: facts.evidence, title: '合成JSON运行', eligible: true }],
    capture: () => { if (!available) throw Error('DELIVERY_VERIFICATION_REQUIRED'); return structuredClone(facts); },
    authorize: () => { if (!allowed) throw Error('FOUNDER_SESSION_REQUIRED'); } });
  const service = make();
  const preview = () => service.preview({ proposalId: facts.proposalId, evidence: facts.evidence,
    targetVersion: '0.32.0', title: '合成修复交付', summary: '此交付仅使用合成元数据。' });
  return { store, key, facts, runtime, service, make, preview, allow: (value: boolean) => { allowed = value; },
    available: (value: boolean) => { available = value; }, advance: (value: number) => { time += value; }, close: () => store.close() };
}
const commit = (preview: { id: string; payloadHash: string }) => ({ operationId: randomUUID(), previewId: preview.id, payloadHash: preview.payloadHash, acknowledge: true });

test('P6.5-E preview and idempotent delivery snapshots keep version labels separate from observed runtime', () => {
  const f = fixture();
  try {
    const preview = f.preview(), input = commit(preview), first = f.service.create(input);
    assert.equal(first.runtime.version, '0.31.0');
    assert.equal(first.record.targetVersion, '0.32.0');
    assert.equal(first.versionMatches, false);
    assert.equal(first.unread, true);
    assert.equal(f.service.create(input).record.id, first.record.id);
    assert.equal(f.service.create(commit(f.preview())).record.id, first.record.id);
    assert.equal(f.service.state().deliveries.length, 1);
    assert.throws(() => f.service.create({ ...input, payloadHash: '0'.repeat(64) }), /DELIVERY_CONFLICT/);
    assert.ok(!JSON.stringify(f.store.scope('p65e.private.deliveries').all()).includes('合成修复交付'));
  } finally { f.close(); }
});

test('P6.5-E final authority, evidence and preview expiry fence record creation', () => {
  const f = fixture();
  try {
    const preview = f.preview(); f.allow(false);
    assert.throws(() => f.service.create(commit(preview)), /FOUNDER_SESSION_REQUIRED/);
    f.allow(true); f.facts.afterHash = 'd'.repeat(64);
    assert.throws(() => f.service.create(commit(preview)), /DELIVERY_EVIDENCE_CHANGED/);
    const next = f.preview(); f.advance(300001);
    assert.throws(() => f.service.create(commit(next)), /DELIVERY_PREVIEW_EXPIRED/);
    assert.equal(f.service.state().deliveries.length, 0);
  } finally { f.close(); }
});

test('P6.5-E later failed verification invalidates current evidence and stale acknowledgements', () => {
  const f = fixture();
  try {
    const value = f.service.create(commit(f.preview()));
    f.service.ack(value.record.id, { operationId: randomUUID(), fingerprint: value.fingerprint, acknowledge: true });
    assert.equal(f.service.state().unread, 0);
    f.available(false);
    const changed = f.service.state().deliveries[0];
    assert.equal(changed.evidenceStatus, 'changed');
    assert.equal(changed.unread, true);
    assert.throws(() => f.service.ack(value.record.id, { operationId: randomUUID(), fingerprint: value.fingerprint, acknowledge: true }), /DELIVERY_CHANGED/);
    f.service.ack(value.record.id, { operationId: randomUUID(), fingerprint: changed.fingerprint, acknowledge: true });
    assert.equal(f.service.state().deliveries[0].evidenceStatus, 'changed');
    assert.equal(f.service.state().unread, 0);
    f.facts.proposalRevision++;
    assert.equal(f.service.state().unread, 1);
    assert.equal(f.service.state().deliveries[0].evidenceStatus, 'changed');
    assert.throws(() => f.service.adoption(value.record.id, { operationId: randomUUID(), revision: 1, status: 'user-adopted', note: '', acknowledge: true }), /DELIVERY_EVIDENCE_CHANGED/);
  } finally { f.close(); }
});

test('P6.5-E adoption and withdrawal retain revision history and withdrawal works after management lock', () => {
  const f = fixture();
  try {
    const value = f.service.create(commit(f.preview()));
    const input = { operationId: randomUUID(), revision: 1, status: 'user-adopted', note: '用户记录已采用副本', acknowledge: true };
    const adopted = f.service.adoption(value.record.id, input);
    assert.equal(adopted.record.revision, 2);
    assert.equal(f.service.adoption(value.record.id, input).record.revision, 2);
    assert.throws(() => f.service.adoption(value.record.id, { ...input, operationId: randomUUID() }), /DELIVERY_CHANGED/);
    f.allow(false);
    const withdrawn = f.service.withdraw(value.record.id, { operationId: randomUUID(), revision: 2, note: '暂停交付', acknowledge: true });
    assert.equal(withdrawn.record.status, 'withdrawn');
    assert.deepEqual(withdrawn.record.history.map(row => row.action), ['created', 'adoption', 'withdrawn']);
    assert.equal(withdrawn.record.adoption?.status, 'user-adopted');
  } finally { f.close(); }
});

test('P6.5-E restart preserves acknowledgements and exports metadata while new runtime version is observable', () => {
  const f = fixture();
  try {
    const preview = f.preview(), value = f.service.create(commit(preview));
    f.service.ack(value.record.id, { operationId: randomUUID(), fingerprint: value.fingerprint, acknowledge: true });
    const reopened = f.make();
    assert.equal(reopened.state().unread, 0);
    assert.throws(() => reopened.create(commit(preview)), /DELIVERY_PREVIEW_EXPIRED/);
    f.runtime.version = '0.32.0';
    assert.equal(reopened.state().deliveries[0].versionMatches, true);
    assert.equal(reopened.state().unread, 1);
    const exported = JSON.parse(reopened.exportRecord(value.record.id, 'json').bytes.toString());
    assert.equal(exported.record.facts.evidence.runId, f.facts.evidence.runId);
    assert.equal(exported.runtime.version, '0.32.0');
    assert.ok(!('installed' in exported));
  } finally { f.close(); }
});

test('P6.5-E actual JSON evidence follows latest feedback, resolve and reopen without altering prior delivery', async () => {
  const parent = resolve('work/tasks/duli-p6-closeout-20261108/tmp/tests'); mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'json-')), store = createStore(join(dir, 'study.db')), key = randomBytes(32);
  const feedback = feedbackService(store, key, { authorizeDecision() {}, async checkBinding() {}, checkBindingSync() {} });
  const ticket = feedback.create({ operationId: randomUUID(), title: '合成JSON反馈', description: '用于验证交付证据的合成JSON问题。', steps: '核对字段', expected: '主题为dark', actual: '主题为old' });
  const binding = { ticketId: ticket.id, ticketRevision: 1, grantId: randomUUID(), sourceDigest: 'a'.repeat(64), documentHash: 'b'.repeat(64) };
  const draft = feedback.createProposal(binding, { operationId: randomUUID(), snapshotHash: binding.documentHash, title: '合成主题修复',
    diagnosis: '合成主题配置应由old改为dark。', changes: [{ area: 'theme', description: '修改主题字段。' }], validationPlan: '固定断言后由用户人工验证主题。', risks: '' }, () => {});
  let proposal = await feedback.decide(draft.id, { operationId: randomUUID(), revision: 1, contentHash: draft.contentHash, decision: 'approved', note: '' });
  const repairs = repairWorkspaceService(store, key, { dataDir: join(dir, 'repairs'), sessionId: randomUUID(), sessionActive: () => true,
    proposal: feedback.executionProposal, ticket: id => feedback.detail(id).ticket, authorize() {} });
  try {
    const bytes = Buffer.from('{"theme":"old"}');
    const workspace = await repairs.create({ operationId: randomUUID(), proposalId: proposal.id, decisionRevision: proposal.decisionRevision,
      contentHash: proposal.contentHash, filename: 'settings.json', contentBase64: bytes.toString('base64'), sourceHash: createHash('sha256').update(bytes).digest('hex') });
    const contract = await repairs.preview(workspace.id, { operationId: randomUUID(), revision: 1, operations: [{ pointer: '/theme', value: 'dark' }], assertions: [{ pointer: '/theme', kind: 'equals', expected: 'dark' }] });
    const confirm = { operationId: randomUUID(), payloadHash: contract.payloadHash, acknowledge: true };
    repairs.approve(contract.id, confirm);
    const run = await repairs.execute(contract.id, { ...confirm, operationId: randomUUID() });
    assert.equal(run.status, 'passed');
    const provider = deliveryEvidenceProvider({ feedback, repairs, sources: { deliveryRows: () => [] } as any, code: {} as any });
    const evidence = { kind: 'json' as const, runId: run.id };
    assert.throws(() => provider.capture(proposal.id, evidence), /DELIVERY_VERIFICATION_REQUIRED/);
    const verify = (result: string) => feedback.verify(proposal.id, { operationId: randomUUID(), revision: proposal.decisionRevision, contentHash: proposal.contentHash,
      result, version: 'synthetic', notes: '人工核验', acknowledge: true });
    proposal = verify('passed');
    const facts = provider.capture(proposal.id, evidence);
    assert.equal(facts.afterHash, run.afterHash);
    const service = repairDeliveryService(store, key, { ...provider, authorize() {}, runtime: { version: '0.31.0', packaged: false, edition: 'web', startedAt: new Date().toISOString() } });
    const preview = service.preview({ proposalId: proposal.id, evidence, title: '合成修复交付', summary: '核对后的工作副本交付记录。', targetVersion: '0.31.0' });
    const delivered = service.create(commit(preview));
    feedback.transition(ticket.id, { operationId: randomUUID(), revision: 1, action: 'resolve' });
    assert.equal(service.state().deliveries[0].evidenceStatus, 'current');
    feedback.transition(ticket.id, { operationId: randomUUID(), revision: 2, action: 'reopen' });
    assert.equal(service.state().deliveries[0].evidenceStatus, 'changed');
    assert.equal(service.state().deliveries[0].record.id, delivered.record.id);
    assert.equal(service.state().deliveries[0].record.facts.verification.result, 'passed');
  } finally { await repairs.close(); store.close(); }
});
