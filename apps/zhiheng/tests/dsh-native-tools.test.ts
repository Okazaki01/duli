import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID, randomBytes} from 'node:crypto';
import {harnessFixture, rawModel, until} from './p42-fixture';
import {nativeToolService} from '../server/modules/harness/native-tools';
import {workforceService} from '../server/modules/workforce';
import {workflowsService} from '../server/modules/workflows';
import {learningService} from '../server/modules/learning';
import {studyHubService} from '../server/modules/study-hub';
import {runtimeTools, translateModelRequest} from '../server/modules/harness/protocol';
import {registeredToolName, duliNativeTools} from '../shared/harness-tools';
import {builtInPresets} from '../shared/agent-presets';
import {createApp} from '../server/app';

function setup() {
  let native!: ReturnType<typeof nativeToolService>;
  const f = harnessFixture({taskName: 'duli-dsh-native-tools-20261117', nativeTools: {invoke: (...args) => native.invoke(...args)}});
  const workforce = workforceService(f.store, f.key, {gateway: f.gateway, harness: f.service});
  const workflows = workflowsService(f.store, f.key, {workforce, harness: f.service, gateway: f.gateway});
  const learning = learningService(f.store.scope('learning.profiles'), f.store.scope('learning.tasks'));
  learning.saveProfile({...learning.profile(), displayName: 'PRIVATE_LEARNER', targetYear: 2026});
  const study = studyHubService(f.store, {profile: learning.profile, tasks: learning.tasks, attempts: () => [], addTask: learning.addTask});
  native = nativeToolService(f.store, f.key, {workflows: () => workflows, study: study.snapshot,
    learning: () => ({year: 2026, statistics: {byUnit: [], dueReviews: 3, notice: '合成当前学习统计'}})});
  const agent = workforce.createAgent({name: '合成流程执行员', responsibility: '只处理原创合成目标。', mode: 'live', providerId: f.provider.id,
    enabled: true, candidateExtension: false, maxOutputTokens: null, location: 'local-foreground', operationId: randomUUID()});
  const ids = [randomUUID(), randomUUID()];
  const definition = workflows.create({title: '合成工作流', goal: '验证原生调用与工作流运行交接', sourceText: '', projectId: null,
    mode: 'live', rehearsal: null, nodes: ids.map((id, index) => ({id, title: index ? '人工核验' : '合成执行',
      kind: index ? 'human-review' : 'agent', instruction: '核对明确目标和结果', selection: 'fixed', agentId: index ? null : agent.id,
      output: 'response', x: index * 300, y: 100})), edges: [{id: randomUUID(), from: ids[0], to: ids[1], source: 'response', maxChars: 200}], operationId: randomUUID()});
  let active = true;
  const context = {sessionId: randomUUID(), invocationId: 'synthetic-call', projectId: null, assertActive() {if (!active) throw Error('HARNESS_SESSION_INACTIVE');}};
  return {...f, native, workflows, definition, study, context, deactivate() {active = false;}};
}

test('native definitions use direct DSH names, preserve legacy MCP and stay isolated from OpenHands', async () => {
  const f = setup();
  try {
    const query = {engine: 'dsh' as const, mode: 'live' as const, candidate: false, native: true};
    const dsh = f.service.toolCatalog(query);
    assert.equal(dsh.loaded, false); assert.equal(dsh.source, 'configuration'); assert.equal(dsh.tools.length, 7);
    assert.deepEqual(dsh.tools.filter(tool => tool.origin === 'native').map(tool => tool.name), duliNativeTools.map(tool => tool.name));
    assert.equal(dsh.tools[0].name, 'mcp__duli__session_info');
    assert.throws(() => f.service.toolCatalog({...query, engine: 'openhands'}), /HARNESS_RETIRED/);
    assert.equal(f.service.toolCatalog({...query, native: false}).tools.length, 1);
    assert.equal(f.service.toolCatalog({...query, mode: 'local-rehearsal'}).tools.length, 3);
    const tools = runtimeTools(false, true, true);
    const wire = {...rawModel([], tools), tools: tools.map(tool => ({name: registeredToolName(tool.name), description: tool.description, input_schema: tool.inputSchema}))};
    assert.equal(translateModelRequest(wire, tools, 128).tools.length, 8);
    const altered = structuredClone(wire); altered.tools[1].description = 'altered';
    assert.throws(() => translateModelRequest(altered, tools, 128), /TOOLSET_MISMATCH/);
  } finally {await f.close();}
});

test('native study tools read real learning state and keep profile identity outside results', async () => {
  const f = setup();
  try {
    const progress = await f.native.invoke('duli_study_progress', {}, f.context) as any;
    assert.equal(progress.learning.statistics.dueReviews, 3);
    assert.equal(JSON.stringify(progress).includes('PRIVATE_LEARNER'), false);
    const list = await f.native.invoke('duli_lesson_list', {limit: 1}, f.context) as any;
    assert.equal(list.items.length, 1);assert.equal(list.nextOffset, 1);
    const result = await f.native.invoke('duli_lesson_read', {lessonId: list.items[0].id}, f.context) as any;
    assert.equal(result.lesson.id, list.items[0].id);assert.match(result.lesson.sourceLabel, /自编/);
    await assert.rejects(f.native.invoke('duli_lesson_read', {lessonId: 'missing'}, f.context), /LESSON_NOT_FOUND/);
    await assert.rejects(f.native.invoke('duli_study_progress', {privateNotes: true}, f.context));
  } finally {await f.close();}
});

test('native workflow start creates an actual paused run, replays the same operation and enforces project and revision', async () => {
  const f = setup();
  try {
    const input = {workflowId: f.definition.id, revision: f.definition.revision};
    const listed = await f.native.invoke('duli_workflow_list', {}, f.context) as any;
    assert.equal(listed.items[0].id, input.workflowId);
    await assert.rejects(f.native.invoke('duli_workflow_read', {workflowId: input.workflowId}, {...f.context, projectId: randomUUID()}), /WORKFLOW_SCOPE/);
    await assert.rejects(f.native.invoke('duli_workflow_start', {...input, revision: 9}, f.context), /WORKFLOW_CHANGED/);
    const first = await f.native.invoke('duli_workflow_start', input, f.context) as any;
    const repeat = await f.native.invoke('duli_workflow_start', input, f.context) as any;
    assert.equal(first.runId, repeat.runId);assert.equal((await f.workflows.state()).runs.length, 1);
    assert.equal(f.launches.length, 0);assert.equal(f.transmitted.length, 0);
    assert.equal(f.workflows.runView(first.runId).readyNodeIds.length, 1);
    assert.equal(JSON.stringify(f.store.scope('harness.private.native_workflow_requests').all()).includes('previewId'), false);
    f.deactivate();
    await assert.rejects(f.native.invoke('duli_workflow_start', input, f.context), /SESSION_INACTIVE/);
  } finally {await f.close();}
});

test('workflow final commit guard prevents a cancelled tool from creating a run after async checks', async () => {
  const f = setup();
  try {
    const preview = await f.workflows.previewRun(f.definition.id, {revision: 1});
    await assert.rejects(f.workflows.createRun(f.definition.id, {previewId: preview.id, payloadHash: preview.payloadHash,
      operationId: randomUUID(), acknowledge: true}, () => {throw Error('CANCELLED_AT_COMMIT');}), /CANCELLED_AT_COMMIT/);
    assert.equal((await f.workflows.state()).runs.length, 0);
  } finally {await f.close();}
});

test('runtime catalogue requires exact registry data and cannot be queried under another harness or conversation', async () => {
  const f = setup();
  try {
    const conversation = f.service.workspace.createConversation({title: '原生目录测试', mode: 'live', engine: 'dsh', projectId: null, operationId: randomUUID()});
    const started = await f.start({conversationId: conversation.id});
    const query = {engine: 'dsh' as const, mode: 'live' as const, candidate: false, native: true, conversationId: conversation.id, sessionId: started.session.id};
    assert.equal(f.service.toolCatalog(query).source, 'configuration');
    f.emit({v: 1, type: 'catalog', tools: runtimeTools(false, false, true).map(tool => ({...tool, name: registeredToolName(tool.name)}))});
    await until(() => f.service.toolCatalog(query).loaded);
    assert.equal(f.service.toolCatalog(query).source, 'runtime');
    assert.throws(() => f.service.toolCatalog({...query, engine: 'openhands'}), /HARNESS_RETIRED/);
    const other = f.service.workspace.createConversation({title: '另一会话', mode: 'live', engine: 'dsh', projectId: null, operationId: randomUUID()});
    assert.throws(() => f.service.toolCatalog({...query, conversationId: other.id}), /CONVERSATION_ENGINE/);
    f.emit({v: 1, type: 'catalog', tools: []});
    await until(() => f.stops.length > 0);
    assert.equal(f.service.toolCatalog(query).loaded, false);
  } finally {await f.close();}
});

test('tool directory HTTP entry keeps desktop and Origin protection and reflects only selected harness', async () => {
  const app = await createApp({dataPath: ':memory:', vaultKey: randomBytes(32), port: 54533, desktopToken: 'synthetic-desktop',
    textbookRoot: 'work/tasks/duli-dsh-native-tools-20261117/tmp/no-books'});
  try {
    const headers = {host: '127.0.0.1:54533', 'x-desktop-session': 'synthetic-desktop'};
    const url = '/api/harness/tools?engine=dsh&mode=live&candidate=0&native=1';
    assert.equal((await app.inject({url, headers: {host: headers.host}})).statusCode, 401);
    assert.equal((await app.inject({method: 'POST',url:'/api/harness/previews',payload:{},headers: {...headers, origin: 'https://outside.invalid'}})).statusCode, 403);
    const dsh = await app.inject({url, headers});assert.equal(dsh.statusCode, 200);assert.equal(dsh.json().tools.length, builtInPresets[0].tools.length);
    const other = await app.inject({url: url.replace('engine=dsh', 'engine=openhands'), headers});
    assert.equal(other.statusCode, 400);
  } finally {await app.close();}
});
