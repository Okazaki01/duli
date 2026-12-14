import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createStore } from '../server/storage';
import { learningMemory } from '../server/modules/neurons/learning';
import { neuronStore } from '../server/modules/neurons/store';
import type { LearningMemoryEvent } from '../shared/neurons';

function event(overrides:Partial<LearningMemoryEvent>={}):LearningMemoryEvent {
  return {kind:'harness',ownerId:'session-1',turnId:'turn-1',title:'长期股权投资',at:'2026-11-22T01:00:00Z',
    user:'权益法下，被投资单位实现净利润时如何确认投资收益？',assistant:'按持股比例确认投资收益。',...overrides};
}

test('记重点可先于结束保存，同回合幂等并保留题目、原文和反馈',()=>{
  const db=createStore(':memory:'),memory=learningMemory(':memory:',db,randomBytes(32));
  try{
    const pending=event({kind:'classroom',ownerId:'lesson-1',title:'长期股权投资课堂',activity:'answer',
      question:'被投资单位净利润变化时如何处理权益法？',user:'我觉得应确认投资收益，但对持股比例不确定。',assistant:''});
    assert.throws(()=>memory.remember(pending,'虚构的用户原话'),/LEARNING_MEMORY_QUOTE/);
    const pinned=memory.remember(pending,'对持股比例不确定');
    assert.deepEqual(pinned.highlights,['对持股比例不确定']);
    assert.equal(memory.has('classroom','lesson-1','turn-1'),false);
    const completed={...pending,assistant:'根据持股比例确认应享有的份额。'};
    memory.record(completed);
    memory.record(completed);
    memory.remember(completed,'对持股比例不确定');
    memory.record(event({kind:'classroom',ownerId:'lesson-1',turnId:'turn-2',title:pending.title,
      question:'后续被投资单位发生亏损应如何处理？',user:'继续确认投资损失吗？',assistant:'需要结合账面价值及其他权益判断。',activity:'answer'}));
    assert.equal(memory.has('classroom','lesson-1','turn-1'),true);
    const records=memory.records();
    assert.equal(records.length,1);
    assert.equal(records[0].classroomId,'lesson-1');
    assert.equal(records[0].evidence?.length,2);
    const found=memory.search('权益法下被投资单位净利润如何处理');
    assert.equal(found[0].id,'classroom:lesson-1');
    assert.equal(found[0].turnId,'turn-1');
    assert.equal(found[0].subject,'会计');
    assert.match(found[0].chapter??'',/长期股权投资/);
    assert.equal(found[0].assistant,undefined);
    const read=memory.read(found[0].id,found[0].turnId)!;
    assert.equal(read.question,pending.question);
    assert.equal(read.user,pending.user);
    assert.equal(read.assistant,completed.assistant);
    assert.deepEqual(read.highlights,['对持股比例不确定']);
    assert.throws(()=>memory.record({...completed,user:'另一段文字'}),/LEARNING_MEMORY_CONFLICT/);
  }finally{db.close();}
});

test('检索要求话题相关，遵循科目、项目及所属者过滤，支持明确导入',async()=>{
  const db=createStore(':memory:'),key=randomBytes(32),memory=learningMemory(':memory:',db,key);
  try{
    memory.record(event({ownerId:'private-a',project:'项目 A'}));
    memory.record(event({ownerId:'private-b',project:'项目 B'}));
    memory.record(event({kind:'classroom',ownerId:'open-class',title:'投资课堂',project:undefined}));
    memory.record(event({ownerId:'default-session',project:undefined}));
    memory.record(event({ownerId:'tax',project:'项目 A',subject:'tax',title:'增值税',
      user:'增值税进项税额有哪些抵扣限制？',assistant:'以增值税的抵扣规则为准。'}));
    assert.deepEqual(new Set(memory.search('权益法', {project:'项目 A'}).map(hit=>hit.ownerId)),new Set(['private-a','open-class']));
    assert.deepEqual(new Set(memory.search('权益法').map(hit=>hit.ownerId)),new Set(['default-session','open-class']));
    assert.deepEqual(memory.search('权益法',{project:'项目 A',excludeOwner:'private-a'}).map(hit=>hit.ownerId),['open-class']);
    assert.deepEqual(memory.search('权益法',{project:'项目 A',subject:'tax'}),[]);
    assert.deepEqual(memory.search('老师我之前问过什么问题',{project:'项目 A'}),[]);
    assert.deepEqual(memory.search('请解释天气和星空',{project:'项目 A'}),[]);
    memory.record(event({ownerId:'mixed',turnId:'mixed',title:'跨科复习',
      user:'比较权益法和增值税的进项税额抵扣。',assistant:'这是两个不同科目的问题。'}));
    assert.equal(memory.records().find(row=>row.id==='chat:mixed')?.subject,'');
    assert.equal(memory.read('chat:mixed','mixed')?.chapter,undefined);
    memory.record(event({ownerId:'metadata',turnId:'metadata',subject:'tax',title:'明确科目',user:'权益法与进项税额有何关系？'}));
    assert.equal(memory.read('chat:metadata','metadata')?.subject,'税法');
    const neurons=neuronStore(':memory:',db,key,async()=>[],memory.records);
    await neurons.importFile('local.json',JSON.stringify([{body:'长期股权投资采用权益法核算。',keywords:['权益法']}]));
    assert.equal(memory.search('权益法').some(hit=>hit.kind==='import'),true);
    const imported=memory.search('权益法').find(hit=>hit.kind==='import')!;
    assert.equal(memory.read(imported.id)?.excerpt,'长期股权投资采用权益法核算。');
  }finally{db.close();}
});

test('并发进程写入不同回合后均可恢复',async()=>{
  const taskRoot=resolve('work/tasks/duli-learning-memory-20261122/tmp');mkdirSync(taskRoot,{recursive:true});
  const root=mkdtempSync(join(taskRoot,'concurrent-')),path=join(root,'study.db'),key=randomBytes(32);
  const initial=createStore(path);initial.close();
  const source=`
    import {createStore} from './server/storage.ts';
    import {learningMemory} from './server/modules/neurons/learning.ts';
    const db=createStore(process.argv[1]);
    const memory=learningMemory(process.argv[1],db,Buffer.from(process.argv[2],'base64'));
    for(let i=0;i<12;i++)memory.record({kind:'harness',ownerId:'parallel',turnId:process.argv[3]+'-'+i,
      title:'并发回合',at:new Date(1795300000000+i).toISOString(),user:'用户原文 '+process.argv[3]+' '+i,assistant:'反馈 '+i});
    db.close();`;
  const run=(label:string)=>new Promise<void>((accept,reject)=>{
    const child=spawn(process.execPath,['--import','tsx','--input-type=module','--eval',source,path,key.toString('base64'),label],{cwd:process.cwd()});
    let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk.toString();});
    child.on('error',reject);child.on('close',code=>code===0?accept():reject(Error('child '+label+': '+stderr)));
  });
  try{
    await Promise.all([run('a'),run('b')]);
    const db=createStore(path);
    try{
      const memory=learningMemory(path,db,key);
      assert.equal(memory.records()[0].evidence?.length,24);
      assert.equal(memory.has('harness','parallel','a-11'),true);
      assert.equal(memory.has('harness','parallel','b-11'),true);
    }finally{db.close();}
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('文件增量密封，多实例写入、重启及星图替换旧会话',async()=>{
  const taskRoot=resolve('work/tasks/duli-learning-memory-20261122/tmp');mkdirSync(taskRoot,{recursive:true});
  const root=mkdtempSync(join(taskRoot,'case-')),path=join(root,'study.db'),key=randomBytes(32);
  let db1=createStore(path),db2=createStore(path);
  try{
    const first=learningMemory(path,db1,key),second=learningMemory(path,db2,key);
    first.record(event());
    second.record(event({turnId:'turn-2',at:'2026-11-22T01:01:00Z',user:'权益法确认投资收益后如何核对？'}));
    first.remember(event({turnId:'turn-2',at:'2026-11-22T01:01:00Z',user:'权益法确认投资收益后如何核对？'}),'确认投资收益');
    assert.equal(second.records()[0].evidence?.length,2);
    const folder=join(root,'neurons','learning');
    const files=readdirSync(folder).flatMap(dir=>readdirSync(join(folder,dir)).map(name=>join(dir,name)));
    assert.equal(files.length,3);
    for(const name of files){
      const encrypted=readFileSync(join(folder,name),'utf8');
      assert.equal(encrypted.includes('权益法'),false);
      assert.equal(encrypted.includes('投资收益'),false);
    }
    db1.close();db2.close();
    db1=createStore(path);db2=createStore(path);
    const reopened=learningMemory(path,db1,key);
    assert.equal(reopened.has('harness','session-1','turn-2'),true);
    assert.deepEqual(reopened.read('chat:session-1','turn-2')?.highlights,['确认投资收益']);
    const legacy={id:'chat:session-1',title:'旧会话',body:'旧首条',library:'独砺会话',project:'',subject:'',keywords:[],
      time:'2026-11-22T01:00:00Z',source:'旧',conversationId:'session-1'};
    const neurons=neuronStore(path,db1,key,async()=>[legacy],reopened.records);
    const graph=await neurons.state();
    assert.equal(graph.nodes.filter(node=>node.kind==='memory').length,1);
    assert.equal(graph.nodes.find(node=>node.id==='chat:session-1')?.evidence?.length,2);
    assert.equal(readFileSync(join(root,'neurons','sessions.graph.json'),'utf8').includes('权益法'),false);
    const otherPath=join(root,'other','study.db'),otherDb=createStore(otherPath);
    try{assert.deepEqual(learningMemory(otherPath,otherDb,key).records(),[]);}finally{otherDb.close();}
  }finally{db1.close();db2.close();rmSync(root,{recursive:true,force:true});}
});
