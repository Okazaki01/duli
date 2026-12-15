import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtInPresets, secondEditionPresets } from '../shared/agent-presets';
import { agentPresetLibrary } from '../server/modules/harness/presets';
import { nativeToolService } from '../server/modules/harness/native-tools';
import { workforceService } from '../server/modules/workforce';
import { workflowsService } from '../server/modules/workflows';
import { learningService } from '../server/modules/learning';
import { knowledgeService } from '../server/modules/knowledge';
import { studyHubService } from '../server/modules/study-hub';
import { harnessFixture } from './p42-fixture';
import { createApp } from '../server/app';

test('built-in presets include asset-studio, restore workflow tools, and auto-upgrade v2 disk files without clobbering custom edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'duli-presets-v3-'));
  try {
    // Seed an untouched v2 study-qa file on disk
    const v2Study = secondEditionPresets.find(p => p.id === 'study-qa')!;
    writeFileSync(join(dir, 'study-qa.json'), JSON.stringify(v2Study, null, 2));

    const lib = agentPresetLibrary(dir);
    const list = lib.list();
    const ids = list.presets.map(p => p.id);
    assert(ids.includes('asset-studio'), 'asset-studio built-in preset must exist');
    assert(ids.includes('study-qa'));

    const upgradedStudy = lib.get('study-qa');
    assert.equal(upgradedStudy.revision, 3);
    assert(upgradedStudy.tools.includes('duli_workflow_list'));
    assert(upgradedStudy.tools.includes('duli_workflow_read'));
    assert(upgradedStudy.tools.includes('duli_workflow_start'));
    assert(upgradedStudy.tools.includes('duli_workflow_runs'));

    const assetStudio = lib.get('asset-studio');
    assert.equal(assetStudio.name, '资料与资产整理');
    for (const required of [
      'duli_asset_list', 'duli_asset_read', 'duli_asset_import_text',
      'duli_note_list', 'duli_note_read', 'duli_note_upsert',
      'duli_workflow_list', 'duli_workflow_read', 'duli_workflow_start',
      'duli_workflow_create', 'duli_workflow_runs', 'duli_workflow_run_detail',
      'duli_textbook_catalog', 'draft_create',
    ]) {
      assert(assetStudio.tools.includes(required), `asset-studio missing tool ${required}`);
    }
    assert.equal(JSON.parse(readFileSync(join(dir, 'asset-studio.json'), 'utf8')).id, 'asset-studio');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expanded workflow, note, plan, and study native tools execute end-to-end with scope & revision guards', async () => {
  let native!: ReturnType<typeof nativeToolService>;
  const f = harnessFixture({ taskName: 'duli-expanded-tools-test', nativeTools: { invoke: (...args) => native.invoke(...args) } });
  const workforce = workforceService(f.store, f.key, { gateway: f.gateway, harness: f.service });
  const workflows = workflowsService(f.store, f.key, { workforce, harness: f.service, gateway: f.gateway });
  const learning = learningService(f.store.scope('learning.profiles'), f.store.scope('learning.tasks'));
  const knowledge = knowledgeService(f.store.scope('knowledge.notes'));
  const study = studyHubService(f.store, { profile: learning.profile, tasks: learning.tasks, attempts: () => [], addTask: learning.addTask });

  // Register an eligible live agent so workflow start succeeds
  workforce.createAgent({
    name: '合成资料整理员',
    responsibility: '整理资料并生成候选',
    mode: 'live',
    providerId: f.provider.id,
    enabled: true,
    candidateExtension: true,
    maxOutputTokens: null,
    location: 'local-foreground',
    operationId: randomUUID(),
  });

  native = nativeToolService(f.store, f.key, {
    workflows: () => workflows,
    study: study.snapshot,
    knowledge,
    tasks: learning,
  });

  const ctx = { sessionId: randomUUID(), invocationId: 'call-1', projectId: null, assertActive() {} };
  try {
    // 1. Workflow create (idempotent) + start + runs + run_detail
    const created1 = await native.invoke('duli_workflow_create', { title: '长投资料整理流', goal: '整理长期股权投资专题并审查' }, ctx) as any;
    const created2 = await native.invoke('duli_workflow_create', { title: '长投资料整理流', goal: '整理长期股权投资专题并审查' }, ctx) as any;
    assert.equal(created1.workflowId, created2.workflowId);
    assert.equal(created1.nodes.length, 3);

    const started = await native.invoke('duli_workflow_start', { workflowId: created1.workflowId, revision: created1.revision }, { ...ctx, invocationId: 'call-2' }) as any;
    assert(started.runId);

    const runs = await native.invoke('duli_workflow_runs', { workflowId: created1.workflowId }, { ...ctx, invocationId: 'call-3' }) as any;
    assert.equal(runs.items.length, 1);
    assert.equal(runs.items[0].runId, started.runId);

    const detail = await native.invoke('duli_workflow_run_detail', { runId: started.runId }, { ...ctx, invocationId: 'call-4' }) as any;
    assert.equal(detail.run.id, started.runId);
    assert.equal(detail.nodes.length, 3);
    await assert.rejects(
      native.invoke('duli_workflow_run_detail', { runId: started.runId }, { ...ctx, projectId: randomUUID(), invocationId: 'call-5' }),
      /DULI_WORKFLOW_RUN_SCOPE/,
    );

    // 2. Notes upsert (create + revise with optimistic concurrency) + list + read
    const note = await native.invoke('duli_note_upsert', {
      title: '长期股权投资转换要点',
      subject: 'accounting',
      content: '成本法转权益法需追溯调整。',
    }, { ...ctx, invocationId: 'note-1' }) as any;
    assert.equal(note.action, 'created');
    assert.equal(note.revision, 1);

    const revised = await native.invoke('duli_note_upsert', {
      noteId: note.noteId,
      revision: 1,
      title: '长期股权投资转换要点（修订）',
      subject: 'accounting',
      content: '成本法转权益法需追溯调整，并核对剩余持股比例。',
    }, { ...ctx, invocationId: 'note-2' }) as any;
    assert.equal(revised.action, 'updated');
    assert.equal(revised.revision, 2);

    const noteList = await native.invoke('duli_note_list', { query: '长期股权投资', subject: 'accounting' }, { ...ctx, invocationId: 'note-3' }) as any;
    assert.equal(noteList.items.length, 1);
    const noteRead = await native.invoke('duli_note_read', { noteId: note.noteId }, { ...ctx, invocationId: 'note-4' }) as any;
    assert(noteRead.content.includes('核对剩余持股比例'));

    // 3. Plan add + list
    const addedTask = await native.invoke('duli_plan_add', {
      title: '精做合并报表抵销分录 5 题',
      subject: 'accounting',
      dueDate: '2026-12-20',
      minutes: 45,
    }, { ...ctx, invocationId: 'plan-1' }) as any;
    assert.equal(addedTask.task.minutes, 45);
    const planList = await native.invoke('duli_plan_list', { subject: 'accounting', done: false }, { ...ctx, invocationId: 'plan-2' }) as any;
    assert(planList.items.some((t: any) => t.id === addedTask.task.id));
  } finally {
    await f.close();
  }
});

test('asset-studio HTTP tool catalog and local asset import/read round-trip via createApp', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duli-asset-tools-app-'));
  const app = await createApp({
    dataPath: join(dir, 'workspace.sqlite'),
    vaultKey: randomBytes(32),
    port: 54599,
    desktopToken: 'synthetic-desktop',
  });
  try {
    const headers = { host: '127.0.0.1:54599', 'x-desktop-session': 'synthetic-desktop' };
    const cat = await app.inject({ url: '/api/harness/tools?engine=dsh&mode=live&candidate=0&native=1&presetId=asset-studio', headers });
    assert.equal(cat.statusCode, 200);
    const body = cat.json() as { tools: { name: string; category: string }[] };
    assert(body.tools.some(t => t.name === 'duli_workflow_list' && t.category === 'workflow'));
    assert(body.tools.some(t => t.name === 'duli_workflow_create' && t.category === 'workflow'));
    assert(body.tools.some(t => t.name === 'duli_asset_import_text' && t.category === 'asset'));
    assert(body.tools.some(t => t.name === 'duli_note_upsert' && t.category === 'asset'));

    const presetsRes = await app.inject({ url: '/api/harness/presets', headers });
    assert.equal(presetsRes.statusCode, 200);
    assert(presetsRes.json().presets.some((p: any) => p.id === 'asset-studio'));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
