import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createStore } from '../server/storage';
import { knowledgeService } from '../server/modules/knowledge';
import { accountService } from '../server/modules/account';
import { noteSync } from '../server/modules/account/note-sync';
import { noteWriteRequestSchema } from '../../../packages/contracts/src/note-write';

async function fixture() {
  const store = createStore(':memory:');
  const knowledge = knowledgeService(store.scope('knowledge.notes'), { transaction: store.transaction, operations: store.scope('note.operations'), tombstones: store.scope('note.tombstones'), journal: store.scope('note.journal') });
  const local = knowledge.save({ title: '合成笔记', content: '最初内容', subject: 'general' });
  const user = { id: randomUUID(), email: 'note-sync@example.test', displayName: '合成用户' };
  const cloudId = randomUUID(), receipts = new Map<string, unknown>();
  let generation = randomUUID(), cloud: { id: string; title: string; body: string; revision: number } | null = { id: cloudId, title: local.title, body: local.content, revision: 1 };
  let sends = 0, drop = false, dropBefore = false, hold = false, entered!: () => void, release!: () => void;
  const error = (code: string, status = 404) => new Response(JSON.stringify({ code }), { status });
  const json = (value: unknown, headers = {}) => new Response(JSON.stringify(value), { status: 200, headers });
  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/v1', '');
    if (path === '/health') return json({ examSystem: 'CN_CPA', phase: 'P1', syncGeneration: generation, capabilities: ['note-write-v1', 'learning-sync-v1'] });
    if (path === '/auth/login') return json({ user, csrfToken: 'b'.repeat(64) }, { 'set-cookie': 'cpa_session=' + 'a'.repeat(64) });
    if (path === '/notes/' + cloudId) { if (hold) { hold = false; entered(); await new Promise<void>(resolve => { release = resolve; }); } return cloud ? json({ item: cloud }) : error('NOT_FOUND'); }
    if (path.startsWith('/note-writes/')) return receipts.has(path.slice(13)) ? json(receipts.get(path.slice(13))) : error('OPERATION_NOT_FOUND');
    if (path === '/note-writes') {
      if(dropBefore){dropBefore=false;throw Error('synthetic request lost before delivery');}
      sends++;
      const request = noteWriteRequestSchema.parse(JSON.parse(String(init?.body)));
      if (request.kind === 'create') throw Error('Unexpected creation');
      assert.equal(request.expectedRevision, cloud?.revision);
      const revision = cloud!.revision + 1;
      cloud = request.kind === 'delete' ? null : { id: cloudId, title: request.title, body: request.body, revision };
      const receipt = { operationId: request.operationId, requestHash: createHash('sha256').update(JSON.stringify(request)).digest('hex'), kind: request.kind, at: new Date().toISOString(), status: 'APPLIED', noteId: cloudId, revision, deleted: request.kind === 'delete' };
      receipts.set(request.operationId, receipt);
      if (drop) { drop = false; throw Error('synthetic response lost'); }
      return json(receipt);
    }
    throw Error('Unexpected request ' + path);
  };
  const account = accountService(store, knowledge, 'https://notes.example.test', 'web', { transport });
  const sync = noteSync(store, account, knowledge);
  const login = () => account.login({ email: user.email, password: 'synthetic-note-sync-password' });
  await login();
  const preview = await sync.preview({ localId: local.id, cloudId }, user.id);
  const link = await sync.enable({ id: preview.id, fingerprint: preview.fingerprint, authorizeChangesAndDeletion: true }, user.id);
  return { store, knowledge, account, sync, local, user, link, login, cloud: () => cloud,
    changeCloud(body: string) { cloud = { ...cloud!, body, revision: cloud!.revision + 1 }; },
    deleteCloud() { cloud = null; }, drop() { drop = true; }, dropBefore() { dropBefore = true; }, sends: () => sends,
    rotate() { generation = randomUUID(); },
    block() { hold = true; return new Promise<void>(resolve => { entered = resolve; }); }, release() { release(); },
    async close() { await sync.close(); store.close(); } };
}
test('selected note sync sends one-sided edits, adopts remote edits and propagates authorized deletion', async () => {
  const f = await fixture();
  try {
    f.knowledge.save({ ...f.local, content: '本机改动' }, f.local.id);
    await f.sync.tick(); assert.equal(f.cloud()?.body, '本机改动'); assert.equal(f.sends(), 1);
    f.changeCloud('账号改动'); await f.sync.tick(); assert.equal(f.knowledge.get(f.local.id)?.content, '账号改动');
    f.deleteCloud(); await f.sync.tick(); assert.equal(f.knowledge.get(f.local.id), undefined);
    await f.sync.tick(); assert.equal(f.sends(), 1);
  } finally { await f.close(); }
});
test('both-side note changes pause, preserving both contents', async () => {
  const f = await fixture();
  try {
    f.knowledge.save({ ...f.local, content: '本机冲突' }, f.local.id); f.changeCloud('账号冲突');
    await f.sync.tick(); assert.equal(f.sends(), 0); assert.equal(f.sync.overview(f.user.id).items[0].phase, 'CONFLICT');
    assert.equal(f.knowledge.get(f.local.id)?.content, '本机冲突'); assert.equal(f.cloud()?.body, '账号冲突');
  } finally { await f.close(); }
});
test('lost note response is observed by original receipt without a second send', async () => {
  const f = await fixture();
  try {
    f.knowledge.save({ ...f.local, content: '丢响应' }, f.local.id); f.drop();
    await f.sync.tick(); assert.ok(f.sync.overview(f.user.id).items[0].pending);
    await f.sync.tick(); assert.equal(f.sync.overview(f.user.id).items[0].pending, undefined); assert.equal(f.sends(), 1);
  } finally { await f.close(); }
});
test('stop while a remote observation is pending prevents subsequent send', async () => {
  const f = await fixture();
  try {
    f.knowledge.save({ ...f.local, content: '尚未发送' }, f.local.id);
    const entered = f.block(), run = f.sync.tick(); await entered;
    f.sync.disable({ id: f.link.id }, f.user.id); f.release(); await run;
    assert.equal(f.sends(), 0);
  } finally { await f.close(); }
});
test('local backup restore and recovery generation changes require a fresh relationship', async () => {
  const f = await fixture();
  try {
    f.sync.pauseForLocalRestore(); f.knowledge.save({ ...f.local, content: '旧备份后编辑' }, f.local.id);
    await f.sync.tick(); assert.equal(f.sends(), 0); assert.equal(f.sync.overview(f.user.id).items[0].enabled, false);
    f.rotate(); await f.login(); await f.sync.tick(); assert.equal(f.sends(), 0);
  } finally { await f.close(); }
});
test('two pending previews cannot create duplicate note relationships',async()=>{
  const f=await fixture();try{
    f.store.scope('account.note_sync').remove(f.link.id);
    const first=await f.sync.preview({localId:f.local.id,cloudId:f.link.cloudId},f.user.id);
    const second=await f.sync.preview({localId:f.local.id,cloudId:f.link.cloudId},f.user.id);
    await f.sync.enable({id:first.id,fingerprint:first.fingerprint,authorizeChangesAndDeletion:true},f.user.id);
    await assert.rejects(()=>f.sync.enable({id:second.id,fingerprint:second.fingerprint,authorizeChangesAndDeletion:true},f.user.id),error=>(error as {code?:string}).code==='NOTE_SYNC_PAIR_CONFLICT');
    assert.equal(f.sync.overview(f.user.id).items.length,1);
  }finally{await f.close();}
});
test('a stopped UNKNOWN relationship permits explicit original retry while staying stopped',async()=>{
  const f=await fixture();try{
    f.knowledge.save({...f.local,content:'原请求待恢复'},f.local.id);f.dropBefore();await f.sync.tick();
    const link=f.sync.overview(f.user.id).items[0];assert.ok(link.pending);f.sync.disable({id:link.id},f.user.id);
    await f.sync.reconcile({id:link.id,retry:true,requestHash:link.pending.requestHash},f.user.id);
    assert.equal(f.cloud()?.body,'原请求待恢复');assert.equal(f.sync.overview(f.user.id).items[0].enabled,false);assert.equal(f.sends(),1);
  }finally{await f.close();}
});
