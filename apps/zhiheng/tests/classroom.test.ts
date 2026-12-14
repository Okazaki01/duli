import {homedir} from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync} from 'node:fs';
import {resolve} from 'node:path';
import Fastify from 'fastify';
import {createStore} from '../server/storage';
import {registerClassroomRoutes} from '../server/modules/classroom';
import type {ClassroomLesson,ClassroomPreview} from '../shared/classroom';

const teacherId='d0580001-0000-4000-8000-000000000001',providerId='d0580001-0000-4000-8000-000000000002';
const python=process.env.CLASSROOM_TEST_PYTHON??resolve(homedir(),'.duli/runtimes/deeptutor-1.7.4/Scripts/python.exe');
const launcher=resolve('desktop/classroom-engine.py');
const tempRoot=resolve('../../work/tasks/duli-teaching-20261122');

test('课堂明确确认、实际 DeepTutor 回合和保存后续课', {timeout:180000}, async t=>{
  if(!existsSync(python)||!existsSync(launcher)){t.skip('隔离 DeepTutor 组件不可用');return;}
  const store=createStore(':memory:'),app=Fastify(),calls:any[]=[];let providerType='openai-chat',hold=false,aborted=false;
  const evidence={id:'a'.repeat(64),bookId:'accounting',bookTitle:'会计教材',subject:'accounting',year:2026,chapterId:'chapter-1',chapterTitle:'第一章',pdfPage:3,sourceSha256:'b'.repeat(64),startOffset:0,endOffset:8,text:'资产是学习示例文字',textSha256:'c'.repeat(64),kind:'text',quality:'synthetic',reviewStatus:'synthetic',chapterPosition:'checked',score:1,lexicalScore:1,vectorScore:null,sourceVersion:'test',warnings:[]};
  const catalog={year:2026,books:[{id:'accounting',title:'会计教材',subject:'accounting',chapters:[{id:'chapter-1',title:'第一章',startPage:1,endPage:20,goals:['理解资产']}]}]};
  const gateway={binding:()=>({provider:{id:providerId,type:providerType,name:'测试模型',model:'test-model'},configHash:'binding'}),generate:async(_id:string,prompt:string,signal:AbortSignal,options:any)=>{
    calls.push({prompt,chat:options.harnessChat});if(hold){await new Promise<void>((_accept,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(Error('REQUEST_CANCELLED'));},{once:true}));}if(providerType==='openai-responses')return {runId:'responses-test',text:'合成教学回答。【据1】“资产是学习示例文字”',finishReason:'stop'};
    return {chatResponse:{id:'test',model:'test-model',choices:[{index:0,message:{role:'assistant',content:'合成教学回答。【据1】“资产是学习示例文字”'},finish_reason:'stop'}]}};
  }};
  const teachers={binding:()=>({id:teacherId,revision:1,name:'测试老师',instructions:'先解释概念',mode:'concept',providerId:null})};
  registerClassroomRoutes(app,store,Buffer.alloc(32,4),{pythonPath:python,launcherPath:launcher,dataDir:mkdtempSync(resolve(tempRoot,'classroom-test-')),gateway,teachers,catalog:()=>catalog,retrieval:()=>({resolve:async()=>[evidence],verify:async()=>{},searchScoped:async(_q:unknown,pages:unknown)=>{assert.deepEqual(pages,[{bookId:'accounting',fromPage:1,toPage:20}]);return {evidence:[evidence]};}})} as never);
  const post=async(path:string,body:unknown)=>app.inject({method:'POST',url:path,headers:{'content-type':'application/json'},payload:JSON.stringify(body)});
  async function completed(id:string){for(let n=0;n<90;n++){await new Promise(r=>setTimeout(r,1000));const response=await app.inject({method:'GET',url:'/api/classroom/lessons/'+id});const value=response.json() as ClassroomLesson;if(value.status!=='running')return value;}throw Error('课堂等待超时');}
  try{
    const hit=await post('/api/classroom/excerpts/search',{bookId:'accounting',chapterId:'chapter-1',query:'资产'});assert.equal(hit.json().evidence[0].id,evidence.id);
    const request={question:'解释资产的基本概念',teacherId,teacherRevision:1,providerId,bookId:'accounting',chapterId:'chapter-1',evidenceIds:[evidence.id]};
    let response=await post('/api/classroom/previews',request);assert.equal(response.statusCode,200,response.body);let preview=response.json() as ClassroomPreview;
    response=await post(`/api/classroom/previews/${preview.id}/start`,{confirmed:false});assert.equal(response.statusCode,400);assert.equal(calls.length,0);
    response=await post(`/api/classroom/previews/${preview.id}/start`,{confirmed:true});assert.equal(response.statusCode,200,response.body);
    let lesson=await completed(preview.lessonId);assert.equal(lesson.status,'completed',lesson.error);assert.deepEqual(lesson.messages.at(-1)?.citations,{evidenceIds:[evidence.id],unmatched:false});assert.equal(lesson.instructor?.id,teacherId);assert.equal(lesson.course?.phase,'awaiting-answer');assert.match(lesson.messages.at(-1)?.text??'',/合成教学回答/);assert.ok(lesson.sessionId);assert.equal(calls.length,1);
    const sessionId=lesson.sessionId;
    response=await post('/api/classroom/previews',{...request,question:'再举一个例子',lessonId:lesson.id});assert.equal(response.statusCode,200,response.body);preview=response.json();assert.ok(preview.history.length>=2);
    response=await post(`/api/classroom/previews/${preview.id}/start`,{confirmed:true});assert.equal(response.statusCode,200,response.body);
    lesson=await completed(lesson.id);assert.equal(lesson.status,'completed',lesson.error);assert.equal(lesson.sessionId,sessionId);assert.equal(calls.length,2);
    providerType='openai-responses';response=await post('/api/classroom/previews',request);assert.equal(response.statusCode,200,response.body);preview=response.json();
    response=await post(`/api/classroom/previews/${preview.id}/start`,{confirmed:true});assert.equal(response.statusCode,200,response.body);lesson=await completed(preview.lessonId);
    assert.equal(lesson.status,'completed',lesson.error);assert.equal(calls.length,3);assert.ok(calls[2].prompt.includes('解释资产的基本概念'));assert.equal(calls[2].chat,undefined);
    hold=true;response=await post('/api/classroom/previews',{...request,lessonId:lesson.id,question:'我的回答',kind:'answer',evidenceIds:[]});assert.equal(response.statusCode,200,response.body);preview=response.json();
    response=await post(`/api/classroom/previews/${preview.id}/start`,{confirmed:true});assert.equal(response.statusCode,200,response.body);
    for(let n=0;n<30&&calls.length<4;n++)await new Promise(r=>setTimeout(r,250));assert.equal(calls.length,4,'网关调用未开始');
    response=await post(`/api/classroom/lessons/${lesson.id}/stop`,{});assert.equal(response.statusCode,200,response.body);assert.equal(response.json().status,'unknown');assert.equal(aborted,true);
  } finally {await app.close();store.close();}
});
