import { randomBytes, randomUUID } from 'node:crypto';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { contentSourceService } from '../server/modules/p2/content-sources';
import { contentCollectionService } from '../server/modules/p2/content-collections';
import { signedCollectionService } from '../server/modules/p2/signed-collections';
import { contentUpdateService } from '../server/modules/p2/content-updates';
import { contentIssuerService } from '../server/modules/p2/content-issuer';
import { course } from './content-source-fixtures';
import type { WorkshopDocument, WorkshopView } from '../shared/content-workshop';

export function issuerFixture(path = ':memory:', key = randomBytes(32)) {
  const store = createStore(path), controls = { allowed: true };
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const sources = contentSourceService(store);
  const p2 = p2Service(store, learning, sources);
  const collections = contentCollectionService(store, p2);
  const signed = signedCollectionService(store, sources, collections);
  const updates = contentUpdateService(store, sources, signed, p2);
  let document: WorkshopDocument | undefined;
  const workshop = {
    view(): WorkshopView {
      if (!document) throw Error('NOT_FOUND');
      return { document, issues: [], reviews: [], exports: [], history: [], allReviewed: false };
    },
    state() { return { documents: document ? [{ id: document.id, title: document.content.title,
      revision: document.revision, kind: document.content.kind, updatedAt: document.updatedAt }] : [],
      events: [], candidates: [], runs: [], books: [], textbooksAvailable: false }; },
  };
  const ports = { sources, learning: p2, collections, signed, updates, workshop,
    authorize() { if (!controls.allowed) throw Error('FOUNDER_SESSION_REQUIRED'); } };
  const issuer = contentIssuerService(store, key, ports);
  function create(packIds = ['publisher-course']) {
    const preview = issuer.createPreview({ name: '本机合成发行方', packIds, rightsStatement: '我拥有本次合成学习材料的签发权利。' });
    const request = { input: preview.input, fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true as const };
    return { value: issuer.create(request), request };
  }
  function signVersion(id: string, version = 'v1') {
    const pack = course(version, 'publisher-course');
    pack.lessons[0].body += '\n合成版本 ' + version;
    const preview = issuer.collectionPreview({ mode: 'file', issuerId: id, draft: pack });
    const request = { issuerId: id, collection: preview.collection, fingerprint: preview.fingerprint,
      operationId: randomUUID(), acknowledge: true as const };
    return { result: issuer.signCollection(request), request, pack };
  }
  function update(id: string, recordId: string | null) {
    const preview = issuer.updatePreview({ issuerId: id, collectionRecordId: recordId });
    const request = { input: preview.input, updateId: preview.updateId, createdAt: preview.createdAt,
      fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true as const };
    return { result: issuer.signUpdate(request), request };
  }
  function withdraw(id: string, packKeys = ['publisher-course@v1']) {
    const preview = issuer.withdrawalPreview({ issuerId: id, packKeys, reason: '合成示例修订，请采用新版。' });
    const request = { input: preview.input, fingerprint: preview.fingerprint, operationId: randomUUID(), acknowledge: true as const };
    return { result: issuer.signWithdrawal(request), request };
  }
  function trust(card: ReturnType<typeof create>['value']['card']) {
    const preview = sources.previewCard(card, p2.snapshot().packs);
    sources.register({ card, fingerprint: preview.fingerprint, expectedFingerprint: card.fingerprint,
      acknowledge: true }, () => p2.snapshot().packs);
  }
  return { store, key, controls, ports, p2, sources, collections, signed, updates, issuer, create, signVersion, update, withdraw, trust,
    setDocument(value: WorkshopDocument) { document = value; } };
}
