import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { contentCollectionService } from '../server/modules/p2/content-collections';
import { contentSourceService, contentHash } from '../server/modules/p2/content-sources';
import { signedCollectionService } from '../server/modules/p2/signed-collections';
import { createApp } from '../server/app';
import { workshopLearningPackService } from '../server/modules/content-workshop/learning-pack';
import type { WorkshopDocument, WorkshopView } from '../shared/content-workshop';
import { identity, course } from './content-source-fixtures';

function fixture(path = ':memory:') {
  const store = createStore(path);
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const sources = contentSourceService(store);
  const p2 = p2Service(store, learning, sources);
  const collections = contentCollectionService(store, p2);
  const signed = signedCollectionService(store, sources, collections);
  function register(issuer: ReturnType<typeof identity>) {
    const preview = sources.previewCard(issuer.card, p2.snapshot().packs);
    return sources.register({ card: issuer.card, fingerprint: preview.fingerprint,
      expectedFingerprint: issuer.card.fingerprint, acknowledge: true }, () => p2.snapshot().packs);
  }
  function adopt(issuer: ReturnType<typeof identity>, version = 'v1') {
    const preview = signed.preview(issuer.collection([course(version)]));
    const request = { file: preview.file, fingerprint: preview.fingerprint, acknowledge: true as const };
    return { ...signed.importCollection(request), request, pack: course(version), digest: contentHash(course(version)) };
  }
  function withdraw(issuer: ReturnType<typeof identity>, sequence = 1, entries = [{ packKey: 's74-course@v1', digest: contentHash(course()), reason: '该版例题需要修订' }]) {
    const file = issuer.withdrawal(sequence, entries);
    const preview = sources.previewWithdrawal(file, p2.snapshot().packs);
    return { ...sources.importWithdrawal({ file, fingerprint: preview.fingerprint, acknowledge: true }), file };
  }
  return { store, sources, p2, collections, signed, register, adopt, withdraw };
}

test('S7.4 source registration requires the exact public key fingerprint and a non-overlapping explicit range', () => {
  const f = fixture(), issuer = identity();
  try {
    const preview = f.sources.previewCard(issuer.card, []);
    assert.equal(f.sources.snapshot().sources.length, 0);
    assert.throws(() => f.sources.register({ card: issuer.card, fingerprint: preview.fingerprint,
      expectedFingerprint: '0'.repeat(64), acknowledge: true }, () => []), /SOURCE_FINGERPRINT_MISMATCH/);
    f.register(issuer);
    assert.throws(() => f.register(identity()), /SOURCE_SCOPE_CONFLICT/);
    assert.throws(() => f.sources.previewCard({ ...issuer.card, name: '改名冒用' }, []), /SOURCE_CARD_CONFLICT/);
    assert.throws(() => f.sources.previewCard({ ...issuer.card, fingerprint: '0'.repeat(64) }, []), /SOURCE_KEY_INVALID/);
  } finally { f.store.close(); }
});

test('S7.4 signature adoption verifies source and exact content while retaining professional review declarations', () => {
  const f = fixture(), issuer = identity();
  try {
    assert.throws(() => f.signed.preview(issuer.collection([course()])), /SOURCE_UNKNOWN/);
    f.register(issuer);
    const result = f.adopt(issuer);
    assert.equal(result.added, 1);
    assert.equal(f.sources.status(result.pack).status, 'verified');
    assert.equal(f.p2.snapshot().packs.find(item => item.key === 's74-course@v1')?.pack.review.status, 'unreviewed');
    assert.equal(f.signed.importCollection(result.request).reused, true);
  } finally { f.store.close(); }
});

test('S7.4 altered signatures, content, message types and out-of-range package IDs are rejected', () => {
  const f = fixture(), issuer = identity();
  try {
    f.register(issuer);
    const changed = issuer.collection([course()]);
    changed.collection.entries[0].pack.lessons[0].body += '修改正文';
    assert.throws(() => f.signed.preview(changed), /SOURCE_SIGNATURE_INVALID/);
    const signature = issuer.collection([course()]);
    signature.statement.signatureBase64 = 'A'.repeat(86);
    assert.throws(() => f.signed.preview(signature), /SOURCE_SIGNATURE_INVALID/);
    assert.throws(() => f.signed.preview(issuer.collection([course('v1', 'outside-scope')])), /SOURCE_SCOPE_DENIED/);
    const wrongKind = { ...issuer.collection([course()]), statement: issuer.withdrawal(1, []).statement };
    assert.throws(() => f.signed.preview(wrongKind), /SOURCE_STATEMENT_INVALID/);
    assert.ok(!f.p2.snapshot().packs.some(item => item.key === 's74-course@v1'));
  } finally { f.store.close(); }
});

test('S7.4 prior unsigned records can be verified by an exact signed collection and new unsigned managed versions are blocked', () => {
  const f = fixture(), issuer = identity();
  try {
    const pack = course(), digest = contentHash(pack);
    f.p2.importPack({ pack, digest, acknowledge: true });
    f.register(issuer);
    assert.equal(f.sources.status(pack).status, 'signature_missing');
    assert.throws(() => f.p2.previewImport(course('v2')), /SOURCE_SIGNATURE_REQUIRED/);
    assert.equal(f.adopt(issuer).added, 0);
    assert.equal(f.sources.status(pack).status, 'verified');
  } finally { f.store.close(); }
});

test('S7.4 withdrawal blocks all positive entry points including already-used receipts and preferred-version early returns', () => {
  const f = fixture(), issuer = identity();
  try {
    f.register(issuer);
    const installed = f.adopt(issuer), packKey = 's74-course@v1';
    const choice = { packKey, digest: installed.digest, expectedRevision: 0 };
    f.p2.selectPack(choice);
    const progress = { packKey, lessonId: installed.pack.lessons[0].id, draft: '撤回前原思路', completed: true, acknowledgePractice: true };
    f.p2.saveProgress(progress);
    const plainExport = f.collections.previewExport({ title: '已有资料集', preparedBy: '合成用户', packKeys: [packKey] });
    f.withdraw(issuer);
    for (const action of [
      () => f.p2.previewImport(installed.pack),
      () => f.p2.importPack({ pack: installed.pack, digest: installed.digest, acknowledge: true }),
      () => f.p2.selectPack(choice),
      () => f.p2.saveProgress({ ...progress, expectedRevision: 1 }),
      () => f.p2.exportPack({ packKey, digest: installed.digest }),
      () => f.signed.importCollection(installed.request),
      () => f.collections.importCollection({ collection: plainExport.collection, fingerprint: plainExport.fingerprint, acknowledge: true }),
      () => f.collections.exportCollection({ collection: plainExport.collection, fingerprint: plainExport.fingerprint, acknowledge: true }),
    ]) assert.throws(action, /SOURCE_CONTENT_WITHDRAWN/);
    assert.equal(f.p2.snapshot().progress[0].draft, progress.draft);
    assert.equal(f.p2.snapshot().packSelections?.[0].packKey, packKey);
    assert.equal(f.sources.status(installed.pack).status, 'withdrawn');
    assert.equal(f.adopt(issuer, 'v2').added, 1);
  } finally { f.store.close(); }
});

test('S7.4 cumulative withdrawal sequence accepts duplicates and jumps but rejects older, conflicting and incomplete notices', () => {
  const f = fixture(), issuer = identity();
  try {
    f.register(issuer);
    const one = f.withdraw(issuer, 2);
    const preview = f.sources.previewWithdrawal(one.file, []);
    assert.equal(preview.alreadyReceived, true);
    assert.throws(() => f.sources.previewWithdrawal(issuer.withdrawal(1, []), []), /SOURCE_WITHDRAWAL_OLD/);
    assert.throws(() => f.sources.previewWithdrawal(issuer.withdrawal(2, []), []), /SOURCE_WITHDRAWAL_CONFLICT/);
    assert.throws(() => f.sources.previewWithdrawal(issuer.withdrawal(3, []), []), /SOURCE_WITHDRAWAL_INCOMPLETE/);
    assert.equal(f.withdraw(issuer, 5).sequence, 5);
    assert.equal(f.sources.status(course('v2')).status, 'signature_missing');
    assert.throws(() => f.sources.previewWithdrawal(issuer.withdrawal(6,
      [{ packKey: 'foreign-course@v1', digest: contentHash(course()), reason: '越权' }]), []), /SOURCE_SCOPE_DENIED/);
  } finally { f.store.close(); }
});

test('S7.4 stopping and restarting a source retains its withdrawal facts and refuses stale state changes', () => {
  const f = fixture(), issuer = identity();
  try {
    f.register(issuer);
    f.adopt(issuer);
    f.sources.setActive(issuer.card.fingerprint, { active: false, revision: 1, acknowledge: true });
    assert.throws(() => f.signed.preview(issuer.collection([course('v2')])), /SOURCE_DISABLED/);
    assert.throws(() => f.sources.setActive(issuer.card.fingerprint, { active: true, revision: 1, acknowledge: true }), /SOURCE_STATE_CHANGED/);
    f.withdraw(issuer);
    f.sources.setActive(issuer.card.fingerprint, { active: true, revision: 2, acknowledge: true });
    assert.equal(f.sources.status(course()).status, 'withdrawn');
  } finally { f.store.close(); }
});

test('S7.4 learning backup merges compact signed facts without lowering withdrawal state or restoring an active withdrawn choice', () => {
  const source = fixture(), target = fixture(), issuer = identity();
  try {
    source.register(issuer); target.register(issuer);
    const installed = source.adopt(issuer);
    source.p2.selectPack({ packKey: 's74-course@v1', digest: installed.digest, expectedRevision: 0 });
    source.p2.saveProgress({ packKey: 's74-course@v1', lessonId: installed.pack.lessons[0].id, draft: '历史思路', completed: true, acknowledgePractice: true });
    const before = source.p2.exportData();
    source.withdraw(issuer, 1);
    const after = source.p2.exportData();
    target.p2.restoreData(target.p2.validateImport(after));
    assert.equal(target.sources.status(course()).status, 'withdrawn');
    assert.equal(target.p2.snapshot().packSelections?.length, 0);
    assert.equal(target.p2.snapshot().progress[0].draft, '历史思路');
    target.p2.restoreData(target.p2.validateImport(before));
    assert.equal(target.sources.status(course()).status, 'withdrawn');
    source.withdraw(issuer, 3);
    target.p2.restoreData(target.p2.validateImport(source.p2.exportData()));
    target.p2.restoreData(target.p2.validateImport(after));
    assert.equal(target.sources.snapshot().withdrawals[0].sequence, 3);
  } finally { source.store.close(); target.store.close(); }
});

test('S7.4 a backup never automatically registers or trusts an unknown public identity', () => {
  const source = fixture(), target = fixture(), issuer = identity();
  try {
    source.register(issuer); source.adopt(issuer); source.withdraw(issuer);
    target.p2.restoreData(target.p2.validateImport(source.p2.exportData()));
    assert.equal(target.sources.snapshot().sources.length, 0);
    assert.equal(target.sources.status(course()).status, 'unverified');
  } finally { source.store.close(); target.store.close(); }
});

test('S7.4 failure while recording signature proof rolls back content and import receipts together', () => {
  const f = fixture(), issuer = identity();
  try {
    f.register(issuer);
    const originalScope = f.store.scope;
    const broken = { ...f.store, scope: ((name: string) => name === 'learning.content_source_proofs'
      ? { ...originalScope(name), put() { throw Error('INJECTED_PROOF_FAILURE'); } } : originalScope(name)) as typeof f.store.scope };
    const policy = contentSourceService(broken);
    const p2 = p2Service(broken, learningService(broken.scope('learning.profiles'), broken.scope('learning.tasks')), policy);
    const signed = signedCollectionService(broken, policy, contentCollectionService(broken, p2));
    const preview = signed.preview(issuer.collection([course()]));
    assert.throws(() => signed.importCollection({ file: preview.file, fingerprint: preview.fingerprint, acknowledge: true }), /INJECTED_PROOF_FAILURE/);
    assert.ok(!f.p2.snapshot().packs.some(item => item.key === 's74-course@v1'));
    assert.equal(f.store.scope('learning.collection_imports').all().length, 0);
  } finally { f.store.close(); }
});

test('S7.4 source and withdrawal high-water marks survive reopening SQLite', () => {
  const directory = resolve('work/tasks/duli-s74-content-sources-20261116/tmp/tests', randomUUID());
  mkdirSync(directory, { recursive: true });
  const path = resolve(directory, 'study.db'), issuer = identity();
  let f = fixture(path);
  f.register(issuer); f.adopt(issuer); f.withdraw(issuer, 4); f.store.close();
  f = fixture(path);
  try {
    assert.equal(f.sources.snapshot().withdrawals[0].sequence, 4);
    assert.equal(f.sources.status(course()).status, 'withdrawn');
    assert.throws(() => f.signed.preview(issuer.collection([course()])), /SOURCE_CONTENT_WITHDRAWN/);
  } finally { f.store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('S7.4 HTTP source changes invalidate a prior learning-backup preview and original desktop access is enforced', async () => {
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, desktopToken: 's74-owner' });
  const headers = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318', 'x-desktop-session': 's74-owner' };
  const issuer = identity();
  try {
    const denied = await app.inject({ method: 'POST', url: '/api/learning/sources/preview', headers: { host: headers.host }, payload: issuer.card });
    assert.equal(denied.statusCode, 401);
    const backup = (await app.inject({ url: '/api/export', headers })).json();
    const backupPreview = (await app.inject({ method: 'POST', url: '/api/import/preview', headers, payload: backup })).json();
    const sourcePreview = (await app.inject({ method: 'POST', url: '/api/learning/sources/preview', headers, payload: issuer.card })).json();
    const registration = await app.inject({ method: 'POST', url: '/api/learning/sources/register', headers,
      payload: { card: issuer.card, fingerprint: sourcePreview.fingerprint, expectedFingerprint: issuer.card.fingerprint, acknowledge: true } });
    assert.equal(registration.statusCode, 200, registration.body);
    const stale = await app.inject({ method: 'POST', url: '/api/import/confirm', headers, payload: { backup, fingerprint: backupPreview.fingerprint } });
    assert.equal(stale.json().error, 'BACKUP_PREVIEW_CHANGED');
    const preview = (await app.inject({ method: 'POST', url: '/api/learning/sources/collections/preview', headers, payload: issuer.collection([course()]) })).json();
    const imported = await app.inject({ method: 'POST', url: '/api/learning/sources/collections/import', headers,
      payload: { file: preview.file, fingerprint: preview.fingerprint, acknowledge: true } });
    assert.equal(imported.statusCode, 200, imported.body);
  } finally { await app.close(); }
});

test('S7.4 registration and positive re-enablement use the existing local management protection', async () => {
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, desktopToken: 's74-owner' });
  const headers: Record<string, string> = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318',
    'x-desktop-session': 's74-owner', 'x-duli-management-client': randomUUID() };
  const issuer = identity();
  try {
    const state = await app.inject({ url: '/api/founder/state', headers });
    headers.cookie = String(state.headers['set-cookie']).split(';')[0];
    const preview = (await app.inject({ method: 'POST', url: '/api/learning/sources/preview', headers, payload: issuer.card })).json();
    const setup = await app.inject({ method: 'POST', url: '/api/founder/setup', headers,
      payload: { revision: 0, password: 'synthetic-s74-protection', acknowledge: true } });
    assert.equal(setup.statusCode, 200, setup.body);
    const registration = { card: issuer.card, fingerprint: preview.fingerprint,
      expectedFingerprint: issuer.card.fingerprint, acknowledge: true };
    assert.equal((await app.inject({ method: 'POST', url: '/api/learning/sources/register', headers, payload: registration })).statusCode, 401);
    headers['x-duli-management-token'] = setup.json().token;
    assert.equal((await app.inject({ method: 'POST', url: '/api/learning/sources/register', headers, payload: registration })).statusCode, 200);
    delete headers['x-duli-management-token'];
    const path = '/api/learning/sources/' + issuer.card.fingerprint + '/active';
    assert.equal((await app.inject({ method: 'PUT', url: path, headers, payload: { active: false, revision: 1, acknowledge: true } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'PUT', url: path, headers, payload: { active: true, revision: 2, acknowledge: true } })).statusCode, 401);
  } finally { await app.close(); }
});

test('S7.4 a workshop import receipt cannot report renewed success after the generated version is withdrawn', () => {
  const f = fixture();
  const document: WorkshopDocument = { id: randomUUID(), revision: 1,
    createdAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z',
    sources: [], contentHash: 'a'.repeat(64), sourcesDigest: contentHash([]),
    content: { title: '工坊合成材料', kind: 'lecture', goal: '核对原导入回执', targetYear: 2026, scopeNote: '',
      sections: [{ id: randomUUID(), title: '复盘方法', body: '先列出问题。', notes: '再举一个例子。',
        answer: '核对解释是否一致。', explanation: '', support: 'inference', citations: [] }] } };
  const view = (): WorkshopView => ({ document, issues: [], reviews: [], exports: [], history: [], allReviewed: false });
  const workshop = workshopLearningPackService(f.store, { workshop: { view }, learning: f.p2 });
  try {
    const input = { revision: 1, sectionIds: [document.content.sections[0].id], unit: 'accounting', year: 2026,
      version: 'r1', author: '合成作者', regulationAsOf: '2026-11-16', rights: 'original',
      rightsStatement: '本次独立编写的合成方法。', gaps: ['未含专业题库'], minutesPerLesson: 20 };
    const preview = workshop.preview(document.id, input);
    const request = { input, fingerprint: preview.fingerprint, acknowledge: true };
    const imported = workshop.importPack(document.id, request);
    const issuer = identity([preview.pack.id]);
    f.register(issuer);
    const signed = f.signed.preview(issuer.collection([preview.pack]));
    f.signed.importCollection({ file: signed.file, fingerprint: signed.fingerprint, acknowledge: true });
    f.withdraw(issuer, 1, [{ packKey: imported.key, digest: preview.digest, reason: '需修订' }]);
    assert.throws(() => workshop.importPack(document.id, request), /SOURCE_CONTENT_WITHDRAWN/);
  } finally { f.store.close(); }
});

test('S7.4 repeated backup merges cannot accumulate orphan signature proofs beyond the restore format limit', () => {
  const f = fixture(), target = fixture(), issuer = identity();
  try {
    f.register(issuer); target.register(issuer);
    const backup = f.p2.exportData();
    backup.packs = [];
    for (let batch = 0; batch < 2; batch++) {
      backup.sourceFacts = Array.from({ length: 200 }, (_, index) =>
        issuer.collection([course(`unused-${batch}-${index}`)]).statement);
      f.p2.restoreData(f.p2.validateImport(backup));
    }
    assert.equal(f.store.scope('learning.content_source_proofs').all().length, 0);
    f.withdraw(issuer);
    f.adopt(issuer, 'v2');
    const exported = f.p2.exportData();
    assert.equal(exported.sourceFacts.length, 2);
    target.p2.restoreData(target.p2.validateImport(exported));
    assert.equal(target.sources.status(course('v2')).status, 'verified');
    assert.equal(target.sources.snapshot().withdrawals[0].sequence, 1);
  } finally { f.store.close(); target.store.close(); }
});
