import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, symlinkSync, renameSync, truncateSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import Fastify from 'fastify';
import { createStore } from '../server/storage';
import { harnessWorkspace } from '../server/modules/harness/workspace';
import { bindWorkspace, checkWorkspace, listWorkspaceFiles, readWorkspaceFile } from '../server/modules/harness/files';
import { composerResourceService } from '../server/modules/harness/resources';
import { registerLocalHub } from '../server/modules/assets/local-routes';
import { createApp } from '../server/app';
import { harnessFixture, rawModel, until } from './p42-fixture';
import { runtimeTools } from '../server/modules/harness/protocol';
import { unseal, seal } from '../server/modules/model-gateway/security';
import type { WorkflowDefinition } from '../shared/workflows';
import type { ComposerReference } from '../shared/composer';
import { Worker } from 'node:worker_threads';

const root = resolve('work/tasks/duli-composer-workspaces-20261116/tmp/unit');
mkdirSync(root, { recursive: true });
const directory = () => mkdtempSync(join(root, 'case-'));
const taskName = 'duli-composer-workspaces-20261116';

test('projects bind default/custom folders, preserve retry identity and old project compatibility', () => {
  const dir = directory(), store = createStore(':memory:'), key = randomBytes(32);
  const workspace = harnessWorkspace(store, key, { rootDir: dir });
  try {
    const operationId = randomUUID(), location = workspace.projectLocation(operationId);
    const project = workspace.createProject({ name: '默认项目', operationId });
    assert.equal(project.workspacePath, location.defaultPath); assert.ok(existsSync(location.defaultPath));
    assert.equal(workspace.createProject({ name: '默认项目', operationId }).id, project.id);
    assert.throws(() => workspace.createProject({ name: '不同项目', operationId }), /IDEMPOTENCY_CONFLICT/);
    const custom = join(dir, '自定义磁盘目录'); mkdirSync(custom);
    const other = workspace.createProject({ name: '自定义项目', workspace: { mode: 'custom', path: custom }, operationId: randomUUID() });
    assert.equal(other.workspacePath, custom); assert.equal(other.workspaceMode, 'custom');
    const renamed = workspace.renameProject(other.id, '重新命名');
    assert.equal(renamed.workspacePath, custom); assert.equal('root' in renamed, false);
    const rows = store.scope<{id:string;encrypted:string}>('p43.private.projects');
    const old = rows.get(project.id)!;
    const decoded = JSON.parse(unseal(old.encrypted, key, old.id));
    delete decoded.root; delete decoded.workspaceMode;
    rows.put(old.id, {id:old.id,encrypted:seal(JSON.stringify(decoded),key,old.id)});
    assert.equal(workspace.workspaceRoot(project.id).path, join(dir, project.id));
    assert.equal(workspace.snapshot().projects.find(item => item.id === project.id)!.workspaceMode, 'default');
  } finally { store.close(); }
});

test('workspace file selection reads UTF-8 through native guard and rejects escape, links, binary and replacement', async () => {
  const dir = directory(), outside = directory();
  writeFileSync(join(dir, '笔记.md'), 'FILE_REFERENCE_MARKER 原创学习笔记');
  writeFileSync(join(dir, '.env'), 'TEST_ONLY_SECRET');
  writeFileSync(join(outside, 'outside.md'), 'OUTSIDE_MARKER');
  symlinkSync(outside, join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const bound = bindWorkspace(dir);
  const page = listWorkspaceFiles(bound, null);
  assert.ok(page.items.find(item => item.title === 'linked')!.disabledReason);
  assert.ok(page.items.find(item => item.title === '.env')!.disabledReason);
  const result = await readWorkspaceFile(bound, '笔记.md');
  assert.match(result.content, /FILE_REFERENCE_MARKER/);
  await assert.rejects(readWorkspaceFile(bound, '../outside.md'), /COMPOSER_FILE_PATH_INVALID/);
  await assert.rejects(readWorkspaceFile(bound, 'linked/outside.md'), /COMPOSER_FILE_LINK_REJECTED/);
  await assert.rejects(readWorkspaceFile(bound, '.env'), /COMPOSER_FILE_TYPE_UNSUPPORTED/);
  writeFileSync(join(dir, 'large.txt'), 'x'.repeat(524289));
  assert.equal((await readWorkspaceFile(bound, 'large.txt')).content,'x'.repeat(524289));
  const enormous=join(dir,'beyond-transport.txt');writeFileSync(enormous,'');
  try{truncateSync(enormous,64*1024*1024+1);await assert.rejects(readWorkspaceFile(bound,'beyond-transport.txt'),/COMPOSER_FILE_TOO_LARGE/);}
  finally{unlinkSync(enormous);}
  renameSync(dir, dir + '-moved'); mkdirSync(dir);
  assert.throws(() => checkWorkspace(bound), /COMPOSER_WORKSPACE_CHANGED/);
});

function workflow(): WorkflowDefinition {
  return { id: randomUUID(), revision: 1, title: '引用工作流', goal: 'WORKFLOW_REFERENCE_MARKER 核对复盘目标', sourceText: '原创流程资料',
    projectId: null, mode: 'live', rehearsal: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    nodes: [{ id: randomUUID(), title: '解释概念', kind: 'agent', instruction: '解释概念并举例', selection: 'auto', agentId: null, output: 'response', x: 0, y: 0 },
      { id: randomUUID(), title: '人工核对', kind: 'human-review', instruction: '核对答案', selection: 'auto', agentId: null, output: 'response', x: 300, y: 0 }], edges: [] };
}

test('a selected long file is returned in full and changes invalidate its snapshot',async()=>{
  const dir=directory(),store=createStore(':memory:'),key=randomBytes(32);
  const workspace=harnessWorkspace(store,key,{rootDir:dir}),location=workspace.workspaceRoot(null);
  const content='段落内容 ABC xyz\n'.repeat(50000)+'完整文件结尾';
  const path=join(location.path,'large.md');writeFileSync(path,content);
  const service=composerResourceService({workspace,workflows:()=>{throw Error('unused');},assets:()=>{throw Error('unused');}});
  const ref:ComposerReference={kind:'file',projectId:null,path:'large.md'};
  try{
    const [snapshot]=await service.resolve([ref],null);
    assert.equal(snapshot.content,content);assert.equal(snapshot.sentChars,content.length);assert.equal(snapshot.truncated,false);
    await service.check([snapshot],null);
    writeFileSync(path,content+'变化');
    await assert.rejects(service.check([snapshot],null),/COMPOSER_RESOURCE_CHANGED/);
  }finally{store.close();key.fill(0);}
});

for (const engine of ['dsh'] as const) test(`@ workflow snapshot reaches ${engine} launch, request preview and trace`, async () => {
  const definition = workflow();
  let resources!:ReturnType<typeof composerResourceService>;
  const f = harnessFixture({ engine, taskName, resources: { resolve: (...args) => resources.resolve(...args), check: (...args) => resources.check(...args) } });
  resources = composerResourceService({ workspace: f.service.workspace,
    workflows: () => ({ definition: () => definition, listDefinitions: () => [definition] }), assets: () => { throw Error('unused'); } });
  const reference:ComposerReference = {kind:'workflow',id:definition.id,revision:1};
  try {
    const list = await resources.list({kind:'workflow',projectId:null,query:'复盘',directory:'',offset:0});
    assert.equal(list.items.length,1); assert.deepEqual(list.items[0].reference,reference);
    const s = await f.start({ prompt:'请参照 @引用工作流 完成解释',references:[reference] });
    const launch = f.launches[0].runtime;
    assert.match(launch.prompt,/WORKFLOW_REFERENCE_MARKER/);
    assert.deepEqual(launch.tools.map((tool:any)=>tool.name),['session_info']);
    assert.equal(s.session.activity!.find(item=>item.toolName==='resource_read')!.status,'completed');
    const tools = runtimeTools(false);
    const payload = engine==='dsh'?{...rawModel(),messages:[{role:'user',content:launch.prompt}]}:
      {messages:[{role:'user',content:launch.prompt}],max_tokens:128,tools:tools.map(tool=>({type:'function',function:{name:'mcp__duli__'+tool.name,description:tool.description,parameters:tool.inputSchema}}))};
    f.emit({v:1,type:'request',kind:'model',requestId:'reference-model',payload});
    await until(()=>f.service.session(s.session.id,s.pageToken).steps.length===1);
    const step=f.service.session(s.session.id,s.pageToken).steps[0];
    assert.match(step.bodyJson!,/WORKFLOW_REFERENCE_MARKER/);
    await f.service.confirm(s.session.id,s.pageToken,{stepId:step.id,requestHash:step.requestHash,operationId:randomUUID(),acknowledgeOutbound:true});
    assert.equal(JSON.stringify(f.transmitted[0]),step.bodyJson);
    f.emit({v:1,type:'final',text:'P42_SYNTHETIC_OK'});
    await until(()=>f.service.session(s.session.id,s.pageToken).stopConfirmed);
  } finally { await f.close(); }
});

test('changed workflow and cross-project file references invalidate approved context', async () => {
  const definition=workflow();
  let resources!:ReturnType<typeof composerResourceService>;
  const f=harnessFixture({taskName,resources:{resolve:(...args)=>resources.resolve(...args),check:(...args)=>resources.check(...args)}});
  resources=composerResourceService({workspace:f.service.workspace,workflows:()=>({definition:()=>definition,listDefinitions:()=>[definition]}),assets:()=>{throw Error('unused');}});
  try{
    const input={mode:'live',prompt:'读取所选流程',providerId:f.provider.id,acceptUnknownPricing:true,references:[{kind:'workflow',id:definition.id,revision:1}]};
    const preview=await f.service.preview(input);definition.revision++;
    await assert.rejects(f.service.start({previewId:preview.id,payloadHash:preview.payloadHash,operationId:randomUUID(),acknowledge:true}),/COMPOSER_RESOURCE_CHANGED/);
    assert.equal(f.launches.length,0);
    await assert.rejects(resources.resolve([{kind:'file',projectId:randomUUID(),path:'note.md'}],null),/COMPOSER_RESOURCE_CHANGED/);
    definition.revision=1;
    const s=await f.start({references:input.references});
    f.emit({v:1,type:'request',kind:'model',requestId:'changed-reference',payload:rawModel()});
    await until(()=>f.service.session(s.session.id,s.pageToken).steps.length===1);
    const step=f.service.session(s.session.id,s.pageToken).steps[0];definition.goal='changed';
    await assert.rejects(f.service.confirm(s.session.id,s.pageToken,{stepId:step.id,requestHash:step.requestHash,operationId:randomUUID(),acknowledgeOutbound:true}),/COMPOSER_RESOURCE_CHANGED/);
    assert.equal(f.transmitted.length,0);
  }finally{await f.close();}
});

test('asset references use real local import/version access and reject recycled assets', async () => {
  const dir=directory(),key=randomBytes(32),app=Fastify(),port=registerLocalHub(app,join(dir,'study.db'),key);
  await app.ready();
  try{
    const session=await app.inject({method:'POST',url:'/api/v2/hub/local/session',headers:{'x-duli-client':'AssetCenter'},payload:{}});
    const cookie=String(session.headers['set-cookie']).split(';')[0];
    const call=async(method:any,path:string,payload?:any,raw=false)=>{
      const result=await app.inject({method,url:'/api/v2/hub/local'+path,headers:{cookie,...(raw?{'content-type':'application/octet-stream'}:{})},payload});
      assert.equal(result.statusCode,200,result.body);return result.json();
    };
    const bytes=Buffer.from('ASSET_REFERENCE_MARKER 原创合成资料'),digest=(await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
    const upload=await call('POST','/imports',{operationId:randomUUID(),filename:'引用资料.md',name:'引用资料',mime:'text/markdown',size:bytes.length,sha256:digest,category:'document',sourceType:'private',space:'private'});
    await call('PUT','/imports/'+upload.id+'/parts/1',bytes,true);
    const result=await call('POST','/imports/'+upload.id+'/finish',{});
    const page=await port.listAssets('引用',0);assert.equal(page.items.length,1);
    assert.equal((await call('GET','/assets?view=recent')).items.length,0);
    const content=await port.readAsset(result.assetId,result.versionId);assert.equal(content.content,bytes.toString());
    await call('POST','/assets/'+result.assetId+'/trash',{});
    await assert.rejects(port.readAsset(result.assetId,result.versionId));
    assert.equal((await port.listAssets('引用',0)).items.length,0);
  }finally{await app.close();}
});

test('project location and resource APIs preserve desktop and origin gates', async () => {
  const dir=directory(),app=await createApp({dataPath:join(dir,'study.db'),vaultKey:randomBytes(32),port:4318,desktopToken:'test-desktop-owner',projectWorkspace:{defaultRoot:join(dir,'workspaces')}});
  const headers={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318','x-desktop-session':'test-desktop-owner'};
  try{
    const operationId=randomUUID();
    const location=await app.inject({method:'GET',url:'/api/harness/projects/location?operationId='+operationId,headers});
    assert.equal(location.json().defaultPath,join(dir,'workspaces',operationId));
    assert.equal((await app.inject({method:'GET',url:'/api/harness/resources?kind=file',headers:{host:headers.host}})).statusCode,401);
    assert.equal((await app.inject({method:'POST',url:'/api/harness/projects',headers:{...headers,origin:'https://attacker.invalid'},payload:{name:'x',operationId}})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/api/harness/projects/pick-directory',headers,payload:{}})).json().error,'COMPOSER_DESKTOP_PICKER_REQUIRED');
  }finally{await app.close();}
});

test('custom workspace binding rechecks management after a competing SQLite commit', async () => {
  const dir=directory(),path=join(dir,'study.db'),key=randomBytes(32),custom=join(dir,'custom');mkdirSync(custom);
  const app=await createApp({dataPath:path,vaultKey:key,port:4318,projectWorkspace:{defaultRoot:join(dir,'workspaces')}});
  const headers:Record<string,string>={host:'127.0.0.1:4318',origin:'http://127.0.0.1:4318','x-duli-management-client':randomUUID()};
  let worker:Worker|undefined;
  try{
    const initial=await app.inject({method:'GET',url:'/api/founder/state',headers});headers.cookie=String(initial.headers['set-cookie']).split(';')[0];
    const setup=await app.inject({method:'POST',url:'/api/founder/setup',headers,payload:{revision:0,password:'synthetic-workspace-owner',acknowledge:true}});
    assert.equal(setup.statusCode,200,setup.body);headers['x-duli-management-token']=setup.json().token;
    const second=createStore(path),record=second.scope<any>('p63.private.management').get('local');
    const policy=JSON.parse(unseal(record.encrypted,key,'p63-policy'));policy.epoch++;
    const next={id:'local',encrypted:seal(JSON.stringify(policy),key,'p63-policy')};second.close();
    worker=new Worker(`const {parentPort,workerData}=require('node:worker_threads');const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(workerData.path);db.exec('PRAGMA busy_timeout=5000;BEGIN IMMEDIATE');db.prepare('UPDATE records SET value=? WHERE namespace=? AND id=?').run(workerData.value,'p63.private.management','local');parentPort.postMessage('locked');setTimeout(()=>{db.exec('COMMIT');db.close();},350);`,{eval:true,workerData:{path,value:JSON.stringify(next)}});
    await new Promise<void>((yes,no)=>{worker!.once('message',()=>yes());worker!.once('error',no);});
    const result=await app.inject({method:'POST',url:'/api/harness/projects',headers,payload:{name:'权限变化后不能绑定',workspace:{mode:'custom',path:custom},operationId:randomUUID()}});
    assert.equal(result.statusCode,409,result.body);assert.equal(result.json().error,'FOUNDER_CHANGED');
    const after=createStore(path);assert.equal(after.scope('p43.private.projects').all().length,0);after.close();
  }finally{await worker?.terminate();await app.close();}
});
