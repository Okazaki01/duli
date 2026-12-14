import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { issuerFixture } from './content-issuer-fixtures';
import { course } from './content-source-fixtures';
import { contentHash, contentSignatureDomain } from '../server/modules/p2/content-sources';
import { contentIssuerService } from '../server/modules/p2/content-issuer';
import { contentUpdateService } from '../server/modules/p2/content-updates';
import { unseal } from '../server/modules/model-gateway/security';
import { createApp } from '../server/app';
import type { SignedUpdate } from '../shared/content-issuer';
import type { WorkshopDocument } from '../shared/content-workshop';

function adopt(target: ReturnType<typeof issuerFixture>, file: SignedUpdate) {
  const preview = target.updates.preview(file);
  const request = { file: preview.file, fingerprint: preview.fingerprint, acknowledge: true as const };
  return { result: target.updates.importUpdate(request), request };
}

test('S7.5 identity creation is preview-bound, idempotent and exposes only public state', () => {
  const f = issuerFixture();
  try {
    const created = f.create();
    assert.equal(f.issuer.create(created.request).id, created.value.id);
    assert.equal(f.issuer.snapshot().issuers.length, 1);
    assert.equal(f.sources.snapshot().sources.length, 1);
    assert.equal(f.sources.snapshot().withdrawals[0].sequence, 1);
    assert.equal(f.sources.snapshot().withdrawals[0].entries.length, 0);
    assert.ok(!JSON.stringify(f.issuer.snapshot()).includes('encryptedPrivateKey'));
    assert.ok(!JSON.stringify(f.p2.exportData()).includes('encryptedPrivateKey'));
    assert.throws(() => f.issuer.createPreview({ name: '其他来源', packIds: ['publisher-course'], rightsStatement: '合成权利声明' }), /ISSUER_SCOPE_OCCUPIED/);
    assert.throws(() => f.issuer.create({ ...created.request, input: { ...created.request.input, name: '替换名称' } }), /IDEMPOTENCY_CONFLICT/);
    const row = f.store.scope<{ encryptedPrivateKey: string }>('learning.issuer_private').get(created.value.id)!;
    assert.throws(() => unseal(row.encryptedPrivateKey, randomBytes(32), `DULI_ISSUER_V1/${created.value.id}`));
  } finally { f.store.close(); }
});

test('S7.5 an original unsigned package can be initially signed after self-registration', () => {
  const f = issuerFixture();
  try {
    const pack = course('v1', 'publisher-course');
    const checked = f.p2.previewImport(pack);
    f.p2.importPack({ pack, digest: checked.digest, acknowledge: true });
    const created = f.create();
    assert.equal(f.sources.status(pack).status, 'signature_missing');
    const preview = f.issuer.collectionPreview({ mode: 'library', issuerId: created.value.id,
      title: '首次签发', packKeys: [checked.key] });
    const request = { issuerId: created.value.id, collection: preview.collection, fingerprint: preview.fingerprint,
      operationId: randomUUID(), acknowledge: true };
    const result = f.issuer.signCollection(request);
    assert.equal(f.sources.status(pack).status, 'verified');
    assert.equal(f.issuer.signCollection(request).contents, result.contents);
    assert.equal(f.issuer.snapshot().issuers[0].issued.length, 1);
  } finally { f.store.close(); }
});

test('S7.5 file draft signing checks exact source scope and immutable version history', () => {
  const f = issuerFixture();
  try {
    const created = f.create(), first = f.signVersion(created.value.id);
    assert.ok(JSON.parse(first.result.contents).statement.signatureBase64);
    const changed = structuredClone(first.pack);
    changed.lessons[0].body += '替换已有版本';
    assert.throws(() => f.issuer.collectionPreview({ mode: 'file', issuerId: created.value.id, draft: changed }), /ISSUER_VERSION_CONFLICT/);
    assert.throws(() => f.issuer.collectionPreview({ mode: 'file', issuerId: created.value.id,
      draft: course('v1', 'outside-scope') }), /ISSUER_SCOPE_DENIED/);
    assert.equal(f.signVersion(created.value.id, 'v2').result.reused, false);
  } finally { f.store.close(); }
});

test('S7.5 final private signing operations recheck management authorization after preview', () => {
  const f = issuerFixture();
  try {
    const created = f.create();
    const preview = f.issuer.collectionPreview({ mode: 'file', issuerId: created.value.id, draft: course('v1', 'publisher-course') });
    f.controls.allowed = false;
    assert.throws(() => f.issuer.signCollection({ issuerId: created.value.id, collection: preview.collection,
      fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true }), /FOUNDER_SESSION_REQUIRED/);
    assert.equal(f.issuer.snapshot().collections.length, 0);
  } finally { f.store.close(); }
});

test('S7.5 a failed identity commit rolls back registration and the initial signed notice', () => {
  const f = issuerFixture();
  try {
    const scope = f.store.scope;
    const broken = { ...f.store, scope: ((name: string) => name === 'learning.issuer_private'
      ? { ...scope(name), put() { throw Error('INJECTED_IDENTITY_FAILURE'); } } : scope(name)) as typeof f.store.scope };
    const service = contentIssuerService(broken, f.key, f.ports);
    const preview = service.createPreview({ name: '合成失败身份', packIds: ['publisher-course'], rightsStatement: '合成权利声明' });
    assert.throws(() => service.create({ input: preview.input, fingerprint: preview.fingerprint,
      operationId: randomUUID(), acknowledge: true }), /INJECTED_IDENTITY_FAILURE/);
    assert.equal(f.sources.snapshot().sources.length, 0);
    assert.equal(f.sources.snapshot().withdrawals.length, 0);
  } finally { f.store.close(); }
});

test('S7.5 a final signing-receipt failure rolls back generated material and public proof', () => {
  const f = issuerFixture();
  try {
    const created = f.create(), scope = f.store.scope;
    const broken = { ...f.store, scope: ((name: string) => name === 'learning.issuer_operations'
      ? { ...scope(name), put() { throw Error('INJECTED_SIGNING_FAILURE'); } } : scope(name)) as typeof f.store.scope };
    const service = contentIssuerService(broken, f.key, f.ports);
    const preview = service.collectionPreview({ mode: 'file', issuerId: created.value.id, draft: course('v1', 'publisher-course') });
    assert.throws(() => service.signCollection({ issuerId: created.value.id, collection: preview.collection,
      fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true }), /INJECTED_SIGNING_FAILURE/);
    assert.ok(!f.p2.snapshot().packs.some(item => item.pack.id === 'publisher-course'));
    assert.equal(f.issuer.snapshot().collections.length, 0);
    assert.equal(f.store.scope('learning.content_source_proofs').all().length, 0);
  } finally { f.store.close(); }
});

test('S7.5 withdrawal signing increments the local high-water mark and does not re-sign duplicate operations', () => {
  const f = issuerFixture();
  try {
    const created = f.create();
    f.signVersion(created.value.id);
    f.signVersion(created.value.id, 'v2');
    const first = f.withdraw(created.value.id);
    assert.equal(f.sources.snapshot().withdrawals[0].sequence, 2);
    assert.equal(f.issuer.signWithdrawal(first.request).contents, first.result.contents);
    f.withdraw(created.value.id, ['publisher-course@v2']);
    assert.equal(f.sources.snapshot().withdrawals[0].sequence, 3);
    assert.equal(f.sources.snapshot().withdrawals[0].entries.length, 2);
    const historical = f.issuer.signWithdrawal(first.request);
    assert.equal(historical.historical, true);
    assert.equal(historical.currentWithdrawalSequence, 3);
  } finally { f.store.close(); }
});

test('S7.5 competing withdrawal previews cannot reuse the same sequence for different final notices', () => {
  const f = issuerFixture();
  try {
    const created = f.create();
    f.signVersion(created.value.id); f.signVersion(created.value.id, 'v2');
    const preview = f.issuer.withdrawalPreview({ issuerId: created.value.id, packKeys: ['publisher-course@v2'], reason: '第二版也待修订' });
    f.withdraw(created.value.id);
    assert.throws(() => f.issuer.signWithdrawal({ input: preview.input, fingerprint: preview.fingerprint,
      operationId: randomUUID(), acknowledge: true }), /ISSUER_PREVIEW_CHANGED/);
    assert.equal(f.sources.snapshot().withdrawals[0].sequence, 2);
  } finally { f.store.close(); }
});

test('S7.5 old material and update receipt retries are checked against subsequent withdrawal state', () => {
  const f = issuerFixture();
  try {
    const created = f.create(), signed = f.signVersion(created.value.id);
    const update = f.update(created.value.id, signed.result.recordId);
    f.withdraw(created.value.id);
    assert.throws(() => f.issuer.signCollection(signed.request), /SOURCE_CONTENT_WITHDRAWN/);
    assert.throws(() => f.issuer.signUpdate(update.request), /SOURCE_CONTENT_WITHDRAWN/);
    const current = f.update(created.value.id, null);
    assert.equal(JSON.parse(current.result.contents).collection, null);
    assert.equal(f.issuer.signUpdate(current.request).contents, current.result.contents);
  } finally { f.store.close(); }
});

test('S7.5 update composition is signed as a whole and unknown recipients must register the source first', () => {
  const publisher = issuerFixture(), receiver = issuerFixture();
  try {
    const created = publisher.create(), signed = publisher.signVersion(created.value.id);
    const update = JSON.parse(publisher.update(created.value.id, signed.result.recordId).result.contents) as SignedUpdate;
    assert.throws(() => receiver.updates.preview(update), /SOURCE_UNKNOWN/);
    receiver.trust(created.value.card);
    const removed = structuredClone(update); removed.collection = null;
    assert.throws(() => receiver.updates.preview(removed), /CONTENT_UPDATE_INVALID/);
    publisher.withdraw(created.value.id);
    const substituted = structuredClone(update);
    substituted.withdrawal = publisher.sources.currentWithdrawal(created.value.card.fingerprint)!;
    assert.throws(() => receiver.updates.preview(substituted), /CONTENT_UPDATE_INVALID/);
    assert.equal(receiver.sources.snapshot().withdrawals.length, 0);
  } finally { publisher.store.close(); receiver.store.close(); }
});

test('S7.5 receiver applies withdrawal and the new version atomically and retains original learning records', () => {
  const publisher = issuerFixture(), receiver = issuerFixture();
  try {
    const created = publisher.create(), first = publisher.signVersion(created.value.id);
    receiver.trust(created.value.card);
    adopt(receiver, JSON.parse(publisher.update(created.value.id, first.result.recordId).result.contents));
    receiver.p2.saveProgress({ packKey: 'publisher-course@v1', lessonId: first.pack.lessons[0].id,
      draft: '原版本已保存思路', completed: true, acknowledgePractice: true });
    const second = publisher.signVersion(created.value.id, 'v2');
    publisher.withdraw(created.value.id);
    const file = JSON.parse(publisher.update(created.value.id, second.result.recordId).result.contents) as SignedUpdate;
    const preview = receiver.updates.preview(file);
    assert.equal(preview.withdrawalSequence, 2);
    assert.deepEqual(preview.affectedKeys, ['publisher-course@v1']);
    const scope = receiver.store.scope;
    const broken = { ...receiver.store, scope: ((name: string) => name === 'learning.content_updates'
      ? { ...scope(name), put() { throw Error('INJECTED_UPDATE_FAILURE'); } } : scope(name)) as typeof receiver.store.scope };
    const updates = contentUpdateService(broken, receiver.sources, receiver.signed, receiver.p2);
    const request = { file, fingerprint: preview.fingerprint, acknowledge: true as const };
    assert.throws(() => updates.importUpdate(request), /INJECTED_UPDATE_FAILURE/);
    assert.equal(receiver.sources.snapshot().withdrawals[0].sequence, 1);
    assert.ok(!receiver.p2.snapshot().packs.some(item => item.key === 'publisher-course@v2'));
    assert.equal(receiver.updates.importUpdate(request).added, 1);
    assert.equal(receiver.updates.importUpdate(request).reused, true);
    assert.equal(receiver.sources.status(first.pack).status, 'withdrawn');
    assert.equal(receiver.sources.status(second.pack).status, 'verified');
    assert.equal(receiver.p2.snapshot().progress[0].draft, '原版本已保存思路');
  } finally { publisher.store.close(); receiver.store.close(); }
});

test('S7.5 receiver rejects a correctly signed update that withdraws its own supplied content', () => {
  const publisher = issuerFixture(), receiver = issuerFixture();
  try {
    const created = publisher.create(), first = publisher.signVersion(created.value.id);
    const original = JSON.parse(publisher.update(created.value.id, first.result.recordId).result.contents) as SignedUpdate;
    publisher.withdraw(created.value.id);
    const withdrawal = publisher.sources.currentWithdrawal(created.value.card.fingerprint)!;
    const row = publisher.store.scope<{ encryptedPrivateKey: string }>('learning.issuer_private').get(created.value.id)!;
    const key = createPrivateKey({ key: Buffer.from(unseal(row.encryptedPrivateKey, publisher.key, `DULI_ISSUER_V1/${created.value.id}`), 'base64'), format: 'der', type: 'pkcs8' });
    const payload = Buffer.from(JSON.stringify({ kind: 'update', formatVersion: 1,
      sourceFingerprint: created.value.card.fingerprint, updateId: randomUUID(), createdAt: new Date().toISOString(),
      collectionHash: contentHash(original.collection), withdrawalHash: contentHash(withdrawal), withdrawalSequence: 2 }));
    const file = { ...original, withdrawal, statement: { sourceFingerprint: created.value.card.fingerprint,
      payloadBase64: payload.toString('base64url'), signatureBase64: sign(null,
        Buffer.concat([Buffer.from(contentSignatureDomain), payload]), key).toString('base64url') } };
    receiver.trust(created.value.card);
    assert.throws(() => receiver.updates.preview(file), /CONTENT_UPDATE_CONFLICT/);
    assert.equal(receiver.sources.snapshot().withdrawals.length, 0);
  } finally { publisher.store.close(); receiver.store.close(); }
});

test('S7.5 stored key and ledger reopen under the original vault, while a different vault cannot sign new output', () => {
  const directory = resolve('work/tasks/duli-s75-content-issuer-20261116/tmp/tests', randomUUID());
  mkdirSync(directory, { recursive: true });
  const path = resolve(directory, 'study.db'), vaultKey = randomBytes(32);
  let f = issuerFixture(path, vaultKey);
  const created = f.create(); f.signVersion(created.value.id); f.store.close();
  f = issuerFixture(path, vaultKey);
  f.signVersion(created.value.id, 'v2'); f.store.close();
  f = issuerFixture(path, randomBytes(32));
  try {
    assert.throws(() => f.signVersion(created.value.id, 'v3'), /ISSUER_KEY_UNAVAILABLE/);
    assert.equal(f.issuer.snapshot().issuers.length, 1);
    assert.equal(f.issuer.snapshot().issuers[0].issued.length, 2);
  } finally { f.store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('S7.5 workshop signing bypasses unsigned adoption only for the owning issuer and rejects a stale document preview', () => {
  const f = issuerFixture(), documentId = randomUUID();
  const document: WorkshopDocument = { id: documentId, revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    sources: [], sourcesDigest: contentHash([]), contentHash: 'a'.repeat(64), content: { title: '工坊签发演练', kind: 'lecture', goal: '复盘方法', targetYear: 2026, scopeNote: '',
      sections: [{ id: randomUUID(), title: '复盘方法', body: '先写出问题。', notes: '再写出解释。', answer: '核对解释。', explanation: '', support: 'inference', citations: [] }] } };
  try {
    f.setDocument(document);
    const created = f.create(['workshop-' + documentId]);
    const input = { revision: 1, sectionIds: [document.content.sections[0].id], unit: 'accounting', year: 2026, version: 'r1', author: '合成作者',
      regulationAsOf: '2026-11-16', rights: 'original', rightsStatement: '本人合成方法内容。', gaps: ['未含专业题库'], minutesPerLesson: 20 };
    const preview = f.issuer.collectionPreview({ mode: 'workshop', issuerId: created.value.id, documentId, input });
    const request = { issuerId: created.value.id, collection: preview.collection, workshopBinding: preview.workshopBinding,
      fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true };
    f.setDocument({ ...document, revision: 2 });
    assert.throws(() => f.issuer.signCollection(request), /WORKSHOP_CHANGED/);
    f.setDocument(document);
    assert.equal(f.issuer.signCollection(request).reused, false);
    f.setDocument({ ...document, revision: 3 });
    assert.equal(f.issuer.signCollection(request).reused, true);
    assert.equal(f.p2.snapshot().sourceStatuses?.find(item => item.key === 'workshop-' + documentId + '@r1')?.status, 'verified');
  } finally { f.store.close(); }
});

test('S7.5 original HTTP entry points enforce desktop access and management protection for private signing', async () => {
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, desktopToken: 's75-owner' });
  const headers: Record<string, string> = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318', 'x-desktop-session': 's75-owner', 'x-duli-management-client': randomUUID() };
  try {
    assert.equal((await app.inject({ url: '/api/learning/issuers', headers: { host: headers.host } })).statusCode, 401);
    const initial = await app.inject({ url: '/api/founder/state', headers });
    headers.cookie = String(initial.headers['set-cookie']).split(';')[0];
    const preview = (await app.inject({ method: 'POST', url: '/api/learning/issuers/create/preview', headers,
      payload: { name: 'HTTP合成发行身份', packIds: ['publisher-course'], rightsStatement: '合成内容的签发权利。' } })).json();
    const setup = (await app.inject({ method: 'POST', url: '/api/founder/setup', headers,
      payload: { revision: 0, password: 'synthetic-s75-protection', acknowledge: true } })).json();
    const payload = { input: preview.input, fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true };
    assert.equal((await app.inject({ method: 'POST', url: '/api/learning/issuers/create', headers, payload })).statusCode, 401);
    headers['x-duli-management-token'] = setup.token;
    const created = await app.inject({ method: 'POST', url: '/api/learning/issuers/create', headers, payload });
    assert.equal(created.statusCode, 200, created.body);
    const publicState = (await app.inject({ url: '/api/learning/issuers', headers })).json();
    assert.equal(publicState.issuers.length, 1);
    assert.ok(!JSON.stringify(publicState).includes('encryptedPrivateKey'));
  } finally { await app.close(); }
});
