import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createStore } from '../server/storage';
import { migrateNeuronFiles, neuronDirectory, neuronStore } from '../server/modules/neurons/store';

const root=resolve('work/tasks/duli-home-eye-20261121/tmp/memory');
mkdirSync(root,{recursive:true});
const directory=()=>mkdtempSync(join(root,'case-'));

test('normal Windows profile uses .duli; isolated and in-memory profiles remain separate',()=>{
  const base=directory(),appData=join(base,'Roaming'),home=join(base,'Home');
  const normal=join(appData,'ZhihengCPA','data','study.db');
  const env={platform:'win32',appData,home};
  assert.equal(neuronDirectory(normal,env),join(home,'.duli','memory'));
  assert.equal(neuronDirectory(join(base,'isolated','study.db'),env),join(base,'isolated','neurons'));
  assert.equal(neuronDirectory(':memory:',env),null);
});

test('migration copies complete JSON, resumes missing files, and preserves existing destinations',()=>{
  const base=directory(),source=join(base,'old'),dest=join(base,'new');
  mkdirSync(source,{recursive:true});
  const memory='{"version":1,"nodes":[],"edges":[],"sources":[]}';
  const graph='{"version":1,"sealed":"old"}';
  writeFileSync(join(source,'memory.json'),memory);
  writeFileSync(join(source,'sessions.graph.json'),graph);
  mkdirSync(dest,{recursive:true});
  writeFileSync(join(dest,'memory.json'),'{"newer":true}');
  migrateNeuronFiles(source,dest);
  assert.equal(readFileSync(join(dest,'memory.json'),'utf8'),'{"newer":true}');
  assert.equal(readFileSync(join(dest,'sessions.graph.json'),'utf8'),graph);
  assert.equal(readFileSync(join(source,'memory.json'),'utf8'),memory);
  assert.equal(readFileSync(join(source,'sessions.graph.json'),'utf8'),graph);
  writeFileSync(join(source,'sessions.graph.json'),'{"newer":"old-path"}');
  migrateNeuronFiles(source,dest);
  assert.equal(readFileSync(join(dest,'sessions.graph.json'),'utf8'),graph);
});

test('invalid legacy JSON cannot publish a partial target and can be retried',()=>{
  const base=directory(),source=join(base,'old'),dest=join(base,'new');
  mkdirSync(source,{recursive:true});
  writeFileSync(join(source,'memory.json'),'{');
  assert.throws(()=>migrateNeuronFiles(source,dest));
  assert.equal(existsSync(join(dest,'memory.json')),false);
  writeFileSync(join(source,'memory.json'),'{"version":1}');
  migrateNeuronFiles(source,dest);
  assert.equal(readFileSync(join(dest,'memory.json'),'utf8'),'{"version":1}');
});

test('isolated profile stores and reloads its own imported memory',async()=>{
  const base=directory(),path=join(base,'study.db'),db=createStore(path);
  const service=neuronStore(path,db,randomBytes(32),async()=>[]);
  try{
    const input=JSON.stringify([{id:'one',body:'一条本机记忆',project:'项目',keywords:['本机']}]);
    const imported=await service.importFile('memory.json',input);
    assert.equal(imported.stats.memories,1);
    assert.equal(imported.storage,join(base,'neurons','memory.json'));
    assert.equal((await service.state()).nodes.find(n=>n.kind==='memory')?.body,'一条本机记忆');
  }finally{db.close();}
});
