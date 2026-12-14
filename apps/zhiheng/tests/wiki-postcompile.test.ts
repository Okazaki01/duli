import assert from 'node:assert/strict';
import test from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {createStore} from '../server/storage';
import {registerWikiRoutes} from '../server/modules/wiki';
import {compileWiki,checkCompiledWikis,type LayaResult,type LayaRow} from '../server/modules/wiki/compiler';
import {wikiLayaPaths} from '../server/modules/wiki/laya';

const m={title:'原创草稿',subject:'会计',scope:'仅用题设',asOf:'2026-11-23',sources:[{id:'s1',title:'原创资料',locator:'第1段',text:'原文明确支持这个练习假设。'}]};
const claim={id:'c1',section:'适用条件',text:'练习的假设成立。',citations:[{sourceId:'s1',quote:'明确支持这个练习假设'}]};
const supported=(row:LayaRow):LayaResult=>({id:row.id,choice:'supported',probabilities:{supported:0.9,contradicted:0.05,not_stated:0.05},inputTokens:200,truncated:false,latencyMs:1});
async function until(fn:()=>Promise<boolean>){for(let i=0;i<80;i++){if(await fn())return;await new Promise(r=>setTimeout(r,5));}throw Error('test state not reached');}

test('a compiled page retains uncited and overlength claims, and detects a stale short quote',async()=>{
  const compiled=compileWiki(m,[claim,{...claim,id:'c2',citations:[{sourceId:'s1',quote:'并不存在的原文'}]},
    {...claim,id:'c3',citations:[]},{...claim,id:'c4'}]);
  assert(compiled.markdown.includes('## 适用条件')&&compiled.markdown.includes('〔s1〕'));
  const results=await checkCompiledWikis([{id:'page',compiled}],async rows=>{
    assert.equal(rows.length,3);return rows.map((r,i)=>i===2?{id:r.id,inputTokens:1200,truncated:true}:supported(r));
  });
  const {c1,c2,c3,c4}=results.get('page')!;
  assert.equal(c1.priority,'routine');assert.equal(c2.quoteOk,false);assert.equal(c2.priority,'review');
  assert.equal(c3.choice,null);assert.match(c3.reason,/来源/);assert.equal(c4.choice,null);assert.match(c4.reason,/超过/);
  await assert.rejects(checkCompiledWikis([{id:'page',compiled}],async()=>[]),/WIKI_LAYA_PROTOCOL/);
});

test('compilation precedes local review; recompile invalidates marks and late results without repeating paid generation',async()=>{
  const db=createStore(':memory:'),app=Fastify(),key=randomBytes(32),providerId=randomUUID();
  let external=0,local=0,release:(value:LayaResult[])=>void=()=>{},first:LayaRow[]=[];
  const gateway={sessionId:randomUUID(),sessionActive:()=>false,binding:()=>({configHash:'a',provider:{id:providerId,name:'验证',type:'openai-chat',jsonOutput:true,baseUrl:'https://example.invalid',model:'synthetic'}}),
    previewRequest:()=>({bodyJson:'exact synthetic wire',requestHash:'r'}),generate:async(_id:string,_prompt:string,_signal:AbortSignal,opts:{jsonOutput?:boolean})=>{assert.equal(opts.jsonOutput,true);external++;return {text:JSON.stringify({claims:[claim]}),budgetStatus:'accounted'};}};
  const service=registerWikiRoutes(app,db,key,{gateway:gateway as never,retrieval:()=>({resolve:async()=>[],verify:async()=>{}}),paths:wikiLayaPaths('test.py'),
    judge:async rows=>{if(++local===1){first=rows;return new Promise(ok=>{release=ok;});}if(local===2)throw Error('WIKI_LAYA_UNAVAILABLE');return rows.map(supported);}});
  const post=async(url:string,payload:unknown,method:'POST'|'PUT'='POST')=>app.inject({method,url,payload:JSON.stringify(payload),headers:{'content-type':'application/json'}});
  try{
    const preview=(await post('/api/wiki/previews',{providerId,material:m})).json();assert.equal(external,0);
    const endpoint='/api/wiki/previews/'+preview.id+'/compile',route='/api/wiki/pages/'+preview.id;
    const invalid=await post(endpoint,{confirmed:false});assert(invalid.statusCode>=400);assert.equal(external,0);
    await Promise.all([post(endpoint,{confirmed:true}),post(endpoint,{confirmed:true})]);
    const get=async()=> (await app.inject({method:'GET',url:route})).json();
    await until(async()=>!!first.length);assert.equal((await get()).compiled.claims[0].text,claim.text);assert.equal(external,1);
    const revised={...m,sources:[{...m.sources[0],text:'不同版次的全新资料。'}]};
    assert.equal((await post(route,{revision:1,material:revised,claims:[claim]},'PUT')).statusCode,200);
    release(first.map(supported));await until(async()=>(await get()).status==='check-error');
    assert.equal((await get()).revision,2);assert.equal((await get()).checks.c1.quoteOk,false);
    await post(route+'/check',{revision:2});await until(async()=>(await get()).status==='reviewed');
    assert.equal((await get()).checks.c1.priority,'review');assert.deepEqual((await get()).human,{});
    await post(route+'/marks',{revision:2,claimId:'c1',checked:true});assert((await get()).human.c1);
    const stale=await post(route+'/marks',{revision:1,claimId:'c1',checked:false});assert(stale.statusCode>=400);
    await post(route,{revision:2,material:m,claims:[claim]},'PUT');await until(async()=>(await get()).status==='reviewed');
    assert.deepEqual((await get()).human,{});assert.equal((await get()).checks.c1.priority,'routine');
    assert.equal((await app.inject(route+'?revision=2')).json().checks.c1.quoteOk,false);assert.equal(external,1);
  }finally{release(first.map(supported));await service.close();await app.close();db.close();key.fill(0);}
});
