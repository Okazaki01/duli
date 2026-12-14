import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { representativePack } from '../server/modules/p2/seed';
import { contentCollectionService } from '../server/modules/p2/content-collections';
import { createApp } from '../server/app';
import type { ContentPack } from '../shared/p2-contracts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fixture(path = ':memory:') {
  const store = createStore(path);
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const p2 = p2Service(store, learning);
  const collections = contentCollectionService(store, p2);
  function install(version: string, id = 's73-course') {
    const pack = structuredClone(representativePack);
    pack.id = id;
    pack.version = version;
    const checked = p2.previewImport(pack);
    p2.importPack({ pack, digest: checked.digest, acknowledge: true });
    return checked;
  }
  return { store, p2, collections, install };
}

function collectionRequest(source: ReturnType<typeof fixture>, keys: string[]) {
  const preview = source.collections.previewExport({ title: '原创学习资料集', preparedBy: '合成整理者', packKeys: keys });
  return { collection: preview.collection, fingerprint: preview.fingerprint, acknowledge: true as const };
}

test('S7.3 export preview is read-only and downloads only explicitly selected content with canonical checksums', () => {
  const f = fixture();
  try {
    const selected = f.install('v1');
    f.install('private-version', 'unselected-private-course');
    f.p2.saveProgress({ packKey: selected.key, lessonId: selected.pack.lessons[0].id, completed: true,
      draft: 'PRIVATE_PERSONAL_DRAFT', acknowledgePractice: true });
    const request = collectionRequest(f, [selected.key]);
    const file = f.collections.exportCollection(request);
    assert.deepEqual(JSON.parse(file.contents), request.collection);
    assert.equal(request.collection.entries.length, 1);
    const entry = request.collection.entries[0];
    assert.equal(entry.sha256, hash(entry.pack));
    assert.equal(entry.bytes, Buffer.byteLength(JSON.stringify(entry.pack)));
    assert.equal(entry.pack.review.status, selected.pack.review.status);
    assert.ok(!file.contents.includes('PRIVATE_PERSONAL_DRAFT'));
    assert.ok(!file.contents.includes('unselected-private-course'));
    assert.equal(f.store.scope('learning.collection_imports').all().length, 0);
    assert.deepEqual(f.p2.snapshot().packSelections, []);
  } finally { f.store.close(); }
});

test('S7.3 preview rejects tampered content, sizes, keys, duplicates and unsupported declarations before any write', () => {
  const source = fixture(), target = fixture();
  try {
    const installed = source.install('v1');
    const request = collectionRequest(source, [installed.key]);
    for (const field of ['key', 'sha256', 'bytes', 'body'] as const) {
      const changed = structuredClone(request.collection);
      if (field === 'body') changed.entries[0].pack.lessons[0].body += '篡改正文';
      else if (field === 'bytes') changed.entries[0].bytes++;
      else changed.entries[0][field] = field === 'key' ? 'other@v1' : '0'.repeat(64);
      assert.throws(() => target.collections.previewImport(changed), /COLLECTION_CHECKSUM_MISMATCH/);
    }
    assert.throws(() => target.collections.previewImport({ ...request.collection, formatVersion: 2 }));
    assert.throws(() => target.collections.previewImport({ ...request.collection, extra: 'unknown' }));
    assert.throws(() => target.collections.previewImport({ ...request.collection, entries: [...request.collection.entries, request.collection.entries[0]] }), /COLLECTION_DUPLICATE_ENTRY/);
    assert.equal(target.p2.snapshot().packs.length, 2);
  } finally { source.store.close(); target.store.close(); }
});

test('S7.3 a changed preview cannot be confirmed and the whole collection imports atomically with stable retries', () => {
  const source = fixture(), target = fixture();
  try {
    const first = source.install('v1'), second = source.install('v2');
    const request = collectionRequest(source, [first.key, second.key]);
    const preview = target.collections.previewImport(request.collection);
    assert.equal(preview.added, 2);
    const changed = structuredClone(request);
    changed.collection.preparedBy = '不同整理者';
    assert.throws(() => target.collections.importCollection(changed), /COLLECTION_PREVIEW_CHANGED/);
    assert.equal(target.p2.snapshot().packs.length, 2);
    const result = target.collections.importCollection(request);
    assert.equal(result.added, 2);
    assert.equal(result.reused, false);
    assert.deepEqual(target.collections.importCollection(request), { ...result, reused: true });
    assert.equal(target.p2.snapshot().packs.length, 4);
    assert.deepEqual(target.p2.snapshot().packSelections, []);
  } finally { source.store.close(); target.store.close(); }
});

test('S7.3 one conflicting version prevents every new pack in the batch and leaves preferences and drafts intact', () => {
  const source = fixture(), target = fixture();
  try {
    const first = source.install('v1'), second = source.install('v2');
    const installed = target.install('v1');
    target.p2.selectPack({ packKey: installed.key, digest: installed.digest, expectedRevision: 0 });
    target.p2.saveProgress({ packKey: installed.key, lessonId: installed.pack.lessons[0].id,
      draft: '原学习草稿', completed: true, acknowledgePractice: true });
    const request = collectionRequest(source, [second.key, first.key]);
    const last = request.collection.entries[1];
    last.pack.lessons[0].body += '同版本不同正文';
    last.sha256 = hash(last.pack);
    last.bytes = Buffer.byteLength(JSON.stringify(last.pack));
    request.fingerprint = hash(request.collection);
    assert.throws(() => target.collections.importCollection(request), /CONTENT_VERSION_CONFLICT/);
    assert.ok(!target.p2.snapshot().packs.some(item => item.key === second.key));
    assert.equal(target.p2.snapshot().progress[0].draft, '原学习草稿');
    assert.equal(target.p2.snapshot().packSelections?.[0].packKey, installed.key);
  } finally { source.store.close(); target.store.close(); }
});

test('S7.3 injected receipt failure rolls back the entire collection and all new pack writes', () => {
  const source = fixture(), target = fixture();
  try {
    const first = source.install('v1'), second = source.install('v2');
    const request = collectionRequest(source, [first.key, second.key]);
    const realScope = target.store.scope;
    const brokenStore = { ...target.store, scope: ((name: string) => name === 'learning.collection_imports'
      ? { ...realScope(name), put() { throw Error('INJECTED_RECEIPT_FAILURE'); } }
      : realScope(name)) as typeof target.store.scope };
    const collections = contentCollectionService(brokenStore, target.p2);
    assert.throws(() => collections.importCollection(request), /INJECTED_RECEIPT_FAILURE/);
    assert.equal(target.p2.snapshot().packs.length, 2);
    assert.equal(realScope('learning.collection_imports').all().length, 0);
  } finally { source.store.close(); target.store.close(); }
});

test('S7.3 imported versions, receipts and original learning records survive a SQLite restart', () => {
  const directory = resolve('work/tasks/duli-s73-content-collection-20261116/tmp/tests', randomUUID());
  mkdirSync(directory, { recursive: true });
  const source = fixture(), path = resolve(directory, 'study.db');
  let target = fixture(path);
  const first = source.install('v1'), request = collectionRequest(source, [first.key]);
  target.collections.importCollection(request);
  target.store.close();
  target = fixture(path);
  try {
    assert.equal(target.collections.importCollection(request).reused, true);
    assert.equal(target.p2.exportData().packs.filter(pack => pack.id === first.pack.id).length, 1);
  } finally { source.store.close(); target.store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('S7.3 a batch exceeding the existing library capacity is rejected during preview', () => {
  const source = fixture(), target = fixture();
  try {
    for (let index = 0; index < 97; index++) target.install('v1', 'filled-' + index);
    const first = source.install('v1'), second = source.install('v2');
    const request = collectionRequest(source, [first.key, second.key]);
    assert.throws(() => target.collections.previewImport(request.collection), /CONTENT_LIMIT_REACHED/);
    assert.equal(target.p2.snapshot().packs.length, 99);
    assert.throws(() => source.collections.previewExport({ title: '重复目录', preparedBy: '合成整理者', packKeys: Array(21).fill(first.key) }));
  } finally { source.store.close(); target.store.close(); }
});

test('S7.3 pretty-printed collection size and individual pack limits are enforced', () => {
  const f = fixture();
  try {
    const keys: string[] = [];
    for (let index = 0; index < 20; index++) {
      const pack: ContentPack = structuredClone(representativePack);
      pack.id = 'large-course-' + index;
      pack.lessons = Array.from({ length: 13 }, (_, lessonIndex) => ({ ...pack.lessons[0],
        id: 'material-' + lessonIndex, relatedIds: [], body: 'a'.repeat(12000),
        example: 'b'.repeat(12000), referenceAnswer: 'c'.repeat(12000) }));
      pack.coverage = [{ unit: pack.lessons[0].unit, covered: [pack.lessons[0].chapter], gaps: ['未含其他章节'] }];
      const checked = f.p2.previewImport(pack);
      f.p2.importPack({ pack, digest: checked.digest, acknowledge: true });
      keys.push(checked.key);
    }
    assert.throws(() => f.collections.previewExport({ title: '超大资料集', preparedBy: '合成整理者', packKeys: keys }), /COLLECTION_TOO_LARGE/);
    const smaller = f.collections.previewExport({ title: '适量资料集', preparedBy: '合成整理者', packKeys: keys.slice(0, 2) });
    assert.equal(smaller.collection.entries.length, 2);
  } finally { f.store.close(); }
});

test('S7.3 normal HTTP entry points enforce local access and transfer a verified collection to another profile', async () => {
  const source = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, desktopToken: 's73-owner' });
  const target = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, desktopToken: 's73-owner' });
  const headers = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318', 'x-desktop-session': 's73-owner' };
  try {
    const pack = { ...structuredClone(representativePack), id: 's73-http-course' };
    const checked = await source.inject({ method: 'POST', url: '/api/learning/content/preview', headers, payload: pack });
    await source.inject({ method: 'POST', url: '/api/learning/content/import', headers,
      payload: { pack, digest: checked.json().digest, acknowledge: true } });
    const payload = { title: 'HTTP资料集', preparedBy: '合成整理者', packKeys: [checked.json().key] };
    const denied = await source.inject({ method: 'POST', url: '/api/learning/collections/export/preview',
      headers: { host: headers.host }, payload });
    assert.equal(denied.statusCode, 401);
    const preview = await source.inject({ method: 'POST', url: '/api/learning/collections/export/preview', headers, payload });
    assert.equal(preview.statusCode, 200, preview.body);
    const request = { collection: preview.json().collection, fingerprint: preview.json().fingerprint, acknowledge: true };
    const exported = await source.inject({ method: 'POST', url: '/api/learning/collections/export', headers, payload: request });
    assert.equal(exported.statusCode, 200, exported.body);
    const collection = JSON.parse(exported.json().contents);
    const incoming = await target.inject({ method: 'POST', url: '/api/learning/collections/preview', headers, payload: collection });
    assert.equal(incoming.json().added, 1);
    const imported = await target.inject({ method: 'POST', url: '/api/learning/collections/import', headers,
      payload: { collection, fingerprint: incoming.json().fingerprint, acknowledge: true } });
    assert.equal(imported.statusCode, 200, imported.body);
    assert.equal(imported.json().added, 1);
    const backup = (await target.inject({ url: '/api/export', headers })).json();
    assert.ok(backup.p2Data.packs.some((entry: ContentPack) => entry.id === pack.id));
  } finally { await source.close(); await target.close(); }
});
