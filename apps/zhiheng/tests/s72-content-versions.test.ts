import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { createStore } from '../server/storage';
import { learningService } from '../server/modules/learning';
import { p2Service } from '../server/modules/p2';
import { compareContentPacks } from '../server/modules/p2/content-versions';
import { representativePack } from '../server/modules/p2/seed';
import { createApp } from '../server/app';

function fixture(path = ':memory:') {
  const store = createStore(path);
  const learning = learningService(store.scope('learning.profiles'), store.scope('learning.tasks'));
  const p2 = p2Service(store, learning);
  function install(version: string, year = 2026) {
    const pack = structuredClone(representativePack);
    pack.id = 's72-course';
    pack.version = version;
    pack.year = year;
    const preview = p2.previewImport(pack);
    p2.importPack({ pack, digest: preview.digest, acknowledge: true });
    return preview;
  }
  return { store, p2, install };
}

test('S7.2 comparison exposes exact metadata, lesson additions, removals, edits and shared order changes', () => {
  const before = structuredClone(representativePack);
  const after = structuredClone(before);
  after.version = 'release-two';
  after.year = 2027;
  after.regulationAsOf = '2027-01-01';
  after.source.rightsStatement = '本轮新增合成授权声明';
  after.lessons[0].body += '\n明确新增的正文';
  after.lessons[0].referenceAnswer = '改版参考答案';
  after.lessons.splice(1, 1);
  after.lessons.push({ ...after.lessons[0], id: 'new-lesson', title: '新增材料' });
  [after.lessons[0], after.lessons[1]] = [after.lessons[1], after.lessons[0]];
  const comparison = compareContentPacks(before, after);
  assert.deepEqual(comparison.counts, { added: 1, removed: 1, changed: 1, unchanged: before.lessons.length - 2 });
  assert.equal(comparison.lessonOrderChanged, true);
  assert.equal(comparison.metadata.find(item => item.field === 'year')?.after, '2027');
  assert.equal(comparison.metadata.find(item => item.field === 'regulationAsOf')?.before, before.regulationAsOf);
  const changed = comparison.lessons.find(item => item.id === before.lessons[0].id)!;
  assert.equal(changed.fields.find(item => item.field === 'body')?.before, before.lessons[0].body);
  assert.equal(changed.fields.find(item => item.field === 'referenceAnswer')?.after, '改版参考答案');
  assert.equal(comparison.lessons.find(item => item.status === 'removed')?.before?.id, before.lessons[1].id);
  assert.equal(comparison.lessons.find(item => item.status === 'added')?.after?.title, '新增材料');
  assert.throws(() => compareContentPacks(before, { ...after, id: 'unrelated' }), /CONTENT_FAMILY_MISMATCH/);
});

test('S7.2 comparison uses stable lesson IDs and does not treat renames or insertion alone as reorder', () => {
  const before = structuredClone(representativePack);
  const after = structuredClone(before);
  after.version = 'anything';
  after.lessons[0].title = '改名后的同一材料';
  after.lessons.unshift({ ...after.lessons[0], id: 'inserted' });
  const result = compareContentPacks(before, after);
  assert.equal(result.lessonOrderChanged, false);
  assert.equal(result.counts.changed, 1);
  assert.equal(result.counts.added, 1);
  assert.equal(result.counts.removed, 0);
});

test('S7.2 importing or comparing versions does not choose one and each year has an independent preference', () => {
  const f = fixture();
  try {
    const first = f.install('z-old'), second = f.install('a-new'), nextYear = f.install('2027', 2027);
    assert.deepEqual(f.p2.snapshot().packSelections, []);
    f.p2.compareVersions({ fromKey: first.key, toKey: second.key });
    assert.deepEqual(f.p2.snapshot().packSelections, []);
    f.p2.selectPack({ packKey: second.key, digest: second.digest, expectedRevision: 0 });
    f.p2.selectPack({ packKey: nextYear.key, digest: nextYear.digest, expectedRevision: 0 });
    assert.deepEqual(f.p2.snapshot().packSelections?.map(item => item.packKey), [second.key, nextYear.key]);
    assert.throws(() => f.p2.selectPack({ packKey: first.key, digest: '0'.repeat(64), expectedRevision: 1 }), /CONTENT_PREVIEW_CHANGED/);
    assert.throws(() => f.p2.compareVersions({ fromKey: first.key, toKey: 'absent@v1' }), /CONTENT_NOT_FOUND/);
  } finally { f.store.close(); }
});

test('S7.2 repeated preference saves are stable while stale different choices cannot overwrite another window', () => {
  const f = fixture();
  try {
    const first = f.install('v1'), second = f.install('v2');
    const request = { packKey: first.key, digest: first.digest, expectedRevision: 0 };
    const one = f.p2.selectPack(request);
    assert.equal(one.revision, 1);
    assert.equal(f.p2.selectPack(request).reused, true);
    f.p2.selectPack({ packKey: second.key, digest: second.digest, expectedRevision: 1 });
    assert.throws(() => f.p2.selectPack(request), /CONTENT_SELECTION_CHANGED/);
    assert.equal(f.p2.snapshot().packSelections?.[0].packKey, second.key);
  } finally { f.store.close(); }
});

test('S7.2 changing preferred version preserves separate lesson drafts and self-assessment', () => {
  const f = fixture();
  try {
    const first = f.install('v1'), second = f.install('v2');
    const lessonId = first.pack.lessons[0].id;
    f.p2.saveProgress({ packKey: first.key, lessonId, draft: '旧版思路', completed: true, acknowledgePractice: true });
    f.p2.selectPack({ packKey: second.key, digest: second.digest, expectedRevision: 0 });
    assert.equal(f.p2.snapshot().progress.length, 1);
    f.p2.saveProgress({ packKey: second.key, lessonId, draft: '新版重新复盘', completed: false, acknowledgePractice: true });
    f.p2.selectPack({ packKey: first.key, digest: first.digest, expectedRevision: 1 });
    assert.deepEqual(f.p2.snapshot().progress.map(item => [item.packKey, item.draft, item.completed]),
      [[first.key, '旧版思路', true], [second.key, '新版重新复盘', false]]);
  } finally { f.store.close(); }
});

test('S7.2 backup carries choices, rejects invalid references and preserves an existing local choice', () => {
  const source = fixture(), target = fixture();
  try {
    const first = source.install('v1'), second = source.install('v2');
    source.p2.selectPack({ packKey: second.key, digest: second.digest, expectedRevision: 0 });
    const backup = source.p2.exportData();
    target.p2.restoreData(target.p2.validateImport(backup));
    assert.equal(target.p2.snapshot().packSelections?.[0].packKey, second.key);
    target.p2.selectPack({ packKey: first.key, digest: first.digest, expectedRevision: 1 });
    target.p2.restoreData(target.p2.validateImport(backup));
    assert.equal(target.p2.snapshot().packSelections?.[0].packKey, first.key);
    const oldBackup: Record<string, unknown> = { ...backup };
    delete oldBackup.selections;
    assert.deepEqual(target.p2.validateImport(oldBackup).selections, []);
    target.p2.restoreData(target.p2.validateImport(oldBackup));
    assert.equal(target.p2.snapshot().packSelections?.[0].packKey, first.key);
    const invalid = structuredClone(backup);
    invalid.selections[0].year = 2027;
    assert.throws(() => target.p2.validateImport(invalid), /BACKUP_CONFLICT/);
    const duplicate = structuredClone(backup);
    duplicate.selections.push(duplicate.selections[0]);
    assert.throws(() => target.p2.validateImport(duplicate), /BACKUP_DUPLICATE_RECORD/);
  } finally { source.store.close(); target.store.close(); }
});

test('S7.2 SQLite restart retains preferred version and its revision', () => {
  const directory = resolve('work/tasks/duli-s72-content-versions-20261115/tmp/tests', randomUUID());
  mkdirSync(directory, { recursive: true });
  const path = resolve(directory, 'study.db');
  let f = fixture(path);
  const installed = f.install('named-version');
  f.p2.selectPack({ packKey: installed.key, digest: installed.digest, expectedRevision: 0 });
  f.store.close();
  f = fixture(path);
  try {
    assert.equal(f.p2.snapshot().packSelections?.[0].packKey, installed.key);
    assert.equal(f.p2.selectPack({ packKey: installed.key, digest: installed.digest, expectedRevision: 0 }).reused, true);
  } finally { f.store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('S7.2 normal HTTP protects preferences and invalidates a backup preview when the choice changes', async () => {
  const app = await createApp({ dataPath: ':memory:', vaultKey: randomBytes(32), port: 4318, desktopToken: 's72-owner' });
  const headers = { host: '127.0.0.1:4318', origin: 'http://127.0.0.1:4318', 'x-desktop-session': 's72-owner' };
  async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) {
    const response = await app.inject({ method, url: '/api' + url, headers, payload });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  try {
    const state = await call('GET', '/state');
    const first = state.p2.packs[0];
    const request = { packKey: first.key, digest: first.digest, expectedRevision: 0 };
    assert.equal((await app.inject({ method: 'PUT', url: '/api/learning/content/selection',
      headers: { host: headers.host }, payload: request })).statusCode, 401);
    const comparison = await call('POST', '/learning/content/compare', { fromKey: first.key, toKey: first.key });
    assert.equal(comparison.counts.unchanged, first.pack.lessons.length);
    const backup = await call('GET', '/export');
    const preview = await call('POST', '/import/preview', backup);
    await call('PUT', '/learning/content/selection', request);
    const stale = await app.inject({ method: 'POST', url: '/api/import/confirm', headers,
      payload: { backup, fingerprint: preview.fingerprint } });
    assert.equal(stale.json().error, 'BACKUP_PREVIEW_CHANGED');
    const exported = await call('GET', '/export');
    assert.equal(exported.p2Data.selections[0].packKey, first.key);
  } finally { await app.close(); }
});
